// Provider transports. Each one takes a system prompt and a message list and returns raw reply text,
// or throws an AIError. No guardrails, no state, no storage here: see index.js for the pipeline.
//
// Requests go straight from the browser to the provider. There is no Atomic server in between.

export const DEFAULTS = {
  atomic: { endpoint: '/api/chat' },
  ollama: { endpoint: 'http://localhost:11434', model: 'llama3.2' },
  // gemini-2.5-flash was shut down on 2026-12-01; flash-lite remains. 'gemini-flash-latest' is Google's moving alias.
  gemini: { model: 'gemini-2.5-flash-lite', fallback: 'gemini-flash-latest' },
  anthropic: { model: 'claude-opus-5-5' },
  openai: { model: 'gpt-4.1-mini' }
};

export const PROVIDERS = {
  atomic: 'Atomic AI (ready to use, powered by Google Gemini)',
  none: 'Off (offline reflection only)',
  ollama: 'Local Ollama (on this computer)',
  gemini: 'Google Gemini (your API key)',
  anthropic: 'Anthropic Claude (your API key)',
  openai: 'OpenAI (your API key)'
};

const GENERATION_TIMEOUT_MS = 120000; // local models can take a while on first load
const PROBE_TIMEOUT_MS = 4000;
const MAX_OUTPUT_TOKENS = 400;

export class AIError extends Error {
  // kind: 'unreachable' | 'timeout' | 'http' | 'auth' | 'empty' | 'config' | 'refused' | 'limit' | 'unavailable_here'
  //       | 'model' (model retired or unknown) | 'quota' (provider rate limit or quota)
  constructor(kind, message, { provider = null, status = null } = {}) {
    super(message);
    this.name = 'AIError';
    this.kind = kind;
    this.provider = provider;
    this.status = status;
  }
}

export const trimEndpoint = url => String(url || DEFAULTS.ollama.endpoint).trim().replace(/\/+$/, '');

async function request(provider, url, init, timeoutMs = GENERATION_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let resp;
  try {
    resp = await fetchImpl(url, { ...init, signal: ctrl?.signal });
  } catch (err) {
    if (err?.name === 'AbortError') throw new AIError('timeout', `${provider} did not answer within ${Math.round(timeoutMs / 1000)}s.`, { provider });
    throw new AIError('unreachable', `Could not reach ${provider}.`, { provider });
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body = null;
  try { body = await resp.json(); } catch { body = null; }
  if (!resp.ok) {
    const detail = body?.error?.message || body?.error || `HTTP ${resp.status}`;
    const kind = resp.status === 401 || resp.status === 403 ? 'auth' : 'http';
    throw new AIError(kind, `${provider}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`, { provider, status: resp.status });
  }
  return body || {};
}

const nonEmpty = (provider, text) => {
  if (!text || !String(text).trim()) throw new AIError('empty', `${provider} returned an empty reply.`, { provider });
  return String(text);
};

// --- Ollama ----------------------------------------------------------------
export async function ollamaChat({ system, messages, settings = {}, fetchImpl }) {
  const endpoint = trimEndpoint(settings.endpoint);
  const json = await request('Ollama', `${endpoint}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.model || DEFAULTS.ollama.model,
      messages: [{ role: 'system', content: system }, ...messages],
      stream: false,
      options: { temperature: 0.6, num_predict: MAX_OUTPUT_TOKENS }
    })
  }, GENERATION_TIMEOUT_MS, fetchImpl);
  return nonEmpty('Ollama', json.message?.content);
}

// Lists installed models. Used by "Test connection" in Me > AI.
export async function listOllamaModels(endpoint, fetchImpl) {
  const json = await request('Ollama', `${trimEndpoint(endpoint)}/api/tags`, { method: 'GET' }, PROBE_TIMEOUT_MS, fetchImpl);
  return (json.models || []).map(m => m.name).filter(Boolean);
}

// --- Google Gemini ---------------------------------------------------------
export async function geminiChat({ system, messages, settings = {}, apiKey, fetchImpl }) {
  if (!apiKey) throw new AIError('config', 'Add a Gemini API key in Me > AI.', { provider: 'Gemini' });
  const model = settings.model || DEFAULTS.gemini.model;
  // 2.5-series models accept a zero thinking budget. Newer models think by default and may reject that
  // setting, so they get no thinking config and more room, so hidden thinking cannot use up the reply.
  const generationConfig = /^gemini-2\.5-/.test(model)
    ? { maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.6, thinkingConfig: { thinkingBudget: 0 } }
    : { maxOutputTokens: 2048, temperature: 0.6 };
  let json;
  try {
    json = await request('Gemini', `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig
      })
    }, GENERATION_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    throw classifyGeminiError(err, model);
  }
  const parts = json.candidates?.[0]?.content?.parts || [];
  return nonEmpty('Gemini', parts.map(p => p.text || '').join(''));
}

// Google reports a bad key as HTTP 400, a retired model as 404, and quota as 429. Name them precisely.
export function classifyGeminiError(err, model) {
  if (!(err instanceof AIError) || (err.kind !== 'http' && err.kind !== 'auth')) return err;
  const msg = err.message || '';
  const opts = { provider: 'Gemini', status: err.status };
  if (/API key not valid|API_KEY_INVALID|API key expired|PERMISSION_DENIED|unregistered callers/i.test(msg) || err.kind === 'auth') {
    return new AIError('auth', `Google rejected the Gemini API key. ${msg}`, opts);
  }
  if (err.status === 404 || /not found|is not supported|no longer available|has been (deprecated|shut down|retired)/i.test(msg)) {
    return new AIError('model', `The Gemini model "${model}" is not available. ${msg}`, opts);
  }
  if (err.status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) {
    return new AIError('quota', `Gemini quota or rate limit reached. ${msg}`, opts);
  }
  return err;
}

// --- Anthropic (bring your own key) -----------------------------------------
// Raw fetch on purpose: the app has no build step and no npm dependencies, so the SDK cannot be bundled.
export async function anthropicChat({ system, messages, settings = {}, apiKey, fetchImpl }) {
  if (!apiKey) throw new AIError('config', 'Add an Anthropic API key in Me > AI.', { provider: 'Anthropic' });
  const json = await request('Anthropic', 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'anthropic-beta': 'server-side-fallback-2026-07-01'
    },
    body: JSON.stringify({
      model: settings.model || DEFAULTS.anthropic.model,
      max_tokens: 4000,
      output_config: { effort: 'low' },
      fallbacks: 'default',
      system,
      messages
    })
  }, GENERATION_TIMEOUT_MS, fetchImpl);
  if (json.stop_reason === 'refusal') throw new AIError('refused', 'Anthropic declined to answer this message.', { provider: 'Anthropic' });
  const text = (json.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return nonEmpty('Anthropic', text);
}

// --- OpenAI (bring your own key) --------------------------------------------
export async function openaiChat({ system, messages, settings = {}, apiKey, fetchImpl }) {
  if (!apiKey) throw new AIError('config', 'Add an OpenAI API key in Me > AI.', { provider: 'OpenAI' });
  const json = await request('OpenAI', 'https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: settings.model || DEFAULTS.openai.model,
      max_completion_tokens: MAX_OUTPUT_TOKENS,
      messages: [{ role: 'system', content: system }, ...messages]
    })
  }, GENERATION_TIMEOUT_MS, fetchImpl);
  return nonEmpty('OpenAI', json.choices?.[0]?.message?.content);
}

// --- Atomic AI (hosted) -------------------------------------------------------------
// Sends the firewall payload and the conversation to this site's /api/chat function, which holds the
// Gemini key, rebuilds the system prompt on the server and enforces daily caps (see api/_chat-core.js).
export async function atomicChat({ messages, payload, mode, settings = {}, fetchImpl = globalThis.fetch }) {
  const url = settings.endpoint || DEFAULTS.atomic.endpoint;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), GENERATION_TIMEOUT_MS) : null;
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, payload, messages })
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw new AIError('timeout', 'Atomic AI did not answer in time.', { provider: 'Atomic AI' });
    throw new AIError('unreachable', 'Could not reach Atomic AI.', { provider: 'Atomic AI' });
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body = null;
  try { body = await resp.json(); } catch { body = null; }
  if (!resp.ok) {
    const status = resp.status;
    // A plain static server (python -m http.server, file hosts) has no /api/chat.
    if (status === 404 || status === 405 || status === 501 || !body) {
      throw new AIError('unavailable_here', 'Atomic AI only runs on the deployed site.', { provider: 'Atomic AI', status });
    }
    const kind = status === 429 ? 'limit' : status === 503 ? 'config' : 'http';
    throw new AIError(kind, body.message || `Atomic AI returned ${status}.`, { provider: 'Atomic AI', status });
  }
  return nonEmpty('Atomic AI', body?.text);
}

// GET /api/chat: whether Atomic AI is set up on this deployment, and its limits.
export async function atomicInfo(fetchImpl = globalThis.fetch) {
  try {
    const resp = await fetchImpl(DEFAULTS.atomic.endpoint, { method: 'GET' });
    if (!resp.ok) return { available: false };
    const info = await resp.json();
    return { available: true, ...info };
  } catch { return { available: false }; }
}

export const TRANSPORTS = { atomic: atomicChat, ollama: ollamaChat, gemini: geminiChat, anthropic: anthropicChat, openai: openaiChat };
