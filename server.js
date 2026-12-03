'use strict';
/*
 * Companion server for the Slack glasses Web App.
 *
 * Why a server at all? Slack tokens must never ship in glasses/browser
 * code. This tiny server (Node, no dependencies) is the only place a
 * Slack token would live. The glasses app only calls /api/slack/inbox.
 *
 * Today (no SLACK_BOT_TOKEN set): serves the app + sample inbox,
 * with "live": false so the UI honestly shows DEMO.
 *
 * To go live later:
 *   1. Create an app at https://api.slack.com/apps
 *   2. Bot Token Scopes: app_mentions:read, channels:history,
 *      groups:history, im:history, im:read, users:read
 *      (add chat:write only when replies are built)
 *   3. Event Subscriptions: app_mention, message.im
 *      Request URL: https://<your-host>/slack/events
 *   4. Run:  SLACK_BOT_TOKEN=xoxb-... SLACK_SIGNING_SECRET=... node server.js
 *   5. Implement fetchSlackInbox() against Slack's Web API and
 *      verify request signatures in /slack/events before trusting events.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const LIVE = Boolean(process.env.SLACK_BOT_TOKEN);

const SAMPLE = [
  { id: 's1', kind: 'mention', channel: '#eng', author: 'Priya',
    text: '@ames can you review the display latency numbers before standup? The Web App build is the one from this morning.',
    time: '9:41 AM', unread: true },
  { id: 's2', kind: 'dm', channel: 'DM', author: 'Marcus',
    text: 'Heads up — the demo glasses are charged and in the lab. Neural Band is paired to the left wrist one.',
    time: '9:12 AM', unread: true },
  { id: 's3', kind: 'mention', channel: '#product', author: 'Lena',
    text: '@ames the Slack-on-glasses prototype is exactly the use case the team asked about yesterday.',
    time: '8:57 AM', unread: true },
];

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };

function verifySlackSignature(req, rawBody) {
  const secret = process.env.SLACK_SIGNING_SECRET;
  if (!secret) return false;
  const ts = req.headers['x-slack-request-timestamp'];
  const sig = req.headers['x-slack-signature'] || '';
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = 'v0=' + crypto.createHmac('sha256', secret)
    .update(`v0:${ts}:${rawBody}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

async function fetchSlackInbox() {
  // TODO (live mode): call conversations.history / search.messages with
  // SLACK_BOT_TOKEN, map results to {id, kind, channel, author, text, time, unread}.
  return SAMPLE;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/slack/inbox') {
    const messages = LIVE ? await fetchSlackInbox() : SAMPLE;
    // CORS: the glasses page is served from GitHub Pages, a different
    // origin from this server, so the fetch needs explicit permission.
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ live: LIVE, messages }));
    return;
  }

  if (url.pathname === '/slack/events' && req.method === 'POST') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      // Slack URL verification handshake — answer before signature checks.
      if (body.type === 'url_verification') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: body.challenge }));
        return;
      }
      if (!verifySlackSignature(req, raw)) {
        res.writeHead(401); res.end('bad signature'); return;
      }
      // TODO (live mode): push body.event into the inbox store the
      // /api/slack/inbox endpoint serves from.
      res.writeHead(200); res.end('ok');
    });
    return;
  }

  // Static files
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(ROOT, file);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, () => {
  console.log(`Slack glasses app: http://localhost:${PORT}  (live Slack: ${LIVE})`);
});
