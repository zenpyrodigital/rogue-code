/**
 * `@file` path suggestions for the composer input box.
 *
 * Caches each directory's file listing briefly (5s) so typing stays instant,
 * and ranks exact/prefix basename hits ahead of deeper path matches.
 */
import { existsSync } from 'node:fs';
import { basename, sep } from 'node:path';
import type { Draft } from './compose.js';
import { appFiles } from './tools.js';

export interface AtToken {
  start: number;
  end: number;
  query: string;
}

const CACHE_TTL_MS = 5000;
const cache = new Map<string, { files: string[]; at: number }>();

export function clearFileSuggestionCache(): void { cache.clear(); }

const toPosix = (p: string): string => (sep === '/' ? p : p.split(sep).join('/'));

function listCached(root: string): string[] {
  const now = Date.now();
  const hit = cache.get(root);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.files;
  if (!existsSync(root)) return [];
  let files: string[];
  try { files = appFiles(root, '', 2000).map(toPosix); } catch { files = []; }
  cache.set(root, { files, at: now });
  return files;
}

/** Find an active `@path` token ending at the cursor, or null if not typing one. */
export function findAtToken(d: Draft): AtToken | null {
  const before = d.v.slice(0, d.at);
  const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  const query = m[1]!;
  const start = d.at - query.length - 1;
  return { start, end: d.at, query };
}

function fuzzyScore(path: string, query: string): number {
  const lower = path.toLowerCase();
  const base = basename(lower);
  if (!query) return 1;
  if (base === query) return 100;
  if (base.startsWith(query)) return 80;
  if (lower.startsWith(query)) return 70;
  if (base.includes(query)) return 60;
  if (lower.includes(query)) return 40;
  // Ordered subsequence match across path characters.
  let qi = 0;
  for (let i = 0; i < lower.length && qi < query.length; i++) if (lower[i] === query[qi]) qi++;
  return qi === query.length ? 20 : 0;
}

/** Return up to `limit` project file paths matching `query`. */
export function suggestFiles(root: string, query: string, limit = 8): string[] {
  const q = query.trim().toLowerCase();
  const files = listCached(root);
  const scored: { path: string; score: number }[] = [];
  for (const path of files) {
    const score = fuzzyScore(path, q);
    if (score > 0) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((x) => x.path);
}

/** Replace the active `@token` in `draft` with `@<path> ` and advance the cursor. */
export function applyAtSuggestion(d: Draft, token: AtToken, path: string): Draft {
  const formatted = /\s/.test(path) ? `@"${path}" ` : `@${path} `;
  const v = d.v.slice(0, token.start) + formatted + d.v.slice(token.end);
  return { v, at: token.start + formatted.length };
}
