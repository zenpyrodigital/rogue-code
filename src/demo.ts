import type { z } from 'zod';
import type { BuildJob, CallContext, Engine } from './engine.js';
import { fileChange, preview } from './engine.js';
import { confine } from './gate.js';
import { writeAtomic } from './store.js';
import type { Blueprint, Brief, FitReport, Proposal, ScoutPlan } from './types.js';

const SOURCE = 'ai/nanoid';
const PKG = '{\n  "name": "short-links",\n  "version": "1.0.0",\n  "private": true,\n  "type": "module",\n  "scripts": { "start": "node server.js", "test": "node --test" }\n}\n';
const SERVER = `import { createServer } from 'node:http';
import { urlAlphabet } from './vendor/url-alphabet.js';

const links = new Map();
const id = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => urlAlphabet[b & 63]).join('');

export const app = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/') return res.end('Short links: POST a URL to /');
  if (req.method === 'GET') {
    const to = links.get(req.url.slice(1));
    return to ? res.writeHead(302, { location: to }).end() : res.writeHead(404).end('Not found');
  }
  let body = '';
  for await (const part of req) if ((body += part).length > 2048) return res.writeHead(413).end('Too long');
  if (!URL.canParse(body) || !/^https?:$/.test(new URL(body).protocol)) return res.writeHead(400).end('Send an http(s) URL');
  const key = id();
  links.set(key, body);
  res.writeHead(201).end(key);
});

if (import.meta.main) app.listen(3000);
`;
const TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { app } from './server.js';

test('shortens and redirects', async () => {
  await new Promise((r) => app.listen(0, r));
  const base = \`http://127.0.0.1:\${app.address().port}/\`;
  const key = await (await fetch(base, { method: 'POST', body: 'https://example.com/a' })).text();
  assert.match(key, /^[\\w-]{8}$/);
  const res = await fetch(base + key, { redirect: 'manual' });
  assert.equal(res.headers.get('location'), 'https://example.com/a');
  assert.equal((await fetch(base, { method: 'POST', body: 'javascript:1' })).status, 400);
  app.close();
});
`;

/** Scripted answers for \`rogue demo\`: no model and no API key, but real GitHub data, approvals, Docker and git. */
export class DemoEngine implements Engine {
  scripted = true;
  async structured<S extends z.ZodType>(name: string, schema: S, prompt: string, ctx: CallContext): Promise<z.infer<S>> {
    await new Promise((r) => setTimeout(r, 400));
    ctx.spent(0);
    return schema.parse(this.answer(name, prompt));
  }

  private answer(name: string, prompt: string): unknown {
    switch (name) {
      case 'questions': return { questions: [{ question: 'Who will use it?', options: ['Just me', 'My team', 'The public'] }, { question: 'Will it be sold or used in a business?', options: ['Yes', 'No'] }] };
      case 'brief': return { name: 'Short Links', summary: 'A tiny self-hosted link shortener.', users: 'People who want their own short links', mustHaves: ['Turn a long URL into a short one', 'Redirect visitors'], outOfScope: ['Accounts', 'Click statistics', 'Saving links across restarts'], commercial: true } satisfies Brief;
      case 'search plan': return { parts: [{ name: 'whole app', queries: ['self-hosted url shortener'] }, { name: 'short ids', queries: ['nanoid'] }], fromList: [] } satisfies ScoutPlan;
      case 'fit report': return { repos: [...prompt.matchAll(/<untrusted repo="([^"]+)" part="([^"]+)"/g)].map(([, repo, part]) => (repo === SOURCE
        ? { repo, fit: 9, extract: 10, note: 'Take its URL-safe alphabet: one small file with no dependencies.' }
        : { repo: repo!, fit: part === 'whole app' ? 7 : 3, extract: 4, note: part === 'whole app' ? 'A full product, far more than this brief needs.' : 'A port to another language.' })) } satisfies FitReport;
      case 'proposal': {
        const all = JSON.parse(prompt.slice(prompt.indexOf('Vetted projects: ') + 17).split('\n')[0]!) as { repo: string; part: string; use: string }[];
        if (!all.some((r) => r.repo === SOURCE && r.use !== 'blocked')) throw new Error(`The demo needs ${SOURCE}, which this search did not return`);
        const fork = all.find((r) => r.part === 'whole app' && r.use !== 'blocked');
        return { stacks: [
          ...(fork ? [{ kind: 'fork' as const, title: `Start from ${fork.repo}`, pitch: 'A finished product, trimmed down.', tech: ['Its own stack'], repos: [{ repo: fork.repo, use: 'Everything' }], risks: ['Much more code than you need', ...(fork.use === 'copyleft' ? ['Your app would have to share its license'] : [])], newCodePercent: 10 }] : []),
          { kind: 'compose', title: 'Node server with borrowed IDs', pitch: 'One small server, using a proven URL-safe alphabet.', tech: ['Node.js'], repos: [{ repo: SOURCE, use: 'URL-safe alphabet' }], risks: ['Links are lost on restart'], newCodePercent: 70 },
          { kind: 'lean', title: 'Node server only', pitch: 'No borrowed code.', tech: ['Node.js'], repos: [], risks: ['You own the ID logic'], newCodePercent: 100 },
        ], recommended: 'compose', why: 'It covers the brief in about 30 lines and borrows the part that is easy to get wrong.' } satisfies Proposal;
      }
      case 'blueprint': return { architecture: 'One Node HTTP server that keeps links in memory.', image: 'node:22-bookworm', files: [{ path: 'server.js', purpose: 'HTTP server' }, { path: 'server.test.js', purpose: 'End-to-end test' }],
        tasks: [{ title: 'Set up the project', detail: 'Add package.json.', borrow: [], test: 'npm pkg get name' }, { title: 'Shorten and redirect', detail: 'Server and test.', borrow: [SOURCE], test: 'npm test' }],
        start: 'npm start', health: { port: 3000, path: '/' }, paidServices: [] } satisfies Blueprint;
      default: throw new Error(`The demo has no answer for ${name}`);
    }
  }

  async build(job: BuildJob, ctx: CallContext): Promise<{ session: string; summary: string }> {
    const write = async (path: string, content: string): Promise<void> => {
      const v = await job.gate.check({ kind: 'edit', key: 'edit', title: `Write ${path}`, body: preview('Write', { content }), file: fileChange(job.root, 'Write', { file_path: path, content }) });
      if (!v.ok) throw new Error(`The demo is scripted and cannot adapt. ${v.message}`);
      writeAtomic(confine(job.root, path, true), v.text ?? content);
      ctx.log('tool', `Write ${path}`);
    };
    if (/^Task 1\//.test(job.prompt)) await write('package.json', PKG);
    else if (/^Task 2\//.test(job.prompt)) {
      if (job.prompt.includes(`Borrow from: ${SOURCE}`)) await job.tools.borrow(SOURCE, 'url-alphabet/index.js', 'vendor/url-alphabet.js', 'A proven URL-safe alphabet');
      else await write('vendor/url-alphabet.js', "export const urlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';\n");
      await write('server.js', SERVER);
      await write('server.test.js', TEST);
    } else if (job.prompt.startsWith('Write README.md')) {
      await write('README.md', '# Short Links\n\nA tiny self-hosted link shortener. Links are kept in memory.\n\n```sh\nnpm start   # http://localhost:3000\nnpm test\ncurl -d https://example.com localhost:3000\n```\n\nCredits: see BORROWED.md.\n');
    } else throw new Error('The demo is scripted and cannot fix problems');
    return { session: 'demo', summary: 'Done' };
  }
}
