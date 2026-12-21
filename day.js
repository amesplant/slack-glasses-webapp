'use strict';
/*
 * "My day" logic for the glasses app. No dependencies.
 *
 * A Claude scheduled task posts a snapshot each morning. The snapshot
 * holds the week's allocations, leave, and calendar. This module stores
 * the snapshot in memory. On each read, it fetches hours logged from
 * Teamwork and merges them with the snapshot.
 *
 * The Teamwork fetch function is injected, so tests can mock it.
 * Nothing here reads or writes the network except through that function.
 *
 * When SNAPSHOT_FILE is set, the service also saves each accepted snapshot
 * to that file and loads it at start. Without it, memory is the only store.
 */

const fs = require('node:fs');
const path = require('node:path');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;
const GROUPS = ['project', 'overhead', 'investment'];
const RSVP_VALUES = ['accepted', 'needsAction', 'tentative'];
const MAX_NEEDS_REPLY = 10;
const MAX_ROWS = 20;
const MAX_EVENTS = 100;
const MAX_LABEL = 24;
const HOURS_TTL_MS = 20 * 1000;
const FETCH_TIMEOUT_MS = 8 * 1000;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;
const MAX_CACHE_KEYS = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------- dates ----------

function isRealDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY_MS).toISOString().slice(0, 10);
}

// 0 = Sunday ... 6 = Saturday.
function weekday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function mondayOf(dateStr) {
  return addDays(dateStr, -((weekday(dateStr) + 6) % 7));
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); return true; } catch { return false; }
}

const formatters = new Map();
// Turns an instant (ISO string, number, or Date) into YYYY-MM-DD in the
// given time zone. Returns null if the instant is not a valid date.
function dateInZone(instant, timeZone) {
  const t = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(t.getTime())) return null;
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f.format(t);
}

const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const minutesToHours = min => round2(min / 60);

// ---------- snapshot validation ----------

const isNum = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const bad = (field, message) => ({ ok: false, field, message });

// Checks the POST body and returns a clean copy. The copy keeps only the
// fields in the contract. On failure it names the field that is wrong.
function validateSnapshot(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return bad('body', 'must be a JSON object');
  }
  if (!isRealDate(body.weekStart)) return bad('weekStart', 'must be a date like 2026-12-21');
  if (weekday(body.weekStart) !== 1) return bad('weekStart', 'must be a Monday');
  if (!isValidTimeZone(body.timeZone)) return bad('timeZone', 'must be an IANA time zone name');
  if (body.generatedAt !== undefined &&
      (typeof body.generatedAt !== 'string' || Number.isNaN(Date.parse(body.generatedAt)))) {
    return bad('generatedAt', 'must be an ISO timestamp');
  }

  for (const field of ['workingDays', 'leaveDates']) {
    const list = body[field] === undefined && field === 'leaveDates' ? [] : body[field];
    if (!Array.isArray(list)) return bad(field, 'must be an array of dates');
    for (let i = 0; i < list.length; i++) {
      if (!isRealDate(list[i])) return bad(`${field}[${i}]`, 'must be a date like 2026-12-21');
    }
  }

  const dayHours = body.dayHours === undefined ? {} : body.dayHours;
  if (!dayHours || typeof dayHours !== 'object' || Array.isArray(dayHours)) {
    return bad('dayHours', 'must be an object of date to hours');
  }
  for (const [date, hours] of Object.entries(dayHours)) {
    if (!isRealDate(date)) return bad(`dayHours.${date}`, 'key must be a date like 2026-12-21');
    if (!isNum(hours)) return bad(`dayHours.${date}`, 'must be a number of 0 or more');
  }

  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    return bad('rows', 'must be a non-empty array');
  }
  if (body.rows.length > MAX_ROWS) return bad('rows', `must have at most ${MAX_ROWS} items`);
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < body.rows.length; i++) {
    const r = body.rows[i];
    const at = `rows[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return bad(at, 'must be an object');
    if (typeof r.id !== 'string' || !r.id) return bad(`${at}.id`, 'must be a non-empty string');
    if (seen.has(r.id)) return bad(`${at}.id`, 'must be unique');
    seen.add(r.id);
    if (typeof r.label !== 'string' || !r.label) return bad(`${at}.label`, 'must be a non-empty string');
    if (r.label.length > MAX_LABEL) return bad(`${at}.label`, `must be at most ${MAX_LABEL} characters`);
    if (!GROUPS.includes(r.group)) return bad(`${at}.group`, `must be one of ${GROUPS.join(', ')}`);
    for (const f of ['allocated', 'planned', 'perDay']) {
      if (r[f] !== undefined && !isNum(r[f])) return bad(`${at}.${f}`, 'must be a number of 0 or more');
    }
    if (!Array.isArray(r.teamworkProjectIds) ||
        !r.teamworkProjectIds.every(n => typeof n === 'number' && Number.isFinite(n))) {
      return bad(`${at}.teamworkProjectIds`, 'must be an array of numbers');
    }
    const row = { id: r.id, label: r.label, group: r.group };
    for (const f of ['allocated', 'planned', 'perDay']) if (r[f] !== undefined) row[f] = r[f];
    row.teamworkProjectIds = r.teamworkProjectIds.slice();
    rows.push(row);
  }

  const events = [];
  if (body.events !== undefined) {
    if (!Array.isArray(body.events)) return bad('events', 'must be an array');
    if (body.events.length > MAX_EVENTS) return bad('events', `must have at most ${MAX_EVENTS} items`);
    for (let i = 0; i < body.events.length; i++) {
      const e = body.events[i];
      const at = `events[${i}]`;
      if (!e || typeof e !== 'object' || Array.isArray(e)) return bad(at, 'must be an object');
      if (!isRealDate(e.date)) return bad(`${at}.date`, 'must be a date like 2026-12-21');
      if (typeof e.title !== 'string') return bad(`${at}.title`, 'must be a string');
      for (const f of ['start', 'end']) {
        if (e[f] !== undefined && !(typeof e[f] === 'string' && TIME_RE.test(e[f]))) {
          return bad(`${at}.${f}`, 'must be a time like 09:30');
        }
      }
      if (e.category !== undefined && typeof e.category !== 'string') {
        return bad(`${at}.category`, 'must be a string');
      }
      if (e.rsvp !== undefined && !RSVP_VALUES.includes(e.rsvp)) {
        return bad(`${at}.rsvp`, `must be one of ${RSVP_VALUES.join(', ')}`);
      }
      const ev = { date: e.date };
      for (const f of ['start', 'end']) if (e[f] !== undefined) ev[f] = e[f];
      ev.title = e.title.slice(0, 200);
      if (e.category !== undefined) ev.category = e.category.slice(0, 40);
      if (e.rsvp !== undefined) ev.rsvp = e.rsvp;
      events.push(ev);
    }
  }

  const snapshot = {
    weekStart: body.weekStart,
    timeZone: body.timeZone,
    workingDays: body.workingDays.slice(),
    leaveDates: (body.leaveDates || []).slice(),
    dayHours: { ...dayHours },
    rows,
    events,
  };
  if (body.generatedAt !== undefined) snapshot.generatedAt = body.generatedAt;
  return { ok: true, snapshot };
}

// ---------- Teamwork fetch ----------

function basicAuth(token) {
  return 'Basic ' + Buffer.from(`${token}:x`).toString('base64');
}

// Fetches every non-deleted time log for one week and adds up the minutes
// per project and per day. The day comes from the log's timestamp, read in
// the snapshot's time zone. Returns { projectId: { 'YYYY-MM-DD': minutes } }.
async function fetchWeekMinutes({ fetchFn, site, token, userId, weekStart, timeZone, timeoutMs }) {
  const host = String(site).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const weekEnd = addDays(weekStart, 6);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const byProject = {};
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const qs = new URLSearchParams({
        assignedToUserIds: String(userId),
        startDate: weekStart,
        endDate: weekEnd,
        pageSize: String(PAGE_SIZE),
        page: String(page),
      });
      const res = await fetchFn(`https://${host}/projects/api/v3/time.json?${qs}`, {
        headers: { Authorization: basicAuth(token), Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Teamwork answered HTTP ${res.status}`);
      const data = await res.json();
      const items = Array.isArray(data && data.timelogs) ? data.timelogs
        : Array.isArray(data && data.timeEntries) ? data.timeEntries : null;
      if (!items) break;
      for (const item of items) {
        if (!item || item.deleted) continue;
        const minutes = Number(item.minutes);
        const projectId = Number(item.projectId);
        if (!Number.isFinite(minutes) || minutes < 0 || !Number.isFinite(projectId)) continue;
        const date = dateInZone(item.timeLogged, timeZone);
        if (!date || date < weekStart || date > weekEnd) continue;
        const days = byProject[projectId] || (byProject[projectId] = {});
        days[date] = (days[date] || 0) + minutes;
      }
      const hasMore = data && data.meta && data.meta.page && data.meta.page.hasMore;
      if (items.length === 0) break;
      if (hasMore === false) break;
      if (hasMore !== true && items.length < PAGE_SIZE) break;
    }
  } finally {
    clearTimeout(timer);
  }
  return byProject;
}

// ---------- the service ----------

function createDayService(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const timeoutMs = opts.timeoutMs || FETCH_TIMEOUT_MS;
  let fetchFn = opts.fetchFn || ((...args) => globalThis.fetch(...args));
  const snapshotFile = opts.snapshotFile !== undefined ? opts.snapshotFile : env.SNAPSHOT_FILE;
  let snapshot = null;
  let snapshotAt = null;
  const cache = new Map();     // key -> { at, hoursAt, byProject }
  const inflight = new Map();  // key -> Promise of a cache entry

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

  function loadHours(snap) {
    const key = `${snap.weekStart}|${snap.timeZone}`;
    const entry = cache.get(key);
    if (entry && now() - entry.at < HOURS_TTL_MS) return Promise.resolve({ entry });

    let pending = inflight.get(key);
    if (!pending) {
      pending = fetchWeekMinutes({
        fetchFn,
        site: env.TEAMWORK_SITE || 'fueled.teamwork.com',
        token: env.TEAMWORK_TOKEN,
        userId: env.TEAMWORK_USER_ID || '333652',
        weekStart: snap.weekStart,
        timeZone: snap.timeZone,
        timeoutMs,
      }).then(byProject => {
        const at = now();
        const fresh = { at, hoursAt: new Date(at).toISOString(), byProject };
        cache.set(key, fresh);
        while (cache.size > MAX_CACHE_KEYS) cache.delete(cache.keys().next().value);
        return fresh;
      }).finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    return pending.then(
      fresh => ({ entry: fresh }),
      err => {
        log(`teamwork fetch failed: ${scrub(err && err.message ? err.message : err)}`);
        return { entry, failed: true };
      },
    );
  }

  // Writes the snapshot to a temp file next to the target, then renames it.
  // A crash mid-write leaves the old file whole. A failure only logs a short
  // line. The line holds no snapshot data and no error text.
  function saveSnapshot() {
    if (!snapshotFile) return;
    const tmp = `${snapshotFile}.tmp`;
    try {
      fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ snapshotAt, snapshot }));
      fs.renameSync(tmp, snapshotFile);
    } catch (err) {
      log(`could not save snapshot (${err && err.code ? err.code : 'error'})`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
    }
  }

  // Loads the saved snapshot at start. It runs the same check as a POST.
  // A missing, empty, corrupt, or invalid file leaves the service empty.
  function loadSnapshot() {
    if (!snapshotFile) return;
    let text;
    try {
      text = fs.readFileSync(snapshotFile, 'utf8');
    } catch (err) {
      if (!err || err.code !== 'ENOENT') log('could not read saved snapshot, starting empty');
      return;
    }
    try {
      const saved = JSON.parse(text);
      const result = validateSnapshot(saved && saved.snapshot);
      if (!result.ok || typeof saved.snapshotAt !== 'string' || Number.isNaN(Date.parse(saved.snapshotAt))) {
        log('saved snapshot is not valid, starting empty');
        return;
      }
      snapshot = result.snapshot;
      snapshotAt = saved.snapshotAt;
    } catch {
      log('saved snapshot is empty or corrupt, starting empty');
    }
  }

  function setSnapshot(clean) {
    snapshot = clean;
    snapshotAt = new Date(now()).toISOString();
    saveSnapshot();
    return snapshotAt;
  }

  loadSnapshot();

  // Validates the POST body and stores the snapshot if it is valid.
  function ingestSnapshot(body) {
    const result = validateSnapshot(body);
    if (!result.ok) return result;
    return { ok: true, snapshotAt: setSnapshot(result.snapshot) };
  }

  async function getDay() {
    const nowMs = now();
    if (!snapshot) {
      const today = dateInZone(nowMs, 'UTC');
      return {
        weekStart: null, timeZone: null, today,
        snapshotAt: null, hoursAt: null, stale: true,
        rows: [],
        totals: { target: 0, logged: 0, remaining: 0 },
        day: { date: today, working: false, loggedHours: null, hoursLeft: 0, events: [] },
        leaveDates: [],
        workingDays: [],
        needsReply: [],
        needsReplyCount: 0,
        warnings: ['No snapshot yet'],
      };
    }

    const snap = snapshot;
    const warnings = [];
    const today = dateInZone(nowMs, snap.timeZone);
    const currentWeek = mondayOf(today);
    const stale = snap.weekStart !== currentWeek;
    if (stale) warnings.push(`Snapshot is for the week of ${snap.weekStart}`);

    let byProject = null;
    let hoursAt = null;
    if (!env.TEAMWORK_TOKEN) {
      warnings.push('Teamwork not configured');
    } else {
      const { entry, failed } = await loadHours(snap);
      if (entry) {
        byProject = entry.byProject;
        hoursAt = entry.hoursAt;
        if (failed) warnings.push(`Showing hours from ${entry.hoursAt}`);
      } else {
        warnings.push('Teamwork unavailable');
      }
    }

    const weekDates = Array.from({ length: 7 }, (_, i) => addDays(snap.weekStart, i));
    const mapped = new Set();
    snap.rows.forEach(r => r.teamworkProjectIds.forEach(id => mapped.add(id)));

    const rows = snap.rows.map(r => {
      const hasAllocated = typeof r.allocated === 'number';
      const target = hasAllocated ? r.allocated : (typeof r.planned === 'number' ? r.planned : null);
      const out = {
        id: r.id, label: r.label, group: r.group,
        target, kind: hasAllocated ? 'allocated' : 'planned',
        logged: null, remaining: null, loggedToday: null, daily: [],
      };
      if (!byProject) return out;
      const minutesByDay = {};
      for (const id of r.teamworkProjectIds) {
        const days = byProject[id] || {};
        for (const date of Object.keys(days)) minutesByDay[date] = (minutesByDay[date] || 0) + days[date];
      }
      const totalMinutes = Object.values(minutesByDay).reduce((a, b) => a + b, 0);
      out.logged = minutesToHours(totalMinutes);
      out.remaining = target === null ? null : round2(Math.max(0, target - out.logged));
      out.loggedToday = minutesToHours(minutesByDay[today] || 0);
      out.daily = weekDates.map(date => ({
        date, logged: minutesToHours(minutesByDay[date] || 0), leave: snap.leaveDates.includes(date),
      }));
      return out;
    });

    // Hours on projects that no row claims are not added to any row.
    let todayMinutes = 0;
    if (byProject) {
      const unmappedMinutes = {};
      for (const id of Object.keys(byProject)) {
        const days = byProject[id];
        todayMinutes += days[today] || 0;
        if (mapped.has(Number(id))) continue;
        unmappedMinutes[id] = Object.values(days).reduce((a, b) => a + b, 0);
      }
      const ids = Object.keys(unmappedMinutes).filter(id => unmappedMinutes[id] > 0);
      if (ids.length) {
        const total = ids.reduce((a, id) => a + unmappedMinutes[id], 0);
        warnings.push(`${minutesToHours(total).toFixed(2)} h on unmapped projects: ${ids.join(', ')}`);
      }
    }

    const sum = field => round2(rows.reduce((a, r) => a + (r[field] === null ? 0 : r[field]), 0));
    const working = snap.workingDays.includes(today) && !snap.leaveDates.includes(today);
    const loggedHours = byProject ? minutesToHours(todayMinutes) : null;
    let hoursLeft = 0;
    if (working) {
      hoursLeft = loggedHours === null ? null
        : round2(Math.max(0, (snap.dayHours[today] || 0) - loggedHours));
    }

    // Meetings that still need an answer, from today on. A missing rsvp
    // counts as accepted, so it never lands in this list.
    const pending = snap.events
      .filter(e => e.rsvp === 'needsAction' && e.date >= today)
      .sort((a, b) => a.date.localeCompare(b.date) || (a.start || '').localeCompare(b.start || ''));

    return {
      weekStart: snap.weekStart,
      timeZone: snap.timeZone,
      today,
      snapshotAt,
      hoursAt,
      stale,
      rows,
      totals: { target: sum('target'), logged: sum('logged'), remaining: sum('remaining') },
      day: {
        date: today, working, loggedHours, hoursLeft,
        events: snap.events.filter(e => e.date === today).map(e => ({ ...e, rsvp: e.rsvp || 'accepted' })),
      },
      needsReply: pending.slice(0, MAX_NEEDS_REPLY).map(e => ({
        date: e.date, start: e.start || null, end: e.end || null, title: e.title,
      })),
      needsReplyCount: pending.length,
      leaveDates: snap.leaveDates.slice(),
      workingDays: snap.workingDays.slice(),
      warnings,
    };
  }

  return {
    ingestSnapshot,
    getDay,
    setFetch(fn) { fetchFn = fn; },
    clearCache() { cache.clear(); },
  };
}

module.exports = {
  createDayService,
  validateSnapshot,
  dateInZone,
  addDays,
  mondayOf,
  minutesToHours,
  fetchWeekMinutes,
};
