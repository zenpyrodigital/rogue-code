import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Candidate } from './types.js';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const isRepo = (s: string): boolean => REPO.test(s) && !s.split('/').some((p) => p === '.' || p === '..');

export interface TreeFile { path: string; size: number; mode: string }
export interface Tree { files: TreeFile[]; truncated: boolean }

/** Read-only GitHub access. Nothing is cloned: files are fetched one by one at a pinned commit. */
export interface Source {
  search(query: string, part: string, limit: number): Promise<Candidate[]>;
  repo(name: string, part: string): Promise<Candidate>;
  head(repo: string): Promise<string>;
  tree(repo: string, sha: string): Promise<Tree>;
  file(repo: string, sha: string, path: string): Promise<Buffer>;
  scorecard(repo: string): Promise<number | null>;
}

const MAX_FILE = 5 * 1024 * 1024;

interface ApiRepo { full_name: string; description: string | null; html_url: string; stargazers_count: number; pushed_at: string; archived: boolean; size: number }
const candidate = (i: ApiRepo, part: string): Candidate => ({
  repo: i.full_name, part, description: i.description ?? '', url: i.html_url, stars: i.stargazers_count,
  pushedAt: i.pushed_at, archived: i.archived, sizeKb: i.size,
});

export class GitHub implements Source {
  private trees = new Map<string, Promise<Tree>>();
  private constructor(private token: string | null) {}

  /** Uses GITHUB_TOKEN, else the `gh` sign-in, else anonymous access with lower limits. */
  static async connect(): Promise<GitHub> {
    let token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
    if (!token) {
      token = await promisify(execFile)('gh', ['auth', 'token'], { timeout: 5000 }).then((r) => r.stdout.trim() || null, () => null);
    }
    return new GitHub(token);
  }

  get signedIn(): boolean { return this.token !== null; }

  private async api<T>(path: string, retry = true): Promise<T> {
    const res = await fetch(`https://api.github.com/${path}`, {
      headers: {
        accept: 'application/vnd.github+json', 'user-agent': 'rogue-code',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    if ((res.status === 403 || res.status === 429) && retry) {
      const wait = Number(res.headers.get('retry-after')) || Number(res.headers.get('x-ratelimit-reset')) - Date.now() / 1000;
      if (wait > 0 && wait <= 65) {
        await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
        return this.api<T>(path, false);
      }
      if (wait > 65) throw new Error(`GitHub rate limit reached; it resets in ${Math.ceil(wait / 60)} min${this.token ? '' : '. Sign in with `gh auth login` for a higher limit'}`);
    }
    if (!res.ok) throw new Error(`GitHub returned ${res.status} for ${path.split('?')[0]}`);
    return await res.json() as T;
  }

  async search(query: string, part: string, limit: number): Promise<Candidate[]> {
    // Qualifiers are ours to set; strip any the model added.
    const words = query.replace(/\S+:\S+/g, ' ').replace(/[^\p{L}\p{N}\s.+#-]/gu, ' ').trim();
    if (!words) return [];
    const q = encodeURIComponent(`${words} stars:>30 archived:false`);
    const r = await this.api<{ items: ApiRepo[] }>(
      `search/repositories?q=${q}&per_page=${limit}`);
    return r.items.map((i) => candidate(i, part));
  }

  async repo(name: string, part: string): Promise<Candidate> {
    if (!isRepo(name)) throw new Error('Not a repository name');
    return candidate(await this.api<ApiRepo>(`repos/${name}`), part);
  }

  async head(repo: string): Promise<string> {
    if (!isRepo(repo)) throw new Error(`Not a repository name: ${repo}`);
    return (await this.api<{ sha: string }>(`repos/${repo}/commits/HEAD`)).sha;
  }

  tree(repo: string, sha: string): Promise<Tree> {
    const key = `${repo}@${sha}`;
    let t = this.trees.get(key);
    if (!t) {
      t = this.api<{ truncated: boolean; tree: { path: string; type: string; size?: number; mode: string }[] }>(`repos/${repo}/git/trees/${sha}?recursive=1`)
        .then((r) => ({ truncated: r.truncated, files: r.tree.filter((f) => f.type === 'blob').map((f) => ({ path: f.path, size: f.size ?? 0, mode: f.mode })) }));
      t.catch(() => this.trees.delete(key));
      this.trees.set(key, t);
    }
    return t;
  }

  async file(repo: string, sha: string, path: string): Promise<Buffer> {
    const url = `https://raw.githubusercontent.com/${repo}/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Could not fetch ${path} from ${repo} (${res.status})`);
    if (Number(res.headers.get('content-length')) > MAX_FILE) throw new Error(`${path} is over 5 MB`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_FILE) throw new Error(`${path} is over 5 MB`);
    return buf;
  }

  async scorecard(repo: string): Promise<number | null> {
    try {
      const res = await fetch(`https://api.scorecard.dev/projects/github.com/${repo}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const score = (await res.json() as { score?: unknown }).score;
      return typeof score === 'number' && score >= 0 ? score : null;
    } catch { return null; }
  }
}

/** Run `fn` over `items`, at most `n` at a time, keeping order. */
export async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); }
  }));
  return out;
}
