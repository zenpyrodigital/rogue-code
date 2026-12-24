/**
 * Per-model token pricing and session spend breakdown.
 *
 * Known paid models use published per-million-token rates; unknown paid models fall back
 * to a high rate ($5/$25) so spend limits stop early rather than late.
 */

export interface ModelRate {
  /** USD per 1M tokens. */
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface TokenUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
  calls: number;
}

const FALLBACK: ModelRate = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };

/** Ordered from specific to general so mini/flash variants match before base names. */
const RATES: [RegExp, ModelRate][] = [
  // Anthropic Claude
  [/claude[-_.]?haiku[-_.]?3[-_.]?5|claude[-_.]?3[-_.]?5[-_.]?haiku/, { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 }],
  [/claude[-_.]?(?:haiku|\d+(?:[-_.]\d+)?[-_.]?haiku)/, { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }],
  [/claude[-_.]?opus[-_.]?4(?:[-_.]?[01])?(?![-_.\d])|claude[-_.]?4(?:[-_.]?[01])?[-_.]?opus/, { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }],
  [/claude[-_.]?(?:opus|\d+(?:[-_.]\d+)?[-_.]?opus)/, { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
  [/claude[-_.]?(?:sonnet|\d+(?:[-_.]\d+)?[-_.]?sonnet)/, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
  // OpenAI
  [/\bgpt[-_.]?(?:4\.1|5)[-_.]?nano\b/, { input: 0.1, output: 0.4, cacheRead: 0.025 }],
  [/\bgpt[-_.]?(?:4o|4\.1|5)[-_.]?mini\b/, { input: 0.15, output: 0.6, cacheRead: 0.075 }],
  [/\bgpt[-_.]?4o\b/, { input: 2.5, output: 10, cacheRead: 1.25 }],
  [/\bgpt[-_.]?(?:4\.1|5)\b/, { input: 2, output: 8, cacheRead: 0.5 }],
  [/\bo[134][-_.]?mini\b/, { input: 1.1, output: 4.4, cacheRead: 0.55 }],
  [/\bo[13]\b/, { input: 10, output: 40, cacheRead: 2.5 }],
  // Google Gemini
  [/gemini[-_.]?(?:2\.0|2\.5|3)[-_.]?flash[-_.]?lite/, { input: 0.075, output: 0.3 }],
  [/gemini[-_.]?(?:2\.0|2\.5|3)[-_.]?flash/, { input: 0.15, output: 0.6, cacheRead: 0.0375 }],
  [/gemini[-_.]?(?:2\.5|3)[-_.]?pro/, { input: 1.25, output: 10, cacheRead: 0.31 }],
  // DeepSeek
  [/deepseek[-_.]?(?:r1|reasoner)/, { input: 0.55, output: 2.19, cacheRead: 0.14 }],
  [/deepseek[-_.]?(?:v3|chat|coder)/, { input: 0.27, output: 1.1, cacheRead: 0.07 }],
  // xAI Grok
  [/grok[-_.]?\d+[-_.]?mini/, { input: 0.3, output: 0.5 }],
  [/grok[-_.]?[34]/, { input: 3, output: 15 }],
  // Mistral
  [/mistral[-_.]?large/, { input: 2, output: 6 }],
  [/mistral[-_.]?small|codestral|devstral/, { input: 0.2, output: 0.6 }],
];

/** Strip provider prefixes like `anthropic/` and trailing snapshot dates like `-20250929`. */
export function canonicalModel(model: string): string {
  return model.trim().toLowerCase().replace(/^[^/]+\//, '').replace(/-\d{8}$/, '').replace(/:.*$/, '');
}

export function modelRate(model: string): { rate: ModelRate; known: boolean } {
  const name = canonicalModel(model);
  for (const [re, rate] of RATES) if (re.test(name)) return { rate, known: true };
  return { rate: FALLBACK, known: false };
}

export function calculateCost(model: string, usage: TokenUsage): { usd: number; known: boolean } {
  const { rate, known } = modelRate(model);
  const usd =
    ((usage.input ?? 0) / 1_000_000) * rate.input +
    ((usage.output ?? 0) / 1_000_000) * rate.output +
    ((usage.cacheRead ?? 0) / 1_000_000) * (rate.cacheRead ?? rate.input * 0.1) +
    ((usage.cacheWrite ?? 0) / 1_000_000) * (rate.cacheWrite ?? rate.input * 1.25);
  return { usd, known };
}

export function formatUsd(usd: number): string {
  return `$${usd >= 0.5 || usd === 0 ? usd.toFixed(2) : usd.toFixed(4)}`;
}

const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');

/** Tracks token counts and USD spend per model for the running session. */
export class CostTracker {
  private byModel = new Map<string, ModelTotals>();
  private unknown = false;
  /** Optional listener invoked on every recorded call (used by evil-mode workers to forward usage). */
  onRecord?: (model: string, usage: TokenUsage, usd: number) => void;

  record(model: string, usage: TokenUsage, reportedUsd?: number): number {
    const key = canonicalModel(model) || 'unknown';
    const est = calculateCost(key, usage);
    const usd = reportedUsd ?? est.usd;
    if (reportedUsd === undefined && !est.known) this.unknown = true;
    const prev = this.byModel.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, calls: 0 };
    prev.input += usage.input ?? 0;
    prev.output += usage.output ?? 0;
    prev.cacheRead += usage.cacheRead ?? 0;
    prev.cacheWrite += usage.cacheWrite ?? 0;
    prev.usd += usd;
    prev.calls += 1;
    this.byModel.set(key, prev);
    this.onRecord?.(key, usage, usd);
    return usd;
  }

  totalUsd(): number {
    let sum = 0;
    for (const v of this.byModel.values()) sum += v.usd;
    return sum;
  }

  hasUnknown(): boolean { return this.unknown; }

  entries(): [string, ModelTotals][] { return [...this.byModel.entries()]; }

  reset(): void { this.byModel.clear(); this.unknown = false; }

  summary(): string {
    if (this.byModel.size === 0) return 'No model calls recorded in this session yet.';
    const lines = [
      `# Session spend`,
      `Total: ${formatUsd(this.totalUsd())}${this.unknown ? ' (includes estimated rates for unknown models)' : ''}`,
      '',
    ];
    for (const [model, t] of this.byModel) {
      const cache = t.cacheRead || t.cacheWrite ? `, ${fmtInt(t.cacheRead)} cache read, ${fmtInt(t.cacheWrite)} cache write` : '';
      lines.push(`- ${model}: ${fmtInt(t.input)} in, ${fmtInt(t.output)} out${cache} (${formatUsd(t.usd)}, ${t.calls} call${t.calls === 1 ? '' : 's'})`);
    }
    return lines.join('\n');
  }
}

export const costs = new CostTracker();
