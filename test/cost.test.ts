import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateCost, canonicalModel, CostTracker, formatUsd, modelRate } from '../src/cost.js';

test('canonicalModel strips provider prefixes, tags, and snapshot dates', () => {
  assert.equal(canonicalModel('anthropic/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  assert.equal(canonicalModel('openai/gpt-4o:free'), 'gpt-4o');
  assert.equal(canonicalModel('Claude-Opus-4-6'), 'claude-opus-4-6');
});

test('known models match their pricing tier and unknown models use the safe fallback', () => {
  assert.deepEqual(modelRate('claude-sonnet-4-6'), { rate: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, known: true });
  assert.deepEqual(modelRate('claude-opus-4-1'), { rate: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }, known: true });
  assert.deepEqual(modelRate('claude-opus-4-6'), { rate: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, known: true });
  assert.equal(modelRate('gpt-4o-mini').rate.input, 0.15);
  assert.equal(modelRate('deepseek-reasoner').rate.output, 2.19);
  assert.equal(modelRate('mystery-model-9000').known, false);
  assert.equal(modelRate('mystery-model-9000').rate.output, 25);
});

test('calculateCost computes input, output, and cache token spend', () => {
  const { usd, known } = calculateCost('claude-sonnet-4-6', {
    input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 1_000_000,
  });
  assert.equal(known, true);
  assert.ok(Math.abs(usd - (3 + 1.5 + 0.3 + 3.75)) < 1e-9);
});

test('CostTracker aggregates spend by model and formats a summary', () => {
  const tracker = new CostTracker();
  tracker.record('openai/gpt-4o-mini', { input: 500_000, output: 100_000 });
  tracker.record('openai/gpt-4o-mini', { input: 500_000, output: 100_000 });
  tracker.record('custom-unknown', { input: 100_000, output: 10_000 });

  assert.equal(tracker.hasUnknown(), true);
  assert.equal(tracker.entries().length, 2);
  const text = tracker.summary();
  assert.match(text, /gpt-4o-mini: 1,000,000 in, 200,000 out/);
  assert.match(text, /2 calls/);
  assert.match(text, /unknown models/);
  assert.equal(formatUsd(0.0042), '$0.0042');
  assert.equal(formatUsd(1.256), '$1.26');
});
