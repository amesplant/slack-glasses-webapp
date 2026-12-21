'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const {
  createDayService, validateSnapshot, dateInZone, mondayOf, addDays,
} = require('../day');

// ---------- helpers ----------

const TOKEN = 'tw-test-token-do-not-leak';

function snapshotBody(overrides = {}) {
  return {
    weekStart: '2026-12-21',
    timeZone: 'America/Chicago',
    generatedAt: '2026-12-21T12:45:00Z',
    workingDays: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
    leaveDates: ['2026-12-25'],
    dayHours: { '2026-12-21': 9, '2026-12-22': 9, '2026-12-23': 9, '2026-12-24': 9 },
    rows: [
      { id: 'bampfa', label: 'BAMPFA', group: 'project', allocated: 16, perDay: 4, teamworkProjectIds: [465001] },
      { id: 'ck', label: 'Credit Karma', group: 'project', allocated: 4, perDay: 1, teamworkProjectIds: [466994] },
      { id: 'internal', label: 'Company/Internal', group: 'overhead', planned: 4, teamworkProjectIds: [465538] },
      { id: 'investments', label: 'Investments', group: 'investment', planned: 1.5, teamworkProjectIds: [] },
    ],
    events: [
      { date: '2026-12-21', start: '09:30', end: '10:00', title: 'Team sync', category: 'internal' },
      { date: '2026-12-22', start: '11:00', end: '11:30', title: 'Other day', category: 'client' },
    ],
    ...overrides,
  };
}

// Builds a fetch function that serves the given pages in order.
// Each page is a response body object, or an Error to throw.
function mockFetch(pages) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const page = pages[Math.min(calls.length - 1, pages.length - 1)];
    if (page instanceof Error) throw page;
    if (typeof page === 'number') return { ok: false, status: page, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => page };
  };
  fn.calls = calls;
  return fn;
}

const log = (projectId, minutes, timeLogged, extra = {}) => ({ projectId, minutes, timeLogged, ...extra });

// Creates a service with a fixed clock that the test can move.
function makeService({ nowIso = '2026-12-21T18:00:00Z', fetchFn, env } = {}) {
  const clock = { ms: Date.parse(nowIso) };
  const logged = [];
  const svc = createDayService({
    env: env || { TEAMWORK_TOKEN: TOKEN },
    now: () => clock.ms,
    fetchFn,
    log: m => logged.push(m),
  });
  return { svc, clock, logged };
}

function rowOf(day, id) {
  return day.rows.find(r => r.id === id);
}

// ---------- validation ----------

test('a valid snapshot passes and keeps only contract fields', () => {
  const r = validateSnapshot({ ...snapshotBody(), key: 'abc', extra: 1 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.snapshot.key, undefined);
  assert.strictEqual(r.snapshot.extra, undefined);
  assert.strictEqual(r.snapshot.rows.length, 4);
  assert.deepStrictEqual(r.snapshot.rows[3].teamworkProjectIds, []);
});

test('events pass through with only the documented fields', () => {
  const body = snapshotBody({
    events: [{ date: '2026-12-21', start: '09:30', end: '10:00', title: 'Sync', category: 'internal', secret: 'x' }],
  });
  const r = validateSnapshot(body);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.snapshot.events[0],
    { date: '2026-12-21', start: '09:30', end: '10:00', title: 'Sync', category: 'internal' });
});

test('a snapshot without events is valid', () => {
  const body = snapshotBody();
  delete body.events;
  const r = validateSnapshot(body);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.snapshot.events, []);
});

test('invalid snapshots name the field that is wrong', () => {
  const cases = [
    ['weekStart', snapshotBody({ weekStart: '12/21/2026' })],
    ['weekStart', snapshotBody({ weekStart: '2026-12-22' })], // Tuesday
    ['timeZone', snapshotBody({ timeZone: 'Mars/Olympus' })],
    ['workingDays[1]', snapshotBody({ workingDays: ['2026-12-21', 'monday'] })],
    ['leaveDates', snapshotBody({ leaveDates: 'none' })],
    ['dayHours.2026-12-21', snapshotBody({ dayHours: { '2026-12-21': -1 } })],
    ['rows', snapshotBody({ rows: [] })],
    ['rows', snapshotBody({ rows: undefined })],
    ['rows', snapshotBody({ rows: Array.from({ length: 21 }, (_, i) => (
      { id: `r${i}`, label: 'x', group: 'project', teamworkProjectIds: [] })) })],
    ['rows[0].id', snapshotBody({ rows: [{ label: 'x', group: 'project', teamworkProjectIds: [] }] })],
    ['rows[0].label', snapshotBody({ rows: [{ id: 'a', label: 'x'.repeat(25), group: 'project', teamworkProjectIds: [] }] })],
    ['rows[0].group', snapshotBody({ rows: [{ id: 'a', label: 'x', group: 'other', teamworkProjectIds: [] }] })],
    ['rows[0].allocated', snapshotBody({ rows: [{ id: 'a', label: 'x', group: 'project', allocated: -2, teamworkProjectIds: [] }] })],
    ['rows[0].planned', snapshotBody({ rows: [{ id: 'a', label: 'x', group: 'overhead', planned: Infinity, teamworkProjectIds: [] }] })],
    ['rows[0].perDay', snapshotBody({ rows: [{ id: 'a', label: 'x', group: 'project', perDay: '4', teamworkProjectIds: [] }] })],
    ['rows[0].teamworkProjectIds', snapshotBody({ rows: [{ id: 'a', label: 'x', group: 'project', teamworkProjectIds: ['1'] }] })],
    ['rows[1].id', snapshotBody({ rows: [
      { id: 'a', label: 'x', group: 'project', teamworkProjectIds: [] },
      { id: 'a', label: 'y', group: 'project', teamworkProjectIds: [] }] })],
    ['events', snapshotBody({ events: Array.from({ length: 101 }, () => ({ date: '2026-12-21', title: 't' })) })],
    ['events[0].date', snapshotBody({ events: [{ date: 'soon', title: 't' }] })],
    ['events[0].start', snapshotBody({ events: [{ date: '2026-12-21', start: '9am', title: 't' }] })],
  ];
  for (const [field, body] of cases) {
    const r = validateSnapshot(body);
    assert.strictEqual(r.ok, false, `expected ${field} to fail`);
    assert.strictEqual(r.field, field);
  }
  assert.strictEqual(validateSnapshot(null).field, 'body');
  assert.strictEqual(validateSnapshot([]).field, 'body');
});

test('a label of exactly 24 characters is accepted', () => {
  const body = snapshotBody({ rows: [{ id: 'a', label: 'x'.repeat(24), group: 'project', teamworkProjectIds: [] }] });
  assert.strictEqual(validateSnapshot(body).ok, true);
});

// ---------- date helpers ----------

test('dateInZone buckets an instant by the zone, not by UTC', () => {
  assert.strictEqual(dateInZone('2026-12-22T03:30:00Z', 'America/Chicago'), '2026-12-21');
  assert.strictEqual(dateInZone('2026-12-22T03:30:00Z', 'UTC'), '2026-12-22');
  assert.strictEqual(dateInZone('2026-12-21T23:30:00Z', 'Asia/Tokyo'), '2026-12-22');
  assert.strictEqual(dateInZone('not a date', 'UTC'), null);
});

test('mondayOf and addDays work across month and year edges', () => {
  assert.strictEqual(mondayOf('2026-12-27'), '2026-12-21'); // Sunday
  assert.strictEqual(mondayOf('2026-12-21'), '2026-12-21');
  assert.strictEqual(mondayOf('2027-01-01'), '2026-12-28');
  assert.strictEqual(addDays('2026-12-28', 6), '2027-01-03');
});

// ---------- merge math ----------

test('merge adds up hours per row and warns about unmapped projects', async () => {
  const fetchFn = mockFetch([{
    timelogs: [
      log(465001, 90, '2026-12-21T15:00:00Z'),
      log(465001, 45, '2026-12-21T17:00:00Z'),
      log(466994, 20, '2026-12-21T16:00:00Z'),
      log(465538, 60, '2026-12-21T16:30:00Z'),
      log(999, 120, '2026-12-21T16:45:00Z'),
      log(465001, 600, '2026-12-21T16:45:00Z', { deleted: true }),
      log(465001, 30, '2026-12-22T16:00:00Z'),
    ],
    meta: { page: { hasMore: false } },
  }]);
  const { svc } = makeService({ fetchFn });
  assert.strictEqual(svc.ingestSnapshot(snapshotBody()).ok, true);
  const day = await svc.getDay();

  const b = rowOf(day, 'bampfa');
  assert.strictEqual(b.kind, 'allocated');
  assert.strictEqual(b.target, 16);
  assert.strictEqual(b.logged, 2.75);          // 135 + 30 minutes
  assert.strictEqual(b.remaining, 13.25);
  assert.strictEqual(b.loggedToday, 2.25);
  assert.strictEqual(b.daily.length, 7);
  assert.deepStrictEqual(b.daily[0], { date: '2026-12-21', logged: 2.25, leave: false });
  assert.deepStrictEqual(b.daily[1], { date: '2026-12-22', logged: 0.5, leave: false });

  const ck = rowOf(day, 'ck');
  assert.strictEqual(ck.logged, 0.33);         // 20 min rounds to 0.33
  assert.strictEqual(ck.remaining, 3.67);

  const internal = rowOf(day, 'internal');
  assert.strictEqual(internal.kind, 'planned');
  assert.strictEqual(internal.target, 4);
  assert.strictEqual(internal.logged, 1);
  assert.strictEqual(internal.remaining, 3);

  const inv = rowOf(day, 'investments');
  assert.strictEqual(inv.logged, 0);
  assert.strictEqual(inv.remaining, 1.5);

  assert.deepStrictEqual(day.totals, { target: 25.5, logged: 4.08, remaining: 21.42 });
  assert.deepStrictEqual(day.warnings, ['2.00 h on unmapped projects: 999']);

  // Today: 135 + 20 + 60 + 120 minutes, which includes the unmapped project.
  assert.strictEqual(day.day.working, true);
  assert.strictEqual(day.day.loggedHours, 5.58);
  assert.strictEqual(day.day.hoursLeft, 3.42);
  assert.strictEqual(day.stale, false);
  assert.strictEqual(day.today, '2026-12-21');
  assert.deepStrictEqual(day.day.events.map(e => e.title), ['Team sync']);
});

test('remaining never goes below zero', async () => {
  const fetchFn = mockFetch([{ timelogs: [log(466994, 360, '2026-12-21T16:00:00Z')] }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.strictEqual(rowOf(day, 'ck').logged, 6);
  assert.strictEqual(rowOf(day, 'ck').remaining, 0);
});

test('a leave day is not a working day and has no hours left', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ nowIso: '2026-12-25T18:00:00Z', fetchFn });
  svc.ingestSnapshot(snapshotBody({
    workingDays: ['2026-12-21', '2026-12-25'],
    dayHours: { '2026-12-21': 9, '2026-12-25': 9 },
  }));
  const day = await svc.getDay();
  assert.strictEqual(day.today, '2026-12-25');
  assert.strictEqual(day.day.working, false);
  assert.strictEqual(day.day.hoursLeft, 0);
});

test('a day that is not in workingDays is not a working day', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ nowIso: '2026-12-26T18:00:00Z', fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.strictEqual(day.day.working, false);
  assert.strictEqual(day.day.hoursLeft, 0);
});

test('today uses the snapshot time zone when it differs from UTC near midnight', async () => {
  // 03:30 UTC on Dec 22 is 21:30 on Dec 21 in Chicago.
  const fetchFn = mockFetch([{
    timelogs: [
      log(465001, 60, '2026-12-22T02:00:00Z'),  // 20:00 Dec 21 in Chicago
      log(465001, 30, '2026-12-22T06:30:00Z'),  // 00:30 Dec 22 in Chicago
    ],
  }]);
  const { svc } = makeService({ nowIso: '2026-12-22T03:30:00Z', fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.strictEqual(day.today, '2026-12-21');
  const b = rowOf(day, 'bampfa');
  assert.strictEqual(b.loggedToday, 1);
  assert.deepStrictEqual(b.daily[0], { date: '2026-12-21', logged: 1, leave: false });
  assert.deepStrictEqual(b.daily[1], { date: '2026-12-22', logged: 0.5, leave: false });
  assert.strictEqual(day.day.loggedHours, 1);
  assert.strictEqual(day.day.hoursLeft, 8);
});

test('a snapshot from an earlier week is marked stale', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ nowIso: '2026-12-29T18:00:00Z', fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.strictEqual(day.stale, true);
  assert.ok(day.warnings.some(w => w.includes('2026-12-21')));
});

test('the week starts on Monday when today is a Sunday in the zone', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ nowIso: '2026-12-27T18:00:00Z', fetchFn });
  svc.ingestSnapshot(snapshotBody());
  assert.strictEqual((await svc.getDay()).stale, false);
});

// ---------- no snapshot, no token, failures ----------

test('with no snapshot the response is empty, stale, and still ok', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  const day = await svc.getDay();
  assert.deepStrictEqual(day.rows, []);
  assert.strictEqual(day.snapshotAt, null);
  assert.strictEqual(day.hoursAt, null);
  assert.strictEqual(day.stale, true);
  assert.deepStrictEqual(day.warnings, ['No snapshot yet']);
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('without a Teamwork token every logged value is null', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn, env: {} });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.ok(day.warnings.includes('Teamwork not configured'));
  assert.strictEqual(day.hoursAt, null);
  for (const r of day.rows) {
    assert.strictEqual(r.logged, null);
    assert.strictEqual(r.remaining, null);
    assert.strictEqual(r.loggedToday, null);
    assert.deepStrictEqual(r.daily, []);
  }
  assert.strictEqual(day.day.loggedHours, null);
  assert.strictEqual(fetchFn.calls.length, 0);
});

test('when Teamwork fails, the service shows the last good hours and says when they are from', async () => {
  const good = { timelogs: [log(465001, 60, '2026-12-21T16:00:00Z')] };
  const fetchFn = mockFetch([good, new Error('network down')]);
  const { svc, clock } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());

  const first = await svc.getDay();
  assert.strictEqual(rowOf(first, 'bampfa').logged, 1);
  const firstHoursAt = first.hoursAt;
  assert.strictEqual(firstHoursAt, '2026-12-21T18:00:00.000Z');

  clock.ms += 60 * 1000; // past the 20 second cache
  const second = await svc.getDay();
  assert.strictEqual(fetchFn.calls.length, 2);
  assert.strictEqual(rowOf(second, 'bampfa').logged, 1);
  assert.strictEqual(second.hoursAt, firstHoursAt);
  assert.ok(second.warnings.includes(`Showing hours from ${firstHoursAt}`));
});

test('when Teamwork fails and nothing is cached, logged is null', async () => {
  const fetchFn = mockFetch([500]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.ok(day.warnings.includes('Teamwork unavailable'));
  assert.strictEqual(day.hoursAt, null);
  assert.strictEqual(rowOf(day, 'bampfa').logged, null);
});

test('a Teamwork timeout aborts the request', async () => {
  const fetchFn = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const svc = createDayService({
    env: { TEAMWORK_TOKEN: TOKEN }, fetchFn, timeoutMs: 30, log: () => {},
  });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.ok(day.warnings.includes('Teamwork unavailable'));
});

test('the token never appears in the response or the log', async () => {
  const fetchFn = mockFetch([new Error(`boom ${TOKEN} ${Buffer.from(`${TOKEN}:x`).toString('base64')}`)]);
  const { svc, logged } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.ok(!JSON.stringify(day).includes(TOKEN));
  assert.strictEqual(logged.length, 1);
  assert.ok(!logged[0].includes(TOKEN));
  assert.ok(!logged[0].includes(Buffer.from(`${TOKEN}:x`).toString('base64')));
});

// ---------- the Teamwork request ----------

test('the Teamwork request uses the documented URL and Basic auth', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  await svc.getDay();
  const { url, init } = fetchFn.calls[0];
  const u = new URL(url);
  assert.strictEqual(u.origin, 'https://fueled.teamwork.com');
  assert.strictEqual(u.pathname, '/projects/api/v3/time.json');
  assert.strictEqual(u.searchParams.get('assignedToUserIds'), '333652');
  assert.strictEqual(u.searchParams.get('startDate'), '2026-12-21');
  assert.strictEqual(u.searchParams.get('endDate'), '2026-12-27');
  assert.strictEqual(u.searchParams.get('pageSize'), '500');
  assert.strictEqual(u.searchParams.get('page'), '1');
  assert.strictEqual(init.headers.Authorization, `Basic ${Buffer.from(`${TOKEN}:x`).toString('base64')}`);
});

test('TEAMWORK_SITE and TEAMWORK_USER_ID override the defaults', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({
    fetchFn,
    env: { TEAMWORK_TOKEN: TOKEN, TEAMWORK_SITE: 'example.teamwork.com', TEAMWORK_USER_ID: '42' },
  });
  svc.ingestSnapshot(snapshotBody());
  await svc.getDay();
  const u = new URL(fetchFn.calls[0].url);
  assert.strictEqual(u.host, 'example.teamwork.com');
  assert.strictEqual(u.searchParams.get('assignedToUserIds'), '42');
});

test('the service pages until hasMore is false and accepts the timeEntries key', async () => {
  const page1 = {
    timelogs: Array.from({ length: 500 }, () => log(465001, 1, '2026-12-21T16:00:00Z')),
    meta: { page: { hasMore: true } },
  };
  const page2 = {
    timeEntries: [log(465001, 30, '2026-12-22T16:00:00Z')],
    meta: { page: { hasMore: false } },
  };
  const fetchFn = mockFetch([page1, page2]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.strictEqual(fetchFn.calls.length, 2);
  assert.strictEqual(new URL(fetchFn.calls[1].url).searchParams.get('page'), '2');
  assert.strictEqual(rowOf(day, 'bampfa').logged, 8.83); // 530 minutes
});

test('the service stops when a page has fewer items than the page size', async () => {
  const fetchFn = mockFetch([{ timelogs: [log(465001, 60, '2026-12-21T16:00:00Z')] }, { timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  await svc.getDay();
  assert.strictEqual(fetchFn.calls.length, 1);
});

test('a response with no log array ends the fetch with zero hours', async () => {
  const fetchFn = mockFetch([{ unexpected: true }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  const day = await svc.getDay();
  assert.strictEqual(fetchFn.calls.length, 1);
  assert.strictEqual(rowOf(day, 'bampfa').logged, 0);
});

test('hours are cached for 20 seconds, then fetched again', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc, clock } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  await svc.getDay();
  clock.ms += 19 * 1000;
  await svc.getDay();
  assert.strictEqual(fetchFn.calls.length, 1);
  clock.ms += 2 * 1000;
  await svc.getDay();
  assert.strictEqual(fetchFn.calls.length, 2);
});

test('two reads at the same time share one Teamwork request', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody());
  await Promise.all([svc.getDay(), svc.getDay(), svc.getDay()]);
  assert.strictEqual(fetchFn.calls.length, 1);
});

// ---------- HTTP, end to end ----------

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
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('end to end: snapshot, auth, preflight, and merged view over HTTP', async t => {
  const saved = {};
  for (const k of ['REPLY_KEY', 'TEAMWORK_TOKEN', 'TEAMWORK_SITE', 'TEAMWORK_USER_ID']) saved[k] = process.env[k];
  process.env.REPLY_KEY = 'e2e-reply-key';
  process.env.TEAMWORK_TOKEN = TOKEN;
  delete process.env.TEAMWORK_SITE;
  delete process.env.TEAMWORK_USER_ID;

  const { server, dayService } = require('../server');
  const weekStart = mondayOf(dateInZone(Date.now(), 'UTC'));
  const nowIso = new Date().toISOString();
  const fetchFn = mockFetch([{ timelogs: [log(465001, 90, nowIso)] }]);
  dayService.setFetch(fetchFn);
  dayService.clearCache();

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    server.close(resolve);
  }));

  const snap = snapshotBody({
    weekStart,
    timeZone: 'UTC',
    workingDays: Array.from({ length: 5 }, (_, i) => addDays(weekStart, i)),
    leaveDates: [],
    dayHours: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [addDays(weekStart, i), 9])),
    events: [],
  });
  const json = { 'Content-Type': 'application/json' };

  // GET before any snapshot: 200 with a warning.
  let r = await request(port, 'GET', '/api/day', { headers: { 'X-Reply-Key': 'e2e-reply-key' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.stale, true);
  assert.deepStrictEqual(r.json.warnings, ['No snapshot yet']);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  // Auth on GET.
  r = await request(port, 'GET', '/api/day');
  assert.strictEqual(r.status, 401);
  r = await request(port, 'GET', '/api/day', { headers: { 'X-Reply-Key': 'wrong' } });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  // Preflight.
  r = await request(port, 'OPTIONS', '/api/day');
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.strictEqual(r.headers['access-control-allow-methods'], 'GET, OPTIONS');
  assert.strictEqual(r.headers['access-control-allow-headers'], 'Content-Type, X-Reply-Key');
  r = await request(port, 'OPTIONS', '/api/day/snapshot');
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-methods'], 'POST, OPTIONS');
  assert.strictEqual(r.headers['access-control-allow-headers'], 'Content-Type');

  // Auth and validation on POST.
  r = await request(port, 'POST', '/api/day/snapshot', { headers: json, body: { ...snap, key: 'wrong' } });
  assert.strictEqual(r.status, 401);
  r = await request(port, 'POST', '/api/day/snapshot', { headers: json, body: '{not json' });
  assert.strictEqual(r.status, 400);
  r = await request(port, 'POST', '/api/day/snapshot', { headers: json, body: { ...snap, key: 'e2e-reply-key', rows: [] } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.field, 'rows');
  r = await request(port, 'POST', '/api/day/snapshot', {
    headers: json, body: JSON.stringify({ ...snap, key: 'e2e-reply-key', pad: 'x'.repeat(70 * 1024) }),
  }).catch(err => ({ status: 'connection error', err }));
  assert.ok(r.status === 413 || r.status === 'connection error');
  r = await request(port, 'GET', '/api/day/snapshot');
  assert.strictEqual(r.status, 405);

  // A valid snapshot is stored.
  r = await request(port, 'POST', '/api/day/snapshot', { headers: json, body: { ...snap, key: 'e2e-reply-key' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  assert.ok(Date.parse(r.json.snapshotAt) > 0);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  // The merged view.
  r = await request(port, 'GET', '/api/day', { headers: { 'X-Reply-Key': 'e2e-reply-key' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.stale, false);
  assert.strictEqual(rowOf(r.json, 'bampfa').logged, 1.5);
  assert.deepStrictEqual(r.json.warnings, []);
  assert.ok(!r.raw.includes(TOKEN));

  // REPLY_KEY unset gives 503 on both routes.
  delete process.env.REPLY_KEY;
  r = await request(port, 'GET', '/api/day', { headers: { 'X-Reply-Key': 'anything' } });
  assert.strictEqual(r.status, 503);
  r = await request(port, 'POST', '/api/day/snapshot', { headers: json, body: { ...snap, key: 'anything' } });
  assert.strictEqual(r.status, 503);
});

// ---------- RSVP and meetings that need a reply ----------

test('rsvp passes through validation and is kept in the stored snapshot', () => {
  const body = snapshotBody({
    events: [
      { date: '2026-12-21', title: 'A', rsvp: 'tentative' },
      { date: '2026-12-21', title: 'B', rsvp: 'needsAction' },
      { date: '2026-12-21', title: 'C', rsvp: 'accepted' },
    ],
  });
  const r = validateSnapshot(body);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.snapshot.events.map(e => e.rsvp), ['tentative', 'needsAction', 'accepted']);
});

test('an invalid rsvp is rejected and names the field', () => {
  for (const rsvp of ['declined', 'ACCEPTED', 1, null]) {
    const r = validateSnapshot(snapshotBody({ events: [{ date: '2026-12-21', title: 'A', rsvp }] }));
    assert.strictEqual(r.ok, false, `rsvp ${String(rsvp)} should fail`);
    assert.strictEqual(r.field, 'events[0].rsvp');
  }
});

test('a missing rsvp counts as accepted in day.events and stays out of needsReply', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody({
    events: [
      { date: '2026-12-21', start: '09:30', end: '10:00', title: 'No rsvp field' },
      { date: '2026-12-21', start: '11:00', end: '11:30', title: 'Needs answer', rsvp: 'needsAction' },
      { date: '2026-12-21', start: '12:00', end: '12:30', title: 'Maybe', rsvp: 'tentative' },
    ],
  }));
  const day = await svc.getDay();
  assert.deepStrictEqual(day.day.events.map(e => [e.title, e.rsvp]), [
    ['No rsvp field', 'accepted'],
    ['Needs answer', 'needsAction'],
    ['Maybe', 'tentative'],
  ]);
  assert.deepStrictEqual(day.needsReply.map(e => e.title), ['Needs answer']);
  assert.strictEqual(day.needsReplyCount, 1);
});

test('needsReply has the documented shape, skips past events, and sorts by date then start', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn }); // today is 2026-12-21
  svc.ingestSnapshot(snapshotBody({
    events: [
      { date: '2026-12-23', start: '09:00', end: '09:30', title: 'Wed', rsvp: 'needsAction' },
      { date: '2026-12-20', start: '09:00', end: '09:30', title: 'Yesterday', rsvp: 'needsAction' },
      { date: '2026-12-21', start: '15:00', end: '15:30', title: 'Today late', rsvp: 'needsAction', category: 'client' },
      { date: '2026-12-21', start: '08:00', end: '08:30', title: 'Today early', rsvp: 'needsAction' },
      { date: '2026-12-22', title: 'No times', rsvp: 'needsAction' },
      { date: '2026-12-22', start: '10:00', end: '10:30', title: 'Accepted', rsvp: 'accepted' },
    ],
  }));
  const day = await svc.getDay();
  assert.deepStrictEqual(day.needsReply, [
    { date: '2026-12-21', start: '08:00', end: '08:30', title: 'Today early' },
    { date: '2026-12-21', start: '15:00', end: '15:30', title: 'Today late' },
    { date: '2026-12-22', start: null, end: null, title: 'No times' },
    { date: '2026-12-23', start: '09:00', end: '09:30', title: 'Wed' },
  ]);
  assert.strictEqual(day.needsReplyCount, 4);
});

test('needsReply holds at most 10 items and needsReplyCount keeps the full count', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  const events = Array.from({ length: 14 }, (_, i) => ({
    date: '2026-12-22', start: `${String(8 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`,
    end: '23:00', title: `M${i}`, rsvp: 'needsAction',
  })).reverse();
  svc.ingestSnapshot(snapshotBody({ events }));
  const day = await svc.getDay();
  assert.strictEqual(day.needsReply.length, 10);
  assert.strictEqual(day.needsReplyCount, 14);
  assert.deepStrictEqual(day.needsReply.map(e => e.title),
    Array.from({ length: 10 }, (_, i) => `M${i}`));
});

test('needsReply dates use the snapshot time zone', async () => {
  // 03:30 UTC on Dec 22 is still Dec 21 in Chicago, so a Dec 21 meeting is not past.
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ nowIso: '2026-12-22T03:30:00Z', fetchFn });
  svc.ingestSnapshot(snapshotBody({
    events: [{ date: '2026-12-21', start: '22:00', end: '23:00', title: 'Late', rsvp: 'needsAction' }],
  }));
  const day = await svc.getDay();
  assert.strictEqual(day.needsReplyCount, 1);
});

test('with no snapshot, needsReply is empty and the count is 0', async () => {
  const { svc } = makeService({ fetchFn: mockFetch([{ timelogs: [] }]) });
  const day = await svc.getDay();
  assert.deepStrictEqual(day.needsReply, []);
  assert.strictEqual(day.needsReplyCount, 0);
});

// ---------- leave days and working days ----------

test('the response carries leaveDates, workingDays, and a leave flag on each daily entry', async () => {
  const fetchFn = mockFetch([{ timelogs: [log(465001, 60, '2026-12-21T16:00:00Z')] }]);
  const { svc } = makeService({ fetchFn });
  svc.ingestSnapshot(snapshotBody({
    leaveDates: ['2026-12-24', '2026-12-25'],
    workingDays: ['2026-12-21', '2026-12-22', '2026-12-23'],
  }));
  const day = await svc.getDay();
  assert.deepStrictEqual(day.leaveDates, ['2026-12-24', '2026-12-25']);
  assert.deepStrictEqual(day.workingDays, ['2026-12-21', '2026-12-22', '2026-12-23']);
  const daily = rowOf(day, 'bampfa').daily;
  assert.deepStrictEqual(daily.map(d => d.leave),
    [false, false, false, true, true, false, false]);
  assert.deepStrictEqual(daily[0], { date: '2026-12-21', logged: 1, leave: false });
});

test('a snapshot without leaveDates gives an empty leaveDates array and no leave flags', async () => {
  const fetchFn = mockFetch([{ timelogs: [] }]);
  const { svc } = makeService({ fetchFn });
  const body = snapshotBody();
  delete body.leaveDates;
  svc.ingestSnapshot(body);
  const day = await svc.getDay();
  assert.deepStrictEqual(day.leaveDates, []);
  assert.ok(rowOf(day, 'ck').daily.every(d => d.leave === false));
});

test('with no snapshot, leaveDates and workingDays are empty arrays', async () => {
  const { svc } = makeService({ fetchFn: mockFetch([{ timelogs: [] }]) });
  const day = await svc.getDay();
  assert.deepStrictEqual(day.leaveDates, []);
  assert.deepStrictEqual(day.workingDays, []);
});
