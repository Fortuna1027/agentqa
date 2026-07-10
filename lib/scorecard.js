/**
 * scorecard.js - Build, print, and persist AgentQA run scorecards
 *
 * Takes verifyBatch() output → builds structured scorecard → writes JSON →
 * prints color-coded console summary.
 */

import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { sumRunCost } from './cost.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPORTS_DIR = join(__dirname, '..', 'reports');

// ─── Color constants (same pattern as run-qc.js) ──────────────────────────────
const C = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  green:  '\x1b[32m',
  red:    '\x1b[31m',
  yellow: '\x1b[33m',
  cyan:   '\x1b[36m',
  white:  '\x1b[37m',
  gray:   '\x1b[90m',
};

const pass   = (s) => `${C.green}${s}${C.reset}`;
const fail   = (s) => `${C.red}${s}${C.reset}`;
const warn   = (s) => `${C.yellow}${s}${C.reset}`;
const bold   = (s) => `${C.bold}${s}${C.reset}`;
const dim    = (s) => `${C.gray}${s}${C.reset}`;
const cyan   = (s) => `${C.cyan}${s}${C.reset}`;

// ─── Build Scorecard ───────────────────────────────────────────────────────────

/**
 * Build a scorecard object from verifyBatch() results.
 *
 * @param {Object} batchResult  - output of verifyBatch()
 * @param {Object} suite        - loaded suite definition
 * @param {Object} captureRecord - output of endCapture() (or null)
 * @returns {Object} scorecard
 */
export function buildScorecard(batchResult, suite, captureRecord = null) {
  const now = new Date().toISOString();
  const { items, batchVerdicts, summary } = batchResult;

  // Collect failures, warnings, and not-evaluated for quick-scan
  const failures = [];
  const warnings = [];
  const notEvaluated = [];

  for (const item of items) {
    for (const v of item.verdicts) {
      if (v.status === 'fail') {
        failures.push({ index: item.index, sku: item.sku, assertionId: v.assertionId, message: v.message, value: v.value });
      } else if (v.status === 'warn') {
        warnings.push({ index: item.index, sku: item.sku, assertionId: v.assertionId, message: v.message, value: v.value });
      } else if (v.status === 'not-evaluated') {
        notEvaluated.push({ index: item.index, sku: item.sku, assertionId: v.assertionId, message: v.message, value: v.value });
      }
    }
  }

  // Batch-level verdicts
  for (const v of (batchVerdicts || [])) {
    if (v.status === 'fail') failures.push({ index: 'batch', sku: null, assertionId: v.assertionId, message: v.message, value: v.value });
    else if (v.status === 'warn') warnings.push({ index: 'batch', sku: null, assertionId: v.assertionId, message: v.message, value: v.value });
    else if (v.status === 'not-evaluated') notEvaluated.push({ index: 'batch', sku: null, assertionId: v.assertionId, message: v.message, value: v.value });
  }

  // AI evaluations
  const aiEvaluations = items
    .filter(r => r.aiEvaluation)
    .map(r => ({ index: r.index, sku: r.sku, ...r.aiEvaluation }));

  // Topology data (from batch verdicts with topologyMetrics)
  let topology = null;
  for (const v of (batchVerdicts || [])) {
    if (v.meta?.topologyMetrics) {
      topology = {
        nodeCount: v.meta.topologyMetrics.nodeCount,
        maxDepth: v.meta.topologyMetrics.maxDepth,
        maxBreadth: v.meta.topologyMetrics.maxBreadth,
        maxSpan: v.meta.topologyMetrics.maxSpan,
        supervisors: v.meta.supervisors || [],
        violations: v.meta.violations || [],
      };
      break;
    }
  }

  // Cost rollup (F8)
  const cost = sumRunCost(items, batchVerdicts);

  return {
    suite: suite.id,
    suiteVersion: suite.version || '0.1.0',
    runAt: now,
    captureId: captureRecord?.captureId || null,
    durationMs: captureRecord?.durationMs || null,
    overall: {
      total: summary.total,
      passed: summary.passed,
      warned: summary.warned,
      failed: summary.failed,
      notEvaluated: summary.notEvaluated || 0,
      score: summary.score,
      noData: summary.noData === true,
    },
    cost,
    assertionSummary: summary.assertionBreakdown || [],
    topology,
    failures,
    warnings,
    notEvaluated,
    aiEvaluations,
    itemResults: items.map(r => ({
      index: r.index,
      sku: r.sku,
      brand: r.brand,
      title: r.title,
      status: r.status,
      verdicts: r.verdicts,
    })),
  };
}

// ─── Write Scorecard ───────────────────────────────────────────────────────────

/**
 * Write scorecard JSON to reports/ directory.
 * Returns the output file path.
 */
export function writeScorecard(scorecard, outputPath = null) {
  if (!existsSync(REPORTS_DIR)) mkdirSync(REPORTS_DIR, { recursive: true });

  if (!outputPath) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '');
    outputPath = join(REPORTS_DIR, `agentqa-${scorecard.suite}-${ts}.json`);
  }

  writeFileSync(outputPath, JSON.stringify(scorecard, null, 2));
  return outputPath;
}

// ─── Print Scorecard ───────────────────────────────────────────────────────────

/**
 * Print a human-readable scorecard to the console.
 */
export function printScorecard(scorecard) {
  const { overall, suite, failures, warnings, assertionSummary, aiEvaluations, runAt } = scorecard;
  const notEvaluated = scorecard.notEvaluated || [];
  const neCount = overall.notEvaluated || 0;
  // B4 score floor: null score (0 items, 0 batch verdicts) prints NO DATA, never 100.
  const noData = overall.noData === true || overall.score == null;
  const scoreColor = !noData && overall.score >= 90 ? C.green : !noData && overall.score >= 70 ? C.yellow : C.red;

  console.log('');
  console.log(bold(`╔══════════════════════════════════════════════════════╗`));
  console.log(bold(`║  AgentQA — ${suite.padEnd(42)}║`));
  console.log(bold(`╚══════════════════════════════════════════════════════╝`));
  console.log('');

  // Overall score
  const scoreStr = noData ? 'NO DATA' : `${overall.score.toFixed(1)}%`;
  const statusIcon = noData ? fail('⊘ NO DATA') : overall.failed > 0 ? fail('✗ FAILED') : overall.warned > 0 ? warn('⚠ WARNING') : pass('✓ PASSED');
  console.log(`  ${statusIcon}   Score: ${scoreColor}${bold(scoreStr)}${C.reset}   ${dim(`(${runAt.split('T')[0]})`)}`)
  if (noData) {
    console.log(`  ${fail('NO DATA — 0 items verified (a score of 100 on nothing is not a score)')}`);
  }
  const neTally = neCount > 0 ? `  ${cyan('⊘ ' + neCount + ' not evaluated')}` : '';
  console.log(`  ${pass(overall.passed + ' passed')}  ${warn(overall.warned + ' warned')}  ${fail(overall.failed + ' failed')}${neTally}  of ${overall.total} items`);
  console.log('');

  // Topology section
  if (scorecard.topology) {
    const t = scorecard.topology;
    console.log(bold('  Agent Topology:'));
    console.log(`    Nodes: ${cyan(t.nodeCount)}   Depth: ${cyan(t.maxDepth)}   Max breadth: ${cyan(t.maxBreadth)}   Max span: ${cyan(t.maxSpan)}`);
    if (t.violations.length === 0) {
      console.log(`    ${pass('✓')} All supervisors within safe range`);
    } else {
      for (const v of t.violations) {
        const icon = v.level === 'fail' ? fail('✗') : warn('⚠');
        console.log(`    ${icon} ${v.nodeId} — ${v.span} subordinates ${dim('(elevated coordination risk, arXiv:2512.08296)')}`);
      }
    }
    // Show all supervisors
    if (t.supervisors.length > 0) {
      console.log(dim(`    Supervisors: ${t.supervisors.map(s => `${s.id}(${s.span})`).join(', ')}`));
    }
    console.log('');
  }

  // Per-assertion breakdown
  if (assertionSummary.length > 0) {
    console.log(bold('  Assertions:'));
    for (const a of assertionSummary) {
      const icon = a.failed > 0 ? fail('✗') : a.warned > 0 ? warn('⚠') : pass('✓');
      const counts = `${pass(a.passed + ' pass')}  ${a.warned > 0 ? warn(a.warned + ' warn') : dim('0 warn')}  ${a.failed > 0 ? fail(a.failed + ' fail') : dim('0 fail')}`;
      console.log(`    ${icon}  ${(a.name || a.assertionId).padEnd(40)}  ${counts}`);
    }
    console.log('');
  }

  // Failures
  if (failures.length > 0) {
    console.log(bold(fail(`  Failures (${failures.length}):`)));
    for (const f of failures) {
      const loc = f.index === 'batch' ? 'batch-level' : `item ${f.index}${f.sku ? `, SKU ${f.sku}` : ''}`;
      console.log(`    ${fail('•')}  [${f.assertionId}]  ${f.message}  ${dim(`(${loc})`)}`);
    }
    console.log('');
  }

  // Warnings
  if (warnings.length > 0) {
    console.log(bold(warn(`  Warnings (${warnings.length}):`)));
    for (const w of warnings) {
      const loc = w.index === 'batch' ? 'batch-level' : `item ${w.index}${w.sku ? `, SKU ${w.sku}` : ''}`;
      console.log(`    ${warn('•')}  [${w.assertionId}]  ${w.message}  ${dim(`(${loc})`)}`);
    }
    console.log('');
  }

  // Not evaluated — assertions that could not run (required field absent).
  // Distinct from failures: NOT a fail, but NOT a free pass either (it drags
  // the score). Surfaced on its own so a silent skip can't hide. (When
  // failOnNotEvaluated is set these are escalated to 'fail' and appear above.)
  if (notEvaluated.length > 0) {
    console.log(bold(cyan(`  ⊘ Not evaluated (${notEvaluated.length}):`)));
    for (const n of notEvaluated) {
      const loc = n.index === 'batch' ? 'batch-level' : `item ${n.index}${n.sku ? `, SKU ${n.sku}` : ''}`;
      console.log(`    ${cyan('•')}  [${n.assertionId}]  ${n.message}  ${dim(`(${loc})`)}`);
    }
    console.log('');
  }

  // AI evaluations summary (if any)
  if (aiEvaluations.length > 0) {
    const avgScore = aiEvaluations.reduce((s, e) => s + (e.score || 0), 0) / aiEvaluations.length;
    const lowScoring = aiEvaluations.filter(e => (e.score || 0) < 7);
    console.log(bold(`  AI Title Evaluations:`));
    console.log(`    Avg score: ${avgScore.toFixed(1)}/10  (${aiEvaluations.length} titles evaluated)`);
    if (lowScoring.length > 0) {
      for (const e of lowScoring) {
        console.log(`    ${warn('•')}  SKU ${e.sku}: score ${e.score}/10 — ${e.reasoning?.slice(0, 80) || ''}`);
      }
    }
    console.log('');
  }

  console.log(dim(`  ─────────────────────────────────────────────────────`));
  if (scorecard.captureId) console.log(dim(`  Run ID: ${scorecard.captureId}`));
  if (scorecard.cost && scorecard.cost.callCount > 0) {
    console.log(dim(`  AI cost: $${scorecard.cost.totalCost.toFixed(4)} across ${scorecard.cost.callCount} evaluator calls (${scorecard.cost.inputTokens} in + ${scorecard.cost.outputTokens} out)`));
  }
  console.log('');
}
