/**
 * frozen-assertion.js — zero-variance (frozen) assertion detector (Amendment 10).
 *
 * The score's dominant historical failure mode is assertion rot: a stale
 * assertion pinning IDENTICAL non-zero fail/warn counts for weeks (a 677-item
 * block frozen 3+ weeks; a 6-week suite-score pin). A counter tuple that never
 * moves while runs keep landing means the assertion is measuring a fossil, not
 * the batch — nobody is fixing the failures and nothing new is tripping them.
 *
 * Reads agentqa/runs.jsonl (append-only tracker; one JSON object per line:
 * { runId, suite, ranAt, itemCount, assertions: { [id]: { name, passed,
 *   warned, failed, notEvaluated? } } }).
 *
 * Two detections:
 *  - FROZEN assertion: across >= minRuns runs in the window, the
 *    (passed, warned, failed, notEvaluated) tuple is identical in every run
 *    AND failed or warned is nonzero. An all-pass constant is healthy — a
 *    stable green is what success looks like, not rot.
 *  - PINNED suite score: identical derived overall score across >= minRuns
 *    runs while the item count changes — the score is not responding to data.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUNS_FILE = join(__dirname, '..', 'runs.jsonl');

function runTimestamp(run) {
  const ts = run.ranAt || run.ts || run.runAt || null;
  const ms = ts ? new Date(ts).getTime() : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function loadRuns(runsFile) {
  if (!existsSync(runsFile)) return [];
  const rows = [];
  for (const line of readFileSync(runsFile, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip malformed line */ }
  }
  return rows;
}

// Approximate score derived from the per-assertion counters (runs.jsonl does
// not store the run's item-level score). NOT the same math as buildSummary:
// that scores one status per ITEM (+ batch verdicts) over items, while this
// pools ASSERTION-level counters and includes notEvaluated in the denominator.
// The pinning detector only needs internal consistency (identical counters →
// identical score), not parity with the live score.
function deriveScore(run) {
  let passed = 0, warned = 0, total = 0;
  for (const a of Object.values(run.assertions || {})) {
    const p = a.passed || 0, w = a.warned || 0, f = a.failed || 0, ne = a.notEvaluated || 0;
    passed += p; warned += w; total += p + w + f + ne;
  }
  if (total === 0) return null;
  return Math.round(((passed + 0.5 * warned) / total) * 1000) / 10;
}

/**
 * Detect frozen assertions and pinned suite scores.
 *
 * @param {Object} opts
 * @param {string|null} opts.suite   - restrict to one suite (default: all suites, grouped per suite)
 * @param {number} opts.days         - lookback window (default 14)
 * @param {number} opts.minRuns      - minimum identical runs before flagging (default 5)
 * @param {Array|null} opts.rows     - injected run rows (bypasses file read; keeps the lib pure for tests)
 * @param {string} opts.runsFile     - override runs.jsonl path
 * @param {number} opts.now          - epoch ms "now" for window math (testable)
 * @returns {{ frozen: Array, pinned: Array, healthy: boolean, runsAnalyzed: number, windowDays: number, minRuns: number }}
 */
export function detectFrozenAssertions({
  suite = null,
  days = 14,
  minRuns = 5,
  rows = null,
  runsFile = DEFAULT_RUNS_FILE,
  now = Date.now(),
} = {}) {
  const allRuns = rows || loadRuns(runsFile);
  const cutoff = now - days * 24 * 60 * 60 * 1000;

  const runs = allRuns.filter(r => {
    if (!r || typeof r !== 'object') return false;
    if (suite && r.suite !== suite) return false;
    const ts = runTimestamp(r);
    return ts !== null && ts >= cutoff && ts <= now;
  }).sort((a, b) => runTimestamp(a) - runTimestamp(b));

  // Group per suite so identical assertion ids in different suites never mix.
  const bySuite = new Map();
  for (const r of runs) {
    const key = r.suite || '(unknown)';
    if (!bySuite.has(key)) bySuite.set(key, []);
    bySuite.get(key).push(r);
  }

  const frozen = [];
  const pinned = [];

  for (const [suiteId, suiteRuns] of bySuite) {
    // ── Frozen assertions ──
    const perAssertion = new Map(); // id → { name, tuples: [], firstSeen, lastSeen }
    for (const run of suiteRuns) {
      const ts = runTimestamp(run);
      for (const [id, a] of Object.entries(run.assertions || {})) {
        const tuple = [a.passed || 0, a.warned || 0, a.failed || 0, a.notEvaluated || 0];
        let rec = perAssertion.get(id);
        if (!rec) { rec = { name: a.name || id, tuples: [], firstSeen: ts, lastSeen: ts }; perAssertion.set(id, rec); }
        rec.tuples.push(tuple);
        rec.lastSeen = ts;
      }
    }

    for (const [id, rec] of perAssertion) {
      if (rec.tuples.length < minRuns) continue;
      const sig = rec.tuples[0].join(',');
      if (!rec.tuples.every(t => t.join(',') === sig)) continue;
      const [p, w, f, ne] = rec.tuples[0];
      // All-pass constant = stable green, not rot.
      if (f === 0 && w === 0) continue;
      frozen.push({
        suite: suiteId,
        assertionId: id,
        name: rec.name,
        runs: rec.tuples.length,
        signature: `passed=${p} warned=${w} failed=${f} notEvaluated=${ne}`,
        firstSeen: new Date(rec.firstSeen).toISOString(),
        lastSeen: new Date(rec.lastSeen).toISOString(),
        reason: `identical (passed,warned,failed,notEvaluated)=(${p},${w},${f},${ne}) across ${rec.tuples.length} runs with ${f > 0 ? `failed=${f}` : `warned=${w}`} nonzero — nobody is fixing these and nothing new trips them`,
      });
    }

    // ── Pinned suite score: identical derived score while item count moves ──
    const scored = suiteRuns
      .map(r => ({ score: deriveScore(r), itemCount: r.itemCount ?? null, ts: runTimestamp(r) }))
      .filter(r => r.score !== null);
    if (scored.length >= minRuns) {
      const s0 = scored[0].score;
      const allSame = scored.every(r => r.score === s0);
      const itemCounts = [...new Set(scored.map(r => r.itemCount))];
      if (allSame && itemCounts.length > 1) {
        pinned.push({
          suite: suiteId,
          score: s0,
          runs: scored.length,
          itemCounts,
          firstSeen: new Date(scored[0].ts).toISOString(),
          lastSeen: new Date(scored[scored.length - 1].ts).toISOString(),
          reason: `score pinned at ${s0} across ${scored.length} runs while item count changed (${itemCounts.join(' → ')}) — the score is not responding to the data`,
        });
      }
    }
  }

  return {
    frozen,
    pinned,
    healthy: frozen.length === 0 && pinned.length === 0,
    runsAnalyzed: runs.length,
    windowDays: days,
    minRuns,
  };
}
