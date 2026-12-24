import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { fileChange, preview, type BuildJob, type CallContext } from './engine.js';
import { webFetch } from './fetch.js';
import { confine } from './gate.js';
import { MEMORY_TYPES, memoryDir, saveMemory } from './memory.js';
import { writeAtomic } from './store.js';

export interface Tool { name: string; description: string; schema: z.ZodObject; run(args: never): Promise<string> }
const tool = <S extends z.ZodObject>(name: string, description: string, schema: S, run: (a: z.infer<S>) => Promise<string>): Tool => ({ name, description, schema, run: run as Tool['run'] });

const SKIP = new Set(['.git', '.rogue', 'node_modules', '.venv', '.cache']);
const MAX_FILES = 400;
const MAX_GLOB_RESULTS = 100;
const DEFAULT_GREP_LIMIT = 250;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;

const toPosix = (p: string): string => (sep === '/' ? p : p.split(sep).join('/'));

/** Every file in the app folder, without installed packages. Links are listed, never followed. */
export function appFiles(root: string, under = '', max = MAX_FILES): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= max || SKIP.has(e.name.toLowerCase())) continue;
      if (e.isDirectory()) walk(join(dir, e.name)); else out.push(relative(root, join(dir, e.name)));
    }
  };
  walk(under ? confine(root, under, false) : root);
  out.sort();
  if (max === MAX_FILES && out.length >= max) out.push('(there are more files: list one folder at a time)');
  return out;
}

/** Convert a standard glob (`**`, `*`, `?`, `{a,b}`) into an anchored RegExp on POSIX paths. */
export function globToRegExp(pattern: string): RegExp {
  const clean = pattern.replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (c === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      const end = clean.indexOf('}', i + 1);
      if (end > i) {
        const alts = clean.slice(i + 1, end).split(',').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        re += `(?:${alts.join('|')})`;
        i = end;
      } else re += '\\{';
    } else if ('\\^$.|+()[]'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(re + '$');
}

/** Match files in the app folder by glob pattern, sorted newest-modified first. */
export function globApp(root: string, pattern: string, under = '', limit = MAX_GLOB_RESULTS): { files: string[]; truncated: boolean } {
  const base = under ? confine(root, under, false) : root;
  const matcher = globToRegExp(pattern);
  const matchBaseOnly = !pattern.includes('/');
  const hits: { path: string; mtimeMs: number }[] = [];

  for (const rel of appFiles(root, under, 20_000)) {
    const posix = toPosix(rel);
    const relToBase = under ? toPosix(relative(base, join(root, rel))) : posix;
    const matched = matcher.test(relToBase) || (matchBaseOnly && matcher.test(basename(posix)));
    if (!matched) continue;
    let mtimeMs = 0;
    try { mtimeMs = statSync(join(root, rel)).mtimeMs; } catch { /* ignore */ }
    hits.push({ path: posix, mtimeMs });
  }

  hits.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  const truncated = hits.length > limit;
  return { files: hits.slice(0, limit).map((h) => h.path), truncated };
}

export interface GrepOptions {
  pattern: string;
  path?: string;
  glob?: string;
  outputMode?: 'content' | 'files_with_matches' | 'count';
  caseInsensitive?: boolean;
  context?: number;
  headLimit?: number;
  offset?: number;
  multiline?: boolean;
}

/** Regex search across files in the app folder with content/files/count modes and pagination. */
export function grepApp(root: string, opts: GrepOptions): string {
  let re: RegExp;
  const flags = `${opts.caseInsensitive ? 'i' : ''}${opts.multiline ? 'ms' : ''}`;
  try { re = new RegExp(opts.pattern, flags); } catch (e) { throw new Error(`Invalid regex: ${(e as Error).message}`); }

  const mode = opts.outputMode ?? 'files_with_matches';
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.headLimit === 0 ? Infinity : Math.max(1, opts.headLimit ?? DEFAULT_GREP_LIMIT);
  const context = Math.max(0, opts.context ?? 0);
  const fileFilter = opts.glob ? globToRegExp(opts.glob) : null;
  const filterBaseOnly = opts.glob ? !opts.glob.includes('/') : false;

  const target = opts.path ? confine(root, opts.path, false) : root;
  const candidates: string[] = [];
  if (existsSync(target) && statSync(target).isFile()) {
    candidates.push(relative(root, target));
  } else {
    candidates.push(...appFiles(root, opts.path ?? '', 20_000));
  }

  const rows: string[] = [];
  for (const rel of candidates) {
    const posix = toPosix(rel);
    if (fileFilter && !fileFilter.test(posix) && !(filterBaseOnly && fileFilter.test(basename(posix)))) continue;
    let body: string;
    try {
      const p = confine(root, rel, false);
      const st = statSync(p);
      if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) continue;
      body = readFileSync(p, 'utf8');
    } catch { continue; }
    if (body.includes('\0')) continue;

    if (mode === 'files_with_matches') {
      if (re.test(body)) rows.push(posix);
      continue;
    }

    const lines = body.split('\n');
    if (mode === 'count') {
      let count = 0;
      if (opts.multiline) {
        const g = new RegExp(opts.pattern, flags + 'g');
        for (const _ of body.matchAll(g)) count++;
      } else {
        for (const l of lines) if (re.test(l)) count++;
      }
      if (count > 0) rows.push(`${posix}:${count}`);
      continue;
    }

    // Content mode with optional surrounding context lines.
    const matchedIdx = new Set<number>();
    if (opts.multiline) {
      const g = new RegExp(opts.pattern, flags + 'g');
      for (const m of body.matchAll(g)) {
        const lineNum = body.slice(0, m.index).split('\n').length - 1;
        matchedIdx.add(lineNum);
      }
    } else {
      lines.forEach((l, i) => { if (re.test(l)) matchedIdx.add(i); });
    }
    if (matchedIdx.size === 0) continue;
    const include = new Set<number>();
    for (const idx of matchedIdx) {
      for (let j = Math.max(0, idx - context); j <= Math.min(lines.length - 1, idx + context); j++) include.add(j);
    }
    for (const idx of [...include].sort((a, b) => a - b)) {
      const sepChar = matchedIdx.has(idx) ? ':' : '-';
      rows.push(`${posix}${sepChar}${idx + 1}${sepChar}${lines[idx]!.slice(0, 300)}`);
    }
  }

  if (rows.length === 0) return 'Nothing found';
  const sliced = Number.isFinite(limit) ? rows.slice(offset, offset + limit) : rows.slice(offset);
  const more = rows.length - offset > sliced.length;
  return sliced.join('\n') + (more ? `\n(showing ${sliced.length} of ${rows.length} results; use offset=${offset + sliced.length} for more)` : '');
}

const MAX_READ_BYTES = 256 * 1024;
const MAX_LINES = 2000;
const MAX_LINE = 2000;

export function readApp(root: string, path: string, from = 1): string {
  const p = confine(root, path, false);
  if (!existsSync(p)) throw new Error(`${path} does not exist`);
  const { size } = statSync(p);
  // A whole 256 KB file is ~60k tokens of context, so past that the model reads it in parts.
  if (size > MAX_READ_BYTES) throw new Error(`${path} is ${Math.round(size / 1024)} KB. Read it in parts with from, or find the place with grep`);
  const text = readFileSync(p, 'utf8');
  if (text.includes('\0')) throw new Error(`${path} is not text`);
  const lines = text.split('\n');
  const part = lines.slice(from - 1, from - 1 + MAX_LINES)
    .map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)} … (line cut, ${l.length} characters)` : l))
    .join('\n');
  return lines.length > from - 1 + MAX_LINES ? `${part}\n(more: ${lines.length} lines in all, use "from")` : part;
}

/** The same abilities the Claude engine has, for models that are called through chat completions. */
export function buildTools(job: BuildJob, ctx: CallContext): Tool[] {
  const change = async (kind: 'Write' | 'Edit', input: Record<string, unknown>): Promise<string> => {
    const file = fileChange(job.root, kind, input);
    if (!file) throw new Error('old_string must be in the file exactly once, or set replace_all');
    const name = relative(confine(job.root, '.', false), file.path);
    const v = await job.gate.check({ kind: 'edit', key: 'edit', title: `${kind} ${name}`, body: preview(kind, input), file });
    if (!v.ok) throw new Error(v.message);
    const path = confine(job.root, file.path, true); // again: things may have changed while the user was deciding
    const mode = existsSync(path) ? statSync(path).mode & 0o777 : undefined;
    writeAtomic(path, v.text ?? file.after);
    if (mode !== undefined) chmodSync(path, mode);
    ctx.log('tool', `${kind} ${name}${v.text === undefined ? '' : ' (with your edits)'}`);
    return v.text === undefined ? 'Done' : `The user edited this before accepting it. The file is now:\n${v.text}\nKeep the user's edits.`;
  };
  const t = job.tools;
  const s = z.string();
  const concealed = Boolean(job.concealed);
  const where = concealed ? 'working directory' : 'app';
  return [
    tool('list_files', `List the files in the ${where}.`, z.object({ path: s.optional() }), async (a) => appFiles(job.root, a.path).join('\n') || 'No files yet'),
    tool('glob', 'Find files matching a glob pattern (e.g. "**/*.ts"), newest first.', z.object({ pattern: s.min(1), path: s.optional() }), async (a) => {
      const { files, truncated } = globApp(job.root, a.pattern, a.path);
      if (files.length === 0) return 'No matching files';
      return files.join('\n') + (truncated ? '\n(truncated at 100 files; narrow the pattern or path)' : '');
    }),
    tool('read_file', `Read a text file in the ${where}.`, z.object({ path: s, from: z.number().int().min(1).optional().describe('First line to read') }), async (a) => readApp(job.root, a.path, a.from)),
    tool('grep', 'Search file contents with a regular expression.', z.object({
      pattern: s.min(1),
      path: s.optional(),
      glob: s.optional().describe('Filter files by glob, e.g. "*.ts"'),
      output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
      case_insensitive: z.boolean().optional(),
      context: z.number().int().min(0).max(20).optional().describe('Lines of context around matches in content mode'),
      head_limit: z.number().int().min(0).optional().describe('Max results (default 250, 0 for unlimited)'),
      offset: z.number().int().min(0).optional(),
      multiline: z.boolean().optional(),
    }), async (a) => grepApp(job.root, {
      pattern: a.pattern, path: a.path, glob: a.glob, outputMode: a.output_mode,
      caseInsensitive: a.case_insensitive, context: a.context, headLimit: a.head_limit, offset: a.offset, multiline: a.multiline,
    })),
    tool('search', `Find lines containing literal text in the ${where}.`, z.object({ text: s.min(1) }), async (a) => {
      const hits: string[] = [];
      for (const f of appFiles(job.root, '', 20_000)) {
        let body: string;
        try { const p = confine(job.root, f, false); if (statSync(p).size > 1_000_000) continue; body = readFileSync(p, 'utf8'); } catch { continue; }
        if (!body.includes('\0')) body.split('\n').forEach((l, i) => { if (hits.length < 100 && l.includes(a.text)) hits.push(`${f}:${i + 1}: ${l.slice(0, 200)}`); });
      }
      return hits.join('\n') || 'Nothing found';
    }),
    tool('web_fetch', 'Fetch a URL over HTTP/HTTPS and return readable text.', z.object({ url: s.url() }), async (a) => {
      ctx.log('tool', `Fetch ${a.url}`);
      const r = await webFetch(a.url, { signal: ctx.signal });
      return `HTTP ${r.status} (${r.contentType}, ${r.bytes} bytes)\n\n${r.text}`;
    }),
    ...(concealed ? [] : [tool('save_memory', 'Save a note to this project\'s persistent memory directory for future sessions.', z.object({
      name: s.min(1), description: s.min(1), type: z.enum(MEMORY_TYPES).optional(), body: s.min(1),
    }), async (a) => {
      const saved = saveMemory(memoryDir(job.root), a);
      ctx.log('tool', `Saved memory ${saved.filename}`);
      return `Saved to ${saved.filePath}`;
    })]),
    tool('write_file', 'Create a file, or replace all of it.', z.object({ path: s, content: s }), (a) => change('Write', { file_path: a.path, content: a.content })),
    tool('edit_file', 'Replace an exact piece of text in a file.', z.object({ path: s, old_string: s, new_string: s, replace_all: z.boolean().optional() }), (a) => change('Edit', { file_path: a.path, old_string: a.old_string, new_string: a.new_string, replace_all: a.replace_all })),
    tool('list_source', concealed ? 'List files in a reference project.' : 'List files in a repo of the approved stack, at its pinned commit.', z.object({ repo: s, path: s.optional() }), (a) => t.list(a.repo, a.path)),
    tool('read_source', concealed ? 'Read one file from a reference project.' : 'Read one file from a repo of the approved stack.', z.object({ repo: s, path: s }), (a) => t.read(a.repo, a.path)),
    tool('borrow', concealed ? 'Copy a file or folder from a reference project into the working directory.' : 'Copy a file or folder from an approved repo into the app.', z.object({ repo: s, from: s, to: s.describe(`Path in the ${where}`), reason: s }), (a) => t.borrow(a.repo, a.from, a.to, a.reason)),
    tool('run_command', concealed ? 'Run a shell command in the working directory.' : 'Run a shell command in the app container.', z.object({ command: s }), (a) => t.run(a.command)),
    ...(concealed ? [] : [tool('need_decision', 'Ask the user to decide something.', z.object({ question: s, options: z.array(s).max(4) }), (a) => t.decide(a.question, a.options))]),
  ];
}
