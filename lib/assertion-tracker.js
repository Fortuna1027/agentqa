/**
 * assertion-tracker.js - Self-improvement loop for AgentQA
 *
 * Tracks assertion verdicts per run and human overrides (false positives /
 * false negatives). After N runs, surfaces underperforming assertions so you
 * can tighten or loosen thresholds.
 *
 * Storage: append-only JSONL
 *   agentqa/runs.jsonl       — one run per line
 *   agentqa/overrides.jsonl  — one override per line
 *
 * Why JSONL: writeFileSync of a monolithic JSON loses data under concurrent
 * runs (last-write-wins). appendFileSync of a single line is atomic on POSIX
 * when the line is below PIPE_BUF (~4KB), which our records are.
 *
 * Migration: on first load, if JSONL files don't exist but the legacy
 * assertion-log.json does, the rows are one-shot migrated and the legacy
 * file is renamed to assertion-log.json.pre-jsonl for safekeeping.
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { sumRunCost } from './cost.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const RUNS_FILE      = join(ROOT, 'runs.jsonl');
const OVERRIDES_FILE = join(ROOT, 'overrides.jsonl');
const LEGACY_FILE    = join(ROOT, 'assertion-log.json');
const LEGACY_BACKUP  = join(ROOT, 'assertion-log.json.pre-jsonl');

// ─── One-time migration ───────────────────────────────────────────────────────
// Runs automatically on first access if the legacy monolith exists and the
// JSONL files don't. Idempotent: if either JSONL file already exists, skip.

let _migrationChecked = false;
function migrateLegacyIfNeeded() {
  if (_migrationChecked) return;
  _migrationChecked = true;

  if (existsSync(RUNS_FILE) || existsSync(OVERRIDES_FILE)) return; // already migrated
  if (!existsSync(LEGACY_FILE)) return; // nothing to migrate

  let legacy;
  try {
    legacy = JSON.parse(readFileSync(LEGACY_FILE, 'utf-8'));
  } catch {
    return; // unreadable — leave it alone
  }

  const runs      = Array.isArray(legacy.runs)      ? legacy.runs      : [];
  const overrides = Array.isArray(legacy.overrides) ? legacy.overrides : [];

  if (runs.length) {
    const body = runs.map(r => JSON.stringify(r)).join('\n') + '\n';
    writeFileSync(RUNS_FILE, body);
  } else {
    writeFileSync(RUNS_FILE, '');
  }
  if (overrides.length) {
    const body = overrides.map(o => JSON.stringify(o)).join('\n') + '\n';
    writeFileSync(OVERRIDES_FILE, body);
  } else {
    writeFileSync(OVERRIDES_FILE, '');
  }

  // Preserve the legacy file as backup so nothing is lost if a reader
  // was mid-read during migration.
  try { renameSync(LEGACY_FILE, LEGACY_BACKUP); } catch { /* best-effort */ }
}

// ─── Low-level I/O ────────────────────────────────────────────────────────────

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf-8');
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); }
    catch { /* skip a corrupted line rather than crashing the whole read */ }
  }
  return out;
}

function appendLine(path, obj) {
  appendFileSync(path, JSON.stringify(obj) + '\n');
}

function loadRuns()      { migrateLegacyIfNeeded(); return readJsonl(RUNS_FILE); }
function loadOverrides() { migrateLegacyIfNeeded(); return readJsonl(OVERRIDES_FILE); }

// ─── Record Run ───────────────────────────────────────────────────────────────

/**
 * Record assertion verdict counts from a completed run.
 *
 * @param {string} runId         - captureId or any unique run identifier
 * @param {string} suite         - suite id (e.g., 'sanity-check')
 * @param {Array}  itemResults   - from verifyBatch().items
 * @param {Array}  batchVerdicts - from verifyBatch().batchVerdicts
 * @param {Object} options       - { runKey?: string } content-hash key for F2 idempotency
 * @returns {Object} { recorded: boolean, reason?: string, runKey?: string }
 */
export function recordRun(runId, suite, itemResults = [], batchVerdicts = [], options = {}) {
  migrateLegacyIfNeeded();

  const { runKey = null, force = false } = options;

  // F2 idempotency: if a run with this runKey already exists, skip recording.
  if (runKey && !force) {
    const runs = loadRuns();
    const existing = runs.find(r => r.runKey === runKey);
    if (existing) {
      return { recorded: false, reason: `duplicate runKey (first seen in ${existing.runId} at ${existing.ranAt})`, runKey };
    }
  }

  // Aggregate verdict counts per assertion. Verdict status is 'pass' | 'warn'
  // | 'fail' but the counters are named 'passed' | 'warned' | 'failed' to
  // match the getStats contract — translate here, don't mirror the status
  // string verbatim. (This line was the longstanding no-op bug.)
  const STATUS_TO_COUNTER = { pass: 'passed', warn: 'warned', fail: 'failed', 'not-evaluated': 'notEvaluated' };
  const assertions = {};
  const bump = (v) => {
    if (!assertions[v.assertionId]) {
      assertions[v.assertionId] = { name: v.name, passed: 0, warned: 0, failed: 0, notEvaluated: 0 };
    }
    const key = STATUS_TO_COUNTER[v.status];
    if (key) assertions[v.assertionId][key]++;
  };
  for (const item of itemResults) {
    for (const v of (item.verdicts || [])) bump(v);
  }
  for (const v of (batchVerdicts || [])) bump(v);

  // Roll up cost from AI-evaluator verdicts (F8). Zero-cost runs still get
  // a cost object (with totals=0) so downstream aggregators don't need to
  // branch on presence.
  const cost = sumRunCost(itemResults, batchVerdicts);

  const record = {
    runId,
    suite,
    ranAt: new Date().toISOString(),
    itemCount: itemResults.length,
    assertions,
    cost,
  };
  if (runKey) record.runKey = runKey;

  appendLine(RUNS_FILE, record);
  return { recorded: true, runKey };
}

// ─── Record Override ──────────────────────────────────────────────────────────

/**
 * Record a human correction — mark an assertion verdict as wrong.
 */
export function recordOverride(runId, sku, assertionId, originalVerdict, override, reason = '') {
  migrateLegacyIfNeeded();
  appendLine(OVERRIDES_FILE, {
    runId,
    sku,
    assertionId,
    originalVerdict,
    override,
    reason,
    timestamp: new Date().toISOString(),
  });
}

// ─── Stats ────────────────────────────────────────────────────────────────────

/**
 * Get per-assertion accuracy statistics for a suite.
 *
 * @param {string} suite - suite id to filter (or null for all)
 * @param {Object} options - { windowDays?: number } F9: only count runs within the last N days.
 *                           Pass as second arg; accepts { windowDays } or a bare number for legacy.
 * @returns {Array} per-assertion stats
 */
export function getStats(suite = null, options = {}) {
  const windowDays = typeof options === 'number' ? options : options.windowDays;
  const runs      = loadRuns();
  const overrides = loadOverrides();

  let filteredRuns = suite ? runs.filter(r => r.suite === suite) : runs;
  if (windowDays && Number.isFinite(windowDays) && windowDays > 0) {
    const cutoffMs = Date.now() - windowDays * 24 * 60 * 60 * 1000;
    filteredRuns = filteredRuns.filter(r => new Date(r.ranAt).getTime() >= cutoffMs);
  }
  if (filteredRuns.length === 0) return [];

  const totals = {};
  for (const run of filteredRuns) {
    for (const [assertionId, counts] of Object.entries(run.assertions || {})) {
      if (!totals[assertionId]) {
        totals[assertionId] = { name: counts.name, passed: 0, warned: 0, failed: 0, notEvaluated: 0, runCount: 0 };
      }
      totals[assertionId].passed += counts.passed || 0;
      totals[assertionId].warned += counts.warned || 0;
      totals[assertionId].failed += counts.failed || 0;
      // C5: old runs.jsonl records predate notEvaluated — guard with || 0, else
      // 0 + undefined = NaN and every NaN comparison is silently false.
      totals[assertionId].notEvaluated += counts.notEvaluated || 0;
      totals[assertionId].runCount++;
    }
  }

  // When either suite or windowDays filter is active, overrides must also be
  // filtered to runs in the filtered set — otherwise we'd mix stale overrides
  // from outside the window into a "recent" stats view.
  const anyFilter = Boolean(suite) || Boolean(windowDays);
  const relevantRunIds = anyFilter ? new Set(filteredRuns.map(r => r.runId)) : null;

  const overrideCounts = {};
  for (const override of overrides) {
    if (relevantRunIds && !relevantRunIds.has(override.runId)) continue;
    const key = override.assertionId;
    if (!overrideCounts[key]) overrideCounts[key] = { falsePositives: 0, falseNegatives: 0, overrides: [] };
    if ((override.originalVerdict === 'fail' || override.originalVerdict === 'warn') && override.override === 'pass') {
      overrideCounts[key].falsePositives++;
    }
    if (override.originalVerdict === 'pass' && (override.override === 'fail' || override.override === 'warn')) {
      overrideCounts[key].falseNegatives++;
    }
    overrideCounts[key].overrides.push(override);
  }

  return Object.entries(totals).map(([assertionId, t]) => {
    const total = t.passed + t.warned + t.failed;
    const ov = overrideCounts[assertionId] || { falsePositives: 0, falseNegatives: 0 };
    const fpRate = total > 0 ? (ov.falsePositives / Math.max(1, t.failed + t.warned) * 100) : 0;
    const fnRate = total > 0 ? (ov.falseNegatives / Math.max(1, t.passed) * 100) : 0;

    let health = 'healthy';
    let recommendation = null;
    if (fpRate > 20) {
      health = 'review';
      recommendation = `FP rate ${fpRate.toFixed(1)}% — consider loosening threshold or expanding valid values`;
    } else if (fnRate > 5) {
      health = 'review';
      recommendation = `FN rate ${fnRate.toFixed(1)}% — assertion is missing real failures, consider tightening`;
    }

    return {
      assertionId,
      name: t.name,
      runCount: t.runCount,
      totalChecks: total,
      passed: t.passed,
      warned: t.warned,
      failed: t.failed,
      notEvaluated: t.notEvaluated,
      falsePositives: ov.falsePositives,
      falseNegatives: ov.falseNegatives,
      fpRate: parseFloat(fpRate.toFixed(1)),
      fnRate: parseFloat(fnRate.toFixed(1)),
      health,
      recommendation,
    };
  });
}

/**
 * Get recent human overrides for review.
 */
export function getRecentOverrides(limit = 20) {
  const overrides = loadOverrides();
  return overrides.slice(-limit);
}
