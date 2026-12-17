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
let view = 'list';                 // 'list' | 'detail' | 'compose'
let composeFocus = 0;              // index into composeFields()
let lastViewChange = 0;            // debounce double-Enter from one tap
// The one-time reply-key field must be swipe-reachable too, or the
// first reply dead-ends at "enter your reply key" with no way to
// focus the field that takes it.
function composeFields() {
  return $('key-row').hidden
    ? ['reply-text', 'btn-send', 'btn-cancel']
    : ['reply-text', 'reply-key', 'btn-send', 'btn-cancel'];
}
let detailFocus = 0;               // which detail action is focused
const DETAIL_ACTIONS = ['btn-read', 'btn-mark-read', 'btn-reply', 'btn-dismiss', 'btn-back'];
let current = null;                // message shown in detail view
const readIds = new Set(JSON.parse(localStorage.getItem('slackReadIds') || '[]'));
function saveReadIds() {
  // Keep the stored set bounded; ids are channel:ts strings.
  localStorage.setItem('slackReadIds', JSON.stringify([...readIds].slice(-500)));
}
const dismissedIds = new Set(JSON.parse(localStorage.getItem('slackDismissedIds') || '[]'));
function dismiss(m) {
  dismissedIds.add(m.id);
  localStorage.setItem('slackDismissedIds', JSON.stringify([...dismissedIds].slice(-1000)));
  messages = messages.filter(x => x.id !== m.id);
  syncDismissed();
}
// The glasses don't reliably persist localStorage across reloads, so
// dismissals also live on the server, which filters the inbox.
function syncDismissed() {
  if (!dismissedIds.size) return;
  fetch(backendBase() + '/api/slack/dismiss', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key: localStorage.getItem('slackReplyKey') || '',
      ids: [...dismissedIds].slice(-1000),
    }),
  }).catch(() => {});
}
function markRead(m) {
  m.unread = false; readIds.add(m.id); saveReadIds();
  // Sync back to Slack too (needs the *:write user scopes; fails
  // quietly until they're approved — local state already updated).
  const key = localStorage.getItem('slackReplyKey');
  if (key && m.channelId && m.ts) {
    fetch(backendBase() + '/api/slack/mark-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, channel: m.channelId, ts: m.ts }),
    }).catch(() => {});
  }
}
let hasServerData = false;         // true once the companion server answered

const $ = (id) => document.getElementById(id);
const listEl = $('message-list');

function visible() {
  const live = messages.filter(m => !dismissedIds.has(m.id));
  if (filter === 'mentions') return live.filter(m => m.kind === 'mention');
  if (filter === 'dms') return live.filter(m => m.kind === 'dm');
  if (filter === 'channels') return live.filter(m => m.kind === 'channel');
  return live;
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

  // Keep the focused row on screen: with ~4 rows visible in 600px and
  // up to 20 messages, D-pad focus walks off the bottom without this.
  const focusedEl = listEl.children[focusIndex];
  if (focusedEl && view === 'list') {
    focusedEl.scrollIntoView({ block: 'nearest' });
  }

  $('empty-state').hidden = items.length > 0;
  $('unread-badge').textContent = messages.filter(m => m.unread && !dismissedIds.has(m.id)).length;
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
  $('detail-text').scrollTop = 0;
  $('compose').hidden = true;
  $('reply-status').hidden = true;
  view = 'detail'; detailFocus = 0; lastViewChange = Date.now();
  history.pushState({ view: 'detail' }, '');
  $('list-view').hidden = true;
  $('detail-view').hidden = false;
  $('detail-actions').hidden = false;
  // Header + tabs eat ~130px of the 600px screen; hiding them in
  // detail/compose gives long messages that much more reading room.
  $('header').hidden = true;
  render();
}

function closeDetail() {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  view = 'list'; lastViewChange = Date.now();
  $('detail-view').hidden = true;
  $('list-view').hidden = false;
  $('header').hidden = false;
  render();
}

function activateDetailAction() {
  if (!current) return;
  const id = DETAIL_ACTIONS[detailFocus];
  if (id === 'btn-back') closeDetail();
  if (id === 'btn-mark-read') { markRead(current); closeDetail(); }
  if (id === 'btn-reply') openCompose();
  if (id === 'btn-dismiss') { dismiss(current); closeDetail(); }
  if (id === 'btn-read') readAloud();
}


function openCompose() {
  view = 'compose'; composeFocus = 0; lastViewChange = Date.now();
  history.pushState({ view: 'compose' }, '');
  $('reply-text').value = '';
  $('key-row').hidden = Boolean(localStorage.getItem('slackReplyKey'));
  // Swap the detail buttons out while composing — showing both rows
  // pushes Send/Cancel off the bottom of the 600px screen.
  $('detail-actions').hidden = true;
  $('compose').hidden = false;
  if (!current.channelId) {
    // Demo/sample message — nowhere real to send.
    $('reply-status').textContent = 'Replies work on live messages only.';
    $('reply-status').hidden = false;
  } else {
    $('reply-status').hidden = true;
  }
  renderComposeFocus();
}

function closeCompose() {
  view = 'detail'; lastViewChange = Date.now();
  $('compose').hidden = true;
  $('detail-actions').hidden = false;
  renderDetailFocus();
}

function renderComposeFocus() {
  const fields = composeFields();
  if (composeFocus >= fields.length) composeFocus = fields.length - 1;
  fields.forEach((id, i) =>
    $(id).classList.toggle('focused', view === 'compose' && i === composeFocus));
  // Focusing a text field is what summons dictation / handwriting
  // input on the glasses.
  for (const id of ['reply-text', 'reply-key']) {
    if (view === 'compose' && fields[composeFocus] === id) $(id).focus();
    else if (document.activeElement === $(id)) $(id).blur();
  }
}

let sendingReply = false;
async function sendReply() {
  if (sendingReply) return; // one tap can arrive as two Enters
  if (!current.channelId) {
    $('reply-status').textContent = 'Replies work on live messages only.';
    $('reply-status').hidden = false;
    return;
  }
  const text = $('reply-text').value.trim();
  const status = $('reply-status');
  if (!text) { status.textContent = 'Write or dictate a reply first.'; status.hidden = false; return; }
  let key = localStorage.getItem('slackReplyKey');
  if (!key) {
    key = $('reply-key').value.trim();
    if (!key) { status.textContent = 'Enter your reply key (one-time).'; status.hidden = false; return; }
    localStorage.setItem('slackReplyKey', key);
  }
  status.textContent = 'Sending…'; status.hidden = false;
  sendingReply = true;
  try {
    const res = await fetch(backendBase() + '/api/slack/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key, text, channel: current.channelId,
        // Mentions get a threaded reply; DMs get a plain message.
        ...(current.kind === 'mention' ? { thread_ts: current.ts } : {}),
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'send failed');
    status.textContent = 'Sent ✓';
    markRead(current);
    setTimeout(closeDetail, 900);
  } catch (err) {
    if (String(err.message).includes('bad key')) {
      localStorage.removeItem('slackReplyKey');
      $('key-row').hidden = false;
      status.textContent = 'That key was rejected — re-enter it.';
    } else {
      status.textContent = 'Could not send: ' + err.message;
    }
  } finally {
    sendingReply = false;
  }
}

function readAloud() {
  // Meta documents a supported subset of speechSynthesis for concise
  // content through the glasses speaker, so queue the message in
  // short sentence-sized chunks instead of one long utterance.
  // Tap Read again to stop.
  const status = $('reply-status');
  if (!('speechSynthesis' in window)) {
    status.textContent = 'Read-aloud is not available in this webview.';
    status.hidden = false;
    $('compose').hidden = false;
    return;
  }
  if (speechSynthesis.speaking || speechSynthesis.pending) {
    speechSynthesis.cancel();
    return;
  }
  const spoken = `${current.author} in ${current.channel}: ${current.text}`
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/\s+/g, ' ')
    .trim();
  const chunks = [];
  let rest = spoken;
  while (rest.length > 180) {
    let cut = rest.lastIndexOf('. ', 180);
    if (cut < 60) cut = rest.lastIndexOf(' ', 180);
    if (cut < 60) cut = 180;
    chunks.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) chunks.push(rest);
  for (const chunk of chunks) {
    const utter = new SpeechSynthesisUtterance(chunk);
    utter.rate = 1.05;
    speechSynthesis.speak(utter);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Input: D-pad / Neural Band / keyboard ----------
document.addEventListener('keydown', (e) => {
  // The temple touchpad's tap sometimes arrives as key "Unidentified"
  // instead of Enter (Neural Band pinch sends Enter reliably). Treat
  // it as select everywhere except compose, where a tap on the text
  // field is what opens the dictation/handwriting composer.
  // Diagnostic: show the last key the glasses sent, in the footer.
  const dbg = document.getElementById('key-debug');
  if (dbg) dbg.textContent = 'key:' + e.key;
  const SELECT_KEYS = ['Unidentified', ' ', 'Select', 'OK'];
  const key = (SELECT_KEYS.includes(e.key) && view !== 'compose') ? 'Enter' : e.key;
  if (key === 'Enter' && Date.now() - lastViewChange < 700) return;
  if (view !== 'compose' &&
      ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Enter','Escape'].includes(key)) {
    e.preventDefault?.();
  }
  e = { ...e, key };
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
  } else if (view === 'compose') {
    if (e.key === 'Escape') closeCompose();
    else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      composeFocus = Math.min(composeFocus + 1, composeFields().length - 1); renderComposeFocus();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      composeFocus = Math.max(composeFocus - 1, 0); renderComposeFocus();
    } else if (e.key === 'Enter' && composeFields()[composeFocus] === 'btn-send') sendReply();
    else if (e.key === 'Enter' && composeFields()[composeFocus] === 'btn-cancel') closeCompose();
  } else {
    if (e.key === 'Escape') closeDetail();
    else if (e.key === 'ArrowRight') { detailFocus = Math.min(detailFocus + 1, DETAIL_ACTIONS.length - 1); renderDetailFocus(); }
    else if (e.key === 'ArrowLeft') { detailFocus = Math.max(detailFocus - 1, 0); renderDetailFocus(); }
    // Up/down scrolls a long message; left/right moves between actions.
    else if (e.key === 'ArrowDown') $('detail-text').scrollBy({ top: 160 });
    else if (e.key === 'ArrowUp') $('detail-text').scrollBy({ top: -160 });
    else if (e.key === 'Enter') activateDetailAction();
  }
});

document.querySelectorAll('.tab').forEach(t =>
  t.addEventListener('click', () => { filter = t.dataset.filter; focusIndex = 0; view = 'list'; closeDetail(); render(); }));
DETAIL_ACTIONS.forEach((id, i) =>
  $(id).addEventListener('click', () => { detailFocus = i; activateDetailAction(); }));
$('btn-send').addEventListener('click', sendReply);
$('btn-cancel').addEventListener('click', closeCompose);

// ---------- Data ----------
// The glasses page is hosted on GitHub Pages, the inbox API lives on
// the companion server. Point the app at it once with ?backend=https://…
// in the Web App URL — it's remembered in local storage after that.
// With no backend configured it tries the same origin (local dev).
function backendBase() {
  try {
    const qs = new URLSearchParams(location.search);
    const fromQs = qs.get('backend');
    if (fromQs) localStorage.setItem('slackBackend', fromQs);
    const base = fromQs || localStorage.getItem('slackBackend') || 'https://slack-glasses-server.onrender.com';
    return base.replace(/\/$/, '');
  } catch {
    return '';
  }
}
function inboxUrl() { return backendBase() + '/api/slack/inbox'; }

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
        const focusedId = visible()[focusIndex]?.id;
        messages = data.messages.map(m => ({ ...m, unread: m.unread && !readIds.has(m.id) }));
        const idx = visible().findIndex(m => m.id === focusedId);
        if (idx >= 0) focusIndex = idx;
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
syncDismissed();
load();
// Glanceable means current: refresh once a minute while browsing the
// list (not while reading a message), preserving filter and focus.
setInterval(() => { if (view === 'list') load(); }, 60000);

window.addEventListener('popstate', () => {
  if (view === 'compose') closeCompose();
  else if (view === 'detail') closeDetail();
});
