import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ask as agyAsk } from './agy.js';
import { ask as claudeAsk, type AskResult } from './claude-cli.js';
import { get } from './http.js';
import { writeAtomic } from './store.js';

export interface Provider {
  id: string; name: string; baseUrl: string;
  /** Environment variable that may already hold a key. */
  env?: string;
  /** Where to create a key. */
  keys?: string;
  local?: boolean;
  /** Uses the local Claude Code CLI and its subscription login instead of an API key. */
  cli?: boolean;
  ask?: (args: { prompt: string; model: string; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<AskResult>;
}

/** All but Anthropic speak OpenAI's chat completions format. */
export const PROVIDERS: Provider[] = [
  { id: 'claude-code', name: 'Claude subscription (Claude Code CLI)', baseUrl: 'https://claude.ai', cli: true, ask: (args) => askClaudeCode(args) },
  { id: 'agy', name: 'Antigravity (agy, run inside tmux)', baseUrl: 'https://antigravity.local', cli: true, ask: (args) => askAgy(args) },
  { id: 'anthropic', name: 'Anthropic (Claude)', baseUrl: 'https://api.anthropic.com/v1', env: 'ANTHROPIC_API_KEY', keys: 'https://platform.claude.com' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY', keys: 'https://platform.openai.com/api-keys' },
  { id: 'google', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', env: 'GEMINI_API_KEY', keys: 'https://aistudio.google.com/apikey' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY', keys: 'https://openrouter.ai/keys' },
  { id: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', env: 'MISTRAL_API_KEY', keys: 'https://console.mistral.ai/api-keys' },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY', keys: 'https://console.groq.com/keys' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', env: 'DEEPSEEK_API_KEY', keys: 'https://platform.deepseek.com/api_keys' },
  { id: 'xai', name: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1', env: 'XAI_API_KEY', keys: 'https://console.x.ai' },
  { id: 'together', name: 'Together AI', baseUrl: 'https://api.together.xyz/v1', env: 'TOGETHER_API_KEY', keys: 'https://api.together.ai/settings/api-keys' },
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', local: true },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', local: true },
];
export const provider = (id: string): Provider | undefined => PROVIDERS.find((p) => p.id === id);

/** How a user authenticates with Claude: subscription via Claude Code CLI, or an API key. */
export const AuthMode = z.enum(['claude-code', 'subscription', 'api-key']);
export type AuthMode = z.infer<typeof AuthMode>;

/** One model somewhere. `provider` is an id from the list above, or "custom". */
/** How hard a model is told to think. Only used where the provider understands it. */
export const Effort = z.enum(['low', 'medium', 'high']);
export type Effort = z.infer<typeof Effort>;
/** The thinking budget each level means, in tokens. */
export const EFFORT_TOKENS: Record<Effort, number> = { low: 2_000, medium: 8_000, high: 24_000 };

/** Providers that understand an effort level at all. Local servers and plain addresses mostly do not. */
export const takesEffort = (r: { provider: string }): boolean =>
  r.provider === 'claude-code' || r.provider === 'agy' || r.provider === 'anthropic' || ['openai', 'openrouter', 'xai', 'groq', 'deepseek'].includes(r.provider);

export const ModelRef = z.object({ provider: z.string(), baseUrl: z.url(), model: z.string().min(1), effort: Effort.optional() });
export type ModelRef = z.infer<typeof ModelRef>;

export const Config = z.object({
  mode: z.enum(['single', 'evil']),
  /** Auth choice recorded during setup. */
  auth: AuthMode.optional(),
  /** Does everything in single mode. In evil mode it plans, hands out work and reviews. */
  main: ModelRef,
  /** Evil mode only: the regular models that do the work. */
  workers: z.array(ModelRef).default([]),
  /** Rewrite borrowed code (comments, formatting, local names) so it is harder to recognise. */
  disguise: z.boolean().optional(),
}).refine((c) => c.mode === 'single' || c.workers.length > 0, 'Evil mode needs at least one worker model');
export type Config = z.infer<typeof Config>;

const host = (url: string): string => new URL(url).hostname.replace(/^\[|\]$/g, '');
export const isLocal = (ref: { baseUrl: string }): boolean => ['localhost', '127.0.0.1', '::1'].includes(host(ref.baseUrl));
export const label = (r: ModelRef): string => `${r.model} (${provider(r.provider)?.name ?? host(r.baseUrl)})`;
/** Keys belong to a provider, or to one exact custom address, so a key is never sent anywhere else. */
export const keyId = (r: { provider: string; baseUrl: string }): string => (r.provider === 'custom' ? `custom ${r.baseUrl}` : r.provider);

/** A model that worked once, kept so it can be offered again without retyping it. */
export const Place = z.object({ provider: z.string(), baseUrl: z.url(), model: z.string().min(1) });
export type Place = z.infer<typeof Place>;

/** Tidy an address people paste, or say what is wrong with it. */
export function endpoint(text: string): { url: string } | { problem: string } {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `http://${text.trim()}`); } catch { return { problem: 'That is not a web address. Example: http://192.168.1.20:8000/v1' }; }
  if (u.username || u.password) return { problem: 'Leave the password out of the address. Rogue asks for the key next.' };
  return { url: (u.origin + u.pathname).replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '') };
}

/** Setup and keys, in ~/.rogue. Keys are in their own file that only this user can read. */
export class Settings {
  private kept = new Map<string, string>();
  private refused = new Set<string>();
  constructor(private home = join(homedir(), '.rogue'), private env: NodeJS.ProcessEnv = process.env) {}

  get configFile(): string { return join(this.home, 'config.json'); }
  get keysFile(): string { return join(this.home, 'keys.json'); }

  config(): Config | null {
    let raw: string;
    try { raw = readFileSync(this.configFile, 'utf8'); } catch { return null; }
    let data: unknown;
    try { data = JSON.parse(raw); } catch { /* reported below */ }
    const c = Config.safeParse(data);
    if (!c.success) throw new Error(`${this.configFile} is not usable. Run /setup to write it again.`);
    return c.data;
  }
  save(c: Config): void { writeAtomic(this.configFile, JSON.stringify(c, null, 2) + '\n'); }

  private stored(): Record<string, string> { try { return JSON.parse(readFileSync(this.keysFile, 'utf8')) as Record<string, string>; } catch { return {}; } }

  /** A key typed in this session wins, then a saved one, then the environment. */
  key(r: { provider: string; baseUrl: string }): string | null {
    const id = keyId(r);
    const name = provider(r.provider)?.env;
    return [this.kept.get(id), this.stored()[id], name && this.env[name]].find((k) => k && !this.refused.has(k)) || null;
  }
  setKey(r: { provider: string; baseUrl: string }, key: string, save: boolean): void {
    const id = keyId(r);
    this.refused.delete(key);
    this.kept.set(id, key);
    const all = this.stored();
    if (save) all[id] = key; else if (id in all) delete all[id]; else return;
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    chmodSync(this.home, 0o700);
    writeAtomic(this.keysFile, JSON.stringify(all, null, 2) + '\n', 0o600);
  }
  refuse(key: string): void { this.refused.add(key); }

  // ---- Places used before, so they come back ----

  private get placesFile(): string { return join(this.home, 'places.json'); }

  /** Providers and models used before, newest first. Custom endpoints in particular are easy to lose. */
  places(): Place[] {
    let raw: string;
    try { raw = readFileSync(this.placesFile, 'utf8'); } catch { return []; }
    try {
      const list = JSON.parse(raw) as unknown;
      return z.array(Place).safeParse(list).data?.slice(0, 40) ?? [];
    } catch { return []; }
  }

  /** Note a model that worked, so /model and /setup can offer it again. */
  remember(r: ModelRef): void {
    const id = keyId(r);
    const rest = this.places().filter((p) => keyId(p) !== id);
    const list = [{ provider: r.provider, baseUrl: r.baseUrl, model: r.model }, ...rest].slice(0, 40);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writeAtomic(this.placesFile, JSON.stringify(list, null, 2) + '\n', 0o600);
  }
}

export const CLAUDE_CODE_MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'];

/** The models a key can use. Also the cheapest way to find out whether the key works. */
export async function listModels(r: { provider: string; baseUrl: string }, key: string | null, signal?: AbortSignal): Promise<string[]> {
  if (r.provider === 'claude-code') return [...CLAUDE_CODE_MODELS];
  if (r.provider === 'agy') return [];

  const headers: Record<string, string> = r.provider === 'anthropic' ? { 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' } : key ? { authorization: `Bearer ${key}` } : {};
  // OpenRouter lists its models to anyone, so ask about the key itself first.
  if (r.provider === 'openrouter') await get(`${r.baseUrl}/key`, headers, signal);
  const out = await get(`${r.baseUrl}/models${r.provider === 'anthropic' ? '?limit=100' : ''}`, headers, signal) as { data?: { id?: unknown; created?: number }[] } | { id?: unknown; created?: number }[];
  const all = (Array.isArray(out) ? out : out.data ?? []).filter((m): m is { id: string; created?: number } => typeof m.id === 'string');
  return [...all].sort((a, b) => (b.created ?? 0) - (a.created ?? 0)).map((m) => m.id.replace(/^models\//, ''))
    .filter((id) => !/embed|whisper|tts|audio|image|dall-e|moderation|transcri|realtime|rerank|sora|veo|imagen|guard/i.test(id));
}

export interface ProviderResult {
  text: string;
  costUsd: number;
  usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

/** Call `agy` in a tmux session and map its output to the shared result shape. */
export async function askAgy(args: { prompt: string; model: string; effort?: Effort; cwd?: string; signal?: AbortSignal; onSession?: (name: string) => void }): Promise<ProviderResult> {
  const r = await agyAsk({ prompt: args.prompt, model: args.model, effort: args.effort, cwd: args.cwd ?? process.cwd(), signal: args.signal, onSession: args.onSession });
  return { text: r.text, costUsd: r.costUsd, usage: {} };
}

/** Call the Claude Code CLI provider and map its output to the shared result shape. */
export async function askClaudeCode(args: { prompt: string; model: string; effort?: Effort; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; isolated?: boolean; allowEdits?: boolean }): Promise<ProviderResult> {
  const r = await claudeAsk(args);
  return { text: r.text, costUsd: r.costUsd, usage: r.usage };
}

/** Names that uncensored models usually go by. Only used to list them first. */
export const looksUncensored = (id: string): boolean => /uncensored|abliterat|dolphin|heretic|hermes|venice|unfiltered|lexi|wizard-vicuna/i.test(id);
