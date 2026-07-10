/**
 * canary.js — Verifier Canary: continuous self-test that the checker still works.
 *
 * A canary is a faithful clone of a real, pipeline-produced item with EXACTLY one
 * value corrupted to violate one named assertion. Each run injects the canaries
 * into the verifier IN MEMORY and confirms the corruption is caught. If the
 * verifier PASSES a canary (or returns NOT_EVALUATED on it), the verifier is
 * broken — regardless of what real data did.
 *
 * Design contract (do not break):
 *  - The verifier (batch-verifier.js) stays BLIND to `_canary`/`_canaryExpect`.
 *    Canaries ride the byte-identical assertion path real items ride; only this
 *    runner knows the flag exists.
 *  - `runCanaries` is PURE and dependency-injects `verifyBatchFn`. This module
 *    imports NONE of run-capture / assertion-tracker / scorecard — so a canary
 *    run can never write data.json / runs.jsonl / captures / Nifty. (The leak
 *    test in test/canary.test.js asserts this import-isolation.)
 */

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CANARY_DIR = join(__dirname, '..', 'fixtures', 'canaries');
export const DEFAULT_SUITE = 'sanity-check';

/**
 * Load canary fixtures from a directory. Returns the parsed item objects (each
 * carries _canary + _canaryExpect). Stamps _canaryFile for reporting.
 */
export function loadCanaries(dir = DEFAULT_CANARY_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => {
      const c = JSON.parse(readFileSync(join(dir, f), 'utf-8'));
      c._canaryFile = f;
      return c;
    });
}

/**
 * Run canaries against the (injected) verifier. PURE — no persistence.
 *
 * @param {Array}    canaries      - loaded canary items
 * @param {Function} verifyBatchFn - the real verifyBatch (or a stub, for tests)
 * @param {Object}   suites        - map of { suiteName: suiteObject }
 * @param {Object}   options       - { defaultSuite?: string, pipelineAvailable?: boolean }
 * @returns {Promise<{ok: boolean, results: Array}>}
 *   ok === true iff EVERY canary's target assertion produced exactly its
 *   expected verdict. A pass, a NOT_EVALUATED, a missing assertion, or a throw
 *   on a should-fail canary all mean the verifier failed to catch it → ok=false.
 *   A fixture flagged `requiresPipeline` is SKIPPED (ok=true) when
 *   `pipelineAvailable` is false — a bare clone can't exercise the pipeline-
 *   coupled assertions (e.g. price-vs-source needs the pricing formula).
 */
export async function runCanaries(canaries, verifyBatchFn, suites = {}, options = {}) {
  const defaultSuite = options.defaultSuite || DEFAULT_SUITE;
  const pipelineAvailable = options.pipelineAvailable !== false; // default true
  const results = [];

  for (const canary of canaries) {
    const expect = canary._canaryExpect || {};
    const file = canary._canaryFile || canary.sku || '?';
    const suiteName = expect.suite || defaultSuite;
    const suite = suites[suiteName];

    if (!expect.assertion || !expect.verdict) {
      results.push({ file, ok: false, reason: 'canary missing _canaryExpect.assertion/verdict' });
      continue;
    }
    if (expect.requiresPipeline && !pipelineAvailable) {
      results.push({ file, suite: suiteName, sku: canary.sku ?? null, assertion: expect.assertion,
        expected: expect.verdict, actual: null, error: null, ok: true, skipped: true,
        reason: 'skipped — requires the pipeline (standalone mode)' });
      continue;
    }
    if (!suite) {
      results.push({ file, ok: false, reason: `unknown suite "${suiteName}" (provide it in the suites map)` });
      continue;
    }

    let actual = null, error = null;
    try {
      // A canary is normally one corrupted item. Batch-level assertions
      // (e.g. sku-unique needs a duplicate PAIR) supply `_canaryItems` — an
      // array verified together. Every inner item must carry `_canary: true`
      // so the cmdRun leak guard (C7) still catches them.
      const itemsToVerify = Array.isArray(canary._canaryItems) ? canary._canaryItems : [canary];
      const r = await verifyBatchFn(itemsToVerify, suite, {});
      const statuses = [];
      for (const it of r.items || []) {
        const v = (it.verdicts || []).find(x => x.assertionId === expect.assertion);
        if (v) statuses.push(v.status);
      }
      actual = statuses.length === 0 ? '(assertion did not run)'
        : statuses.includes(expect.verdict) ? expect.verdict
        : statuses[0];
    } catch (e) {
      error = e.message;
    }

    const ok = !error && actual === expect.verdict;
    results.push({
      file, suite: suiteName, sku: canary.sku ?? null,
      assertion: expect.assertion, expected: expect.verdict, actual, error,
      ok,
      reason: ok ? null : error ? `verifier threw: ${error}` : `expected ${expect.verdict}, got ${actual}`,
    });
  }

  return { ok: results.every(r => r.ok), results };
}
