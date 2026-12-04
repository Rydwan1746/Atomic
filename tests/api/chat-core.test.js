import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validate, originAllowed, enforceLimits, memoryCounter, redisCounter, visitorId, handleChat, handleInfo, handleCheck, callGemini, modelCandidates, HttpError, LIMITS } from '../../api/_chat-core.js';
import { buildSafePayload } from '../../js/ai/firewall.js';

const state = {
  habits: [{ id: 'h1', name: 'Read', identity: 'Reader', category: 'Learning', createdAt: '2026-11-01T08:00:00' }],
  events: [], journal: [],
  alterEgo: { name: 'Sage', narrative: 'Calm', coreValues: ['Patience'], obstacleStrategy: 'One page first', behaviors: ['a', 'b', 'c'] }
};
const body = (mode = 'mirror', over = {}) => ({ mode, payload: buildSafePayload(state, mode), messages: [{ role: 'user', content: 'How am I doing?' }], ...over });
const geminiOk = (capture = {}) => async (url, init) => { capture.url = url; capture.body = JSON.parse(init.body); capture.headers = init.headers; return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Read: 0% so far.' }] } }] }) }; };
const env = { GEMINI_API_KEY: 'server-key-123456789' };
const req = (over = {}) => ({ method: 'POST', origin: 'https://atomic.example', host: 'atomic.example', ip: '1.2.3.4', body: body(), env, incr: memoryCounter(), ...over });

describe('Atomic AI server: validation', () => {
  it('accepts a well-formed request', () => assert.equal(validate(body()).mode, 'mirror'));
  it('rejects bad modes, missing payloads, non-user last messages and oversized payloads', () => {
    assert.throws(() => validate(body('coach')), HttpError);
    assert.throws(() => validate({ mode: 'mirror', messages: [{ role: 'user', content: 'x' }] }), HttpError);
    assert.throws(() => validate(body('mirror', { messages: [{ role: 'assistant', content: 'x' }] })), HttpError);
    assert.throws(() => validate(body('mirror', { payload: { context: { blob: 'x'.repeat(30000) } } })), e => e.status === 413);
  });
  it('never lets the Alter Ego into a Mirror prompt, even if the client sends it', () => {
    const b = body('mirror');
    b.payload.context.alterEgo = { name: 'Sage' };
    assert.equal('alterEgo' in validate(b).payload.context, false);
  });
  it('trims long messages', () => {
    const v = validate(body('mirror', { messages: [{ role: 'user', content: 'x'.repeat(5000) }] }));
    assert.equal(v.messages[0].content.length, 2000);
  });
});

describe('Atomic AI server: origin and limits', () => {
  it('only accepts this site or listed origins', () => {
    assert.equal(originAllowed('https://atomic.example', 'atomic.example'), true);
    assert.equal(originAllowed('https://evil.example', 'atomic.example'), false);
    assert.equal(originAllowed(undefined, 'atomic.example'), false);
    assert.equal(originAllowed('http://localhost:3000', 'atomic.example', 'http://localhost:3000'), true);
  });

  it('caps each visitor at 30 a day without spending the shared budget after that', async () => {
    const incr = memoryCounter();
    for (let i = 0; i < LIMITS.perVisitor; i++) await enforceLimits(incr, 'v1');
    await assert.rejects(enforceLimits(incr, 'v1'), e => e.status === 429 && e.code === 'limit_visitor');
    await assert.rejects(enforceLimits(incr, 'v1'), e => e.code === 'limit_visitor');
    assert.equal(await incr(`atomic:total:${new Date().toISOString().slice(0, 10)}`), LIMITS.perVisitor + 1);
  });

  it('caps everyone together at 500 a day', async () => {
    const incr = memoryCounter();
    const limits = { perVisitor: 30, total: 3 };
    for (let i = 0; i < 3; i++) await enforceLimits(incr, `v${i}`, new Date(), limits);
    await assert.rejects(enforceLimits(incr, 'v9', new Date(), limits), e => e.code === 'limit_total');
  });

  it('hashes visitors instead of storing IP addresses', () => {
    const id = visitorId('1.2.3.4', 'salt');
    assert.equal(id.includes('1.2.3.4'), false);
    assert.equal(id, visitorId('1.2.3.4', 'salt'));
    assert.notEqual(id, visitorId('1.2.3.5', 'salt'));
  });

  it('talks to Upstash with INCR and EXPIRE', async () => {
    let sent;
    const incr = redisCounter('https://redis.example/', 'tok', async (url, init) => { sent = { url, init }; return { ok: true, json: async () => [{ result: 4 }, { result: 1 }] }; });
    assert.equal(await incr('k'), 4);
    assert.equal(sent.url, 'https://redis.example/pipeline');
    assert.deepEqual(JSON.parse(sent.init.body), [['INCR', 'k'], ['EXPIRE', 'k', '172800']]);
  });
});

describe('Atomic AI server: requests', () => {
  it('builds the prompt on the server and calls Gemini with the server key', async () => {
    const cap = {};
    const out = await handleChat(req({ fetchImpl: geminiOk(cap) }));
    assert.equal(out.text, 'Read: 0% so far.');
    assert.equal(out.remaining, 29);
    assert.equal(cap.headers['x-goog-api-key'], env.GEMINI_API_KEY);
    assert.match(cap.body.systemInstruction.parts[0].text, /Objective Mirror/);
  });

  it('refuses other sites, wrong methods, and a missing key', async () => {
    await assert.rejects(handleChat(req({ origin: 'https://evil.example', fetchImpl: geminiOk() })), e => e.status === 403);
    await assert.rejects(handleChat(req({ method: 'PUT' })), e => e.status === 405);
    await assert.rejects(handleChat(req({ env: {} })), e => e.status === 503);
  });

  it('hides upstream details', async () => {
    const failing = async () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'internal detail' } }) });
    await assert.rejects(handleChat(req({ fetchImpl: failing })), e => e.status === 502 && !/internal detail/.test(e.message));
  });

  it('describes itself without secrets', () => {
    const info = handleInfo({ ...env, GEMINI_PAID: 'true' });
    assert.deepEqual(Object.keys(info).sort(), ['configured', 'exactLimits', 'limits', 'models', 'paidTier']);
    assert.equal(info.paidTier, true);
    assert.equal(JSON.stringify(info).includes(env.GEMINI_API_KEY), false);
    assert.equal(handleInfo({}).configured, false);
  });
});

describe('Atomic AI server: Gemini errors and model fallback', () => {
  const quiet = { error: () => {} };
  // Answers like Google: per-model status and error text.
  const google = (byModel, calls = []) => async (url, init) => {
    const model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
    calls.push({ model, body: JSON.parse(init.body) });
    const r = byModel[model] || byModel['*'];
    if (r.ok) return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: r.text }] } }] }) };
    return { ok: false, status: r.status, json: async () => ({ error: { code: r.status, message: r.message } }) };
  };

  it('tries the chosen model, then the default, then the latest alias', () => {
    assert.deepEqual(modelCandidates({}), ['gemini-2.5-flash-lite', 'gemini-flash-latest']);
    assert.deepEqual(modelCandidates({ GEMINI_MODEL: 'gemini-2.5-flash' }), ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-flash-latest']);
  });

  it('moves past a retired model', async () => {
    const calls = [];
    const fetchImpl = google({
      'gemini-2.5-flash': { status: 404, message: 'models/gemini-2.5-flash is not found for API version v1beta' },
      '*': { ok: true, text: 'Hello from lite.' }
    }, calls);
    const out = await callGemini({ ...env, GEMINI_MODEL: 'gemini-2.5-flash' }, 'S', [{ role: 'user', content: 'hi' }], fetchImpl, quiet);
    assert.equal(out.model, 'gemini-2.5-flash-lite');
    assert.equal(out.text, 'Hello from lite.');
    assert.deepEqual(calls.map(c => c.model), ['gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  });

  it('only sends a zero thinking budget to 2.5 models', async () => {
    const calls = [];
    const fetchImpl = google({ 'gemini-2.5-flash-lite': { status: 404, message: 'not found' }, '*': { ok: true, text: 'ok' } }, calls);
    await callGemini(env, 'S', [{ role: 'user', content: 'hi' }], fetchImpl, quiet);
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.equal('thinkingConfig' in calls[1].body.generationConfig, false);
  });

  it('names a rejected key (Google sends it as HTTP 400) and does not retry other models', async () => {
    const calls = [];
    const fetchImpl = google({ '*': { status: 400, message: 'API key not valid. Please pass a valid API key.' } }, calls);
    await assert.rejects(callGemini(env, 'S', [{ role: 'user', content: 'hi' }], fetchImpl, quiet), e => e.code === 'upstream_auth' && /rejected/.test(e.message));
    assert.equal(calls.length, 1);
  });

  it('names a quota limit', async () => {
    const fetchImpl = google({ '*': { status: 429, message: 'Resource has been exhausted (e.g. check quota).' } });
    await assert.rejects(callGemini(env, 'S', [{ role: 'user', content: 'hi' }], fetchImpl, quiet), e => e.code === 'upstream_quota');
  });

  it('logs Google\'s own error text for the owner but keeps it from visitors', async () => {
    const lines = [];
    const fetchImpl = google({ '*': { status: 400, message: 'API key not valid. Please pass a valid API key.' } });
    await assert.rejects(handleChat(req({ fetchImpl })), e => !/Please pass a valid/.test(e.message));
    await assert.rejects(callGemini(env, 'S', [{ role: 'user', content: 'hi' }], fetchImpl, { error: l => lines.push(l) }));
    assert.match(lines[0], /API key not valid/);
    assert.equal(lines[0].includes(env.GEMINI_API_KEY), false);
  });

  it('self-test reports the working model, or the exact problem', async () => {
    const ok = await handleCheck({ env, ip: '9.9.9.9', incr: memoryCounter(), fetchImpl: google({ '*': { ok: true, text: 'ready' } }), log: quiet });
    assert.equal(ok.ok, true);
    assert.equal(ok.model, 'gemini-2.5-flash-lite');
    const bad = await handleCheck({ env, ip: '9.9.9.9', incr: memoryCounter(), fetchImpl: google({ '*': { status: 400, message: 'API key not valid.' } }), log: quiet });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'upstream_auth');
    const none = await handleCheck({ env: {}, ip: '9.9.9.9', incr: memoryCounter() });
    assert.match(none.problem, /GEMINI_API_KEY is not set/);
  });
});
