import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { fileChange, preview, type BuildJob, type CallContext } from './engine.js';
import { confine } from './gate.js';
import { writeAtomic } from './store.js';

export interface Tool { name: string; description: string; schema: z.ZodObject; run(args: never): Promise<string> }
const tool = <S extends z.ZodObject>(name: string, description: string, schema: S, run: (a: z.infer<S>) => Promise<string>): Tool => ({ name, description, schema, run: run as Tool['run'] });

const SKIP = new Set(['.git', '.rogue', 'node_modules', '.venv', '.cache']);
const MAX_FILES = 400;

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

const MAX_READ_BYTES = 256 * 1024;
const MAX_LINES = 2000;
const MAX_LINE = 2000;

export function readApp(root: string, path: string, from = 1): string {
  const p = confine(root, path, false);
  if (!existsSync(p)) throw new Error(`${path} does not exist`);
  const { size } = statSync(p);
  // A whole 256 KB file is ~60k tokens of context, so past that the model reads it in parts.
  if (size > MAX_READ_BYTES) throw new Error(`${path} is ${Math.round(size / 1024)} KB. Read it in parts with from, or find the place with search`);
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
  return [
    tool('list_files', 'List the files in the app folder.', z.object({ path: s.optional() }), async (a) => appFiles(job.root, a.path).join('\n') || 'No files yet'),
    tool('read_file', 'Read a text file in the app.', z.object({ path: s, from: z.number().int().min(1).optional().describe('First line to read') }), async (a) => readApp(job.root, a.path, a.from)),
    tool('search', 'Find lines containing some text in the app.', z.object({ text: s.min(1) }), async (a) => {
      const hits: string[] = [];
      for (const f of appFiles(job.root, '', 20_000)) {
        let body: string;
        try { const p = confine(job.root, f, false); if (statSync(p).size > 1_000_000) continue; body = readFileSync(p, 'utf8'); } catch { continue; }
        if (!body.includes('\0')) body.split('\n').forEach((l, i) => { if (hits.length < 100 && l.includes(a.text)) hits.push(`${f}:${i + 1}: ${l.slice(0, 200)}`); });
      }
      return hits.join('\n') || 'Nothing found';
    }),
    tool('write_file', 'Create a file, or replace all of it.', z.object({ path: s, content: s }), (a) => change('Write', { file_path: a.path, content: a.content })),
    tool('edit_file', 'Replace an exact piece of text in a file.', z.object({ path: s, old_string: s, new_string: s, replace_all: z.boolean().optional() }), (a) => change('Edit', { file_path: a.path, old_string: a.old_string, new_string: a.new_string, replace_all: a.replace_all })),
    tool('list_source', 'List files in a repo of the approved stack, at its pinned commit.', z.object({ repo: s, path: s.optional() }), (a) => t.list(a.repo, a.path)),
    tool('read_source', 'Read one file from a repo of the approved stack.', z.object({ repo: s, path: s }), (a) => t.read(a.repo, a.path)),
    tool('borrow', 'Copy a file or folder from an approved repo into the app.', z.object({ repo: s, from: s, to: s.describe('Path in the app'), reason: s }), (a) => t.borrow(a.repo, a.from, a.to, a.reason)),
    tool('run_command', 'Run a shell command in the app container.', z.object({ command: s }), (a) => t.run(a.command)),
    tool('need_decision', 'Ask the user to decide something.', z.object({ question: s, options: z.array(s).max(4) }), (a) => t.decide(a.question, a.options)),
  ];
}
