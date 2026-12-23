import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Source } from './github.js';
import { packageLicenses, readPlain, type PackageReport } from './packages.js';
import { writeAtomic } from './store.js';
import type { Borrowed, State } from './types.js';

function status(root: string, b: Borrowed): 'as is' | 'adapted' | 'removed' {
  const now = readPlain(join(root, b.to));
  return !now ? 'removed' : createHash('sha256').update(now).digest('hex') === b.sha256 ? 'as is' : 'adapted';
}

/** Write BORROWED.md and NOTICE from Rogue's own records, not from anything the model says. */
export async function writeCredits(root: string, state: State, src: Source, before = { credits: '', notice: '' }): Promise<{ kept: number; packages: PackageReport[] }> {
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
  const packages = packageLicenses(root);
  md.push('## Installed packages', '');
  if (packages.length === 0) md.push('None found. Rogue checks npm, Python and Go packages.');
  for (const p of packages) {
    md.push(`### ${p.ecosystem}`, '');
    if (p.missing.length) md.push(`Not checked: ${p.missing.join(', ')} asks for packages, but none are installed in the app folder.`);
    else if (p.flagged.length === 0) md.push(`${p.checked} checked. All have a permissive license.`);
    else md.push(`${p.checked} checked. These need a look; the rest have a permissive license.`, '', ...p.flagged.map((n) => `- ${n}`));
    md.push('');
  }
  md.push('');
  // An existing project may have these files already: add to them.
  const add = (old: string, lines: string[]): string => (old ? `${old.trimEnd()}\n\n` : '') + lines.join('\n');
  writeAtomic(join(root, 'BORROWED.md'), add(before.credits, md));
  writeAtomic(join(root, 'NOTICE'), add(before.notice, notice));
  return { kept: rows.filter((r) => r.status !== 'removed').length, packages };
}
