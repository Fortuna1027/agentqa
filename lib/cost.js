/**
 * cost.js — Compute $ cost from LLM token usage (F8).
 *
 * Maps (provider, model) → ($/MTok input, $/MTok output) and multiplies
 * against the tokens the vision-provider returns. Rates are published
 * per-token prices; keep them current when models change.
 *
 * The goal is order-of-magnitude visibility — "am I burning $5/mo or
 * $500/mo on AI evaluators" — not penny-accurate billing. Use provider
 * dashboards for finance, this for operator sanity.
 */

// Rates as of 2026-04 in USD per 1M tokens. Update when models change.
// Format: 'provider:model-prefix' → { input, output }
// Lookup: prefix-match on model string, most specific wins.
const RATE_CARD = {
  // Anthropic (published $/MTok)
  'anthropic:claude-opus-4-7':      { input: 15.00, output: 75.00 },
  'anthropic:claude-opus-4-6':      { input: 15.00, output: 75.00 },
  'anthropic:claude-opus-4':        { input: 15.00, output: 75.00 },
  'anthropic:claude-sonnet-4':      { input:  3.00, output: 15.00 },
  'anthropic:claude-3-5-sonnet':    { input:  3.00, output: 15.00 },
  'anthropic:claude-haiku-4-5':     { input:  0.80, output:  4.00 },
  'anthropic:claude-3-5-haiku':     { input:  0.80, output:  4.00 },

  // Google
  'google:gemini-2.0-flash':        { input:  0.075, output: 0.30 },
  'google:gemini-1.5-flash':        { input:  0.075, output: 0.30 },
  'google:gemini-1.5-pro':          { input:  1.25,  output: 5.00 },
};

// Fallback when model isn't in the card — conservative (assume Claude Sonnet rates)
const FALLBACK_RATE = { input: 3.00, output: 15.00, source: 'fallback' };

export const RATES_AS_OF = '2026-04-24';

/**
 * Look up the rate for a (provider, model) pair. Prefix-matches the model
 * string against the rate card, taking the longest match.
 */
function lookupRate(provider, model) {
  if (!provider || !model) return { ...FALLBACK_RATE };
  const prefix = `${provider.toLowerCase()}:${model.toLowerCase()}`;

  let best = null;
  let bestLen = 0;
  for (const [key, rate] of Object.entries(RATE_CARD)) {
    if (prefix.startsWith(key) && key.length > bestLen) {
      best = { ...rate, source: key };
      bestLen = key.length;
    }
  }
  return best || { ...FALLBACK_RATE };
}

/**
 * Compute cost from a usage object (as returned by vision-provider analyzeImages).
 *
 * @param {Object} usage - { inputTokens, outputTokens, provider, model }
 * @returns {Object} { inputTokens, outputTokens, inputCost, outputCost, totalCost, provider, model, rateSource }
 */
export function computeCost(usage) {
  if (!usage) return null;
  const inputTokens  = usage.inputTokens  || 0;
  const outputTokens = usage.outputTokens || 0;
  const provider = usage.provider || null;
  const model    = usage.model    || null;

  const rate = lookupRate(provider, model);
  const inputCost  = (inputTokens  / 1_000_000) * rate.input;
  const outputCost = (outputTokens / 1_000_000) * rate.output;

  return {
    inputTokens,
    outputTokens,
    inputCost:  parseFloat(inputCost.toFixed(6)),
    outputCost: parseFloat(outputCost.toFixed(6)),
    totalCost:  parseFloat((inputCost + outputCost).toFixed(6)),
    provider,
    model,
    rateSource: rate.source,
  };
}

/**
 * Sum cost metadata across a set of verdicts. Used by scorecard to roll up
 * per-run cost. Safe against verdicts with no meta.cost field (skipped).
 */
export function sumRunCost(itemResults = [], batchVerdicts = []) {
  let inputTokens = 0, outputTokens = 0, totalCost = 0, callCount = 0;

  const absorb = (v) => {
    const c = v?.meta?.cost;
    if (!c) return;
    inputTokens  += c.inputTokens  || 0;
    outputTokens += c.outputTokens || 0;
    totalCost    += c.totalCost    || 0;
    callCount++;
  };

  for (const item of itemResults) {
    for (const v of (item.verdicts || [])) absorb(v);
  }
  for (const v of batchVerdicts) absorb(v);

  return {
    inputTokens,
    outputTokens,
    totalCost: parseFloat(totalCost.toFixed(6)),
    callCount,
  };
}
