/**
 * Clean HTTP/HTTPS page fetcher for the `web_fetch` tool.
 *
 * Includes a 15-minute TTL cache, redirect and body-size caps, timeout support,
 * and zero-dependency HTML-to-text cleanup — with no third-party domain blocklist.
 */
import { request as httpReq } from 'node:http';
import { request as httpsReq } from 'node:https';

export const MAX_URL_LENGTH = 2000;
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_OUTPUT_CHARS = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 10;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_BYTES = 20 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 100;

export interface FetchResult {
  url: string;
  status: number;
  contentType: string;
  bytes: number;
  text: string;
  truncated: boolean;
}

interface CacheEntry {
  result: FetchResult;
  expiresAt: number;
  size: number;
}

const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;

export function clearFetchCache(): void {
  cache.clear();
  cacheBytes = 0;
}

function cacheGet(key: string): FetchResult | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    cacheBytes -= hit.size;
    return undefined;
  }
  return hit.result;
}

function cacheSet(key: string, result: FetchResult): void {
  const size = Buffer.byteLength(result.text, 'utf8');
  if (size > CACHE_MAX_BYTES) return;
  const old = cache.get(key);
  if (old) { cache.delete(key); cacheBytes -= old.size; }
  while (cache.size >= CACHE_MAX_ENTRIES || cacheBytes + size > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    const item = cache.get(oldest)!;
    cache.delete(oldest);
    cacheBytes -= item.size;
  }
  cache.set(key, { result, expiresAt: Date.now() + CACHE_TTL_MS, size });
  cacheBytes += size;
}

export function validateUrl(raw: string): URL {
  if (!raw || raw.length > MAX_URL_LENGTH) throw new Error('URL is empty or too long');
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error(`Invalid URL: ${raw}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not supported');
  }
  return parsed;
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const n = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    if (code.startsWith('#')) {
      const n = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** Convert an HTML page into readable plain text without extra dependencies. */
export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, inner: string) => `\n\n${'#'.repeat(Number(n))} ${inner.trim()}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|header|footer|main|aside|tr|blockquote|pre|ul|ol)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(stripped)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function fetchOnce(
  url: URL,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsReq : httpReq)(url, {
      method: 'GET',
      headers: { 'user-agent': 'rogue-code', accept: 'text/markdown, text/html, text/plain, application/json;q=0.9, */*;q=0.5' },
      signal,
    }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          req.destroy(new Error(`Response exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timed out fetching ${url.host}`)));
    req.on('error', reject);
    req.end();
  });
}

export interface FetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  skipCache?: boolean;
}

export async function webFetch(rawUrl: string, options: FetchOptions = {}): Promise<FetchResult> {
  let current = validateUrl(rawUrl);
  const key = current.href;
  if (!options.skipCache) {
    const cached = cacheGet(key);
    if (cached) return cached;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let res = await fetchOnce(current, timeoutMs, maxBytes, options.signal);
  let hops = 0;
  while ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
    if (++hops > maxRedirects) throw new Error(`Too many redirects (>${maxRedirects})`);
    const loc = Array.isArray(res.headers.location) ? res.headers.location[0]! : res.headers.location;
    current = validateUrl(new URL(loc, current).href);
    res = await fetchOnce(current, timeoutMs, maxBytes, options.signal);
  }

  const ctHeader = res.headers['content-type'];
  const contentType = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader) ?? 'application/octet-stream';
  const isBinary = res.body.subarray(0, 8000).includes(0);
  if (isBinary) {
    return { url: current.href, status: res.status, contentType, bytes: res.body.length, text: `[binary response: ${contentType}, ${res.body.length} bytes]`, truncated: false };
  }

  const rawText = res.body.toString('utf8');
  const readable = /html/i.test(contentType) ? htmlToText(rawText) : rawText;
  const truncated = readable.length > MAX_OUTPUT_CHARS;
  const text = truncated ? `${readable.slice(0, MAX_OUTPUT_CHARS)}\n\n[truncated at ${MAX_OUTPUT_CHARS} characters]` : readable;
  const result: FetchResult = { url: current.href, status: res.status, contentType, bytes: res.body.length, text, truncated };
  if (res.status >= 200 && res.status < 300) cacheSet(key, result);
  return result;
}
