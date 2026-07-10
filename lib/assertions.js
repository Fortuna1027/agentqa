/**
 * assertions.js - Core assertion engine for AgentQA
 *
 * Pure functions only. No side effects. No I/O. No dependencies.
 * Every function returns a structured verdict object.
 *
 * Verdict shape:
 *   { assertionId, name, status: 'pass'|'warn'|'fail'|'not-evaluated', value, message, meta }
 */

// ─── Liveness Guard status ──────────────────────────────────────────────────────
// A distinct, NON-passing verdict for an assertion that could not evaluate (a
// required field was absent / unreadable). It is NOT a pass and NOT a silent
// skip — it drags the score (see batch-verifier.js buildSummary) and can be
// escalated to a hard fail via a suite/global `failOnNotEvaluated`. Introduced
// 2026-06-27 to kill the silent-skip false-pass class (2026-05-28 incident).
// NB: distinct from the *value* string 'no-verification-data' that the
// price-verified handler emits on a legitimate status:'pass'.
export const NOT_EVALUATED = 'not-evaluated';

// ─── Valid Condition Values ────────────────────────────────────────────────────
// Canonical source of truth — extracted from qc-validate.js

export const VALID_CONDITIONS = [
  'brand new',
  'like new',
  'new with imperfections',
  'excellent',
  'good',
  'fair',
];

// ─── Condition Normalizer ──────────────────────────────────────────────────────
// Extracted from qc-validate.js — handles Vision's verbose condition strings

export function normalizeCondition(c) {
  if (!c) return null;
  let n = c.toLowerCase().trim();
  n = n.replace(/\s*condition\s*/g, '').trim();

  const conditionMap = {
    'brand new':               'brand new',
    'new with tags':           'brand new',
    'nwt':                     'brand new',
    'like new':                'like new',
    'new without tags':        'like new',
    'nwot':                    'like new',
    'new with imperfections':  'new with imperfections',
    'excellent':               'excellent',
    'good':                    'good',
    'fair':                    'fair',
    'pre-owned':               'good',
    'preowned':                'good',
    'used':                    'good',
    'new':                     'brand new',
    'like_new':                'like new',
    'new_with_imperfections':  'new with imperfections',
  };
  if (conditionMap[n]) return conditionMap[n];

  n = n.replace(/[,;].*$/, '').trim();
  n = n.replace(/\s+(gently|lightly|heavily|barely|with|and)\s+.+$/, '').trim();
  if (conditionMap[n]) return conditionMap[n];

  for (const key of Object.keys(conditionMap)) {
    if (n.startsWith(key)) return conditionMap[key];
  }

  return n;
}

// ─── Verdict Constructor ───────────────────────────────────────────────────────

function makeVerdict(assertionId, name, status, value, message = null, meta = {}) {
  return { assertionId, name, status, value, message, meta };
}

/**
 * Build a NOT_EVALUATED verdict — the assertion could not run (required field
 * absent / unreadable). Single source of truth so handlers and the engine gate
 * emit an identical shape.
 */
export function makeNotEvaluated(id, name, message = 'Required field absent — assertion not evaluated', meta = {}) {
  return makeVerdict(id, name, NOT_EVALUATED, null, message, meta);
}

// ─── Primitive Assertions ──────────────────────────────────────────────────────

/**
 * Assert that a value is non-null and non-empty.
 */
export function assertPresence(value, opts = {}) {
  const { id = 'presence', name = 'Field is present', level = 'error' } = opts;
  const isEmpty = value === null || value === undefined || value === '';
  if (isEmpty) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value, 'Field is null or empty');
  }
  return makeVerdict(id, name, 'pass', value);
}

/**
 * Assert that actual equals expected (after optional normalization).
 */
export function assertEquality(actual, expected, opts = {}) {
  const { id = 'equality', name = 'Values match', level = 'error', normalize = (v) => v } = opts;
  const a = normalize(actual);
  const e = normalize(expected);
  if (a !== e) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, actual, `Expected "${e}" but got "${a}"`);
  }
  return makeVerdict(id, name, 'pass', actual);
}

/**
 * Assert that a numeric value is within [min, max].
 */
export function assertRange(value, min, max, opts = {}) {
  const { id = 'range', name = `Value within ${min}–${max}`, level = 'error' } = opts;
  const num = Number(value);
  if (isNaN(num)) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value, `Value "${value}" is not a number`);
  }
  if (num < min || num > max) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value, `${num} is outside range [${min}, ${max}]`);
  }
  return makeVerdict(id, name, 'pass', value);
}

/**
 * Assert that a string value matches a regex pattern.
 */
export function assertRegex(value, pattern, opts = {}) {
  const { id = 'regex', name = `Matches ${pattern}`, level = 'error' } = opts;
  const str = String(value ?? '');
  if (!pattern.test(str)) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value, `"${str}" does not match pattern ${pattern}`);
  }
  return makeVerdict(id, name, 'pass', value);
}

/**
 * Assert that a value is one of an allowed set of values.
 */
export function assertEnum(value, allowedValues, opts = {}) {
  const { id = 'enum', name = 'Valid value', level = 'error', normalize = (v) => v } = opts;
  const normalized = normalize(value);
  if (!allowedValues.includes(normalized)) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value,
      `"${value}" (normalized: "${normalized}") not in [${allowedValues.join(', ')}]`);
  }
  return makeVerdict(id, name, 'pass', value);
}

/**
 * Assert using a custom predicate function.
 * fn(value) must return { pass: boolean, message?: string }
 */
export function assertCustom(value, fn, opts = {}) {
  const { id = 'custom', name = 'Custom check', level = 'error' } = opts;
  try {
    const result = fn(value);
    if (!result.pass) {
      const status = level === 'warn' ? 'warn' : 'fail';
      return makeVerdict(id, name, status, value, result.message || 'Custom check failed');
    }
    return makeVerdict(id, name, 'pass', value);
  } catch (err) {
    return makeVerdict(id, name, 'fail', value, `Custom check threw: ${err.message}`);
  }
}

/**
 * Assert that a value has not been seen before in seenSet.
 * Mutates seenSet by adding the value (caller owns the Set).
 */
export function assertUnique(value, seenSet, opts = {}) {
  const { id = 'unique', name = 'Value is unique', level = 'error' } = opts;
  const key = String(value ?? '');
  if (seenSet.has(key)) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value, `Duplicate value "${key}" already seen in this batch`);
  }
  seenSet.add(key);
  return makeVerdict(id, name, 'pass', value);
}

/**
 * Batch-level assertion: ensure drop rate is within acceptable bounds.
 * An item is considered "dropped" if it has no pageUrl (was never saved to Nifty).
 * @param {Array} items - full items array
 * @param {Object} opts - { maxRate: 0, id, name, level }
 */
export function assertDropRate(items, opts = {}) {
  const { id = 'drop-rate', name = 'Batch drop rate', level = 'warn', maxRate = 0 } = opts;
  if (!items || items.length === 0) {
    return makeVerdict(id, name, 'warn', null, 'No items to check drop rate');
  }
  const dropped = items.filter(item => !item.pageUrl && !item._pageUrl).length;
  const rate = dropped / items.length;
  const value = `${dropped}/${items.length} (${(rate * 100).toFixed(1)}%)`;
  if (rate > maxRate) {
    const status = level === 'warn' ? 'warn' : 'fail';
    return makeVerdict(id, name, status, value,
      `${dropped} items missing pageUrl (${(rate * 100).toFixed(1)}% drop rate, max ${(maxRate * 100).toFixed(1)}%)`);
  }
  return makeVerdict(id, name, 'pass', value);
}
