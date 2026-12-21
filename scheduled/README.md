# My day snapshot: setup

The My day snapshot is a scheduled Claude task. It posts one JSON snapshot of your week to the glasses backend. The task is **not created yet**. This folder holds the three pieces it needs.

| File | What it is |
|---|---|
| `my-day-snapshot.md` | The prompt the scheduled task runs. |
| `post-snapshot.mjs` | The script that checks the snapshot and posts it. It has no dependencies and needs Node 18 or newer. |
| `README.md` | This guide. |

## 1. Save your reply key

The script needs the same key the server uses. That key is `REPLY_KEY` on Render.

1. Open the Render dashboard. Open the `slack-glasses-server` service. Open its Environment tab.
2. Copy the value of `REPLY_KEY`.
3. Create the folder `.my-day` in your home folder. On Windows, that is `%USERPROFILE%\.my-day`.
4. Create the file `reply-key.txt` in that folder. Paste the key as the only text. Save the file.

Do not paste the key into chat. Do not commit it. The script never prints the key.

You can also set the environment variable `MYDAY_REPLY_KEY`. The variable wins over the file.

## 2. Check a snapshot without posting

A dry run checks the snapshot against the server rules. It does not use the network and does not need a key.

```
node scheduled/post-snapshot.mjs path/to/snapshot.json --dry-run
```

A good file prints one line, for example `dry-run ok week=2026-12-21 rows=5 events=10 needsReply=2`. A bad file exits with code 2 and names the field that is wrong.

## 3. Post to a local server

1. Start the server with a throwaway key. Use any text as the key.

   ```
   REPLY_KEY=local-test-key node server.js
   ```

   On Windows PowerShell, run `$env:REPLY_KEY = "local-test-key"` first. Then run `node server.js`.

2. Post the snapshot. Use the same throwaway key.

   ```
   MYDAY_REPLY_KEY=local-test-key node scheduled/post-snapshot.mjs path/to/snapshot.json --url http://localhost:8080
   ```

   The server listens on port 8080 unless you set `PORT`.

3. Read the result. Send the key in the `X-Reply-Key` header.

   ```
   curl -H "X-Reply-Key: local-test-key" http://localhost:8080/api/day
   ```

A good post prints `ok snapshotAt=<time> rows=<n>`.

## 4. Post to Render

Leave out `--url`. The default is `https://slack-glasses-server.onrender.com`. You can also set `MYDAY_URL`. The free Render tier can take about a minute to wake. The script waits up to 70 seconds. It retries once after 5 seconds on a network error or a 5xx answer. It never retries a 4xx answer.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The post worked, or the dry run passed. |
| 1 | The server or the network failed. The script prints `error <status> <text>`. |
| 2 | The command or the snapshot is wrong. |
| 3 | No reply key was found. |

## Schedule

The task should run at these times. The times are the local time of your PC.

| When | Cron expression |
|---|---|
| Monday, 6:45 am | `45 6 * * 1` |
| Tuesday to Friday, 6:30 am | `30 6 * * 2-5` |
| Monday to Friday, 12:00 pm, optional refresh | `0 12 * * 1-5` |

The midday run gives fresh data after you answer meeting invites. It also restores the snapshot after a Render restart.

## Create the scheduled task later

Do these steps when you are ready. Nobody has done them yet.

1. Finish section 1 and run a local post from section 3.
2. Open Claude scheduled tasks. Create a task named "My day snapshot".
3. Paste the full text of `my-day-snapshot.md` as the prompt.
4. Set the working folder to this repo.
5. Set the cron expression. Repeat the task for each row in the schedule table.
6. Set the Malcolm and Google Calendar read tools to "Always allow". Allow the shell to run `node`. Nobody is there to click Approve at 6:30 am.
7. Run the task once by hand. Check that it prints one line that starts with `My day snapshot posted`.
