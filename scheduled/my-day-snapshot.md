# My day snapshot

This is the prompt for the "My day snapshot" scheduled task. It replaces the reMarkable PDF planner. A fresh Claude session with no memory runs it. Follow every step in order.

## Purpose

Build one JSON snapshot of Ames Plant's week. Post it to the glasses backend. The Even G2 glasses app merges the snapshot with live Teamwork hours.

You gather data with three connectors: Malcolm, Google Calendar, and Teamwork. You write the JSON to a temp file. You run one script that posts it.

## Rules that never change

- Output exactly one line when the run works. Print no other chat text.
- Print the one line from step 8 when the run ends. A failure prints one error line instead. A calendar failure prints one warning line first.
- Never send Slack messages. Never send email. Never create, change, accept, or decline calendar events.
- Never read, print, or ask for the reply key. The script reads the key itself.
- Never post a snapshot that is missing Malcolm allocations.
- Never trim overtime. If allocations plus meetings exceed the day or week, post the full numbers.

## Fixed facts

- Malcolm employee id: 247.
- Time zone: `America/Chicago`. Use it for every date and time. Do not use the time zone of an event or of the calendar.
- Ames's email: `ames.plant@fueled.com`.
- Base day hours: Monday to Thursday 9 hours. Friday 4 hours.
- The repo folder is `C:\Users\Ames Plant\slack-glasses-webapp`. Call it `<REPO>` below.

## Steps

### 1. Work out the week

1. Get today's date in `America/Chicago`.
2. Find the Monday on or before today. Call it `weekStart`.
3. List the five dates Monday to Friday. Call them the week days.

### 2. Get the allocations from Malcolm

1. Call `get-allocations-tool` with `employee_id: 247`, `start_date` set to `weekStart`, and `end_date` set to that Friday. Ask for the fields `project_id`, `project`, `client`, `hours_per_day`, `start_at`, `end_at`, and `type`. Set `limit` to 200. Page with `offset` until you have every row.
2. Count Hard and Soft allocations alike.
3. The rows return `teamwork_id: null`. Do not use that value. For each distinct `project_id`, call `get-projects-tool` with `id` set to the project id. Ask for the fields `id`, `name`, `client`, and `teamwork_id`. If the call returns nothing, call it again with `active: false`. Retired projects only appear that way.
4. Keep the Teamwork project id from the project record as a number. If it is `null`, use the default in the bucket table below. If there is no default, use an empty list.
5. If any Malcolm call fails, stop. Do not post. Print `My day snapshot not posted: Malcolm failed: <short error>` and end the run.

### 3. Find the leave days

1. Treat any allocation whose project name starts with `Leave -` as leave. The main one is "Leave - Unavailable Time", project 1096. Do not make a row from it.
2. A leave allocation gives `hours_per_day` hours of leave on each week day it covers. Malcolm books a full leave day as 8 hours.
3. Call `get-upcoming-pto-tool` with `scope: "me"`, `start_date` set to `weekStart`, and `end_date` set to that Friday. Leave `include_pending` off.
4. Turn each approved PTO row into leave hours per day. Use `hours` divided by `days`. If either is missing, use 8.
5. For each week day, take the larger of the two sources. Do not add them. Malcolm often creates the allocation from the PTO request.
6. Work out each day's `dayHours`. Start from the base hours. Subtract the leave hours. Never go below 0.
7. A day is a **leave day** when `dayHours` reaches 0. Put that date in `leaveDates`. Leave it out of `workingDays` and `dayHours`.
8. A day with some leave but hours left is a **partial leave day**. Keep it in `workingDays`. Do not put it in `leaveDates`. Set its `dayHours` to the reduced value.
9. `workingDays` is the week days that are not leave days. `dayHours` has one entry for each working day.

### 4. Build the rows

Make one row for each bucket below. Then add one row for every other allocation.

| Bucket | Malcolm project ids | Row id | Label | Group | Teamwork ids by default |
|---|---|---|---|---|---|
| BAMPFA | 2521 | `bampfa` | `BAMPFA` | `project` | 466473 |
| Credit Karma FY27 | 2944 | `ck` | `Credit Karma FY27` | `project` | 466994 |
| CZI | 2548, 2551, 2554, and the retired 2254 | `czi` | `CZI (3 projects)` | `project` | 465829, 466496, 466497 |
| Company and internal | none | `internal` | `Company/Internal` | `overhead` | 465538 |
| Investments | none | `investments` | `Investments` | `investment` | none |

These examples are only defaults. Check each one against the Malcolm data from step 2.

Follow these rules.

- Group only the CZI projects. Put every Teamwork id from the CZI records into the `czi` row. Never add Teamwork project 464966. That is the old Credit Karma FY26 retainer.
- Do not drop any allocation. Every other Malcolm allocation for employee 247 in the week becomes its own row. Use `group: "project"`. This holds even when two projects share a client.
- Make the `id` a short lowercase slug of the client or project name. Use letters, digits, and hyphens. If an id already exists, add `-2`.
- Make the `label` at most 24 characters. Cut it if needed. Never use the full Malcolm name when it is longer.
- Use the Teamwork ids from step 2 for `teamworkProjectIds`.
- Skip the Company Time allocation, project 1042, if one ever appears. The `internal` row gets its hours from the calendar.
- Always include the `internal` and `investments` rows, even when their hours are 0.
- Order the rows: projects by `allocated` from high to low, then `internal`, then `investments`.
- Row ids must be unique. The snapshot may hold at most 20 rows. If you have more, merge the smallest project rows into one row. Use the id `other-projects` and the label `Other projects`.

Work out the hours for each project row. Round every number to 2 decimals.

- `allocated` is the sum of `hours_per_day` over the **working days**. Count a day only when it is a working day and the allocation is active on it. An allocation is active when `start_at` is on or before the day and `end_at` is on or after the day. A partial leave day counts as a working day. A leave day counts for nothing.
- For a grouped row, add up the hours of all its allocations.
- `perDay` is the bucket's `hours_per_day`. For a grouped row, it is the sum across its allocations. If that value changes during the week, use `allocated` divided by the number of days that had hours.
- The `internal` row has `planned` and no `allocated`. The `investments` row works the same way. Step 5 gives their hours.

### 5. Get the calendar from Google Calendar

1. Call `list_events` on the primary calendar. Set `startTime` to Monday `00:00:00`. Set `endTime` to Saturday `00:00:00`. Set `timeZone` to `America/Chicago`. Set `orderBy` to `startTime` and `pageSize` to 250. Follow `nextPageToken` until it ends.
2. If the call fails, set `events` to an empty list. Set `planned` to 0 on the `internal` and `investments` rows. Go on to step 6. Remember to print the warning in step 8.
3. Skip these events:
   - All-day events. These have a date but no time.
   - Cancelled events.
   - Events that Ames declined. Find the attendee entry for Ames. It has `self: true` or the email above. Skip the event when its `responseStatus` is `declined`.
   - Out-of-office events and focus-time blocks.
   - Events dated on a leave day, or on Saturday or Sunday.
4. Give each event an `rsvp` value.
   - `accepted` when Ames's response is accepted. Also `accepted` when Ames is the organizer, when Ames created the event, or when the event has no attendee list. This covers admin blocks.
   - `needsAction` when Ames's response is `needsAction`.
   - `tentative` when Ames's response is `tentative`.
5. Give each event a `category`. Check the rules in this order and use the first match.
   1. `investment`. The title names the DEI Council, the Accessibility Guild, or the Garret and Ames A11y Ongoing Sync. That sync is an investment meeting. It is not a BAMPFA meeting.
   2. `project`. The title or description names a project that has a row from step 4. Examples are BAMPFA, CK, Credit Karma, CZI, Biohub, and Learning Commons.
   3. `internal`. It is a company-wide meeting, a team or direct-report sync, a learning or knowledge session, admin time, or an HR item. "Company / Admin Time" is internal.
   4. `other`. Nothing above fits. Do not guess a project.
6. Write each event as `date`, `start`, `end`, `title`, `category`, and `rsvp`.
   - `date` is `YYYY-MM-DD`.
   - `start` and `end` are `HH:MM`, 24 hours, in `America/Chicago`.
   - `title` is cut to its first 40 characters.
7. Keep at most 100 events. If there are more, drop the latest `tentative` events first. Then drop the latest `accepted` ones.
8. Work out `planned` hours. Add the length of each event in hours.
   - **Count only events with `rsvp: "accepted"`.** Events with `needsAction` or `tentative` stay in `events`. They add nothing to `planned`.
   - `internal` row `planned` is the sum of accepted `internal` events.
   - `investments` row `planned` is the sum of accepted `investment` events.
   - `project` and `other` events add nothing to `planned`. The allocation covers project meetings.

### 6. Build the JSON

Make one object with these fields.

```json
{
  "weekStart": "2026-12-21",
  "timeZone": "America/Chicago",
  "generatedAt": "2026-12-21T12:45:00Z",
  "workingDays": ["2026-12-21", "2026-12-22"],
  "leaveDates": ["2026-12-25"],
  "dayHours": { "2026-12-21": 9, "2026-12-22": 9 },
  "rows": [
    { "id": "bampfa", "label": "BAMPFA", "group": "project", "allocated": 16, "perDay": 4, "teamworkProjectIds": [466473] },
    { "id": "internal", "label": "Company/Internal", "group": "overhead", "planned": 1.5, "teamworkProjectIds": [465538] },
    { "id": "investments", "label": "Investments", "group": "investment", "planned": 0, "teamworkProjectIds": [] }
  ],
  "events": [
    { "date": "2026-12-21", "start": "09:30", "end": "10:00", "title": "Team sync", "category": "internal", "rsvp": "accepted" }
  ]
}
```

- `generatedAt` is the current time as an ISO timestamp.
- Do not add a `key` field.
- Check the object before you save it.
  - Every date is a real date in the form `YYYY-MM-DD`. `weekStart` is a Monday.
  - Every row id is unique. Every label has at most 24 characters. There are at most 20 rows.
  - There are at most 100 events.

### 7. Write the file and post it

1. Write the JSON to a temp file. Use the system temp folder and the name `my-day-snapshot-<weekStart>.json`.
2. Run this command with `<REPO>` as the working directory.

   ```
   node scheduled/post-snapshot.mjs <full path of the temp file>
   ```

3. The script prints `ok snapshotAt=<iso> rows=<n>` and exits 0 when the post works.
4. If the script fails, print its error line and end the run. Do not retry. The script already retries once.

### 8. Print the result

Print one line when the post works.

```
My day snapshot posted for week <weekStart>: <N> rows, <M> need reply
```

- `<N>` is the number of rows you posted.
- `<M>` is the number of posted events with `rsvp: "needsAction"` dated today or later in `America/Chicago`.

If Google Calendar failed in step 5, print this line first.

```
Warning: Google Calendar was unavailable. Posted with no events.
```

If Malcolm failed, print the line from step 2. If the script failed, print its error line.

## Schedule

The task runs on weekday mornings. It also runs once at midday. The midday run gives fresh data after meeting replies, and after a server restart. A restart on Render clears the snapshot.

Create these runs. The times are the local time of the PC that runs the task. The PC must be on and awake. Keep the PC on Central Time, so the cron times match America/Chicago.

| When | Cron expression |
|---|---|
| Monday, 6:45 am | `45 6 * * 1` |
| Tuesday to Friday, 6:30 am | `30 6 * * 2-5` |
| Monday to Friday, 12:00 pm, optional refresh | `0 12 * * 1-5` |
