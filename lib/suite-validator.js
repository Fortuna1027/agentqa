/**
 * suite-validator.js — Shape-validate a suite JSON before the runner loads it.
 *
 * Rejects malformed suites with a human-readable error list instead of letting
 * unknown assertion types silently degrade to "warn: unknown type" at runtime.
 *
 * Contract: validateSuite(suite, suiteName) → { valid, errors }
 *   errors is [] on success, [string, ...] on failure.
 *
 * Callers that want loud failure should use assertValidSuite(suite, suiteName)
 * which throws SuiteValidationError with a joined message.
 */

import { KNOWN_ASSERTION_TYPES } from './batch-verifier.js';

const VALID_LEVELS = new Set(['error', 'warn']);

export class SuiteValidationError extends Error {
  constructor(suiteName, errors) {
    super(`Suite "${suiteName}" is invalid:\n  - ${errors.join('\n  - ')}`);
    this.name = 'SuiteValidationError';
    this.suiteName = suiteName;
    this.errors = errors;
  }
}

/**
 * Validate a loaded suite object. Returns { valid, errors }.
 * Non-fatal warnings (unknown but non-breaking keys) are currently not collected;
 * anything that would cause a silent coverage hole is returned as an error.
 */
export function validateSuite(suite, suiteName) {
  const errors = [];

  if (!suite || typeof suite !== 'object' || Array.isArray(suite)) {
    return { valid: false, errors: ['suite must be a JSON object'] };
  }

  // Top-level shape
  if (typeof suite.id !== 'string' || !suite.id.trim()) {
    errors.push('missing required field "id" (string)');
  }
  if (suite.version !== undefined && typeof suite.version !== 'string' && typeof suite.version !== 'number') {
    errors.push('"version" must be a string or number');
  }
  if (suite.description !== undefined && typeof suite.description !== 'string') {
    errors.push('"description" must be a string');
  }
  if (suite.topologyRequired !== undefined && typeof suite.topologyRequired !== 'boolean') {
    errors.push('"topologyRequired" must be a boolean');
  }
  // C4: a typo here (failOnNotevaluated) would silently no-op and restore the
  // pre-2026-06-27 silent-skip behavior — validate it loudly.
  if (suite.failOnNotEvaluated !== undefined && typeof suite.failOnNotEvaluated !== 'boolean') {
    errors.push('"failOnNotEvaluated" must be a boolean');
  }
  if (!Array.isArray(suite.assertions)) {
    errors.push('"assertions" must be an array');
    return { valid: false, errors };
  }
  if (suite.assertions.length === 0 && suite.placeholder !== true) {
    errors.push('"assertions" array is empty — suite would do nothing. Set "placeholder": true if this is intentional.');
  }

  // Per-assertion shape
  const seenIds = new Set();
  suite.assertions.forEach((a, idx) => {
    const loc = `assertions[${idx}]`;

    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      errors.push(`${loc}: must be an object`);
      return;
    }

    if (typeof a.id !== 'string' || !a.id.trim()) {
      errors.push(`${loc}: missing required field "id" (string)`);
    } else if (seenIds.has(a.id)) {
      errors.push(`${loc}: duplicate id "${a.id}"`);
    } else {
      seenIds.add(a.id);
    }

    if (typeof a.name !== 'string' || !a.name.trim()) {
      errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: missing required field "name" (string)`);
    }

    if (typeof a.type !== 'string' || !a.type.trim()) {
      errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: missing required field "type" (string)`);
    } else if (!KNOWN_ASSERTION_TYPES.has(a.type)) {
      errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: unknown assertion type "${a.type}". Known types: ${[...KNOWN_ASSERTION_TYPES].sort().join(', ')}`);
    }

    if (a.level !== undefined && !VALID_LEVELS.has(a.level)) {
      errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: "level" must be one of ${[...VALID_LEVELS].join(', ')} (got "${a.level}")`);
    }

    if (a.params !== undefined && (typeof a.params !== 'object' || a.params === null || Array.isArray(a.params))) {
      errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: "params" must be an object`);
    }

    if (a.batchLevel !== undefined && typeof a.batchLevel !== 'boolean') {
      errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: "batchLevel" must be a boolean`);
    }

    // C4: declared liveness requires — must be a string[] when present. A typo
    // (`requiers`) is silently ignored otherwise, disabling the gate.
    if (a.requires !== undefined) {
      if (!Array.isArray(a.requires) || a.requires.some(f => typeof f !== 'string' || !f.trim())) {
        errors.push(`${loc}${a.id ? ` (${a.id})` : ''}: "requires" must be an array of non-empty field-name strings`);
      }
    }
  });

  return { valid: errors.length === 0, errors };
}

/**
 * Validate and throw on failure. Convenience for loaders that want loud failure.
 */
export function assertValidSuite(suite, suiteName) {
  const { valid, errors } = validateSuite(suite, suiteName);
  if (!valid) throw new SuiteValidationError(suiteName, errors);
  return suite;
}
