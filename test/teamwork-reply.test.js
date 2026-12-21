'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createTeamworkRequestsService } = require('../teamwork-requests');
const {
  createTeamworkReplyService,
  buildCommentHtml,
  escapeHtml,
  MAX_BODY_BYTES,
  DUPLICATE_WINDOW_MS,
  RATE_LIMIT_WINDOW_MS,
} = require('../teamwork-reply');

// ---------- helpers ----------

const TOKEN = 'tw-test-token-do-not-leak';
const TOKEN_B64 = Buffer.from(`${TOKEN}:x`).toString('base64');
const KEY = 'reply-key-for-tests';
const ME = '42';
const NOW_ISO = '2026-12-21T18:00:00Z';
const ENV = { TEAMWORK_TOKEN: TOKEN, TEAMWORK_SITE: 'acme.teamwork.com', TEAMWORK_USER_ID: ME };
const SECRET_TEXT = 'zebra-umbrella-phrase';

const hoursAgo = h => new Date(Date.parse(NOW_ISO) - h * 3600 * 1000).toISOString();

const mention = `<p><a href="/app/people/${ME}" data-mention="true">@Ames Plant</a> can you answer this?</p>`;

// A Teamwork comment in the shape the docs describe. Ids are digits.
function comment(id, task, by = '7') {
  return { id, object: { id: task, type: 'tasks' }, postedBy: by, postedDateTime: hoursAgo(5), htmlBody: mention };
}

function included() {
  return {
    users: {
      7: { id: 7, firstName: 'Priya', lastName: 'Shah' },
      8: { id: 8, firstName: 'Marcus', lastName: 'Lee' },
      42: { id: 42, firstName: 'Ames', lastName: 'Plant' },
    },
    tasks: {
      555: { id: 555, name: 'Review the header', projectId: 'P1' },
      556: { id: 556, name: 'Fix the footer', projectId: 'P2' },
    },
    projects: { P1: { id: 'P1', name: 'BAMPFA' }, P2: { id: 'P2', name: 'Credit Karma' } },
  };
}

// A fake Teamwork. A GET lists comments. A POST adds a comment. Every call is
// recorded. The `mentions` array can change between calls.
function fakeTeamwork({ mentions, postStatus = 201, postError, postBodyText = '{}' } = {}) {
  const state = { mentions: mentions || [comment('1001', '555'), comment('1002', '556', '8')] };
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === 'POST') {
      if (postError) throw postError;
      return {
        ok: postStatus >= 200 && postStatus < 300,
        status: postStatus,
        json: async () => ({ comment: { id: '999' }, note: postBodyText }),
        text: async () => postBodyText,
      };
    }
    const u = new URL(String(url));
    if (u.searchParams.has('notifiedUserIds')) {
      return { ok: true, status: 200, json: async () => ({ comments: state.mentions, included: included(), meta: { page: { hasMore: false } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ comments: [], included: included() }) };
  };
  fn.calls = calls;
  fn.posts = () => calls.filter(c => c.init.method === 'POST');
  fn.gets = () => calls.filter(c => c.init.method === 'GET');
  fn.state = state;
  return fn;
}

function makeServices(fetchFn, { env = ENV, keyState = 'ok', timeoutMs } = {}) {
  const clock = { ms: Date.parse(NOW_ISO) };
  const logged = [];
  const requests = createTeamworkRequestsService({
    env: { ...env }, now: () => clock.ms, fetchFn, log: m => logged.push(m),
  });
  const checkKey = provided => {
    if (keyState === 'unset') return 'unset';
    return provided === KEY ? 'ok' : 'bad';
  };
  const reply = createTeamworkReplyService({
    checkKey,
    getRequests: () => requests.getRequests(),
    clearCache: () => requests.clearCache(),
    fetchImpl: fetchFn,
    env: { ...env },
    now: () => clock.ms,
    log: m => logged.push(m),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { requests, reply, clock, logged };
}

const payload = (over = {}) => JSON.stringify({
  key: KEY, taskId: '555', commentId: '1001', text: 'Looks good to me.', ...over,
});

function setup(fetchOpts, svcOpts) {
  const fetchFn = fakeTeamwork(fetchOpts);
  const s = makeServices(fetchFn, svcOpts);
  return { fetchFn, ...s };
}

// ---------- the post ----------

test('a reply posts one comment to the right URL with the right body and Basic auth', async () => {
  const { fetchFn, reply } = setup();
  const out = await reply.handle(payload());
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(Object.keys(out.body).sort(), ['ok', 'postedAt']);
  assert.strictEqual(out.body.ok, true);
  assert.strictEqual(out.body.postedAt, new Date(NOW_ISO).toISOString());

  const posts = fetchFn.posts();
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].url, 'https://acme.teamwork.com/projects/api/v3/tasks/555/comments.json');
  assert.strictEqual(posts[0].init.method, 'POST');
  assert.strictEqual(posts[0].init.headers.Authorization, `Basic ${TOKEN_B64}`);
  assert.strictEqual(posts[0].init.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(posts[0].init.body), {
    comment: {
      body: '<a href="/app/people/7" data-mention="true">@Priya Shah</a> Looks good to me.',
      contentType: 'HTML',
      parseMentions: true,
    },
    commentOptions: { parseMentions: true },
  });
});

test('the response never carries the new comment id', async () => {
  const { reply } = setup();
  const out = await reply.handle(payload());
  assert.ok(!JSON.stringify(out.body).includes('999'));
});

test('the asker id and name come from the list, not from the request body', async () => {
  const { fetchFn, reply } = setup();
  const out = await reply.handle(payload({ fromId: '8', from: 'Mallory', askerId: '8', mentionId: '8' }));
  assert.strictEqual(out.status, 200);
  const sent = JSON.parse(fetchFn.posts()[0].init.body);
  assert.ok(sent.comment.body.startsWith('<a href="/app/people/7" data-mention="true">@Priya Shah</a> '));
  assert.ok(!sent.comment.body.includes('Mallory'));
  assert.ok(!sent.comment.body.includes('/people/8'));
});

test('a second request in the list uses its own asker', async () => {
  const { fetchFn, reply } = setup();
  await reply.handle(payload({ taskId: '556', commentId: '1002' }));
  const sent = JSON.parse(fetchFn.posts()[0].init.body);
  assert.ok(sent.comment.body.startsWith('<a href="/app/people/8" data-mention="true">@Marcus Lee</a> '));
});

// ---------- escaping ----------

test('the reply text is HTML-escaped, so a script tag and an ampersand are safe', async () => {
  const { fetchFn, reply } = setup();
  const text = `<script>alert("x")</script> Tom & Jerry's <b>bold</b>\nsecond line`;
  const out = await reply.handle(payload({ text }));
  assert.strictEqual(out.status, 200);
  const html = JSON.parse(fetchFn.posts()[0].init.body).comment.body;
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('<b>'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('Tom &amp; Jerry&#39;s'));
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;<br>second line'));
  // The only tags in the body are the mention link and the line break.
  const tags = html.match(/<[^>]*>/g);
  assert.deepStrictEqual(tags, ['<a href="/app/people/7" data-mention="true">', '</a>', '<br>']);
});

test('an @ in the reply text is written as an entity, so it cannot mention someone else', async () => {
  const { fetchFn, reply } = setup();
  await reply.handle(payload({ text: 'please ask @MarcusL about it' }));
  const html = JSON.parse(fetchFn.posts()[0].init.body).comment.body;
  assert.ok(html.includes('ask &#64;MarcusL about it'));
  assert.strictEqual(html.match(/@/g).length, 1); // only the asker's mention
});

test('the asker name is escaped too', () => {
  const html = buildCommentHtml('7', 'Eve <img src=x> "O\'Neil"', 'hi');
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x&gt;'));
  assert.strictEqual(escapeHtml(`&<>"'@`), '&amp;&lt;&gt;&quot;&#39;&#64;');
});

// ---------- the current-request check ----------

test('403 for a pair that is not in the list, after one fresh read, and nothing is posted', async () => {
  const { fetchFn, reply } = setup();
  assert.strictEqual((await reply.handle(payload())).status, 200); // warms the cache and clears it
  const before = fetchFn.gets().length;
  const out = await reply.handle(payload({ taskId: '777', commentId: '1003', text: 'other' }));
  assert.strictEqual(out.status, 403);
  assert.deepStrictEqual(out.body, { ok: false, error: 'not a current request' });
  // One list read costs 2 GET calls. The cache was empty, so the first read was fresh. The check then reads once more, and no further.
  assert.strictEqual(fetchFn.gets().length - before, 4);
  assert.strictEqual(fetchFn.posts().length, 1);
});

test('a cached list that lacks the pair is refreshed once before the 403', async () => {
  const { fetchFn, requests, reply } = setup();
  await requests.getRequests(); // fills the cache: 2 GET calls
  assert.strictEqual(fetchFn.gets().length, 2);
  const out = await reply.handle(payload({ taskId: '777', commentId: '1003' }));
  assert.strictEqual(out.status, 403);
  assert.strictEqual(fetchFn.gets().length, 4); // exactly one more read
  assert.strictEqual(fetchFn.posts().length, 0);
});

test('a request that arrived after the cache was filled is found by the fresh read', async () => {
  const { fetchFn, requests, reply } = setup();
  await requests.getRequests();
  fetchFn.state.mentions = [...fetchFn.state.mentions, comment('1003', '557')];
  const out = await reply.handle(payload({ taskId: '557', commentId: '1003' }));
  assert.strictEqual(out.status, 200);
  assert.strictEqual(fetchFn.posts().length, 1);
});

test('a cached list that has the pair is not read again', async () => {
  const { fetchFn, requests, reply } = setup();
  await requests.getRequests();
  await reply.handle(payload());
  assert.strictEqual(fetchFn.gets().length, 2);
});

test('the task and the comment must match as a pair', async () => {
  const { fetchFn, reply } = setup();
  let out = await reply.handle(payload({ taskId: '556', commentId: '1001' }));
  assert.strictEqual(out.status, 403);
  out = await reply.handle(payload({ taskId: '555', commentId: '1002', text: 'x' }));
  assert.strictEqual(out.status, 403);
  assert.strictEqual(fetchFn.posts().length, 0);
});

test('an item without an asker id is refused with 403', async () => {
  const fetchFn = fakeTeamwork();
  const reply = createTeamworkReplyService({
    checkKey: k => (k === KEY ? 'ok' : 'bad'),
    getRequests: async () => ({ status: 200, body: { items: [{ id: '1001', taskId: '555', from: 'Someone', fromId: '' }] } }),
    clearCache: () => {},
    fetchImpl: fetchFn,
    env: { ...ENV },
  });
  const out = await reply.handle(payload());
  assert.strictEqual(out.status, 403);
  assert.strictEqual(fetchFn.posts().length, 0);
});

test('a failed list read gives 502, and an unconfigured list gives 503, with no post', async () => {
  const run = async getRequests => {
    const fetchFn = fakeTeamwork();
    const reply = createTeamworkReplyService({
      checkKey: k => (k === KEY ? 'ok' : 'bad'), getRequests, clearCache: () => {}, fetchImpl: fetchFn, env: { ...ENV },
    });
    const out = await reply.handle(payload());
    assert.strictEqual(fetchFn.posts().length, 0);
    return out;
  };
  assert.strictEqual((await run(async () => ({ status: 502, body: { ok: false, error: `down ${TOKEN}` } }))).status, 502);
  assert.strictEqual((await run(async () => { throw new Error(`down ${TOKEN}`); })).status, 502);
  assert.strictEqual((await run(async () => ({ status: 503, body: { ok: false } }))).status, 503);
  const out = await run(async () => ({ status: 502, body: { ok: false, error: `down ${TOKEN}` } }));
  assert.ok(!JSON.stringify(out.body).includes(TOKEN));
});

// ---------- input and auth ----------

test('400 for bad JSON and for a body that is not an object', async () => {
  const { fetchFn, reply } = setup();
  for (const raw of ['{nope', '', '[]', 'null', '"text"', '12']) {
    const out = await reply.handle(raw);
    assert.strictEqual(out.status, 400, raw);
    assert.strictEqual(out.body.ok, false);
  }
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('400 for a task id or comment id that is not digits', async () => {
  const { fetchFn, reply } = setup();
  const bad = ['', 'abc', '12a', '1 2', '-5', '1.5', '../1', '555/comments', 555, null, ['555'], '1'.repeat(30)];
  for (const v of bad) {
    assert.strictEqual((await reply.handle(payload({ taskId: v }))).status, 400, `taskId ${JSON.stringify(v)}`);
    assert.strictEqual((await reply.handle(payload({ commentId: v }))).status, 400, `commentId ${JSON.stringify(v)}`);
  }
  const noTask = JSON.stringify({ key: KEY, commentId: '1001', text: 'hi' });
  assert.strictEqual((await reply.handle(noTask)).status, 400);
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('400 for empty text after trimming, missing text, and text that is not a string', async () => {
  const { fetchFn, reply } = setup();
  for (const text of ['', '   ', '\n\t ', undefined, null, 5, ['hi']]) {
    const out = await reply.handle(payload({ text }));
    assert.strictEqual(out.status, 400, JSON.stringify(text));
  }
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('text over 2000 characters is 400, and exactly 2000 passes', async () => {
  const { fetchFn, reply } = setup();
  let out = await reply.handle(payload({ text: 'a'.repeat(2001) }));
  assert.strictEqual(out.status, 400);
  assert.match(out.body.error, /2000/);
  assert.strictEqual(fetchFn.calls.length, 0);
  // The limit counts characters, not code units. An emoji is one character.
  out = await reply.handle(payload({ text: '😀'.repeat(2000) }));
  assert.strictEqual(out.status, 200);
  out = await reply.handle(payload({ text: `  ${'b'.repeat(2000)}  ` }));
  assert.strictEqual(out.status, 200);
});

test('the sent text is trimmed', async () => {
  const { fetchFn, reply } = setup();
  await reply.handle(payload({ text: '   Sounds good.  \n' }));
  const html = JSON.parse(fetchFn.posts()[0].init.body).comment.body;
  assert.ok(html.endsWith('</a> Sounds good.'));
});

test('401 for a wrong or missing key, with no Teamwork call', async () => {
  const { fetchFn, reply } = setup();
  assert.strictEqual((await reply.handle(payload({ key: 'wrong' }))).status, 401);
  assert.strictEqual((await reply.handle(payload({ key: undefined }))).status, 401);
  assert.strictEqual((await reply.handle(payload({ key: 12 }))).status, 401);
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('503 when REPLY_KEY is unset or TEAMWORK_TOKEN is unset, before any other check', async () => {
  let s = setup({}, { keyState: 'unset' });
  assert.strictEqual((await s.reply.handle(payload())).status, 503);
  assert.strictEqual((await s.reply.handle('{nope')).status, 503);
  assert.strictEqual(s.fetchFn.calls.length, 0);

  s = setup({}, { env: { ...ENV, TEAMWORK_TOKEN: '' } });
  assert.strictEqual((await s.reply.handle(payload())).status, 503);
  assert.strictEqual((await s.reply.handle(payload({ key: 'wrong' }))).status, 503);
  assert.strictEqual(s.fetchFn.calls.length, 0);
});

test('401 comes before the input checks, and 400 comes before the list check', async () => {
  const { fetchFn, reply } = setup();
  assert.strictEqual((await reply.handle(payload({ key: 'wrong', text: '' }))).status, 401);
  assert.strictEqual((await reply.handle(payload({ taskId: '999', commentId: 'x' }))).status, 400);
  assert.strictEqual(fetchFn.calls.length, 0);
});

// ---------- duplicates ----------

test('409 for the same task and the same text within 2 minutes, then allowed after', async () => {
  const { fetchFn, reply, clock } = setup();
  assert.strictEqual((await reply.handle(payload())).status, 200);
  clock.ms += DUPLICATE_WINDOW_MS - 1000;
  let out = await reply.handle(payload());
  assert.strictEqual(out.status, 409);
  assert.strictEqual(fetchFn.posts().length, 1);
  // Surrounding spaces do not make a new text.
  out = await reply.handle(payload({ text: '  Looks good to me.  ' }));
  assert.strictEqual(out.status, 409);
  clock.ms += 2000;
  out = await reply.handle(payload());
  assert.strictEqual(out.status, 200);
  assert.strictEqual(fetchFn.posts().length, 2);
});

test('a different text on the same task, or the same text on another task, is not a duplicate', async () => {
  const { fetchFn, reply } = setup();
  assert.strictEqual((await reply.handle(payload())).status, 200);
  assert.strictEqual((await reply.handle(payload({ text: 'Another answer.' }))).status, 200);
  assert.strictEqual((await reply.handle(payload({ taskId: '556', commentId: '1002' }))).status, 200);
  assert.strictEqual(fetchFn.posts().length, 3);
});

test('two requests sent at the same moment post once', async () => {
  const { fetchFn, reply } = setup();
  const [a, b] = await Promise.all([reply.handle(payload()), reply.handle(payload())]);
  assert.deepStrictEqual([a.status, b.status].sort(), [200, 409]);
  assert.strictEqual(fetchFn.posts().length, 1);
});

// ---------- rate limit ----------

test('429 on the 11th reply in an hour, with Retry-After, and recovery after the hour', async () => {
  const { fetchFn, reply, clock } = setup();
  for (let i = 1; i <= 10; i++) {
    clock.ms += 1000;
    const out = await reply.handle(payload({ text: `answer ${i}` }));
    assert.strictEqual(out.status, 200, `reply ${i}`);
  }
  clock.ms += 1000;
  const out = await reply.handle(payload({ text: 'answer 11' }));
  assert.strictEqual(out.status, 429);
  assert.ok(Number(out.headers['Retry-After']) > 0);
  assert.strictEqual(fetchFn.posts().length, 10);

  clock.ms += RATE_LIMIT_WINDOW_MS; // the first reply is now more than an hour old
  const again = await reply.handle(payload({ text: 'answer 11' }));
  assert.strictEqual(again.status, 200);
  assert.strictEqual(fetchFn.posts().length, 11);
});

test('rejected requests do not use a rate slot', async () => {
  const { fetchFn, reply } = setup();
  for (let i = 1; i <= 9; i++) {
    assert.strictEqual((await reply.handle(payload({ text: `answer ${i}` }))).status, 200);
  }
  // 5 duplicates (409), then 401, 400, and 403 refusals, 20 in all.
  for (let i = 0; i < 5; i++) assert.strictEqual((await reply.handle(payload({ text: 'answer 3' }))).status, 409);
  for (let i = 0; i < 5; i++) assert.strictEqual((await reply.handle(payload({ key: 'wrong' }))).status, 401);
  for (let i = 0; i < 5; i++) assert.strictEqual((await reply.handle(payload({ text: ' ' }))).status, 400);
  for (let i = 0; i < 5; i++) assert.strictEqual((await reply.handle(payload({ taskId: '888', commentId: '1' }))).status, 403);
  // Only 9 slots are used, so the 10th reply works and the 11th does not.
  assert.strictEqual((await reply.handle(payload({ text: 'answer 10' }))).status, 200);
  assert.strictEqual((await reply.handle(payload({ text: 'answer 11' }))).status, 429);
  assert.strictEqual(fetchFn.posts().length, 10);
});

// ---------- Teamwork failures ----------

test('502 on a Teamwork failure leaks neither the token nor the Authorization header', async () => {
  const cases = [
    { postStatus: 500, postBodyText: `error ${TOKEN} ${TOKEN_B64} Authorization: Basic ${TOKEN_B64}` },
    { postStatus: 403, postBodyText: `forbidden ${TOKEN}` },
    { postError: new Error(`connect failed ${TOKEN} Basic ${TOKEN_B64}`) },
  ];
  for (const opts of cases) {
    const { reply, logged } = setup(opts);
    const out = await reply.handle(payload());
    assert.strictEqual(out.status, 502);
    assert.strictEqual(out.body.ok, false);
    const everything = JSON.stringify(out) + logged.join('\n');
    assert.ok(!everything.includes(TOKEN));
    assert.ok(!everything.includes(TOKEN_B64));
    assert.ok(!/authorization/i.test(everything));
  }
});

test('a failure logs the status code and the task id only', async () => {
  const { reply, logged } = setup({ postStatus: 500 });
  await reply.handle(payload());
  assert.deepStrictEqual(logged, ['teamwork reply failed: status 500 task 555']);
});

test('after a 4xx answer the user may try again, after a 5xx or a network error the duplicate guard stays', async () => {
  let s = setup({ postStatus: 422 });
  assert.strictEqual((await s.reply.handle(payload())).status, 502);
  assert.strictEqual((await s.reply.handle(payload())).status, 502); // tried again, not 409
  assert.strictEqual(s.fetchFn.posts().length, 2);

  for (const opts of [{ postStatus: 503 }, { postError: new Error('reset') }]) {
    s = setup(opts);
    assert.strictEqual((await s.reply.handle(payload())).status, 502);
    assert.strictEqual((await s.reply.handle(payload())).status, 409);
    assert.strictEqual(s.fetchFn.posts().length, 1);
  }
});

test('a Teamwork call that never answers ends with 502 after the timeout', async () => {
  const hang = async (url, init) => {
    if (init.method === 'POST') {
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    return fakeTeamwork()(url, init);
  };
  const s = makeServices(hang, { timeoutMs: 20 });
  const out = await s.reply.handle(payload());
  assert.strictEqual(out.status, 502);
  assert.match(out.body.error, /in time/);
  assert.deepStrictEqual(s.logged, ['teamwork reply failed: timeout task 555']);
});

// ---------- the reply text stays private ----------

test('the reply text never appears in a log line or a response, on success or on failure', async () => {
  const outputs = [];
  for (const opts of [{}, { postStatus: 500, postBodyText: SECRET_TEXT }, { postError: new Error(SECRET_TEXT) }]) {
    const { reply, logged } = setup(opts);
    const out = await reply.handle(payload({ text: SECRET_TEXT }));
    outputs.push(JSON.stringify(out), logged.join('\n'));
  }
  const rejects = setup();
  for (const raw of [payload({ text: SECRET_TEXT, key: 'wrong' }), payload({ text: SECRET_TEXT, taskId: '1' }),
    payload({ text: SECRET_TEXT, taskId: 'x' })]) {
    outputs.push(JSON.stringify(await rejects.reply.handle(raw)));
  }
  outputs.push(rejects.logged.join('\n'));
  assert.ok(!outputs.join('\n').includes(SECRET_TEXT));
});

// ---------- the cache ----------

test('the requests cache is cleared after a successful post, and only then', async () => {
  const { fetchFn, requests, reply } = setup();
  await requests.getRequests();
  await requests.getRequests();
  assert.strictEqual(fetchFn.gets().length, 2); // the second read came from the cache

  assert.strictEqual((await reply.handle(payload())).status, 200);
  assert.strictEqual(fetchFn.gets().length, 2); // the post itself reads nothing

  await requests.getRequests();
  assert.strictEqual(fetchFn.gets().length, 4); // the next read goes to Teamwork

  // A failed post keeps the cache.
  const failing = setup({ postStatus: 500 });
  await failing.requests.getRequests();
  await failing.reply.handle(payload());
  await failing.requests.getRequests();
  assert.strictEqual(failing.fetchFn.gets().length, 2);
});

// ---------- HTTP ----------

function request(port, method, path, { headers = {}, body } = {}) {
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('end to end over HTTP: preflight, methods, 401, 400, 413, 403, 409, the post, and 503', async t => {
  const saved = {};
  const keys = ['REPLY_KEY', 'TEAMWORK_TOKEN', 'TEAMWORK_SITE', 'TEAMWORK_USER_ID', 'DISPLAY_TIME_ZONE'];
  for (const k of keys) saved[k] = process.env[k];
  process.env.REPLY_KEY = KEY;
  process.env.TEAMWORK_TOKEN = TOKEN;
  process.env.TEAMWORK_SITE = 'acme.teamwork.com';
  process.env.TEAMWORK_USER_ID = ME;
  delete process.env.DISPLAY_TIME_ZONE;

  const { server, requestsService, replyService } = require('../server');
  // The server clock is real. A comment from 3 hours ago is inside the 7 day window.
  const live = comment('1001', '555');
  live.postedDateTime = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const fetchFn = fakeTeamwork({ mentions: [live] });
  requestsService.setFetch(fetchFn);
  requestsService.clearCache();
  replyService.setFetch(fetchFn);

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
  const json = { 'Content-Type': 'application/json' };
  const post = body => send('POST', '/api/teamwork/reply', { headers: json, body });

  // CORS preflight.
  let r = await send('OPTIONS', '/api/teamwork/reply', {
    headers: {
      Origin: 'https://example.test',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.match(r.headers['access-control-allow-methods'], /POST/);
  assert.match(r.headers['access-control-allow-headers'], /Content-Type/i);

  r = await send('GET', '/api/teamwork/reply');
  assert.strictEqual(r.status, 405);

  r = await post(payload({ key: 'nope' }));
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  r = await post('{nope');
  assert.strictEqual(r.status, 400);

  r = await post(payload({ taskId: 'abc' }));
  assert.strictEqual(r.status, 400);

  // Over 10 KB.
  r = await post(payload({ text: 'a'.repeat(MAX_BODY_BYTES + 10) })).catch(err => ({ status: 'connection error', err }));
  assert.ok(r.status === 413 || r.status === 'connection error');
  assert.strictEqual(fetchFn.posts().length, 0);

  r = await post(payload({ taskId: '777', commentId: '1' }));
  assert.strictEqual(r.status, 403);
  assert.deepStrictEqual(r.json, { ok: false, error: 'not a current request' });

  // The post.
  r = await post(payload({ text: SECRET_TEXT }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.strictEqual(r.json.ok, true);
  assert.ok(!Number.isNaN(Date.parse(r.json.postedAt)));
  assert.strictEqual(fetchFn.posts().length, 1);
  assert.strictEqual(fetchFn.posts()[0].url, 'https://acme.teamwork.com/projects/api/v3/tasks/555/comments.json');

  r = await post(payload({ text: SECRET_TEXT }));
  assert.strictEqual(r.status, 409);
  assert.strictEqual(fetchFn.posts().length, 1);

  // 503 when the reply key or the token is unset.
  delete process.env.TEAMWORK_TOKEN;
  r = await post(payload({ text: 'again' }));
  assert.strictEqual(r.status, 503);
  process.env.TEAMWORK_TOKEN = TOKEN;
  delete process.env.REPLY_KEY;
  r = await post(payload({ text: 'again' }));
  assert.strictEqual(r.status, 503);

  const everything = seen.join('\n') + errors.join('\n');
  assert.ok(!everything.includes(TOKEN));
  assert.ok(!everything.includes(TOKEN_B64));
  assert.ok(!everything.includes(SECRET_TEXT));
});
