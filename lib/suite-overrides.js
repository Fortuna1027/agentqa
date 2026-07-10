/**
 * suite-overrides.js — Sidecar layer that disables noisy assertions at runtime.
 *
 * Keeps suite JSON files clean and reversible. Auto-disable decisions live in
 * agentqa/suite-overrides.json and are applied when verifyBatch loads a suite.
 *
 * Schema:
 *   {
 *     "<suiteName>": {
 *       "<assertionId>": {
 *         "disabled": true,
 *         "disabledAt": "2026-04-17T...",
 *         "fpRate": 47.2,
 *         "runCount": 14,
 *         "reason": "auto: FP rate exceeded 40% over 14 runs"
 *       }
 *     }
 *   }
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getStats } from './assertion-tracker.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OVERRIDES_FILE = join(__dirname, '..', 'suite-overrides.json');
const AUDIT_FILE = join(__dirname, '..', 'overrides-audit.jsonl');

// Thresholds — tune here, not in callers.
export const HEALTH_THRESHOLDS = {
  autoDisable: { fpRate: 40, minRuns: 10, minChecks: 50 },
  atRisk:      { fpRate: 20, fnRate: 5,  minRuns: 5 },
};

function loadAll() {
  if (!existsSync(OVERRIDES_FILE)) return {};
  try { return JSON.parse(readFileSync(OVERRIDES_FILE, 'utf-8')); }
  catch { return {}; }
}

function saveAll(all) {
  writeFileSync(OVERRIDES_FILE, JSON.stringify(all, null, 2));
}

export function loadOverrides(suiteName) {
  return loadAll()[suiteName] || {};
}

/**
 * Apply overrides to a loaded suite. Returns { suite, skipped }.
 * Does not mutate the input.
 */
export function applyOverrides(suite, suiteName) {
  const overrides = loadOverrides(suiteName);
  const skipped = [];
  const filtered = (suite.assertions || []).filter(a => {
    const o = overrides[a.id];
    if (o?.disabled) {
      skipped.push({ id: a.id, name: a.name, reason: o.reason, fpRate: o.fpRate, runCount: o.runCount });
      return false;
    }
    return true;
  });
  return { suite: { ...suite, assertions: filtered }, skipped };
}

/**
 * Classify each assertion in the suite based on tracker stats.
 * Returns { disabled, shouldDisable, atRisk, healthy }.
 *
 * @param {string} suiteName
 * @param {Object} options - { windowDays?: number } F9: evaluate only runs within the last N days.
 */
export function evaluateSuiteHealth(suiteName, options = {}) {
  const stats = getStats(suiteName, { windowDays: options.windowDays });
  const overrides = loadOverrides(suiteName);
  const { autoDisable, atRisk } = HEALTH_THRESHOLDS;

  const result = { disabled: [], shouldDisable: [], atRisk: [], healthy: [] };

  for (const s of stats) {
    if (overrides[s.assertionId]?.disabled) {
      result.disabled.push({ ...s, override: overrides[s.assertionId] });
      continue;
    }
    const qualifiesForAutoDisable =
      s.runCount >= autoDisable.minRuns &&
      s.totalChecks >= autoDisable.minChecks &&
      s.fpRate > autoDisable.fpRate &&
      s.falsePositives > 0;

    if (qualifiesForAutoDisable) {
      result.shouldDisable.push(s);
    } else if (s.runCount >= atRisk.minRuns && (s.fpRate > atRisk.fpRate || s.fnRate > atRisk.fnRate)) {
      result.atRisk.push(s);
    } else {
      result.healthy.push(s);
    }
  }
  return result;
}

/**
 * Persist auto-disable decisions for a suite. Pass the array from
 * evaluateSuiteHealth().shouldDisable.
 *
 * Every apply is also written to overrides-audit.jsonl so the full history
 * survives even if suite-overrides.json is edited or deleted.
 */
export function autoDisable(suiteName, assertions, actor = 'cli') {
  if (!assertions.length) return [];
  const all = loadAll();
  if (!all[suiteName]) all[suiteName] = {};
  const applied = [];
  const timestamp = new Date().toISOString();
  for (const s of assertions) {
    const reason = `auto: FP rate ${s.fpRate}% exceeded ${HEALTH_THRESHOLDS.autoDisable.fpRate}% over ${s.runCount} runs`;
    all[suiteName][s.assertionId] = {
      disabled: true,
      disabledAt: timestamp,
      fpRate: s.fpRate,
      runCount: s.runCount,
      reason,
    };
    applied.push(s.assertionId);
    recordAuditEvent({ event: 'disable', suite: suiteName, assertionId: s.assertionId, fpRate: s.fpRate, runCount: s.runCount, reason, actor, at: timestamp });
  }
  saveAll(all);
  return applied;
}

/**
 * Re-enable a previously auto-disabled assertion. Writes to the audit log.
 * Returns true if the assertion was enabled, false if it wasn't disabled to begin with.
 */
export function reenableAssertion(suiteName, assertionId, reason = '', actor = 'cli') {
  const all = loadAll();
  const override = all[suiteName]?.[assertionId];
  if (!override?.disabled) return false;
  delete all[suiteName][assertionId];
  if (Object.keys(all[suiteName]).length === 0) delete all[suiteName];
  saveAll(all);
  recordAuditEvent({
    event: 'reenable',
    suite: suiteName,
    assertionId,
    priorFpRate: override.fpRate,
    priorRunCount: override.runCount,
    priorDisabledAt: override.disabledAt,
    reason,
    actor,
    at: new Date().toISOString(),
  });
  return true;
}

function recordAuditEvent(entry) {
  try {
    appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n');
  } catch {
    // Audit log failure must never block the core operation.
  }
}
