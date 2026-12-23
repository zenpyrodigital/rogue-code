import { editorCommand, openEditor } from './editor.js';
import type { Choice, LogKind, UI } from './gate.js';
import { MODES, type Mode, type State } from './types.js';

export interface LogLine { id: number; kind: LogKind; text: string }
export type Prompt =
  | { id: number; type: 'choose'; title: string; body?: string; choices: Choice[]; done(v: string): void }
  | { id: number; type: 'ask'; title: string; options: string[]; initial: string; done(v: string): void };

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
  private current: Mode;
  private n = 0;
  private listeners = new Set<() => void>();
  private waiting: (() => void)[] = [];
  onMode?: (m: Mode) => void;
  /** Set by the app: hands the terminal to another program while `fn` runs. */
  suspend?: (fn: () => Promise<void>) => Promise<void>;

  constructor(mode: Mode) { this.current = mode; }

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private changed(): void { for (const f of this.listeners) f(); }

  log(kind: LogKind, text: string): void { this.lines = [...this.lines, { id: this.n++, kind, text: clean(text) }]; this.changed(); }
  update(state: State): void { this.state = state; this.changed(); }
  busy(label: string | null): void { this.working = label && clean(label); this.changed(); }

  mode(): Mode { return this.current; }
  setMode(mode: Mode): void {
    if (mode === this.current) return;
    this.current = mode;
    this.onMode?.(mode);
    if (mode !== 'plan') for (const w of this.waiting.splice(0)) w();
    this.changed();
  }
  cycleMode(): void { this.setMode(MODES[(MODES.indexOf(this.current) + 1) % MODES.length]!); }

  leftPlanMode(): Promise<void> {
    if (this.current !== 'plan') return Promise.resolve();
    if (this.waiting.length === 0) this.log('warn', 'Paused: plan mode does not touch app code. Press Shift+Tab to carry on.');
    return new Promise((r) => this.waiting.push(r));
  }

  private push(make: (id: number, done: (v: string) => void) => Prompt): Promise<string> {
    return new Promise((resolve) => {
      const id = this.n++;
      this.prompts = [...this.prompts, make(id, (v) => {
        this.prompts = this.prompts.filter((p) => p.id !== id);
        this.changed();
        resolve(v);
      })];
      this.changed();
    });
  }

  choose<T extends string>(title: string, choices: Choice<T>[], body?: string): Promise<T> {
    let shown = body === undefined ? undefined : clean(body);
    const lines = shown?.split('\n') ?? [];
    if (lines.length > BODY_LINES) {
      // Put all of it in the scrollback, so nothing is approved unseen.
      this.log('doc', `${title}\n${shown}`);
      shown = [...lines.slice(0, BODY_LINES), `... ${lines.length - BODY_LINES} more lines: scroll up for all of it`].join('\n');
    }
    return this.push((id, done) => ({ id, type: 'choose', title: clean(title), body: shown, choices: choices.map((c) => ({ ...c, label: clean(c.label) })), done })) as Promise<T>;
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

  ask(question: string, options: string[] = [], initial = ''): Promise<string> {
    return this.push((id, done) => ({ id, type: 'ask', title: clean(question), options: options.map(clean), initial, done }));
  }
}
