// Vercel Function: POST /api/chat. The logic lives in _chat-core.js (tested in tests/api/).
import { handleChat, handleInfo, HttpError, memoryCounter, counterFromEnv } from './_chat-core.js';

const fallbackCounter = memoryCounter();   // used when no Upstash Redis store is connected

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') return res.status(200).json(handleInfo(process.env));
  try {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const result = await handleChat({
      method: req.method,
      origin: req.headers.origin,
      host: req.headers['x-forwarded-host'] || req.headers.host,
      ip: forwarded || req.headers['x-real-ip'] || req.socket?.remoteAddress,
      body,
      env: process.env,
      incr: counterFromEnv(process.env) || fallbackCounter
    });
    res.status(200).json(result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const code = err instanceof HttpError ? err.code : 'server';
    res.status(status).json({ error: code, message: err instanceof HttpError ? err.message : 'Something went wrong.' });
  }
}
