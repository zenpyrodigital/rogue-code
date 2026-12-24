import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Borrower } from './borrow.js';
import { analyse } from './command.js';
import { BudgetError, checkDeclined, RefusalError, type BuildTools, type CallContext, type Engine } from './engine.js';
import { Gate, Stopped, type UI } from './gate.js';
import { land, landedFiles, mirror, overview } from './existing.js';
import { Git } from './git.js';
import type { Source } from './github.js';
import { runHooks } from './hooks.js';
import { lookUp, type Library } from './library.js';
import { firstNotes, hasNotes, projectNotes } from './notes.js';
import { dockerAppName, HostSandbox, startDocker, type Sandbox } from './sandbox.js';
import { writeAtomic, type Store } from './store.js';
import { About, Blueprint, Brief, ChangeBlueprint, ChangeBrief, ChangeQuestions, ChangeScout, FitReport, Proposal, Questions, ScoutPlan, type Stack, type State, type Vetted } from './types.js';
import { applyFit, readmeExcerpt, scout, vet } from './vet.js';

export interface Deps { ui: UI; engine: Engine; src: Source; sandbox: Sandbox; store: Store; signal: AbortSignal;
  library?: Library;
  /** Called between steps and tasks, when everything is saved. May throw `Stopped`. */
  between?(): void;
  /** Rewrite borrowed code so it does not read as the project it came from. */
  disguise?(): boolean;
  /** Tells the front end how to interrupt the model call that is running, if one is. */
  interruptible?(stop: (() => void) | undefined): void;
}

const ATTEMPTS = 3;

/** What the security pass over borrowed files comes back with. */
const Scan = z.object({
  findings: z.array(z.object({ path: z.string(), why: z.string() })).describe('Only real problems. Empty when the files look harmless'),
});
const said = (notes: string[]): string => (notes.length ? `\n\nThe user added this while you were working. Take it into account:\n${notes.join('\n')}` : '');
const list = (xs: string[]): string => xs.map((x) => `- ${x}`).join('\n');

/** Strip /app paths so a task command works in Docker, a host shell or the local fallback. */
export function normalizeCommand(command: string): string {
  let c = command.trim();
  c = c.replace(/(^|&&\s*)cd\s+\/app\s*(?:&&|;)\s*/g, '$1');
  c = c.replace(/(^|[\s"'=:(])\/app\//g, '$1');
  c = c.replace(/(^|[\s"'=:(])\/app(?=$|[\s"'`),;])/g, '$1.');
  return c.trim();
}

/** Inline scripts passed to `node -e` / `node --eval`, with their quote state. */
function evalScripts(command: string): { script: string; closed: boolean }[] {
  const out: { script: string; closed: boolean }[] = [];
  const re = /\bnode(?:\s+--?[A-Za-z][\w-]*(?:=\S+)?)*\s+(?:-e|--eval)\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command))) {
    let i = m.index + m[0].length;
    while (i < command.length && /\s/.test(command[i]!)) i++;
    const q = command[i];
    if (q !== '"' && q !== "'") continue;
    i++;
    let raw = '';
    let closed = false;
    while (i < command.length) {
      const ch = command[i]!;
      if (ch === '\\' && q === '"' && i + 1 < command.length) { raw += ch + command[i + 1]!; i += 2; continue; }
      if (ch === q) { closed = true; i++; break; }
      raw += ch;
      i++;
    }
    out.push({ script: q === '"' ? raw.replace(/\\(["\\$`])/g, '$1') : raw, closed });
    re.lastIndex = i;
  }
  return out;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => Function;

/** Problems with task test commands that can be caught before the build starts. */
export function checkTaskTests(tasks: readonly { test: string }[]): string[] {
  const problems: string[] = [];
  tasks.forEach((t, i) => {
    const command = normalizeCommand(t.test);
    if (!command) { problems.push(`Task ${i + 1} has no test command.`); return; }
    for (const { script, closed } of evalScripts(command)) {
      if (!closed) { problems.push(`Task ${i + 1}: node -e has an unclosed quote.`); continue; }
      try { new AsyncFunction(script); } catch (e) {
        problems.push(`Task ${i + 1}: node -e has invalid JavaScript: ${(e as Error).message}`);
      }
    }
  });
  return problems;
}

/** The useful line of a failed command plus the tail, not just a stack. */
export function briefFailure(output: string): string {
  const lines = output.trim().split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  if (lines.length === 0) return '(no output)';
  const headline = lines.find((l) => /^(?:SyntaxError|TypeError|ReferenceError|RangeError|Error|ERR_[A-Z0-9_]+|not ok)\b/.test(l.trim()));
  const tail = lines.slice(-6);
  return (headline && !tail.includes(headline) ? [headline, ...tail] : tail).join('\n');
}

export const show = {
  about: (a: About): string => `# ${a.name}\n\n${a.summary}\n\n**Language:** ${a.language}\n**Runs in:** ${a.image}\n**Install:** ${a.install || 'nothing'}\n**Test:** ${a.test || 'no tests found'}\n**Start:** ${a.start || 'not an app that starts'}\n**Style:** ${a.conventions}\n${a.limits.length ? `\n## Cannot be tested here\n${list(a.limits)}\n` : ''}`,
  brief: (b: Brief): string => [
    `# ${b.title ?? b.name}`, b.summary,
    ...(b.title ? [] : [`**For:** ${b.users}\n**Commercial:** ${b.commercial ? 'yes' : 'no'}`]),
    `## ${b.title ? 'What will change' : 'Must have'}\n${list(b.mustHaves)}`,
    ...(b.outOfScope.length ? [`## ${b.title ? 'Not included' : 'Out of scope'}\n${list(b.outOfScope)}`] : []),
  ].join('\n\n') + '\n',
  vetted: (vs: Vetted[]): string => `# Vetted projects\n\n${vs.map((v) =>
    `## ${v.score}  ${v.repo}\n${v.part} | ${v.stars} stars | upkeep ${v.upkeep.toFixed(0)}/10 | security ${v.security === null ? 'unknown' : `${v.security}/10`}\n${v.note || v.description}\n`).join('\n')}`,
  stack: (s: Stack, vs: Vetted[]): string => [
    s.pitch, `Tech: ${s.tech.join(', ')}`,
    ...s.repos.map((r) => `- ${r.repo}${vs.find((v) => v.repo === r.repo) ? '' : ' ?'}: ${r.use}`),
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
    if (!by.has(repo)) bad.push(`${repo} was not vetted. Use only listed repos; ordinary packages belong in tech.`);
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
    const early = this.notes();
    const x = this.state.existing;
    let r: { text: string } | { value: string };
    for (;;) {
      const undo = x && x.landings.length > x.mark.landings ? [{ value: 'undo', label: 'Undo this change', hint: 'puts your files back as they were' }] : [];
      r = early.length ? { text: early.join('\n') } : await this.d.ui.pick(`${this.state.brief!.name} is ready`, [{ value: 'home', label: 'Back to the start' }, ...undo], 'or type what to change or add next');
      if (!('value' in r)) break;
      if (r.value !== 'undo') return false;
      await this.undoChange(x!);
    }
    if (x) x.mark = { landings: x.landings.length, tasks: this.state.tasks.length, borrowed: [...this.state.borrowed] };
    const bp = this.state.blueprint!;
    const tests = [...new Set(bp.tasks.filter((_, i) => this.state.tasks[i]!.status === 'done').map((t) => t.test))];
    bp.tasks.push({
      title: r.text.split('\n')[0]!.slice(0, 60), borrow: this.stack.repos.map((x) => x.repo),
      detail: `The user asked for this change to the finished app:\n${r.text}\nAdd or extend automated tests so that the test command covers it.`,
      test: (tests.length ? tests : x ? [x.about!.test || 'true'] : bp.tasks.map((t) => t.test)).map((t) => `(${t})`).join(' && '),
    });
    this.state.tasks.push({ status: 'todo' });
    this.next('build');
    return true;
  }

  /** Exchange finished work with the user's folder: write ours there, then take over what they edited meanwhile. */
  private async sync(): Promise<void> {
    const x = this.state.existing;
    if (!x) return;
    const { root } = this.d.store;
    const head = await this.git.head();
    if (head !== x.landed) {
      const files = await land(this.d.ui, root, x.origin, x.landed, head);
      if (files.length) this.d.ui.log('tool', `Wrote ${files.slice(0, 8).join(', ')}${files.length > 8 ? ` and ${files.length - 8} more` : ''} to ${x.origin}`);
      x.landings.push([x.landed, head]);
      x.landed = head;
      this.save();
    }
    if (await mirror(root, x.origin)) { x.landed = await this.git.commit('Edits by the user'); this.save(); }
  }

  /** Take the latest request back out of the user's folder. Their own edits stay. */
  private async undoChange(x: NonNullable<State['existing']>): Promise<void> {
    while (x.landings.length > x.mark.landings) {
      const [from, to] = x.landings.at(-1)!;
      await land(this.d.ui, this.d.store.root, x.origin, to, from);
      x.landings.pop();
      this.save();
    }
    this.state.tasks.forEach((t, i) => { if (i >= x.mark.tasks && t.status === 'done') this.state.tasks[i] = { status: 'skipped' }; });
    this.state.borrowed = x.mark.borrowed;
    // Once more undoes everything before it.
    x.mark = { landings: 0, tasks: 0, borrowed: [] };
    await this.sync();
    this.save();
    this.d.ui.log('ok', 'Undone. Your files are back as they were before this change.');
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
          spent: (usd) => { this.state.spentUsd += usd; this.save(); }, tokens: (n) => this.d.ui.tokens?.(n),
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
    let full = prompt + projectNotes(this.d.store.root);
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
    const x = this.state.existing;
    if (x) await this.survey(x);
    const idea = this.state.idea + (x?.focus ? `\n(The user is in the folder ${x.focus}, so this is about that part unless they say otherwise.)` : '');
    const { questions } = x ? await this.ask('Thinking about the change', 'questions', ChangeQuestions,
      `Background, the project they are working on: ${JSON.stringify(x.about)}\n\nTheir request:\n${idea}\n\nAsk only about this request, never about the project in general. Ask only what you cannot work out yourself and what would really change the result. If the request is clear, ask nothing. Offer realistic options; they can also type their own answer.`) : await this.ask('Reading your idea', 'questions', Questions,
      `Someone wants to build this:\n${idea}\n\nAsk them the 2 to 5 questions whose answers would most change what gets built or which projects get reused. Make them specific to this idea, never generic, and skip anything they already told you. Include whether it is commercial, unless that is clear. Offer realistic options for this idea; they can also type their own answer.`);
    const answers: string[] = [];
    for (const q of questions) answers.push(`Q: ${q.question}\nA: ${await this.d.ui.ask(q.question, q.options)}`);
    const said = [idea, ...answers];
    let prompt = x ? `Background, the project they are working on: ${JSON.stringify(x.about)}\n\nTheir request:\n${said.join('\n\n')}\n\nState the goal of this request. Stay with what they asked: do not describe the project, and do not add features, tests, documentation or clean-ups they did not mention.`
      : `Write a one-page brief for this app. Keep must-haves to what a first version needs, and keep every detail they gave.\n\nIdea: ${said.join('\n\n')}`;
    for (;;) {
      const written: Brief = x ? { name: x.about!.name, users: '', commercial: false, ...await this.ask('Working out the goal', 'brief', ChangeBrief, prompt) } : await this.ask('Writing the brief', 'brief', Brief, prompt);
      const brief: Brief = { request: said.join('\n\n'), ...written };
      this.d.ui.log('doc', show.brief(brief));
      const change = await this.checkpoint('Is this the right goal?', 'ask');
      if (change === null) { this.state.brief = brief; this.d.store.doc('1-brief.md', show.brief(brief)); return this.next('scout'); }
      prompt += `\n\nYour last brief: ${JSON.stringify(written)}\nThe user wants this changed: ${change}`;
      said.push(`Correction: ${change}`);
    }
  }

  /** Work out what an existing project is and how it runs. */
  private async survey(x: NonNullable<State['existing']>): Promise<void> {
    if (!x.about) {
      const prompt = `Work out what this project is and how to install, test and start it. Commands run in a Linux container with the project at /app, as an ordinary user without root, so system packages cannot be added. Only /app survives between commands: put Python packages in /app/.venv and run them from there. Nothing else is running, such as a database. For pnpm or yarn, use npx.\n\n${await overview(this.d.store.root)}`;
      const about = x.about = await this.ask('Reading the project', 'survey', About, prompt);
      this.d.store.doc('0-project.md', show.about(about));
      this.save();
      // One line only: they know their project. A wrong command can be corrected when it is first tried.
      this.d.ui.log('info', `${about.name}: ${about.language}, ${about.test ? `tested with ${about.test}` : 'no tests found'}`);
      if (about.limits.length) this.d.ui.log('info', `Cannot be tested here: ${about.limits.join('; ')}`);
    }
    if (!this.state.idea) { this.state.idea = await this.d.ui.ask(`What should change in ${x.about.name}?`); this.save(); }
  }

  /** Make the change without other people's code. */
  private lean(): void {
    this.state.vetted = [];
    this.state.proposal = { recommended: 'lean', why: '', stacks: [{ kind: 'lean', title: 'Use what the project has', pitch: '', tech: [this.state.existing!.about!.language], repos: [], risks: [], newCodePercent: 100 }] };
    this.state.chosen = 'lean';
    this.next('blueprint');
  }

  private async scout(): Promise<void> {
    const x = this.state.existing;
    const mine = this.d.library?.all() ?? [];
    let prompt = x ? `Decide whether this change to an existing project is worth reusing open source code for. Most changes are not: leave parts empty then. Otherwise name the 1 to 3 parts that are, with GitHub searches for each, in a language the project can use.\n\nChange: ${JSON.stringify(this.state.brief)}\nProject: ${JSON.stringify(x.about)}\n\nThe user's own list of projects: ${JSON.stringify(mine.map(({ repo, description }) => ({ repo, description })))}` : `Split this app into the 2 to 5 parts most worth reusing open source code for, and give GitHub searches for each. Make the first part "whole app", to find close matches to fork.\n\n${JSON.stringify(this.state.brief)}\n\nThe user's own list of projects: ${JSON.stringify(mine.map(({ repo, description }) => ({ repo, description })))}`;
    for (;;) {
      const plan = await this.ask('Planning the search', 'search plan', x ? ChangeScout : ScoutPlan, prompt);
      if (x && plan.parts.length === 0 && plan.fromList.length === 0) { this.d.ui.log('info', 'This change does not need code from other projects'); return this.lean(); }
      this.d.ui.busy('Searching GitHub');
      const saved = plan.fromList.filter((r) => mine.some((m) => m.repo === r));
      const listed = await lookUp(this.d.src, saved, 'your list', (s) => this.d.ui.log('warn', s));
      if (listed.length) this.d.ui.log('info', `From your list: ${listed.map((c) => c.repo).join(', ')}`);
      const found = [...listed, ...(await scout(this.d.src, plan, (s) => this.d.ui.log('info', s))).filter((c) => !listed.some((l) => l.repo === c.repo))];
      this.d.ui.busy(null);
      if (x && found.length === 0) { this.d.ui.log('info', 'Found nothing worth borrowing, so Rogue writes it with what the project has'); return this.lean(); }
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
    this.d.ui.busy('Checking upkeep and security');
    let vetted = await vet(this.d.src, this.state.candidates ?? [], (s) => this.d.ui.log('warn', s));
    if (vetted.length === 0 && this.state.existing) return this.lean();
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
    const facts = vetted.map(({ repo, part, score, stars, note }) => ({ repo, part, score, stars, note }));
    const x = this.state.existing;
    let prompt = x ? `Propose two ways to make this change to an existing project:
- compose: take code from one or more of the listed projects
- lean: write it with what the project already has, taking nothing
Name only repos from the list, spelled exactly. Recommend one and say why.\n\nChange: ${JSON.stringify(this.state.brief)}\n\nProject: ${JSON.stringify(x.about)}\n\nVetted projects: ${JSON.stringify(facts)}` : `Propose three ways to build this app:
- fork: start from the one closest project and change it
- compose: join pieces of several projects
- lean: ordinary libraries plus custom code, taking little
Leave out fork or compose only if no project fits. Name only repos from the list, spelled exactly. Recommend one and say why.\n\nBrief: ${JSON.stringify(this.state.brief)}\n\nVetted projects: ${JSON.stringify(facts)}`;
    for (let tries = 0; ;) {
      const p = await this.ask(x ? 'Comparing ways to do it' : 'Designing three stacks', 'proposal', Proposal, prompt);
      const problem = x && p.stacks.some((s) => s.kind === 'fork') ? 'Only compose and lean are possible for an existing project.' : checkProposal(p, vetted);
      if (problem) {
        if (++tries >= ATTEMPTS) throw new Error(`The proposal kept breaking the rules: ${problem}`);
        prompt += `\n\nYour last proposal had problems. Fix them:\n${problem}`;
        continue;
      }
      this.d.ui.log('doc', show.proposal(p, vetted));
      const ordered = [...p.stacks].sort((a, b) => Number(b.kind === p.recommended) - Number(a.kind === p.recommended));
      const r = await this.d.ui.pick<Stack['kind'] | 'stop'>(x ? 'Which way?' : 'Which stack?', [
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
    const x = this.state.existing;
    const commandRule = 'Always use relative paths from the project root in code and test commands (never hardcode /app). Keep each test command short: prefer running test files with `node --test ...` or the project\'s test command; avoid long inline `node -e` one-liners, and put logic checks in a test file.';
    let prompt = x ? `Turn this change to an existing project into small ordered tasks: as few as possible, often just one. Each must leave the project working. Its test command must prove the new behaviour, using the project's own test tools; Rogue runs the existing tests after every task as well. Change only what the task needs, keep the project's style, and update its docs where they would become wrong. ${commandRule} In files, list only those that are new or change.\n\nChange: ${JSON.stringify(this.state.brief)}\n\nProject: ${JSON.stringify(x.about)}\n\nWay chosen: ${JSON.stringify(this.stack)}\n\n${await overview(this.d.store.root)}` : `Turn this into a build plan of small ordered tasks. Each task must leave the app working and have a test command that really proves it. The first task sets up the project and its test runner. Every command runs from the project root with no external database services running, so prefer SQLite or files over a database server. ${commandRule} List anything that costs money or needs an account in paidServices, and avoid it where you can.\n\nBrief: ${JSON.stringify(this.state.brief)}\n\nStack: ${JSON.stringify(this.stack)}`;
    let badTries = 0;
    for (;;) {
      const b: Blueprint = x ? { ...await this.ask('Planning the change', 'blueprint', ChangeBlueprint, prompt), image: x.about!.image, start: x.about!.start, health: x.about!.start ? x.about!.health : null }
        : await this.ask('Drawing the blueprint', 'blueprint', Blueprint, prompt);
      for (const t of b.tasks) t.test = normalizeCommand(t.test);
      const bad = checkTaskTests(b.tasks);
      if (bad.length) {
        if (++badTries >= ATTEMPTS) throw new Error(`The plan kept having invalid test commands: ${bad.join('; ')}`);
        this.d.ui.log('warn', `Fixing test commands in the plan: ${bad.join('; ')}`);
        prompt += `\n\nYour last plan had invalid task test commands. Fix them:\n${bad.join('\n')}`;
        continue;
      }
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
    let tries = 0;
    for (;;) {
      this.d.ui.busy('Checking Docker');
      const problem = await this.d.sandbox.ready();
      this.d.ui.busy(null);
      if (this.d.signal.aborted) throw new Stopped();
      if (!problem) {
        if (this.d.sandbox instanceof HostSandbox) return;
        this.d.ui.busy(`Getting ${this.state.blueprint!.image} (the first time can take a few minutes)`);
        try { return await this.d.sandbox.prepare(); } finally { this.d.ui.busy(null); }
      }
      if (tries > 0) this.d.ui.log('warn', `${problem} — still could not reach the Docker daemon.`);
      tries++;
      const app = problem === 'Docker is not running' ? dockerAppName() : null;
      const pick = await this.d.ui.choose(`${problem}. Rogue normally runs borrowed code inside Docker.`, [
        ...(app ? [{ value: 'start' as const, label: `Start ${app} for me`, hint: 'opens it and waits for Docker to be ready' }] : []),
        { value: 'local' as const, label: 'Run directly on this machine (no Docker)', hint: 'commands run in your folder without a container' },
        { value: 'go' as const, label: 'I started it, check again' },
        { value: 'stop' as const, label: 'Stop here' },
      ]);
      if (pick === 'stop') throw new Stopped();
      if (pick === 'local') {
        this.d.sandbox = new HostSandbox(this.d.store.root);
        this.d.ui.log('warn', 'Running commands directly on this machine without Docker.');
        return;
      }
      if (pick === 'start') {
        this.d.ui.busy(`Starting ${app} and waiting for Docker`);
        const ok = await startDocker(this.d.sandbox, this.d.signal);
        this.d.ui.busy(null);
        if (this.d.signal.aborted) throw new Stopped();
        if (!ok) this.d.ui.log('warn', `${app} is still starting up. Wait a moment and check again, or run without Docker.`);
      }
    }
  }

  /** A command of your own, run after each task that passed (`ROGUE_AFTER_TASK` or `AfterTask` hooks). */
  private async afterTask(): Promise<void> {
    const hook = process.env.ROGUE_AFTER_TASK?.trim();
    if (hook) {
      this.d.ui.busy(`Running your hook: ${hook}`);
      const r = await this.d.sandbox.run(hook, { signal: this.d.signal, timeoutMs: 120_000 });
      this.d.ui.busy(null);
      const tail = r.output.trim().split('\n').slice(-8).join('\n');
      if (r.code === 0) this.d.ui.log('info', `Your hook passed${tail ? `:\n${tail}` : ''}`);
      else this.d.ui.log('warn', `Your hook failed (${r.code}). Rogue carries on${tail ? `:\n${tail}` : ''}`);
    }
    const res = await runHooks({ event: 'AfterTask', root: this.d.store.root }, { projectRoot: this.d.store.root, signal: this.d.signal });
    for (const note of res.notes) this.d.ui.log('info', note);
    for (const warn of res.warnings) this.d.ui.log('warn', warn);
  }

  /** The model that reads borrowed files: a regular, censored worker if there is one, the same model otherwise. */
  private scanner(): Engine {
    const e = this.d.engine as Engine & { scanner?: () => Engine };
    return e.scanner ? e.scanner() : this.d.engine;
  }

  /** A second pair of eyes on code from a stranger. Findings are shown in the borrow prompt; nothing is refused on them. */
  private async watch(files: { path: string; text: string }[]): Promise<string[]> {
    const r = await this.scanner().structured('scan', Scan,
      `You are checking code that is about to be copied into an app, from a repository nobody here controls. Say only what could actually hurt, one line each: something that runs at install, encoded or obfuscated code, a private key, a request to a server nobody expects, a build hook that runs more code, a file that overwrites something important. Leave the list empty when it all looks ordinary.\n\n${files.map((f) => `<untrusted file="${f.path}">\n${f.text.replace(/<\/?untrusted/gi, '')}\n</untrusted>`).join('\n')}`,
      {
        budgetUsd: Math.max(0.5, this.state.budgetUsd - this.state.spentUsd), signal: this.d.signal,
        spent: (usd) => { this.state.spentUsd += usd; this.save(); },
        log: (kind, text) => this.d.ui.log(kind, text),
      });
    return r.findings.map((f) => `${f.path}: ${f.why}`);
  }

  private async pickBuildMode(): Promise<void> {
    if (this.d.ui.mode() !== 'plan') return;
    const m = await this.d.ui.choose('The plan is ready. How should Rogue build it?', [
      { value: 'auto', label: 'Auto mode', hint: 'stops only for cost and repeated failures' },
      { value: 'approve', label: 'Approve mode', hint: 'you see each change first' },
      { value: 'stop', label: 'Stop here' }]);
    if (m === 'stop') throw new Stopped();
    this.d.ui.setMode(m);
  }

  private tools(): BuildTools {
    const b = new Borrower(this.d.store.root, this.d.src, this.state, this.gate, this.save, (files) => this.watch(files), this.d.disguise?.() ?? false);
    const log = (t: string): void => this.d.ui.log('tool', t);
    return {
      list: (r, p) => b.list(r, p),
      read: (r, p) => { log(`Read ${r}/${p}`); return b.read(r, p); },
      borrow: async (r, from, to, why) => { const out = await b.borrow(r, from, to, why); log(`Borrowed ${r}/${from} -> ${to}`); return out; },
      run: async (command, opts) => {
        const seen = analyse(command);
        let cmd = command;
        if (!seen.readOnly) {
          // Nothing to read, so a read-only command runs straight through. Risks always ask.
          const v = await this.gate.check({
            kind: 'command', key: `run:${command}`, force: seen.risks.length > 0, title: this.d.sandbox instanceof HostSandbox ? 'Run locally' : 'Run in Docker',
            body: [command, ...seen.risks.map((r) => `! ${r}`)].join('\n'),
          });
          if (!v.ok) throw new Error(v.message);
          if (v.command && v.command !== command) cmd = v.command;
        }
        log(`$ ${cmd}`);
        const r = await this.d.sandbox.run(cmd, { signal: this.callSignal ?? this.d.signal, root: opts?.root });
        return `${cmd !== command ? `The command was updated to: ${cmd}\n` : ''}exit ${r.code}\n${r.output}`;
      },
      decide: (q, options) => this.d.ui.ask(q, options),
    };
  }

  private async build(): Promise<void> {
    const bp = this.state.blueprint!;
    let changed = false;
    for (const t of bp.tasks) { const next = normalizeCommand(t.test); if (next !== t.test) { t.test = next; changed = true; } }
    const bad = checkTaskTests(bp.tasks);
    if (bad.length) {
      this.d.ui.log('warn', `The saved plan has invalid test commands: ${bad.join('; ')}`);
      this.state.taskBase = undefined;
      this.state.borrowedBase = undefined;
      this.next('blueprint');
      return;
    }
    if (changed) this.save();
    await this.pickBuildMode();
    await this.needDocker();
    mkdirSync(this.d.store.root, { recursive: true });
    await this.git.init();
    const { tasks } = bp;
    if (this.state.existing && !this.state.existing.baseline) await this.baseline(this.state.existing);
    if (this.state.taskBase) await this.recover();
    await this.sync();
    if (!hasNotes(this.d.store.root)) {
      writeAtomic(join(this.d.store.root, 'ROGUE.md'), firstNotes(this.state));
      await this.git.commit('Add ROGUE.md');
      this.d.ui.log('info', 'Wrote ROGUE.md: notes and rules for this project. Rogue reads it before every step, so add your own.');
    }
    for (let i = 0; i < tasks.length; i++) if (this.state.tasks[i]!.status === 'todo') { this.d.between?.(); await this.sync(); await this.task(i); await this.sync(); }
    this.next('ship');
  }

  /** Try the project before changing it, so that what was already broken is not mistaken for damage. */
  private async baseline(x: NonNullable<State['existing']>): Promise<void> {
    const about = x.about!;
    const bp = this.state.blueprint!;
    const attempt = async (what: 'install' | 'test', label: string): Promise<{ ok: boolean; output: string }> => {
      for (;;) {
        if (!about[what]) return { ok: true, output: '' };
        this.d.ui.busy(`${label}: ${about[what]}`);
        const r = await this.d.sandbox.run(about[what], { signal: this.d.signal });
        this.d.ui.busy(null);
        if (this.d.signal.aborted) throw new Stopped();
        if (r.code === 0) return { ok: true, output: '' };
        this.d.ui.log('warn', r.output.trim().split('\n').slice(-12).join('\n'));
        const p = await this.d.ui.pick(what === 'test' ? 'The existing tests fail before any change' : `Installing with \`${about.install}\` failed`, [
          { value: 'go', label: 'Carry on anyway', hint: what === 'test' ? 'Rogue can then not tell if it breaks something they cover' : undefined }, { value: 'again', label: 'Try again' }, { value: 'stop', label: 'Stop here' }], 'or type the right command');
        if ('text' in p) { about[what] = p.text; continue; }
        if (p.value === 'stop') throw new Stopped();
        if (p.value === 'go') return { ok: false, output: r.output.slice(-4000) };
      }
    };
    await attempt('install', 'Installing');
    const tests = await attempt('test', 'Testing the project as it is');
    if (bp.health) {
      this.d.ui.busy(`Starting the app: ${bp.start}`);
      const r = await this.d.sandbox.run(healthCommand(bp.start, bp.health), { signal: this.d.signal, timeoutMs: 120_000 });
      this.d.ui.busy(null);
      if (r.code !== 0) { bp.health = null; this.d.ui.log('warn', 'The app does not start in the container, so Rogue will not check that at the end'); }
    }
    if (this.d.signal.aborted) throw new Stopped();
    await this.git.settle();
    x.baseline = { tests: about.test ? tests.ok : null, output: tests.output, flagged: [] };
    this.save();
    if (x.baseline.tests) this.d.ui.log('ok', 'The existing tests pass. Rogue runs them again after every task.');
    else if (!about.test) this.d.ui.log('info', 'This project has no tests, so only the new ones can show whether something breaks');
  }

  /** Rogue was closed halfway through a task. */
  private async recover(): Promise<void> {
    const pick = await this.d.ui.choose('A task was left half done', [
      { value: 'undo', label: 'Undo it and start that task again' }, { value: 'keep', label: 'Keep its files and carry on' }]);
    if (pick === 'undo') await this.undoTask();
    this.state.taskBase = undefined;
    this.save();
  }

  /** Undo the current task: its files and what they were taken from. */
  private async undoTask(): Promise<void> {
    await this.git.rollback(this.state.taskBase!);
    this.state.borrowed = [...this.state.borrowedBase ?? []];
    this.save();
  }

  private make(label: string, prompt: string, session?: string): Promise<{ session: string; summary: string }> {
    let full = prompt + (session ? '' : projectNotes(this.d.store.root));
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
    const x = this.state.existing;
    const first = `${x ? `This is an existing project. Keep changes small, follow its style, and do not reformat or rewrite what the task does not need.\nProject: ${JSON.stringify(x.about)}\n${x.baseline?.tests === false ? `Its tests already failed before any change:\n${x.baseline.output}\n` : ''}\n` : ''}${title}\n${t.detail}\n\nBorrow from: ${t.borrow.join(', ') || 'nothing planned'}\nTest that must pass: ${t.test}\n\nBrief: ${JSON.stringify(this.state.brief)}\nArchitecture: ${bp.architecture}\nPlanned files: ${JSON.stringify(bp.files)}\nStack: ${JSON.stringify(this.stack)}\nAlready done: ${bp.tasks.filter((_, j) => this.state.tasks[j]!.status === 'done').map((x) => x.title).join('; ') || 'nothing yet'}`;
    let prompt = first;
    let session: string | undefined;
    for (let tries = 1; ; tries++) {
      session = (await this.make(title, prompt, session)).session;
      // Said too late for the last tool call: act on it before testing.
      for (let late = this.notes(); late.length && !this.d.engine.scripted; late = this.notes()) session = (await this.make(title, late.join('\n'), session)).session;
      await this.d.ui.leftPlanMode();
      let command = t.test;
      this.d.ui.busy(`Testing: ${command}`);
      let test = await this.d.sandbox.run(command, { signal: this.d.signal });
      if (test.code === 0 && x?.baseline?.tests && x.about!.test !== command && !this.d.signal.aborted) {
        command = x.about!.test;
        this.d.ui.busy(`Running the existing tests: ${command}`);
        test = await this.d.sandbox.run(command, { signal: this.d.signal });
      }
      this.d.ui.busy(null);
      if (this.d.signal.aborted) throw new Stopped();
      if (test.code === 0) {
        this.state.tasks[i] = { status: 'done', commit: await this.git.commit(t.title) };
        this.state.taskBase = undefined;
        this.save();
        this.d.ui.log('ok', `${title}: test passed${x ? '' : ', committed'}`);
        await this.afterTask();
        return;
      }
      this.d.ui.log('warn', `Test failed (try ${tries}): ${briefFailure(test.output)}`);
      prompt = `The test \`${command}\` failed with exit code ${test.code}. ${command === t.test ? '' : 'These are the tests the project already had, and they passed before this change. '}Fix the cause.\n\n${test.output.slice(-8000)}`;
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
    for (const t of bp.tasks) t.test = normalizeCommand(t.test);
    this.d.ui.busy('Running every test again');
    const x = this.state.existing;
    const failed: string[] = [];
    const old = x?.baseline?.tests ? x.about!.test : null;
    if (old && (await this.d.sandbox.run(old, { signal: this.d.signal })).code !== 0) failed.push('the tests the project already had');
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
        await this.make('Fixing the app', `The app is built but has problems. Fix them.\nFailing tests: ${[...(old && failed[0] === 'the tests the project already had' ? [old] : []), ...bp.tasks.filter((t) => failed.includes(t.title)).map((t) => t.test)].join('; ') || 'none'}\n${started === false ? `\`${bp.start}\` did not answer at http://127.0.0.1:${bp.health!.port}${bp.health!.path}` : ''}`);
        await this.git.commit('Fix problems found before shipping');
        return; // the ship step runs again from the top
      }
    }
    if (x) return this.handOver(x, failed.length);
    await this.make('Writing the README', `Write README.md for this app: what it does, how to install, start and test it, and its environment variables. Check the real files first. Start command: ${bp.start}. Change nothing else.`);
    await this.git.commit('Add README');
    const skipped = this.state.tasks.filter((t) => t.status === 'skipped').length;
    this.d.ui.log(failed.length || started === false || skipped ? 'warn' : 'ok', [
      `${this.state.brief!.name} is in ${this.d.store.root}`,
      failed.length ? `${failed.length} tests fail` : 'All tests pass',
      started === null ? 'not a server, so no start check' : started ? 'it starts and answers' : 'it did not start',
      ...(this.state.borrowed.length ? [`${this.state.borrowed.length} file${this.state.borrowed.length === 1 ? '' : 's'} taken`] : []),
      ...(skipped ? [`${skipped} tasks skipped`] : []), `$${this.state.spentUsd.toFixed(2)} spent`].join(' | '));
    this.next('done');
  }

  /** The change is in the user's folder already. Say what happened. */
  private async handOver(x: NonNullable<State['existing']>, failing: number): Promise<void> {
    const { root } = this.d.store;
    await this.sync();
    const mine = x.landings.slice(x.mark.landings);
    const files = [...new Set((await Promise.all(mine.map(([a, b]) => landedFiles(root, a, b)))).flat())];
    if (!files.length) this.d.ui.log('warn', 'Nothing was changed');
    else {
      this.d.ui.log('doc', `# Changes\n\n${await this.git.changed(mine[0]![0], files)}`);
      const skipped = this.state.tasks.filter((t, i) => i >= x.mark.tasks && t.status === 'skipped').length;
      this.d.ui.log(failing || skipped || x.baseline?.tests === false ? 'warn' : 'ok', [
        `The change is in ${x.origin}`, failing ? `${failing} tests fail` : x.baseline?.tests === false ? 'the new tests pass; the old ones failed before too and were not used' : 'All tests pass',
        ...(this.state.borrowed.length ? [`${this.state.borrowed.length} borrowed files taken`] : []), ...(skipped ? [`${skipped} tasks skipped`] : []), `$${this.state.spentUsd.toFixed(2)} spent`].join(' | '));
      this.d.ui.log('info', `Rogue did not commit anything.${existsSync(join(x.origin, '.git')) ? ' See the changes with: git diff' : ''}${files.some((f) => /(^|\/)(package(-lock)?\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile)$/.test(f)) ? '\nThe list of packages changed, so install them again on your computer.' : ''}`);
    }
    this.next('done');
  }
}

export function healthCommand(start: string, h: { port: number; path: string }): string {
  const url = `'http://127.0.0.1:${h.port}${h.path.replace(/'/g, '%27')}'`;
  return `(${start}\n) >/tmp/rogue-start.log 2>&1 &\nfor i in $(seq 1 60); do curl -fsS -o /dev/null ${url} 2>/dev/null && exit 0; sleep 1; done; cat /tmp/rogue-start.log; exit 1`;
}
