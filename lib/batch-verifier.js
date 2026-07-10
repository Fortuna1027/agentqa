/**
 * batch-verifier.js - Run a suite of assertions against a batch of items
 *
 * Maps suite JSON assertion types to assertion functions, runs them against
 * each item in the batch, and returns structured per-item verdicts + summary.
 *
 * Score formula: (passed + 0.5 * warned) / total * 100
 *
 * ── OSS DISTRIBUTION NOTE ──────────────────────────────────────────────────
 * This is the standalone build published via scripts/publish-agentqa.sh. The
 * private dogfood repo carries additional assertion handlers wired to a live
 * reselling pipeline's pricing formula and brand tables (see README "What it
 * actually is"). Those handlers — and the pipeline coupling itself — are
 * intentionally NOT in this file. PIPELINE_AVAILABLE is therefore always
 * false here; it stays exported so callers (agentqa.js, canary.js) that
 * branch on it keep working unmodified.
 */

import {
  assertPresence,
  assertRange,
  assertEnum,
  assertUnique,
  assertDropRate,
  normalizeCondition,
  VALID_CONDITIONS,
  NOT_EVALUATED,
  makeNotEvaluated,
} from './assertions.js';
import { buildTopologyModel, assertSpanOfControl, TopologyError } from './topology.js';
import { scoreTitle } from './title-scorer.js';

export const PIPELINE_AVAILABLE = false;

// ─── Assertion Registry ────────────────────────────────────────────────────────
// Maps suite JSON "type" → assertion function. Each fn receives (item, params, context).
// BATCH_LEVEL marker = assertion runs once on the full array, not per-item.

const BATCH_LEVEL = Symbol('BATCH_LEVEL');

// ─── Assertion Liveness Guard — declarative requires ────────────────────────────
// The GENERAL mechanism: an assertion can declare the item fields it needs. If
// any are absent (null/undefined), the engine emits NOT_EVALUATED *before*
// calling the handler — a loud, score-dragging "couldn't run" instead of a
// silent skip. Two ways to declare: a registry entry here (keyed by type), or a
// per-assertion `requires: [...]` in the suite JSON.
const ASSERTION_REQUIRES = {};

// Shared frozen fallback so the per-item × per-assertion loop doesn't allocate a
// throwaway [] on every evaluation (the map is empty, so this fires for ~every
// assertion). Never mutated — `.some()` is read-only.
const EMPTY_REQUIRES = Object.freeze([]);

const ASSERTION_REGISTRY = {
  'title-length': (item, params) => {
    const title = item.title || item.formattedTitle || '';
    return assertRange(title.length, 0, params.maxLength ?? 80, {
      id: 'title-length',
      name: `Title ≤ ${params.maxLength ?? 80} chars`,
    });
  },

  'sku-unique': (item, params, context) => {
    return assertUnique(item.sku, context.seenSkus, {
      id: 'sku-unique',
      name: 'SKU unique within batch',
    });
  },

  'condition-valid': (item) => {
    return assertEnum(item.condition, VALID_CONDITIONS, {
      id: 'condition-valid',
      name: 'Condition is valid eBay value',
      normalize: normalizeCondition,
    });
  },

  'price-range': (item, params) => {
    return assertRange(item.ebayPrice, params.min ?? 0, params.max ?? 9999, {
      id: 'price-range',
      name: `eBay price within $${params.min}–$${params.max}`,
      level: params.level ?? 'warn',
    });
  },

  'photo-count': (item, params) => {
    // Read from whichever field is actually populated: an array of photo
    // entries, or a plain count. Guard with Array.isArray so a non-array
    // value's length/char-count can't false-positive the >=min check.
    const sp = Array.isArray(item._sourcePhotos) ? item._sourcePhotos.length : null;
    const ph = Array.isArray(item.photos) ? item.photos.length : null;
    const pc = (typeof item.photoCount === 'number' && Number.isFinite(item.photoCount)) ? item.photoCount : null;
    // Liveness: no COUNTABLE photo signal at all → we genuinely cannot
    // evaluate the count → NOT_EVALUATED, not a silent warn. An explicit
    // empty array IS a countable signal (real "0 photos") and stays a
    // warn/fail below.
    if (sp === null && ph === null && pc === null) {
      return makeNotEvaluated('photo-count', `Photo count ≥ ${params.min ?? 4}`,
        'No countable photo source (_sourcePhotos/photos/photoCount all absent or unreadable)',
        { sourcePhotosType: typeof item._sourcePhotos });
    }
    const count = sp ?? ph ?? pc;
    return assertRange(count, params.min ?? 4, 9999, {
      id: 'photo-count',
      name: `Photo count ≥ ${params.min ?? 4}`,
      level: params.level ?? 'warn',
    });
  },

  'title-quality': (item, params) => {
    const result = scoreTitle(item, params);
    return {
      assertionId: 'title-quality',
      name: 'Title quality score',
      status: result.status,
      value: result.score,
      message: result.status === 'pass'
        ? `Score ${result.score}/10`
        : `Score ${result.score}/10 — ${result.suggestions.slice(0, 2).join('; ') || 'needs improvement'}`,
      meta: { breakdown: result.breakdown, suggestions: result.suggestions },
    };
  },

  'field-present': (item, params) => {
    return assertPresence(item[params.field], {
      id: `field-present-${params.field}`,
      name: `Field "${params.field}" is present`,
      level: params.level ?? 'error',
    });
  },

  'field-positive': (item, params) => {
    const val = item[params.field];
    const id = `field-positive-${params.field}`;
    const name = params.name || `${params.field} > 0`;
    if (item._BLOCKED) return { assertionId: id, name, status: 'pass', value: 'blocked-skip', message: 'Blocked item — skipped', meta: {} };
    if (val == null || val === '' || val === undefined) {
      return { assertionId: id, name, status: 'fail', value: null, message: `${params.field} is missing`, meta: {} };
    }
    if (typeof val === 'number' && val > 0) {
      return { assertionId: id, name, status: 'pass', value: val, message: '', meta: {} };
    }
    return { assertionId: id, name, status: 'fail', value: val, message: `${params.field} must be > 0, got ${val}`, meta: {} };
  },

  'pageUrl-unique': (item, params, context) => {
    if (!context.seenUrls) context.seenUrls = new Set();
    const url = item.pageUrl || '';
    // Strip query params for comparison
    const cleanUrl = url.replace(/[?#].*$/, '');
    return assertUnique(cleanUrl, context.seenUrls, {
      id: 'pageUrl-unique',
      name: 'pageUrl unique within batch',
    });
  },

  'sku-confidence': (item) => {
    // Liveness guard: an absent/undefined/empty SKU means confidence cannot
    // be assessed at all — that is an unknown, not a pass.
    const skuStr = String(item.sku ?? '').trim();
    if (!skuStr || skuStr === 'undefined' || skuStr === 'null') {
      return makeNotEvaluated('sku-confidence', 'SKU extracted with high confidence',
        `SKU is ${item.sku === undefined ? 'undefined' : item.sku === null ? 'null' : 'empty'} — confidence cannot be evaluated`,
        { sku: item.sku ?? null });
    }
    if (item._BLOCKED && item._blockedReason === 'low-sku-confidence') {
      return { assertionId: 'sku-confidence', name: 'SKU extracted with high confidence', status: 'warn',
        value: 'blocked', message: `Item blocked — low-confidence SKU "${item.sku}" needs manual verification`, meta: { sku: item.sku, blockedReason: item._blockedReason } };
    }
    if (item._skuValidation?.lowConfidence) {
      return { assertionId: 'sku-confidence', name: 'SKU extracted with high confidence', status: 'warn',
        value: 'low-confidence', message: `SKU "${item.sku}" extracted with low confidence — verify label`, meta: { sku: item.sku } };
    }
    return { assertionId: 'sku-confidence', name: 'SKU extracted with high confidence', status: 'pass',
      value: item.sku || 'n/a', message: null, meta: {} };
  },

  'title-completeness': (item, params) => {
    // Title must meet minimum length and contain key descriptors (size, color).
    const title = item.title || '';
    const minLength = params.minLength ?? 50;
    const issues = [];

    if (title.length === 0) {
      return { assertionId: 'title-completeness', name: 'Title is enriched and complete', status: 'fail',
        value: 'empty', message: 'Title is empty', meta: { titleLength: 0 } };
    }

    if (title.length < minLength) {
      issues.push(`Title only ${title.length} chars (min ${minLength}) — likely skipped enrichment`);
    }

    const hasSize = /\b(XS|S|M|L|XL|XXL|XXXL|2XL|3XL|4XL|\d{1,2}x\d{1,2}|\d{1,2}[\/\-]\d{1,2}|\d{1,2}R?\b)/i.test(title);
    const hasColor = /\b(black|blue|white|red|green|gray|grey|navy|brown|tan|pink|orange|purple|yellow|charcoal|burgundy|olive|teal|cream|beige|khaki|multi)/i.test(title);

    if (!hasSize) issues.push('Missing size in title');
    if (!hasColor) issues.push('Missing color in title');

    if (issues.length > 0) {
      const status = title.length < minLength ? 'fail' : 'warn';
      return { assertionId: 'title-completeness', name: 'Title is enriched and complete', status,
        value: `${title.length} chars`, message: issues.join('; '),
        meta: { titleLength: title.length, hasSize, hasColor } };
    }

    return { assertionId: 'title-completeness', name: 'Title is enriched and complete', status: 'pass',
      value: `${title.length} chars`, message: null,
      meta: { titleLength: title.length } };
  },

  'pipeline-state-check': (item) => {
    const state = item._pipelineState || 'pending';
    if (state === 'error') {
      return { assertionId: 'pipeline-state-check', name: 'Pipeline state is healthy', status: 'warn', value: state, message: `Item has _pipelineState="${state}": ${item._pipelineError || 'unknown error'}`, meta: { state, error: item._pipelineError } };
    }
    return { assertionId: 'pipeline-state-check', name: 'Pipeline state is healthy', status: 'pass', value: state, message: null, meta: { state } };
  },

  'drop-rate-zero': BATCH_LEVEL,  // Handled separately in verifyBatch

  'span-of-control': BATCH_LEVEL,  // Handled separately in verifyBatch
};

// Canonical set of assertion types known to the runtime. Consumed by suite-validator.js.
// Includes registry handlers + externally-dispatched types (ai-title-eval lives in ai-evaluator.js;
// drop-rate-zero and span-of-control are handled in the batch-level loop).
export const KNOWN_ASSERTION_TYPES = new Set([
  ...Object.keys(ASSERTION_REGISTRY),
  'ai-title-eval',
  'drop-rate-zero',
  'span-of-control',
]);

// ─── Batch Verifier ────────────────────────────────────────────────────────────

/**
 * Run all assertions in a suite against a batch of items.
 *
 * @param {Array} items - array of data.json item objects
 * @param {Object} suite - loaded suite definition (from suites/*.json)
 * @param {Object} options - { verbose?, aiEvaluator? }
 * @returns {Object} { items: [...itemResults], batchVerdicts: [...], summary: {...} }
 */
export async function verifyBatch(items, suite, options = {}) {
  const { verbose = false, onItemDone = null } = options;

  // Liveness escalation, resolved ONCE (not per item×assertion). Any source can
  // turn it on: explicit option (CLI --fail-on-not-evaluated), suite key, or env.
  const failOnNotEvaluated =
    options.failOnNotEvaluated === true ||
    suite.failOnNotEvaluated === true ||
    process.env.AGENTQA_FAIL_ON_NOT_EVALUATED === '1';

  // Convert NOT_EVALUATED → fail when escalation is on. MUST be applied AFTER the
  // existing level:'warn' downgrade (which only acts on status 'fail'); applying
  // it before would let the downgrade flip the escalated fail back to 'warn' on
  // level:'warn' assertions. See committee review C1.
  const escalateNE = (v) =>
    (failOnNotEvaluated && v.status === NOT_EVALUATED)
      ? { ...v, status: 'fail', message: `[NOT_EVALUATED escalated] ${v.message || ''}`.trim() }
      : v;

  // Per-item context (shared state across items in the batch)
  const context = {
    seenSkus: new Set(),
    topology: options.topology || null,
  };

  // Separate per-item assertions from batch-level assertions
  const perItemAssertions = suite.assertions.filter(a => !a.batchLevel);
  const batchAssertions   = suite.assertions.filter(a => a.batchLevel);

  // ── Per-item loop ──
  const itemResults = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const verdicts = [];

    for (const assertionDef of perItemAssertions) {
      const handler = ASSERTION_REGISTRY[assertionDef.type];

      if (!handler) {
        verdicts.push({
          assertionId: assertionDef.id,
          name: assertionDef.name,
          status: 'warn',
          value: null,
          message: `Unknown assertion type: "${assertionDef.type}"`,
          meta: {},
        });
        continue;
      }

      if (handler === BATCH_LEVEL) continue; // skip batch-level in per-item loop

      // ── Liveness gate ── declared requires (registry map OR suite-JSON
      // `requires:[]`) — any absent field short-circuits to NOT_EVALUATED
      // BEFORE the handler runs.
      const required = ASSERTION_REQUIRES[assertionDef.type] ?? assertionDef.requires ?? EMPTY_REQUIRES;
      if (required.length) {
        const missing = required.filter(f => item[f] === null || item[f] === undefined);
        if (missing.length) {
          verdicts.push(escalateNE(makeNotEvaluated(
            assertionDef.id, assertionDef.name,
            `Required field(s) absent: ${missing.join(', ')}`,
            { requires: required, missing },
          )));
          continue;
        }
      }

      let verdict;
      try {
        const params = assertionDef.params || {};
        const result = handler(item, params, context);
        verdict = result instanceof Promise ? await result : result;
      } catch (err) {
        verdict = {
          assertionId: assertionDef.id,
          name: assertionDef.name,
          status: 'fail',
          value: null,
          message: `Assertion threw: ${err.message}`,
          meta: {},
        };
      }

      // Apply suite-level override for level (warn vs error)
      if (assertionDef.level === 'warn' && verdict.status === 'fail') {
        verdict = { ...verdict, status: 'warn' };
      }

      // Escalate NOT_EVALUATED → fail AFTER the downgrade above (C1 ordering).
      verdict = escalateNE(verdict);

      verdicts.push(verdict);
    }

    // AI evaluator (if wired in via options)
    let aiEvaluation = null;
    if (options.aiEvaluator && suite.assertions.some(a => a.type === 'ai-title-eval')) {
      try {
        aiEvaluation = await options.aiEvaluator(item);
        if (aiEvaluation) {
          verdicts.push({
            assertionId: 'ai-title-eval',
            name: 'AI title quality evaluation',
            status: aiEvaluation.status,
            value: item.title || item.formattedTitle,
            message: aiEvaluation.reasoning,
            meta: {
              score: aiEvaluation.score,
              suggestions: aiEvaluation.suggestions,
              promptVersion: aiEvaluation.promptVersion || null,
              cost: aiEvaluation.cost || null,
            },
          });
        }
      } catch (err) {
        verdicts.push({
          assertionId: 'ai-title-eval',
          name: 'AI title quality evaluation',
          status: 'warn',
          value: null,
          message: `AI evaluator unavailable: ${err.message}`,
          meta: {},
        });
      }
    }

    // Worst status across all verdicts. Precedence: fail > warn > not-evaluated
    // > pass — a NOT_EVALUATED item is NOT a pass (it can't bank an unearned
    // pass) but ranks below a real warn/fail.
    const worstStatus = verdicts.reduce((worst, v) => {
      if (v.status === 'fail') return 'fail';
      if (v.status === 'warn' && worst !== 'fail') return 'warn';
      if (v.status === NOT_EVALUATED && worst !== 'fail' && worst !== 'warn') return NOT_EVALUATED;
      return worst;
    }, 'pass');

    itemResults.push({
      index: i,
      sku: item.sku,
      brand: item.brand,
      title: item.title || item.formattedTitle || '(no title)',
      status: worstStatus,
      verdicts,
      aiEvaluation,
    });

    if (verbose) {
      const icon = worstStatus === 'pass' ? '✓' : worstStatus === 'warn' ? '⚠' : worstStatus === NOT_EVALUATED ? '⊘' : '✗';
      console.log(`  [${i}] ${icon} ${item.sku || '?'} — ${(item.title || '').slice(0, 50)}`);
    }

    // Partial-write hook — caller can persist in-progress state so a mid-run
    // crash leaves evidence of what was completed.
    if (onItemDone) {
      try { onItemDone(itemResults[itemResults.length - 1], i, items.length); }
      catch { /* never let a progress-callback failure break the run */ }
    }
  }

  // ── Batch-level assertions ──
  const batchVerdicts = [];
  for (const assertionDef of batchAssertions) {
    if (assertionDef.type === 'drop-rate-zero') {
      const verdict = assertDropRate(items, {
        id: assertionDef.id,
        name: assertionDef.name,
        level: assertionDef.level || 'warn',
        maxRate: assertionDef.params?.maxRate ?? 0,
      });
      if (assertionDef.level === 'warn' && verdict.status === 'fail') {
        batchVerdicts.push({ ...verdict, status: 'warn' });
      } else {
        batchVerdicts.push(verdict);
      }
    }

    if (assertionDef.type === 'span-of-control') {
      if (!context.topology) {
        batchVerdicts.push({
          assertionId: assertionDef.id,
          name: assertionDef.name,
          status: 'warn',
          value: null,
          message: 'No topology provided — pass --topology <file> to enable this assertion',
          meta: {},
        });
        continue;
      }
      try {
        const model = buildTopologyModel(context.topology.nodes);
        const verdict = assertSpanOfControl(model, assertionDef.params || {}, {
          id: assertionDef.id,
          name: assertionDef.name,
        });
        if (assertionDef.level === 'warn' && verdict.status === 'fail') {
          batchVerdicts.push({ ...verdict, status: 'warn' });
        } else {
          batchVerdicts.push(verdict);
        }
      } catch (err) {
        batchVerdicts.push({
          assertionId: assertionDef.id,
          name: assertionDef.name,
          status: 'fail',
          value: null,
          message: err instanceof TopologyError ? err.message : `Topology error: ${err.message}`,
          meta: {},
        });
      }
    }
  }

  // Escalate any NOT_EVALUATED batch-level verdict (none today, but keeps the
  // batch path consistent with the per-item path if a batch assertion ever
  // emits NOT_EVALUATED). Applied after the loop's own level downgrades.
  for (let k = 0; k < batchVerdicts.length; k++) batchVerdicts[k] = escalateNE(batchVerdicts[k]);

  // ── Summary ──
  const summary = buildSummary(itemResults, batchVerdicts, items.length);

  return { items: itemResults, batchVerdicts, summary };
}

function buildSummary(itemResults, batchVerdicts, totalItems) {
  let passed = 0, warned = 0, failed = 0, notEvaluated = 0;

  for (const r of itemResults) {
    if (r.status === 'pass') passed++;
    else if (r.status === 'warn') warned++;
    else if (r.status === NOT_EVALUATED) notEvaluated++;  // own bucket — never passed, never failed
    else failed++;
  }

  // Include batch-level verdicts in summary counts
  for (const v of batchVerdicts) {
    if (v.status === 'pass') passed++;
    else if (v.status === 'warn') warned++;
    else if (v.status === NOT_EVALUATED) notEvaluated++;
    else failed++;
  }

  // B4 score floor: a batch with 0 items and 0 batch verdicts is NO DATA, not
  // a perfect day. score stays null; noData rides the summary so scorecard,
  // exit codes, and alerting can refuse to treat it as a pass.
  const scoredCount = totalItems + batchVerdicts.length;
  const noData = scoredCount === 0;
  const score = noData
    ? null
    : Math.round(((passed + 0.5 * warned) / scoredCount) * 1000) / 10;

  // Per-assertion breakdown. statusKey routes NOT_EVALUATED to its own counter —
  // not the catch-all 'failed' — so a skipped assertion is visible, not buried.
  const assertionSummary = {};
  const statusKeyFor = (status) =>
    status === 'pass' ? 'passed'
      : status === 'warn' ? 'warned'
        : status === NOT_EVALUATED ? 'notEvaluated'
          : 'failed';
  for (const r of itemResults) {
    for (const v of r.verdicts) {
      if (!assertionSummary[v.assertionId]) {
        assertionSummary[v.assertionId] = { name: v.name, passed: 0, warned: 0, failed: 0, notEvaluated: 0 };
      }
      assertionSummary[v.assertionId][statusKeyFor(v.status)]++;
    }
  }
  for (const v of batchVerdicts) {
    if (!assertionSummary[v.assertionId]) {
      assertionSummary[v.assertionId] = { name: v.name, passed: 0, warned: 0, failed: 0, notEvaluated: 0 };
    }
    assertionSummary[v.assertionId][statusKeyFor(v.status)]++;
  }

  return {
    total: totalItems,
    passed,
    warned,
    failed,
    notEvaluated,
    score,
    noData,
    assertionBreakdown: Object.entries(assertionSummary).map(([id, s]) => ({ assertionId: id, ...s })),
  };
}
