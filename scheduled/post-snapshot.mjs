#!/usr/bin/env node
// Posts a "My day" snapshot to the glasses backend. No dependencies.
//
// Usage:
//   node scheduled/post-snapshot.mjs <snapshot.json> [--url <base>] [--dry-run]
//
// Exit codes:
//   0  Posted, or the dry run passed.
//   1  The server or the network failed.
//   2  The command line or the snapshot is wrong.
//   3  No reply key was found.
//
// The key comes from env MYDAY_REPLY_KEY, or from the file
// <home folder>/.my-day/reply-key.txt. This script never prints the key.
// Any text that reaches the screen has the key removed first.

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// day.js sits one folder above this file. Its validation is the source of truth.
const { validateSnapshot } = require(fileURLToPath(new URL('../day.js', import.meta.url)));

const DEFAULT_URL = 'https://slack-glasses-server.onrender.com';
const TIMEOUT_MS = 70 * 1000; // The free Render tier can take about a minute to wake.
// Tests set MYDAY_RETRY_MS to a small number. Real runs wait 5 seconds.
const retryFromEnv = Number(process.env.MYDAY_RETRY_MS);
const RETRY_MS = process.env.MYDAY_RETRY_MS && retryFromEnv >= 0 ? retryFromEnv : 5000;

let secret = ''; // The key, once known. Used only to remove it from text.

function clean(text) {
  let out = String(text);
  if (secret) out = out.split(secret).join('[key]');
  return out;
}

function fail(code, message) {
  console.error(clean(message));
  process.exit(code);
}

function parseArgs(argv) {
  const args = { file: null, url: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--url') {
      args.url = argv[++i];
      if (!args.url) fail(2, 'error usage: --url needs a value');
    } else if (a.startsWith('--')) fail(2, `error usage: unknown flag ${a}`);
    else if (args.file === null) args.file = a;
    else fail(2, 'error usage: give one snapshot file');
  }
  if (!args.file) {
    fail(2, 'error usage: node scheduled/post-snapshot.mjs <snapshot.json> [--url <base>] [--dry-run]');
  }
  return args;
}

function readSnapshot(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    fail(2, `error snapshot: cannot read ${file} (${err.code || 'read failed'})`);
  }
  let body;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    fail(2, `error snapshot: ${file} is not valid JSON`);
  }
  const result = validateSnapshot(body);
  if (!result.ok) fail(2, `error snapshot: invalid ${result.field}: ${result.message}`);
  return { body, snapshot: result.snapshot };
}

function readKey() {
  const fromEnv = (process.env.MYDAY_REPLY_KEY || '').trim();
  if (fromEnv) return fromEnv;
  const file = join(homedir(), '.my-day', 'reply-key.txt');
  try {
    const fromFile = readFileSync(file, 'utf8').trim();
    if (fromFile) return fromFile;
  } catch { /* Fall through to the message below. */ }
  fail(3, `error key: no reply key found. Create the file ${file} and put your REPLY_KEY in it. Or set MYDAY_REPLY_KEY.`);
}

function needsReplyCount(snapshot) {
  return snapshot.events.filter(e => e.rsvp === 'needsAction').length;
}

function describeServerText(text) {
  const trimmed = String(text || '').trim();
  try {
    const data = JSON.parse(trimmed);
    if (data && typeof data.error === 'string') return data.error;
  } catch { /* Not JSON. Use the raw text. */ }
  return trimmed.slice(0, 200) || 'no details';
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One POST attempt. Returns { status, text } or { networkError }.
async function attempt(endpoint, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: controller.signal,
    });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    const reason = err && err.name === 'AbortError'
      ? `timed out after ${TIMEOUT_MS / 1000} seconds`
      : (err && err.cause && err.cause.code) || (err && err.message) || 'request failed';
    return { networkError: reason };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { body, snapshot } = readSnapshot(args.file);

  if (args.dryRun) {
    console.log(`dry-run ok week=${snapshot.weekStart} rows=${snapshot.rows.length} ` +
      `events=${snapshot.events.length} needsReply=${needsReplyCount(snapshot)}`);
    return;
  }

  secret = readKey();
  const base = (args.url || process.env.MYDAY_URL || DEFAULT_URL).replace(/\/+$/, '');
  const endpoint = `${base}/api/day/snapshot`;
  // Send the validated fields only. A "key" inside the file never wins.
  const { key: ignored, ...fields } = body;
  const payload = JSON.stringify({ key: secret, ...fields });

  let result = await attempt(endpoint, payload);
  const retryable = r => r.networkError !== undefined || r.status >= 500;
  if (retryable(result)) {
    await sleep(RETRY_MS);
    result = await attempt(endpoint, payload);
  }

  if (result.networkError !== undefined) {
    fail(1, `error network ${result.networkError}`);
  }
  if (result.status >= 200 && result.status < 300) {
    let snapshotAt = 'unknown';
    try {
      const data = JSON.parse(result.text);
      if (data && typeof data.snapshotAt === 'string') snapshotAt = data.snapshotAt;
    } catch { /* Keep "unknown". */ }
    console.log(`ok snapshotAt=${snapshotAt} rows=${snapshot.rows.length}`);
    return;
  }
  fail(1, `error ${result.status} ${describeServerText(result.text)}`);
}

main().catch(err => {
  fail(1, `error unexpected ${err && err.message ? err.message : 'failure'}`);
});
