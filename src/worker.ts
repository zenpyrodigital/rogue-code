// One worker of evil mode, in its own process. It does one job for the Rogue that started it, and asks that Rogue for everything that needs approval, a container or a borrowed file.
import { ChatEngine } from './chat.js';
import { costs } from './cost.js';
import { BudgetError, checkDeclined, ClaudeEngine, RefusalError, type BuildTools, type CallContext } from './engine.js';
import type { FromWorker, ToWorker, WorkerStart } from './evil.js';
import type { Verdict } from './gate.js';
import { AuthError } from './http.js';

const say = (m: FromWorker): void => { if (process.connected) process.send!(m, () => {}); };
const waiting = new Map<number, { yes(v: unknown): void; no(e: Error): void }>();
const stop = new AbortController();
let n = 0;
type Ask<T> = T extends { t: 'ask' } ? Omit<T, 't' | 'id'> : never;
const ask = <T>(q: Ask<FromWorker>): Promise<T> => new Promise((yes, no) => { waiting.set(++n, { yes: yes as (v: unknown) => void, no }); say({ ...q, t: 'ask', id: n } as FromWorker); });

// Rogue has gone or stopped this job, so stop too. The model process gets a moment to close.
process.on('disconnect', () => { stop.abort(); setTimeout(() => process.exit(0), 300); });
process.on('message', (m: ToWorker) => {
  if (m.t === 'start') return void work(m.job);
  const w = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.ok) w?.yes(m.value); else w?.no(new Error(String(m.value)));
});

async function work(j: WorkerStart): Promise<void> {
  let refused = false;
  const auth = { key: async () => { if (refused) throw new AuthError('The key was not accepted'); return j.key; }, reject: () => { refused = true; } };
  costs.onRecord = (model, usage, usd) => say({ t: 'usage', model, usage, usd });
  const engine = j.ref.provider === 'anthropic' ? new ClaudeEngine(auth, j.ref.model, j.ref.effort) : new ChatEngine(j.ref, auth);
  const far = (name: keyof BuildTools) => (...args: unknown[]): Promise<string> => ask<string>({ what: 'tool', name, args });
  // Notes are fetched ahead only in verbatim mode; concealed workers never see raw user steering notes.
  let notes: string[] = [];
  const poll = j.concealed ? null : setInterval(() => void ask<string[]>({ what: 'notes' }).then((x) => { notes.push(...x); }, () => {}), 1000);
  const ctx: CallContext = {
    budgetUsd: j.budgetUsd, signal: stop.signal, spent: (usd) => say({ t: 'spent', usd }), tokens: (n) => say({ t: 'tokens', n }),
    log: (kind, text) => say({ t: 'log', kind, text }),
  };
  try {
    const r = await engine.build({
      root: j.root, prompt: j.prompt, concealed: j.concealed, gate: { check: (request) => ask<Verdict>({ what: 'gate', request }) },
      tools: { run: far('run'), list: far('list'), read: far('read'), borrow: far('borrow'), decide: far('decide') },
      notes: () => { const x = notes; notes = []; return x; },
    }, ctx);
    checkDeclined(r.summary);
    say({ t: 'done', summary: notes.length ? `${r.summary}\n(The user also said this, too late to act on: ${notes.join('; ')})` : r.summary });
  } catch (e) {
    say({ t: 'fail', why: e instanceof RefusalError ? 'refusal' : e instanceof BudgetError ? 'budget' : e instanceof AuthError ? 'auth' : 'error', message: (e as Error).message });
  } finally { if (poll) clearInterval(poll); }
}
