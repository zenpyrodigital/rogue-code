import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BudgetError, BUILD, RefusalError, SYSTEM, type Auth, type BuildJob, type CallContext, type Engine } from './engine.js';
import { AuthError, HttpError, post } from './http.js';
import { askClaudeCode, isLocal, label, type ModelRef } from './providers.js';
import { buildTools } from './tools.js';

interface Call { id: string; type: 'function'; function: { name: string; arguments: string } }
type Message = { role: 'system' | 'user'; content: string } | { role: 'assistant'; content: string | null; tool_calls?: Call[] } | { role: 'tool'; tool_call_id: string; content: string };
interface Reply { choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null; tool_calls?: Call[] } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number } }

const MAX_TURNS = 150;
const MAX_CHARS = 240_000;
/** Dollars per token, used when a provider does not say what a call cost. High on purpose, so a spend limit stops early rather than late. */
const GUESS = { in: 5e-6, out: 25e-6 };

/** Any model behind an OpenAI-style chat completions address: most providers, custom servers and local models. */
export class ChatEngine implements Engine {
  private sessions = new Map<string, Message[]>();
  private format: 'json_schema' | 'json_object' | 'none' = 'json_schema';
  constructor(private ref: ModelRef, private auth: Auth) {}

  private async chat(messages: Message[], extra: Record<string, unknown>, ctx: CallContext, spent: { usd: number }, cwd?: string) {
    if (spent.usd >= ctx.budgetUsd) throw new BudgetError('Spend limit reached');
    if (this.ref.provider === 'claude-code') {
      const prompt = messages.map((m) => `${m.role.toUpperCase()}: ${m.content ?? ''}`).join('\n\n');
      const r = await askClaudeCode({ prompt, model: this.ref.model, cwd, signal: ctx.signal });
      spent.usd += r.costUsd;
      ctx.spent(r.costUsd);
      ctx.tokens?.(r.usage.output_tokens ?? r.text.length / 4);
      return { role: 'assistant' as const, content: r.text, tool_calls: undefined, cut: false };
    }
    const key = await this.auth.key();
    let r: Reply;
    try {
      r = await post(`${this.ref.baseUrl}/chat/completions`, key ? { authorization: `Bearer ${key}` } : {},
        { model: this.ref.model, messages, ...extra, ...(this.ref.provider === 'openrouter' ? { usage: { include: true } } : {}) }, ctx.signal) as Reply;
    } catch (e) { if (e instanceof AuthError) this.auth.reject(); throw e; }
    const u = r.usage;
    const usd = isLocal(this.ref) ? 0 : u?.cost ?? (u?.prompt_tokens ?? 0) * GUESS.in + (u?.completion_tokens ?? 0) * GUESS.out;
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

  async build(job: BuildJob, ctx: CallContext) {
    const session = job.session ?? randomUUID();
    const messages = this.sessions.get(session) ?? [{ role: 'system', content: BUILD.replace('through Write', 'with write_file') } as Message];
    this.sessions.set(session, messages);
    messages.push({ role: 'user', content: job.prompt });
    const tools = buildTools(job, ctx);
    const spec = tools.map((t) => { const { $schema: _, ...parameters } = z.toJSONSchema(t.schema) as Record<string, unknown>; return { type: 'function', function: { name: t.name, description: t.description, parameters } }; });
    const spent = { usd: 0 };
    let usedTools = messages.some((m) => m.role === 'tool');
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      shorten(messages);
      const m = await this.chat(messages, { tools: spec }, ctx, spent, job.root);
      const calls = m.tool_calls ?? [];
      messages.push({ role: 'assistant', content: m.content ?? (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) });
      const said = visible(m.content ?? '');
      if (said) ctx.log('agent', said);
      if (calls.length === 0) {
        if (m.cut) { messages.push({ role: 'user', content: 'Your answer was cut off. Carry on, in smaller steps.' }); continue; }
        if (!usedTools && this.ref.provider !== 'claude-code' && !/DECLINED:/.test(said)) { usedTools = true; messages.push({ role: 'user', content: 'Nothing has changed yet. Use the tools to do the work, then say what you built.' }); continue; }
        return { session, summary: said };
      }
      usedTools = true;
      for (const c of calls) {
        let out: string;
        try {
          if (ctx.signal.aborted) throw new Error('Stopped');
          const t = tools.find((x) => x.name === c.function.name);
          if (!t) throw new Error(`There is no tool called ${c.function.name}`);
          let raw: unknown;
          try { raw = JSON.parse(c.function.arguments || '{}'); } catch { throw new Error('The arguments were not valid JSON'); }
          const args = t.schema.safeParse(raw);
          if (!args.success) throw new Error(z.prettifyError(args.error));
          out = await t.run(args.data as never);
        } catch (e) { out = `Error: ${(e as Error).message}`; }
        messages.push({ role: 'tool', tool_call_id: c.id, content: out });
      }
      if (ctx.signal.aborted) throw new Error('Stopped');
      const notes = job.notes();
      if (notes.length) messages.push({ role: 'user', content: `The user just sent this message. Take it into account now:\n${notes.join('\n')}` });
    }
    throw new Error(`No result after ${MAX_TURNS} turns`);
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

/** Forget the oldest tool results once a conversation gets long, so it still fits the model. */
function shorten(messages: Message[]): void {
  let size = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
  for (const m of messages.slice(0, -6)) {
    if (size <= MAX_CHARS) return;
    if (m.role === 'tool' && m.content.length > 200) { size -= m.content.length; m.content = '(removed to save room: call the tool again if you need this)'; }
  }
}
