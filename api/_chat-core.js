// Server side of "Atomic AI": the hosted chat provider. Runs as a Vercel Function (see api/chat.js).
//
// - Holds the Gemini API key (env GEMINI_API_KEY); it never reaches the browser.
// - Rebuilds the system prompt on the server from the firewall payload, so the endpoint cannot be used as a
//   general-purpose Gemini proxy with arbitrary prompts.
// - Enforces daily caps per visitor and in total. Visitors are counted by a salted hash of their IP address;
//   the address itself is never stored. Counters live in Upstash Redis when configured (exact across all
//   servers) and in memory otherwise (approximate: each server instance counts separately).
// - Stores nothing else. Messages pass through to Google and the reply comes straight back.
//
// Files in api/ that start with an underscore are not exposed as routes by Vercel.
import { createHash } from 'node:crypto';
import { buildSystemPrompt } from '../js/ai/prompts.js';
import { geminiChat, AIError, DEFAULTS } from '../js/ai/adapters.js';

export const LIMITS = { perVisitor: 30, total: 500 };
const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY = 6;
const MAX_PAYLOAD_BYTES = 24000;

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// --- Request validation ------------------------------------------------------------

const isObject = v => v && typeof v === 'object' && !Array.isArray(v);

export function validate(body) {
  if (!isObject(body)) throw new HttpError(400, 'bad_request', 'Expected a JSON object.');
  const { mode, payload, messages } = body;
  if (mode !== 'mirror' && mode !== 'future') throw new HttpError(400, 'bad_request', 'Unknown mode.');
  if (!isObject(payload) || !isObject(payload.context)) throw new HttpError(400, 'bad_request', 'Missing payload.');
  if (JSON.stringify(payload).length > MAX_PAYLOAD_BYTES) throw new HttpError(413, 'too_large', 'Payload too large.');
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_HISTORY + 1) {
    throw new HttpError(400, 'bad_request', 'Expected 1 to 7 messages.');
  }
  const clean = messages.map(m => {
    if (!isObject(m) || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') {
      throw new HttpError(400, 'bad_request', 'Malformed message.');
    }
    return { role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) };
  });
  if (clean.at(-1).role !== 'user') throw new HttpError(400, 'bad_request', 'The last message must be from the user.');
  // The payload decides which context the prompt contains; it must match the mode (Mirror never gets the Alter Ego).
  const context = mode === 'future'
    ? { alterEgo: payload.context.alterEgo, identities: payload.context.identities, habits: payload.context.habits, woopPlans: payload.context.woopPlans }
    : { today: payload.context.today, totals: payload.context.totals, habits: payload.context.habits,
        votesLast7DaysByIdentity: payload.context.votesLast7DaysByIdentity, patterns: payload.context.patterns, scorecard: payload.context.scorecard };
  return {
    mode,
    payload: { mode, context, journalSnippets: Array.isArray(payload.journalSnippets) ? payload.journalSnippets.slice(0, 3) : [] },
    messages: clean
  };
}

// --- Origin check ------------------------------------------------------------------
// Only pages served from this site (or ALLOWED_ORIGINS) may call the endpoint from a browser.
// This stops other websites from using it; it is not a defence against scripts, which the caps cover.
export function originAllowed(origin, host, allowed = '') {
  if (!origin) return false;
  const list = allowed.split(',').map(s => s.trim()).filter(Boolean);
  if (list.includes(origin)) return true;
  try { return new URL(origin).host === host; } catch { return false; }
}

// --- Daily caps --------------------------------------------------------------------

export const dayKey = (now = new Date()) => now.toISOString().slice(0, 10);   // UTC day

export function visitorId(ip, salt) {
  return createHash('sha256').update(`${salt}:${ip || 'unknown'}`).digest('hex').slice(0, 32);
}

// In-memory counter: fine for local use and small traffic; each server instance counts on its own.
export function memoryCounter() {
  const counts = new Map();
  return async key => {
    const n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    if (counts.size > 5000) counts.delete(counts.keys().next().value);
    return n;
  };
}

// Upstash Redis REST counter (INCR + EXPIRE in one pipeline). No SDK needed.
export function redisCounter(url, token, fetchImpl = fetch) {
  return async key => {
    const resp = await fetchImpl(`${url.replace(/\/$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([['INCR', key], ['EXPIRE', key, '172800']])
    });
    if (!resp.ok) throw new Error(`Counter store returned ${resp.status}`);
    const out = await resp.json();
    return Number(out?.[0]?.result);
  };
}

// Counts this request and throws 429 when a cap is exceeded.
export async function enforceLimits(incr, visitor, now = new Date(), limits = LIMITS) {
  const day = dayKey(now);
  // Per-visitor first, so someone over their own cap does not use up everyone else's shared budget.
  const mine = await incr(`atomic:visitor:${day}:${visitor}`);
  if (mine > limits.perVisitor) throw new HttpError(429, 'limit_visitor', `You have used today's ${limits.perVisitor} Atomic AI messages.`);
  const total = await incr(`atomic:total:${day}`);
  if (total > limits.total) throw new HttpError(429, 'limit_total', 'Atomic AI has reached its daily limit for everyone.');
  return { used: mine, remaining: Math.max(0, limits.perVisitor - mine) };
}

// --- The request ---------------------------------------------------------------------

// env: { GEMINI_API_KEY, GEMINI_MODEL?, ALLOWED_ORIGINS?, RATE_SALT?, UPSTASH/KV REST vars? }
export async function handleChat({ method, origin, host, ip, body, env, incr, fetchImpl, now = new Date() }) {
  if (method !== 'POST') throw new HttpError(405, 'method', 'Use POST.');
  if (!originAllowed(origin, host, env.ALLOWED_ORIGINS)) throw new HttpError(403, 'origin', 'Requests must come from the Atomic site.');
  if (!env.GEMINI_API_KEY) throw new HttpError(503, 'not_configured', 'Atomic AI is not set up on this deployment yet.');
  const req = validate(body);
  const quota = await enforceLimits(incr, visitorId(ip, env.RATE_SALT || env.GEMINI_API_KEY.slice(-12)), now);
  const { text, model } = await callGemini(env, buildSystemPrompt(req.mode, req.payload), req.messages, fetchImpl);
  return { text, model, remaining: quota.remaining };
}

// Models to try, in order: the owner's choice, the default, then Google's moving alias.
export function modelCandidates(env) {
  return [...new Set([env.GEMINI_MODEL, DEFAULTS.gemini.model, DEFAULTS.gemini.fallback].filter(Boolean))];
}

// Calls Gemini, moving to the next model only when the current one is retired or unknown.
// Logs Google's own error text for the site owner (Vercel > Logs); visitors get a short, safe message.
export async function callGemini(env, system, messages, fetchImpl, log = console) {
  let last;
  for (const model of modelCandidates(env)) {
    try {
      const text = await geminiChat({ system, messages, settings: { model }, apiKey: env.GEMINI_API_KEY, fetchImpl });
      return { text, model };
    } catch (err) {
      last = err;
      log.error?.(`[atomic-ai] Gemini ${model} failed: ${err.kind || 'error'} ${err.status || ''} ${err.message}`);
      if (!(err instanceof AIError) || err.kind !== 'model') break;
    }
  }
  throw toHttpError(last);
}

export function toHttpError(err) {
  const kind = err instanceof AIError ? err.kind : 'error';
  if (kind === 'auth' || kind === 'config') return new HttpError(503, 'upstream_auth', 'Atomic AI is not working right now: Google rejected the site\'s API key. The site owner needs to check it.');
  if (kind === 'model') return new HttpError(503, 'upstream_model', 'Atomic AI is not working right now: the Gemini model it uses is no longer available. The site owner needs to set GEMINI_MODEL.');
  if (kind === 'quota') return new HttpError(503, 'upstream_quota', 'Atomic AI has reached Google\'s usage limit for now. Please try again later.');
  if (kind === 'timeout') return new HttpError(504, 'upstream_timeout', 'The AI service took too long to answer. Please try again.');
  return new HttpError(502, 'upstream', 'The AI service did not answer. Please try again in a moment.');
}

// GET /api/chat?check=1: one tiny test call so the site owner can see what is wrong.
// Counts against the visitor's daily cap like a message, so it cannot be used to run up costs.
export async function handleCheck({ env, ip, incr, fetchImpl, log = console }) {
  if (!env.GEMINI_API_KEY) return { ok: false, problem: 'GEMINI_API_KEY is not set for this deployment. Add it in Vercel > Settings > Environment Variables, then redeploy.' };
  await enforceLimits(incr, visitorId(ip, env.RATE_SALT || env.GEMINI_API_KEY.slice(-12)));
  try {
    const { model } = await callGemini(env, 'Reply with the single word: ready.', [{ role: 'user', content: 'Status check.' }], fetchImpl, log);
    return { ok: true, model, message: `Gemini answered using ${model}. Atomic AI is working.` };
  } catch (err) {
    return { ok: false, code: err.code, problem: err.message, tried: modelCandidates(env) };
  }
}

// Picks the counter store from the environment.
export function counterFromEnv(env, fetchImpl) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  return url && token ? redisCounter(url, token, fetchImpl) : null;
}

// GET /api/chat: what the app needs to describe Atomic AI honestly. No secrets.
// GEMINI_PAID=true tells visitors the site uses Gemini's paid tier, where Google does not use content
// to improve its products. Leave it unset on the free tier.
export function handleInfo(env) {
  return {
    configured: Boolean(env.GEMINI_API_KEY),
    models: modelCandidates(env),
    limits: LIMITS,
    paidTier: env.GEMINI_PAID === 'true',
    exactLimits: Boolean(counterFromEnv(env))
  };
}
