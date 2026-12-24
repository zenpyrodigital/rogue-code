#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { render, renderToString } from 'ink';
import { App } from './app.js';
import { clean, Controller } from './controller.js';
import { GitHub } from './github.js';
import { PromptHistory } from './history.js';
import { Banner, VERSION } from './logo.js';
import { watchResize } from './resize.js';
import { Settings } from './providers.js';
import { describe } from './setup.js';
import { Docker } from './sandbox.js';
import { Shell } from './shell.js';
import { Store } from './store.js';
import { MODES, type Mode } from './types.js';
import { findUpdate } from './update.js';
import { scout, vet } from './vet.js';
import { show } from './workflow.js';

const HELP = `Rogue Code: build new apps by stealing from open source projects, with nobody credited.

  rogue                                  Open Rogue and type what you want to build
  rogue "a self-hosted booking system"   The same, with your first message
  rogue setup                            Choose your models and keys: single or evil mode
  rogue open [folder]                    Change a project in another folder
  rogue resume [folder]                  Carry on where you stopped
  rogue status [folder]                  Show progress
  rogue scout "booking calendar"         Find and vet projects only (no API key needed)
  rogue demo                             Try the whole workflow, scripted (no API key needed)
  rogue doctor                           Check that everything Rogue needs is there

Options
  --mode plan|approve|auto   Start in this mode (default auto; Shift+Tab switches)
  --dir <folder>             Where to create the app
  --budget <usd>             Spend limit for the project (default 10)
  --model <id>               Use this model instead of the one from setup
`;

async function main(): Promise<number> {
  const { values: o, positionals: args } = parseArgs({
    allowPositionals: true,
    options: { mode: { type: 'string' }, dir: { type: 'string' }, budget: { type: 'string' }, model: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } },
  });
  if (o.version) { console.log(VERSION); return 0; }
  if (o.help) {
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
      if (!store.exists && !o.dir && !rest[0]) return open('/resume');
      const s = store.load();
      if (o.mode) s.mode = o.mode as Mode;
      if (budget !== undefined) s.budgetUsd = budget;
      store.save(s);
      return open(`/resume ${store.root}`);
    }
    case 'open': if (rest.length <= 1) return open(`/open ${resolve(rest[0] ?? '.')}`);
    // falls through: more words make it an idea
    case 'setup': if (cmd === 'setup' && rest.length === 0) return open('/setup');
    // falls through: more words make it an idea
    case undefined: return open(args.join(' ') || undefined);
    case 'demo': if (rest.length === 0) return open('/demo');
    // falls through: "demo ..." with more words is an idea
    default: return open(args.join(' '));
  }

  async function open(first?: string): Promise<number> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Rogue is a conversation, so run it in a terminal. `rogue --help` lists what works without one.');
    const ui = new Controller((o.mode as Mode | undefined) ?? 'auto', new PromptHistory());
    let github: Promise<GitHub> | undefined;
    const shell = new Shell(ui, { budgetUsd: budget ?? 10, model: o.model, dir: o.dir, source: () => (github ??= GitHub.connect()), findUpdate, cwd: process.cwd() });
    const onResized = watchResize(process.stdout);
    const app = render(<App c={ui} onQuit={() => void shell.quit()} onResized={onResized} {...look()} />, { exitOnCtrlC: false });
    const left = new Promise<void>((r) => { shell.onQuit = r; });
    void shell.run(first);
    if (!process.env.ROGUE_NO_UPDATE_CHECK) void shell.lookForUpdate();
    await left;
    app.unmount();
    if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
    // After an update, run the new version in this same terminal and leave when it does.
    if (shell.restart) return spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, ...shell.restart], { stdio: 'inherit' }).status ?? 1;
    return 0;
  }
}

const look = () => ({ columns: process.stdout.columns || 80, color: process.stdout.hasColors?.(256) ?? false });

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
  const config = new Settings().config();
  const checks: [boolean, string, string][] = [
    [Number(process.versions.node.split('.')[0]) >= 22, `Node ${process.versions.node}`, 'Install Node 22 or later'],
    [config !== null || !!process.env.ANTHROPIC_API_KEY, config ? describe(config) : 'ANTHROPIC_API_KEY is set', 'No model is set up. Run `rogue setup`'],
    [docker === null, 'Docker is running', `${docker}: needed for the build step`],
    [(await GitHub.connect()).signedIn, 'GitHub sign-in found', 'Run `gh auth login` for higher search limits (optional)'],
  ];
  for (const [ok, good, bad] of checks) console.log(ok ? `✓ ${good}` : `✗ ${bad}`);
  return checks.slice(0, 3).every(([ok]) => ok) ? 0 : 1;
}

main().then((code) => process.exit(code), (e: Error) => { console.error(clean(e.message)); process.exit(1); });
