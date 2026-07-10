/**
 * verifier-health.js — maker-checker disagreement alarm (launch-plan A3,
 * fix-plan Task 4, 2026-07-01).
 *
 * Two assertions that measure the SAME property cannot diverge wildly with both
 * healthy. When they do, the broken thing is (at least) one of the ASSERTIONS,
 * not the items — so the disagreement is reported as VERIFIER health, kept
 * strictly separate from data health, and never counted against the item score.
 *
 * The founding case: "eBay price matches source formula" failed 677 items while
 * "Price passed independent verification" passed 2,143 of the same batch —
 * meaning the 55.9 score measured assertion rot, not listing quality.
 */

/**
 * Pairs of assertion IDs that measure the same property.
 * `threshold` is the disagreement RATE (0–1) above which the pair alarms.
 */
export const MAKER_CHECKER_PAIRS = [
  {
    property: 'price-correctness',
    maker: 'price-vs-source',      // formula conformance (produces the price claim)
    checker: 'price-verified',     // independent comp verification (checks it)
    threshold: 0.10,
  },
];

/**
 * A hard disagreement is one side fail while the other passes.
 * warn / not-evaluated / missing verdicts are neutral — they express
 * uncertainty, not a contradictory claim about the same property.
 */
function isHardDisagreement(aStatus, bStatus) {
  return (aStatus === 'fail' && bStatus === 'pass') ||
         (aStatus === 'pass' && bStatus === 'fail');
}

/**
 * Compute verifier health over a verified batch.
 * @param {Array} items - batchResult.items (each with .verdicts[])
 * @param {Array} pairs - override MAKER_CHECKER_PAIRS for testing
 * @returns {{ pairs: Array, healthy: boolean }}
 */
export function computeVerifierHealth(items = [], pairs = MAKER_CHECKER_PAIRS) {
  const results = pairs.map(pair => {
    let evaluated = 0;
    let disagreements = 0;
    for (const item of items) {
      const verdicts = item.verdicts || [];
      const a = verdicts.find(v => v.assertionId === pair.maker);
      const b = verdicts.find(v => v.assertionId === pair.checker);
      if (!a || !b) continue;
      // Only count items where both sides made a definite claim.
      const definite = (s) => s === 'pass' || s === 'fail';
      if (!definite(a.status) || !definite(b.status)) continue;
      evaluated++;
      if (isHardDisagreement(a.status, b.status)) disagreements++;
    }
    const rate = evaluated > 0 ? disagreements / evaluated : 0;
    return {
      property: pair.property,
      maker: pair.maker,
      checker: pair.checker,
      evaluated,
      disagreements,
      rate: Math.round(rate * 1000) / 1000,
      threshold: pair.threshold,
      alarm: evaluated > 0 && rate > pair.threshold,
    };
  });
  return { pairs: results, healthy: results.every(r => !r.alarm) };
}

/** One-line summary for reports/consoles. */
export function verifierHealthLine(health) {
  if (!health.pairs.length) return 'Verifier health: no maker-checker pairs configured';
  const parts = health.pairs.map(p =>
    `${p.property}: ${p.disagreements}/${p.evaluated} disagree (${(p.rate * 100).toFixed(1)}% vs ${(p.threshold * 100).toFixed(0)}% threshold)${p.alarm ? ' ⚠ ALARM — review the ASSERTIONS, not the items' : ''}`
  );
  return `Verifier health: ${health.healthy ? 'OK' : 'ALARM'} — ${parts.join(' · ')}`;
}
