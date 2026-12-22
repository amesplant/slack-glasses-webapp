'use strict';
/**
 * Picks which Slack messages the inbox returns.
 *
 * The inbox gets DMs, mentions, and posts from the watched channels.
 * Busy channels have many posts, so newest-first alone lets them fill
 * every slot and push out DMs and mentions. This module ranks the
 * messages first and then sorts the chosen ones newest first.
 *
 * Rank order, best first:
 *   1. Fresh DMs and mentions.
 *   2. Fresh channel posts, at most `perChannel` per channel.
 *   3. Stale DMs and mentions.
 *   4. Stale channel posts, at most `perChannel` per channel.
 * Inside each group the newest message comes first.
 *
 * A message is fresh when its `ts` is within `freshHours` of `now`. The
 * glasses app hides messages older than 24 hours, so stale messages only
 * fill slots that fresh messages leave empty. A message with a missing
 * or unreadable `ts` counts as fresh, so it is never hidden by mistake.
 *
 * The per-channel count covers fresh and stale posts together. A channel
 * never sends more than `perChannel` posts in total.
 *
 * The input must already have unique ids. The function does not change the
 * input array or any message, and it returns the same message objects.
 */

const HOUR_MS = 3600 * 1000;

// Slack `ts` is seconds with a fraction, as a string. Returns seconds as a
// number, or null when the value is missing or not a finite number.
function tsSeconds(message) {
  const raw = message && message.ts;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function whole(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function selectInbox(messages, opts = {}) {
  const {
    now = Date.now(),
    limit = 30,
    perChannel = 3,
    freshHours = 24,
  } = opts;
  const list = Array.isArray(messages) ? messages : [];
  const max = whole(limit, 30);
  const cap = whole(perChannel, 3);
  const nowSeconds = now / 1000;
  const cutoff = nowSeconds - freshHours * 3600;

  // Missing ts sorts as "now", which matches how it counts as fresh.
  const entries = list.map(message => {
    const ts = tsSeconds(message);
    return {
      message,
      sortTs: ts === null ? nowSeconds : ts,
      fresh: ts === null || ts >= cutoff,
      direct: message.kind === 'dm' || message.kind === 'mention',
    };
  });
  entries.sort((a, b) => b.sortTs - a.sortTs);

  const groups = [
    entries.filter(e => e.fresh && e.direct),
    entries.filter(e => e.fresh && !e.direct),
    entries.filter(e => !e.fresh && e.direct),
    entries.filter(e => !e.fresh && !e.direct),
  ];

  const picked = [];
  const perChannelCount = new Map();
  for (const group of groups) {
    for (const entry of group) {
      if (picked.length >= max) break;
      if (!entry.direct) {
        const m = entry.message;
        const key = m.channelId || m.channel || '';
        const used = perChannelCount.get(key) || 0;
        if (used >= cap) continue;
        perChannelCount.set(key, used + 1);
      }
      picked.push(entry);
    }
  }

  picked.sort((a, b) => b.sortTs - a.sortTs);
  return picked.map(e => e.message);
}

module.exports = { selectInbox };
