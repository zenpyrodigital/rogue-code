/**
 * Persistent per-project memory directory (`~/.rogue/memory/<project>/`).
 *
 * Keeps a concise `MEMORY.md` index (capped at 200 lines / 25 KB) plus individual
 * topic `.md` files with frontmatter (`name`, `description`, `type`).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { asString, parseFrontmatter } from './frontmatter.js';
import { slug, writeAtomic } from './store.js';

export const ENTRYPOINT = 'MEMORY.md';
export const MAX_ENTRYPOINT_LINES = 200;
export const MAX_ENTRYPOINT_BYTES = 25_000;
export const MAX_MEMORY_FILES = 200;

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryHeader {
  filename: string;
  filePath: string;
  mtimeMs: number;
  name: string;
  description: string | null;
  type: MemoryType | undefined;
}

export interface EntrypointTruncation {
  content: string;
  lineCount: number;
  byteCount: number;
  wasLineTruncated: boolean;
  wasByteTruncated: boolean;
}

export function parseMemoryType(raw: unknown): MemoryType | undefined {
  if (typeof raw !== 'string') return undefined;
  return MEMORY_TYPES.find((t) => t === raw.toLowerCase());
}

/** Deterministic memory directory for a project root under `~/.rogue/memory/`. */
export function memoryDir(projectRoot: string, home = join(homedir(), '.rogue')): string {
  const real = existsSync(projectRoot) ? realpathSync(projectRoot) : projectRoot;
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 8);
  return join(home, 'memory', `${slug(basename(real) || 'project')}-${hash}`);
}

/** Truncate MEMORY.md to both line and byte limits at a clean line boundary. */
export function truncateEntrypoint(raw: string): EntrypointTruncation {
  const trimmed = raw.trim();
  const lines = trimmed ? trimmed.split('\n') : [];
  const lineCount = lines.length;
  const byteCount = trimmed.length;
  const wasLineTruncated = lineCount > MAX_ENTRYPOINT_LINES;
  const wasByteTruncated = byteCount > MAX_ENTRYPOINT_BYTES;

  if (!wasLineTruncated && !wasByteTruncated) {
    return { content: trimmed, lineCount, byteCount, wasLineTruncated, wasByteTruncated };
  }

  let cut = wasLineTruncated ? lines.slice(0, MAX_ENTRYPOINT_LINES).join('\n') : trimmed;
  if (cut.length > MAX_ENTRYPOINT_BYTES) {
    const nl = cut.lastIndexOf('\n', MAX_ENTRYPOINT_BYTES);
    cut = cut.slice(0, nl > 0 ? nl : MAX_ENTRYPOINT_BYTES);
  }
  const why = wasLineTruncated && wasByteTruncated
    ? `${lineCount} lines and ${byteCount} bytes`
    : wasLineTruncated ? `${lineCount} lines (limit ${MAX_ENTRYPOINT_LINES})` : `${byteCount} bytes (limit ${MAX_ENTRYPOINT_BYTES})`;
  return {
    content: `${cut}\n\n> WARNING: ${ENTRYPOINT} is ${why}. Only part of it was loaded.`,
    lineCount,
    byteCount,
    wasLineTruncated,
    wasByteTruncated,
  };
}

/** Scan a memory directory for topic `.md` files (excluding `MEMORY.md`), newest first. */
export function scanMemories(dir: string): MemoryHeader[] {
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((f) => f.endsWith('.md') && f.toUpperCase() !== ENTRYPOINT.toUpperCase());
  } catch {
    return [];
  }
  const out: MemoryHeader[] = [];
  for (const filename of entries) {
    const filePath = join(dir, filename);
    try {
      const st = statSync(filePath);
      if (!st.isFile()) continue;
      const head = readFileSync(filePath, 'utf8').split('\n').slice(0, 30).join('\n');
      const { data } = parseFrontmatter(head);
      out.push({
        filename,
        filePath,
        mtimeMs: st.mtimeMs,
        name: asString(data.name) ?? basename(filename, '.md'),
        description: asString(data.description) ?? null,
        type: parseMemoryType(asString(data.type)),
      });
    } catch {
      // Skip unreadable files.
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_MEMORY_FILES);
}

/** Save or update a memory topic file and refresh its one-line entry in `MEMORY.md`. */
export function saveMemory(
  dir: string,
  entry: { name: string; description: string; type?: MemoryType; body: string },
): { filePath: string; filename: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const type: MemoryType = entry.type ?? 'project';
  const filename = `${slug(entry.name)}.md`;
  const filePath = join(dir, filename);
  const content = [
    '---',
    `name: ${entry.name.trim()}`,
    `description: ${entry.description.trim()}`,
    `type: ${type}`,
    '---',
    '',
    entry.body.trim(),
    '',
  ].join('\n');
  writeAtomic(filePath, content, 0o600);

  // Update MEMORY.md index without duplicates.
  const indexPath = join(dir, ENTRYPOINT);
  let lines: string[] = [];
  try { lines = readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.trim().length > 0); } catch { /* first entry */ }
  const link = `(${filename})`;
  lines = lines.filter((l) => !l.includes(link));
  const hook = entry.description.trim().replace(/\s+/g, ' ').slice(0, 150);
  lines.push(`- [${entry.name.trim()}](${filename}) — ${hook}`);
  writeAtomic(indexPath, lines.join('\n') + '\n', 0o600);
  return { filePath, filename };
}

/** Read a single memory file by filename or name. */
export function readMemory(dir: string, nameOrFile: string): string | null {
  const target = nameOrFile.endsWith('.md') ? nameOrFile : `${slug(nameOrFile)}.md`;
  const p = join(dir, basename(target));
  try { return readFileSync(p, 'utf8'); } catch { return null; }
}

/** Remove memory files matching a name, filename, or description substring. */
export function forgetMemory(dir: string, query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q || !existsSync(dir)) return [];
  const removed: string[] = [];
  for (const m of scanMemories(dir)) {
    const hay = `${m.filename} ${m.name} ${m.description ?? ''}`.toLowerCase();
    if (!hay.includes(q)) continue;
    try { rmSync(m.filePath, { force: true }); removed.push(m.filename); } catch { /* ignore */ }
  }
  if (removed.length) {
    const indexPath = join(dir, ENTRYPOINT);
    try {
      const kept = readFileSync(indexPath, 'utf8')
        .split('\n')
        .filter((l) => l.trim() && !removed.some((f) => l.includes(`(${f})`)));
      writeAtomic(indexPath, kept.length ? kept.join('\n') + '\n' : '', 0o600);
    } catch { /* no index yet */ }
  }
  return removed;
}

/** Delete all memories for a project. Returns how many topic files were removed. */
export function clearMemories(dir: string): number {
  if (!existsSync(dir)) return 0;
  const files = scanMemories(dir);
  for (const m of files) { try { rmSync(m.filePath, { force: true }); } catch { /* ignore */ } }
  try { rmSync(join(dir, ENTRYPOINT), { force: true }); } catch { /* ignore */ }
  return files.length;
}

/** Human-readable listing for `/memory`. */
export function formatMemories(dir: string): string {
  const items = scanMemories(dir);
  if (items.length === 0) return `No saved memories for this project yet.\nFolder: ${dir}\nUse /memory add <note> to save one.`;
  const lines = ['# Memories', ...items.map((m) => `- ${m.type ? `[${m.type}] ` : ''}${m.name} (${m.filename})${m.description ? `: ${m.description}` : ''}`), '', `Folder: ${dir}`];
  return lines.join('\n');
}

/** Prompt block injected into model context when this project has saved memories. */
export function memoryPrompt(projectRoot: string, home = join(homedir(), '.rogue')): string {
  const dir = memoryDir(projectRoot, home);
  if (!existsSync(dir)) return '';
  let index = '';
  try { index = readFileSync(join(dir, ENTRYPOINT), 'utf8').trim(); } catch { /* none */ }
  const headers = scanMemories(dir);
  if (!index && headers.length === 0) return '';

  const parts: string[] = [];
  if (index) parts.push(truncateEntrypoint(index).content);
  else parts.push(headers.map((m) => `- [${m.type ?? 'project'}] ${m.name} (${m.filename})${m.description ? `: ${m.description}` : ''}`).join('\n'));
  return `\n\nSaved memories for this project (from ${dir}):\n${parts.join('\n')}`;
}
