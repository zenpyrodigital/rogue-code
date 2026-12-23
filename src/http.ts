import { request as http } from 'node:http';
import { request as https } from 'node:https';

/** The provider did not accept the key. */
export class AuthError extends Error {}
export class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const MAX = 32 * 1024 * 1024;

/** Not `fetch`: it gives up after five minutes without an answer, and local models can take longer. */
function send(url: string, headers: Record<string, string>, body: string | undefined, signal?: AbortSignal): Promise<{ status: number; retryAfter: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http)(url, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) }, signal }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => { size += d.length; if (size > MAX) req.destroy(new Error('The answer was too large')); else parts.push(d); });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, retryAfter: Number(res.headers['retry-after']) || 0, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function reason(text: string): string {
  try {
    const raw = JSON.parse(text) as unknown;
    const j = (Array.isArray(raw) ? raw[0] : raw) as { error?: { message?: string } | string; message?: string };
    return (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? text.slice(0, 300);
  } catch { return text.slice(0, 300); }
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Stopped')); }, { once: true });
});

async function json(url: string, headers: Record<string, string>, body: string | undefined, signal?: AbortSignal): Promise<unknown> {
  for (let tries = 1; ; tries++) {
    let r;
    try { r = await send(url, headers, body, signal); } catch (e) {
      if (signal?.aborted) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      throw new Error(code === 'ECONNREFUSED' ? `Nothing is answering at ${new URL(url).origin}. Is it running?` : `Could not reach ${new URL(url).host}: ${code ?? (e as Error).message}`);
    }
    if (r.status >= 200 && r.status < 300) {
      try { return JSON.parse(r.text); } catch { throw new Error(`${new URL(url).host} did not answer with JSON. Check the address.`); }
    }
    const why = reason(r.text);
    // Google and xAI answer 400, not 401, to a bad key.
    if (r.status === 401 || r.status === 403 || (r.status === 400 && /api.?key/i.test(why))) throw new AuthError(`${new URL(url).host} did not accept the key: ${why}`);
    if ((r.status === 429 || r.status >= 500) && tries < 4) { await sleep(Math.min(30, r.retryAfter || 2 ** tries) * 1000, signal); continue; }
    throw new HttpError(r.status, `${new URL(url).host} answered ${r.status}: ${why}`);
  }
}

export const get = (url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<unknown> => json(url, headers, undefined, signal);
export const post = (url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<unknown> => json(url, headers, JSON.stringify(body), signal);
