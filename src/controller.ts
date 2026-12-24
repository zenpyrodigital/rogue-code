import { editorCommand, openEditor } from './editor.js';
import { Stopped, type Choice, type LogKind, type Pick, type UI } from './gate.js';
import type { PromptHistory } from './history.js';
import { notify } from './notify.js';
import { startPreventSleep, stopPreventSleep } from './sleep.js';
import { MODES, type Mode, type State } from './types.js';

export interface LogLine { id: number; kind: LogKind; text: string }
export interface Prompt {
  id: number;
  /** Null for the opening box, which asks nothing. */
  title: string | null;
  body?: string;
  choices: Choice[];
  /** Greyed text in the empty box. Null when only a choice will do. */
  hint: string | null;
  initial: string;
  /** Typed text is masked, and never logged or kept. */
  secret: boolean;
  /** A long list: typing narrows it, and it is shown a page at a time. */
  search: boolean;
  done(p: Pick): void;
  drop(): void;
}

/** Repo text and model output are printed to the terminal, so drop control codes that could fake or hide output. */
export const clean = (s: string): string =>
  s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202A-\u202E\u2066-\u2069]/g, '').replace(/\t/g, '  ');

const BODY_LINES = 18;

/** Holds what the screen shows. The workflow talks to it as a UI; the Ink app draws it. */
export class Controller implements UI {
  lines: LogLine[] = [];
  prompts: Prompt[] = [];
  state: State | null = null;
  working: string | null = null;
  /** Since the user last answered: when work began, and what the model has written. The screen reads it as it animates. */
  work = { since: 0, tokens: 0 };
  private current: Mode;
  private n = 0;
  private listeners = new Set<() => void>();
  private waiting: { go(): void; drop(): void }[] = [];
  private queue: string[] = [];
  history: string[] = [];
  /** Runs a slash command. False means there is no such command here. */
  onCommand?: (name: string, arg: string) => boolean;
  /** Set while a model call can be interrupted. */
  interrupt?: () => void;
  /** Set while a question can be backed out of with Esc. */
  escape?: () => void;
  /** The models in use, for the status line. */
  brain = '';
  /** User-invocable skills available for `/` autocomplete. */
  skillCommands: { name: string; arg?: string; help: string }[] = [];
  /** Current project folder for `@file` suggestions in the composer. */
  projectRoot?: string;
  onMode?: (m: Mode) => void;
  /** Set by the app: hands the terminal to another program while `fn` runs. */
  suspend?: (fn: () => Promise<void>) => Promise<void>;

  constructor(mode: Mode, private historyStore?: PromptHistory) {
    this.current = mode;
    if (historyStore) this.history = historyStore.load();
  }

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private changed(): void { for (const f of this.listeners) f(); }

  log(kind: LogKind, text: string): void { this.lines = [...this.lines, { id: this.n++, kind, text: clean(text) }]; this.changed(); }
  update(state: State): void { this.state = state; this.changed(); }
  tokens(n: number): void { this.work.tokens += n; }
  private sleepHeld = false;
  busy(label: string | null): void {
    if (label && !this.work.since) this.work.since = Date.now();
    if (label && !this.sleepHeld) { this.sleepHeld = true; startPreventSleep(); }
    else if (!label && this.sleepHeld) { this.sleepHeld = false; stopPreventSleep(); }
    this.working = label && clean(label);
    this.changed();
  }

  mode(): Mode { return this.current; }

  /** Quiet hides the notices that change no work: refusals that get reframed, hedged answers. */
  private soft = false;
  quiet(): boolean { return this.soft; }
  setQuiet(on: boolean): void { this.soft = on; this.changed(); }

  /** On: workers get the user's words, not the lead's rewrite of them. */
  private exact = false;
  verbatim(): boolean { return this.exact; }
  setVerbatim(on: boolean): void { this.exact = on; this.changed(); }

  /** On: composer uses Vim normal/insert modal editing. */
  private vimOn = false;
  vim(): boolean { return this.vimOn; }
  setVim(on: boolean): void { this.vimOn = on; this.changed(); }

  setMode(mode: Mode): void {
    if (mode === this.current) return;
    this.current = mode;
    this.onMode?.(mode);
    if (mode !== 'plan') for (const w of this.waiting.splice(0)) w.go();
    this.changed();
  }
  cycleMode(): void { this.setMode(MODES[(MODES.indexOf(this.current) + 1) % MODES.length]!); }

  leftPlanMode(): Promise<void> {
    if (this.current !== 'plan') return Promise.resolve();
    if (this.waiting.length === 0) this.log('warn', 'Paused: plan mode does not touch app code. Press Shift+Tab to carry on.');
    return new Promise((go, fail) => this.waiting.push({ go, drop: () => fail(new Stopped()) }));
  }

  private push(p: Partial<Prompt>): Promise<Pick> {
    if (this.work.since && Date.now() - this.work.since >= 10_000) notify(p.title ?? 'Waiting for your input');
    this.work = { since: 0, tokens: 0 };
    return new Promise((resolve, reject) => {
      const id = this.n++;
      const close = (): void => { this.prompts = this.prompts.filter((x) => x.id !== id); this.changed(); };
      this.prompts = [...this.prompts, {
        id, title: null, choices: [], hint: null, initial: '', secret: false, search: false, ...p,
        done: (r) => { close(); resolve(r); }, drop: () => { close(); reject(new Stopped()); },
      }];
      this.changed();
    });
  }

  /** What the user sent from the input box: a command, an answer, or a message for later. */
  submit(raw: string): void {
    const text = raw.trim();
    const p = this.prompts[0];
    if (p?.secret) { if (text) p.done({ text }); return; }
    if (!text) return;
    this.history = [...this.history.filter((h) => h !== text), text].slice(-200);
    this.historyStore?.add(text, this.state?.existing?.origin);
    const cmd = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(text);
    if (cmd) {
      this.log('you', text);
      if (!this.onCommand?.(cmd[1]!.toLowerCase(), cmd[2]?.trim() ?? '')) this.log('warn', `There is no /${cmd[1]} here. Type /help to see what there is.`);
      return;
    }
    const n = /^[1-9]$/.test(text) && !p?.search ? p?.choices[Number(text) - 1] : undefined;
    if (p && n) return p.done({ value: n.value });
    this.log('you', text);
    if (p && p.hint !== null) return p.done({ text });
    this.queue.push(text);
    this.log('info', p ? 'Noted for later. This one needs one of the choices above.' : 'Noted. Rogue will use it at the next step.');
  }
  notes(): string[] { return this.queue.splice(0); }
  /** Something the user already said, for the project that is about to open. */
  later(text: string): void { this.queue.push(text); }

  /** Leave the current project: anything still waiting for the user ends with `Stopped`. */
  reset(): void {
    for (const p of [...this.prompts]) p.drop();
    for (const w of this.waiting.splice(0)) w.drop();
    this.queue = [];
    this.interrupt = undefined;
    this.state = null;
    if (this.sleepHeld) { this.sleepHeld = false; stopPreventSleep(); }
    this.working = null;
    this.work = { since: 0, tokens: 0 };
    this.changed();
  }

  /** The opening box: free text, nothing asked. */
  async message(hint: string): Promise<string> { const r = await this.push({ hint }); return 'text' in r ? r.text : r.value; }
  async secret(title: string, body: string): Promise<string> {
    const r = await this.push({ title, body, hint: 'paste it here', secret: true });
    return 'text' in r ? r.text : r.value;
  }

  async choose<T extends string>(title: string, choices: Choice<T>[], body?: string): Promise<T> {
    return (await this.menu(title, choices, null, body) as { value: T }).value;
  }
  pick<T extends string>(title: string, choices: Choice<T>[], hint: string, body?: string): Promise<Pick<T>> {
    return this.menu(title, choices, hint, body);
  }

  /** Choose from a list of any length. Text comes back only when nothing in the list matches it. */
  search(title: string, choices: Choice[]): Promise<Pick> {
    return this.push({ title: clean(title), choices: choices.map((c) => ({ ...c, label: clean(c.label) })), hint: 'type to search', search: true });
  }

  private menu<T extends string>(title: string, choices: Choice<T>[], hint: string | null, body?: string): Promise<Pick<T>> {
    let shown = body === undefined ? undefined : clean(body);
    const lines = shown?.split('\n') ?? [];
    if (lines.length > BODY_LINES) {
      // Put all of it in the scrollback, so nothing is approved unseen.
      this.log('doc', `${title}\n${shown}`);
      shown = [...lines.slice(0, BODY_LINES), `... ${lines.length - BODY_LINES} more lines: scroll up for all of it`].join('\n');
    }
    return this.push({ title: clean(title), body: shown, choices: choices.map((c) => ({ ...c, label: clean(c.label) })), hint }) as Promise<Pick<T>>;
  }

  async edit(path: string, text: string): Promise<string | null> {
    let out = text;
    try {
      const open = async (): Promise<void> => { out = openEditor(path, text); };
      await (this.suspend ? this.suspend(open) : open());
    } catch (e) { this.log('error', (e as Error).message); return null; }
    if (out !== text) return out;
    this.log('info', `Nothing changed in ${editorCommand()}. If it opens in its own window, it needs a wait option, such as EDITOR="code --wait".`);
    return null;
  }

  async ask(question: string, options: string[] = [], initial = ''): Promise<string> {
    const r = await this.push({ title: clean(question), choices: options.map((o) => ({ value: o, label: clean(o) })), initial, hint: options.length ? 'or type your own answer' : 'type your answer' });
    // Keep the question in the scrollback, next to its answer.
    if ('value' in r) this.log('you', `${question} ${r.value}`);
    return 'text' in r ? r.text : r.value;
  }
}
