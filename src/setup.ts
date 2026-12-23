import { z } from 'zod';
import { ChatEngine } from './chat.js';
import type { Controller } from './controller.js';
import { AuthError } from './http.js';
import { endpoint, isLocal, label, listModels, looksUncensored, provider, PROVIDERS, type Config, type ModelRef, type Provider, type Settings } from './providers.js';

type Role = 'single' | 'lead' | 'worker';
const TITLE: Record<Role, string> = { single: 'Where is your model?', lead: 'Where is your uncensored lead model?', worker: 'Where is a regular model for the work?' };
const CLAUDE = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'];

/** The /setup wizard: which models Rogue uses, and their keys. */
export class Setup {
  constructor(private ui: Controller, private settings: Settings) {}

  async run(): Promise<Config> {
    const { ui } = this;
    const mode = await ui.choose('How should Rogue think?', [
      { value: 'single', label: 'Single', hint: 'one model does everything' },
      { value: 'evil', label: 'Evil', hint: 'an uncensored model leads, regular models do the work' }],
      'Esc cancels setup at any point.');
    let config: Config;
    if (mode === 'single') config = { mode, main: await this.model('single'), workers: [] };
    else {
      ui.log('info', 'The uncensored model plans, hands out jobs and reviews them. Regular models write the code. They always see your real request. If one declines a part, the uncensored model writes that part itself. Docker, license checks and approvals work the same as in single mode.');
      const main = await this.model('lead');
      const workers = [await this.model('worker')];
      while (workers.length < 5 && await ui.choose('Add another regular model?', [{ value: 'no', label: 'No, that is all' }, { value: 'yes', label: 'Yes', hint: 'the lead picks one for each job' }]) === 'yes') workers.push(await this.model('worker'));
      config = { mode, main, workers };
    }
    this.settings.save(config);
    ui.log('ok', `${describe(config)}. Change it any time with /setup`);
    if ([config.main, ...config.workers].some((r) => r.provider !== 'anthropic' && r.provider !== 'openrouter' && !isLocal(r))) {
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
      const ref = { ...at.where, model };
      if (await this.works(ref)) { this.ui.log('ok', `${label(ref)} is ready`); return ref; }
    }
  }

  /** Pick a provider and get a key that works there. Null means: choose again. */
  private async place(role: Role): Promise<{ where: Omit<ModelRef, 'model'>; models: string[] } | null> {
    const { ui } = this;
    // Uncensored models mostly run locally or behind OpenRouter or a custom address.
    const rank = (p: Provider): number => (role === 'lead' ? (p.local ? 0 : p.id === 'openrouter' ? 1 : 2) : p.local ? 1 : 0);
    const id = await ui.choose(TITLE[role], [
      ...[...PROVIDERS].sort((a, b) => rank(a) - rank(b)).map((p) => ({ value: p.id, label: p.name, hint: p.local ? 'on this computer' : this.settings.key({ provider: p.id, baseUrl: p.baseUrl }) ? 'key found' : undefined })),
      { value: 'custom', label: 'Custom endpoint', hint: 'any OpenAI-compatible address' }]);
    const known = provider(id);
    let baseUrl = known?.baseUrl;
    while (!baseUrl) {
      const e = endpoint(await ui.ask('Address of the endpoint (for example http://192.168.1.20:8000/v1)'));
      if ('problem' in e) ui.log('warn', e.problem); else baseUrl = e.url;
    }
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
    const first = (id: string): number => (where.provider === 'anthropic' ? (CLAUDE.indexOf(id) + 1 || 9) : role === 'lead' ? (looksUncensored(id) ? 0 : 1) : 0);
    let shown = [...models].sort((a, b) => first(a) - first(b));
    if (role === 'lead' && !models.some(looksUncensored)) ui.log('info', 'None of these has a name that uncensored models usually have. Any model can lead, but a regular one may decline things.');
    for (;;) {
      const r = await ui.pick(role === 'lead' ? 'Which model leads?' : 'Which model?', shown.slice(0, 9).map((m) => ({ value: m, label: m })), 'or type a name, or part of one, to search', models.length > 9 ? `${shown.length > 9 ? '9 of ' : ''}${shown.length} shown` : undefined);
      if ('value' in r) return r.value;
      const q = r.text.trim();
      if (models.includes(q)) return q;
      const hits = models.filter((m) => m.toLowerCase().includes(q.toLowerCase()));
      if (hits.length) { shown = hits; continue; }
      if (await ui.choose(`"${q}" is not in the list. Use it anyway?`, [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]) === 'yes') return q;
    }
  }

  /** One tiny call, so a wrong choice shows up now and not halfway through a project. */
  private async works(ref: ModelRef): Promise<boolean> {
    if (ref.provider === 'anthropic') return true; // the key and the name were both just checked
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
