'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDismissedStore, MAX_IDS } = require('../dismissed-store');

// A fresh temp folder. The test removes it when it ends.
function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dismissed-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('add and has', () => {
  const store = createDismissedStore();
  assert.strictEqual(store.has('C1:1.1'), false);
  store.add('C1:1.1');
  assert.strictEqual(store.has('C1:1.1'), true);
  assert.strictEqual(store.has('C1:2.2'), false);
  assert.strictEqual(store.size(), 1);
});

test('addMany adds every id and ignores repeats', () => {
  const store = createDismissedStore();
  store.addMany(['a', 'b', 'a', 'c']);
  assert.strictEqual(store.size(), 3);
  assert.ok(store.has('b'));
});

test('ids save to the file and a fresh store restores them', t => {
  const file = path.join(makeDir(t), 'ids.json');
  const first = createDismissedStore({ file });
  first.addMany(['D1:1.1', 'D1:2.2']);
  first.add('D1:3.3');

  const second = createDismissedStore({ file });
  assert.strictEqual(second.size(), 3);
  assert.ok(second.has('D1:1.1'));
  assert.ok(second.has('D1:3.3'));
});

test('save creates a missing folder and leaves no temp file', t => {
  const file = path.join(makeDir(t), 'nested', 'ids.json');
  createDismissedStore({ file }).add('x');
  assert.ok(fs.existsSync(file));
  assert.strictEqual(fs.existsSync(`${file}.tmp`), false);
});

test('a corrupt file starts empty and logs one short line', t => {
  const file = path.join(makeDir(t), 'ids.json');
  fs.writeFileSync(file, '{not json');
  const logged = [];
  const store = createDismissedStore({ file, log: m => logged.push(m) });
  assert.strictEqual(store.size(), 0);
  assert.strictEqual(logged.length, 1);
  assert.ok(!logged[0].includes('not json'));
});

test('a file with the wrong shape starts empty', t => {
  const file = path.join(makeDir(t), 'ids.json');
  fs.writeFileSync(file, JSON.stringify({ ids: 'nope' }));
  assert.strictEqual(createDismissedStore({ file }).size(), 0);
});

test('a missing or empty file starts empty', t => {
  const dir = makeDir(t);
  const logged = [];
  assert.strictEqual(createDismissedStore({ file: path.join(dir, 'none.json'), log: m => logged.push(m) }).size(), 0);
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '');
  assert.strictEqual(createDismissedStore({ file: empty, log: m => logged.push(m) }).size(), 0);
  assert.strictEqual(logged.length, 0);
});

test('an unwritable path does not throw and logs one line with no ids', t => {
  const dir = makeDir(t);
  // A file where the folder should be, so the folder cannot be made.
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const logged = [];
  const store = createDismissedStore({ file: path.join(blocker, 'ids.json'), log: m => logged.push(m) });
  assert.doesNotThrow(() => store.add('SECRET-ID-1'));
  assert.strictEqual(logged.length, 1);
  assert.ok(!logged[0].includes('SECRET-ID-1'));
  assert.ok(store.has('SECRET-ID-1'));
});

test('the cap drops the oldest ids first', () => {
  const store = createDismissedStore({ max: 3 });
  store.addMany(['a', 'b', 'c', 'd', 'e']);
  assert.strictEqual(store.size(), 3);
  assert.strictEqual(store.has('a'), false);
  assert.strictEqual(store.has('b'), false);
  assert.ok(store.has('c') && store.has('d') && store.has('e'));
});

test('the default cap is 2000 and it holds after a restore', t => {
  assert.strictEqual(MAX_IDS, 2000);
  const file = path.join(makeDir(t), 'ids.json');
  const ids = Array.from({ length: 2005 }, (_, i) => `id${i}`);
  fs.writeFileSync(file, JSON.stringify({ ids }));
  const store = createDismissedStore({ file });
  assert.strictEqual(store.size(), 2000);
  assert.strictEqual(store.has('id4'), false);
  assert.ok(store.has('id5'));
  assert.ok(store.has('id2004'));
});

test('with no path the ids stay in memory and nothing is written', t => {
  const write = t.mock.method(fs, 'writeFileSync');
  const read = t.mock.method(fs, 'readFileSync');
  const store = createDismissedStore({ file: '' });
  store.add('x');
  assert.ok(store.has('x'));
  assert.strictEqual(write.mock.callCount(), 0);
  assert.strictEqual(read.mock.callCount(), 0);
});

test('the file holds only ids', t => {
  const file = path.join(makeDir(t), 'ids.json');
  createDismissedStore({ file }).addMany(['C1:1.1', 'C1:2.2']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ids: ['C1:1.1', 'C1:2.2'] });
});
