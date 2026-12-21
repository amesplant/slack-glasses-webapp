'use strict';
/*
 * Reply to a Teamwork request from the glasses. No dependencies.
 *
 * The glasses send the transcribed voice reply after the user confirms it.
 * This module posts the reply as a comment on the Teamwork task. A comment
 * notifies other people, so every check runs before the post.
 *
 * Safeguards:
 *   - The task and comment must be in the user's current requests list.
 *     The module never trusts the asker's id or name from the request body.
 *   - The reply is at most 2000 characters.
 *   - The same task and the same text are refused for 2 minutes.
 *   - At most 10 replies are posted per hour.
 *
 * The mention. The comment is HTML. It starts with a link to the person who
 * asked, in the format Teamwork uses for a mention:
 *   <a href="/app/people/ID" data-mention="true">@Name</a>
 * The Teamwork SDK says parseMentions makes the API read this link, and the
 * API then notifies the mentioned person. The API docs do not describe the
 * link. The SDK comment does. So the code sends parseMentions and the link
 * together. The code sets no notify field, because its exact shape is not
 * documented and a wrong value could notify the wrong people.
 *
 * The reply text is HTML-escaped. The code also writes "@" as an entity, so
 * a spoken "@name" cannot mention a second person.
 *
 * The module never logs the reply text, the token, or the Authorization
 * header. A failure logs the status code and the task id only.
 *
 * Injected so tests can mock them: the fetch function, the clock, the
 * environment, the log, and the functions that read and clear the requests
 * list. Nothing here touches the network except through the fetch function.
 */

const crypto = require('crypto');
const { siteHost } = require('./teamwork-requests');

const MAX_BODY_BYTES = 10 * 1024;
const MAX_TEXT_CHARS = 2000;
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const TEAMWORK_TIMEOUT_MS = 8 * 1000;
const ID_RE = /^\d{1,18}$/;

// ---------- the comment ----------

// Escapes text for HTML. It also writes "@" as an entity. Teamwork may read
// a plain @name as a mention, and the reply text must never mention anyone.
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/@/g, '&#64;');
}

// Builds the comment HTML: the mention of the asker, a space, then the
// escaped reply text. A line break in the text becomes <br>.
// askerId is checked as digits before this runs.
function buildCommentHtml(askerId, askerName, text) {
  const mention = `<a href="/app/people/${askerId}" data-mention="true">@${escapeHtml(askerName)}</a>`;
  return `${mention} ${escapeHtml(text).replace(/\r\n|\r|\n/g, '<br>')}`;
}

// The JSON body for POST /projects/api/v3/tasks/{taskId}/comments.json.
// The API docs put parseMentions in commentOptions. The Teamwork SDK puts it
// in comment. The code sends both, because the docs and the SDK disagree.
function buildCommentRequest(askerId, askerName, text) {
  return {
    comment: {
      body: buildCommentHtml(askerId, askerName, text),
      contentType: 'HTML',
      parseMentions: true,
    },
    commentOptions: { parseMentions: true },
  };
}

// ---------- the service ----------

// checkKey: returns 'ok', 'bad', or 'unset'. server.js supplies it.
// getRequests: returns { status, body } like the requests service.
// clearCache: makes the next getRequests call read Teamwork again.
function createTeamworkReplyService({
  checkKey,
  getRequests,
  clearCache,
  fetchImpl = (...args) => globalThis.fetch(...args),
  env = process.env,
  now = Date.now,
  log = () => {},
  timeoutMs = TEAMWORK_TIMEOUT_MS,
} = {}) {
  let fetchFn = fetchImpl;
  const postTimes = [];       // when each reply was sent
  const recent = new Map();   // hash of task id and text -> when it was sent

  // Removes the token from any text before it reaches a log line.
  function scrub(text) {
    let out = String(text);
    const token = env.TEAMWORK_TOKEN;
    if (token) {
      out = out.split(token).join('[token]');
      out = out.split(Buffer.from(`${token}:x`).toString('base64')).join('[token]');
    }
    return out;
  }

  const fail = (status, error, headers) => ({ status, body: { ok: false, error }, headers: headers || {} });

  // Looks for the task and comment in the current list. It reads the cached
  // list first. When the pair is missing, it reads Teamwork again once.
  // Returns { item } or { fail }.
  async function findRequest(taskId, commentId) {
    const find = out => out.body && Array.isArray(out.body.items)
      ? out.body.items.find(i => i && i.id === commentId && i.taskId === taskId)
      : undefined;
    const problem = out => (out.status === 503 ? fail(503, 'not configured') : fail(502, 'could not read requests from Teamwork'));

    let out;
    try {
      out = await getRequests();
      if (out.status !== 200) return { fail: problem(out) };
      let item = find(out);
      if (!item) {
        clearCache();
        out = await getRequests();
        if (out.status !== 200) return { fail: problem(out) };
        item = find(out);
      }
      return item ? { item } : { fail: fail(403, 'not a current request') };
    } catch {
      return { fail: fail(502, 'could not read requests from Teamwork') };
    }
  }

  function prune(t) {
    while (postTimes.length && t - postTimes[0] >= RATE_LIMIT_WINDOW_MS) postTimes.shift();
    for (const [hash, at] of recent) if (t - at >= DUPLICATE_WINDOW_MS) recent.delete(hash);
  }

  // Takes the raw request body text. Returns { status, body, headers }.
  async function handle(raw) {
    if (checkKey('') === 'unset' || !env.TEAMWORK_TOKEN) return fail(503, 'not configured');

    let body;
    try { body = JSON.parse(raw); } catch { return fail(400, 'bad json'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'bad json');
    if (checkKey(body.key) !== 'ok') return fail(401, 'bad key');

    if (typeof body.taskId !== 'string' || !ID_RE.test(body.taskId)) return fail(400, 'taskId must be digits');
    if (typeof body.commentId !== 'string' || !ID_RE.test(body.commentId)) return fail(400, 'commentId must be digits');
    if (typeof body.text !== 'string') return fail(400, 'text must be a string');
    const text = body.text.trim();
    if (!text) return fail(400, 'text is empty');
    if (Array.from(text).length > MAX_TEXT_CHARS) return fail(400, `text is longer than ${MAX_TEXT_CHARS} characters`);
    const { taskId, commentId } = body;

    const found = await findRequest(taskId, commentId);
    if (found.fail) return found.fail;
    const asker = found.item;
    if (typeof asker.fromId !== 'string' || !ID_RE.test(asker.fromId)) {
      return fail(403, 'cannot tell who asked');
    }

    // Duplicate and rate checks, then reserve both. No await sits between the
    // checks and the reservation, so two fast requests cannot both pass.
    const t = now();
    prune(t);
    const hash = crypto.createHash('sha256').update(`${taskId}\n${text}`).digest('hex');
    if (recent.has(hash)) return fail(409, 'duplicate reply');
    if (postTimes.length >= RATE_LIMIT_MAX) {
      const wait = Math.max(1, Math.ceil((postTimes[0] + RATE_LIMIT_WINDOW_MS - t) / 1000));
      return fail(429, 'too many replies, try again later', { 'Retry-After': String(wait) });
    }
    postTimes.push(t);
    recent.set(hash, t);

    const url = `https://${siteHost(env)}/projects/api/v3/tasks/${taskId}/comments.json`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${env.TEAMWORK_TOKEN}:x`).toString('base64'),
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(buildCommentRequest(asker.fromId, asker.from, text)),
        signal: controller.signal,
      });
      if (!res.ok) {
        log(scrub(`teamwork reply failed: status ${res.status} task ${taskId}`));
        // A 4xx answer means Teamwork did not post. The user may try again.
        // A 5xx answer may still have posted, so the duplicate guard stays.
        if (res.status < 500) recent.delete(hash);
        return fail(502, 'Teamwork did not accept the reply');
      }
      // The body holds the new comment. The code ignores it.
      clearCache();
      return { status: 200, body: { ok: true, postedAt: new Date(now()).toISOString() }, headers: {} };
    } catch {
      // The post may have reached Teamwork, so the duplicate guard stays.
      log(`teamwork reply failed: ${controller.signal.aborted ? 'timeout' : 'no answer'} task ${taskId}`);
      return fail(502, controller.signal.aborted ? 'Teamwork did not answer in time' : 'Teamwork could not be reached');
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    handle,
    setFetch(fn) { fetchFn = fn; },
  };
}

module.exports = {
  createTeamworkReplyService,
  buildCommentHtml,
  buildCommentRequest,
  escapeHtml,
  MAX_BODY_BYTES,
  MAX_TEXT_CHARS,
  DUPLICATE_WINDOW_MS,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
};
