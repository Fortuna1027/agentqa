/**
 * title-scorer.js — Rule-based eBay title quality scorer
 *
 * Pure function. No API calls. Loads brand-dictionary.json once for alias matching.
 * Scores a title 0-10 based on measurable quality signals.
 *
 * Score 8-10 → pass, 5-7 → warn, 0-4 → fail
 *
 * Usage:
 *   import { scoreTitle } from './title-scorer.js';
 *   const result = scoreTitle(item, { passThreshold: 8, warnThreshold: 5 });
 *   // { score: 9, status: 'pass', breakdown: {...}, suggestions: [] }
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Brand Alias Map ──────────────────────────────────────────────────────────
// Build a reverse map: canonical brand → all known aliases (including itself)
// So "Levi Strauss & Co." → ["levi's", "levi", "levis", "levi strauss & co", ...]

let _brandAliases = null;
let _brandAliasesLoaded = false;
export function brandAliasesAvailable() { return _brandAliasesLoaded; }

function getBrandAliases() {
  if (_brandAliases) return _brandAliases;

  _brandAliases = new Map(); // lowercase canonical → Set of lowercase aliases
  const dictPath = join(__dirname, '../../lib/brand-dictionary.json');
  try {
    const dict = JSON.parse(readFileSync(dictPath, 'utf-8'));
    const normMap = dict.normalizationMap || {};

    for (const [variant, canonical] of Object.entries(normMap)) {
      const key = canonical.toLowerCase();
      if (!_brandAliases.has(key)) _brandAliases.set(key, new Set());
      _brandAliases.get(key).add(variant.toLowerCase());
      _brandAliases.get(key).add(canonical.toLowerCase());
    }
    _brandAliasesLoaded = true;
  } catch (err) {
    console.warn(`[title-scorer] brand-dictionary load failed (${dictPath}): ${err.message} — alias matching disabled`);
  }

  return _brandAliases;
}

/**
 * Check if any known alias of the brand appears in the title.
 * Returns the matched alias or null.
 */
function brandFoundInTitle(brand, titleLower) {
  const brandLower = brand.toLowerCase();

  // Direct match
  if (titleLower.includes(brandLower)) return brandLower;

  // Check all aliases of the canonical form
  const aliases = getBrandAliases();

  // Find which canonical group this brand belongs to
  let candidateAliases = aliases.get(brandLower);

  // If not a canonical name, search all groups for this brand as a variant
  if (!candidateAliases) {
    for (const [canonical, aliasSet] of aliases) {
      if (aliasSet.has(brandLower)) {
        candidateAliases = aliasSet;
        break;
      }
    }
  }

  if (candidateAliases) {
    for (const alias of candidateAliases) {
      if (titleLower.includes(alias)) return alias;
    }
  }

  return null;
}

// ─── Banned Words ─────────────────────────────────────────────────────────────
// Words that waste title space, violate eBay policies, or signal amateur listings.

const BANNED_WORDS = new Set([
  'look', 'l@@k', 'wow', 'amazing', 'must see', 'rare find',
  'free shipping', 'fast shipping', 'hot', 'sexy', 'fire',
  'best deal', 'cheap', 'wholesale', 'lot of', 'bundle deal',
  'authentic guaranteed', 'real', '100% authentic',
  'please read', 'read description', 'as is',
]);

// Common item type keywords that buyers actually search for
const ITEM_TYPE_KEYWORDS = new Set([
  'shirt', 'polo', 'tee', 't-shirt', 'button', 'dress shirt',
  'quarter zip', '1/4 zip', 'half zip', '1/2 zip', 'full zip',
  'pullover', 'sweater', 'hoodie', 'sweatshirt', 'jacket',
  'coat', 'vest', 'blazer', 'sport coat',
  'pants', 'jeans', 'shorts', 'chinos', 'khakis', 'trousers',
  'joggers', 'sweatpants', 'cargo',
  'suit', 'tuxedo',
  'henley', 'tank', 'jersey', 'windbreaker', 'anorak', 'parka',
  'fleece', 'cardigan', 'crewneck', 'v-neck',
]);

// ─── Score Function ───────────────────────────────────────────────────────────

/**
 * Score a listing title based on measurable quality rules.
 *
 * @param {Object} item - Item with title, brand, itemType, size, color, pattern
 * @param {Object} opts - { passThreshold: 8, warnThreshold: 5 }
 * @returns {Object} { score, status, breakdown, suggestions }
 */
export function scoreTitle(item, opts = {}) {
  const { passThreshold = 8, warnThreshold = 5 } = opts;
  const title = (item.formattedTitle || item.title || '').trim();
  const titleLower = title.toLowerCase();
  const brand = (item.brand || '').trim();
  const brandLower = brand.toLowerCase();
  const itemType = (item.itemType || '').trim().toLowerCase();
  const size = (item.size || '').trim();
  const color = (item.color || '').trim().toLowerCase();
  const pattern = (item.pattern || '').trim().toLowerCase();

  let score = 0;
  const breakdown = {};
  const suggestions = [];
  if (!brandAliasesAvailable()) {
    getBrandAliases(); // trigger load + warn
    if (!brandAliasesAvailable()) breakdown.brandAliasMatchingDisabled = true;
  }

  // ── Brand present (2 points) ──
  const matchedAlias = brand ? brandFoundInTitle(brand, titleLower) : null;
  if (brand && matchedAlias) {
    score += 2;
    breakdown.brandPresent = true;
  } else if (brand) {
    breakdown.brandPresent = false;
    suggestions.push(`Add brand "${brand}" to title`);
  } else {
    // No brand data — give partial credit, can't check
    score += 1;
    breakdown.brandPresent = null;
  }

  // ── Brand positioned first (1 point) ──
  if (brand && matchedAlias && titleLower.startsWith(matchedAlias)) {
    score += 1;
    breakdown.brandFirst = true;
  } else if (brand && matchedAlias) {
    // Brand is in title but not first — check if title starts with any alias
    const aliases = getBrandAliases();
    let startsWithAlias = false;
    const brandKey = brandLower;
    let allAliases = aliases.get(brandKey);
    if (!allAliases) {
      for (const [, aliasSet] of aliases) {
        if (aliasSet.has(brandKey)) { allAliases = aliasSet; break; }
      }
    }
    if (allAliases) {
      for (const alias of allAliases) {
        if (titleLower.startsWith(alias)) { startsWithAlias = true; break; }
      }
    }
    if (startsWithAlias) {
      score += 1;
      breakdown.brandFirst = true;
    } else {
      breakdown.brandFirst = false;
      suggestions.push('Move brand to start of title');
    }
  } else {
    breakdown.brandFirst = false;
  }

  // ── Item type present (1.5 points) ──
  const titleWords = titleLower.split(/\s+/);
  const hasItemType = itemType && titleLower.includes(itemType);
  const hasGenericType = [...ITEM_TYPE_KEYWORDS].some(kw => titleLower.includes(kw));

  if (hasItemType || hasGenericType) {
    score += 1.5;
    breakdown.itemType = true;
  } else {
    breakdown.itemType = false;
    if (itemType) suggestions.push(`Add item type "${itemType}" to title`);
  }

  // ── Size present (1.5 points) ──
  if (size) {
    const sizeLower = size.toLowerCase();
    // Generate all reasonable format variants
    const sizePatterns = [
      sizeLower,
      sizeLower.replace(/\s+/g, ''),
      // W38 L34 → 38x34
      sizeLower.replace(/w\s*(\d+)\s*l\s*(\d+)/i, '$1x$2'),
      // 34/30 → 34x30
      sizeLower.replace(/(\d+)\/(\d+)/, '$1x$2'),
      // Strip W/L prefixes: W38 → 38
      sizeLower.replace(/^w\s*/i, '').replace(/\s*l\s*/i, 'x'),
      // Letter sizes: LARGE → l, MEDIUM → m, etc.
      sizeLower.replace(/x-large/i, 'xl').replace(/extra large/i, 'xl')
        .replace(/large/i, 'l').replace(/medium/i, 'm').replace(/small/i, 's'),
      // XL/TG → xl, XXL/TTG → xxl (strip bilingual suffix)
      sizeLower.replace(/\/(ttg|tg|tp|g|m|p)$/i, ''),
    ];
    const found = sizePatterns.some(sp => sp && titleLower.includes(sp));
    if (found) {
      score += 1.5;
      breakdown.sizePresent = true;
    } else {
      breakdown.sizePresent = false;
      suggestions.push(`Add size "${size}" to title`);
    }
  } else {
    // No size data — partial credit
    score += 0.5;
    breakdown.sizePresent = null;
  }

  // ── Color/pattern present (1 point) ──
  const hasColor = color && color !== 'unknown' && titleLower.includes(color);
  const hasPattern = pattern && pattern !== 'unknown' && pattern !== 'solid' && titleLower.includes(pattern);
  if (hasColor || hasPattern) {
    score += 1;
    breakdown.colorPattern = true;
  } else if (color && color !== 'unknown') {
    breakdown.colorPattern = false;
    suggestions.push(`Consider adding color "${color}" to title`);
  } else {
    // No color data — partial credit
    score += 0.5;
    breakdown.colorPattern = null;
  }

  // ── Length efficiency (1 point) ──
  const len = title.length;
  if (len >= 60 && len <= 80) {
    score += 1;
    breakdown.lengthEfficient = true;
  } else if (len >= 40 && len < 60) {
    score += 0.5;
    breakdown.lengthEfficient = false;
    suggestions.push(`Title is ${len} chars — add keywords to use available space (target 60-80)`);
  } else if (len > 80) {
    breakdown.lengthEfficient = false;
    // Don't add suggestion — title-length assertion already catches this
  } else {
    breakdown.lengthEfficient = false;
    suggestions.push(`Title is only ${len} chars — significant space wasted`);
  }

  // ── No keyword stuffing (1 point) ──
  const wordCounts = {};
  for (const word of titleWords) {
    if (word.length <= 2) continue; // skip "of", "in", etc.
    wordCounts[word] = (wordCounts[word] || 0) + 1;
  }
  const stuffedWords = Object.entries(wordCounts).filter(([, count]) => count >= 3);
  if (stuffedWords.length === 0) {
    score += 1;
    breakdown.noStuffing = true;
  } else {
    breakdown.noStuffing = false;
    suggestions.push(`Repeated words: ${stuffedWords.map(([w]) => w).join(', ')}`);
  }

  // ── No banned words (1 point) ──
  const foundBanned = [...BANNED_WORDS].filter(bw => titleLower.includes(bw));
  if (foundBanned.length === 0) {
    score += 1;
    breakdown.noBanned = true;
  } else {
    breakdown.noBanned = false;
    suggestions.push(`Remove banned words: ${foundBanned.join(', ')}`);
  }

  // ── Final score ──
  const finalScore = Math.round(Math.min(10, Math.max(0, score)) * 10) / 10;
  const status = finalScore >= passThreshold ? 'pass'
    : finalScore >= warnThreshold ? 'warn'
    : 'fail';

  return {
    score: finalScore,
    status,
    breakdown,
    suggestions,
  };
}
