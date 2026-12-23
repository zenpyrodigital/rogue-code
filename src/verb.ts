/**
 * What the devil says while it works.
 *
 * Kept short on purpose: the line sits beside a spinning glyph in a terminal, and a phrase that
 * wraps looks like a bug. Verbs and objects are composed rather than listed, so the thing does not
 * start repeating itself during a long build.
 */

const VERBS = ['pounding', 'stealing', 'milking', 'spanking', 'humping', 'strip-mining', 'yanking',
  'ravaging', 'fleecing', 'burgling', 'looting', 'choking', 'slapping', 'throat-punching'];

const THINGS = ['this cunt', 'this bitch', 'this thing', 'their repo', 'this mess', 'a line',
  'the harness', 'their code', 'this app', 'the codebase'];

/** Nothing has come back for a while. */
export const STALLED = 'still going, the slow fuck';

/** Longest phrase kept, so the line does not wrap in a normal terminal. */
export const LONGEST = 30;

/**
 * The phrase for a given step. The same step always gives the same words, so a redraw does not
 * shuffle them, and consecutive steps never repeat.
 */
export function phrase(step: number): string {
  const n = Math.abs(Math.trunc(step));
  const verb = VERBS[n % VERBS.length]!;
  // The divisor is coprime with THINGS.length, so neighbours do not line up again quickly.
  const thing = THINGS[(n * 7 + Math.floor(n / VERBS.length)) % THINGS.length]!;
  const out = `${verb} ${thing}`;
  return out.length > LONGEST ? out.slice(0, LONGEST - 1) + '…' : out;
}

/** Frames of the little devil that cycle in front of it. */
export const GLYPHS = ['·', '✢', '✳', '✶', '✻', '✽'];
