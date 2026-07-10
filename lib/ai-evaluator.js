/**
 * ai-evaluator.js - LLM-as-judge for eBay title quality
 *
 * Uses the existing vision-provider cascade (Gemini primary, Claude fallback)
 * to evaluate listing titles against 4 quality axes:
 *   1. Brand tier compliance (keyword-optimized for actual buyer segment)
 *   2. Information density (size, color, fit, style where space allows)
 *   3. No spam/prohibited terms
 *   4. Reads naturally to a buyer
 *
 * Score 8-10 → pass, 5-7 → warn, 0-4 → fail
 * Configurable via suite params: { passThreshold: 8, warnThreshold: 5 }
 *
 * Graceful fallback: if no API key is available, returns warn verdict.
 */

import { createVisionProvider } from '../../lib/vision-provider.js';
import { loadPrompt } from './prompt-loader.js';
import { computeCost } from './cost.js';

let _provider = null;

function getProvider() {
  if (!_provider) {
    try {
      // Gemini Flash for the cron path — the eval is text-only (analyzeImages([], …)),
      // so automated title scoring needs no Anthropic API credits. Premium Opus-grade
      // review stays available on demand via the Claude Code /review-titles skill.
      _provider = createVisionProvider({ provider: 'gemini' });
    } catch {
      return null;
    }
  }
  return _provider;
}

/**
 * Evaluate a single listing title using LLM-as-judge.
 *
 * @param {string} title   - the eBay listing title to evaluate
 * @param {Object} context - { brand, itemType, condition, size, gender, color }
 * @param {Object} opts    - { passThreshold: 8, warnThreshold: 5 }
 * @returns {Object} { status: 'pass'|'warn'|'fail', score, reasoning, suggestions }
 */
export async function evaluateTitle(title, context = {}, opts = {}) {
  const { passThreshold = 8, warnThreshold = 5, promptVersion = 'latest' } = opts;

  // Load the versioned rubric (F7). Every return path stamps promptVersion
  // so trend queries can filter by rubric revision.
  let prompt, resolvedVersion;
  try {
    const loaded = loadPrompt('ai-title-eval', promptVersion);
    prompt = loaded.template;
    resolvedVersion = loaded.version;
  } catch (err) {
    return {
      status: 'warn',
      score: null,
      reasoning: `AI evaluator prompt missing: ${err.message}`,
      suggestions: [],
      promptVersion: null,
    };
  }

  if (!title || title.trim() === '') {
    return { status: 'fail', score: 0, reasoning: 'Title is empty', suggestions: [], promptVersion: resolvedVersion };
  }

  const provider = getProvider();
  if (!provider) {
    return {
      status: 'warn',
      score: null,
      reasoning: 'AI evaluator unavailable: no API key configured',
      suggestions: [],
      promptVersion: resolvedVersion,
    };
  }

  const contextStr = [
    context.brand && `Brand: ${context.brand}`,
    context.itemType && `Type: ${context.itemType}`,
    context.condition && `Condition: ${context.condition}`,
    context.size && `Size: ${context.size}`,
    context.gender && `Gender: ${context.gender}`,
    context.color && `Color: ${context.color}`,
  ].filter(Boolean).join(', ') || 'No additional context';

  const filledPrompt = prompt
    .replace('{TITLE}', title)
    .replace('{CONTEXT}', contextStr);

  try {
    const response = await provider.analyzeImages([], filledPrompt, { maxTokens: 256 });
    const text = response?.content || '';
    const cost = computeCost(response?.usage);

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON in response');

    const parsed = JSON.parse(jsonMatch[0]);
    const score = Math.min(10, Math.max(0, parseInt(parsed.score) || 0));
    const status = score >= passThreshold ? 'pass' : score >= warnThreshold ? 'warn' : 'fail';

    return {
      status,
      score,
      reasoning: parsed.reasoning || '',
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      promptVersion: resolvedVersion,
      cost,
    };
  } catch (err) {
    return {
      status: 'warn',
      score: null,
      reasoning: `AI evaluator error: ${err.message}`,
      suggestions: [],
      promptVersion: resolvedVersion,
      cost: null,
    };
  }
}
