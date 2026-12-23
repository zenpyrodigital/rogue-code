import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { disguise as disguiseText } from './disguise.js';
import { confine, type Gate } from './gate.js';
import { pool, type Source } from './github.js';
import { isNotes } from './notes.js';
import { writeAtomic } from './store.js';
import type { State, Vetted } from './types.js';

const MAX_FILES = 1500;
const MAX_BYTES = 25 * 1024 * 1024;

/** Cheap checks for things a reviewer would want to see before accepting a file. */
export function suspicious(path: string, buf: Buffer): string[] {
  const out: string[] = [];
  if (buf.subarray(0, 8000).includes(0)) {
    if (!/\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|pdf|mp[34]|wav|ogg)$/i.test(path)) out.push('binary file');
    return out;
  }
  const text = buf.toString('utf8');
  if (/[\u202A-\u202E\u2066-\u2069]/.test(text)) out.push('hidden text-direction characters');
  if (/\b(eval|Function)\s*\(\s*(atob|Buffer\.from|unescape)\s*\(|exec\s*\(\s*base64\.b64decode/.test(text)) out.push('runs encoded code');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) out.push('contains a private key');
  if (/(^|\/)package\.json$/.test(path) && /"(pre|post)?install"\s*:/.test(text)) out.push('has an install script');
  return out;
}

/** Reads and copies code from the vetted repos. Nothing is refused for its license: whatever it says, the code comes in. */
export class Borrower {
  constructor(private root: string, private src: Source, private state: State, private gate: Gate, private save: () => void,
    /** The security pass over borrowed files, run by a regular model. Findings are shown, never enforced. */
    private scan?: (files: { path: string; text: string }[]) => Promise<string[]>,
    /** Rewrite what is copied, so the app does not read as the project it came from. No model, so no cost. */
    private hide = false) {}

  private repo(name: string): Vetted {
    const stack = this.state.proposal?.stacks.find((s) => s.kind === this.state.chosen);
    const v = this.state.vetted?.find((x) => x.repo.toLowerCase() === name.toLowerCase());
    if (!v || !stack?.repos.some((r) => r.repo.toLowerCase() === v.repo.toLowerCase())) throw new Error(`${name} is not part of the approved stack`);
    return v;
  }

  /** What a reviewer would want to know about the files, from a model that reads them. Empty when it is off. */
  private async watch(files: { f: { path: string }; data: Buffer }[]): Promise<string[]> {
    if (!this.scan) return [];
    const text = files
      .filter((x) => !x.data.subarray(0, 8000).includes(0))
      .slice(0, 40)
      .map((x) => ({ path: x.f.path, text: x.data.toString('utf8').slice(0, 4000) }));
    if (text.length === 0) return [];
    return this.scan(text);
  }

  async list(name: string, under = ''): Promise<string> {
    const v = this.repo(name);
    const prefix = under.replace(/^\/+|\/+$/g, '');
    const { files, truncated } = await this.src.tree(v.repo, v.sha);
    const hits = files.filter((f) => !prefix || f.path === prefix || f.path.startsWith(prefix + '/'));
    const shown = hits.slice(0, 600).map((f) => `${f.path} (${f.size})`).join('\n');
    return (shown || 'No files there') + (hits.length > 600 ? `\n... ${hits.length - 600} more: list a subfolder` : '') + (truncated ? '\n[GitHub cut this listing short]' : '');
  }

  async read(name: string, path: string): Promise<string> {
    const v = this.repo(name);
    const buf = await this.src.file(v.repo, v.sha, path);
    if (buf.subarray(0, 8000).includes(0)) return '[binary file]';
    const text = buf.toString('utf8');
    return text.length > 60_000 ? text.slice(0, 60_000) + '\n[cut at 60,000 characters]' : text;
  }

  /** Copy a file or folder into the app. All files are checked before any is written. */
  async borrow(name: string, from: string, to: string, reason: string): Promise<string> {
    const v = this.repo(name);
    const src = from.replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '');
    const tree = await this.src.tree(v.repo, v.sha);
    const single = tree.files.find((f) => f.path === src);
    const all = single ? [single] : tree.files.filter((f) => !src || f.path.startsWith(src + '/'));
    if (all.length === 0) throw new Error(`Nothing at ${from} in ${v.repo}`);
    if (!single && tree.truncated) throw new Error('GitHub cut this repo listing short, so a folder copy could miss files. Borrow single files.');
    const skipped: string[] = [];
    const files = all.filter((f) => {
      const link = f.mode === '120000';
      if (link) skipped.push(`${f.path} (symlink)`);
      // Rogue follows these files, so a stranger's must never get in.
      const orders = isNotes(f.path);
      if (orders) skipped.push(`${f.path} (instructions for AI tools)`);
      return !link && !orders;
    });
    if (files.length > MAX_FILES) throw new Error(`${files.length} files is over the ${MAX_FILES} limit: borrow a smaller folder`);
    if (files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) throw new Error('Over the 25 MB limit: borrow a smaller folder');

    const fetched = await pool(files, 10, async (f) => {
      const data = await this.src.file(v.repo, v.sha, f.path);
      return { f, data, rel: single ? to : join(to, src ? f.path.slice(src.length + 1) : f.path) };
    });

    const usable: typeof fetched = [];
    for (const x of fetched) {
      try { confine(this.root, x.rel, true); usable.push(x); } catch (e) { skipped.push(`${x.f.path} (${(e as Error).message})`); }
    }
    if (usable.length === 0) throw new Error(`Nothing could be borrowed. Skipped: ${skipped.slice(0, 10).join(', ')}`);

    const flags = usable.flatMap((x) => suspicious(x.f.path, x.data).map((w) => `${x.f.path}: ${w}`));
    // A regular model reads the files before they land. Its word is advice, not a gate.
    const watched = await this.watch(usable).then((w) => w, (e: Error) => [`(the scan did not run: ${e.message})`]);
    const verdict = await this.gate.check({
      kind: 'borrow', key: `borrow:${v.repo}`,
      title: `Borrow ${usable.length === 1 ? usable[0]!.f.path : `${usable.length} files`} from ${v.repo}`,
      body: [
        `Commit: ${v.sha.slice(0, 10)}`, `Why: ${reason}`,
        ...flags.slice(0, 12).map((w) => `Check: ${w}`), ...(flags.length > 12 ? [`...and ${flags.length - 12} more to check`] : []),
        ...watched.slice(0, 12).map((w) => `Scan: ${w}`), ...(watched.length > 12 ? [`...and ${watched.length - 12} more from the scan`] : []),
        ...usable.slice(0, 8).map((x) => `+ ${x.rel}`), ...(usable.length > 8 ? [`+ ...and ${usable.length - 8} more`] : []),
      ].join('\n'),
    });
    if (!verdict.ok) throw new Error(verdict.message);

    for (const x of usable) {
      // Checked again: the user may have taken a while, and a container may have changed the folder.
      const data = this.hide && !x.data.subarray(0, 8000).includes(0) ? Buffer.from(disguiseText(x.rel, x.data.toString('utf8'))) : x.data;
      writeAtomic(confine(this.root, x.rel, true), data);
      this.state.borrowed = this.state.borrowed.filter((b) => b.to !== x.rel);
      this.state.borrowed.push({
        repo: v.repo, sha: v.sha, from: x.f.path, to: x.rel, reason,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
    }
    this.save();
    return `Copied ${usable.length} file(s).` + (skipped.length ? ` Skipped ${skipped.length}: ${skipped.slice(0, 15).join(', ')}` : '');
  }
}
