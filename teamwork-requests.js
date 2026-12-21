'use strict';
/*
 * "Requests that need my answer" for the glasses app. No dependencies.
 *
 * A request is a Teamwork task comment that @mentions the user. Someone
 * else wrote it in the last 7 days. The user has not commented on the
 * same task since. The glasses app shows these as a short list.
 *
 * The module only reads from Teamwork, with GET calls. The fetch function
 * is injected, so tests can mock it. Nothing here touches the network
 * except through that function.
 *
 * The field names below come from the Teamwork API docs. They are not yet
 * checked against live data, so the code accepts the common variants.
 */

const { dateInZone } = require('./day');

const WINDOW_DAYS = 7;
const MAX_ITEMS = 15;
const MAX_TEXT = 700;
const MENTION_PAGE_SIZE = 50;
const MENTION_MAX_PAGES = 2;
const OWN_PAGE_SIZE = 100;
const CACHE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 8 * 1000;
const CC_WINDOW = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const MARK = '\u0001';

// ---------- text ----------

// Turns comment HTML into one line of plain text.
function stripHtml(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p\s*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// Cuts text to the limit and ends it with an ellipsis. It never splits a
// surrogate pair.
function cutText(text, limit = MAX_TEXT) {
  if (text.length <= limit) return text;
  let out = text.slice(0, limit - 1);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return `${out.trimEnd()}…`;
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Finds where the comment mentions the user. Returns the clean text and
// the positions of the mentions in that text. Positions come from two
// sources: a link with data-mention that points at the user, and the
// plain text "@First Last" or "@First".
function findMentions(markup, userId, userName) {
  const idRe = new RegExp(`/people/${escapeRe(String(userId))}(?!\\d)`);
  const marked = String(markup).replace(/<a\b[^>]*>/gi, tag => {
    return /data-mention/i.test(tag) && idRe.test(tag) ? MARK + tag : tag;
  });
  const withMarks = stripHtml(marked);

  let text = '';
  const positions = new Set();
  for (const ch of withMarks) {
    if (ch === MARK) positions.add(text.length);
    else text += ch;
  }

  const names = [];
  if (userName && userName.full) names.push(userName.full);
  if (userName && userName.first) names.push(userName.first);
  for (const name of names) {
    const re = new RegExp(`@${escapeRe(name)}(?![\\p{L}\\p{N}_])`, 'giu');
    let m;
    while ((m = re.exec(text))) positions.add(m.index);
  }
  return { text, positions: [...positions].sort((a, b) => a - b) };
}

// True when the whole comment is "cc" followed by a list of names.
function isCcList(text) {
  const m = /^cc\b:?\s*(.*)$/i.exec(text);
  if (!m || !m[1]) return false;
  const tokens = m[1].split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 10) return false;
  return tokens.every(t => t === '&' || t.toLowerCase() === 'and' || /^@?\p{Lu}[\p{L}.'’-]*$/u.test(t));
}

// True when at least one mention is a real request. A mention only
// copies the user in when "cc" comes just before it.
function isRealMention(text, positions) {
  if (isCcList(text)) return false;
  return positions.some(p => !/\bcc\b:?\s*$/i.test(text.slice(Math.max(0, p - CC_WINDOW), p)));
}

// ---------- reading Teamwork comments ----------

const idOf = v => {
  if (v && typeof v === 'object') return idOf(v.id);
  return v === undefined || v === null || v === '' ? null : String(v);
};

function firstString(...values) {
  for (const v of values) if (typeof v === 'string' && v !== '') return v;
  return null;
}

// Reads one comment into a flat record, or returns null if it is not a
// usable task comment.
function readComment(c) {
  if (!c || typeof c !== 'object' || c.deleted === true) return null;
  const id = idOf(c.id);
  if (!id) return null;

  let taskId = null;
  let type = null;
  if (c.object && typeof c.object === 'object') {
    taskId = idOf(c.object.id);
    type = c.object.type;
  } else if (c.objectId !== undefined) {
    taskId = idOf(c.objectId);
    type = c.objectType;
  }
  if (!taskId) return null;
  if (typeof type === 'string' && !['task', 'tasks'].includes(type.toLowerCase())) return null;

  const when = c.postedDateTime !== undefined ? c.postedDateTime : c.createdAt;
  const ms = typeof when === 'number' ? when : Date.parse(when);
  if (!Number.isFinite(ms)) return null;

  const authorId = idOf(c.postedBy !== undefined ? c.postedBy : c.createdBy);
  const markup = firstString(c.htmlBody, c.html, c.body);
  return { id, taskId, ms, authorId, markup, projectId: idOf(c.projectId) };
}

// Adds an "included" collection to a map from id to object. The collection
// is an object keyed by id, or an array of objects that have an id.
function addIncluded(map, coll) {
  if (Array.isArray(coll)) {
    for (const x of coll) if (x && idOf(x.id)) map.set(idOf(x.id), x);
  } else if (coll && typeof coll === 'object') {
    for (const [key, x] of Object.entries(coll)) if (x && typeof x === 'object') map.set(String(key), x);
  }
}

function personName(u) {
  if (!u) return null;
  const full = firstString(u.fullName, u.name) ||
    [u.firstName, u.lastName].filter(s => typeof s === 'string' && s).join(' ');
  return full || null;
}

// ---------- dates ----------

function calendarDaysBetween(fromMs, toMs, timeZone) {
  const a = dateInZone(fromMs, timeZone);
  const b = dateInZone(toMs, timeZone);
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.max(0, Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / DAY_MS));
}

// Reads the Teamwork host from TEAMWORK_SITE. The reply module uses it too.
function siteHost(env) {
  return String(env.TEAMWORK_SITE || 'fueled.teamwork.com').replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

// ---------- the service ----------

function createTeamworkRequestsService(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const timeoutMs = opts.timeoutMs || FETCH_TIMEOUT_MS;
  let fetchFn = opts.fetchFn || ((...args) => globalThis.fetch(...args));
  let cached = null;   // { at, body }
  let inflight = null; // Promise of a response body

  // Removes the token from any text before it reaches a log line or a response.
  function scrub(text) {
    let out = String(text);
    const token = env.TEAMWORK_TOKEN;
    if (token) {
      out = out.split(token).join('[token]');
      out = out.split(Buffer.from(`${token}:x`).toString('base64')).join('[token]');
    }
    return out;
  }

  // One GET call with its own 8 second timeout. Returns the parsed JSON.
  async function getJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${env.TEAMWORK_TOKEN}:x`).toString('base64'),
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Teamwork answered HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (controller.signal.aborted) throw new Error('Teamwork did not answer in time');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function build() {
    const host = siteHost(env);
    const userId = String(env.TEAMWORK_USER_ID || '333652');
    const timeZone = env.DISPLAY_TIME_ZONE || 'America/Chicago';
    const nowMs = now();
    const cutoffMs = nowMs - WINDOW_DAYS * DAY_MS;
    const updatedAfter = new Date(cutoffMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const base = `https://${host}/projects/api/v3/comments.json`;
    const warnings = [];

    // Mentions: up to 2 pages.
    const included = { users: new Map(), tasks: new Map(), projects: new Map() };
    const found = [];
    let hasMore = false;
    for (let page = 1; page <= MENTION_MAX_PAGES; page++) {
      const qs = new URLSearchParams({
        notifiedUserIds: userId,
        updatedAfter,
        orderBy: 'date',
        orderMode: 'desc',
        pageSize: String(MENTION_PAGE_SIZE),
        include: 'users,tasks,projects',
      });
      if (page > 1) qs.set('page', String(page));
      const data = await getJson(`${base}?${qs}`);
      const comments = Array.isArray(data && data.comments) ? data.comments : [];
      found.push(...comments);
      for (const key of Object.keys(included)) {
        addIncluded(included[key], data && data.included && data.included[key]);
      }
      const more = data && data.meta && data.meta.page && data.meta.page.hasMore;
      hasMore = more === true || (more !== false && comments.length >= MENTION_PAGE_SIZE);
      if (comments.length === 0 || !hasMore) { hasMore = false; break; }
    }
    if (hasMore) warnings.push('mention search truncated');

    // The user's own recent comments: one page.
    const ownQs = new URLSearchParams({
      userIds: userId,
      updatedAfter,
      pageSize: String(OWN_PAGE_SIZE),
    });
    const ownData = await getJson(`${base}?${ownQs}`);
    const ownList = Array.isArray(ownData && ownData.comments) ? ownData.comments : [];
    if (ownList.length >= OWN_PAGE_SIZE) warnings.push('own comments truncated');

    // The latest own comment time per task.
    const lastOwn = new Map();
    const noteOwn = rc => {
      if (!rc || (rc.authorId !== null && rc.authorId !== userId)) return;
      if (!(lastOwn.get(rc.taskId) >= rc.ms)) lastOwn.set(rc.taskId, rc.ms);
    };
    ownList.forEach(c => noteOwn(readComment(c)));

    const findIncluded = (key, id) => (id === null || id === undefined ? null : included[key].get(String(id)) || null);

    const me = findIncluded('users', userId);
    const myFull = personName(me);
    const myName = {
      full: myFull,
      first: me && typeof me.firstName === 'string' && me.firstName
        ? me.firstName : (myFull ? myFull.split(' ')[0] : null),
    };

    // Keep the comments that are real, open requests.
    const seen = new Set();
    const items = [];
    let unconfirmed = false;
    for (const c of found) {
      const rc = readComment(c);
      if (!rc || seen.has(rc.id)) continue;
      seen.add(rc.id);
      noteOwn(rc);
      if (rc.authorId === userId) continue;
      if (rc.ms < cutoffMs || rc.ms > nowMs + DAY_MS) continue;

      let text = '';
      if (rc.markup === null) {
        unconfirmed = true;
      } else {
        const { text: plain, positions } = findMentions(rc.markup, userId, myName);
        if (positions.length === 0 || !isRealMention(plain, positions)) continue;
        text = cutText(plain);
      }

      const task = findIncluded('tasks', rc.taskId);
      const projectId = rc.projectId || (task && idOf(task.projectId));
      const project = findIncluded('projects', projectId);
      const author = findIncluded('users', rc.authorId);
      items.push({
        ms: rc.ms,
        taskMs: rc.ms,
        item: {
          id: rc.id,
          taskId: rc.taskId,
          project: (project && firstString(project.name)) || 'Unknown project',
          task: (task && firstString(task.name, task.content, task.title)) || `Task ${rc.taskId}`,
          from: personName(author) || 'Someone',
          fromId: rc.authorId || '',
          at: new Date(rc.ms).toISOString(),
          ageDays: calendarDaysBetween(rc.ms, nowMs, timeZone),
          text,
          url: `https://${host}/app/tasks/${encodeURIComponent(rc.taskId)}?c=${encodeURIComponent(rc.id)}`,
        },
      });
    }
    if (unconfirmed) warnings.push('mention not confirmed');

    // A later own comment on the same task answers the mention.
    const open = items
      .filter(x => !(lastOwn.get(x.item.taskId) > x.ms))
      .sort((a, b) => a.ms - b.ms || a.item.id.localeCompare(b.item.id));

    return {
      ok: true,
      fetchedAt: new Date(nowMs).toISOString(),
      windowDays: WINDOW_DAYS,
      count: open.length,
      items: open.slice(0, MAX_ITEMS).map(x => x.item),
      warnings,
    };
  }

  // Returns { status, body }. The caller sends it as JSON.
  async function getRequests() {
    if (!env.TEAMWORK_TOKEN) return { status: 503, body: { ok: false, error: 'not configured' } };
    if (cached && now() - cached.at < CACHE_TTL_MS) return { status: 200, body: cached.body };
    if (!inflight) {
      inflight = build().then(body => {
        cached = { at: now(), body };
        return body;
      }).finally(() => { inflight = null; });
    }
    try {
      return { status: 200, body: await inflight };
    } catch (err) {
      const message = scrub(err && err.message ? err.message : err);
      log(`teamwork requests failed: ${message}`);
      return { status: 502, body: { ok: false, error: message } };
    }
  }

  return {
    getRequests,
    setFetch(fn) { fetchFn = fn; },
    clearCache() { cached = null; },
  };
}

module.exports = {
  createTeamworkRequestsService,
  siteHost,
  stripHtml,
  cutText,
  findMentions,
  isRealMention,
  isCcList,
};
