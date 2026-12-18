import worker from '../worker/index.js';
import { createD1Adapter } from '../lib/postgres-d1.js';

export const config = { api: { bodyParser: true } };

function requestBody(req) {
  if (req.body === undefined || req.body === null) return undefined;
  if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) return req.body;
  return JSON.stringify(req.body);
}

export default async function handler(req, res) {
  const url = new URL(req.url || '/api', `https://${req.headers.host || 'localhost'}`);
  const headers = new Headers();
  for (const [name, rawValue] of Object.entries(req.headers)) {
    if (['host', 'content-length', 'connection', 'transfer-encoding'].includes(name.toLowerCase())) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    if (value !== undefined) headers.set(name, value);
  }

  const body = requestBody(req);
  const request = new Request(url, {
    method: req.method || 'GET',
    headers,
    ...(body !== undefined && !['GET', 'HEAD'].includes(req.method || 'GET') ? { body } : {}),
  });

  try {
    const response = await worker.fetch(request, { DB: createD1Adapter() });
    res.statusCode = response.status;
    response.headers.forEach((value, name) => {
      if (name.toLowerCase() !== 'set-cookie') res.setHeader(name, value);
    });
    const cookies = response.headers.getSetCookie?.();
    if (cookies?.length) res.setHeader('set-cookie', cookies);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'The service could not complete this request.' }));
  }
}
