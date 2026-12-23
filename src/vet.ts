import { pool, type Source } from './github.js';
import { classifyLicense, combine, nearestLicenses, NO_LICENSE } from './license.js';
import type { Candidate, FitReport, LicenseInfo, ScoutPlan, Vetted } from './types.js';

export async function licenseFor(src: Source, repo: string, sha: string, path = ''): Promise<{ info: LicenseInfo; files: string[] }> {
  const tree = await src.tree(repo, sha);
  const files = nearestLicenses(tree.files.map((f) => f.path), path);
  // A cut-off listing could hide a stricter license in a subfolder.
  if (tree.truncated && path.includes('/')) return { info: { id: 'unknown', tier: 'blocked', note: 'Repo too large to check every license file' }, files };
  if (files.length === 0) return { info: NO_LICENSE, files };
  const infos = await Promise.all(files.map(async (f) => classifyLicense((await src.file(repo, sha, f)).toString('utf8'))));
  return { info: combine(infos), files };
}

export async function scout(src: Source, plan: Pick<ScoutPlan, 'parts'>, log: (s: string) => void): Promise<Candidate[]> {
  const found = new Map<string, Candidate>();
  for (const part of plan.parts) {
    const mine = new Map<string, Candidate>();
    for (const q of part.queries) {
      for (const c of await src.search(q, part.name, 5)) if (!found.has(c.repo)) mine.set(c.repo, c);
    }
    const top = [...mine.values()].sort((a, b) => b.stars - a.stars).slice(0, 5);
    for (const c of top) found.set(c.repo, c);
    log(`${part.name}: ${top.length ? top.map((c) => c.repo).join(', ') : 'nothing found'}`);
  }
  return [...found.values()];
}

export function upkeepScore(c: Pick<Candidate, 'pushedAt' | 'stars' | 'archived'>, now = Date.now()): number {
  if (c.archived) return 0;
  const months = (now - Date.parse(c.pushedAt)) / (30 * 864e5);
  const fresh = months <= 3 ? 7 : months <= 12 ? 5 : months <= 24 ? 2 : 0;
  return fresh + Math.min(3, Math.log10(Math.max(1, c.stars)) * 0.75);
}

/** 0-100. Fit 40, license 20, upkeep 15, ease of extraction 15, security 10. Unknowns count as half. */
export function totalScore(v: Pick<Vetted, 'fit' | 'license' | 'upkeep' | 'extract' | 'security'>): number {
  const license = { permissive: 10, copyleft: 4, blocked: 0 }[v.license.tier];
  return Math.round((v.fit ?? 5) * 4 + license * 2 + v.upkeep * 1.5 + (v.extract ?? 5) * 1.5 + (v.security ?? 5));
}

export async function vet(src: Source, candidates: Candidate[], log: (s: string) => void): Promise<Vetted[]> {
  const out = await pool(candidates, 4, async (c): Promise<Vetted | null> => {
    try {
      const sha = await src.head(c.repo);
      const [{ info }, security] = await Promise.all([licenseFor(src, c.repo, sha), src.scorecard(c.repo)]);
      const v = { ...c, sha, license: info, security, upkeep: upkeepScore(c), fit: null, extract: null, note: '', score: 0 };
      return { ...v, score: totalScore(v) };
    } catch (e) {
      log(`Skipped ${c.repo}: ${(e as Error).message}`);
      return null;
    }
  });
  return out.filter((v) => v !== null).sort((a, b) => b.score - a.score);
}

export function applyFit(vetted: Vetted[], report: FitReport): Vetted[] {
  const by = new Map(report.repos.map((r) => [r.repo.toLowerCase(), r]));
  return vetted.map((v) => {
    const r = by.get(v.repo.toLowerCase());
    if (!r) return v;
    const next = { ...v, fit: r.fit, extract: r.extract, note: r.note };
    return { ...next, score: totalScore(next) };
  }).sort((a, b) => b.score - a.score);
}

export async function readmeExcerpt(src: Source, v: Vetted, chars = 1500): Promise<string> {
  try {
    const f = (await src.tree(v.repo, v.sha)).files.find((x) => /^readme(\.(md|rst|txt))?$/i.test(x.path));
    return f ? (await src.file(v.repo, v.sha, f.path)).toString('utf8').replace(/<[^>]+>|!?\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\s+/g, ' ').slice(0, chars) : '';
  } catch { return ''; }
}
