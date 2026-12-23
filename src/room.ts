/**
 * Keeping a conversation small enough for the model.
 *
 * A long build outgrows the window, and dropping the oldest thing is not always right: tool output
 * is what fills it, and the model can ask for it again, while the user's own words cannot be asked
 * for again. So old tool output is cleared first, whole turns are dropped only after that, and the
 * system prompt and the newest turn are never touched.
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

/**
 * Squeeze the conversation to `limit` tokens. Returns the same array, changed in place, so a
 * caller that keeps a reference sees the trimmed version.
 */
export function fit(messages: Room[], limit: number): void {
  if (size(messages) <= limit) return;

  const end = messages.length - KEEP_END;
  const candidates = messages
    .slice(1, Math.max(1, end))
    .filter((m) => m.role === 'tool' && (m.content ?? '').length >= MIN_BIG)
    .sort((a, b) => (b.content ?? '').length - (a.content ?? '').length);
  for (const m of candidates) {
    if (size(messages) <= limit) return;
    m.content = STUB;
  }

  // Still too long: drop whole turns from the front, system and newest turn always kept.
  for (;;) {
    if (size(messages) <= limit) return;
    const stop = messages.findIndex((m, i) => i > 1 && m.role === 'user');
    if (stop <= 1) return;
    messages.splice(1, stop - 1);
  }
}
