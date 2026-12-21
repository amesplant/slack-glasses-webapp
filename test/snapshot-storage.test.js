'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDayService } = require('../day');

// ---------- helpers ----------

const KEY = 'throwaway-test-key-4f9a2c';

function snapshotBody(overrides = {}) {
  return {
    weekStart: '2026-12-21',
    timeZone: 'America/Chicago',
    generatedAt: '2026-12-21T12:45:00Z',
    workingDays: ['2026-12-21', '2026-12-22'],
    leaveDates: ['2026-12-25'],
    dayHours: { '2026-12-21': 9, '2026-12-22': 9 },
    rows: [
      { id: 'bampfa', label: 'BAMPFA', group: 'project', allocated: 16, teamworkProjectIds: [466473] },
      { id: 'internal', label: 'Company/Internal', group: 'overhead', planned: 1.5, teamworkProjectIds: [] },
    ],
    events: [
      { date: '2026-12-21', start: '09:30', end: '10:00', title: 'Team sync', rsvp: 'accepted' },
    ],
    ...overrides,
  };
}

// A fresh temp folder. The test removes it when it ends.
function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myday-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// No Teamwork token, so no network call happens.
function makeService({ file, nowIso = '2026-12-21T12:46:00Z', env } = {}) {
  const logged = [];
  const svc = createDayService({
    env: env || (file ? { SNAPSHOT_FILE: file } : {}),
    now: () => Date.parse(nowIso),
    log: m => logged.push(m),
  });
  return { svc, logged };
}

// ---------- saving ----------

test('an accepted POST saves the snapshot and the post time', t => {
  const file = path.join(makeDir(t), 'snap.json');
  const { svc } = makeService({ file });
  const result = svc.ingestSnapshot(snapshotBody());
  assert.strictEqual(result.ok, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.snapshotAt, '2026-12-21T12:46:00.000Z');
  assert.strictEqual(saved.snapshot.weekStart, '2026-12-21');
  assert.deepStrictEqual(saved.snapshot.rows.map(r => r.id), ['bampfa', 'internal']);
});

test('a rejected POST does not touch the file', t => {
  const file = path.join(makeDir(t), 'snap.json');
  const { svc } = makeService({ file });
  svc.ingestSnapshot(snapshotBody());
  const before = fs.readFileSync(file, 'utf8');
  const result = svc.ingestSnapshot(snapshotBody({ weekStart: '2026-12-22' }));
  assert.strictEqual(result.ok, false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('the option creates a missing parent folder', t => {
  const file = path.join(makeDir(t), 'a', 'b', 'snap.json');
  const svc = createDayService({ snapshotFile: file, env: {}, log: () => {} });
  svc.ingestSnapshot(snapshotBody());
  assert.ok(fs.existsSync(file));
});

test('the write leaves no .tmp file behind', t => {
  const dir = makeDir(t);
  const file = path.join(dir, 'snap.json');
  const { svc } = makeService({ file });
  svc.ingestSnapshot(snapshotBody());
  svc.ingestSnapshot(snapshotBody({ weekStart: '2026-12-14' }));
  assert.deepStrictEqual(fs.readdirSync(dir), ['snap.json']);
});

test('the file holds no reply key', t => {
  const file = path.join(makeDir(t), 'snap.json');
  const { svc } = makeService({ file });
  // The server passes the body without the key, but a stray key field must not reach the file either.
  svc.ingestSnapshot({ ...snapshotBody(), key: KEY, replyKey: KEY });
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes(KEY));
  assert.ok(!/"key"|replyKey/i.test(text));
});

// ---------- restoring ----------

test('a fresh service restores the snapshot from the same file', async t => {
  const file = path.join(makeDir(t), 'snap.json');
  makeService({ file }).svc.ingestSnapshot(snapshotBody());

  // Restart later the same day. The restored snapshot keeps the original post time.
  const { svc } = makeService({ file, nowIso: '2026-12-21T20:00:00Z' });
  const day = await svc.getDay();
  assert.deepStrictEqual(day.rows.map(r => r.id), ['bampfa', 'internal']);
  assert.strictEqual(day.snapshotAt, '2026-12-21T12:46:00.000Z');
  assert.strictEqual(day.stale, false);
  assert.ok(!day.warnings.includes('No snapshot yet'));
});

test('a restored snapshot from an earlier week is stale and keeps its age', async t => {
  const file = path.join(makeDir(t), 'snap.json');
  makeService({ file }).svc.ingestSnapshot(snapshotBody());
  const { svc } = makeService({ file, nowIso: '2026-12-29T12:00:00Z' });
  const day = await svc.getDay();
  assert.strictEqual(day.snapshotAt, '2026-12-21T12:46:00.000Z');
  assert.strictEqual(day.stale, true);
  assert.ok(day.warnings.includes('Snapshot is for the week of 2026-12-21'));
});

test('a missing file starts empty without a log line', async t => {
  const file = path.join(makeDir(t), 'none.json');
  const { svc, logged } = makeService({ file });
  const day = await svc.getDay();
  assert.deepStrictEqual(day.warnings, ['No snapshot yet']);
  assert.deepStrictEqual(logged, []);
});

test('a corrupt file starts empty with one short log line', async t => {
  const file = path.join(makeDir(t), 'snap.json');
  fs.writeFileSync(file, '{ not json');
  const { svc, logged } = makeService({ file });
  const day = await svc.getDay();
  assert.deepStrictEqual(day.warnings, ['No snapshot yet']);
  assert.strictEqual(logged.length, 1);
  assert.ok(logged[0].length < 80);
});

test('an empty file starts empty with one log line', async t => {
  const file = path.join(makeDir(t), 'snap.json');
  fs.writeFileSync(file, '');
  const { svc, logged } = makeService({ file });
  assert.deepStrictEqual((await svc.getDay()).warnings, ['No snapshot yet']);
  assert.strictEqual(logged.length, 1);
});

test('a file with an invalid snapshot starts empty with one log line', async t => {
  const file = path.join(makeDir(t), 'snap.json');
  const bad = snapshotBody({ weekStart: '2026-12-22' }); // A Tuesday.
  fs.writeFileSync(file, JSON.stringify({ snapshotAt: '2026-12-21T12:46:00.000Z', snapshot: bad }));
  const { svc, logged } = makeService({ file });
  assert.deepStrictEqual((await svc.getDay()).warnings, ['No snapshot yet']);
  assert.strictEqual(logged.length, 1);
});

test('a file without a valid post time starts empty', async t => {
  const file = path.join(makeDir(t), 'snap.json');
  fs.writeFileSync(file, JSON.stringify({ snapshotAt: 'yesterday', snapshot: snapshotBody() }));
  const { svc, logged } = makeService({ file });
  assert.deepStrictEqual((await svc.getDay()).warnings, ['No snapshot yet']);
  assert.strictEqual(logged.length, 1);
});

// ---------- failures and the unset case ----------

test('an unwritable path does not fail the POST', async t => {
  const dir = makeDir(t);
  // A regular file where the folder should be, so the folder cannot be created.
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const file = path.join(blocker, 'snap.json');
  const { svc, logged } = makeService({ file });
  const result = svc.ingestSnapshot(snapshotBody());
  assert.strictEqual(result.ok, true);
  assert.strictEqual(logged.length, 1);
  assert.ok(logged[0].length < 80);
  assert.ok(!logged[0].includes('BAMPFA'));
  assert.ok(!logged[0].includes(dir));
  // The service keeps serving from memory.
  const day = await svc.getDay();
  assert.deepStrictEqual(day.rows.map(r => r.id), ['bampfa', 'internal']);
});

test('with SNAPSHOT_FILE unset nothing is written or read', async t => {
  const dir = makeDir(t);
  const cwd = process.cwd();
  // Any stray file would land in the current folder, so run from the temp folder.
  process.chdir(dir);
  try {
    const { svc, logged } = makeService({ env: {} });
    assert.deepStrictEqual((await svc.getDay()).warnings, ['No snapshot yet']);
    svc.ingestSnapshot(snapshotBody());
    assert.deepStrictEqual(fs.readdirSync(dir), []);
    assert.deepStrictEqual(logged, []);
    const day = await svc.getDay();
    assert.strictEqual(day.snapshotAt, '2026-12-21T12:46:00.000Z');
  } finally {
    process.chdir(cwd);
  }
});
