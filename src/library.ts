import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isRepo, type Source } from './github.js';
import { writeAtomic } from './store.js';
import type { Candidate, LicenseTier, Vetted } from './types.js';
import { vet } from './vet.js';

export interface Saved { repo: string; description: string; license: string; tier: LicenseTier; stars: number; pushedAt: string; checked: string }

/** The user's own list of open source projects. A plain JSON file, so it can also be edited by hand. */
export class Library {
  readonly file: string;
  constructor(home = join(homedir(), '.rogue')) { this.file = join(home, 'library.json'); }

  all(): Saved[] {
    let raw: string;
    try { raw = readFileSync(this.file, 'utf8'); } catch { return []; }
    try { return (JSON.parse(raw) as Saved[]).filter((s) => isRepo(s.repo)); } catch { throw new Error(`Your list is not valid JSON. Fix or remove ${this.file}`); }
  }
  private write(list: Saved[]): void { writeAtomic(this.file, JSON.stringify([...list].sort((a, b) => a.repo.localeCompare(b.repo)), null, 2) + '\n'); }

  /** Add projects, or renew what is known about ones already there. */
  save(found: Vetted[]): void {
    const names = new Set(found.map((v) => v.repo.toLowerCase()));
    this.write([...this.all().filter((s) => !names.has(s.repo.toLowerCase())), ...found.map((v) => ({
      repo: v.repo, description: v.description, license: v.license.id, tier: v.license.tier, stars: v.stars, pushedAt: v.pushedAt, checked: new Date().toISOString().slice(0, 10),
    }))]);
  }

  remove(repo: string): boolean {
    const list = this.all();
    const left = list.filter((s) => s.repo.toLowerCase() !== repo.toLowerCase());
    if (left.length === list.length) return false;
    this.write(left);
    return true;
  }

  /** Look projects up on GitHub again and vet them. Anything that cannot be reached is logged and left as it was. */
  async check(src: Source, repos: string[], log: (s: string) => void): Promise<Vetted[]> {
    const found = await lookUp(src, repos, 'your list', log);
    const vetted = await vet(src, found, log);
    this.save(vetted);
    return vetted;
  }

  show(): string {
    return `# Your projects\n\n${this.all().map((s) => `## ${s.repo}\n${s.license}${s.tier === 'copyleft' ? ' (needs your OK)' : s.tier === 'blocked' ? ' (reference only)' : ''} | ${s.stars} stars | last change ${s.pushedAt.slice(0, 10)} | checked ${s.checked}\n${s.description}\n`).join('\n')}`;
  }
}

/** Accepts owner/name or a GitHub link. */
export function repoName(text: string): string | null {
  const m = text.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').replace(/[?#].*$/, '').split('/').slice(0, 2).join('/').replace(/\.git$/, '');
  return isRepo(m) ? m : null;
}

export async function lookUp(src: Source, repos: string[], part: string, log: (s: string) => void): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const r of repos) {
    try { out.push(await src.repo(r, part)); } catch (e) { log(`${r}: ${(e as Error).message}`); }
  }
  return out;
}
