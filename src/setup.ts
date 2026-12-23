import { z } from 'zod';
import { ChatEngine } from './chat.js';
import { available as claudeAvailable, login as claudeLogin, probe, signedIn } from './claude-cli.js';
import type { Controller } from './controller.js';
import { AuthError } from './http.js';
import { available as agyThere } from './agy.js';
import { CLAUDE_CODE_MODELS, endpoint, isLocal, keyId, label, listModels, looksUncensored, provider, PROVIDERS, takesEffort, type AuthMode, type Config, type Effort, type ModelRef, type Place, type Provider, type Settings } from './providers.js';

type Role = 'single' | 'lead' | 'worker';
const TITLE: Record<Role, string> = { single: 'Where is your model?', lead: 'Where is your uncensored lead model?', worker: 'Where is a regular model for the work?' };
const CLAUDE = CLAUDE_CODE_MODELS;

/** The remembered place a typed name most likely means. */
function first(list: Place[], text: string): number {
  const q = text.trim().toLowerCase();
  const i = list.findIndex((p) => `${p.provider} ${p.baseUrl} ${p.model}`.toLowerCase().includes(q));
  return i < 0 ? 0 : i;
}

/** The /setup wizard: which models Rogue uses, and their keys. */
export class Setup {
  constructor(private ui: Controller, private settings: Settings, private env: NodeJS.ProcessEnv = process.env) {}

  async run(): Promise<Config> {
    const { ui } = this;
    const mode = await ui.choose('How should Rogue think?', [
      { value: 'single', label: 'Single', hint: 'one model does everything' },
      { value: 'evil', label: 'Evil', hint: 'an uncensored model leads, regular models do the work' }],
      'Esc cancels setup at any point.');
    let config: Config;
    if (mode === 'single') {
      const main = await this.model('single');
      config = { mode, auth: main.provider === 'claude-code' ? 'claude-code' : 'api-key', main, workers: [] };
    } else {
      ui.log('info', 'The uncensored model plans, hands out jobs and reviews them. Regular models write the code. They always see your real request. If one declines a part, the uncensored model writes that part itself. Docker and approvals work the same as in single mode.');
      const main = await this.model('lead');
      const workers = [await this.model('worker')];
      while (workers.length < 5 && await ui.choose('Add another regular model?', [{ value: 'no', label: 'No, that is all' }, { value: 'yes', label: 'Yes', hint: 'the lead picks one for each job' }]) === 'yes') workers.push(await this.model('worker'));
      const auth: AuthMode = [main, ...workers].some((r) => r.provider === 'claude-code') ? 'claude-code' : 'api-key';
      config = { mode, auth, main, workers };
    }
    this.settings.save(config);
    ui.log('ok', `${describe(config)}. Change it any time with /setup`);
    if ([config.main, ...config.workers].some((r) => r.provider !== 'anthropic' && r.provider !== 'claude-code' && r.provider !== 'openrouter' && !isLocal(r))) {
      ui.log('info', 'This provider does not report what a call costs, so the spend shown is a high estimate. Check your real bill with the provider.');
    }
    return config;
  }

  private async model(role: Role): Promise<ModelRef> {
    for (;;) {
      const at = await this.place(role);
      if (!at) continue;
      const model = await this.name(role, at);
      if (!model) continue;
      const ref = { ...at.where, model, effort: await this.effortFor(at.where) };
      if (await this.works(ref)) { this.settings.remember(ref); this.ui.log('ok', `${label(ref)} is ready`); return ref; }
    }
  }

  /** How hard it should think, where the provider understands an effort level. */
  private async effortFor(where: Omit<ModelRef, 'model'>): Promise<Effort | undefined> {
    if (!takesEffort(where)) return undefined;
    return this.ui.choose('How hard should it think?', [
      { value: 'medium' as const, label: 'Medium', hint: 'the usual balance' },
      { value: 'low' as const, label: 'Low', hint: 'faster and cheaper' },
      { value: 'high' as const, label: 'High', hint: 'slower, more thorough, costs more' }]);
  }

  /** Sign in with Claude Code CLI in the user's terminal. Returns false when unavailable or failed. */
  private async subscriptionLogin(): Promise<boolean> {
    const { ui } = this;
    if (!claudeAvailable(this.env)) {
      ui.log('error', 'Claude Code CLI (`claude`) was not found on PATH. Install it first or choose API key.');
      return false;
    }
    ui.log('info', 'Starting Claude Code CLI login. Your credentials stay under ~/.claude.');
    try {
      const run = async (): Promise<void> => { await claudeLogin({ env: this.env }); };
      await (ui.suspend ? ui.suspend(run) : run());
      ui.log('ok', 'Logged in with Claude Code CLI.');
      return true;
    } catch (e) {
      ui.log('error', (e as Error).message);
      return false;
    }
  }

  /** Ask how to sign in to Claude: an existing sign-in, a fresh one, or an API key. */
  private async claudeAuth(): Promise<'claude-code' | 'api-key'> {
    const { ui } = this;
    if (!claudeAvailable(this.env)) {
      ui.log('error', 'Install the Claude Code CLI (`claude`) to use your Claude subscription, or choose API key instead.');
      return this.apiKeyOrRetry();
    }
    // Already signed in: do not drag the user through a browser login again.
    if (await signedIn(this.env)) {
      ui.log('info', 'Claude Code CLI is already signed in on this computer. Its credentials are under ~/.claude.');
      const pick = await ui.choose('Use the sign-in that is already here?', [
        { value: 'use', label: 'Yes, use it' },
        { value: 'again', label: 'Sign in again', hint: 'for another account' },
        { value: 'api-key', label: 'API key instead' }]);
      if (pick === 'use') return 'claude-code';
      if (pick === 'api-key') return 'api-key';
      if (await this.subscriptionLogin()) return 'claude-code';
      return this.apiKeyOrRetry();
    }
    for (;;) {
      const choice = await ui.choose('How do you want to sign in to Claude?', [
        { value: 'claude-code', label: 'Claude subscription (Claude Code CLI)', hint: 'uses ~/.claude' },
        { value: 'api-key', label: 'API key', hint: 'stored in ~/.rogue/keys.json' }]);
      if (choice === 'api-key') return 'api-key';
      if (await this.subscriptionLogin()) return 'claude-code';
      return this.apiKeyOrRetry();
    }
  }

  /** A login that failed: fall back to a key rather than asking the same question forever. */
  private async apiKeyOrRetry(): Promise<'claude-code' | 'api-key'> {
    const again = await this.ui.choose('Sign in to Claude again?', [
      { value: 'key', label: 'Use an API key instead' },
      { value: 'retry', label: 'Try the sign-in again' }]);
    if (again === 'key') return 'api-key';
    return (await this.subscriptionLogin()) ? 'claude-code' : this.apiKeyOrRetry();
  }

  /** Pick a provider and get a key that works there. Null means: choose again. */
  private async place(role: Role): Promise<{ where: Omit<ModelRef, 'model'>; models: string[] } | null> {
    const { ui } = this;
    // Anything used before comes first: retyping an endpoint and its key is the annoying part.
    const before = this.settings.places();
    const rank = (p: Provider): number => (role === 'lead' ? (p.local ? 0 : p.id === 'openrouter' ? 1 : p.cli ? 3 : 2) : p.cli ? 0 : p.local ? 1 : 0);
    const id = await ui.choose(TITLE[role], [
      ...(before.length ? [{ value: 'saved', label: 'A provider you used before', hint: `${before.length} remembered` }] : []),
      ...[...PROVIDERS].sort((a, b) => rank(a) - rank(b)).map((p) => ({ value: p.id, label: p.name, hint: p.id === 'agy' ? (agyThere() ? 'runs agy in tmux' : 'agy not on PATH') : p.cli ? (claudeAvailable(this.env) ? 'uses ~/.claude' : 'claude not on PATH') : p.local ? 'on this computer' : this.settings.key({ provider: p.id, baseUrl: p.baseUrl }) ? 'key found' : undefined })),
      { value: 'custom', label: 'Custom endpoint', hint: 'any OpenAI-compatible address' }]);
    if (id === 'saved' && before.length) {
      const pick = await ui.search('Which one?', before.map((p) => ({ value: `${p.provider}|${p.baseUrl}|${p.model}`, label: label(p) })));
      const chosen = 'value' in pick ? pick.value : (() => {
        const p = before[first(before, pick.text)]!;
        return `${p.provider}|${p.baseUrl}|${p.model}`;
      })();
      const [provider_, baseUrl, model] = chosen.split('|') as [string, string, string];
      const where = { provider: provider_, baseUrl };
      // The key is still on disk, or the place would not be here.
      if (!this.settings.key(where) && !provider(provider_)?.local && provider_ !== 'custom') await this.keyFlow(provider_, baseUrl, provider(provider_));
      return { where, models: before.filter((p) => keyId(p) === keyId(where)).map((p) => p.model).concat([model]).filter((m, k, all) => all.indexOf(m) === k) };
    }
    const known = provider(id);
    if ((known?.cli && id !== 'agy') || id === 'anthropic') {
      const choice = await this.claudeAuth();
      if (choice === 'claude-code') {
        const cc = provider('claude-code')!;
        return { where: { provider: cc.id, baseUrl: cc.baseUrl }, models: [...CLAUDE_CODE_MODELS] };
      }
      const anthropic = provider('anthropic')!;
      return this.keyFlow(anthropic.id, anthropic.baseUrl, anthropic);
    }
    let baseUrl = known?.baseUrl;
    while (!baseUrl) {
      const e = endpoint(await ui.ask('Address of the endpoint (for example http://192.168.1.20:8000/v1)'));
      if ('problem' in e) ui.log('warn', e.problem); else baseUrl = e.url;
    }
    return this.keyFlow(id, baseUrl, known);
  }

  private async keyFlow(id: string, baseUrl: string, known: Provider | undefined): Promise<{ where: Omit<ModelRef, 'model'>; models: string[] } | null> {
    const { ui } = this;
    const where = { provider: id, baseUrl };
    if (baseUrl.startsWith('http:') && !isLocal(where)) ui.log('warn', 'This address is not encrypted, so others on the network could read your key and prompts.');

    let key = this.settings.key(where);
    let fresh = false;
    if (key && await ui.choose(`Use the key you already have for ${known?.name ?? baseUrl}?`, [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No, enter another' }]) === 'no') key = null;
    const needsKey = !!key || !known?.local && (known || key || await ui.choose('Does it need a key?', [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]) === 'yes');
    if (!needsKey) key = null;
    for (;;) {
      if (needsKey && !key) {
        key = (await ui.secret(`API key for ${known?.name ?? baseUrl}`, `${known?.keys ? `Create one at ${known.keys}\n` : ''}It stays hidden while you type.`)).replace(/\s/g, '');
        fresh = true;
      }
      ui.busy('Checking');
      try {
        const models = await listModels(where, key);
        ui.busy(null);
        if (key && fresh) {
          const save = await ui.choose('Save this key?', [
            { value: 'yes', label: 'Yes', hint: 'in a file on this computer that only your account can read, not encrypted' }, { value: 'no', label: 'No', hint: 'forget it when Rogue closes' }]);
          this.settings.setKey(where, key, save === 'yes');
        }
        return { where, models };
      } catch (e) {
        ui.busy(null);
        ui.log('error', (e as Error).message);
        if (e instanceof AuthError && needsKey) { key = null; if (await ui.choose('What now?', [{ value: 'key', label: 'Enter another key' }, { value: 'back', label: 'Choose another provider' }]) === 'back') return null; continue; }
        // Some custom servers have no list of models. The test call later still checks them.
        const next = await ui.choose('What now?', [{ value: 'again', label: 'Try again' }, ...(id === 'custom' ? [{ value: 'on' as const, label: 'Carry on, I will type the model name' }] : []), { value: 'back', label: 'Choose another provider' }]);
        if (next === 'back') return null;
        if (next === 'on') { if (key && fresh) this.settings.setKey(where, key, false); return { where, models: [] }; }
      }
    }
  }

  private async name(role: Role, { where, models }: { where: Omit<ModelRef, 'model'>; models: string[] }): Promise<string | null> {
    const { ui } = this;
    if (models.length === 0) {
      if (provider(where.provider)?.local) {
        ui.log('warn', where.provider === 'ollama' ? 'Ollama has no models yet. Get one in another terminal with: ollama pull <name>. Names are at https://ollama.com/search' : 'No model is loaded. Load one in LM Studio first.');
        return null;
      }
      return (await ui.ask('Name of the model')).trim() || null;
    }
    const first = (id: string): number => (where.provider === 'anthropic' || where.provider === 'claude-code' ? (CLAUDE.indexOf(id) + 1 || 9) : role === 'lead' ? (looksUncensored(id) ? 0 : 1) : 0);
    const shown = [...models].sort((a, b) => first(a) - first(b));
    if (role === 'lead' && !models.some(looksUncensored)) {
      // Saying it once, plainly, beats warning about something the user already chose on purpose.
      ui.log('info', where.provider === 'claude-code'
        ? 'Claude models are all censored, so a Claude lead declines like the workers do. That still works: the lead is the one that rewords a refused job. A local or OpenRouter uncensored model gets more past them.'
        : 'None of these has a name that uncensored models usually have. Any model can lead, but a regular one may decline things.');
    }
    for (;;) {
      const r = await ui.search(role === 'lead' ? 'Which model leads?' : 'Which model?', shown.map((m) => ({ value: m, label: m })));
      if ('value' in r) return r.value;
      const q = r.text.trim();
      if (await ui.choose(`"${q}" is not in the list. Use it anyway?`, [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]) === 'yes') return q;
    }
  }

  /** One tiny call, so a wrong choice shows up now and not halfway through a project. */
  private async works(ref: ModelRef): Promise<boolean> {
    // An API key was just used to list models, so it works. A CLI sign-in is only known to exist,
    // so ask it something small: that is what a stale or revoked login fails on.
    if (ref.provider === 'anthropic') return true;
    if (ref.provider === 'claude-code' || ref.provider === 'agy') {
      this.ui.busy(`Trying ${ref.model}`);
      try { await probe(ref.model, this.env, ref.effort); return true; }
      catch (e) {
        this.ui.busy(null);
        this.ui.log('error', (e as Error).message);
        return await this.ui.choose(`${ref.model} did not answer through the Claude Code CLI`, [{ value: 'signin', label: 'Sign in to Claude again' }, { value: 'other', label: 'Choose another' }, { value: 'keep', label: 'Use it anyway' }])
          .then(async (pick) => (pick === 'keep' ? true : pick === 'other' ? false : (await this.subscriptionLogin()) && (await this.works(ref))));
      } finally { this.ui.busy(null); }
    }
    this.ui.busy(`Trying ${ref.model}`);
    try {
      await new ChatEngine(ref, { key: async () => this.settings.key(ref), reject: () => {} }).structured('check', z.object({ ready: z.boolean() }), 'This is a connection check. Say that you are ready.', { budgetUsd: 1, signal: new AbortController().signal, spent: () => {}, log: () => {} });
      return true;
    } catch (e) {
      this.ui.busy(null);
      this.ui.log('error', (e as Error).message);
      return await this.ui.choose(`${ref.model} did not pass a test call`, [{ value: 'other', label: 'Choose another' }, { value: 'keep', label: 'Use it anyway' }]) === 'keep';
    } finally { this.ui.busy(null); }
  }
}

export const describe = (c: Config): string => (c.mode === 'single' ? `Single mode: ${label(c.main)}` : `Evil mode: ${label(c.main)} leads ${c.workers.map(label).join(', ')}`);
