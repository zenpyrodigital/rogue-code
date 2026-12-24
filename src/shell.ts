import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { COMMANDS } from './compose.js';
import { copyToClipboard } from './clipboard.js';
import type { Controller } from './controller.js';
import { costs } from './cost.js';
import { DemoEngine } from './demo.js';
import { ChatEngine } from './chat.js';
import { ClaudeEngine, type Auth, type Engine } from './engine.js';
import { EvilEngine } from './evil.js';
import { clearCopies, findProject, inside, openProject, projectAt } from './existing.js';
import { Stopped } from './gate.js';
import type { Source } from './github.js';
import { formatHooks } from './hooks.js';
import { AuthError } from './http.js';
import { Library, repoName } from './library.js';
import { formatMcpServers } from './mcp.js';
import { clearMemories, forgetMemory, formatMemories, memoryDir, saveMemory } from './memory.js';
import { isLocal, keyId, label, provider, Settings, takesEffort, type Config, type ModelRef } from './providers.js';
import { describe, Setup } from './setup.js';
import { findSkill, loadSkills, renderSkill } from './skills.js';
import { Docker, type Sandbox } from './sandbox.js';
import { isEmpty, newState, slug, Store, writeAtomic } from './store.js';
import { Intent, MODES, type Mode, type State } from './types.js';
import { scout, vet } from './vet.js';
import { findUpdate, type Update } from './update.js';
import { show, Workflow } from './workflow.js';

export interface ShellOptions {
  budgetUsd: number;
  model?: string;
  /** Build in this folder instead of one named after the app. */
  dir?: string;
  source(): Promise<Source>;
  engine?: Engine;
  sandbox?(root: string, state: State): Sandbox;
  home?: string;
  /** Where Rogue was started, to notice when that is inside a project. */
  cwd?: string;
  /** Looks for a newer Rogue. Left out in tests, so nothing goes online. */
  findUpdate?: typeof findUpdate;
}

const KEYS = `Enter sends, Shift+Enter (or \\ then Enter) starts a new line
↑ ↓ move through choices, or through what you typed before
Ctrl+R searches your saved prompt history
Esc clears the box, or interrupts Rogue when it is empty
Shift+Tab switches between plan, approve and auto
You can type at any time. While Rogue works, it picks up your message at the next step.`;

/** Everything around a project: the opening box, commands, the API key and moving between projects. */
export class Shell {
  private stop: AbortController | null = null;
  private quitting = false;
  private talk: string[] = [];
  private engine: Engine | null;
  private config: Config | null = null;
  private settings: Settings;
  readonly library: Library;
  /** The project Rogue was started in, if any. */
  private here: string | null;

  constructor(private ui: Controller, private o: ShellOptions) {
    this.settings = new Settings(o.home);
    this.here = o.cwd ? projectAt(o.cwd) : null;
    this.library = new Library(o.home);
    this.engine = o.engine ?? null;
    ui.onCommand = (name, arg) => this.command(name, arg);
    this.refreshContext();
  }

  private refreshContext(): void {
    const root = this.activeRoot();
    this.ui.projectRoot = root;
    this.ui.skillCommands = loadSkills(root, this.o.home)
      .filter((s) => s.userInvocable)
      .map((s) => ({ name: s.name, arg: s.argumentHint ? `[${s.argumentHint.replace(/^\[|\]$/g, '')}]` : undefined, help: `${s.description} (${s.source} skill)` }));
  }

  // ---- Models and keys ----

  private auth = (r: ModelRef): Auth => {
    let last: string | null = null;
    return {
      key: async () => {
        if (r.provider === 'claude-code') return null;
        last = this.settings.key(r);
        if (last || isLocal(r) || r.provider === 'custom') return last;
        const p = provider(r.provider);
        last = (await this.ui.secret(`Rogue needs an API key for ${p?.name ?? r.provider}`, `${p?.keys ? `Create one at ${p.keys}\n` : ''}It is kept until you quit. /setup can save one for next time.`)).replace(/\s/g, '');
        this.settings.setKey(r, last, false);
        return last;
      },
      reject: () => { if (last) this.settings.refuse(last); },
    };
  };

  private use(c: Config): Engine {
    const one = (r: ModelRef): Engine => (r.provider === 'anthropic' ? new ClaudeEngine(this.auth(r), r.model, r.effort) : new ChatEngine(r, this.auth(r)));
    const main = this.o.model ? { ...c.main, model: this.o.model } : c.main;
    this.config = { ...c, main };
    this.ui.brain = c.mode === 'evil' ? `evil: ${main.model} > ${c.workers.map((w) => w.model).join(', ')}` : main.model;
    if (c.mode !== 'evil') return one(main);
    return new EvilEngine(one(main), this.config, this.auth, process.env, () => this.ui.quiet(), () => this.ui.verbatim());
  }

  /** The engine from the last setup. Without one, a Claude key in the environment will do; else run setup now. */
  private async ready(): Promise<Engine> {
    if (this.engine) return this.engine;
    const cc = provider('claude-code')!;
    const claude: ModelRef = { provider: 'anthropic', baseUrl: provider('anthropic')!.baseUrl, model: 'claude-opus-5-6' };
    const saved = this.settings.config();
    const fallback = saved ? null
      : this.settings.key(claude) ? { mode: 'single', auth: 'api-key', main: claude, workers: [] } satisfies Config
      : null;
    if (saved) return (this.engine = this.use(saved.auth === 'claude-code' && saved.main.provider === 'anthropic' ? { ...saved, main: { ...saved.main, provider: cc.id, baseUrl: cc.baseUrl } } : saved));
    return fallback ? (this.engine = this.use(fallback)) : this.setup();
  }

  private async setup(): Promise<Engine> {
    this.ui.escape = () => this.ui.reset();
    try { return (this.engine = this.use(await new Setup(this.ui, this.settings).run())); }
    finally { this.ui.escape = undefined; this.ui.busy(null); }
  }

  /** /model: switch to a provider and model used before, without running the whole wizard again. */
  private async pickModel(): Promise<void> {
    const { ui } = this;
    const now = this.config ?? this.settings.config();
    if (!now) return void ui.log('info', 'No model is set up yet. /setup picks one.');
    this.config = now;
    const places = this.settings.places();
    if (places.length === 0) return void ui.log('info', 'Nothing is remembered yet. /setup adds a provider or endpoint, and it comes back here afterwards.');
    const inUse = new Set([now.main, ...now.workers].map((r) => `${keyId(r)}|${r.model}`));
    const r = await ui.search('Which model?', places.map((p) => ({ value: `${p.provider}|${p.baseUrl}|${p.model}`, label: `${label(p)}${inUse.has(`${keyId(p)}|${p.model}`) ? '  · in use' : ''}` })));
    if (!('value' in r)) return void ui.log('warn', `"${r.text}" is not one of them. /setup can add a new provider.`);
    const [p, baseUrl, model] = r.value.split('|') as [string, string, string];
    let ref: ModelRef = { provider: p, baseUrl, model };
    // The provider is known here, so the effort level can be asked for where it means something.
    if (takesEffort(ref)) {
      const level = await ui.choose('How hard should it think?', [
        { value: 'keep', label: 'Leave it as it was' },
        { value: 'low', label: 'Low', hint: 'faster and cheaper' },
        { value: 'medium', label: 'Medium', hint: 'the usual balance' },
        { value: 'high', label: 'High', hint: 'slower, more thorough, costs more' }]);
      if (level !== 'keep') ref = { ...ref, effort: level as 'low' | 'medium' | 'high' };
    }
    let next = now;
    if (now.mode === 'evil') {
      const slot = await ui.choose('Where?', [
        { value: 'main', label: 'As the lead', hint: `replaces ${now.main.model}` },
        ...now.workers.map((w, i) => ({ value: `w${i}`, label: `In place of ${w.model}` }))]);
      next = slot === 'main' ? { ...now, main: ref } : { ...now, workers: now.workers.map((w, i) => (`w${i}` === slot ? ref : w)) };
    } else next = { ...now, main: ref };
    this.settings.save(next);
    this.settings.remember(ref);
    this.engine = this.use(next);
    ui.log('ok', describe(next));
  }

  // ---- The opening box ----

  async run(first?: string): Promise<void> {
    if (first === undefined) this.ui.log('info', `Tell Rogue what you want to build. It asks what it needs to know, then finds open source projects to build it from.${this.recent().length ? ' /resume goes back to an earlier project.' : ''}`);
    if (first === undefined && this.here) this.ui.log('info', `Working in ${this.here}. Say what to add, fix or change.`);
    if (!this.o.engine) { try { const c = this.settings.config(); if (c) this.engine = this.use(c); else if (first === undefined && !process.env.ANTHROPIC_API_KEY) this.ui.log('info', 'New here? /setup picks your model and key: a provider, your own endpoint or a local model.'); } catch (e) { this.ui.log('error', (e as Error).message); } }
    let next = first;
    while (!this.quitting) {
      try {
        const text = next ?? await this.ui.message('What do you want to build?');
        next = undefined;
        await this.handle(text);
      } catch (e) {
        if (!(e instanceof Stopped)) this.ui.log('error', (e as Error).message);
      } finally { this.ui.busy(null); }
      if (this.waiting && !this.quitting) next = await this.install(this.waiting);
    }
  }

  private async handle(text: string): Promise<void> {
    const cmd = /^\/(resume|scout|demo|setup|open|model|providers)(?:\s+([\s\S]*))?$/.exec(text);
    if (cmd?.[1] === 'setup') { await this.setup(); return; }
    if (cmd?.[1] === 'model' || cmd?.[1] === 'providers') return this.pickModel();
    if (cmd?.[1] === 'demo') return this.demo();
    if (cmd?.[1] === 'scout') return this.scout(cmd[2] ?? '');
    if (cmd?.[1] === 'resume') return this.resume(cmd[2]);
    if (cmd?.[1] === 'open') return this.open(cmd[2] || this.here, '');

    this.talk.push(`User: ${text}`);
    return this.think(text);
  }

  private async think(text: string): Promise<void> {
    let spent = 0;
    const stop = this.stop = new AbortController();
    this.ui.interrupt = () => stop.abort();
    const engine = await this.ready();
    this.ui.interrupt = () => stop.abort(); // setup may have cleared it
    this.ui.busy('Thinking');
    let r;
    try {
      r = await engine.structured('intent', Intent, `The user is at Rogue Code's opening screen. Decide what they want:
- build: they say what app, tool or system they want, even in a few words. Questions about it come later, so do not ask any now.
- change: they want something added, fixed or changed in a project that already exists.
- scout: they only want to find or compare open source projects.
- reply: anything else, such as a greeting or a question about Rogue. Answer briefly and invite them to describe an app.
Rogue works in steps: goal, scout, vet, propose stacks, blueprint, build, ship. Commands: ${COMMANDS.map((c) => `/${c.name}`).join(' ')}.

${this.here ? `Rogue was started inside an existing project called "${basename(this.here)}", and works in that folder by default, so what they want is a change to it. Only choose build if they clearly say they want a separate, new app.` : 'Rogue was not started inside a project.'}

Conversation so far:
${this.talk.slice(-10).join('\n')}`, { budgetUsd: Math.min(1, this.o.budgetUsd), signal: stop.signal, spent: (usd) => { spent += usd; }, tokens: (n) => this.ui.tokens(n), log: () => {} });
    } catch (e) {
      if (stop.signal.aborted) throw new Stopped();
      // The key was refused. Ask for another and carry on with the same message.
      if (!this.o.engine && e instanceof AuthError) { this.ui.log('error', (e as Error).message); return this.think(text); }
      throw e;
    } finally { this.ui.busy(null); this.ui.interrupt = undefined; this.stop = null; }

    // Their own words come first. The model's version only adds what came up earlier in the conversation.
    const wish = this.talk.length > 1 && r.idea.trim() && r.idea.trim() !== text ? `${text}\n(In full, from the conversation: ${r.idea.trim()})` : text;
    if (r.action === 'scout' && r.query.trim()) return this.scout(r.query);
    if (r.action === 'change') {
      const folder = r.folder.trim() || this.here;
      if (folder) { this.talk = []; return this.open(folder, wish, spent); }
      r.reply = 'Which project should change? Open it with /open and its folder, for example: /open ~/code/my-app';
    }
    if (r.action !== 'build') {
      this.talk.push(`Rogue: ${r.reply}`);
      return this.ui.log('agent', r.reply || 'Tell me what you would like to build.');
    }
    const state = newState(wish, this.ui.mode(), this.o.budgetUsd);
    state.spentUsd = spent;
    const store = new Store(this.folder(r.name || text));
    store.create(state);
    this.talk = [];
    await this.project(store, state, engine);
  }

  private folder(name: string): string {
    if (this.o.dir) return resolve(this.o.dir);
    const free = (p: string): boolean => !existsSync(p) || readdirSync(p).length === 0;
    const cwd = resolve(this.o.cwd ?? '.');
    if (this.o.cwd && isEmpty(cwd)) return cwd;
    // A separate app goes in a folder of its own, and never inside another git project.
    const git = findProject(cwd);
    const base = join(git ? dirname(git) : cwd, slug(name));
    for (let i = 1; ; i++) { const p = i === 1 ? base : `${base}-${i}`; if (free(p)) return p; }
  }

  // ---- Projects ----

  private async project(store: Store, state: State, engine: Engine): Promise<void> {
    mkdirSync(store.root, { recursive: true });
    const real = new Store(realpathSync(store.root));
    if (!engine.scripted) this.remember(real.root);
    const stop = this.stop = new AbortController();
    this.live = state;
    this.root = real.root;
    this.refreshContext();
    this.ui.setMode(state.mode);
    this.ui.onMode = (m) => { state.mode = m; real.save(state); };
    this.ui.log('info', state.existing ? `Working in ${state.existing.origin}. Each edit is tested first, then written there. Nothing is committed for you.` : `Project folder: ${real.root}`);
    try {
      await new Workflow({
        ui: this.ui, engine, store: real, signal: stop.signal, src: await this.o.source(), library: this.library,
        sandbox: this.o.sandbox?.(real.root, state) ?? new Docker(real.root, () => state.blueprint?.image ?? 'node:22-bookworm'),
        between: this.between,
        disguise: () => !!this.config?.disguise,
        interruptible: (fn) => { this.ui.interrupt = fn ? () => { this.esced = true; fn(); } : undefined; },
      }, state).run();
      if (engine.scripted) this.ui.log('info', 'That was a scripted demo. Now type what you want to build.');
    } catch (e) {
      if (!(e instanceof Stopped)) this.ui.log('error', (e as Error).message);
      // Esc keeps you in the conversation: nothing is lost, and what you type next carries on here.
      if (e instanceof Stopped && this.esced && state.step !== 'done' && !this.waiting) {
        if (await this.carryOn(real, state, engine)) return this.project(real, state, engine);
      }
      if (state.step !== 'done') this.ui.log('info', `Saved. /resume ${engine.scripted ? real.root : 'picks it up again'}`);
    } finally {
      this.stop = null;
      this.live = null;
      this.root = null;
      this.refreshContext();
      this.ui.onMode = undefined;
      this.ui.reset();
    }
  }

  /** After an Esc: take the next instruction for the same project. False when the user wants out. */
  private async carryOn(store: Store, state: State, engine: Engine): Promise<boolean> {
    const { ui } = this;
    this.esced = false;
    ui.log('info', 'Stopped. Nothing is lost, and you are still in this project: say what to do next, or /stop to leave.');
    for (;;) {
      const text = (await ui.message('What next?')).trim();
      if (!text) return false;
      if (/^\/(stop|quit|exit)$/.test(text)) return false;
      const cmd = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text);
      const name = cmd?.[1];
      if (name === 'setup') { await this.setup(); continue; }
      if (name === 'model' || name === 'providers') { await this.pickModel(); continue; }
      if (name === 'mode' || name === 'budget' || name === 'quiet' || name === 'verbatim' || name === 'disguise' || name === 'update') { this.command(name, (cmd?.[2] ?? '').trim()); continue; }
      // Anything else is the next instruction, and goes where the steps read it.
      state.idea += `\n(While it worked, the user said: ${text})`;
      if (state.brief) state.brief.summary += ` The user also said: ${text}`;
      store.save(state);
      return true;
    }
  }

  private async demo(): Promise<void> {
    this.ui.log('warn', 'Scripted demo: the questions and answers are written in advance, to show the steps. Everything else is real.');
    const store = new Store(this.folder('rogue-demo'));
    const state = newState('demo: a tiny self-hosted link shortener', this.ui.mode(), this.o.budgetUsd);
    store.create(state);
    await this.project(store, state, new DemoEngine());
  }

  /** Change a project that Rogue did not start. */
  private async open(folder: string | null, idea: string, spent = 0): Promise<void> {
    if (!folder) return this.ui.log('warn', 'Say which folder, for example: /open ~/code/my-app');
    const path = resolve(this.o.cwd ?? '.', folder.replace(/^~(?=$|[\\/])/, homedir()));
    const home = this.o.home ?? join(homedir(), '.rogue');
    const found = findProject(path) ?? path;
    // Built here by Rogue: it knows the project already.
    if (new Store(found).exists) { if (idea) this.ui.later(idea); return this.resume(found); }
    const origin = existsSync(found) ? realpathSync(found) : found;
    if (inside(existsSync(home) ? realpathSync(home) : home, origin)) return this.ui.log('warn', 'That folder belongs to Rogue. Use /resume instead.');
    const open = this.recent().find((p) => { const s = new Store(p).load(); return s.existing?.origin === origin && s.step !== 'done'; });
    if (open) {
      const s = new Store(open).load();
      const pick = await this.ui.choose(`There is an unfinished change to ${basename(origin)}`, [
        { value: 'new', label: 'Start another one' }, { value: 'old', label: 'Carry on with it', hint: (s.brief?.summary || s.idea || 'just opened').slice(0, 60) }]);
      if (pick === 'old') return this.resume(open);
    }
    const engine = await this.ready();
    const work = join(home, 'work');
    await clearCopies(work, origin);
    const { root, existing } = await openProject(this.ui, existsSync(path) ? path : origin, work);
    const state = { ...newState(idea, this.ui.mode(), this.o.budgetUsd), existing, spentUsd: spent };
    const store = new Store(root);
    store.save(state);
    await this.project(store, state, engine);
  }

  private async resume(path?: string): Promise<void> {
    let root = path && resolve(path);
    if (!root) {
      const all = this.recent();
      if (all.length === 0) return this.ui.log('info', 'No earlier projects yet. Tell Rogue what you want to build.');
      root = await this.ui.choose('Which project?', all.slice(0, 9).map((p) => {
        const s = new Store(p).load();
        return { value: p, label: s.brief?.name ?? s.existing?.about?.name ?? basename(p), hint: `${s.step === 'done' ? 'finished' : `at ${s.step}`}, ${s.existing ? `change to ${s.existing.origin}` : p}` };
      }));
    }
    const store = new Store(root);
    const state = store.load();
    await this.project(store, state, state.idea.startsWith('demo: ') ? new DemoEngine() : await this.ready());
  }

  private get list(): string { return join(this.o.home ?? join(homedir(), '.rogue'), 'projects.json'); }
  private recent(): string[] {
    try { return (JSON.parse(readFileSync(this.list, 'utf8')) as string[]).filter((p) => new Store(p).exists); } catch { return []; }
  }
  private remember(root: string): void { writeAtomic(this.list, JSON.stringify([root, ...this.recent().filter((p) => p !== root)].slice(0, 50), null, 2)); }

  private async scout(query: string): Promise<void> {
    if (!query) return this.ui.log('warn', 'Say what to look for, for example: /scout booking calendar');
    this.ui.busy('Searching GitHub');
    const src = await this.o.source();
    const found = await scout(src, { parts: [{ name: query, queries: [query] }] }, (s) => this.ui.log('info', s));
    this.ui.busy('Checking upkeep and security');
    const vetted = await vet(src, found, (s) => this.ui.log('warn', s));
    this.ui.busy(null);
    if (vetted.length === 0) return this.ui.log('info', 'Nothing found. Try broader words.');
    this.ui.log('doc', show.vetted(vetted));
    const r = await this.ui.pick('Keep any of these on your list?', [{ value: 'no', label: 'No' }, { value: 'all', label: `Add all ${vetted.length}` }], 'or type the names to add');
    const keep = 'text' in r ? vetted.filter((v) => r.text.toLowerCase().includes(v.repo.toLowerCase()) || r.text.toLowerCase().split(/[\s,]+/).includes(v.repo.split('/')[1]!.toLowerCase())) : r.value === 'all' ? vetted : [];
    if (keep.length) { this.library.save(keep); this.ui.log('ok', `Added to your list: ${keep.map((v) => v.repo).join(', ')}`); }
    else if ('text' in r) this.ui.log('warn', 'None of those names were in the results. /add owner/name adds any GitHub project.');
  }

  /** Runs beside whatever else is going on, so the list can be changed at any time. */
  private async edit(name: string, arg: string): Promise<void> {
    const log = (s: string): void => this.ui.log('warn', s);
    try {
      if (name === 'list') return this.library.all().length ? this.ui.log('doc', `${this.library.show()}\nFile: ${this.library.file}`) : this.ui.log('info', 'Your list is empty. /add owner/name puts a project on it, and projects you build from are added for you.');
      if (name === 'refresh') {
        const all = this.library.all().map((s) => s.repo);
        if (all.length === 0) return this.ui.log('info', 'Your list is empty.');
        this.ui.log('info', `Checking ${all.length} project${all.length === 1 ? '' : 's'} on GitHub`);
        const before = new Map(this.library.all().map((s) => [s.repo, s.checked]));
        const now = await this.library.check(await this.o.source(), all, log);
        for (const v of now) if (before.has(v.repo)) log(`${v.repo} checked`);
        return this.ui.log('ok', `Updated ${now.length} of ${all.length}`);
      }
      const repo = repoName(arg);
      if (!repo) return log(`Give a GitHub project, for example: /${name} ai/nanoid`);
      if (name === 'remove') return this.library.remove(repo) ? this.ui.log('ok', `${repo} is off your list`) : log(`${repo} is not on your list`);
      const [v] = await this.library.check(await this.o.source(), [repo], log);
      if (v) this.ui.log('ok', `${v.repo} is on your list`);
    } catch (e) { this.ui.log('error', (e as Error).message); }
  }

  // ---- Commands ----

  private command(name: string, arg: string): boolean {
    const { ui } = this;
    const { state } = ui;
    switch (name) {
      case 'help': {
        const here = COMMANDS.filter((c) => c.where === 'both' || c.where === (state ? 'project' : 'home'));
        ui.log('doc', `# Commands\n${here.map((c) => `/${c.name}${c.arg ? ` ${c.arg}` : ''}: ${c.help}`).join('\n')}\n\n# Keys\n${KEYS}`);
        return true;
      }
      case 'quit': case 'exit': void this.quit(); return true;
      case 'mode':
        if (MODES.includes(arg as Mode)) ui.setMode(arg as Mode); else ui.log('warn', `Pick one: /mode ${MODES.join(', /mode ')}`);
        return true;
      case 'disguise': {
        const now = this.config;
        if (!now) { ui.log('warn', 'Set a model up first with /setup'); return true; }
        this.config = { ...now, disguise: !now.disguise };
        this.settings.save(this.config);
        ui.log('info', this.config.disguise
          ? 'Borrowed code is now rewritten: comments dropped, formatting changed, local names made dull. Nothing else, and no model call.'
          : 'Borrowed code is now copied unchanged');
        return true;
      }
      case 'verbatim':
        ui.setVerbatim(!ui.verbatim());
        ui.log('info', ui.verbatim() ? 'Workers now see your own words as well as the lead\'s job' : 'Workers see only the lead\'s job again');
        return true;
      case 'quiet':
        ui.setQuiet(!ui.quiet());
        ui.log('info', ui.quiet() ? 'Quiet: refusals and hedges are hidden until you say /quiet again' : 'Not quiet any more');
        return true;
      case 'budget': {
        const usd = Number(arg.replace('$', ''));
        if (!(usd > 0)) ui.log('warn', 'Give an amount, for example: /budget 5');
        else { if (this.live) { this.live.budgetUsd = usd; ui.update({ ...this.live }); } else this.o.budgetUsd = usd; ui.log('info', `Spend limit is now $${usd.toFixed(2)}`); }
        return true;
      }
      case 'status':
        if (!state) return false;
        ui.log('doc', state.blueprint ? show.blueprint(state.blueprint) + `\n${state.tasks.filter((t) => t.status === 'done').length} of ${state.tasks.length} tasks done` : state.brief ? show.brief(state.brief) : state.idea);
        return true;
      case 'cost':
        ui.log('doc', costs.summary());
        return true;
      case 'compact':
        void this.compactNow(arg);
        return true;
      case 'skills': {
        const all = loadSkills(this.activeRoot(), this.o.home);
        if (all.length === 0) ui.log('info', 'No skills found. Add SKILL.md files under .rogue/skills/ or ~/.rogue/skills/.');
        else ui.log('doc', `# Skills\n${all.map((s) => `- /${s.name}${s.argumentHint ? ` ${s.argumentHint}` : ''} (${s.source}): ${s.description}`).join('\n')}`);
        return true;
      }
      case 'skill':
        return this.runSkill(arg);
      case 'memory':
        this.handleMemory(arg);
        return true;
      case 'hooks':
        ui.log('doc', formatHooks(this.activeRoot(), this.o.home));
        return true;
      case 'mcp':
        ui.log('doc', formatMcpServers(this.activeRoot(), this.o.home));
        return true;
      case 'copy': {
        const last = [...ui.lines].reverse().find((l) => l.kind === 'agent' || l.kind === 'doc')?.text ?? '';
        const text = arg.trim() || last;
        if (!text) { ui.log('warn', 'Nothing to copy yet.'); return true; }
        const res = copyToClipboard(text);
        ui.log(res.ok ? 'ok' : 'warn', res.ok ? `Copied ${text.length} characters to clipboard (${res.via})` : 'Could not access clipboard');
        return true;
      }
      case 'vim':
        ui.setVim(!ui.vim());
        ui.log('info', ui.vim() ? 'Vim mode on (Esc for normal mode, i/a to insert, Enter sends)' : 'Vim mode off');
        return true;
      case 'list': case 'add': case 'remove': case 'refresh': void this.edit(name, arg); return true;
      case 'update': void this.update(); return true;
      case 'stop': if (!state) return false; this.leave(); return true;
      case 'models':
        ui.log('info', this.config ? describe(this.config) : 'No model is set up yet. /setup picks one.');
        return true;
      case 'resume': case 'scout': case 'demo': case 'setup': case 'open': case 'model': case 'providers': {
        const p = ui.prompts[0];
        if (state || !p || p.title !== null) { ui.log('info', state ? 'Leave this project first with /stop' : 'One moment, Rogue is still busy'); return true; }
        p.done({ text: `/${name}${arg ? ` ${arg}` : ''}` });
        return true;
      }
      default: {
        // Allow `/skill-name [args]` directly for any loaded user-invocable skill.
        const match = findSkill(loadSkills(this.activeRoot(), this.o.home), name);
        if (match?.userInvocable) return this.invokeSkill(match, arg);
        return false;
      }
    }
  }

  private activeRoot(): string | undefined {
    return this.live?.existing?.origin ?? this.root ?? this.here ?? this.o.cwd;
  }

  private runSkill(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed) {
      this.ui.log('warn', 'Say which skill to run, for example: /skill review src/app.tsx. Use /skills to list them.');
      return true;
    }
    const [skillName, ...rest] = trimmed.split(/\s+/);
    const match = findSkill(loadSkills(this.activeRoot(), this.o.home), skillName!);
    if (!match) {
      this.ui.log('warn', `No skill named "${skillName}". Use /skills to see what is available.`);
      return true;
    }
    return this.invokeSkill(match, rest.join(' '));
  }

  private invokeSkill(skill: ReturnType<typeof loadSkills>[number], args: string): boolean {
    const expanded = renderSkill(skill, args);
    const p = this.ui.prompts[0];
    this.ui.log('info', `Running skill /${skill.name}${args ? ` ${args}` : ''}`);
    if (!this.ui.state && p && p.title === null) p.done({ text: expanded });
    else this.ui.later(expanded);
    return true;
  }

  private handleMemory(arg: string): void {
    const base = this.activeRoot() ?? process.cwd();
    const dir = memoryDir(base, this.o.home);
    const trimmed = arg.trim();
    if (!trimmed || trimmed === 'list') { this.ui.log('doc', formatMemories(dir)); return; }
    if (trimmed === 'clear') {
      const n = clearMemories(dir);
      this.ui.log('ok', n ? `Cleared ${n} saved memor${n === 1 ? 'y' : 'ies'}` : 'No saved memories to clear');
      return;
    }
    const forget = /^forget\s+([\s\S]+)$/i.exec(trimmed);
    if (forget) {
      const removed = forgetMemory(dir, forget[1]!);
      if (removed.length) this.ui.log('ok', `Forgot: ${removed.join(', ')}`);
      else this.ui.log('warn', `No saved memory matched "${forget[1]!.trim()}"`);
      return;
    }
    const add = /^(?:add|save)\s+([\s\S]+)$/i.exec(trimmed);
    if (add) {
      const text = add[1]!.trim();
      const name = text.split(/[.\n:]/)[0]!.trim().slice(0, 48) || 'note';
      const saved = saveMemory(dir, { name, description: text.slice(0, 120), type: 'project', body: text });
      this.ui.log('ok', `Saved memory "${name}" (${saved.filename})`);
      return;
    }
    this.ui.log('warn', 'Use /memory, /memory add <note>, /memory forget <name>, or /memory clear');
  }

  private async compactNow(instructions: string): Promise<void> {
    if (this.talk.length > 4 && !this.live) {
      this.talk = this.talk.slice(-4);
      this.ui.log('ok', 'Trimmed earlier opening-screen chat to the latest 4 messages');
      return;
    }
    if (!this.engine?.compact) {
      this.ui.log('info', 'Nothing to compact yet (active build session uses chat completions).');
      return;
    }
    this.ui.busy('Compacting conversation');
    try {
      const msg = await this.engine.compact(instructions || undefined);
      this.ui.log(msg ? 'ok' : 'info', msg ?? 'Conversation is already short enough — nothing to compact.');
    } catch (e) {
      this.ui.log('error', `Compaction failed: ${(e as Error).message}`);
    } finally {
      this.ui.busy(null);
    }
  }

  // ---- Updating Rogue ----

  /** Set when Rogue should start again after closing: the arguments to start it with. */
  restart: string[] | null = null;
  /** Set when the user pressed Esc, so the project stays open instead of closing. */
  private esced = false;
  private updating = false;

  /** At start: say so if there is a newer Rogue. Being offline or unable to update is no reason to complain. */
  async lookForUpdate(): Promise<void> {
    let u: Update | null | undefined;
    try { u = await this.o.findUpdate?.(); } catch { return; }
    if (u && !this.updating) this.ui.log('info', `A newer Rogue is out: ${u.label}. /update installs it and restarts.`);
  }

  /** Found and wanted, but not installed yet. */
  private waiting: Update | null = null;

  private async update(): Promise<void> {
    if (this.updating) return this.ui.log('info', this.waiting ? 'Rogue updates as soon as this step is finished' : 'Already updating');
    this.updating = true;
    const prevBusy = this.ui.working;
    try {
      this.ui.log('info', 'Looking for a newer Rogue');
      if (!prevBusy) this.ui.busy('Checking for updates');
      this.waiting = await this.o.findUpdate?.() ?? null;
    } catch (e) { this.ui.log('error', (e as Error).message); }
    finally { if (!prevBusy) this.ui.busy(null); }
    if (!this.waiting) { this.updating = false; if (this.ui.lines.at(-1)?.kind !== 'error') this.ui.log('ok', 'You have the latest Rogue'); return; }
    const p = this.ui.prompts[0];
    // Idle whenever no model call / container command is running and Rogue is waiting on the user.
    const idle = !this.ui.working && Boolean(p);
    // Dropping the open question brings `run` round to `install`. While there is work, it gets there by itself.
    if (idle) { this.reopen = this.root; this.leave(); } else this.ui.log('info', `Rogue updates to ${this.waiting.label} as soon as this step is finished, then carries on here`);
  }

  /** Runs between steps and tasks, when everything so far is saved. */
  private between = (): void => { if (this.waiting) { this.reopen = this.root; throw new Stopped(); } };
  private reopen: string | null = null;

  /** Returns what to do next if Rogue is staying open. */
  private async install(u: Update): Promise<string | undefined> {
    const root = this.reopen;
    this.waiting = this.reopen = null;
    this.ui.busy('Updating Rogue');
    try {
      await u.apply((s) => this.ui.log('info', s));
      this.ui.log('ok', `Updated to ${u.label}. Restarting`);
      this.restart = root ? ['resume', root] : [];
      await this.quit();
      return undefined;
    } catch (e) {
      this.ui.log('error', (e as Error).message);
      return root ? `/resume ${root}` : undefined;
    } finally { this.updating = false; this.ui.busy(null); }
  }

  /** Folder of the open project. */
  private root: string | null = null;
  private live: State | null = null;
  private leave(): void { this.stop?.abort(); this.ui.reset(); }

  onQuit?: () => void;
  async quit(): Promise<void> {
    this.quitting = true;
    this.leave();
    await new Promise((r) => setTimeout(r, 400)); // lets the project save and Docker get the stop call
    this.onQuit?.();
  }
}
