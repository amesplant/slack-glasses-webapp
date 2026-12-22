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

### Which messages the inbox returns

The inbox picks messages by priority, not only by time. DMs and mentions come first. Posts from the channels in `WATCH_CHANNELS` fill the rest, with at most 3 posts per channel. Messages from the last 24 hours rank before older ones, and the list holds 30 messages in total. The server sorts the final list newest first. Without this rule, busy channels filled all 30 slots and pushed out DMs. The logic is in `inbox-select.js`.

## My day API

The G2 glasses app shows hours worked against hours allocated for each project. Two routes serve it. A Claude scheduled task posts a snapshot each morning. The glasses read a merged view every time they launch or refresh.

The snapshot holds allocations, leave, and the calendar. The server fetches hours logged live from Teamwork on each read and merges them in. Without `SNAPSHOT_FILE`, the snapshot lives in memory only. A restart on Render then clears it. See "Snapshot storage" below.

The `scheduled/` folder holds the pieces that post the snapshot. `my-day-snapshot.md` is the prompt for the scheduled task. `post-snapshot.mjs` checks a snapshot file and posts it to `POST /api/day/snapshot`. `scheduled/README.md` explains how to save your key and run it. The task itself is not created yet.

### Environment variables

| Name | Required | Default | What it is |
|---|---|---|---|
| `REPLY_KEY` | yes | none | Shared key for both routes. With no value, both routes answer 503. |
| `TEAMWORK_TOKEN` | no | none | Personal Teamwork API token. With no value, hours are `null` and the response warns "Teamwork not configured". |
| `TEAMWORK_SITE` | no | `fueled.teamwork.com` | Teamwork host. |
| `TEAMWORK_USER_ID` | no | `333652` | Teamwork user whose time logs count. |

Set the values in the Render dashboard or your shell. Do not commit them. The server never logs the token and never returns it.

### Routes

`POST /api/day/snapshot` stores a snapshot. Send JSON with the snapshot fields below plus `key`, which must equal `REPLY_KEY`. The body limit is 64 KB.

| Status | Meaning |
|---|---|
| 200 | `{ "ok": true, "snapshotAt": "<ISO time>" }` |
| 400 | Bad JSON or an invalid snapshot. The body names the field, for example `{ "ok": false, "error": "invalid rows[0].label: must be at most 24 characters", "field": "rows[0].label" }`. |
| 401 | The key is wrong. |
| 413 | The body is over 64 KB. |
| 503 | `REPLY_KEY` is not set. |

`GET /api/day` returns the merged view. Send the key in the `X-Reply-Key` header. `OPTIONS /api/day` answers the browser preflight and allows the headers `Content-Type, X-Reply-Key` and the methods `GET, OPTIONS` from any origin. A valid key always gets HTTP 200 with a body, even when there is no snapshot or Teamwork fails. Problems appear in `warnings`. A wrong key gets 401. A missing `REPLY_KEY` gets 503.

Both routes answer before the static-file fallback. No file serves the snapshot.

### Snapshot fields

```json
{
  "key": "<REPLY_KEY>",
  "weekStart": "2026-12-21",
  "timeZone": "America/Chicago",
  "generatedAt": "2026-12-21T12:45:00Z",
  "workingDays": ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"],
  "leaveDates": ["2026-12-25"],
  "dayHours": { "2026-12-21": 9, "2026-12-22": 9, "2026-12-23": 9, "2026-12-24": 9 },
  "rows": [
    { "id": "bampfa", "label": "BAMPFA", "group": "project", "allocated": 16, "perDay": 4, "teamworkProjectIds": [465001] },
    { "id": "internal", "label": "Company/Internal", "group": "overhead", "planned": 4, "teamworkProjectIds": [465538] },
    { "id": "investments", "label": "Investments", "group": "investment", "planned": 1.5, "teamworkProjectIds": [] }
  ],
  "events": [
    { "date": "2026-12-21", "start": "09:30", "end": "10:00", "title": "Team sync", "category": "internal", "rsvp": "accepted" }
  ]
}
```

- `weekStart` is a Monday. All dates are `YYYY-MM-DD`.
- `timeZone` is an IANA name. The server uses it to decide which day each time log belongs to, and what "today" is.
- `rows` has 1 to 20 items. `id` is unique. `label` has at most 24 characters. `group` is `project`, `overhead`, or `investment`. The numbers are finite and 0 or more. `teamworkProjectIds` is an array of numbers and may be empty.
- `events` is optional, with at most 100 items. The server keeps only the fields shown. `rsvp` is optional and is `accepted`, `needsAction`, or `tentative`. A missing `rsvp` counts as `accepted`.
- Unknown fields are dropped.

### Merged view

```json
{
  "weekStart": "2026-12-21",
  "timeZone": "America/Chicago",
  "today": "2026-12-21",
  "snapshotAt": "2026-12-21T12:46:00.000Z",
  "hoursAt": "2026-12-21T18:00:00.000Z",
  "stale": false,
  "rows": [
    {
      "id": "bampfa", "label": "BAMPFA", "group": "project",
      "target": 16, "kind": "allocated",
      "logged": 2.75, "remaining": 13.25, "loggedToday": 2.25,
      "daily": [{ "date": "2026-12-21", "logged": 2.25, "leave": false }]
    }
  ],
  "totals": { "target": 25.5, "logged": 4.08, "remaining": 21.42 },
  "day": {
    "date": "2026-12-21", "working": true, "loggedHours": 5.58, "hoursLeft": 3.42,
    "events": [{ "date": "2026-12-21", "start": "09:30", "end": "10:00", "title": "Team sync", "category": "internal", "rsvp": "accepted" }]
  },
  "needsReply": [{ "date": "2026-12-22", "start": "11:00", "end": "11:30", "title": "Planning" }],
  "needsReplyCount": 1,
  "leaveDates": ["2026-12-25"],
  "workingDays": ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"],
  "warnings": []
}
```

How the server computes each field:

- `target` is `allocated` when the row has it, and `planned` otherwise. `kind` says which one. A row with neither has `target` of `null`.
- `logged` is the sum of Teamwork minutes for the row's project IDs, divided by 60 and rounded to 2 decimals. `remaining` is `target - logged`, never below 0.
- `daily` lists all seven days of the week, Monday first. Each entry has `leave`, which is true when that date is in `leaveDates`. `loggedToday` is the entry for `today`.
- `leaveDates` and `workingDays` repeat the snapshot lists. Each is an empty array when the snapshot has none, and when there is no snapshot.
- When hours are unavailable, `logged`, `remaining`, and `loggedToday` are `null` and `daily` is empty.
- `totals` add up the rows that have a value.
- `day.working` is true when `today` is in `workingDays` and not in `leaveDates`. `day.hoursLeft` is `dayHours[today]` minus `day.loggedHours`, never below 0. It is 0 on a day off, and `null` when hours are unavailable.
- `day.loggedHours` counts all hours logged today, including projects that no row claims.
- `day.events` holds today's events only. Each one has an `rsvp` value.
- `needsReply` lists events with `rsvp` of `needsAction`, dated today or later in `timeZone`. It is sorted by date then start time and holds at most 10 items. `needsReplyCount` is the full count before the cut. A missing time is `null`.
- Hours on a project that no row lists are not added to any row. They appear in `warnings` as `2.00 h on unmapped projects: 999`.
- `stale` is true when there is no snapshot, or when the snapshot's `weekStart` is not the current week in `timeZone`.
- With no snapshot, `rows` is empty, `snapshotAt` is `null`, and `warnings` holds `No snapshot yet`.

### Snapshot storage

The server stores the last accepted snapshot in a file, so a restart does not erase it. The file holds the validated snapshot and `snapshotAt`, the time of the original post. It holds no key and no Teamwork hours. A restored snapshot keeps its real age, and `stale` still compares `weekStart` with the current week.

Set `SNAPSHOT_FILE` to a file path to turn this on. With no value, the server keeps the snapshot in memory only, as before.

- At start, the server reads the file and runs the same check it runs on a POST. A missing, empty, corrupt, or invalid file gives one short log line, and the server starts with no snapshot.
- After each accepted POST, the server writes `<file>.tmp` in the same folder and renames it over the file. It creates the folder if it is missing.
- If the write fails, the POST still succeeds. The server logs one short line and keeps serving from memory.

The list of dismissed Slack message ids is stored on the same disk. Set `DISMISSED_FILE` to a file path, as `render.yaml` does with `/var/data/dismissed-ids.json`. Without a value, the list stays in memory.
The file holds message ids only, and at most 2000. When the list is full, the oldest ids drop first.

On Render, `render.yaml` attaches a persistent disk named `data` at `/var/data` with 1 GB, and sets `SNAPSHOT_FILE` to `/var/data/my-day-snapshot.json`. Only files under the mount path survive a deploy or restart. Render's disk docs say a disk attaches to a paid service, and a disk is reachable from one instance only. This service already runs on the paid `starter` plan. They also say a disk turns off zero-downtime deploys, so each deploy has a few seconds with no service. See https://render.com/docs/disks.

The cost is a monthly charge per GB. Render's pricing page lists persistent disks at $0.25 per GB per month, which is $0.25 a month for 1 GB. See https://render.com/pricing. Check that page for the current price.

Without the disk, every deploy and every restart erases the snapshot. The glasses then show "No snapshot yet" until the next post.

### Teamwork fetch and cache

The server calls `GET https://<TEAMWORK_SITE>/projects/api/v3/time.json` with the user, the week's start and end dates, `pageSize=500`, and Basic auth built from the token. It reads pages until one has fewer than 500 items or `meta.page.hasMore` is false. It skips deleted logs and gives each request 8 seconds.

The server keeps the computed hours for 20 seconds per week. Teamwork allows 150 requests a minute across the whole site, so the cache protects that limit. Reads at the same moment share one request.

If Teamwork fails, the server reuses the last good hours. `hoursAt` keeps the old time and `warnings` says `Showing hours from <ISO time>`. If there are no earlier hours, `logged` is `null` and `warnings` says `Teamwork unavailable`.

Run the tests with `npm test`.

## Voice transcription

The G2 glasses record a spoken reply and send it to `POST /api/transcribe`. The server sends the audio to OpenAI speech-to-text and returns the text. The glasses app then shows the text for you to confirm before it posts the reply to Slack.

The audio goes to OpenAI. This server does not store it. The audio stays in memory while one request runs, and then it is gone. The server never logs the audio, the reply key, or the OpenAI key. OpenAI keeps its own data under its own terms.

### Environment variables

| Name | Required | Default | What it is |
|---|---|---|---|
| `REPLY_KEY` | yes | none | Shared key, the same one the other routes use. |
| `OPENAI_API_KEY` | yes | none | Your OpenAI API key. With no value, the route answers 503 and the glasses show "Voice not configured". |
| `OPENAI_TRANSCRIBE_MODEL` | no | `gpt-transcribe` | The OpenAI model id. |
| `TRANSCRIBE_LANGUAGE` | no | `en` | A two-letter language code, such as `es`. |

Set the values in the Render dashboard or your shell. Do not commit them. `gpt-transcribe` takes a list of languages, so the server sends `languages[]`. Any other model gets the single `language` field.

### Route

`POST /api/transcribe` takes JSON with four fields. The glasses client sends all four.

| Field | Meaning |
|---|---|
| `key` | Must equal `REPLY_KEY`. The key goes in the body, not in a header. |
| `audio` | A WAV file as base64. The glasses send 16 kHz mono audio. |
| `format` | Optional. If you send it, it must be `wav`. |
| `sampleRate` | Optional. The server ignores it and reads the rate from the WAV header. |

A success returns `{ "ok": true, "text": "..." }` with the text trimmed. If nobody spoke, `text` is an empty string. The glasses show "nothing heard" for that.

| Status | Meaning |
|---|---|
| 200 | The transcript, possibly empty. |
| 400 | Bad JSON, bad base64, no WAV header, empty audio, or audio longer than 35 seconds. |
| 401 | The key is wrong. |
| 413 | The body is over 2 MB. |
| 429 | More than 20 transcriptions in the last 10 minutes. The `Retry-After` header gives the wait in seconds. |
| 502 | OpenAI returned an error or could not be reached. |
| 503 | `REPLY_KEY` or `OPENAI_API_KEY` is not set. |
| 504 | OpenAI did not answer within 20 seconds. |

`OPTIONS /api/transcribe` answers the browser preflight with the method `POST` and the header `Content-Type`, from any origin.

### Limits

Each call costs money, so the server limits it. The limit counts every transcription sent to OpenAI, across all clients, since the server started. A restart on Render resets the count. The limit is 20 transcriptions per 10 minutes. The audio limit is 35 seconds, and the glasses record at most 30. The constants are at the top of `transcribe.js`.

The OpenAI call uses `POST https://api.openai.com/v1/audio/transcriptions` with `response_format=json`. The server gives it 20 seconds to answer. OpenAI documents the endpoint at https://developers.openai.com/api/docs/guides/speech-to-text.

## Teamwork requests

The G2 glasses app shows the Teamwork comments that wait for your answer. `GET /api/teamwork/requests` returns them. The server only reads from Teamwork. It never writes.

### What counts as a request

A comment is a request when all of these are true:

1. It is a comment on a task.
2. It mentions you. The comment has a link with `data-mention` to `/people/<your id>` or `/app/people/<your id>`, or its text has `@First Last` or `@First`.
3. Someone else wrote it, in the last 7 days.
4. You have not commented on the same task since.
5. The mention does not only copy you in. A mention that has `cc` in the 20 characters before it does not count. A comment that is only `cc` and a list of names does not count either.

If a comment has no body text at all, the server trusts the Teamwork filter and keeps the comment. It adds the warning `mention not confirmed`.

### Route

Send the key in the `X-Reply-Key` header. The key is `REPLY_KEY`, the same one `/api/day` uses. The server reads `TEAMWORK_TOKEN`, `TEAMWORK_SITE`, and `TEAMWORK_USER_ID` the way "My day API" describes. `OPTIONS` answers the browser preflight like `/api/day` does.

| Status | Meaning |
|---|---|
| 200 | The list, as shown below. |
| 401 | The key is wrong. |
| 502 | Teamwork failed. The body is `{ "ok": false, "error": "<short message>" }`. The message never holds the token. |
| 503 | `REPLY_KEY` or `TEAMWORK_TOKEN` is not set. |

```json
{
  "ok": true,
  "fetchedAt": "2026-12-21T18:00:00.000Z",
  "windowDays": 7,
  "count": 1,
  "items": [
    {
      "id": "1234567",
      "taskId": "7654321",
      "project": "BAMPFA",
      "task": "Review the header",
      "from": "Priya Shah",
      "fromId": "7",
      "at": "2026-12-20T15:30:00.000Z",
      "ageDays": 1,
      "text": "@Ames Plant can you answer this?",
      "url": "https://fueled.teamwork.com/app/tasks/7654321?c=1234567"
    }
  ],
  "warnings": []
}
```

- `items` is sorted oldest first by `at` and holds at most 15 items. `count` is the full number of open requests, so it can be larger than `items.length`.
- `fromId` is the Teamwork id of the person who wrote the comment, as a string. It is an empty string when the comment has no author. The reply route uses it for the mention.
- `ageDays` counts calendar days from `at` to today. It is 0 for today. The server reads the days in `DISPLAY_TIME_ZONE`, which is `America/Chicago` when unset.
- `text` is the comment as plain text. The server removes HTML and collapses whitespace. It cuts the text at 700 characters and ends it with `…`.
- `warnings` holds short strings: `mention not confirmed`, `own comments truncated`, and `mention search truncated`.

### Teamwork calls and cache

The server makes at most 3 GET calls to `https://<TEAMWORK_SITE>/projects/api/v3/comments.json`, each with an 8 second limit and Basic auth built from the token.

1. Mentions, up to 2 pages of 50: `notifiedUserIds=<id>&updatedAfter=<7 days ago>&orderBy=date&orderMode=desc&pageSize=50&include=users,tasks,projects`. Page 2 adds `page=2`.
2. Your own comments, 1 page of 100: `userIds=<id>&updatedAfter=<7 days ago>&pageSize=100`.

The server keeps the result for 60 seconds. It does not keep an error. Reads at the same moment share one set of calls. The code is in `teamwork-requests.js`.

### What it does not cover

- Teamwork Chat and Teamwork Desk are not available on this Teamwork plan, so the route does not read them.
- Tasks assigned to you are not used. Only comments that mention you count.
- The route does not reply to comments. `POST /api/teamwork/reply` does that. See "Reply to a Teamwork request".
- The field names come from the Teamwork docs. They are not yet checked against live data. The code accepts `postedBy` or `createdBy`, `postedDateTime` or `createdAt`, and `htmlBody`, `html`, or `body`.

## Reply to a Teamwork request

`POST /api/teamwork/reply` posts a plain-text reply as a comment on a Teamwork task. The glasses app calls it after the user confirms the transcribed reply. The server posts nothing without that call. It also posts nothing for a task that is not in the current requests list.

### Route

The client sends the key in the JSON body, so the browser preflight needs only `Content-Type`. `OPTIONS` answers 204 like `/api/transcribe` does. The body limit is 10 KB.

```json
{ "key": "<REPLY_KEY>", "taskId": "7654321", "commentId": "1234567", "text": "Looks good. I will send it today." }
```

- `taskId` and `commentId` are strings of digits. They come from `taskId` and `id` of an item in `GET /api/teamwork/requests`.
- `text` is the reply. The server trims it. It must have 1 to 2000 characters after trimming.

A success returns `{ "ok": true, "postedAt": "2026-12-21T18:00:00.000Z" }`. The server does not return the new Teamwork comment.

| Status | Meaning |
|---|---|
| 200 | The comment is posted. |
| 400 | Bad JSON, a `taskId` or `commentId` that is not digits, empty text, or text over 2000 characters. |
| 401 | The key is wrong. |
| 403 | The task and comment pair is not in the current requests list. |
| 409 | The same task and the same text were sent in the last 2 minutes. |
| 413 | The body is over 10 KB. |
| 429 | More than 10 replies in the last hour. The `Retry-After` header gives the seconds to wait. |
| 502 | Teamwork failed. The body is `{ "ok": false, "error": "<short message>" }`. The message never holds the token. |
| 503 | `REPLY_KEY` or `TEAMWORK_TOKEN` is not set. |

The server checks in this order: 503, 401, 400, 403, 409, 429, then the post. The 413 check comes first of all, because the key is inside the body. A request that gets 401, 400, 403, or 409 does not use one of the 10 hourly slots. The code is in `teamwork-reply.js`. It needs no new environment variable.

### Safeguards

1. The pair must be a current request. The server reads the list from the same code as `GET /api/teamwork/requests`. If the cached list lacks the pair, the server reads Teamwork again once. If the pair is still missing, the answer is 403 `not a current request`.
2. The server takes the asker's id and name from that list. It ignores any such field in the body.
3. A reply has at most 2000 characters.
4. The same text on the same task is refused for 2 minutes. This guards against a double press. After a 4xx answer from Teamwork, the user may send the reply again at once. After a 5xx answer or a network error, the guard stays, because the comment may have posted.
5. The server posts at most 10 replies per hour.
6. The server never logs the reply text, the token, or the Authorization header. A failure logs the status code and the task id only.
7. A successful post clears the requests cache. The next read of the list goes to Teamwork.

### What the server sends to Teamwork

The server makes one call: `POST https://<TEAMWORK_SITE>/projects/api/v3/tasks/<taskId>/comments.json`. It uses Basic auth built from the token and an 8 second limit. The comment posts as the token's user. It is a normal task comment, not a thread reply. This is an example with fake data:

```json
{
  "comment": {
    "body": "<a href=\"/app/people/7\" data-mention=\"true\">@Priya Shah</a> Looks good. I will send it today.",
    "contentType": "HTML",
    "parseMentions": true
  },
  "commentOptions": { "parseMentions": true }
}
```

The comment starts with a mention of the person who asked. The mention is a link in the format Teamwork uses, with `data-mention="true"`. The Teamwork SDK says `parseMentions` makes the API read that link and notify the mentioned person. The Teamwork API docs list `parseMentions` under `commentOptions`. The SDK sends it inside `comment`. The server sends it in both places.

The server escapes the reply text for HTML: `&`, `<`, `>`, `"`, and `'`. A line break becomes `<br>`. The server also writes `@` as `&#64;`, so a spoken "@name" cannot mention a second person. The server sets no `notify` field.

### Not checked against live Teamwork

Nobody has run this against live Teamwork yet. These points are open:

- Whether the mention link notifies the asker. The Teamwork docs do not describe the link. The SDK comment does.
- Whether `parseMentions` works in `comment`, in `commentOptions`, or both.
- Which people a comment notifies when `notify` is missing.
- Whether `&#64;` keeps a spoken `@name` from mentioning someone.
- How Teamwork shows the comment.

Test with a task you own before you rely on it.

## Files

| File | What it is |
|---|---|
| `index.html` | 600×600 app shell, list + detail views |
| `styles.css` | Display-first styling: black bg, ≥88px rows, big type |
| `app.js` | D-pad/Neural Band key handling, filters, data loading with sample fallback |
| `server.js` | Zero-dependency server: static files, `/api/slack/inbox`, `/slack/events` webhook, `/api/day` routes, `/api/teamwork/requests`, `/api/teamwork/reply`, `/api/transcribe` |
| `day.js` | "My day" logic: snapshot validation, Teamwork fetch, merge math |
| `teamwork-requests.js` | Teamwork requests logic: finds unanswered mentions, filters, cache |
| `teamwork-reply.js` | Reply logic: current-request check, mention, duplicate and hourly limits, the Teamwork post |
| `inbox-select.js` | Picks which Slack messages the inbox returns: DMs and mentions first, a cap per watched channel, fresh before stale |
| `transcribe.js` | Voice transcription logic: WAV checks, OpenAI call, rate limit |
| `test/teamwork-reply.test.js` | Tests for `teamwork-reply.js` and the `/api/teamwork/reply` route. Run `npm test`. |
| `test/transcribe.test.js` | Tests for `transcribe.js` and the `/api/transcribe` route. Run `npm test`. |
| `test/teamwork-requests.test.js` | Tests for `teamwork-requests.js` and the `/api/teamwork/requests` route. Run `npm test`. |
| `test/inbox-select.test.js` | Tests for `inbox-select.js`. Run `npm test`. |
| `test/day.test.js` | Tests for `day.js` and the `/api/day` routes. Run `npm test`. |
| `scheduled/` | Prompt, post script, and setup guide for the My day snapshot task |
| `test/snapshot-storage.test.js` | Tests for saving and restoring the snapshot. Run `npm test`. |
| `test/post-snapshot.test.js` | Tests for `scheduled/post-snapshot.mjs`. Run `npm test`. |
| `manifest.json` | Web app manifest |
