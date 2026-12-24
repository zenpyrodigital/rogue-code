/**
 * Persistent prompt history in `~/.rogue/history.jsonl` and reverse-i-search matching.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface HistoryEntry {
  text: string;
  ts: number;
  project?: string;
}

const MAX_HISTORY = 200;

export class PromptHistory {
  readonly file: string;
  constructor(private home = join(homedir(), '.rogue')) {
    this.file = join(home, 'history.jsonl');
  }

  /** Load recent unique prompts, oldest first (matching Up/Down arrow indexing). */
  load(limit = MAX_HISTORY): string[] {
    let raw: string;
    try { raw = readFileSync(this.file, 'utf8'); } catch { return []; }
    const seen = new Set<string>();
    const newest: string[] = [];
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0 && newest.length < limit; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as Partial<HistoryEntry>;
        if (typeof entry.text !== 'string' || !entry.text.trim()) continue;
        if (seen.has(entry.text)) continue;
        seen.add(entry.text);
        newest.push(entry.text);
      } catch {
        // Skip malformed lines.
      }
    }
    return newest.reverse();
  }

  /** Append one entry. Failures are ignored so read-only environments keep running. */
  add(text: string, project?: string): void {
    const clean = text.trim();
    if (!clean) return;
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const entry: HistoryEntry = project ? { text: clean, ts: Date.now(), project } : { text: clean, ts: Date.now() };
      appendFileSync(this.file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(this.file, 0o600); } catch { /* best effort */ }
    } catch {
      // History is a convenience, never fatal.
    }
  }
}

/** Find the `skip`-th newest history item matching `query` (case-insensitive substring). */
export function searchHistory(history: readonly string[], query: string, skip = 0): { match: string; total: number } | null {
  const q = query.trim().toLowerCase();
  const hits: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i]!;
    if (!q || item.toLowerCase().includes(q)) hits.push(item);
  }
  if (hits.length === 0) return null;
  const idx = ((skip % hits.length) + hits.length) % hits.length;
  return { match: hits[idx]!, total: hits.length };
}
