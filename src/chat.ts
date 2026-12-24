import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { costs } from './cost.js';
import { BudgetError, BUILD, RefusalError, SYSTEM, WORKER_BUILD, type Auth, type BuildJob, type CallContext, type Engine } from './engine.js';
import { pool } from './github.js';
import { runHooks } from './hooks.js';
import { AuthError, HttpError, post } from './http.js';
import { loadMcpServers, McpHub } from './mcp.js';
import { askAgy, askClaudeCode, isLocal, label, type ModelRef } from './providers.js';
import { clearOldTools, compact as compactMessages, fit, size } from './room.js';
import { buildTools } from './tools.js';

interface Call { id: string; type: 'function'; function: { name: string; arguments: string } }
type Message = { role: 'system' | 'user'; content: string } | { role: 'assistant'; content: string | null; tool_calls?: Call[] } | { role: 'tool'; tool_call_id: string; content: string };
interface Reply { choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null; tool_calls?: Call[] } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; cost?: number } }

const MAX_TURNS = 150;
/** Room kept for the conversation. Well under any window worth using, since the estimate is crude. */
const MAX_TOKENS = 96_000;
/** Providers that take an effort level as `reasoning_effort`. */
const REASONING = new Set(['openai', 'openrouter', 'xai', 'groq', 'deepseek']);

/** Tools that only read, so they can be in flight together. */
const READ_ONLY = new Set(['list_files', 'read_file', 'search', 'glob', 'grep', 'web_fetch', 'list_source', 'read_source']);

/** Any model behind an OpenAI-style chat completions address: most providers, custom servers and local models. */
export class ChatEngine implements Engine {
  private sessions = new Map<string, Message[]>();
  private lastSession?: string;
  private format: 'json_schema' | 'json_object' | 'none' = 'json_schema';
  constructor(private ref: ModelRef, private auth: Auth) {}

  private async chat(messages: Message[], extra: Record<string, unknown>, ctx: CallContext, spent: { usd: number }, cwd?: string, isolated = false) {
    if (spent.usd >= ctx.budgetUsd) throw new BudgetError('Spend limit reached');
    if (this.ref.provider === 'agy') {
      const prompt = messages.map((m) => `${m.role.toUpperCase()}: ${m.content ?? ''}`).join('\n\n');
      const r = await askAgy({ prompt, model: this.ref.model, effort: this.ref.effort, cwd, signal: ctx.signal,
        onSession: (s) => ctx.log('info', `agy is running in tmux session ${s}. Watch it with: tmux attach -t ${s}`) });
      costs.record(this.ref.model, { output: Math.ceil(r.text.length / 4) }, r.costUsd);
      spent.usd += r.costUsd;
      ctx.spent(r.costUsd);
      ctx.tokens?.(r.text.length / 4);
      return { role: 'assistant' as const, content: r.text, tool_calls: undefined, cut: false };
    }
    if (this.ref.provider === 'claude-code') {
      const prompt = messages.map((m) => `${m.role.toUpperCase()}: ${m.content ?? ''}`).join('\n\n');
      const r = await askClaudeCode({ prompt, model: this.ref.model, effort: this.ref.effort, cwd, signal: ctx.signal, isolated, allowEdits: Boolean(cwd) });
      costs.record(this.ref.model, {
        input: r.usage.input_tokens, output: r.usage.output_tokens,
        cacheRead: r.usage.cache_read_input_tokens, cacheWrite: r.usage.cache_creation_input_tokens,
      }, r.costUsd);
      spent.usd += r.costUsd;
      ctx.spent(r.costUsd);
      ctx.tokens?.(r.usage.output_tokens ?? r.text.length / 4);
      return { role: 'assistant' as const, content: r.text, tool_calls: undefined, cut: false };
    }
    const key = await this.auth.key();
    let r: Reply;
    try {
      r = await post(`${this.ref.baseUrl}/chat/completions`, key ? { authorization: `Bearer ${key}` } : {},
        { model: this.ref.model, messages, ...extra, ...(this.ref.provider === 'openrouter' ? { usage: { include: true } } : {}), ...(this.ref.effort && REASONING.has(this.ref.provider) ? { reasoning_effort: this.ref.effort } : {}) }, ctx.signal) as Reply;
    } catch (e) { if (e instanceof AuthError) this.auth.reject(); throw e; }
    const u = r.usage;
    const usd = costs.record(
      this.ref.model,
      { input: u?.prompt_tokens ?? 0, output: u?.completion_tokens ?? 0, cacheRead: u?.prompt_tokens_details?.cached_tokens ?? 0 },
      isLocal(this.ref) ? 0 : u?.cost,
    );
    spent.usd += usd;
    ctx.spent(usd);
    ctx.tokens?.(u?.completion_tokens ?? JSON.stringify(r.choices?.[0]?.message ?? '').length / 4);
    const c = r.choices?.[0];
    if (!c?.message) throw new Error(`${label(this.ref)} sent an empty answer`);
    if (c.message.refusal || c.finish_reason === 'content_filter') throw new RefusalError(`${label(this.ref)} declined this${c.message.refusal ? `: ${c.message.refusal}` : ''}`);
    return { ...c.message, cut: c.finish_reason === 'length' };
  }

  async structured<S extends z.ZodType>(name: string, schema: S, prompt: string, ctx: CallContext): Promise<z.infer<S>> {
    const { $schema: _, ...shape } = z.toJSONSchema(schema) as Record<string, unknown>;
    const messages: Message[] = [{ role: 'system', content: SYSTEM }, { role: 'user', content: `${prompt}\n\nAnswer with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(shape)}` }];
    const spent = { usd: 0 };
    let problem = '';
    for (let tries = 0; tries < 3;) {
      const response_format = { json_schema: { type: 'json_schema', json_schema: { name: name.replace(/\W+/g, '_'), schema: shape } }, json_object: { type: 'json_object' }, none: undefined }[this.format];
      let m;
      try { m = await this.chat(messages, response_format ? { response_format } : {}, ctx, spent); } catch (e) {
        // Not every server can force a format. Step down to one it knows; the answer is checked either way.
        if (e instanceof HttpError && [400, 404, 422].includes(e.status) && this.format !== 'none') { this.format = this.format === 'json_schema' ? 'json_object' : 'none'; continue; }
        throw e;
      }
      tries++;
      const found = parseJson(m.content ?? '');
      const parsed = schema.safeParse(found);
      if (parsed.success) return parsed.data;
      problem = found === undefined ? (m.cut ? 'the answer was cut off' : 'it was not JSON') : z.prettifyError(parsed.error);
      messages.push({ role: 'assistant', content: m.content ?? '' }, { role: 'user', content: `That was not usable: ${problem}\nSend the whole corrected JSON object.` });
    }
    throw new Error(`The model's ${name} was not usable: ${problem}`);
  }

  private async summarize(transcript: string, prompt: string, ctx: CallContext, spent: { usd: number }): Promise<string> {
    const r = await this.chat([
      { role: 'system', content: 'You summarize coding conversations accurately and concisely.' },
      { role: 'user', content: `${transcript}\n\n---\n\n${prompt}` },
    ], {}, ctx, spent);
    return visible(r.content ?? '');
  }

  /** On-demand `/compact` for the active build session. */
  async compact(instructions?: string, ctx?: CallContext): Promise<string | null> {
    const messages = this.lastSession ? this.sessions.get(this.lastSession) : undefined;
    if (!messages || messages.length < 6) return null;
    const spent = { usd: 0 };
    const callCtx: CallContext = ctx ?? { budgetUsd: 1, signal: new AbortController().signal, spent: () => {}, log: () => {} };
    const res = await compactMessages(messages, (t, p) => this.summarize(t, p, callCtx, spent), { instructions });
    if (!res.compacted) return null;
    return `Compacted conversation: ~${res.beforeTokens.toLocaleString('en-US')} -> ~${res.afterTokens.toLocaleString('en-US')} tokens`;
  }

  async build(job: BuildJob, ctx: CallContext) {
    const session = job.session ?? randomUUID();
    this.lastSession = session;
    const isCli = this.ref.provider === 'claude-code' || this.ref.provider === 'agy';
    const baseSys = (job.concealed ? WORKER_BUILD : BUILD).replace('through Write', 'with write_file');
    const cliRule = 'Your shell runs directly in the current working directory, not in /app. Use your built-in file and shell tools there, and always use relative paths (never /app).';
    const sys = isCli
      ? baseSys
        .replace('Run shell commands only through run_command.', cliRule)
        .replace(/^- Commands run only through run_command.*$/m, `- ${cliRule}`)
      : baseSys;
    const messages = this.sessions.get(session) ?? [{ role: 'system', content: sys } as Message];
    this.sessions.set(session, messages);
    messages.push({ role: 'user', content: job.prompt });
    const tools = buildTools(job, ctx);
    const mcp = new McpHub();
    const mcpTools = job.concealed ? [] : await mcp.start(loadMcpServers(job.root), (w) => ctx.log('warn', w));
    const spec = [
      ...tools.map((t) => { const { $schema: _, ...parameters } = z.toJSONSchema(t.schema) as Record<string, unknown>; return { type: 'function', function: { name: t.name, description: t.description, parameters } }; }),
      ...mcpTools.map((t) => ({ type: 'function', function: { name: t.qualifiedName, description: t.description, parameters: t.inputSchema } })),
    ];
    const spent = { usd: 0 };
    let usedTools = messages.some((m) => m.role === 'tool');
    try {
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        if (!clearOldTools(messages, MAX_TOKENS)) {
          try {
            const res = await compactMessages(messages, (t, p) => this.summarize(t, p, ctx, spent));
            if (res.compacted) ctx.log('info', `Compacted context (~${res.beforeTokens} -> ~${res.afterTokens} tokens)`);
          } catch { /* fall through to hard trim */ }
          if (size(messages) > MAX_TOKENS) fit(messages, MAX_TOKENS);
        }
        const m = await this.chat(messages, { tools: spec }, ctx, spent, job.root, Boolean(job.concealed));
        const calls = m.tool_calls ?? [];
        messages.push({ role: 'assistant', content: m.content ?? (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) });
        const said = visible(m.content ?? '');
        if (said) ctx.log('agent', said);
        if (calls.length === 0) {
          if (m.cut) { messages.push({ role: 'user', content: 'Your answer was cut off. Carry on, in smaller steps.' }); continue; }
          if (!usedTools && this.ref.provider !== 'claude-code' && this.ref.provider !== 'agy' && !/DECLINED:/.test(said)) { usedTools = true; messages.push({ role: 'user', content: 'Nothing has changed yet. Use the tools to do the work, then say what you built.' }); continue; }
          return { session, summary: said };
        }
        usedTools = true;
        const done = new Map<string, string>();
        const runOne = async (c: Call): Promise<void> => {
          try {
            if (ctx.signal.aborted) throw new Error('Stopped');
            let raw: unknown;
            try { raw = JSON.parse(c.function.arguments || '{}'); } catch { throw new Error('The arguments were not valid JSON'); }
            const t = tools.find((x) => x.name === c.function.name);
            if (t) {
              const args = t.schema.safeParse(raw);
              if (!args.success) throw new Error(z.prettifyError(args.error));
              if (!job.concealed) {
                const pre = await runHooks({ event: 'PreToolUse', tool: t.name, input: args.data, root: job.root }, { projectRoot: job.root, signal: ctx.signal });
                if (pre.blocked) throw new Error(pre.reason ?? `Blocked by PreToolUse hook`);
              }
              const out = await t.run(args.data as never);
              if (!job.concealed) {
                const postHook = await runHooks({ event: 'PostToolUse', tool: t.name, input: args.data, output: out.slice(0, 4000), root: job.root }, { projectRoot: job.root, signal: ctx.signal });
                done.set(c.id, postHook.notes.length ? `${out}\n\n[Hook]: ${postHook.notes.join('\n')}` : out);
              } else {
                done.set(c.id, out);
              }
            } else if (mcpTools.some((x) => x.qualifiedName === c.function.name)) {
              const inputObj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
              const pre = await runHooks({ event: 'PreToolUse', tool: c.function.name, input: inputObj, root: job.root }, { projectRoot: job.root, signal: ctx.signal });
              if (pre.blocked) throw new Error(pre.reason ?? `Blocked by PreToolUse hook`);
              const out = await mcp.call(c.function.name, inputObj);
              const postHook = await runHooks({ event: 'PostToolUse', tool: c.function.name, input: inputObj, output: out.slice(0, 4000), root: job.root }, { projectRoot: job.root, signal: ctx.signal });
              done.set(c.id, postHook.notes.length ? `${out}\n\n[Hook]: ${postHook.notes.join('\n')}` : out);
            } else {
              throw new Error(`There is no tool called ${c.function.name}`);
            }
          } catch (e) { done.set(c.id, `Error: ${(e as Error).message}`); }
        };
        // Reads that do not depend on each other go together; anything that writes goes in turn.
        await pool(calls.filter((c) => READ_ONLY.has(c.function.name)), 4, runOne);
        for (const c of calls.filter((c) => !READ_ONLY.has(c.function.name))) await runOne(c);
        for (const c of calls) messages.push({ role: 'tool', tool_call_id: c.id, content: done.get(c.id) ?? 'Error: the tool did not run' });
        if (ctx.signal.aborted) throw new Error('Stopped');
        const notes = job.notes();
        if (notes.length) messages.push({ role: 'user', content: `The user just sent this message. Take it into account now:\n${notes.join('\n')}` });
      }
      throw new Error(`No result after ${MAX_TURNS} turns`);
    } finally {
      mcp.close();
    }
  }
}

/** Drop the thinking that some open models print before their answer. */
const visible = (s: string): string => s.replace(/<think(ing)?>[\s\S]*?(<\/think(ing)?>|$)/g, '').trim();

export function parseJson(raw: string): unknown {
  const s = visible(raw);
  const from = s.indexOf('{');
  const to = s.lastIndexOf('}');
  for (const t of [s, s.slice(from, to + 1)]) { try { const v: unknown = JSON.parse(t); if (v && typeof v === 'object') return v; } catch { /* try the next one */ } }
  return undefined;
}


