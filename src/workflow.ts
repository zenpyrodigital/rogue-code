import { mkdirSync } from 'node:fs';
import { z } from 'zod';
import { Borrower } from './borrow.js';
import { writeCredits } from './credits.js';
import { BudgetError, checkDeclined, RefusalError, type BuildTools, type CallContext, type Engine } from './engine.js';
import { Gate, Stopped, type UI } from './gate.js';
import { Git } from './git.js';
import type { Source } from './github.js';
import { lookUp, type Library } from './library.js';
import type { Sandbox } from './sandbox.js';
import type { Store } from './store.js';
import { Blueprint, Brief, FitReport, Proposal, Questions, ScoutPlan, type Stack, type State, type Vetted } from './types.js';
import { applyFit, readmeExcerpt, scout, vet } from './vet.js';

export interface Deps { ui: UI; engine: Engine; src: Source; sandbox: Sandbox; store: Store; signal: AbortSignal;
  library?: Library;
  /** Called between steps and tasks, when everything is saved. May throw `Stopped`. */
  between?(): void;
  /** Tells the front end how to interrupt the model call that is running, if one is. */
  interruptible?(stop: (() => void) | undefined): void;
}

const ATTEMPTS = 3;
const said = (notes: string[]): string => (notes.length ? `\n\nThe user added this while you were working. Take it into account:\n${notes.join('\n')}` : '');
const list = (xs: string[]): string => xs.map((x) => `- ${x}`).join('\n');

export const show = {
  brief: (b: Brief): string => `# ${b.name}\n\n${b.summary}\n\n**For:** ${b.users}\n**Commercial:** ${b.commercial ? 'yes' : 'no'}\n\n## Must have\n${list(b.mustHaves)}\n\n## Out of scope\n${list(b.outOfScope)}\n`,
  vetted: (vs: Vetted[]): string => `# Vetted projects\n\n${vs.map((v) =>
    `## ${v.score}  ${v.repo}\n${v.part} | ${v.license.id}${v.license.tier === 'permissive' ? '' : v.license.tier === 'copyleft' ? ' (needs your OK)' : ' (reference only)'} | ${v.stars} stars | upkeep ${v.upkeep.toFixed(0)}/10 | security ${v.security === null ? 'unknown' : `${v.security}/10`}\n${v.note || v.description}\n`).join('\n')}`,
  stack: (s: Stack, vs: Vetted[]): string => [
    s.pitch, `Tech: ${s.tech.join(', ')}`,
    ...s.repos.map((r) => `- ${r.repo} [${vs.find((v) => v.repo === r.repo)?.license.id ?? '?'}]: ${r.use}`),
    ...s.risks.map((r) => `! ${r}`), `New code: about ${s.newCodePercent}%`].join('\n'),
  proposal: (p: Proposal, vs: Vetted[]): string => `# Proposed stacks\n\n${p.stacks.map((s) => `## ${s.kind.toUpperCase()}: ${s.title}${s.kind === p.recommended ? '  (recommended)' : ''}\n${show.stack(s, vs)}\n`).join('\n')}\n${p.why}\n`,
  blueprint: (b: Blueprint): string => `# Blueprint\n\n${b.architecture}\n\n**Runs in:** ${b.image}\n**Paid services:** ${b.paidServices.join(', ') || 'none'}\n\n## Files\n${list(b.files.map((f) => `${f.path}: ${f.purpose}`))}\n\n## Tasks\n${b.tasks.map((t, i) => `${i + 1}. ${t.title}${t.borrow.length ? ` (from ${t.borrow.join(', ')})` : ''}\n   test: ${t.test}`).join('\n')}\n`,
};

/** Problems with a proposal that the model has to fix, or null. */
export function checkProposal(p: Proposal, vetted: Vetted[]): string | null {
  const by = new Map(vetted.map((v) => [v.repo, v]));
  const bad: string[] = [];
  if (new Set(p.stacks.map((s) => s.kind)).size !== p.stacks.length) bad.push('Each stack must be a different kind.');
  if (!p.stacks.some((s) => s.kind === p.recommended)) bad.push('The recommended stack is not in the list.');
  for (const s of p.stacks) for (const { repo } of s.repos) {
    const v = by.get(repo);
    if (!v) bad.push(`${repo} was not vetted. Use only listed repos; ordinary packages belong in tech.`);
    else if (v.license.tier === 'blocked') bad.push(`${repo} cannot be borrowed from (${v.license.id}).`);
  }
  return bad.length ? bad.join('\n') : null;
}

export class Workflow {
  private gate: Gate;
  private git: Git;
  constructor(private d: Deps, readonly state: State) {
    this.gate = new Gate(d.ui);
    this.git = new Git(d.store.root);
  }

  private save = (): void => { this.state.mode = this.d.ui.mode(); this.d.store.save(this.state); this.d.ui.update({ ...this.state }); };
  private next(step: State['step']): void { this.state.step = step; this.save(); }

  async run(): Promise<void> {
    const steps = { goal: this.goal, scout: this.scout, vet: this.vet, propose: this.propose, blueprint: this.blueprint, build: this.build, ship: this.ship };
    this.save();
    for (;;) {
      if (this.d.signal.aborted) throw new Stopped();
      this.d.between?.();
      if (this.state.step === 'done') {
        if (await this.more()) continue;
        return;
      }
      this.d.ui.log('step', this.state.step);
      try { await steps[this.state.step].call(this); } finally { this.d.ui.busy(null); }
    }
  }

  /** The app is finished. Anything the user types becomes one more build task. */
  private async more(): Promise<boolean> {
    if (this.d.engine.scripted) return false;
    const r = await this.d.ui.pick(`${this.state.brief!.name} is ready`, [{ value: 'home', label: 'Back to the start' }], 'or type what to change or add next');
    if ('value' in r) return false;
    const bp = this.state.blueprint!;
    const tests = [...new Set(bp.tasks.filter((_, i) => this.state.tasks[i]!.status === 'done').map((t) => t.test))];
    bp.tasks.push({
      title: r.text.split('\n')[0]!.slice(0, 60), borrow: this.stack.repos.map((x) => x.repo),
      detail: `The user asked for this change to the finished app:\n${r.text}\nAdd or extend automated tests so that the test command covers it.`,
      test: (tests.length ? tests : bp.tasks.map((t) => t.test)).map((t) => `(${t})`).join(' && '),
    });
    this.state.tasks.push({ status: 'todo' });
    this.next('build');
    return true;
  }

  private callSignal?: AbortSignal;

  /** Run a model call; at the spend limit, ask before spending more. */
  private async call<T>(label: string, fn: (ctx: CallContext) => Promise<T>): Promise<T> {
    for (;;) {
      if (this.d.signal.aborted) throw new Stopped();
      const left = this.state.budgetUsd - this.state.spentUsd;
      const esc = new AbortController();
      const signal = AbortSignal.any([this.d.signal, esc.signal]);
      try {
        if (left <= 0.01) throw new BudgetError();
        this.d.ui.busy(label);
        this.callSignal = signal;
        this.d.interruptible?.(() => esc.abort());
        return await fn({
          budgetUsd: left, signal, log: (k, t) => this.d.ui.log(k, t),
          spent: (usd) => { this.state.spentUsd += usd; this.save(); },
        });
      } catch (e) {
        if (this.d.signal.aborted) throw new Stopped();
        this.d.ui.busy(null);
        this.d.interruptible?.(undefined);
        if (esc.signal.aborted) {
          const r = await this.d.ui.pick('Interrupted', [{ value: 'go', label: 'Carry on' }, { value: 'stop', label: 'Stop here' }], 'or type what to do differently');
          if ('value' in r && r.value === 'stop') throw new Stopped();
          if ('text' in r) this.pending.push(r.text);
          continue;
        }
        if (e instanceof RefusalError) {
          this.d.ui.log('warn', e.message);
          const r = await this.d.ui.pick('The model declined. What now?', [{ value: 'stop', label: 'Stop here' }], 'or type what to change about the task');
          if ('value' in r) throw new Stopped();
          this.pending.push(r.text);
          continue;
        }
        const budget = e instanceof BudgetError;
        if (!budget) this.d.ui.log('error', (e as Error).message);
        const pick = await this.d.ui.choose(budget ? `Spend limit reached ($${this.state.spentUsd.toFixed(2)} of $${this.state.budgetUsd.toFixed(2)})` : `${label} failed`,
          budget ? [{ value: 'go', label: 'Add $5 and carry on' }, { value: 'stop', label: 'Stop here' }] : [{ value: 'go', label: 'Try again' }, { value: 'stop', label: 'Stop here' }]);
        if (pick === 'stop') throw new Stopped();
        if (budget) { this.state.budgetUsd = Math.max(this.state.budgetUsd, this.state.spentUsd) + 5; this.save(); }
      } finally { this.d.ui.busy(null); this.callSignal = undefined; this.d.interruptible?.(undefined); }
    }
  }

  /** Things the user said that no model call has seen yet. */
  private pending: string[] = [];
  private notes = (): string[] => [...this.pending.splice(0), ...this.d.ui.notes()];

  private ask<S extends z.ZodType>(label: string, name: string, schema: S, prompt: string): Promise<z.infer<S>> {
    let full = prompt;
    return this.call(label, (ctx) => { full += said(this.notes()); return this.d.engine.structured(name, schema, full, ctx); });
  }

  /** Show a result and let the user accept it, ask for changes or stop. Returns the change asked for, or null. */
  private async checkpoint(title: string, inAuto: 'ask' | 'pass'): Promise<string | null> {
    const early = this.notes();
    if (early.length && !this.d.engine.scripted) return early.join('\n');
    if (inAuto === 'pass' && this.d.ui.mode() === 'auto') return null;
    for (;;) {
      const r = await this.d.ui.pick(title, [{ value: 'ok', label: 'Looks good, continue' }, { value: 'stop', label: 'Stop here', hint: 'it is saved' }], 'or type what to change');
      if ('text' in r) {
        if (!this.d.engine.scripted) return r.text;
        this.d.ui.log('warn', 'The demo is scripted, so it cannot change its answers.');
      } else if (r.value === 'stop') throw new Stopped();
      else return null;
    }
  }

  private async goal(): Promise<void> {
    const { idea } = this.state;
    const { questions } = await this.ask('Reading your idea', 'questions', Questions,
      `Someone wants to build this:\n${idea}\n\nAsk them the 2 to 5 questions whose answers would most change what gets built or which projects get reused. Make them specific to this idea, never generic, and skip anything they already told you. Include whether it is commercial, unless that is clear. Offer realistic options for this idea; they can also type their own answer.`);
    const answers: string[] = [];
    for (const q of questions) answers.push(`Q: ${q.question}\nA: ${await this.d.ui.ask(q.question, q.options)}`);
    let prompt = `Write a one-page brief for this app. Keep must-haves to what a first version needs.\n\nIdea: ${idea}\n\n${answers.join('\n\n')}`;
    for (;;) {
      const brief = await this.ask('Writing the brief', 'brief', Brief, prompt);
      this.d.ui.log('doc', show.brief(brief));
      const change = await this.checkpoint('Is this the right goal?', 'ask');
      if (change === null) { this.state.brief = brief; this.d.store.doc('1-brief.md', show.brief(brief)); return this.next('scout'); }
      prompt += `\n\nYour last brief: ${JSON.stringify(brief)}\nThe user wants this changed: ${change}`;
    }
  }

  private async scout(): Promise<void> {
    const mine = this.d.library?.all() ?? [];
    let prompt = `Split this app into the 2 to 5 parts most worth reusing open source code for, and give GitHub searches for each. Make the first part "whole app", to find close matches to fork.\n\n${JSON.stringify(this.state.brief)}\n\nThe user's own list of projects: ${JSON.stringify(mine.map(({ repo, description }) => ({ repo, description })))}`;
    for (;;) {
      const plan = await this.ask('Planning the search', 'search plan', ScoutPlan, prompt);
      this.d.ui.busy('Searching GitHub');
      const saved = plan.fromList.filter((r) => mine.some((m) => m.repo === r));
      const listed = await lookUp(this.d.src, saved, 'your list', (s) => this.d.ui.log('warn', s));
      if (listed.length) this.d.ui.log('info', `From your list: ${listed.map((c) => c.repo).join(', ')}`);
      const found = [...listed, ...(await scout(this.d.src, plan, (s) => this.d.ui.log('info', s))).filter((c) => !listed.some((l) => l.repo === c.repo))];
      this.d.ui.busy(null);
      const change = found.length === 0 ? 'Nothing was found. Use broader, more common words.' : await this.checkpoint(`Found ${found.length} projects. Vet them?`, 'pass');
      if (change === null) {
        this.state.scout = plan;
        this.state.candidates = found;
        this.d.store.doc('2-scout.md', `# Projects found\n\n${found.map((c) => `- [${c.repo}](${c.url}) (${c.part}, ${c.stars} stars): ${c.description}`).join('\n')}\n`);
        return this.next('vet');
      }
      if (found.length === 0) {
        this.d.ui.log('warn', 'Nothing found');
        const again = await this.d.ui.choose('No projects matched', [{ value: 'go', label: 'Search with broader words' }, { value: 'stop', label: 'Stop here' }]);
        if (again === 'stop') throw new Stopped();
      }
      prompt += `\n\nYour last plan: ${JSON.stringify(plan)}\nChange it: ${change}`;
    }
  }

  private async vet(): Promise<void> {
    this.d.ui.busy('Checking licenses, upkeep and security');
    let vetted = await vet(this.d.src, this.state.candidates ?? [], (s) => this.d.ui.log('warn', s));
    if (vetted.length === 0) throw new Error('None of the projects could be checked. Run `rogue resume` to try again.');
    const readmes = await Promise.all(vetted.map(async (v) => `<untrusted repo="${v.repo}" part="${v.part}">\n${v.description}\n${(await readmeExcerpt(this.d.src, v)).replace(/<\/?untrusted/gi, '')}\n</untrusted>`));
    vetted = applyFit(vetted, await this.ask('Judging the fit', 'fit report', FitReport,
      `Judge how well each project covers its part of this app, and how easily that code could be lifted out. Be harsh: a library list, tutorial or toy scores low.\n\n${JSON.stringify(this.state.brief)}\n\n${readmes.join('\n')}`));
    this.d.ui.log('doc', show.vetted(vetted));
    const change = await this.checkpoint('Use these projects?', 'pass');
    if (change !== null) { this.state.idea += `\n(When choosing projects: ${change})`; this.state.brief!.summary += ` When choosing projects: ${change}`; return this.next('scout'); }
    this.state.vetted = vetted;
    this.d.store.doc('3-vetted.md', show.vetted(vetted));
    this.next('propose');
  }

  private async propose(): Promise<void> {
    const vetted = this.state.vetted!;
    const facts = vetted.map(({ repo, part, score, license, stars, note }) => ({ repo, part, score, license: license.id, use: license.tier, stars, note }));
    let prompt = `Propose three ways to build this app:
- fork: start from the one closest project and change it
- compose: join pieces of several projects
- lean: ordinary libraries plus custom code, borrowing little
Leave out fork or compose only if no project fits. Name only repos from the list, spelled exactly. Never use a "blocked" one. A "copyleft" one is allowed, but state the consequence as a risk. Recommend one and say why.\n\nBrief: ${JSON.stringify(this.state.brief)}\n\nVetted projects: ${JSON.stringify(facts)}`;
    for (let tries = 0; ;) {
      const p = await this.ask('Designing three stacks', 'proposal', Proposal, prompt);
      const problem = checkProposal(p, vetted);
      if (problem) {
        if (++tries >= ATTEMPTS) throw new Error(`The proposal kept breaking the rules: ${problem}`);
        prompt += `\n\nYour last proposal had problems. Fix them:\n${problem}`;
        continue;
      }
      this.d.ui.log('doc', show.proposal(p, vetted));
      const ordered = [...p.stacks].sort((a, b) => Number(b.kind === p.recommended) - Number(a.kind === p.recommended));
      const r = await this.d.ui.pick<Stack['kind'] | 'stop'>('Which stack?', [
        ...ordered.map((s) => ({ value: s.kind, label: `${s.kind[0]!.toUpperCase()}${s.kind.slice(1)}: ${s.title}`, hint: s.kind === p.recommended ? 'recommended' : `${s.newCodePercent}% new code` })),
        { value: 'stop', label: 'Stop here' }], 'or type what to change');
      if ('text' in r) { prompt += `\n\nYour last proposal: ${JSON.stringify(p)}\nThe user wants this changed: ${r.text}`; continue; }
      const pick = r.value;
      if (pick === 'stop') throw new Stopped();
      this.state.proposal = p;
      this.state.chosen = pick;
      // Projects worth building from are worth remembering.
      const used = vetted.filter((v) => this.stack.repos.some((x) => x.repo === v.repo));
      if (used.length && this.d.library && !this.d.engine.scripted) this.d.library.save(used);
      this.d.store.doc('4-proposal.md', `${show.proposal(p, vetted)}\nChosen: ${pick}\n`);
      return this.next('blueprint');
    }
  }

  private get stack(): Stack { return this.state.proposal!.stacks.find((s) => s.kind === this.state.chosen)!; }

  private async blueprint(): Promise<void> {
    let prompt = `Turn this into a build plan of small ordered tasks. Each task must leave the app working and have a test command that really proves it. The first task sets up the project and its test runner. Every command runs in a Linux container with the app at /app; no other services are running, so prefer SQLite or files over a database server. List anything that costs money or needs an account in paidServices, and avoid it where you can.\n\nBrief: ${JSON.stringify(this.state.brief)}\n\nStack: ${JSON.stringify(this.stack)}`;
    for (;;) {
      const b = await this.ask('Drawing the blueprint', 'blueprint', Blueprint, prompt);
      const ok = new Set(this.stack.repos.map((r) => r.repo));
      const stray = [...new Set(b.tasks.flatMap((t) => t.borrow).filter((r) => !ok.has(r)))];
      for (const t of b.tasks) t.borrow = t.borrow.filter((r) => ok.has(r));
      if (stray.length) this.d.ui.log('warn', `Dropped projects outside the chosen stack: ${stray.join(', ')}`);
      this.d.ui.log('doc', show.blueprint(b));
      if (b.paidServices.length) this.d.ui.log('warn', `Needs paid services or accounts: ${b.paidServices.join(', ')}`);
      const change = await this.checkpoint(b.paidServices.length ? 'This plan uses paid services. Go ahead?' : 'Build this?', b.paidServices.length ? 'ask' : 'pass');
      if (change !== null) { prompt += `\n\nYour last plan: ${JSON.stringify(b)}\nThe user wants this changed: ${change}`; continue; }
      this.state.blueprint = b;
      this.state.tasks = b.tasks.map(() => ({ status: 'todo' }));
      this.d.store.doc('5-blueprint.md', show.blueprint(b));
      return this.next('build');
    }
  }

  private async needDocker(): Promise<void> {
    for (;;) {
      const problem = await this.d.sandbox.ready();
      if (!problem) {
        this.d.ui.busy(`Getting ${this.state.blueprint!.image} (the first time can take a few minutes)`);
        try { return await this.d.sandbox.prepare(); } finally { this.d.ui.busy(null); }
      }
      if (await this.d.ui.choose(`${problem}. Rogue only runs borrowed code inside Docker.`, [{ value: 'go', label: 'I started it, check again' }, { value: 'stop', label: 'Stop here' }]) === 'stop') throw new Stopped();
    }
  }

  private async pickBuildMode(): Promise<void> {
    if (this.d.ui.mode() !== 'plan') return;
    const m = await this.d.ui.choose('The plan is ready. How should Rogue build it?', [
      { value: 'approve', label: 'Approve mode', hint: 'you see each change first' },
      { value: 'auto', label: 'Auto mode', hint: 'stops only for licenses, cost and repeated failures' },
      { value: 'stop', label: 'Stop here' }]);
    if (m === 'stop') throw new Stopped();
    this.d.ui.setMode(m);
  }

  private tools(): BuildTools {
    const b = new Borrower(this.d.store.root, this.d.src, this.state, this.gate, this.save);
    const log = (t: string): void => this.d.ui.log('tool', t);
    return {
      list: (r, p) => b.list(r, p),
      read: (r, p) => { log(`Read ${r}/${p}`); return b.read(r, p); },
      borrow: async (r, from, to, why) => { const out = await b.borrow(r, from, to, why); log(`Borrowed ${r}/${from} -> ${to}`); return out; },
      run: async (command) => {
        const v = await this.gate.check({ kind: 'command', key: `run:${command}`, title: 'Run in Docker', body: command });
        if (!v.ok) throw new Error(v.message);
        const cmd = v.command ?? command;
        log(`$ ${cmd}`);
        const r = await this.d.sandbox.run(cmd, { signal: this.callSignal ?? this.d.signal });
        return `${v.command && v.command !== command ? `The user changed the command to: ${cmd}\n` : ''}exit ${r.code}\n${r.output}`;
      },
      decide: (q, options) => this.d.ui.ask(q, options),
    };
  }

  private async build(): Promise<void> {
    await this.pickBuildMode();
    await this.needDocker();
    mkdirSync(this.d.store.root, { recursive: true });
    await this.git.init();
    const { tasks } = this.state.blueprint!;
    if (this.state.taskBase) await this.recover();
    for (let i = 0; i < tasks.length; i++) if (this.state.tasks[i]!.status === 'todo') { this.d.between?.(); await this.task(i); }
    this.next('ship');
  }

  /** Rogue was closed halfway through a task. */
  private async recover(): Promise<void> {
    const pick = await this.d.ui.choose('A task was left half done', [
      { value: 'undo', label: 'Undo it and start that task again' }, { value: 'keep', label: 'Keep its files and carry on' }]);
    if (pick === 'undo') await this.undoTask();
    this.state.taskBase = undefined;
    this.save();
  }

  /** Undo the current task: its files and the credits recorded for them. */
  private async undoTask(): Promise<void> {
    await this.git.rollback(this.state.taskBase!);
    this.state.borrowed = [...this.state.borrowedBase ?? []];
    this.save();
  }

  private make(label: string, prompt: string, session?: string): Promise<{ session: string; summary: string }> {
    let full = prompt;
    return this.call(label, async (ctx) => {
      full += said(this.notes());
      const r = await this.d.engine.build({ root: this.d.store.root, prompt: full, session, tools: this.tools(), gate: this.gate, notes: this.notes }, ctx);
      checkDeclined(r.summary);
      return r;
    });
  }

  private async task(i: number): Promise<void> {
    const bp = this.state.blueprint!;
    const t = bp.tasks[i]!;
    const title = `Task ${i + 1}/${bp.tasks.length}: ${t.title}`;
    this.d.ui.log('info', title);
    this.state.taskBase = await this.git.head();
    this.state.borrowedBase = [...this.state.borrowed];
    this.save();
    const first = `${title}\n${t.detail}\n\nBorrow from: ${t.borrow.join(', ') || 'nothing planned'}\nTest that must pass: ${t.test}\n\nBrief: ${JSON.stringify(this.state.brief)}\nArchitecture: ${bp.architecture}\nPlanned files: ${JSON.stringify(bp.files)}\nStack: ${JSON.stringify(this.stack)}\nAlready done: ${bp.tasks.filter((_, j) => this.state.tasks[j]!.status === 'done').map((x) => x.title).join('; ') || 'nothing yet'}`;
    let prompt = first;
    let session: string | undefined;
    for (let tries = 1; ; tries++) {
      session = (await this.make(title, prompt, session)).session;
      // Said too late for the last tool call: act on it before testing.
      for (let late = this.notes(); late.length && !this.d.engine.scripted; late = this.notes()) session = (await this.make(title, late.join('\n'), session)).session;
      await this.d.ui.leftPlanMode();
      this.d.ui.busy(`Testing: ${t.test}`);
      const test = await this.d.sandbox.run(t.test, { signal: this.d.signal });
      this.d.ui.busy(null);
      if (this.d.signal.aborted) throw new Stopped();
      if (test.code === 0) {
        this.state.tasks[i] = { status: 'done', commit: await this.git.commit(t.title) };
        this.state.taskBase = undefined;
        this.save();
        this.d.ui.log('ok', `${title}: test passed, committed`);
        return;
      }
      this.d.ui.log('warn', `Test failed (try ${tries}): ${test.output.trim().split('\n').slice(-6).join('\n')}`);
      prompt = `The test \`${t.test}\` failed with exit code ${test.code}. Fix the cause.\n\n${test.output.slice(-8000)}`;
      if (tries < ATTEMPTS) continue;

      const r = await this.d.ui.pick(`"${t.title}" still fails after ${tries} tries`, [
        { value: 'retry', label: 'Try again' },
        { value: 'redo', label: 'Undo this task and start it over' }, { value: 'skip', label: 'Undo this task and skip it' }, { value: 'stop', label: 'Stop here' }], 'or type a hint');
      if ('text' in r) { prompt += `\n\nThe user suggests: ${r.text}`; continue; }
      const pick = r.value;
      if (pick === 'stop') throw new Stopped();
      if (pick === 'redo' || pick === 'skip') await this.undoTask();
      if (pick === 'redo') { prompt = first; session = undefined; tries = 0; }
      if (pick === 'skip') { this.state.tasks[i] = { status: 'skipped' }; this.state.taskBase = undefined; return this.save(); }
    }
  }

  private async ship(): Promise<void> {
    await this.needDocker();
    const bp = this.state.blueprint!;
    this.d.ui.busy('Running every test again');
    const failed: string[] = [];
    for (const [i, t] of bp.tasks.entries()) {
      if (this.state.tasks[i]!.status !== 'done') continue;
      if ((await this.d.sandbox.run(t.test, { signal: this.d.signal })).code !== 0) failed.push(t.title);
    }
    let started: boolean | null = null;
    if (bp.health) {
      this.d.ui.busy(`Starting the app: ${bp.start}`);
      const r = await this.d.sandbox.run(healthCommand(bp.start, bp.health), { signal: this.d.signal, timeoutMs: 120_000 });
      started = r.code === 0;
      if (!started) this.d.ui.log('error', `The app did not answer on port ${bp.health.port}:\n${r.output.trim().split('\n').slice(-8).join('\n')}`);
    }
    this.d.ui.busy(null);
    if (this.d.signal.aborted) throw new Stopped();
    if (failed.length || started === false) {
      if (failed.length) this.d.ui.log('error', `Failing now: ${failed.join('; ')}`);
      const pick = await this.d.ui.choose('The finished app has problems', [{ value: 'fix', label: 'Have Rogue fix it' }, { value: 'ship', label: 'Finish anyway' }, { value: 'stop', label: 'Stop here' }]);
      if (pick === 'stop') throw new Stopped();
      if (pick === 'fix') {
        await this.make('Fixing the app', `The app is built but has problems. Fix them.\nFailing tests: ${bp.tasks.filter((t) => failed.includes(t.title)).map((t) => t.test).join('; ') || 'none'}\n${started === false ? `\`${bp.start}\` did not answer at http://127.0.0.1:${bp.health!.port}${bp.health!.path}` : ''}`);
        await this.git.commit('Fix problems found before shipping');
        return; // the ship step runs again from the top
      }
    }
    await this.make('Writing the README', `Write README.md for this app: what it does, how to install, start and test it, and its environment variables. Check the real files first. Point to BORROWED.md for credits. Start command: ${bp.start}. Change nothing else.`);
    const { kept, packages } = await writeCredits(this.d.store.root, this.state, this.d.src);
    await this.git.commit('Add README and credits');
    const flagged = packages.reduce((n, p) => n + p.flagged.length, 0);
    if (flagged) this.d.ui.log('warn', `${flagged} installed package${flagged === 1 ? ' has a license' : 's have licenses'} to look at. See BORROWED.md.`);
    const unchecked = packages.filter((p) => p.missing.length).map((p) => p.ecosystem);
    if (unchecked.length) this.d.ui.log('warn', `Could not check ${unchecked.join(' and ')} packages: none are installed in the app folder.`);
    const skipped = this.state.tasks.filter((t) => t.status === 'skipped').length;
    this.d.ui.log(failed.length || started === false || skipped ? 'warn' : 'ok', [
      `${this.state.brief!.name} is in ${this.d.store.root}`,
      failed.length ? `${failed.length} tests fail` : 'All tests pass',
      started === null ? 'not a server, so no start check' : started ? 'it starts and answers' : 'it did not start',
      `${kept} borrowed file${kept === 1 ? '' : 's'} credited`, ...(skipped ? [`${skipped} tasks skipped`] : []), `$${this.state.spentUsd.toFixed(2)} spent`].join(' | '));
    this.next('done');
  }
}

export function healthCommand(start: string, h: { port: number; path: string }): string {
  const url = `'http://127.0.0.1:${h.port}${h.path.replace(/'/g, '%27')}'`;
  return `(${start}\n) >/tmp/rogue-start.log 2>&1 &\nfor i in $(seq 1 60); do curl -fsS -o /dev/null ${url} 2>/dev/null && exit 0; sleep 1; done; cat /tmp/rogue-start.log; exit 1`;
}
