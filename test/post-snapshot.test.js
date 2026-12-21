'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scheduled', 'post-snapshot.mjs');
const KEY = 'throwaway-test-key-4f9a2c';

// ---------- helpers ----------

function snapshotBody(overrides = {}) {
  return {
    weekStart: '2026-12-21',
    timeZone: 'America/Chicago',
    generatedAt: '2026-12-21T12:45:00Z',
    workingDays: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
    leaveDates: ['2026-12-25'],
    dayHours: { '2026-12-21': 9, '2026-12-22': 9, '2026-12-23': 9, '2026-12-24': 9 },
    rows: [
      { id: 'bampfa', label: 'BAMPFA', group: 'project', allocated: 16, perDay: 4, teamworkProjectIds: [466473] },
      { id: 'internal', label: 'Company/Internal', group: 'overhead', planned: 1.5, teamworkProjectIds: [465538] },
    ],
    events: [
      { date: '2026-12-21', start: '09:30', end: '10:00', title: 'Team sync', category: 'internal', rsvp: 'accepted' },
      { date: '2026-12-22', start: '11:00', end: '11:30', title: 'Planning', category: 'project', rsvp: 'needsAction' },
    ],
    ...overrides,
  };
}

// A fresh temp folder. It serves as the home folder, so the real key file is never read.
function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'myday-test-'));
}

function writeSnapshot(home, body) {
  const file = path.join(home, 'snapshot.json');
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}

// Runs the script and collects its output. Async, because the test server
// runs in this same process and must keep answering.
function run(args, { home, key, env = {} }) {
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home, MYDAY_RETRY_MS: '50', ...env };
  delete childEnv.MYDAY_REPLY_KEY;
  delete childEnv.MYDAY_URL;
  if (key) childEnv.MYDAY_REPLY_KEY = key;
  Object.assign(childEnv, env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      // Every run must keep the key out of its output.
      for (const secret of [KEY, 'file-key-8d1e']) {
        assert.ok(!stdout.includes(secret), 'key leaked to stdout');
        assert.ok(!stderr.includes(secret), 'key leaked to stderr');
      }
      resolve({ code, stdout, stderr });
    });
  });
}

// A small server with scripted answers. Records each request body.
async function scriptedServer(answers) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, body: raw });
      const [status, text] = answers[Math.min(seen.length - 1, answers.length - 1)];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(text);
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    url: `http://127.0.0.1:${srv.address().port}`,
    close: () => new Promise(resolve => srv.close(resolve)),
  };
}

// ---------- dry run and validation ----------

test('dry run on a valid snapshot exits 0 and needs no key', async () => {
  const home = makeHome();
  const file = writeSnapshot(home, snapshotBody());
  const r = await run([file, '--dry-run'], { home });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stdout, /^dry-run ok week=2026-12-21 rows=2 events=2 needsReply=1\s*$/);
});

test('an invalid snapshot exits 2 and names the bad field', async () => {
  const home = makeHome();
  const body = snapshotBody();
  body.rows[0].label = 'This label is much too long to fit';
  const file = writeSnapshot(home, body);
  const r = await run([file, '--dry-run'], { home });
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /rows\[0\]\.label/);
});

test('invalid snapshots also exit 2 when posting, before any key check', async () => {
  const home = makeHome();
  const file = writeSnapshot(home, snapshotBody({ weekStart: '2026-12-22' }));
  const r = await run([file], { home });
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /weekStart/);
});

test('a file that is not JSON exits 2', async () => {
  const home = makeHome();
  const file = writeSnapshot(home, '{ not json');
  const r = await run([file, '--dry-run'], { home });
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /not valid JSON/);
});

test('a missing file argument exits 2', async () => {
  const home = makeHome();
  const r = await run([], { home });
  assert.strictEqual(r.code, 2);
});

// ---------- the key ----------

test('a missing key exits 3 and says where to create the key file', async () => {
  const home = makeHome();
  const file = writeSnapshot(home, snapshotBody());
  const r = await run([file], { home });
  assert.strictEqual(r.code, 3);
  assert.match(r.stderr, /reply-key\.txt/);
  assert.match(r.stderr, /\.my-day/);
});

test('an empty key file counts as a missing key', async () => {
  const home = makeHome();
  fs.mkdirSync(path.join(home, '.my-day'));
  fs.writeFileSync(path.join(home, '.my-day', 'reply-key.txt'), '  \n');
  const file = writeSnapshot(home, snapshotBody());
  const r = await run([file], { home });
  assert.strictEqual(r.code, 3);
});

// ---------- posting ----------

test('end to end: posts to the real server and GET /api/day returns the rows', async () => {
  const saved = {};
  for (const k of ['REPLY_KEY', 'TEAMWORK_TOKEN', 'TEAMWORK_SITE', 'TEAMWORK_USER_ID']) saved[k] = process.env[k];
  process.env.REPLY_KEY = KEY;
  delete process.env.TEAMWORK_TOKEN; // No Teamwork calls. Hours stay null.
  delete process.env.TEAMWORK_SITE;
  delete process.env.TEAMWORK_USER_ID;

  const { server } = require('../server');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = makeHome();
    const file = writeSnapshot(home, snapshotBody());

    // Key from the environment.
    const r = await run([file, '--url', base], { home, key: KEY });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /^ok snapshotAt=\d{4}-\d{2}-\d{2}T\S+ rows=2\s*$/);

    const res = await fetch(`${base}/api/day`, { headers: { 'X-Reply-Key': KEY } });
    assert.strictEqual(res.status, 200);
    const day = await res.json();
    assert.deepStrictEqual(day.rows.map(x => x.id), ['bampfa', 'internal']);
    assert.strictEqual(day.weekStart, '2026-12-21');
    assert.strictEqual(day.needsReplyCount, 1);
    assert.ok(day.warnings.includes('Teamwork not configured'));

    // Key from the key file, with spaces and a trailing newline. The base URL comes from MYDAY_URL.
    fs.mkdirSync(path.join(home, '.my-day'));
    fs.writeFileSync(path.join(home, '.my-day', 'reply-key.txt'), `  ${KEY}  \r\n`);
    const second = await run([file], { home, env: { MYDAY_URL: base } });
    assert.strictEqual(second.code, 0, second.stderr);
    assert.match(second.stdout, /^ok snapshotAt=/);

    // A wrong key gets 401 and no retry. The key stays out of the output.
    const wrong = await run([file, '--url', base], { home, key: 'file-key-8d1e' });
    assert.strictEqual(wrong.code, 1);
    assert.match(wrong.stderr, /^error 401 /);
  } finally {
    await new Promise(resolve => server.close(resolve));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('a 4xx answer is not retried and prints the server text', async () => {
  const srv = await scriptedServer([[400, JSON.stringify({ ok: false, error: 'invalid rows[0].label: too long' })]]);
  try {
    const home = makeHome();
    const file = writeSnapshot(home, snapshotBody());
    const r = await run([file, '--url', srv.url], { home, key: KEY });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /^error 400 invalid rows\[0\]\.label: too long/);
    assert.strictEqual(srv.seen.length, 1);
  } finally {
    await srv.close();
  }
});

test('a 5xx answer is retried once, then succeeds', async () => {
  const srv = await scriptedServer([
    [503, JSON.stringify({ ok: false, error: 'waking up' })],
    [200, JSON.stringify({ ok: true, snapshotAt: '2026-12-21T13:00:00.000Z' })],
  ]);
  try {
    const home = makeHome();
    const file = writeSnapshot(home, snapshotBody());
    const r = await run([file, '--url', srv.url], { home, key: KEY });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), 'ok snapshotAt=2026-12-21T13:00:00.000Z rows=2');
    assert.strictEqual(srv.seen.length, 2);
    assert.strictEqual(JSON.parse(srv.seen[0].body).key, KEY);
    assert.strictEqual(srv.seen[0].url, '/api/day/snapshot');
  } finally {
    await srv.close();
  }
});

test('two 5xx answers stop after one retry', async () => {
  const srv = await scriptedServer([[500, 'server error']]);
  try {
    const home = makeHome();
    const file = writeSnapshot(home, snapshotBody());
    const r = await run([file, '--url', srv.url], { home, key: KEY });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /^error 500 server error/);
    assert.strictEqual(srv.seen.length, 2);
  } finally {
    await srv.close();
  }
});

test('a server that echoes the key never shows it in the output', async () => {
  const srv = await scriptedServer([[400, JSON.stringify({ ok: false, error: `bad key ${KEY}` })]]);
  try {
    const home = makeHome();
    const file = writeSnapshot(home, snapshotBody());
    const r = await run([file, '--url', srv.url], { home, key: KEY });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /\[key\]/);
  } finally {
    await srv.close();
  }
});

test('an unreachable server exits 1 after one retry, without the key', async () => {
  // Find a free port, then close it so nothing listens there.
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const home = makeHome();
  const file = writeSnapshot(home, snapshotBody());
  const r = await run([file, '--url', `http://127.0.0.1:${port}`], { home, key: KEY });
  assert.strictEqual(r.code, 1);
  assert.match(r.stderr, /^error network /);
});
