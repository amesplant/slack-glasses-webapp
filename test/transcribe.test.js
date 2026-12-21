'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const {
  createTranscribeService, parseWav, OPENAI_URL, DEFAULT_MODEL,
  MAX_AUDIO_SECONDS, MAX_BODY_BYTES, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS,
} = require('../transcribe');

// Fake keys. The tests never call the real OpenAI API.
const REPLY_KEY = 'throwaway-reply-key-7d1e';
const OPENAI_KEY = 'sk-test-throwaway-0123456789abcdef';

// ---------- helpers ----------

// Builds a silent 16 kHz mono 16-bit WAV file, the same layout the glasses client sends.
function makeWav(seconds, sampleRate = 16000) {
  const pcmLength = Math.round(seconds * sampleRate) * 2;
  const wav = Buffer.alloc(44 + pcmLength);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(36 + pcmLength, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(pcmLength, 40);
  return wav;
}

function requestBody(overrides = {}, seconds = 2) {
  return JSON.stringify({
    key: REPLY_KEY,
    audio: makeWav(seconds).toString('base64'),
    format: 'wav',
    sampleRate: 16000,
    ...overrides,
  });
}

function fakeCheckKey(keyValue = REPLY_KEY) {
  return provided => {
    if (!keyValue) return 'unset';
    return provided === keyValue ? 'ok' : 'bad';
  };
}

// A mock fetch that records its calls and answers with a canned response.
function mockFetch(respond) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  fn.calls = calls;
  return fn;
}

const okJson = text => async () => new Response(JSON.stringify({ text }), { status: 200 });

function makeService(overrides = {}) {
  const logs = [];
  const service = createTranscribeService({
    checkKey: fakeCheckKey(),
    fetchImpl: mockFetch(okJson('hello there')),
    env: { OPENAI_API_KEY: OPENAI_KEY },
    log: msg => logs.push(msg),
    ...overrides,
  });
  return { service, logs };
}

// ---------- unit tests ----------

test('happy path: sends the right multipart request and returns trimmed text', async () => {
  const fetchImpl = mockFetch(okJson('  Sounds good, see you at 3.  \n'));
  const { service } = makeService({ fetchImpl });
  const out = await service.handle(requestBody());
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(out.body, { ok: true, text: 'Sounds good, see you at 3.' });

  assert.strictEqual(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.strictEqual(url, OPENAI_URL);
  assert.strictEqual(url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.strictEqual(init.method, 'POST');
  assert.strictEqual(init.headers.Authorization, `Bearer ${OPENAI_KEY}`);
  assert.ok(init.signal instanceof AbortSignal);

  const form = init.body;
  assert.ok(form instanceof FormData);
  assert.strictEqual(form.get('model'), DEFAULT_MODEL);
  assert.strictEqual(form.get('response_format'), 'json');
  assert.deepStrictEqual(form.getAll('languages[]'), ['en']);
  assert.strictEqual(form.get('language'), null);
  const file = form.get('file');
  assert.strictEqual(file.name, 'reply.wav');
  assert.strictEqual(file.type, 'audio/wav');
  const sent = Buffer.from(await file.arrayBuffer());
  assert.deepStrictEqual(sent, makeWav(2));
});

test('env overrides the model and language; other models get a single language field', async () => {
  const fetchImpl = mockFetch(okJson('ok'));
  const { service } = makeService({
    fetchImpl,
    env: { OPENAI_API_KEY: OPENAI_KEY, OPENAI_TRANSCRIBE_MODEL: 'whisper-1', TRANSCRIBE_LANGUAGE: 'ES' },
  });
  await service.handle(requestBody());
  const form = fetchImpl.calls[0].init.body;
  assert.strictEqual(form.get('model'), 'whisper-1');
  assert.strictEqual(form.get('language'), 'es');
  assert.strictEqual(form.get('languages[]'), null);

  const second = mockFetch(okJson('ok'));
  const { service: gpt } = makeService({
    fetchImpl: second,
    env: { OPENAI_API_KEY: OPENAI_KEY, TRANSCRIBE_LANGUAGE: 'not a language' },
  });
  await gpt.handle(requestBody());
  assert.deepStrictEqual(second.calls[0].init.body.getAll('languages[]'), ['en']);
});

test('a wrong reply key gets 401 and never reaches OpenAI', async () => {
  const fetchImpl = mockFetch(okJson('x'));
  const { service } = makeService({ fetchImpl });
  const out = await service.handle(requestBody({ key: 'wrong' }));
  assert.strictEqual(out.status, 401);
  assert.strictEqual(out.body.ok, false);
  assert.strictEqual(fetchImpl.calls.length, 0);
  const missing = await service.handle(JSON.stringify({ audio: makeWav(1).toString('base64') }));
  assert.strictEqual(missing.status, 401);
});

test('503 when REPLY_KEY or OPENAI_API_KEY is not set', async () => {
  const fetchImpl = mockFetch(okJson('x'));
  const noReply = makeService({ fetchImpl, checkKey: fakeCheckKey('') }).service;
  let out = await noReply.handle(requestBody());
  assert.strictEqual(out.status, 503);
  assert.match(out.body.error, /not configured/);

  const noOpenai = makeService({ fetchImpl, env: {} }).service;
  out = await noOpenai.handle(requestBody());
  assert.strictEqual(out.status, 503);
  assert.match(out.body.error, /not configured/);
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('bad JSON and bad base64 get 400', async () => {
  const { service } = makeService();
  assert.strictEqual((await service.handle('{not json')).status, 400);
  assert.strictEqual((await service.handle('[1,2]')).status, 400);
  assert.strictEqual((await service.handle(requestBody({ audio: '***not base64***' }))).status, 400);
  assert.strictEqual((await service.handle(requestBody({ audio: 'abc' }))).status, 400);
  assert.strictEqual((await service.handle(requestBody({ format: 'mp3' }))).status, 400);
});

test('audio that is not a WAV file gets 400', async () => {
  const fetchImpl = mockFetch(okJson('x'));
  const { service } = makeService({ fetchImpl });
  const notWav = Buffer.from('ID3 this is an mp3 pretending to be audio, not a wav file at all');
  let out = await service.handle(requestBody({ audio: notWav.toString('base64') }));
  assert.strictEqual(out.status, 400);
  assert.match(out.body.error, /WAV/);

  // RIFF but not WAVE.
  const riff = makeWav(1);
  riff.write('AVI ', 8, 'latin1');
  out = await service.handle(requestBody({ audio: riff.toString('base64') }));
  assert.strictEqual(out.status, 400);
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('audio longer than 35 seconds gets 400; 35 seconds is accepted', async () => {
  const fetchImpl = mockFetch(okJson('fine'));
  const { service } = makeService({ fetchImpl });
  let out = await service.handle(requestBody({}, MAX_AUDIO_SECONDS + 1));
  assert.strictEqual(out.status, 400);
  assert.match(out.body.error, /35 seconds/);
  assert.strictEqual(fetchImpl.calls.length, 0);

  out = await service.handle(requestBody({}, MAX_AUDIO_SECONDS));
  assert.strictEqual(out.status, 200);
  assert.ok(Buffer.byteLength(requestBody({}, MAX_AUDIO_SECONDS)) < MAX_BODY_BYTES);
});

test('empty audio gets 400', async () => {
  const { service } = makeService();
  assert.strictEqual((await service.handle(requestBody({ audio: '' }))).status, 400);
  assert.strictEqual((await service.handle(JSON.stringify({ key: REPLY_KEY }))).status, 400);
  // A valid header with no samples.
  const out = await service.handle(requestBody({ audio: makeWav(0).toString('base64') }));
  assert.strictEqual(out.status, 400);
  assert.match(out.body.error, /empty/);
});

test('parseWav finds the data chunk after extra chunks and reports seconds', () => {
  const wav = makeWav(3);
  const extra = Buffer.alloc(8 + 4);
  extra.write('LIST', 0, 'latin1');
  extra.writeUInt32LE(4, 4);
  extra.write('INFO', 8, 'latin1');
  const withExtra = Buffer.concat([wav.subarray(0, 36), extra, wav.subarray(36)]);
  const info = parseWav(withExtra);
  assert.strictEqual(info.ok, true);
  assert.strictEqual(info.seconds, 3);
});

test('an OpenAI 500 becomes 502 and the keys never leak', async () => {
  const fetchImpl = mockFetch(async () => new Response(
    JSON.stringify({ error: { type: 'server_error', message: `Incorrect API key provided: ${OPENAI_KEY}` } }),
    { status: 500 },
  ));
  const { service, logs } = makeService({ fetchImpl });
  const out = await service.handle(requestBody());
  assert.strictEqual(out.status, 502);
  assert.strictEqual(out.body.ok, false);
  const everything = JSON.stringify(out) + logs.join('\n');
  assert.ok(!everything.includes(OPENAI_KEY));
  assert.ok(!everything.includes(REPLY_KEY));
  assert.ok(!/authorization|bearer/i.test(everything));
  assert.deepStrictEqual(logs, ['transcribe: openai status 500 type server_error']);
});

test('a network failure becomes 502 and logs no detail', async () => {
  const fetchImpl = mockFetch(async () => { throw new Error(`connect failed for ${OPENAI_KEY}`); });
  const { service, logs } = makeService({ fetchImpl });
  const out = await service.handle(requestBody());
  assert.strictEqual(out.status, 502);
  assert.ok(!(JSON.stringify(out) + logs.join('\n')).includes(OPENAI_KEY));
});

test('an unreadable OpenAI success body becomes 502', async () => {
  const fetchImpl = mockFetch(async () => new Response('<html>oops</html>', { status: 200 }));
  const { service } = makeService({ fetchImpl });
  assert.strictEqual((await service.handle(requestBody())).status, 502);
});

test('a slow OpenAI call is cut off by the timeout', async () => {
  let aborted = false;
  const fetchImpl = mockFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true;
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  }));
  const { service, logs } = makeService({ fetchImpl, timeoutMs: 25 });
  const out = await service.handle(requestBody());
  assert.strictEqual(out.status, 504);
  assert.strictEqual(out.body.ok, false);
  assert.ok(aborted);
  assert.deepStrictEqual(logs, ['transcribe: openai timeout']);
});

test('an empty transcript is a success with empty text', async () => {
  for (const reply of ['', '   \n', null]) {
    const { service } = makeService({ fetchImpl: mockFetch(okJson(reply)) });
    const out = await service.handle(requestBody());
    assert.strictEqual(out.status, 200);
    assert.deepStrictEqual(out.body, { ok: true, text: '' });
  }
});

test('rate limit: 20 calls per 10 minutes, then 429, then it recovers', async () => {
  let clock = 1_000_000;
  const fetchImpl = mockFetch(okJson('hi'));
  const { service } = makeService({ fetchImpl, now: () => clock });
  for (let i = 0; i < RATE_LIMIT_MAX; i++) {
    assert.strictEqual((await service.handle(requestBody())).status, 200, `call ${i + 1}`);
    clock += 1000;
  }
  const out = await service.handle(requestBody());
  assert.strictEqual(out.status, 429);
  assert.match(out.body.error, /too many/);
  assert.ok(Number(out.headers['Retry-After']) > 0);
  assert.strictEqual(fetchImpl.calls.length, RATE_LIMIT_MAX);

  // Rejected requests do not use up slots.
  const bad = await service.handle(requestBody({ key: 'wrong' }));
  assert.strictEqual(bad.status, 401);

  clock += RATE_LIMIT_WINDOW_MS;
  assert.strictEqual((await service.handle(requestBody())).status, 200);
});

// ---------- HTTP tests ----------

function request(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path, headers: { Connection: 'close', ...headers },
    }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('over HTTP: preflight, auth, validation, size limit, and a mocked OpenAI reply', async t => {
  const saved = {};
  for (const k of ['REPLY_KEY', 'OPENAI_API_KEY', 'OPENAI_TRANSCRIBE_MODEL', 'TRANSCRIBE_LANGUAGE']) saved[k] = process.env[k];
  delete process.env.OPENAI_TRANSCRIBE_MODEL;
  delete process.env.TRANSCRIBE_LANGUAGE;
  process.env.REPLY_KEY = REPLY_KEY;
  process.env.OPENAI_API_KEY = OPENAI_KEY;

  // Only api.openai.com is mocked. Any other URL uses the real fetch, so no test can reach OpenAI.
  const realFetch = globalThis.fetch;
  const openaiCalls = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.openai.com/')) {
      openaiCalls.push({ url, init });
      return new Response(JSON.stringify({ text: ' voice reply text ' }), { status: 200 });
    }
    return realFetch(url, init);
  };

  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };

  const { server } = require('../server');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => {
    globalThis.fetch = realFetch;
    console.error = origError;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    server.close(resolve);
  }));
  const json = { 'Content-Type': 'application/json' };
  const seen = [];
  const send = async (method, path, opts) => {
    const r = await request(port, method, path, opts);
    seen.push(r.raw, JSON.stringify(r.headers));
    return r;
  };

  // CORS preflight allows what the client sends.
  let r = await send('OPTIONS', '/api/transcribe', {
    headers: {
      Origin: 'https://example.test',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.match(r.headers['access-control-allow-methods'], /POST/);
  assert.match(r.headers['access-control-allow-headers'], /Content-Type/i);

  r = await send('GET', '/api/transcribe');
  assert.strictEqual(r.status, 405);

  // Wrong key.
  r = await send('POST', '/api/transcribe', { headers: json, body: requestBody({ key: 'nope' }) });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  // Not a WAV file.
  r = await send('POST', '/api/transcribe', {
    headers: json, body: requestBody({ audio: Buffer.from('not a wav file, just text').toString('base64') }),
  });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(openaiCalls.length, 0);

  // Over 2 MB.
  r = await send('POST', '/api/transcribe', {
    headers: json, body: JSON.stringify({ key: REPLY_KEY, audio: 'A'.repeat(MAX_BODY_BYTES + 10) }),
  }).catch(err => ({ status: 'connection error', err }));
  assert.ok(r.status === 413 || r.status === 'connection error');
  assert.strictEqual(openaiCalls.length, 0);

  // Success.
  r = await send('POST', '/api/transcribe', { headers: json, body: requestBody() });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { ok: true, text: 'voice reply text' });
  assert.strictEqual(openaiCalls.length, 1);
  assert.strictEqual(openaiCalls[0].init.headers.Authorization, `Bearer ${OPENAI_KEY}`);

  // Unset OpenAI key gives 503.
  delete process.env.OPENAI_API_KEY;
  r = await send('POST', '/api/transcribe', { headers: json, body: requestBody() });
  assert.strictEqual(r.status, 503);
  process.env.OPENAI_API_KEY = OPENAI_KEY;

  // Unset reply key gives 503.
  delete process.env.REPLY_KEY;
  r = await send('POST', '/api/transcribe', { headers: json, body: requestBody() });
  assert.strictEqual(r.status, 503);
  process.env.REPLY_KEY = REPLY_KEY;

  // Neither key appears in any response body, any header, or any log line.
  const everything = seen.join('\n') + errors.join('\n');
  assert.ok(!everything.includes(OPENAI_KEY));
  assert.ok(!everything.includes(REPLY_KEY));
});
