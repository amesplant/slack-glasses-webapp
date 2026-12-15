'use strict';
/*
 * Slack inbox for Meta Ray-Ban Display — Web App prototype
 *
 * Data flow:
 *   1. Try GET /api/slack/inbox  (the companion server in server.js,
 *      which is where a real Slack token will live — never in this file)
 *   2. If that fails (e.g. you opened index.html directly), fall back
 *      to the sample messages below so the UI is testable anywhere.
 *
 * Input model (glasses + desktop testing are the same):
 *   ArrowUp / ArrowDown  move focus in the list
 *   ArrowLeft / ArrowRight  switch Mentions / DMs / All tabs
 *   Enter                open the focused message / activate a button
 *   Escape               back to the list
 * On the glasses these arrive as key events from the Neural Band /
 * captouch D-pad, so no glasses-specific input code is needed for v1.
 */

// ---------- Sample data (fallback only, clearly not your real Slack) ----------
const SAMPLE_MESSAGES = [
  { id: 's1', kind: 'mention', channel: '#eng', author: 'Priya',
    text: '@ames can you review the display latency numbers before standup? The Web App build is the one from this morning.',
    time: '9:41 AM', unread: true },
  { id: 's2', kind: 'dm', channel: 'DM', author: 'Marcus',
    text: 'Heads up — the demo glasses are charged and in the lab. Neural Band is paired to the left wrist one.',
    time: '9:12 AM', unread: true },
  { id: 's3', kind: 'mention', channel: '#product', author: 'Lena',
    text: '@ames the Slack-on-glasses prototype is exactly the use case the team asked about yesterday.',
    time: '8:57 AM', unread: true },
  { id: 's4', kind: 'channel', channel: '#general', author: 'Ops Bot',
    text: 'Deploy finished: wearables-webapp v0.3.1 is live on the staging URL.',
    time: '8:30 AM', unread: false },
  { id: 's5', kind: 'dm', channel: 'DM', author: 'Sam',
    text: 'Lunch after the build review? That place near the office again.',
    time: 'Yesterday', unread: false },
];

// ---------- State ----------
let messages = [];
let filter = 'mentions';           // 'mentions' | 'dms' | 'all'
let focusIndex = 0;                // index into the *visible* list
let view = 'list';                 // 'list' | 'detail'
let detailFocus = 0;               // which detail action is focused
const DETAIL_ACTIONS = ['btn-mark-read', 'btn-reply', 'btn-back'];
let current = null;                // message shown in detail view
const readIds = new Set();         // locally marked read; survives refresh
let hasServerData = false;         // true once the companion server answered

const $ = (id) => document.getElementById(id);
const listEl = $('message-list');

function visible() {
  if (filter === 'mentions') return messages.filter(m => m.kind === 'mention');
  if (filter === 'dms') return messages.filter(m => m.kind === 'dm');
  return messages;
}

// ---------- Rendering ----------
function render() {
  const items = visible();
  if (focusIndex >= items.length) focusIndex = Math.max(0, items.length - 1);

  listEl.innerHTML = '';
  items.forEach((m, i) => {
    const li = document.createElement('li');
    li.className = 'msg' + (m.unread ? ' unread' : '') + (i === focusIndex && view === 'list' ? ' focused' : '');
    li.innerHTML = `
      <div class="top"><span>${escapeHtml(m.channel)}</span><span>${escapeHtml(m.time)} ${m.unread ? '<span class="dot">●</span>' : ''}</span></div>
      <div class="author">${escapeHtml(m.author)}</div>
      <div class="preview">${escapeHtml(m.text)}</div>`;
    li.addEventListener('click', () => { focusIndex = i; openDetail(); });
    listEl.appendChild(li);
  });

  $('empty-state').hidden = items.length > 0;
  $('unread-badge').textContent = messages.filter(m => m.unread).length;
  document.querySelectorAll('.tab').forEach(t =>
    t.classList.toggle('active', t.dataset.filter === filter));
  renderDetailFocus();
}

function renderDetailFocus() {
  DETAIL_ACTIONS.forEach((id, i) =>
    $(id).classList.toggle('focused', view === 'detail' && i === detailFocus));
}

function openDetail() {
  const items = visible();
  if (!items.length) return;
  current = items[focusIndex];
  $('detail-channel').textContent = current.channel;
  $('detail-time').textContent = current.time;
  $('detail-author').textContent = current.author;
  $('detail-text').textContent = current.text;
  $('reply-note').hidden = true;
  view = 'detail'; detailFocus = 0;
  $('list-view').hidden = true;
  $('detail-view').hidden = false;
  render();
}

function closeDetail() {
  view = 'list';
  $('detail-view').hidden = true;
  $('list-view').hidden = false;
  render();
}

function activateDetailAction() {
  if (!current) return;
  const id = DETAIL_ACTIONS[detailFocus];
  if (id === 'btn-back') closeDetail();
  if (id === 'btn-mark-read') { current.unread = false; readIds.add(current.id); closeDetail(); }
  if (id === 'btn-reply') { $('reply-note').hidden = false; }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Input: D-pad / Neural Band / keyboard ----------
document.addEventListener('keydown', (e) => {
  if (view === 'list') {
    if (e.key === 'ArrowDown') { focusIndex = Math.min(focusIndex + 1, visible().length - 1); render(); }
    else if (e.key === 'ArrowUp') { focusIndex = Math.max(focusIndex - 1, 0); render(); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const order = ['mentions', 'dms', 'all'];
      let i = order.indexOf(filter);
      i = e.key === 'ArrowRight' ? (i + 1) % order.length : (i + order.length - 1) % order.length;
      filter = order[i]; focusIndex = 0; render();
    }
    else if (e.key === 'Enter') openDetail();
  } else {
    if (e.key === 'Escape') closeDetail();
    else if (e.key === 'ArrowRight') { detailFocus = Math.min(detailFocus + 1, DETAIL_ACTIONS.length - 1); renderDetailFocus(); }
    else if (e.key === 'ArrowLeft') { detailFocus = Math.max(detailFocus - 1, 0); renderDetailFocus(); }
    else if (e.key === 'Enter') activateDetailAction();
  }
});

document.querySelectorAll('.tab').forEach(t =>
  t.addEventListener('click', () => { filter = t.dataset.filter; focusIndex = 0; view = 'list'; closeDetail(); render(); }));
DETAIL_ACTIONS.forEach((id, i) =>
  $(id).addEventListener('click', () => { detailFocus = i; activateDetailAction(); }));

// ---------- Data ----------
// The glasses page is hosted on GitHub Pages, the inbox API lives on
// the companion server. Point the app at it once with ?backend=https://…
// in the Web App URL — it's remembered in local storage after that.
// With no backend configured it tries the same origin (local dev).
function inboxUrl() {
  try {
    const qs = new URLSearchParams(location.search);
    const fromQs = qs.get('backend');
    if (fromQs) localStorage.setItem('slackBackend', fromQs);
    const base = fromQs || localStorage.getItem('slackBackend') || 'https://slack-glasses-server.onrender.com';
    return base ? base.replace(/\/$/, '') + '/api/slack/inbox' : '/api/slack/inbox';
  } catch {
    return '/api/slack/inbox';
  }
}

async function load() {
  try {
    const res = await fetch(inboxUrl(), { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error('no backend');
    const data = await res.json();
    if (Array.isArray(data.messages)) {
      // Live mode: an empty inbox is a real answer — show the empty
      // state ("You're all caught up"), never the demo samples.
      // Demo mode: the server sends samples, so an empty array here
      // means something is off; fall through to the sample fallback.
      if (data.live || data.messages.length) {
        messages = data.messages.map(m => ({ ...m, unread: m.unread && !readIds.has(m.id) }));
        hasServerData = true;
        $('conn-status').textContent = data.live ? 'LIVE' : 'DEMO';
        $('conn-status').className = 'conn ' + (data.live ? 'live' : 'demo');
        render();
        return;
      }
    }
    throw new Error('empty');
  } catch {
    // A failed refresh keeps the last good inbox on screen. Only a
    // failed first load falls back to samples — and that retries soon,
    // because the usual cause is the Render free plan waking from sleep
    // (30–60s), after which the real inbox should replace the samples
    // without Ames having to reopen the app on the glasses.
    if (hasServerData) return;
    messages = SAMPLE_MESSAGES;
    render();
    setTimeout(load, 15000);
  }
}
load();
// Glanceable means current: refresh once a minute while browsing the
// list (not while reading a message), preserving filter and focus.
setInterval(() => { if (view === 'list') load(); }, 60000);
