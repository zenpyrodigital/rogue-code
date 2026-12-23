import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Choice, LogKind, UI } from '../src/gate.js';
import type { Source, Tree } from '../src/github.js';
import type { Mode, State, Vetted } from '../src/types.js';
import { newState } from '../src/store.js';

export const MIT = `MIT License\n\nCopyright (c) 2024 Someone\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify.\n\nThe above copyright notice shall be included in all copies.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.\n`;
export const GPL = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n...';
export const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'rogue-test-')));

/** Answers prompts by title: the first matching rule wins; anything unexpected fails the test. */
export class FakeUI implements UI {
  asked: string[] = []; logs: string[] = [];
  constructor(public m: Mode, private rules: [RegExp, string][] = []) {}
  log(_k: LogKind, t: string) { this.logs.push(t); }
  update() {} busy() {}
  mode() { return this.m; } setMode(m: Mode) { this.m = m; }
  quiet() { return this.soft; } soft = false;
  verbatim() { return this.exact; } exact = false;
  async leftPlanMode() { if (this.m === 'plan') throw new Error('would wait in plan mode'); }
  edits: string[] = []; opened: string[] = [];
  async edit(_p: string, t: string) { this.opened.push(t); return this.edits.shift() ?? null; }
  queued: string[] = [];
  notes() { return this.queued.splice(0); }
  async pick<T extends string>(t: string, c: Choice<T>[]): Promise<{ value: T } | { text: string }> {
    const a = this.answer(t);
    if (a.startsWith('text:')) return { text: a.slice(5) };
    if (!c.some((x) => x.value === a)) throw new Error(`"${a}" is not offered for: ${t}`);
    return { value: a as T };
  }
  private answer(title: string): string {
    this.asked.push(title);
    const r = this.rules.find(([re]) => re.test(title));
    if (!r) throw new Error(`Unexpected prompt: ${title}`);
    return r[1];
  }
  async choose<T extends string>(t: string, c: Choice<T>[]): Promise<T> {
    const a = this.answer(t);
    if (!c.some((x) => x.value === a)) throw new Error(`"${a}" is not offered for: ${t}`);
    return a as T;
  }
  async ask(q: string) { return this.answer(q); }
}

export class FakeSource implements Source {
  constructor(public repos: Record<string, Record<string, string>>, private links: string[] = []) {}
  async search(q: string, part: string) {
    return Object.keys(this.repos).filter((r) => r.includes(q) || part === 'whole app').map((repo) => ({ repo, part, description: 'x', url: '', stars: 100, pushedAt: new Date().toISOString(), archived: false, sizeKb: 1 }));
  }
  async repo(name: string, part: string) { if (!this.repos[name]) throw new Error('404'); return (await this.search('', 'whole app')).find((c) => c.repo === name && (c.part = part))!; }
  async head() { return 'a'.repeat(40); }
  async tree(repo: string): Promise<Tree> {
    return { truncated: false, files: Object.entries(this.repos[repo]!).map(([path, c]) => ({ path, size: c.length, mode: this.links.includes(path) ? '120000' : '100644' })) };
  }
  async file(repo: string, _s: string, path: string) { const c = this.repos[repo]![path]; if (c === undefined) throw new Error('404'); return Buffer.from(c); }
  async scorecard() { return null; }
}

export function stateWith(repo: string): State {
  const v: Vetted = { repo, part: 'p', description: '', url: '', stars: 1, pushedAt: '', archived: false, sizeKb: 1, sha: 'a'.repeat(40), upkeep: 5, security: null, fit: 5, extract: 5, note: '', score: 50 };
  return { ...newState('x', 'auto', 10), vetted: [v], chosen: 'compose', proposal: { recommended: 'compose', why: '', stacks: [{ kind: 'compose', title: '', pitch: '', tech: [], repos: [{ repo, use: '' }], risks: [], newCodePercent: 1 }] } };
}
