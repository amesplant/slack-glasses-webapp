'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { selectInbox } = require('../inbox-select');

const NOW = Date.parse('2026-12-21T18:00:00Z');
const HOUR = 3600;

// Builds a message that is `hoursAgo` old at NOW.
function msg(id, kind, hoursAgo, extra = {}) {
  const ts = (NOW / 1000 - hoursAgo * HOUR).toFixed(6);
  const channel = kind === 'dm' ? 'DM' : extra.channel || '#general';
  return {
    id, kind, channel, author: 'Sam', text: `text ${id}`, time: '9:00 AM',
    channelId: extra.channelId || (kind === 'dm' ? `D-${id}` : 'C-general'),
    ts, unread: true,
  };
}

function ids(list) { return list.map(m => m.id); }

test('fresh DMs and mentions come in before fresh channel posts', () => {
  const input = [
    msg('c1', 'channel', 1),
    msg('c2', 'channel', 2),
    msg('d1', 'dm', 10),
    msg('m1', 'mention', 12),
  ];
  const out = selectInbox(input, { now: NOW, limit: 2 });
  assert.deepStrictEqual(ids(out).sort(), ['d1', 'm1']);
});

test('at most 3 posts per channel, with 10 posts each from two channels', () => {
  const input = [];
  for (let i = 0; i < 10; i++) {
    input.push(msg(`a${i}`, 'channel', 1 + i * 0.1, { channel: '#a', channelId: 'CA' }));
    input.push(msg(`b${i}`, 'channel', 1.05 + i * 0.1, { channel: '#b', channelId: 'CB' }));
  }
  const out = selectInbox(input, { now: NOW });
  assert.strictEqual(out.filter(m => m.channelId === 'CA').length, 3);
  assert.strictEqual(out.filter(m => m.channelId === 'CB').length, 3);
  assert.strictEqual(out.length, 6);
  // The kept posts are the newest ones.
  assert.deepStrictEqual(ids(out.filter(m => m.channelId === 'CA')), ['a0', 'a1', 'a2']);
});

test('the per-channel count falls back to the channel name without channelId', () => {
  const input = [];
  for (let i = 0; i < 6; i++) {
    const m = msg(`x${i}`, 'channel', 1 + i, { channel: '#x' });
    delete m.channelId;
    input.push(m);
  }
  assert.strictEqual(selectInbox(input, { now: NOW }).length, 3);
});

test('a busy channel cannot push out DMs and mentions', () => {
  const input = [];
  // 40 channel posts across 9 channels, all newer than the DMs and mentions.
  for (let i = 0; i < 40; i++) {
    const c = i % 9;
    input.push(msg(`c${i}`, 'channel', 0.1 + i * 0.01, { channel: `#ch${c}`, channelId: `C${c}` }));
  }
  for (let i = 0; i < 4; i++) input.push(msg(`d${i}`, 'dm', 5 + i));
  for (let i = 0; i < 2; i++) input.push(msg(`m${i}`, 'mention', 6 + i, { channel: '#ch1', channelId: 'C1' }));
  const out = selectInbox(input, { now: NOW });
  const got = new Set(ids(out));
  for (let i = 0; i < 4; i++) assert.ok(got.has(`d${i}`), `d${i} kept`);
  for (let i = 0; i < 2; i++) assert.ok(got.has(`m${i}`), `m${i} kept`);
  assert.strictEqual(out.length, 30);
});

test('stale items rank after all fresh items', () => {
  const input = [
    msg('old-mention', 'mention', 14 * 24),
    msg('old-dm', 'dm', 3 * 24),
    msg('fresh-post', 'channel', 20),
  ];
  const out = selectInbox(input, { now: NOW, limit: 1 });
  assert.deepStrictEqual(ids(out), ['fresh-post']);
});

test('stale items fill the slots that fresh items leave empty', () => {
  const input = [
    msg('fresh-post', 'channel', 2),
    msg('old-mention', 'mention', 14 * 24),
    msg('old-post', 'channel', 3 * 24, { channelId: 'C-other', channel: '#other' }),
  ];
  const out = selectInbox(input, { now: NOW });
  assert.deepStrictEqual(ids(out), ['fresh-post', 'old-post', 'old-mention']);
});

test('stale DMs and mentions come before stale channel posts', () => {
  const input = [
    msg('old-post', 'channel', 30),
    msg('old-dm', 'dm', 60),
  ];
  const out = selectInbox(input, { now: NOW, limit: 1 });
  assert.deepStrictEqual(ids(out), ['old-dm']);
});

test('the per-channel cap also holds for stale posts', () => {
  const input = [];
  for (let i = 0; i < 8; i++) input.push(msg(`s${i}`, 'channel', 30 + i));
  assert.strictEqual(selectInbox(input, { now: NOW }).length, 3);
});

test('the limit is respected', () => {
  const input = [];
  for (let i = 0; i < 50; i++) input.push(msg(`d${i}`, 'dm', 0.5 + i * 0.1));
  assert.strictEqual(selectInbox(input, { now: NOW }).length, 30);
  assert.strictEqual(selectInbox(input, { now: NOW, limit: 5 }).length, 5);
  assert.strictEqual(selectInbox(input, { now: NOW, limit: 0 }).length, 0);
});

test('the output is sorted newest first', () => {
  const input = [
    msg('post-new', 'channel', 1),
    msg('dm-old', 'dm', 20),
    msg('mention-mid', 'mention', 5),
    msg('stale-dm', 'dm', 50),
    msg('post-mid', 'channel', 9, { channelId: 'C2', channel: '#two' }),
  ];
  const out = selectInbox(input, { now: NOW });
  assert.deepStrictEqual(ids(out), ['post-new', 'mention-mid', 'post-mid', 'dm-old', 'stale-dm']);
  for (let i = 1; i < out.length; i++) {
    assert.ok(Number(out[i - 1].ts) >= Number(out[i].ts));
  }
});

test('messages without a usable ts count as fresh', () => {
  const noTs = msg('no-ts', 'channel', 1);
  delete noTs.ts;
  const badTs = { ...msg('bad-ts', 'channel', 1, { channelId: 'C2', channel: '#two' }), ts: 'abc' };
  const emptyTs = { ...msg('empty-ts', 'channel', 1, { channelId: 'C3', channel: '#three' }), ts: '' };
  const oldMention = msg('old-mention', 'mention', 14 * 24);
  const out = selectInbox([oldMention, noTs, badTs, emptyTs], { now: NOW, limit: 3 });
  assert.deepStrictEqual(ids(out).sort(), ['bad-ts', 'empty-ts', 'no-ts']);
});

test('a fresh DM without ts still ranks above fresh channel posts', () => {
  const dm = msg('dm', 'dm', 1);
  delete dm.ts;
  const out = selectInbox([msg('post', 'channel', 0.5), dm], { now: NOW, limit: 1 });
  assert.deepStrictEqual(ids(out), ['dm']);
});

test('the input array and its messages are not changed', () => {
  const input = [
    msg('c1', 'channel', 1), msg('d1', 'dm', 30), msg('c2', 'channel', 2), msg('m1', 'mention', 3),
  ];
  const snapshot = JSON.parse(JSON.stringify(input));
  const copy = input.slice();
  const out = selectInbox(input, { now: NOW, limit: 2 });
  assert.deepStrictEqual(input, snapshot);
  assert.deepStrictEqual(input.map(m => m.id), copy.map(m => m.id));
  for (const m of out) assert.ok(input.includes(m), 'same object, not a copy');
  assert.strictEqual(Object.isFrozen(out), false);
});

test('frozen input does not throw', () => {
  const input = Object.freeze([Object.freeze(msg('d1', 'dm', 1)), Object.freeze(msg('c1', 'channel', 2))]);
  assert.strictEqual(selectInbox(input, { now: NOW }).length, 2);
});

test('a kept message keeps its exact shape', () => {
  const m = msg('d1', 'dm', 1);
  const before = JSON.stringify(m);
  const [out] = selectInbox([m], { now: NOW });
  assert.strictEqual(JSON.stringify(out), before);
});

test('custom perChannel works', () => {
  const input = [];
  for (let i = 0; i < 10; i++) input.push(msg(`c${i}`, 'channel', 1 + i * 0.1));
  assert.strictEqual(selectInbox(input, { now: NOW, perChannel: 5 }).length, 5);
  assert.strictEqual(selectInbox(input, { now: NOW, perChannel: 0 }).length, 0);
});

test('custom freshHours works', () => {
  const input = [msg('dm-5h', 'dm', 5), msg('post-1h', 'channel', 1)];
  // With a 2-hour window the 5-hour-old DM is stale, so the post ranks first.
  const out = selectInbox(input, { now: NOW, freshHours: 2, limit: 1 });
  assert.deepStrictEqual(ids(out), ['post-1h']);
  // With the default window the DM is fresh and wins.
  assert.deepStrictEqual(ids(selectInbox(input, { now: NOW, limit: 1 })), ['dm-5h']);
});

test('a message exactly at the freshness edge is fresh', () => {
  const input = [msg('edge-post', 'channel', 24), msg('dm-1h', 'dm', 1)];
  const out = selectInbox(input, { now: NOW, limit: 2 });
  assert.deepStrictEqual(ids(out), ['dm-1h', 'edge-post']);
  const edge = selectInbox([msg('edge-post', 'channel', 24), msg('dm-25h', 'dm', 25)], { now: NOW, limit: 1 });
  assert.deepStrictEqual(ids(edge), ['edge-post']);
});

test('now defaults to the current time', () => {
  const nowSeconds = Date.now() / 1000;
  const fresh = { id: 'p', kind: 'channel', channel: '#a', channelId: 'CA', ts: String(nowSeconds - 60) };
  const stale = { id: 'd', kind: 'dm', channel: 'DM', channelId: 'D1', ts: String(nowSeconds - 3 * 86400) };
  assert.deepStrictEqual(ids(selectInbox([stale, fresh], { limit: 1 })), ['p']);
});

test('empty input gives an empty list', () => {
  assert.deepStrictEqual(selectInbox([], { now: NOW }), []);
  assert.deepStrictEqual(selectInbox([]), []);
  assert.deepStrictEqual(selectInbox(undefined), []);
});

test('ids stay unique', () => {
  const input = [];
  for (let i = 0; i < 60; i++) {
    input.push(msg(`p${i}`, i % 5 === 0 ? 'mention' : 'channel', i * 0.7, {
      channel: `#c${i % 9}`, channelId: `C${i % 9}`,
    }));
  }
  const out = selectInbox(input, { now: NOW });
  assert.strictEqual(new Set(ids(out)).size, out.length);
});
