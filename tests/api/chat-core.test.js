import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validate, originAllowed, enforceLimits, memoryCounter, redisCounter, visitorId, handleChat, handleInfo, HttpError, LIMITS } from '../../api/_chat-core.js';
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
    assert.deepEqual(Object.keys(info).sort(), ['configured', 'exactLimits', 'limits', 'model', 'paidTier']);
    assert.equal(info.paidTier, true);
    assert.equal(JSON.stringify(info).includes(env.GEMINI_API_KEY), false);
    assert.equal(handleInfo({}).configured, false);
  });
});
