/**
 * run-capture.js - Record agent run inputs, outputs, and timing
 *
 * Thin wrapper that captures the context around any script execution.
 * Stores captures as JSON files in agentqa/captures/{captureId}.json.
 *
 * Pattern mirrors lib/accuracy-tracker.js (loadLog/saveLog JSON persistence).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CAPTURES_DIR = join(__dirname, '..', 'captures');
const ARCHIVE_DIR  = join(CAPTURES_DIR, 'archive');

// F12 rotation threshold. When the main captures directory exceeds this,
// the oldest captures are moved to captures/archive/YYYY-MM/ buckets.
const CAPTURE_RETENTION = parseInt(process.env.AGENTQA_CAPTURE_RETENTION || '500', 10);

function ensureCapturesDir() {
  if (!existsSync(CAPTURES_DIR)) mkdirSync(CAPTURES_DIR, { recursive: true });
}

/**
 * Archive the oldest captures when the main directory exceeds the retention
 * threshold. Files move to captures/archive/YYYY-MM/ based on the timestamp
 * encoded in their filename (capture-{Date.now()}.json).
 *
 * Runs on startCapture; no-op when count is within threshold.
 *
 * @param {number} keepRecent - retention threshold (default: AGENTQA_CAPTURE_RETENTION env / 500)
 * @returns {number} count of captures archived
 */
export function rotateCapturesIfNeeded(keepRecent = CAPTURE_RETENTION) {
  ensureCapturesDir();
  let files;
  try {
    files = readdirSync(CAPTURES_DIR)
      .filter(f => f.startsWith('capture-') && f.endsWith('.json'));
  } catch { return 0; }

  if (files.length <= keepRecent) return 0;

  // Filename timestamp sort — numeric suffix is monotonic since capture-{Date.now()}.
  const sorted = files.sort();
  const toArchive = sorted.slice(0, files.length - keepRecent);

  let moved = 0;
  for (const f of toArchive) {
    const m = f.match(/^capture-(\d+)\.json$/);
    if (!m) continue;
    const ts = parseInt(m[1], 10);
    if (!Number.isFinite(ts)) continue;

    const d = new Date(ts);
    const bucket = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const bucketDir = join(ARCHIVE_DIR, bucket);

    try {
      if (!existsSync(bucketDir)) mkdirSync(bucketDir, { recursive: true });
      renameSync(join(CAPTURES_DIR, f), join(bucketDir, f));
      moved++;
    } catch { /* best-effort; next tick will retry the survivors */ }
  }
  return moved;
}

// In-memory map of active captures (captureId → startedAt + inputs)
const _active = new Map();

/**
 * Start capturing a run. Returns a captureId.
 *
 * @param {string} scriptName - e.g., 'form-filler', 'agentqa-run'
 * @param {Object} inputs     - arbitrary inputs context (suite, dataFile, itemCount, etc.)
 * @returns {string} captureId
 */
export function startCapture(scriptName, inputs = {}) {
  // Lazy rotation so the main directory never grows unbounded (F12).
  try { rotateCapturesIfNeeded(); } catch { /* rotation is best-effort, never blocks capture */ }

  const captureId = `capture-${Date.now()}`;
  _active.set(captureId, {
    captureId,
    scriptName,
    inputs,
    startedAt: new Date().toISOString(),
    _startMs: Date.now(),
  });
  return captureId;
}

/**
 * End a capture and persist the record to disk.
 *
 * @param {string} captureId - from startCapture()
 * @param {Object} outputs   - result data (batchResult, filesModified, etc.)
 * @param {Error|null} error - if the run errored out
 * @returns {Object} complete capture record
 */
export function endCapture(captureId, outputs = {}, error = null) {
  const active = _active.get(captureId);
  if (!active) {
    // Graceful — return a minimal record if captureId was never registered
    return { captureId, error: 'captureId not found in active captures' };
  }

  const endMs = Date.now();
  const record = {
    captureId: active.captureId,
    scriptName: active.scriptName,
    inputs: active.inputs,
    outputs,
    startedAt: active.startedAt,
    completedAt: new Date().toISOString(),
    durationMs: endMs - active._startMs,
    error: error ? { message: error.message, stack: error.stack } : null,
    exitCode: error ? 1 : 0,
    complete: true,
  };

  _active.delete(captureId);
  saveCapture(record);
  return record;
}

/**
 * Incrementally save a capture while a run is in-flight (F3).
 * If the process dies before endCapture, the latest partial record survives
 * with { complete: false } so postmortem inspection has evidence.
 *
 * @param {string} captureId
 * @param {Object} partialOutputs
 */
export function updateCapture(captureId, partialOutputs = {}) {
  const active = _active.get(captureId);
  if (!active) return null;

  const record = {
    captureId: active.captureId,
    scriptName: active.scriptName,
    inputs: active.inputs,
    outputs: partialOutputs,
    startedAt: active.startedAt,
    completedAt: null,
    durationMs: Date.now() - active._startMs,
    error: null,
    exitCode: null,
    complete: false,
  };
  saveCapture(record);
  return record;
}

/**
 * Persist a capture record to disk.
 */
export function saveCapture(record) {
  ensureCapturesDir();
  const path = join(CAPTURES_DIR, `${record.captureId}.json`);
  writeFileSync(path, JSON.stringify(record, null, 2));
}

/**
 * Load a capture record from disk.
 *
 * @param {string} captureId
 * @returns {Object|null} capture record, or null if not found
 */
export function loadCapture(captureId) {
  ensureCapturesDir();
  const primary = join(CAPTURES_DIR, `${captureId}.json`);
  const paths = [primary];

  // Fall back to archive buckets for rotated captures.
  if (!existsSync(primary) && existsSync(ARCHIVE_DIR)) {
    const m = captureId.match(/^capture-(\d+)$/);
    if (m) {
      const d = new Date(parseInt(m[1], 10));
      const bucket = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      paths.push(join(ARCHIVE_DIR, bucket, `${captureId}.json`));
    }
  }

  for (const p of paths) {
    if (!existsSync(p)) continue;
    try { return JSON.parse(readFileSync(p, 'utf-8')); }
    catch { return null; }
  }
  return null;
}

/**
 * List recent captures (most recent first).
 * @param {number} limit
 * @returns {Array} array of { captureId, scriptName, startedAt, durationMs, exitCode }
 */
export function listCaptures(limit = 20) {
  ensureCapturesDir();
  try {
    const files = readdirSync(CAPTURES_DIR)
      .filter(f => f.startsWith('capture-') && f.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, limit);

    return files.map(f => {
      try {
        const record = JSON.parse(readFileSync(join(CAPTURES_DIR, f), 'utf-8'));
        return {
          captureId: record.captureId,
          scriptName: record.scriptName,
          startedAt: record.startedAt,
          durationMs: record.durationMs,
          exitCode: record.exitCode,
          error: record.error?.message || null,
        };
      } catch {
        return { captureId: f.replace('.json', ''), error: 'parse error' };
      }
    });
  } catch {
    return [];
  }
}
