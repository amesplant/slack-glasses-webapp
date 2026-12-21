'use strict';
/*
 * Voice transcription for the glasses app. No dependencies.
 *
 * The glasses record up to 30 seconds of speech and send it as a WAV file
 * in base64 JSON. This module checks the request, sends the audio to
 * OpenAI speech-to-text, and returns the text.
 *
 * The server never stores the audio. The audio lives in memory while one
 * request runs. The module never logs the audio, the reply key, or the
 * OpenAI key.
 *
 * Two things are injected so tests can mock them: the fetch function and
 * the key check. The check comes from server.js. Nothing here touches the
 * network except through the injected fetch.
 */

const OPENAI_URL = 'https://api.openai.com/v1/audio/transcriptions';
const DEFAULT_MODEL = 'gpt-transcribe';
const DEFAULT_LANGUAGE = 'en';

// The glasses send at most 30 seconds. The server allows a little more.
const MAX_AUDIO_SECONDS = 35;
// The request body limit. 35 seconds of 16 kHz mono audio is about 1.5 MB in base64.
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const OPENAI_TIMEOUT_MS = 20 * 1000;

// Each call costs money. This guard counts calls for the whole server.
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const LANGUAGE_RE = /^[a-z]{2}$/;
const ERROR_TYPE_RE = /^[a-z0-9_.-]{1,40}$/;

// ---------- WAV header ----------

// Reads the RIFF/WAVE header and finds the length of the audio.
// Returns { ok: true, seconds, dataBytes } or { ok: false, error }.
function parseWav(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    return { ok: false, error: 'audio must be a WAV file' };
  }
  let bytesPerSecond = 0;
  let dataBytes = -1;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (id === 'fmt ') {
      if (size < 16 || start + 16 > buf.length) return { ok: false, error: 'bad WAV header' };
      const channels = buf.readUInt16LE(start + 2);
      const sampleRate = buf.readUInt32LE(start + 4);
      const bits = buf.readUInt16LE(start + 14);
      bytesPerSecond = sampleRate * channels * (bits / 8);
    } else if (id === 'data') {
      // A short file may declare more bytes than it holds. Count only what is there.
      dataBytes = Math.min(size, buf.length - start);
      break;
    }
    pos = start + size + (size % 2);
  }
  if (!(bytesPerSecond > 0)) return { ok: false, error: 'bad WAV header' };
  if (dataBytes < 0) return { ok: false, error: 'WAV file has no audio data' };
  if (dataBytes === 0) return { ok: false, error: 'audio is empty' };
  return { ok: true, seconds: dataBytes / bytesPerSecond, dataBytes };
}

// ---------- request checks ----------

// Turns the JSON body into WAV bytes. Returns { ok: true, wav, seconds } or { ok: false, error }.
function decodeAudio(body) {
  if (body.format !== undefined && body.format !== 'wav') {
    return { ok: false, error: 'format must be wav' };
  }
  const audio = body.audio;
  if (typeof audio !== 'string' || audio.length === 0) return { ok: false, error: 'audio is empty' };
  if (audio.length % 4 !== 0 || !BASE64_RE.test(audio)) return { ok: false, error: 'audio is not valid base64' };
  const wav = Buffer.from(audio, 'base64');
  const info = parseWav(wav);
  if (!info.ok) return info;
  if (info.seconds > MAX_AUDIO_SECONDS) {
    return { ok: false, error: `audio is longer than ${MAX_AUDIO_SECONDS} seconds` };
  }
  return { ok: true, wav, seconds: info.seconds };
}

// ---------- OpenAI call ----------

// Builds the multipart body. gpt-transcribe takes a list of languages.
// Other models take one language.
function buildForm(wav, model, language) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'reply.wav');
  form.append('model', model);
  form.append('response_format', 'json');
  if (model.startsWith('gpt-transcribe')) form.append('languages[]', language);
  else form.append('language', language);
  return form;
}

// Reads the short error type from an OpenAI error body, such as "invalid_request_error".
// It never reads the message, because a message can repeat part of a key.
async function readErrorType(res) {
  try {
    const data = await res.json();
    const type = data && data.error && data.error.type;
    return typeof type === 'string' && ERROR_TYPE_RE.test(type) ? type : 'unknown';
  } catch {
    return 'unknown';
  }
}

// ---------- service ----------

// checkKey: returns 'ok', 'bad', or 'unset'. server.js supplies it.
// fetchImpl: defaults to the global fetch, looked up at call time.
function createTranscribeService({
  checkKey,
  fetchImpl = (...args) => globalThis.fetch(...args),
  env = process.env,
  log = () => {},
  now = Date.now,
  timeoutMs = OPENAI_TIMEOUT_MS,
} = {}) {
  const callTimes = [];

  // Returns 0 when a call may go ahead, or the seconds to wait.
  function takeRateSlot() {
    const t = now();
    while (callTimes.length && t - callTimes[0] >= RATE_LIMIT_WINDOW_MS) callTimes.shift();
    if (callTimes.length >= RATE_LIMIT_MAX) {
      return Math.max(1, Math.ceil((callTimes[0] + RATE_LIMIT_WINDOW_MS - t) / 1000));
    }
    callTimes.push(t);
    return 0;
  }

  const fail = (status, error, headers) => ({ status, body: { ok: false, error }, headers: headers || {} });

  // Takes the raw request body text. Returns { status, body, headers }.
  async function handle(raw) {
    const apiKey = env.OPENAI_API_KEY;
    if (checkKey('') === 'unset' || !apiKey) return fail(503, 'not configured');

    let body;
    try { body = JSON.parse(raw); } catch { return fail(400, 'bad json'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'bad json');
    if (checkKey(body.key) !== 'ok') return fail(401, 'bad key');

    const audio = decodeAudio(body);
    if (!audio.ok) return fail(400, audio.error);

    const wait = takeRateSlot();
    if (wait) {
      return fail(429, 'too many transcriptions, try again later', { 'Retry-After': String(wait) });
    }

    const model = env.OPENAI_TRANSCRIBE_MODEL || DEFAULT_MODEL;
    const lang = String(env.TRANSCRIBE_LANGUAGE || '').trim().toLowerCase();
    const language = LANGUAGE_RE.test(lang) ? lang : DEFAULT_LANGUAGE;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(OPENAI_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: buildForm(audio.wav, model, language),
        signal: controller.signal,
      });
      if (!res.ok) {
        log(`transcribe: openai status ${res.status} type ${await readErrorType(res)}`);
        return fail(502, 'speech-to-text service failed');
      }
      let data;
      try { data = await res.json(); } catch {
        log('transcribe: openai status 200 type unreadable');
        return fail(502, 'speech-to-text service failed');
      }
      const text = typeof (data && data.text) === 'string' ? data.text.trim() : '';
      // An empty text is a success. The glasses show "nothing heard".
      return { status: 200, body: { ok: true, text }, headers: {} };
    } catch (err) {
      if (controller.signal.aborted) {
        log('transcribe: openai timeout');
        return fail(504, 'speech-to-text service timed out');
      }
      log('transcribe: openai network error');
      return fail(502, 'speech-to-text service failed');
    } finally {
      clearTimeout(timer);
    }
  }

  return { handle };
}

module.exports = {
  createTranscribeService,
  parseWav,
  decodeAudio,
  OPENAI_URL,
  DEFAULT_MODEL,
  DEFAULT_LANGUAGE,
  MAX_AUDIO_SECONDS,
  MAX_BODY_BYTES,
  OPENAI_TIMEOUT_MS,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
};
