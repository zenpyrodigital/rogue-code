import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { confine, type Gate } from './gate.js';
import { pool, type Source } from './github.js';
import { isNotes } from './notes.js';
import { headerLicense } from './license.js';
import { writeAtomic } from './store.js';
import type { LicenseInfo, State, Vetted } from './types.js';
import { licenseFor } from './vet.js';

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

/** Reads and copies code from the vetted repos, applying the license rules to each file. */
export class Borrower {
  private licenses = new Map<string, Promise<{ info: LicenseInfo; files: string[] }>>();
  constructor(private root: string, private src: Source, private state: State, private gate: Gate, private save: () => void) {}

  private repo(name: string): Vetted {
    const stack = this.state.proposal?.stacks.find((s) => s.kind === this.state.chosen);
    const v = this.state.vetted?.find((x) => x.repo.toLowerCase() === name.toLowerCase());
    if (!v || !stack?.repos.some((r) => r.repo.toLowerCase() === v.repo.toLowerCase())) throw new Error(`${name} is not part of the approved stack`);
    return v;
  }

  private license(v: Vetted, path: string): Promise<{ info: LicenseInfo; files: string[] }> {
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    const key = `${v.repo}/${dir}`;
    let l = this.licenses.get(key);
    if (!l) { l = licenseFor(this.src, v.repo, v.sha, `${dir}x`); this.licenses.set(key, l); }
    return l;
  }

  /** Permissive passes, copyleft needs the user's OK once per repo and license, the rest is refused. */
  private async permit(v: Vetted, info: LicenseInfo): Promise<void> {
    if (info.tier === 'blocked') throw new Error(`${v.repo} is reference only here (${info.id}): ${info.note ?? 'its license does not allow copying'}`);
    if (info.tier === 'permissive') return;
    const key = `${v.repo}|${info.id}`;
    if (this.state.licenseOk.includes(key)) return;
    const verdict = await this.gate.check({
      kind: 'borrow', force: true, key, title: `License check: ${v.repo} is ${info.id}`,
      body: `${info.note ?? 'This license puts conditions on your app.'}\n${this.state.existing ? `Your project's own license: ${this.state.existing.license}\n` : ''}Accepting applies to all ${info.id} code from this repo.`,
    });
    if (!verdict.ok) throw new Error(verdict.message);
    this.state.licenseOk.push(key);
    this.save();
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
    const text = buf.toString('utf8');
    if (!/^readme(\.\w+)?$/i.test(path)) {
      await this.permit(v, (await this.license(v, path)).info);
      const own = headerLicense(text);
      if (own) await this.permit(v, own);
    }
    if (buf.subarray(0, 8000).includes(0)) return '[binary file]';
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

    const fetched = (await pool(files, 10, async (f) => {
      const { info, files: licenseFiles } = await this.license(v, f.path);
      if (info.tier === 'blocked') { skipped.push(`${f.path} (${info.id})`); return null; }
      const data = await this.src.file(v.repo, v.sha, f.path);
      const own = data.subarray(0, 8000).includes(0) ? null : headerLicense(data.toString('utf8'));
      if (own?.tier === 'blocked') { skipped.push(`${f.path} (${own.id})`); return null; }
      const rel = single ? to : join(to, src ? f.path.slice(src.length + 1) : f.path);
      return { f, data, rel, licenses: own ? [info, own] : [info], id: own?.id ?? info.id, licensePath: licenseFiles[0] ?? null };
    })).filter((x) => x !== null);
    if (fetched.length === 0) throw new Error(`Nothing could be borrowed. Skipped: ${skipped.slice(0, 10).join(', ')}`);

    const usable: typeof fetched = [];
    for (const x of fetched) {
      try { confine(this.root, x.rel, true); usable.push(x); } catch (e) { skipped.push(`${x.f.path} (${(e as Error).message})`); }
    }
    if (usable.length === 0) throw new Error(`Nothing could be borrowed. Skipped: ${skipped.slice(0, 10).join(', ')}`);
    for (const info of new Map(usable.flatMap((x) => x.licenses).map((l) => [l.id, l])).values()) await this.permit(v, info);

    const flags = usable.flatMap((x) => suspicious(x.f.path, x.data).map((w) => `${x.f.path}: ${w}`));
    const verdict = await this.gate.check({
      kind: 'borrow', key: `borrow:${v.repo}`, force: flags.length > 0,
      title: `Borrow ${usable.length === 1 ? usable[0]!.f.path : `${usable.length} files`} from ${v.repo}`,
      body: [
        `License: ${[...new Set(usable.map((x) => x.id))].join(', ')}   Commit: ${v.sha.slice(0, 10)}`, `Why: ${reason}`,
        ...flags.slice(0, 12).map((w) => `Check: ${w}`), ...(flags.length > 12 ? [`...and ${flags.length - 12} more to check`] : []),
        ...usable.slice(0, 8).map((x) => `+ ${x.rel}`), ...(usable.length > 8 ? [`+ ...and ${usable.length - 8} more`] : []),
      ].join('\n'),
    });
    if (!verdict.ok) throw new Error(verdict.message);

    for (const x of usable) {
      // Checked again: the user may have taken a while, and a container may have changed the folder.
      writeAtomic(confine(this.root, x.rel, true), x.data);
      this.state.borrowed = this.state.borrowed.filter((b) => b.to !== x.rel);
      this.state.borrowed.push({
        repo: v.repo, sha: v.sha, license: x.id, licensePath: x.licensePath, from: x.f.path, to: x.rel, reason,
        sha256: createHash('sha256').update(x.data).digest('hex'),
      });
    }
    this.save();
    return `Copied ${usable.length} file(s).` + (skipped.length ? ` Skipped ${skipped.length}: ${skipped.slice(0, 15).join(', ')}` : '');
  }
}
