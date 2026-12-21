'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createTeamworkRequestsService, stripHtml, cutText } = require('../teamwork-requests');

// ---------- helpers ----------

const TOKEN = 'tw-test-token-do-not-leak';
const TOKEN_B64 = Buffer.from(`${TOKEN}:x`).toString('base64');
const ME = '42';
const NOW_ISO = '2026-12-21T18:00:00Z';
const ENV = { TEAMWORK_TOKEN: TOKEN, TEAMWORK_SITE: 'acme.teamwork.com', TEAMWORK_USER_ID: ME };

const hoursAgo = h => new Date(Date.parse(NOW_ISO) - h * 3600 * 1000).toISOString();
const daysAgo = d => hoursAgo(d * 24);

const mention = (text = 'can you answer this?') =>
  `<p><a href="/app/people/${ME}" data-mention="true">@Ames Plant</a> ${text}</p>`;

// Builds a Teamwork comment in the shape the docs describe.
function comment(id, { task = 'T1', by = '7', at = hoursAgo(5), html = mention(), type = 'tasks', ...rest } = {}) {
  const c = { id, object: { id: task, type }, postedBy: by, postedDateTime: at, ...rest };
  if (html !== null) c.htmlBody = html;
  return c;
}

function included() {
  return {
    users: {
      7: { id: 7, firstName: 'Priya', lastName: 'Shah' },
      8: { id: 8, firstName: 'Marcus', lastName: 'Lee' },
      42: { id: 42, firstName: 'Ames', lastName: 'Plant' },
    },
    tasks: {
      T1: { id: 'T1', name: 'Review the header', projectId: 'P1' },
      T2: { id: 'T2', name: 'Fix the footer', projectId: 'P2' },
    },
    projects: {
      P1: { id: 'P1', name: 'BAMPFA' },
      P2: { id: 'P2', name: 'Credit Karma' },
    },
  };
}

// A fake fetch. The first argument lists the mention comments, the second
// lists the user's own comments. Each call is recorded.
function fakeFetch({ mentions = [], own = [], inc = included(), mentionPages, ownError, mentionError } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = new URL(String(url));
    if (u.searchParams.has('notifiedUserIds')) {
      if (mentionError) throw mentionError;
      const page = Number(u.searchParams.get('page') || 1);
      const comments = mentionPages ? mentionPages[page - 1] || [] : mentions;
      const hasMore = mentionPages ? page < mentionPages.length : false;
      return { ok: true, status: 200, json: async () => ({ comments, included: inc, meta: { page: { hasMore } } }) };
    }
    if (ownError) {
      if (typeof ownError === 'number') return { ok: false, status: ownError, json: async () => ({}) };
      throw ownError;
    }
    return { ok: true, status: 200, json: async () => ({ comments: own, included: inc }) };
  };
  fn.calls = calls;
  return fn;
}

function makeService(fetchFn, { env = ENV, nowIso = NOW_ISO } = {}) {
  const clock = { ms: Date.parse(nowIso) };
  const logged = [];
  const svc = createTeamworkRequestsService({
    env: { ...env },
    now: () => clock.ms,
    fetchFn,
    log: m => logged.push(m),
  });
  return { svc, clock, logged };
}

async function run(fetchOpts, opts) {
  const fetchFn = fakeFetch(fetchOpts);
  const { svc, clock, logged } = makeService(fetchFn, opts);
  const out = await svc.getRequests();
  return { out, body: out.body, fetchFn, svc, clock, logged };
}

// ---------- the rule ----------

test('an unanswered mention appears with every contract field', async () => {
  const { out, body, fetchFn } = await run({ mentions: [comment('c1', { at: hoursAgo(30) })] });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.windowDays, 7);
  assert.strictEqual(body.count, 1);
  assert.deepStrictEqual(body.warnings, []);
  assert.strictEqual(body.fetchedAt, new Date(NOW_ISO).toISOString());
  assert.deepStrictEqual(body.items, [{
    id: 'c1',
    taskId: 'T1',
    project: 'BAMPFA',
    task: 'Review the header',
    from: 'Priya Shah',
    fromId: '7',
    at: hoursAgo(30),
    ageDays: 1,
    text: '@Ames Plant can you answer this?',
    url: 'https://acme.teamwork.com/app/tasks/T1?c=c1',
  }]);
  assert.strictEqual(fetchFn.calls.length, 2);
});

test('fromId is the numeric id of the person who asked, as a string', async () => {
  const { body } = await run({
    mentions: [comment('c1', { by: '7' }), comment('c2', { task: 'T2', by: 8 })],
  });
  assert.deepStrictEqual(body.items.map(i => [i.from, i.fromId]), [['Priya Shah', '7'], ['Marcus Lee', '8']]);
  for (const item of body.items) assert.strictEqual(typeof item.fromId, 'string');
});

test('fromId is an empty string when the comment has no author', async () => {
  const c = comment('c1');
  delete c.postedBy;
  const { body } = await run({ mentions: [c] });
  assert.strictEqual(body.items[0].from, 'Someone');
  assert.strictEqual(body.items[0].fromId, '');
});

test('the request URLs carry the documented filters and use read-only GET calls', async () => {
  const { fetchFn } = await run({ mentions: [comment('c1')] });
  const mentionUrl = new URL(fetchFn.calls[0].url);
  assert.strictEqual(mentionUrl.origin + mentionUrl.pathname, 'https://acme.teamwork.com/projects/api/v3/comments.json');
  assert.strictEqual(mentionUrl.searchParams.get('notifiedUserIds'), ME);
  assert.strictEqual(mentionUrl.searchParams.get('updatedAfter'), '2026-12-14T18:00:00Z');
  assert.strictEqual(mentionUrl.searchParams.get('orderBy'), 'date');
  assert.strictEqual(mentionUrl.searchParams.get('orderMode'), 'desc');
  assert.strictEqual(mentionUrl.searchParams.get('pageSize'), '50');
  assert.strictEqual(mentionUrl.searchParams.get('include'), 'users,tasks,projects');
  const ownUrl = new URL(fetchFn.calls[1].url);
  assert.strictEqual(ownUrl.searchParams.get('userIds'), ME);
  assert.strictEqual(ownUrl.searchParams.get('updatedAfter'), '2026-12-14T18:00:00Z');
  assert.strictEqual(ownUrl.searchParams.get('pageSize'), '100');
  for (const c of fetchFn.calls) {
    assert.strictEqual(c.init.method, 'GET');
    assert.strictEqual(c.init.headers.Authorization, `Basic ${TOKEN_B64}`);
    assert.strictEqual(c.init.body, undefined);
  }
});

test('a later own comment on the same task removes the mention', async () => {
  const { body } = await run({
    mentions: [comment('c1', { at: hoursAgo(10) })],
    own: [comment('o1', { by: ME, at: hoursAgo(2), html: '<p>Done.</p>' })],
  });
  assert.strictEqual(body.count, 0);
  assert.deepStrictEqual(body.items, []);
});

test('an own comment on a different task does not remove the mention', async () => {
  const { body } = await run({
    mentions: [comment('c1', { task: 'T1', at: hoursAgo(10) })],
    own: [comment('o1', { task: 'T2', by: ME, at: hoursAgo(2) })],
  });
  assert.strictEqual(body.count, 1);
  assert.strictEqual(body.items[0].id, 'c1');
});

test('an older own comment does not remove the mention', async () => {
  const { body } = await run({
    mentions: [comment('c1', { at: hoursAgo(10) })],
    own: [comment('o1', { by: ME, at: hoursAgo(20) })],
  });
  assert.strictEqual(body.count, 1);
});

test('an own comment from the user filter that is not by the user is ignored', async () => {
  const { body } = await run({
    mentions: [comment('c1', { at: hoursAgo(10) })],
    own: [comment('o1', { by: '8', at: hoursAgo(2) })],
  });
  assert.strictEqual(body.count, 1);
});

test('a cc mention is hidden', async () => {
  const cases = [
    `<p>Shipped the fix. cc <a href="/app/people/${ME}" data-mention="true">@Ames Plant</a></p>`,
    `<p>FYI CC: <a href="/people/${ME}" data-mention="true">@Ames Plant</a></p>`,
    `<p>cc <a href="/app/people/8" data-mention="true">@Marcus Lee</a> <a href="/app/people/${ME}" data-mention="true">@Ames Plant</a></p>`,
    '<p>cc @Marcus Lee, @Ames Plant</p>',
  ];
  for (const html of cases) {
    const { body } = await run({ mentions: [comment('c1', { html })] });
    assert.strictEqual(body.count, 0, html);
  }
});

test('a mention with a question after a cc elsewhere still counts', async () => {
  const html = `<p>cc @Marcus Lee. <a href="/app/people/${ME}" data-mention="true">@Ames Plant</a> please approve this.</p>`;
  const { body } = await run({ mentions: [comment('c1', { html })] });
  assert.strictEqual(body.count, 1);
});

test('the user own comment is hidden', async () => {
  const { body } = await run({
    mentions: [comment('c1', { by: ME }), comment('c2', { by: '8', task: 'T2' })],
  });
  assert.deepStrictEqual(body.items.map(i => i.id), ['c2']);
});

test('a comment older than 7 days is hidden', async () => {
  const { body } = await run({
    mentions: [comment('old', { at: daysAgo(7.5) }), comment('edge', { at: daysAgo(6.5), task: 'T2' })],
  });
  assert.deepStrictEqual(body.items.map(i => i.id), ['edge']);
  assert.strictEqual(body.items[0].ageDays, 6);
});

// ---------- mention check ----------

test('a comment with a body but no mention of the user is hidden', async () => {
  const { body } = await run({
    mentions: [
      comment('c1', { html: '<p>Just a note about the footer.</p>' }),
      comment('c2', { html: `<p><a href="/app/people/8" data-mention="true">@Marcus Lee</a> please look.</p>` }),
      comment('c3', { html: `<p>See <a href="/app/people/${ME}">Ames's page</a> for details.</p>` }),
    ],
  });
  assert.strictEqual(body.count, 0);
});

test('a plain @name in the text confirms the mention', async () => {
  const { body } = await run({
    mentions: [
      comment('c1', { html: '<p>Hey @Ames Plant, can you sign off?</p>' }),
      comment('c2', { html: 'Ping @Ames when ready', task: 'T2' }),
    ],
  });
  assert.deepStrictEqual(body.items.map(i => i.id).sort(), ['c1', 'c2']);
});

test('the body and html fields and the /people/ link form are accepted', async () => {
  const link = `<a href="https://acme.teamwork.com/people/${ME}" data-mention="user">Ames</a>`;
  const { body } = await run({
    mentions: [
      comment('c1', { html: null, body: `<p>${link} look</p>` }),
      { ...comment('c2', { html: null, task: 'T2' }), html: `<p>${link} again</p>` },
    ],
  });
  assert.deepStrictEqual(body.items.map(i => i.id).sort(), ['c1', 'c2']);
});

test('without any body field the API filter is trusted and a warning is added', async () => {
  const { body } = await run({
    mentions: [comment('c1', { html: null }), comment('c2', { html: null, task: 'T2', at: hoursAgo(9) })],
  });
  assert.strictEqual(body.count, 2);
  assert.deepStrictEqual(body.warnings, ['mention not confirmed']);
  assert.strictEqual(body.items[0].text, '');
});

test('author, date, and task fall back to the other field names', async () => {
  const c = {
    id: 99, objectId: 'T2', objectType: 'task', createdBy: { id: 8 }, createdAt: hoursAgo(3),
    html: `<p><a data-mention="x" href="/people/${ME}">@Ames Plant</a> thanks</p>`,
  };
  const { body } = await run({ mentions: [c] });
  assert.strictEqual(body.count, 1);
  assert.strictEqual(body.items[0].id, '99');
  assert.strictEqual(body.items[0].from, 'Marcus Lee');
  assert.strictEqual(body.items[0].project, 'Credit Karma');
});

test('comments that are not on a task are dropped', async () => {
  const { body } = await run({
    mentions: [comment('m1', { type: 'messages' }), comment('c2', { type: 'tasks', task: 'T2' })],
  });
  assert.deepStrictEqual(body.items.map(i => i.id), ['c2']);
});

// ---------- text ----------

test('HTML is removed, entities decode, and whitespace collapses', () => {
  assert.strictEqual(
    stripHtml('<p>Tom &amp; Jerry&nbsp;said &quot;hi&quot; &lt;b&gt; it&#39;s ok</p><p>Next<br>line</p>'),
    'Tom & Jerry said "hi" <b> it\'s ok Next line',
  );
  assert.strictEqual(stripHtml('a\n\n   b\t\tc'), 'a b c');
});

test('text longer than 700 characters is cut and ends with an ellipsis', async () => {
  const long = 'word '.repeat(300);
  const { body } = await run({ mentions: [comment('c1', { html: mention(long) })] });
  const text = body.items[0].text;
  assert.strictEqual(text.length, 700);
  assert.ok(text.endsWith('…'));
  assert.strictEqual(cutText('short'), 'short');
  assert.strictEqual(cutText('x'.repeat(700)).length, 700);
  assert.ok(!cutText('x'.repeat(700)).endsWith('…'));
});

// ---------- order and cap ----------

test('items sort oldest first by the time of the mention', async () => {
  const { body } = await run({
    mentions: [
      comment('new', { at: hoursAgo(2), task: 'T1' }),
      comment('old', { at: daysAgo(5), task: 'T2' }),
      comment('mid', { at: daysAgo(2), task: 'T3' }),
    ],
  });
  assert.deepStrictEqual(body.items.map(i => i.id), ['old', 'mid', 'new']);
  assert.deepStrictEqual(body.items.map(i => i.ageDays), [5, 2, 0]);
});

test('at most 15 items return and count holds the full total', async () => {
  const mentions = Array.from({ length: 20 }, (_, i) =>
    comment(`c${i}`, { task: `X${i}`, at: hoursAgo(1 + i) }));
  const { body } = await run({ mentions });
  assert.strictEqual(body.count, 20);
  assert.strictEqual(body.items.length, 15);
  // The 15 oldest of 20 come first, so c19 leads and c5 ends.
  assert.strictEqual(body.items[0].id, 'c19');
  assert.strictEqual(body.items[14].id, 'c5');
});

test('ageDays counts calendar days in the display time zone', async () => {
  // 2026-12-21 18:00 UTC is 12:00 in Chicago. 2026-12-20 05:00 UTC is Dec 19 in Chicago.
  const { body } = await run({
    mentions: [comment('a', { at: '2026-12-20T05:00:00Z' }), comment('b', { at: '2026-12-21T17:00:00Z', task: 'T2' })],
  });
  const age = Object.fromEntries(body.items.map(i => [i.id, i.ageDays]));
  assert.deepStrictEqual(age, { a: 2, b: 0 });
});

// ---------- paging and warnings ----------

test('the mention search reads at most 2 pages and warns when more remain', async () => {
  const page = n => Array.from({ length: 3 }, (_, i) => comment(`p${n}-${i}`, { task: `X${n}-${i}` }));
  const fetchFn = fakeFetch({ mentionPages: [page(1), page(2), page(3)] });
  const { svc } = makeService(fetchFn);
  const { body } = await svc.getRequests();
  assert.strictEqual(fetchFn.calls.length, 3); // 2 mention pages + 1 own call
  assert.strictEqual(new URL(fetchFn.calls[1].url).searchParams.get('page'), '2');
  assert.strictEqual(body.count, 6);
  assert.deepStrictEqual(body.warnings, ['mention search truncated']);
});

test('a full page of own comments adds a warning', async () => {
  const own = Array.from({ length: 100 }, (_, i) => comment(`o${i}`, { task: `Z${i}`, by: ME }));
  const { body } = await run({ mentions: [comment('c1')], own });
  assert.deepStrictEqual(body.warnings, ['own comments truncated']);
});

// ---------- errors and cache ----------

test('without TEAMWORK_TOKEN the service answers 503 and calls nothing', async () => {
  const fetchFn = fakeFetch({});
  const { svc } = makeService(fetchFn, { env: { TEAMWORK_SITE: 'acme.teamwork.com' } });
  const out = await svc.getRequests();
  assert.strictEqual(out.status, 503);
  assert.deepStrictEqual(out.body, { ok: false, error: 'not configured' });
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('a Teamwork failure gives 502, is not cached, and leaks no token', async () => {
  const failing = fakeFetch({ mentionError: new Error(`socket closed, Authorization: Basic ${TOKEN_B64} for ${TOKEN}`) });
  const { svc, logged } = makeService(failing);
  let out = await svc.getRequests();
  assert.strictEqual(out.status, 502);
  assert.strictEqual(out.body.ok, false);
  assert.ok(out.body.error.length > 0);
  const text = JSON.stringify(out.body) + logged.join('\n');
  assert.ok(!text.includes(TOKEN));
  assert.ok(!text.includes(TOKEN_B64));
  assert.ok(logged.length >= 1);

  // The error is not cached. The next call fetches again and can succeed.
  svc.setFetch(fakeFetch({ mentions: [comment('c1')] }));
  out = await svc.getRequests();
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.count, 1);
});

test('an HTTP error from Teamwork gives 502 and the own-comments call failing does too', async () => {
  let r = await run({ mentionError: Object.assign(new Error('x'), {}) });
  assert.strictEqual(r.out.status, 502);
  r = await run({ mentions: [comment('c1')], ownError: 500 });
  assert.strictEqual(r.out.status, 502);
  assert.strictEqual(r.body.error, 'Teamwork answered HTTP 500');
});

test('a call that never answers times out with 502', async () => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const svc = createTeamworkRequestsService({ env: { ...ENV }, fetchFn: hang, timeoutMs: 20, now: () => Date.parse(NOW_ISO) });
  const out = await svc.getRequests();
  assert.strictEqual(out.status, 502);
  assert.strictEqual(out.body.error, 'Teamwork did not answer in time');
});

test('a second call within 60 seconds uses the cache and makes no fetch', async () => {
  const { svc, clock, fetchFn } = await run({ mentions: [comment('c1')] });
  assert.strictEqual(fetchFn.calls.length, 2);
  clock.ms += 59 * 1000;
  const again = await svc.getRequests();
  assert.strictEqual(again.status, 200);
  assert.strictEqual(again.body.count, 1);
  assert.strictEqual(fetchFn.calls.length, 2);
  clock.ms += 2 * 1000;
  await svc.getRequests();
  assert.strictEqual(fetchFn.calls.length, 4);
});

test('reads at the same moment share one set of calls', async () => {
  const fetchFn = fakeFetch({ mentions: [comment('c1')] });
  const { svc } = makeService(fetchFn);
  const [a, b] = await Promise.all([svc.getRequests(), svc.getRequests()]);
  assert.strictEqual(a.status, 200);
  assert.strictEqual(b.status, 200);
  assert.strictEqual(fetchFn.calls.length, 2);
});

test('the token never appears in a success response or a log line', async () => {
  const { body, logged } = await run({ mentions: [comment('c1')] });
  const text = JSON.stringify(body) + logged.join('\n');
  assert.ok(!text.includes(TOKEN));
  assert.ok(!text.includes(TOKEN_B64));
  assert.ok(!/authorization/i.test(text));
});

// ---------- HTTP ----------

function request(port, method, path, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('end to end: auth, preflight, 503, 502, and the request list over HTTP', async t => {
  const saved = {};
  const keys = ['REPLY_KEY', 'TEAMWORK_TOKEN', 'TEAMWORK_SITE', 'TEAMWORK_USER_ID', 'DISPLAY_TIME_ZONE'];
  for (const k of keys) saved[k] = process.env[k];
  process.env.REPLY_KEY = 'e2e-reply-key';
  process.env.TEAMWORK_TOKEN = TOKEN;
  process.env.TEAMWORK_SITE = 'acme.teamwork.com';
  process.env.TEAMWORK_USER_ID = ME;
  delete process.env.DISPLAY_TIME_ZONE;

  const { server, requestsService } = require('../server');
  const nowIso = new Date().toISOString();
  const recent = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const fetchFn = fakeFetch({ mentions: [comment('c1', { at: recent })] });
  requestsService.setFetch(fetchFn);
  requestsService.clearCache();

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  t.after(() => new Promise(resolve => {
    console.error = origError;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    server.close(resolve);
  }));
  const seen = [];
  const send = async (method, path, opts) => {
    const r = await request(port, method, path, opts);
    seen.push(r.raw, JSON.stringify(r.headers));
    return r;
  };
  const auth = { headers: { 'X-Reply-Key': 'e2e-reply-key' } };

  // Preflight.
  let r = await send('OPTIONS', '/api/teamwork/requests');
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.strictEqual(r.headers['access-control-allow-methods'], 'GET, OPTIONS');
  assert.strictEqual(r.headers['access-control-allow-headers'], 'Content-Type, X-Reply-Key');

  // Wrong or missing key: 401, with CORS, and no Teamwork call.
  r = await send('GET', '/api/teamwork/requests');
  assert.strictEqual(r.status, 401);
  r = await send('GET', '/api/teamwork/requests', { headers: { 'X-Reply-Key': 'wrong' } });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.strictEqual(fetchFn.calls.length, 0);

  // Other methods.
  r = await send('POST', '/api/teamwork/requests', auth);
  assert.strictEqual(r.status, 405);

  // A valid key returns the list.
  r = await send('GET', '/api/teamwork/requests', auth);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(r.json.count, 1);
  assert.strictEqual(r.json.items[0].id, 'c1');
  assert.strictEqual(r.json.items[0].from, 'Priya Shah');
  assert.ok(r.json.fetchedAt >= nowIso);
  assert.strictEqual(fetchFn.calls.length, 2);

  // The cache answers the second read.
  r = await send('GET', '/api/teamwork/requests', auth);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(fetchFn.calls.length, 2);

  // A Teamwork failure gives 502.
  requestsService.clearCache();
  requestsService.setFetch(fakeFetch({ mentionError: new Error(`down ${TOKEN}`) }));
  r = await send('GET', '/api/teamwork/requests', auth);
  assert.strictEqual(r.status, 502);
  assert.strictEqual(r.json.ok, false);

  // No Teamwork token: 503. No reply key: 503.
  delete process.env.TEAMWORK_TOKEN;
  r = await send('GET', '/api/teamwork/requests', auth);
  assert.strictEqual(r.status, 503);
  process.env.TEAMWORK_TOKEN = TOKEN;
  delete process.env.REPLY_KEY;
  r = await send('GET', '/api/teamwork/requests', auth);
  assert.strictEqual(r.status, 503);

  // The token appears in no response, no header, and no log line.
  const everything = seen.join('\n') + errors.join('\n');
  assert.ok(!everything.includes(TOKEN));
  assert.ok(!everything.includes(TOKEN_B64));
});
