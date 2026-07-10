/**
 * prompt-loader.js — Load versioned LLM prompts (F7).
 *
 * Prompts live at agentqa/prompts/<name>/<version>.md so any change to the
 * rubric is explicit, diffable, and stamped on every verdict produced under
 * that version. Trend queries can then filter to one prompt version so a
 * rubric change doesn't invalidate historical comparisons.
 *
 * Version resolution: pass an explicit version, or "latest" (default) to
 * pick the highest vN.md in the directory. Version strings follow `v<major>[.<minor>]`.
 */

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = join(__dirname, '..', 'prompts');

const _cache = new Map();

function parseVersion(file) {
  const m = file.match(/^v(\d+)(?:\.(\d+))?\.md$/);
  if (!m) return null;
  const major = parseInt(m[1], 10);
  const minor = m[2] != null ? parseInt(m[2], 10) : 0;
  return { version: m[2] != null ? `v${m[1]}.${m[2]}` : `v${m[1]}`, major, minor };
}

/**
 * Find the latest version file in a prompt directory.
 * Returns the version string (e.g., "v1", "v2.1") or null if none exist.
 */
export function latestVersion(promptName) {
  const dir = join(PROMPTS_DIR, promptName);
  if (!existsSync(dir)) return null;
  const candidates = readdirSync(dir)
    .map(parseVersion)
    .filter(Boolean)
    .sort((a, b) => (b.major - a.major) || (b.minor - a.minor));
  return candidates.length ? candidates[0].version : null;
}

/**
 * Load a versioned prompt.
 *
 * @param {string} promptName - e.g., 'ai-title-eval'
 * @param {string} version    - e.g., 'v1', 'v2.3', or 'latest'
 * @returns {Object} { version, template } where template is the raw prompt body
 */
export function loadPrompt(promptName, version = 'latest') {
  const resolvedVersion = version === 'latest' ? latestVersion(promptName) : version;
  if (!resolvedVersion) {
    throw new Error(`No prompt versions found for "${promptName}" under ${PROMPTS_DIR}`);
  }

  const cacheKey = `${promptName}::${resolvedVersion}`;
  if (_cache.has(cacheKey)) return _cache.get(cacheKey);

  const path = join(PROMPTS_DIR, promptName, `${resolvedVersion}.md`);
  if (!existsSync(path)) {
    throw new Error(`Prompt not found: ${path}`);
  }
  const template = readFileSync(path, 'utf-8');
  const entry = { version: resolvedVersion, template };
  _cache.set(cacheKey, entry);
  return entry;
}
