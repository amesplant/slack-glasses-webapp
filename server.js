'use strict';
/*
 * Companion server for the Slack glasses Web App.
 *
 * Why a server at all? Slack tokens must never ship in glasses/browser
 * code. This tiny server (Node, no dependencies) is the only place a
 * Slack token would live. The glasses app only calls /api/slack/inbox.
 *
 * Today (no SLACK_BOT_TOKEN set): serves the app + sample inbox,
 * with "live": false so the UI honestly shows DEMO.
 *
 * To go live later:
 *   1. Create an app at https://api.slack.com/apps
 *   2. Bot Token Scopes: app_mentions:read, channels:history,
 *      groups:history, im:history, im:read, users:read
 *      (add chat:write only when replies are built)
 *   3. Event Subscriptions: app_mention, message.im
 *      Request URL: https://<your-host>/slack/events
 *   4. Run:  SLACK_BOT_TOKEN=xoxb-... SLACK_SIGNING_SECRET=... node server.js
 *   5. fetchSlackInbox() is implemented (2026-12-03, untested against a
 *      real workspace — no token yet): it polls conversations the bot is
 *      in, keeps @mentions and DMs, and merges verified /slack/events.
 *      /slack/events verifies signatures before trusting events.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createDayService } = require('./day');
const { createTeamworkRequestsService } = require('./teamwork-requests');
const { createTeamworkReplyService, MAX_BODY_BYTES: REPLY_MAX_BODY_BYTES } = require('./teamwork-reply');
const { createDismissedStore } = require('./dismissed-store');
const { selectInbox } = require('./inbox-select');
const { createTranscribeService, MAX_BODY_BYTES: TRANSCRIBE_MAX_BODY_BYTES } = require('./transcribe');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const LIVE = Boolean(process.env.SLACK_USER_TOKEN || process.env.SLACK_BOT_TOKEN);

const SAMPLE = [
  { id: 's1', kind: 'mention', channel: '#eng', author: 'Priya',
    text: '@ames can you review the display latency numbers before standup? The Web App build is the one from this morning.',
    time: '9:41 AM', unread: true },
  { id: 's2', kind: 'dm', channel: 'DM', author: 'Marcus',
    text: 'Heads up — the demo glasses are charged and in the lab. Neural Band is paired to the left wrist one.',
    time: '9:12 AM', unread: true },
  { id: 's3', kind: 'mention', channel: '#product', author: 'Lena',
    text: '@ames the Slack-on-glasses prototype is exactly the use case the team asked about yesterday.',
    time: '8:57 AM', unread: true },
];

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };

// Recent verified Slack events (app_mention / message.im), newest first,
// capped so the in-memory store stays small. Merged into the inbox so a
// mention lands quickly even before the next history poll sees it.
const RECENT_EVENTS = [];
function rememberEvent(ev) {
  if (!ev || !ev.ts || !ev.text) return;
  const key = `${ev.channel || ''}:${ev.ts}`;
  if (RECENT_EVENTS.some(e => e.key === key)) return;
  RECENT_EVENTS.unshift({ key, ts: ev.ts, channel: ev.channel, user: ev.user, text: ev.text,
    kind: ev.type === 'app_mention' ? 'mention' : 'dm' });
  if (RECENT_EVENTS.length > 50) RECENT_EVENTS.length = 50;
}

async function slackApi(method, token, params = {}) {
  const qs = new URLSearchParams(params);
  const res = await fetch(`https://slack.com/api/${method}?${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Slack ${method}: ${data.error || 'unknown error'}`);
  return data;
}

const userNames = new Map();
async function userName(token, userId) {
  if (!userId) return 'Slack';
  if (userNames.has(userId)) return userNames.get(userId);
  try {
    const data = await slackApi('users.info', token, { user: userId });
    const name = data.user?.profile?.display_name || data.user?.real_name || userId;
    userNames.set(userId, name);
    return name;
  } catch { return userId; }
}

// Slack message text is mrkdwn with raw entity markup — <@U123> for a
// user mention, <#C123|channel>, <https://…|label> for links. On the
// glasses that reads as gibberish ("Message to <@U0A71NPMALB>"), so
// resolve it to plain text: @Display Name, #channel, the link label.
async function cleanText(token, text) {
  let out = String(text || '');
  const userIds = [...out.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map(m => m[1]);
  const names = new Map();
  for (const id of [...new Set(userIds)]) names.set(id, await userName(token, id));
  out = out
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, label) => `@${label || names.get(id) || id}`)
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, label) => `#${label || id}`)
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_, label) => label || '@group')
    .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<mailto:([^|>]+)(?:\|([^>]+))?>/g, (_, addr, label) => label || addr)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return out;
}

function formatTime(ts) {
  const d = new Date(Number(ts) * 1000);
  // Render runs in UTC; show times in Ames's timezone (override with
  // DISPLAY_TIME_ZONE) so glasses timestamps match his clock.
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-US', {
    hour: 'numeric', minute: '2-digit',
    timeZone: process.env.DISPLAY_TIME_ZONE || 'America/Chicago',
  });
}

// Live inbox, newest first, in the shape app.js renders
// ({id, kind, channel, author, text, time, unread}).
//
// Preferred path (SLACK_USER_TOKEN set): Ames's own inbox — mentions of
// him found via search.messages (search:read) plus his DMs
// (im:read/im:history). Fallback (bot token only): DMs to the bot and
// mentions of the bot in channels it is in. On Slack API failure returns
// an empty list plus the error (never sample data — with live:true the
// UI must not show DEMO messages as if they were real).
//
// Results are cached 45s: the glasses refresh every 60s and the
// keep-warm check pings every 10 min, and search/history rate limits
// are per-minute, so uncached polling would throttle itself.
let inboxCache = { at: 0, value: null };
// Dismissed ids persist to DISMISSED_FILE when it is set. See dismissed-store.js.
const dismissedIds = createDismissedStore({
  file: process.env.DISMISSED_FILE,
  log: msg => console.error(`dismissed: ${msg}`),
});
async function fetchSlackInbox() {
  if (inboxCache.value && Date.now() - inboxCache.at < 45000) {
    return inboxCache.value;
  }
  const value = process.env.SLACK_USER_TOKEN
    ? await fetchUserInbox(process.env.SLACK_USER_TOKEN)
    : await fetchBotInbox(process.env.SLACK_BOT_TOKEN);
  if (!value.error) inboxCache = { at: Date.now(), value };
  return value;
}

async function fetchUserInbox(token) {
  try {
    const auth = await slackApi('auth.test', token);
    const me = auth.user_id;
    const found = [];

    // Mentions of Ames anywhere he can see. Tolerate failure here so
    // DMs still flow if search is unavailable for any reason.
    let matches = [];
    try {
      const search = await slackApi('search.messages', token, {
        query: `<@${me}>`, sort: 'timestamp', sort_dir: 'desc', count: '20',
      });
      matches = search.messages?.matches || [];
    } catch (err) {
      console.error('search.messages skipped:', err.message);
    }
    for (const m of matches) {
      if (!m.text || m.user === me) continue;
      found.push({
        id: `${m.channel.id}:${m.ts}`, kind: 'mention',
        channel: m.channel.is_im ? 'DM' : `#${m.channel.name || 'channel'}`,
        author: await userName(token, m.user),
        text: await cleanText(token, m.text), time: formatTime(m.ts),
        channelId: m.channel.id, ts: m.ts, unread: true,
      });
    }

    // Watched channels: any recent post in channels Ames listed in
    // WATCH_CHANNELS (comma-separated names, # optional). Uses the
    // existing search:read scope — no extra Slack approval needed.
    // Only the last 48h, so quiet channels don't flood the inbox
    // with stale posts.
    const watch = (process.env.WATCH_CHANNELS || '')
      .split(',').map(c => c.trim().replace(/^#/, '')).filter(Boolean);
    const cutoff = Date.now() / 1000 - 48 * 3600;
    for (const name of watch) {
      try {
        const search = await slackApi('search.messages', token, {
          query: `in:#${name}`, sort: 'timestamp', sort_dir: 'desc', count: '10',
        });
        for (const m of search.messages?.matches || []) {
          if (!m.text || m.user === me || Number(m.ts) < cutoff) continue;
          found.push({
            id: `${m.channel.id}:${m.ts}`, kind: 'channel',
            channel: `#${m.channel.name || name}`,
            author: await userName(token, m.user),
            text: await cleanText(token, m.text), time: formatTime(m.ts),
            channelId: m.channel.id, ts: m.ts, unread: true,
          });
        }
      } catch (err) {
        console.error(`watch #${name} skipped:`, err.message);
      }
    }

    // His DMs: recent messages from the other person in each IM.
    const list = await slackApi('conversations.list', token, {
      types: 'im', exclude_archived: 'true', limit: '100',
    });
    for (const conv of (list.channels || []).slice(0, 40)) {
      let history;
      try {
        history = await slackApi('conversations.history', token, {
          channel: conv.id, limit: '5',
        });
      } catch (err) {
        console.error(`DM history ${conv.id} skipped:`, err.message);
        continue;
      }
      for (const m of history.messages || []) {
        if (!m.text || m.user === me || m.subtype === 'bot_message') continue;
        found.push({
          id: `${conv.id}:${m.ts}`, kind: 'dm', channel: 'DM',
          author: await userName(token, m.user),
          text: await cleanText(token, m.text), time: formatTime(m.ts),
          channelId: conv.id, ts: m.ts, unread: true,
        });
      }
    }

    const seen = new Set();
    const deduped = found.filter(m => !seen.has(m.id) && seen.add(m.id));
    // Drop dismissed ids first, so they never take a slot. Then pick by
    // priority. See inbox-select.js.
    const visible = deduped.filter(m => !dismissedIds.has(m.id));
    return { messages: selectInbox(visible) };
  } catch (err) {
    console.error('live inbox failed:', err.message);
    return { messages: [], error: err.message };
  }
}

async function fetchBotInbox(token) {
  try {
    const auth = await slackApi('auth.test', token);
    const botId = auth.user_id;
    // List each type separately and tolerate missing scopes per type:
    // the bot has im:read but not channels:read/groups:read.
    const convs = [];
    for (const type of ['im', 'public_channel', 'private_channel']) {
      try {
        const list = await slackApi('conversations.list', token, {
          types: type, exclude_archived: 'true', limit: '200',
        });
        convs.push(...(list.channels || []).filter(c => c.is_member || c.is_im));
      } catch (err) {
        console.error(`conversations.list ${type} skipped:`, err.message);
      }
    }
    const found = [];
    for (const conv of convs) {
      const history = await slackApi('conversations.history', token, { channel: conv.id, limit: '10' });
      for (const m of history.messages || []) {
        if (!m.text || m.subtype === 'bot_message' || m.user === botId) continue;
        const isMention = m.text.includes(`<@${botId}>`);
        if (!conv.is_im && !isMention) continue;
        found.push({
          id: `${conv.id}:${m.ts}`, kind: conv.is_im ? 'dm' : 'mention',
          channel: conv.is_im ? 'DM' : `#${conv.name || 'channel'}`,
          author: await userName(token, m.user), text: await cleanText(token, m.text), time: formatTime(m.ts),
          ts: m.ts, unread: true,
        });
      }
    }
    // Merge verified events (already normalised), de-duplicated by id.
    for (const e of RECENT_EVENTS) {
      if (!found.some(m => m.id === `${e.channel}:${e.ts}`)) {
        found.push({ id: `${e.channel}:${e.ts}`, kind: e.kind,
          channel: e.kind === 'dm' ? 'DM' : `#${e.channel}`,
          author: await userName(token, e.user), text: await cleanText(token, e.text),
          time: formatTime(e.ts), ts: e.ts, unread: true });
      }
    }
    found.sort((a, b) => Number(b.ts) - Number(a.ts));
    return { messages: found.filter(m => !dismissedIds.has(m.id)).slice(0, 20).map(({ ts, ...m }) => m) };
  } catch (err) {
    console.error('live inbox failed:', err.message);
    // Surface the Slack error (never the token) so an empty inbox is
    // diagnosable from the endpoint instead of silently blank.
    return { messages: [], error: err.message };
  }
}

function verifySlackSignature(req, rawBody) {
  const secret = process.env.SLACK_SIGNING_SECRET;
  if (!secret) return false;
  const ts = req.headers['x-slack-request-timestamp'];
  const sig = req.headers['x-slack-signature'] || '';
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = 'v0=' + crypto.createHmac('sha256', secret)
    .update(`v0:${ts}:${rawBody}`).digest('hex');
  // timingSafeEqual throws on length mismatch — a malformed signature
  // must be a 401, not a crashed server.
  const a = Buffer.from(expected), b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- "My day" (see day.js and the README section "My day API") ----

// Compares a key against REPLY_KEY. Returns 'ok', 'bad', or 'unset'.
// Both values are hashed first, so the comparison always sees 32 bytes.
function checkKey(provided) {
  const expected = process.env.REPLY_KEY;
  if (!expected) return 'unset';
  const digest = v => crypto.createHash('sha256').update(String(v || '')).digest();
  return crypto.timingSafeEqual(digest(provided), digest(expected)) ? 'ok' : 'bad';
}

const dayService = createDayService({
  log: msg => console.error(`my-day: ${msg}`),
});

// Teamwork requests (see teamwork-requests.js and the README section "Teamwork requests").
const requestsService = createTeamworkRequestsService({
  log: msg => console.error(`teamwork-requests: ${msg}`),
});

// Teamwork replies (see teamwork-reply.js and the README section "Reply to a Teamwork request").
const replyService = createTeamworkReplyService({
  checkKey,
  getRequests: () => requestsService.getRequests(),
  clearCache: () => requestsService.clearCache(),
  log: msg => console.error(`teamwork-reply: ${msg}`),
});

const DAY_SNAPSHOT_MAX_BYTES = 64 * 1024;

// Voice replies (see transcribe.js and the README section "Voice transcription").
const transcribeService = createTranscribeService({
  checkKey,
  log: msg => console.error(msg),
});

// Reads a request body up to a byte limit. Resolves to { raw } or { tooLarge: true }.
function readBody(req, limit) {
  return new Promise(resolve => {
    if (Number(req.headers['content-length']) > limit) return resolve({ tooLarge: true });
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', c => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; return resolve({ tooLarge: true }); }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve({ raw: Buffer.concat(chunks).toString('utf8') }); } });
    req.on('error', () => { if (!done) { done = true; resolve({ tooLarge: true }); } });
  });
}

function sendJson(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/slack/inbox') {
    const { messages, error } = LIVE ? await fetchSlackInbox() : { messages: SAMPLE };
    // CORS: the glasses page is served from GitHub Pages, a different
    // origin from this server, so the fetch needs explicit permission.
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ live: LIVE, messages, ...(error ? { error } : {}) }));
    return;
  }


  if (url.pathname === '/api/slack/reply') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 10000) req.destroy(); });
    req.on('end', async () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const expected = process.env.REPLY_KEY;
      if (!expected || !process.env.SLACK_USER_TOKEN) {
        return send(503, { ok: false, error: 'reply not configured' });
      }
      let body = {};
      try { body = JSON.parse(raw); } catch { return send(400, { ok: false, error: 'bad json' }); }
      const given = Buffer.from(String(body.key || ''));
      const want = Buffer.from(expected);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
        return send(401, { ok: false, error: 'bad key' });
      }
      const text = String(body.text || '').trim();
      const channel = String(body.channel || '');
      if (!text || !/^[CDG][A-Z0-9]+$/.test(channel)) {
        return send(400, { ok: false, error: 'missing text or channel' });
      }
      try {
        const params = { channel, text };
        if (body.thread_ts) params.thread_ts = String(body.thread_ts);
        const qs = new URLSearchParams(params);
        const r = await fetch('https://slack.com/api/chat.postMessage', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.SLACK_USER_TOKEN}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: qs,
        });
        const data = await r.json();
        if (!data.ok) return send(502, { ok: false, error: data.error || 'slack error' });
        inboxCache = { at: 0, value: null }; // next poll sees fresh state
        return send(200, { ok: true });
      } catch (err) {
        return send(502, { ok: false, error: err.message });
      }
    });
    return;
  }


  if (url.pathname === '/api/slack/mark-read') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 10000) req.destroy(); });
    req.on('end', async () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const expected = process.env.REPLY_KEY;
      if (!expected || !process.env.SLACK_USER_TOKEN) {
        return send(503, { ok: false, error: 'not configured' });
      }
      let body = {};
      try { body = JSON.parse(raw); } catch { return send(400, { ok: false, error: 'bad json' }); }
      const given = Buffer.from(String(body.key || ''));
      const want = Buffer.from(expected);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
        return send(401, { ok: false, error: 'bad key' });
      }
      const channel = String(body.channel || '');
      const ts = String(body.ts || '');
      if (!/^[CDG][A-Z0-9]+$/.test(channel) || !/^\d+\.\d+$/.test(ts)) {
        return send(400, { ok: false, error: 'missing channel or ts' });
      }
      // Hide the message first. Slack search keeps returning a mention after
      // it is marked read, and Slack may refuse the mark, so hiding must not
      // depend on the Slack call.
      dismissedIds.addMany([`${channel}:${ts}`]);
      inboxCache = { at: 0, value: null };
      try {
        // conversations.mark needs im:write / channels:write /
        // groups:write user scopes depending on conversation type.
        const data = await slackApi('conversations.mark', process.env.SLACK_USER_TOKEN, { channel, ts });
        return send(200, { ok: true });
      } catch (err) {
        return send(502, { ok: false, error: err.message });
      }
    });
    return;
  }


  if (url.pathname === '/api/slack/dismiss') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 50000) req.destroy(); });
    req.on('end', () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      let body = {};
      try { body = JSON.parse(raw); } catch { return send(400, { ok: false, error: 'bad json' }); }
      const expected = process.env.REPLY_KEY;
      if (expected) {
        const given = Buffer.from(String(body.key || ''));
        const want = Buffer.from(expected);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
          return send(401, { ok: false, error: 'bad key' });
        }
      }
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 1000) : [];
      dismissedIds.addMany(ids);
      inboxCache = { at: 0, value: null };
      return send(200, { ok: true, dismissed: dismissedIds.size() });
    });
    return;
  }

  // The day routes sit before the static-file fallback. The snapshot lives
  // in memory only, so no file serves it.
  if (url.pathname === '/api/day/snapshot') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    try {
      const { raw, tooLarge } = await readBody(req, DAY_SNAPSHOT_MAX_BYTES);
      if (tooLarge) {
        res.on('finish', () => req.destroy());
        return sendJson(res, 413, { ok: false, error: 'body too large' }, { Connection: 'close' });
      }
      if (checkKey('') === 'unset') return sendJson(res, 503, { ok: false, error: 'not configured' });
      let body;
      try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
      if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'bad json' });
      if (checkKey(body.key) !== 'ok') return sendJson(res, 401, { ok: false, error: 'bad key' });
      const result = dayService.ingestSnapshot(body);
      if (!result.ok) {
        return sendJson(res, 400, {
          ok: false, error: `invalid ${result.field}: ${result.message}`, field: result.field,
        });
      }
      return sendJson(res, 200, { ok: true, snapshotAt: result.snapshotAt });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'server error' });
    }
  }

  if (url.pathname === '/api/day') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Reply-Key');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    try {
      const auth = checkKey(req.headers['x-reply-key']);
      if (auth === 'unset') return sendJson(res, 503, { ok: false, error: 'not configured' });
      if (auth !== 'ok') return sendJson(res, 401, { ok: false, error: 'bad key' });
      return sendJson(res, 200, await dayService.getDay());
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'server error' });
    }
  }

  if (url.pathname === '/api/teamwork/requests') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Reply-Key');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    try {
      const auth = checkKey(req.headers['x-reply-key']);
      if (auth === 'unset') return sendJson(res, 503, { ok: false, error: 'not configured' });
      if (auth !== 'ok') return sendJson(res, 401, { ok: false, error: 'bad key' });
      const out = await requestsService.getRequests();
      return sendJson(res, out.status, out.body);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'server error' });
    }
  }

  // Reply to a Teamwork request. The client sends the key in the JSON body,
  // so the preflight needs only Content-Type. The body size check runs first,
  // because the key sits inside the body.
  if (url.pathname === '/api/teamwork/reply') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    try {
      const { raw, tooLarge } = await readBody(req, REPLY_MAX_BODY_BYTES);
      if (tooLarge) {
        res.on('finish', () => req.destroy());
        return sendJson(res, 413, { ok: false, error: 'body too large' }, { Connection: 'close' });
      }
      const out = await replyService.handle(raw);
      return sendJson(res, out.status, out.body, out.headers);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'server error' });
    }
  }

  // Voice transcription. The client sends the key in the JSON body, so the
  // preflight needs only Content-Type.
  if (url.pathname === '/api/transcribe') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    try {
      const { raw, tooLarge } = await readBody(req, TRANSCRIBE_MAX_BODY_BYTES);
      if (tooLarge) {
        res.on('finish', () => req.destroy());
        return sendJson(res, 413, { ok: false, error: 'body too large' }, { Connection: 'close' });
      }
      const out = await transcribeService.handle(raw);
      return sendJson(res, out.status, out.body, out.headers);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'server error' });
    }
  }

  if (url.pathname === '/slack/events' && req.method === 'POST') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      // Slack URL verification handshake — answer before signature checks.
      if (body.type === 'url_verification') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: body.challenge }));
        return;
      }
      if (!verifySlackSignature(req, raw)) {
        res.writeHead(401); res.end('bad signature'); return;
      }
      // Verified event: keep app mentions and DMs for the inbox.
      if (body.event && (body.event.type === 'app_mention' ||
          (body.event.type === 'message' && body.event.channel_type === 'im'))) {
        rememberEvent(body.event);
      }
      res.writeHead(200); res.end('ok');
    });
    return;
  }

  // Static files
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(ROOT, file);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

// Tests require this file and listen on their own port.
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Slack glasses app: http://localhost:${PORT}  (live Slack: ${LIVE})`);
  });
}

module.exports = { server, dayService, transcribeService, requestsService, replyService };
