#!/usr/bin/env node
import { mkdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { render, renderToString } from 'ink';
import { App } from './app.js';
import { clean, Controller } from './controller.js';
import { DemoEngine } from './demo.js';
import { ClaudeEngine } from './engine.js';
import { GitHub } from './github.js';
import { Banner, VERSION } from './logo.js';
import { Docker } from './sandbox.js';
import { newState, slug, Store } from './store.js';
import { MODES, type Mode, type State } from './types.js';
import { scout, vet } from './vet.js';
import { show, Stopped, Workflow } from './workflow.js';

const HELP = `Rogue Code: build new apps from open source projects, with every borrowed piece vetted and credited.

  rogue "a self-hosted booking system"   Start a new app in ./<name>
  rogue resume [folder]                  Carry on where you stopped
  rogue status [folder]                  Show progress
  rogue scout "booking calendar"         Find and vet projects only (no API key needed)
  rogue demo                             Try the whole workflow, scripted (no API key needed)
  rogue doctor                           Check that everything Rogue needs is there

Options
  --mode plan|approve|auto   Start in this mode (default approve; Shift+Tab switches)
  --dir <folder>             Where to create the app
  --budget <usd>             Spend limit for the project (default 10)
  --model <id>               Claude model (default claude-opus-5-6)
`;

const NO_KEY = 'Set ANTHROPIC_API_KEY first (create a key at https://platform.claude.com). To look around without one: rogue demo';

async function main(): Promise<number> {
  const { values: o, positionals: args } = parseArgs({
    allowPositionals: true,
    options: { mode: { type: 'string' }, dir: { type: 'string' }, budget: { type: 'string' }, model: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } },
  });
  if (o.version) { console.log(VERSION); return 0; }
  if (o.help || args.length === 0) {
    if (process.stdout.isTTY) console.log(renderToString(<Banner {...look()} />, { columns: look().columns }) + '\n');
    console.log(HELP);
    return 0;
  }
  if (o.mode && !MODES.includes(o.mode as Mode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`);
  const budget = o.budget === undefined ? undefined : Number(o.budget);
  if (budget !== undefined && !(budget > 0)) throw new Error('--budget must be a number above 0');
  const [cmd, ...rest] = args;

  switch (cmd) {
    case 'doctor': return doctor();
    case 'scout': return scoutOnly(rest.join(' '));
    case 'status': {
      const s = new Store(resolve(rest[0] ?? '.')).load();
      console.log(`${s.brief?.name ?? s.idea}\nStep: ${s.step}   Mode: ${s.mode}   Spent: $${s.spentUsd.toFixed(2)} of $${s.budgetUsd.toFixed(2)}   Borrowed files: ${s.borrowed.length}`);
      s.blueprint?.tasks.forEach((t, i) => console.log(`  ${{ done: '✓', todo: '○', skipped: '-' }[s.tasks[i]?.status ?? 'todo']} ${t.title}`));
      return 0;
    }
    case 'resume': {
      const store = new Store(resolve(o.dir ?? rest[0] ?? '.'));
      const s = store.load();
      if (s.step === 'done') { console.log('This app is finished.'); return 0; }
      if (o.mode) s.mode = o.mode as Mode;
      if (budget !== undefined) s.budgetUsd = budget;
      return session(store, s, s.idea.startsWith('demo: '), o.model);
    }
    default: {
      const demo = cmd === 'demo' && rest.length === 0;
      const idea = demo ? 'demo: a tiny self-hosted link shortener' : args.join(' ');
      if (!demo && !process.env.ANTHROPIC_API_KEY) throw new Error(NO_KEY);
      const store = new Store(resolve(o.dir ?? (demo ? 'rogue-demo' : slug(idea))));
      if (store.exists) throw new Error(`There is already a project in ${store.root}. Continue it with: rogue resume "${store.root}"`);
      const s = newState(idea, (o.mode as Mode | undefined) ?? 'approve', budget ?? 10);
      requireTerminal();
      store.create(s);
      return session(store, s, demo, o.model);
    }
  }
}

const look = () => ({ columns: process.stdout.columns || 80, color: process.stdout.hasColors?.(256) ?? false });

function requireTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Rogue asks questions as it works, so run it in a terminal');
}

async function session(store: Store, state: State, demo: boolean, model?: string): Promise<number> {
  requireTerminal();
  const key = process.env.ANTHROPIC_API_KEY;
  if (!demo && !key) throw new Error(NO_KEY);
  mkdirSync(store.root, { recursive: true });
  const real = new Store(realpathSync(store.root));
  const ui = new Controller(state.mode);
  ui.onMode = (m) => { state.mode = m; real.save(state); };
  const stop = new AbortController();
  let quit = (): void => {};
  const quitting = new Promise<void>((r) => { quit = r; });
  const app = render(<App c={ui} onQuit={() => { stop.abort(); quit(); }} {...look()} />, { exitOnCtrlC: false });
  ui.log('info', `${demo ? 'Demo (scripted, real GitHub data)' : 'Rogue Code'}: ${state.idea.replace(/^demo: /, '')}`);
  const flow = new Workflow({
    ui, src: await GitHub.connect(), store: real, signal: stop.signal,
    engine: demo ? new DemoEngine() : new ClaudeEngine(key!, model),
    sandbox: new Docker(real.root, () => state.blueprint?.image ?? 'node:22-bookworm'),
  }, state);
  let code = 0;
  try {
    // An unanswered question never settles, so quitting has to end the wait.
    await Promise.race([flow.run(), quitting.then(() => { throw new Stopped(); })]);
  } catch (e) {
    if (e instanceof Stopped) ui.log('info', `Saved. Carry on with: rogue resume "${real.root}"`);
    else { ui.log('error', (e as Error).message); ui.log('info', `Progress is saved. Try again with: rogue resume "${real.root}"`); code = 1; }
  }
  await new Promise((r) => setTimeout(r, 300)); // lets Ink draw the last lines and Docker get the stop call
  app.unmount();
  return code;
}

async function scoutOnly(query: string): Promise<number> {
  if (!query) throw new Error('What should Rogue look for? Example: rogue scout "booking calendar"');
  const src = await GitHub.connect();
  const log = (s: string): void => console.error(clean(s));
  const found = await scout(src, { parts: [{ name: query, queries: [query] }] }, log);
  console.log(clean(show.vetted(await vet(src, found, log))));
  return 0;
}

async function doctor(): Promise<number> {
  const docker = await new Docker('/', () => '').ready();
  const checks: [boolean, string, string][] = [
    [Number(process.versions.node.split('.')[0]) >= 22, `Node ${process.versions.node}`, 'Install Node 22 or later'],
    [!!process.env.ANTHROPIC_API_KEY, 'ANTHROPIC_API_KEY is set', 'Set ANTHROPIC_API_KEY (https://platform.claude.com)'],
    [docker === null, 'Docker is running', `${docker}: needed for the build step`],
    [(await GitHub.connect()).signedIn, 'GitHub sign-in found', 'Run `gh auth login` for higher search limits (optional)'],
  ];
  for (const [ok, good, bad] of checks) console.log(ok ? `✓ ${good}` : `✗ ${bad}`);
  return checks.slice(0, 3).every(([ok]) => ok) ? 0 : 1;
}

main().then((code) => process.exit(code), (e: Error) => { console.error(clean(e.message)); process.exit(1); });
