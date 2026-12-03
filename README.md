# Slack for Meta Ray-Ban Display — Web App prototype

A glanceable Slack inbox built for the Meta Ray-Ban Display glasses
**Web Apps** path: plain HTML/CSS/JS, no SDK, no build step.
Shows Mentions, DMs, and All in a 600×600, black-background UI
designed for Neural Band / D-pad navigation.

Status: **working UI prototype with sample data.** The companion
server is ready for a real Slack token, but no workspace is
connected yet — the app honestly shows `DEMO` in the corner until
it is.

## Why Web Apps first

Meta offers two display paths. Web Apps is the fast one for
something new: standard web tech, preview in a browser, deploy to
the glasses via a URL. The native Device Access Toolkit
(Swift/Kotlin, camera + mic) is the follow-up if this needs
camera, microphone, or deep phone-app integration.

Sources:
- Meta announcement: https://developers.meta.com/blog/build-for-display-glasses/
- Web Apps docs: https://wearables.developer.meta.com/docs/develop/webapps
- Official starter kit: https://github.com/meta/meta-wearables-webapp

## Run it locally

No dependencies. Either open `index.html` in a browser (sample
data, fully navigable), or run the companion server:

```bash
node server.js          # http://localhost:8080
```

Drive it like the glasses: **↑↓** select, **←→** switch
Mentions / DMs / All, **Enter** open, **Esc** back.

## Put it on your glasses

The glasses need the app at an **HTTPS** URL (any static host
works: GitHub Pages, Netlify, Cloudflare Pages, Vercel — or serve
`server.js` behind HTTPS).

Then in the Meta AI app on the paired phone:

1. Enable Developer Mode: Settings → App Info → tap **App version** five times.
2. App Settings → App Connections → **Web Apps** → **Add a Web App** → name + your HTTPS URL → Connect.
3. The app appears in the apps grid on the glasses.

> Developer Mode steps are from Meta's Web Apps setup docs;
> menu names can shift during the developer preview — check the
> setup doc above if a label differs.

## Connect a real Slack workspace (next step)

Slack tokens never go in the glasses code. They live only in
`server.js`:

1. Create an app at https://api.slack.com/apps
2. Bot Token Scopes: `app_mentions:read`, `channels:history`,
   `groups:history`, `im:history`, `im:read`, `users:read`
   (add `chat:write` only when replies are built)
3. Event Subscriptions → Request URL:
   `https://<your-host>/slack/events`, subscribe to
   `app_mention` and `message.im`
4. Run the server with secrets in the environment:

```bash
SLACK_BOT_TOKEN=xoxb-... SLACK_SIGNING_SECRET=... node server.js
```

5. Finish `fetchSlackInbox()` in `server.js` (stubbed, with the
   mapping spelled out) and store events from `/slack/events`.

Signature verification for `/slack/events` is already
implemented in `server.js`.

## Files

| File | What it is |
|---|---|
| `index.html` | 600×600 app shell, list + detail views |
| `styles.css` | Display-first styling: black bg, ≥88px rows, big type |
| `app.js` | D-pad/Neural Band key handling, filters, data loading with sample fallback |
| `server.js` | Zero-dependency server: static files, `/api/slack/inbox`, `/slack/events` webhook |
| `manifest.json` | Web app manifest |
