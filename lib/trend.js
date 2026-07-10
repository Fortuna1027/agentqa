/**
 * trend.js — Per-suite score trajectory + regression alarm (F4).
 *
 * Reads runs.jsonl, filters by suite + time window, buckets per day,
 * computes mean / p10 / min / max score per bucket. Flags regression when
 * the most-recent half of the window drops meaningfully vs the prior half.
 *
 * Score per run: (totalPassed + 0.5 * totalWarned) / totalChecks * 100.
 * Mirrors the batch-verifier scoring formula so trend values match scorecards.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RUNS_FILE = join(__dirname, '..', 'runs.jsonl');

// Default alarm threshold: recent half of window must not drop >5pp (pp = percentage points)
// below prior half. Tuned conservatively — noise on small batches otherwise flags.
export const DEFAULT_REGRESSION_PP = 5;
export const DEFAULT_MIN_RUNS_EACH_HALF = 3;

function loadRuns() {
  if (!existsSync(RUNS_FILE)) return [];
  const raw = readFileSync(RUNS_FILE, 'utf-8');
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out;
}

/**
 * Compute one score value for a run from its stored assertion counts.
 * Returns null if the run has no assertions (placeholder / broken record).
 */
export function runScore(run) {
  let passed = 0, warned = 0, failed = 0;
  for (const counts of Object.values(run.assertions || {})) {
    passed += counts.passed || 0;
    warned += counts.warned || 0;
    failed += counts.failed || 0;
  }
  const total = passed + warned + failed;
  if (total === 0) return null;
  return Math.round(((passed + 0.5 * warned) / total) * 1000) / 10;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

/**
 * Compute buckets (1 per UTC day) of score statistics for a suite across a time window.
 *
 * @param {string} suite - suite id (required — trend for "all suites" isn't meaningful)
 * @param {Object} options - { days?: number, regressionPP?: number, minRuns?: number }
 * @returns {Object} {
 *   suite, windowDays, buckets: [{ day, runCount, mean, p10, min, max }, ...],
 *   overall: { runCount, mean, p10 },
 *   regression: { detected, recentMean, priorMean, deltaPP, reason },
 * }
 */
export function computeTrend(suite, options = {}) {
  const {
    days = 30,
    regressionPP = DEFAULT_REGRESSION_PP,
    minRuns = DEFAULT_MIN_RUNS_EACH_HALF,
  } = options;

  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const allRuns = loadRuns()
    .filter(r => r.suite === suite)
    .filter(r => new Date(r.ranAt).getTime() >= cutoffMs);

  // Bucket by UTC day
  const byDay = new Map();
  for (const run of allRuns) {
    const score = runScore(run);
    if (score == null) continue;
    const day = run.ranAt.slice(0, 10); // YYYY-MM-DD
    if (!byDay.has(day)) byDay.set(day, { day, scores: [] });
    byDay.get(day).scores.push(score);
  }

  const buckets = [...byDay.values()]
    .map(b => ({
      day: b.day,
      runCount: b.scores.length,
      mean: parseFloat((b.scores.reduce((a, s) => a + s, 0) / b.scores.length).toFixed(1)),
      p10:  percentile(b.scores, 10),
      min:  Math.min(...b.scores),
      max:  Math.max(...b.scores),
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  // Overall
  const allScores = allRuns.map(runScore).filter(s => s != null);
  const overall = {
    runCount: allScores.length,
    mean: allScores.length ? parseFloat((allScores.reduce((a, s) => a + s, 0) / allScores.length).toFixed(1)) : null,
    p10:  percentile(allScores, 10),
  };

  // Regression: compare the most-recent half of the window against the prior half.
  // Half is the run-sorted midpoint, NOT the time midpoint — avoids false alarms
  // when runs cluster unevenly.
  const sortedByTime = allRuns
    .filter(r => runScore(r) != null)
    .sort((a, b) => new Date(a.ranAt).getTime() - new Date(b.ranAt).getTime());
  const mid = Math.floor(sortedByTime.length / 2);
  const priorHalf  = sortedByTime.slice(0, mid);
  const recentHalf = sortedByTime.slice(mid);

  let regression = { detected: false, recentMean: null, priorMean: null, deltaPP: null, reason: null };
  if (priorHalf.length >= minRuns && recentHalf.length >= minRuns) {
    const priorScores  = priorHalf.map(runScore);
    const recentScores = recentHalf.map(runScore);
    const priorMean  = parseFloat((priorScores.reduce((a, s) => a + s, 0) / priorScores.length).toFixed(1));
    const recentMean = parseFloat((recentScores.reduce((a, s) => a + s, 0) / recentScores.length).toFixed(1));
    const deltaPP = parseFloat((recentMean - priorMean).toFixed(1));
    regression = {
      detected: deltaPP <= -regressionPP,
      recentMean,
      priorMean,
      deltaPP,
      reason: deltaPP <= -regressionPP
        ? `Recent mean ${recentMean}% is ${Math.abs(deltaPP)}pp below prior mean ${priorMean}% (threshold ${regressionPP}pp)`
        : null,
    };
  } else {
    regression.reason = `Insufficient data: need ≥${minRuns} runs per half, got prior=${priorHalf.length} recent=${recentHalf.length}`;
  }

  return { suite, windowDays: days, buckets, overall, regression };
}
