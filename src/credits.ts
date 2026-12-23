import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Source } from './github.js';
import { spdxTier } from './license.js';
import { writeAtomic } from './store.js';
import type { Borrowed, State } from './types.js';

const read = (p: string): Buffer | null => { try { return lstatSync(p).isFile() ? readFileSync(p) : null; } catch { return null; } };

function status(root: string, b: Borrowed): 'as is' | 'adapted' | 'removed' {
  const now = read(join(root, b.to));
  return !now ? 'removed' : createHash('sha256').update(now).digest('hex') === b.sha256 ? 'as is' : 'adapted';
}

/** Licenses of installed npm packages that are not plainly permissive. Null when there are none to check. */
export function npmLicenses(root: string): string[] | null {
  const base = join(root, 'node_modules');
  if (!existsSync(base) || !lstatSync(base).isDirectory()) return null;
  const out = new Set<string>();
  const visit = (nm: string): void => {
    for (const e of readdirSync(nm, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      if (e.name.startsWith('@')) { visit(join(nm, e.name)); continue; }
      const raw = read(join(nm, e.name, 'package.json'));
      if (raw) {
        try {
          const p = JSON.parse(raw.toString('utf8')) as { name?: string; version?: string; license?: string | { type?: string } };
          const id = typeof p.license === 'string' ? p.license : p.license?.type ?? 'not stated';
          if (spdxTier(id) !== 'permissive') out.add(`${p.name ?? e.name}@${p.version ?? '?'}: ${id}`);
        } catch { out.add(`${e.name}: unreadable package.json`); }
      }
      const nested = join(nm, e.name, 'node_modules');
      if (existsSync(nested) && lstatSync(nested).isDirectory()) visit(nested);
    }
  };
  visit(base);
  return [...out].sort();
}

/** Write BORROWED.md and NOTICE from Rogue's own records, not from anything the model says. */
export async function writeCredits(root: string, state: State, src: Source): Promise<{ kept: number; npm: string[] | null }> {
  const rows = state.borrowed.map((b) => ({ ...b, status: status(root, b) }));
  // A removed file may have been moved or merged into another, so its source stays credited.
  const repos = [...new Set(rows.map((r) => r.repo))].sort();
  const md = ['# Borrowed code', '', repos.length ? 'Code in this app that came from other open source projects.' : 'No code was copied from other projects.', ''];
  const notice = [`${state.brief?.name ?? 'This app'} includes code from the projects below.`, ''];
  for (const repo of repos) {
    const mine = rows.filter((r) => r.repo === repo);
    const sha = mine[0]!.sha;
    md.push(`## [${repo}](https://github.com/${repo}/tree/${sha})`, '', `Commit \`${sha}\``, '', '| File here | Original | License | State | Why |', '| --- | --- | --- | --- | --- |');
    const cell = (s: string): string => s.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
    for (const r of mine) md.push(`| ${cell(r.to)} | ${cell(r.from)} | ${cell(r.license)} | ${r.status} | ${cell(r.reason)} |`);
    md.push('');
    const tree = await src.tree(repo, sha);
    const upstream = tree.files.map((f) => f.path).filter((p) => /^notice(\.(txt|md))?$/i.test(p));
    for (const p of [...new Set([...mine.map((r) => r.licensePath).filter((x) => x !== null), ...upstream])]) {
      notice.push('='.repeat(72), `${repo} (${p})`, '='.repeat(72), '', (await src.file(repo, sha, p)).toString('utf8').trim(), '');
    }
  }
  const npm = npmLicenses(root);
  md.push('## Installed packages', '');
  if (npm === null) md.push('No npm packages were installed. Packages from other ecosystems are not checked yet.');
  else if (npm.length === 0) md.push('Every installed npm package states a permissive license.');
  else md.push('These npm packages need a look. The rest state a permissive license.', '', ...npm.map((n) => `- ${n}`));
  md.push('');
  writeAtomic(join(root, 'BORROWED.md'), md.join('\n'));
  writeAtomic(join(root, 'NOTICE'), notice.join('\n'));
  return { kept: rows.filter((r) => r.status !== 'removed').length, npm };
}
