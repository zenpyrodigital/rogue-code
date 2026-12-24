/**
 * Keeping a conversation small enough for the model.
 *
 * A long build outgrows the window. First, old large tool outputs are cleared biggest-first
 * (the model can call the tool again). Next, LLM compaction summarizes the older middle turns
 * into a structured handoff while keeping the system prompt and recent turns verbatim. If that
 * is unavailable or still over budget, whole turns are dropped from the front as a fallback.
 */

/** What every message needs to stay an API-shaped conversation. */
export interface Room {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
}

/** Tokens, roughly: four characters each, padded because the estimate is always low. */
export const estimate = (text: string): number => Math.ceil((text.length / 4) * (4 / 3));

export const size = (messages: readonly Room[]): number =>
  messages.reduce((n, m) => n + estimate(m.content ?? ''), 0);

const STUB = '(cut to save room: call the tool again if you need this)';

/** How many messages at the end are never cleared: the very newest, which the model just got. */
const KEEP_END = 2;

/** Old tool output is cleared, biggest first. Small ones are not worth the churn. */
const MIN_BIG = 400;

/** Clear large old tool results in place. Returns true once the conversation fits `limit`. */
export function clearOldTools(messages: Room[], limit: number): boolean {
  if (size(messages) <= limit) return true;
  const end = messages.length - KEEP_END;
  const candidates = messages
    .slice(1, Math.max(1, end))
    .filter((m) => m.role === 'tool' && (m.content ?? '').length >= MIN_BIG)
    .sort((a, b) => (b.content ?? '').length - (a.content ?? '').length);
  for (const m of candidates) {
    if (size(messages) <= limit) return true;
    m.content = STUB;
  }
  return size(messages) <= limit;
}

/**
 * Squeeze the conversation to `limit` tokens synchronously. Returns the same array, changed in place,
 * so a caller that keeps a reference sees the trimmed version.
 */
export function fit(messages: Room[], limit: number): void {
  if (clearOldTools(messages, limit)) return;

  // Still too long: drop whole turns from the front, system and newest turn always kept.
  for (;;) {
    if (size(messages) <= limit) return;
    const stop = messages.findIndex((m, i) => i > 1 && m.role === 'user');
    if (stop <= 1) return;
    messages.splice(1, stop - 1);
  }
}

const COMPACT_BASE = `Respond with plain text only — do not call any tools.

Summarize the conversation so far so work can continue without losing context. First organize your thoughts inside <analysis>...</analysis>, then write the final summary inside <summary>...</summary> covering:
1. Primary Request and Intent
2. Key Technical Concepts
3. Files and Code Sections (paths, key edits, and why they matter)
4. Errors and Fixes
5. Problem Solving
6. All User Messages (non-tool messages verbatim or nearly verbatim)
7. Pending Tasks
8. Current Work
9. Next Step (directly aligned with the latest user request)`;

/** Prompt instructing a model to summarize older turns before replacing them. */
export function compactPrompt(instructions?: string): string {
  const extra = instructions?.trim() ? `\n\nAdditional focus:\n${instructions.trim()}` : '';
  return `${COMPACT_BASE}${extra}\n\nRespond with <analysis> followed by <summary> only.`;
}

/** Strip the `<analysis>` scratchpad and unwrap `<summary>` tags. */
export function formatCompactSummary(raw: string): string {
  let out = raw.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '');
  const m = /<summary>([\s\S]*?)<\/summary>/i.exec(out);
  if (m) out = `Summary:\n${m[1]!.trim()}`;
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export function continuationMessage(summary: string, recentKept = true): string {
  const formatted = formatCompactSummary(summary);
  return [
    'This session is continuing from an earlier conversation that was compacted. The summary below covers the earlier portion:',
    '',
    formatted,
    ...(recentKept ? ['', 'Recent messages follow verbatim. Continue from where work left off without recapping the summary.'] : []),
  ].join('\n');
}

export interface CompactResult {
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
}

/**
 * Summarize the middle of a conversation in place using an LLM callback, preserving the system
 * prompt (`messages[0]`) and a clean recent suffix (never splitting a tool-result block).
 */
export async function compact(
  messages: Room[],
  summarize: (transcript: string, prompt: string) => Promise<string>,
  options: { instructions?: string; keepRecent?: number } = {},
): Promise<CompactResult> {
  const beforeTokens = size(messages);
  const keepRecent = Math.max(2, options.keepRecent ?? 4);
  const start = messages[0]?.role === 'system' ? 1 : 0;
  let split = messages.length - keepRecent;
  // Never start the preserved suffix on a `tool` message whose assistant tool_call was summarized away.
  while (split > start && messages[split]?.role === 'tool') split--;
  // Prefer starting the preserved suffix on a user turn if one sits right before split.
  if (split <= start + 1) return { compacted: false, beforeTokens, afterTokens: beforeTokens };

  const middle = messages.slice(start, split);
  const transcript = middle
    .map((m) => `${m.role.toUpperCase()}: ${(m.content ?? '').slice(0, 6000)}`)
    .join('\n\n');
  const raw = await summarize(transcript, compactPrompt(options.instructions));
  if (!raw.trim()) return { compacted: false, beforeTokens, afterTokens: beforeTokens };

  const tail = messages.slice(split);
  const note: Room = { role: 'user', content: continuationMessage(raw, tail.length > 0) };
  messages.splice(start, split - start, note);
  return { compacted: true, beforeTokens, afterTokens: size(messages) };
}
