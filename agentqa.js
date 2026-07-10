#!/usr/bin/env node
/**
 * agentqa.js - AgentQA CLI entry point
 *
 * Commands:
 *   run       Run a test suite against a data file
 *   feedback  Record a human override (false positive / false negative)
 *   stats     Show per-assertion accuracy stats for a suite
 *   list-suites   List available suites
 *   show-capture  Show a capture record by ID
 *
 * Usage:
 *   node agentqa/agentqa.js run --suite sanity-check --data data.json
 *   node agentqa/agentqa.js run --suite sanity-check --data data.json --alert
 *   node agentqa/agentqa.js run --suite agent-topology --topology topologies/research-skill.json
 *   node agentqa/agentqa.js feedback --run-id capture-177... --item 10527 --assertion sku-unique --override pass --reason "..."
 *   node agentqa/agentqa.js stats --suite sanity-check
 *   node agentqa/agentqa.js list-suites
 *   node agentqa/agentqa.js show-capture capture-177...
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import { createHash } from 'crypto';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import { verifyBatch, PIPELINE_AVAILABLE }     from './lib/batch-verifier.js';
import { buildScorecard, writeScorecard, printScorecard } from './lib/scorecard.js';
import { startCapture, endCapture, updateCapture, loadCapture } from './lib/run-capture.js';
import { sendWebhookAlert, resolveTransport }            from './lib/webhook.js';
import { recordRun, recordOverride, getStats, getRecentOverrides } from './lib/assertion-tracker.js';
import { applyOverrides, evaluateSuiteHealth, autoDisable, reenableAssertion, HEALTH_THRESHOLDS } from './lib/suite-overrides.js';
import { assertValidSuite, SuiteValidationError } from './lib/suite-validator.js';
import { computeTrend } from './lib/trend.js';
import { RATES_AS_OF } from './lib/cost.js';
import { loadCanaries, runCanaries, DEFAULT_SUITE as CANARY_DEFAULT_SUITE } from './lib/canary.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SUITES_DIR = join(__dirname, 'suites');

// ─── CLI Arg Parsing ────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const command = args[0];
const getArg  = (name) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : null; };
const hasFlag = (name) => args.includes(name);

// ─── Color helpers ─────────────────────────────────────────────────────────────
const C = { reset: '\x1b[0m', bold: '\x1b[1m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m', gray: '\x1b[90m' };
const bold = (s) => `${C.bold}${s}${C.reset}`;
const dim  = (s) => `${C.gray}${s}${C.reset}`;
const ok   = (s) => `${C.green}${s}${C.reset}`;
const err  = (s) => `${C.red}${s}${C.reset}`;
const wrn  = (s) => `${C.yellow}${s}${C.reset}`;

// ─── Interactive confirm ──────────────────────────────────────────────────────
// Reads one line from stdin and returns true iff it begins with y/Y.
// TTY-only — non-interactive callers must pass --yes.
function confirmPrompt(question) {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  return new Promise((resolve) => {
    process.stdout.write(question);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (data) => {
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      resolve(/^y/i.test(data.trim()));
    };
    process.stdin.on('data', onData);
  });
}

// ─── Run key (F2 idempotency) ─────────────────────────────────────────────────
// Hash of (suite id + version + sorted SKU list). Identical re-runs of the
// same suite against the same data snapshot produce the same key, so the
// tracker can skip duplicate recordings. Per-item verdict content intentionally
// is NOT in the hash — non-determinism in AI evaluators must not churn the key.
function computeRunKey(suite, items) {
  const skuList = items.map(i => String(i.sku ?? i.pageUrl ?? i.niftyDraftId ?? '?')).sort().join('|');
  return createHash('sha256')
    .update(`${suite.id}::${suite.version || '0'}::${skuList}`)
    .digest('hex')
    .slice(0, 16);
}

// ─── Suite Loader ──────────────────────────────────────────────────────────────

function loadSuite(suiteName) {
  const suitePath = join(SUITES_DIR, `${suiteName}.json`);
  if (!existsSync(suitePath)) {
    console.error(err(`\nSuite "${suiteName}" not found in agentqa/suites/`));
    console.error(dim(`Available suites: ${listSuiteNames().join(', ')}`));
    process.exit(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(suitePath, 'utf-8'));
  } catch (e) {
    console.error(err(`\nSuite "${suiteName}" is not valid JSON: ${e.message}`));
    process.exit(1);
  }
  try {
    assertValidSuite(parsed, suiteName);
  } catch (e) {
    if (e instanceof SuiteValidationError) {
      console.error(err(`\n${e.message}`));
      process.exit(1);
    }
    throw e;
  }
  return parsed;
}

function listSuiteNames() {
  if (!existsSync(SUITES_DIR)) return [];
  return readdirSync(SUITES_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => f.replace('.json', ''));
}

// ─── Command: run ─────────────────────────────────────────────────────────────

async function cmdRun() {
  const suiteName    = getArg('--suite');
  const dataFile     = getArg('--data');
  const topologyFile = getArg('--topology');
  const limitArg     = getArg('--limit');
  const startArg     = getArg('--start');
  const doAlert      = hasFlag('--alert');
  const verbose      = hasFlag('--verbose');
  const draftsOnly   = hasFlag('--drafts-only');
  const dryRun       = hasFlag('--dry-run');
  const force        = hasFlag('--force');
  const failOnNE     = hasFlag('--fail-on-not-evaluated');

  if (!suiteName) { console.error(err('--suite is required')); process.exit(1); }
  if (!dataFile && !topologyFile) { console.error(err('--data or --topology is required')); process.exit(1); }
  if (dataFile && !existsSync(dataFile)) { console.error(err(`Data file not found: ${dataFile}`)); process.exit(1); }
  if (topologyFile && !existsSync(topologyFile)) { console.error(err(`Topology file not found: ${topologyFile}`)); process.exit(1); }

  const rawSuite = loadSuite(suiteName);

  // Apply auto-disable overrides + show health banner
  const { suite, skipped } = applyOverrides(rawSuite, suiteName);
  const health = evaluateSuiteHealth(suiteName);
  if (skipped.length || health.atRisk.length) {
    console.log(wrn(`\n⚠ Suite health: ${suiteName}`));
    if (skipped.length) {
      console.log(dim(`  Auto-disabled (${skipped.length}):`));
      for (const s of skipped) console.log(dim(`    • ${s.id} — ${s.reason}`));
    }
    if (health.atRisk.length) {
      console.log(dim(`  At risk (${health.atRisk.length}):`));
      for (const a of health.atRisk) {
        const note = a.fpRate > HEALTH_THRESHOLDS.atRisk.fpRate
          ? `FP ${a.fpRate}% — consider loosening`
          : `FN ${a.fnRate}% — consider tightening`;
        console.log(dim(`    • ${a.assertionId} — ${note}`));
      }
    }
    console.log(dim(`  Run "agentqa health --suite ${suiteName}" for details.`));
  }

  // Topology guard
  if (suite.topologyRequired && !topologyFile) {
    console.error(err(`Suite "${suiteName}" requires --topology <file>`));
    process.exit(1);
  }

  // Load topology if provided
  let topology = null;
  if (topologyFile) {
    topology = JSON.parse(readFileSync(topologyFile, 'utf-8'));
  }

  // Load items (optional when topology-only)
  let items = [];
  let raw = { items: [] };
  if (dataFile) {
    raw = JSON.parse(readFileSync(dataFile, 'utf-8'));
    items = raw.items || (Array.isArray(raw) ? raw : []);
  }

  // C7: run-layer canary guard. The verifier is deliberately blind to canaries
  // (they must ride the byte-identical assertion path); but a canary fixture
  // must NEVER be scored as a real item — that would pollute runs.jsonl, the
  // tracker, and the scorecard. Refuse loudly if one leaked into the data file.
  const leakedCanaries = items.filter(it => it && it._canary === true);
  if (leakedCanaries.length > 0) {
    console.error(err(`\n✗ Refusing to run: ${leakedCanaries.length} canary item(s) found in ${dataFile}.`));
    console.error(dim(`  Canary fixtures must never enter a scored data file. SKUs: ${leakedCanaries.map(c => c.sku ?? '?').join(', ')}`));
    console.error(dim(`  Run canaries in isolation with: agentqa canary`));
    process.exit(2);
  }

  // --drafts-only: filter to items still in Nifty draft state
  const totalBeforeFilter = items.length;
  if (draftsOnly) {
    items = items.filter(i => i._niftyStatus !== 'listed-or-removed' && !String(i.niftyDraftId || '').startsWith('listed-'));
  }

  // Apply start/limit
  const startIdx = startArg ? parseInt(startArg) : 0;
  const limit    = limitArg ? parseInt(limitArg) : null;
  if (startIdx > 0) items = items.slice(startIdx);
  if (limit) items = items.slice(0, limit);

  const scopeNote = draftsOnly ? ` ${dim(`(drafts only — ${totalBeforeFilter - items.length} listed/removed excluded)`)}` : '';
  const dryNote   = dryRun ? ` ${wrn('[DRY-RUN]')}` : '';
  const effectiveFailOnNE = failOnNE || suite.failOnNotEvaluated === true || process.env.AGENTQA_FAIL_ON_NOT_EVALUATED === '1';
  const neNote    = effectiveFailOnNE ? ` ${wrn('[fail-on-not-evaluated]')}` : '';
  console.log(`\n${bold('AgentQA')} — running suite ${C.cyan}${suite.id}${C.reset} on ${items.length} items${scopeNote}${dryNote}${neNote}`);
  if (startIdx > 0 || limit) console.log(dim(`  (items ${startIdx}–${startIdx + items.length - 1} of ${raw.items?.length || items.length})`));
  if (dryRun) console.log(dim(`  dry-run: assertion-log, scorecard file, and webhook alerts will be skipped`));
  console.log('');

  // Start capture
  const captureId = startCapture('agentqa-run', {
    suite: suiteName,
    dataFile,
    itemCount: items.length,
    startIdx,
  });

  let captureRecord;
  let exitCode = 0;

  try {
    // Wire AI evaluator if suite needs it
    let aiEvaluator = null;
    if (suite.assertions.some(a => a.type === 'ai-title-eval')) {
      const { evaluateTitle } = await import('./lib/ai-evaluator.js');
      aiEvaluator = (item) => evaluateTitle(
        item.title || item.formattedTitle || '',
        { brand: item.brand, itemType: item.itemType, condition: item.condition, size: item.size, gender: item.gender, color: item.color }
      );
    }

    // Run verification — partial-save the capture every 5 items so a crash
    // mid-run leaves evidence of what completed (F3).
    const partialItems = [];
    const PARTIAL_SAVE_EVERY = 5;
    const onItemDone = (itemResult, idx, total) => {
      partialItems.push(itemResult);
      if ((idx + 1) % PARTIAL_SAVE_EVERY === 0 || idx === total - 1) {
        updateCapture(captureId, { items: partialItems, progress: { done: idx + 1, total } });
      }
    };
    const batchResult = await verifyBatch(items, suite, { verbose, aiEvaluator, topology, onItemDone, failOnNotEvaluated: failOnNE });

    // End capture — tagged dry-run so historical inspection knows the record did not feed the tracker
    captureRecord = endCapture(captureId, { summary: batchResult.summary, items: batchResult.items, dryRun });

    // Record in assertion tracker (self-improvement loop) — skipped in dry-run
    // runKey = sha256(suiteId + suiteVersion + sorted SKU list). Identical
    // (suite, data-snapshot) re-runs dedup in the tracker unless --force.
    if (!dryRun) {
      const runKey = computeRunKey(suite, items);
      const res = recordRun(captureId, suiteName, batchResult.items, batchResult.batchVerdicts, { runKey, force });
      if (!res.recorded) {
        console.log(dim(`  Tracker: ${res.reason}. Re-run with --force to record anyway.`));
      }
    }

    // Build and print scorecard
    const scorecard = buildScorecard(batchResult, suite, captureRecord);
    let outputPath = null;
    if (!dryRun) outputPath = writeScorecard(scorecard);
    printScorecard(scorecard);

    if (outputPath) console.log(dim(`  Report saved: ${outputPath}`));
    else            console.log(dim(`  Report not saved (dry-run)`));
    console.log('');

    // Alert. A NO DATA run never reaches the webhook — 0 failed / 0 warned would
    // read as "pass" downstream, and an empty batch must not masquerade as one.
    if (doAlert && !dryRun && !scorecard.overall.noData) {
      const alertResult = await sendWebhookAlert(scorecard);
      if (alertResult.sent) {
        console.log(ok(`  ✓ Alert sent: ${alertResult.reason}`));
      } else {
        console.log(dim(`  Alert skipped: ${alertResult.reason}`));
      }
    } else if (doAlert && dryRun) {
      console.log(dim(`  Alert skipped (dry-run)`));
    } else if (doAlert && scorecard.overall.noData) {
      console.log(dim(`  Alert skipped (NO DATA run — nothing was verified)`));
    }

    // B4 score floor: NO DATA exits nonzero — an empty batch is not a green run.
    if (scorecard.overall.noData) {
      console.error(err(`  ✗ NO DATA — 0 items verified. Exiting 2 so CI/cron cannot record this as a pass.`));
      exitCode = 2;
    } else {
      exitCode = scorecard.overall.failed > 0 ? 1 : 0;
    }

  } catch (runErr) {
    captureRecord = endCapture(captureId, {}, runErr);
    console.error(err(`\nRun failed: ${runErr.message}`));
    if (verbose) console.error(runErr.stack);
    exitCode = 1;
  }

  process.exit(exitCode);
}

// ─── Command: feedback ────────────────────────────────────────────────────────

function cmdFeedback() {
  const runId     = getArg('--run-id');
  const sku       = getArg('--item');
  const assertId  = getArg('--assertion');
  const override  = getArg('--override');
  const reason    = getArg('--reason') || '';

  if (!runId || !sku || !assertId || !override) {
    console.error(err('Usage: agentqa feedback --run-id <id> --item <sku> --assertion <id> --override pass|warn|fail --reason "..."'));
    process.exit(1);
  }

  const valid = ['pass', 'warn', 'fail'];
  if (!valid.includes(override)) {
    console.error(err(`--override must be one of: ${valid.join(', ')}`));
    process.exit(1);
  }

  // Look up original verdict from the capture
  const capture = loadCapture(runId);
  let originalVerdict = '?';
  const capturedItem = capture?.outputs?.items?.find(it => String(it.sku) === String(sku));
  const capturedVerdict = capturedItem?.verdicts?.find(v => v.assertionId === assertId);
  if (capturedVerdict) originalVerdict = capturedVerdict.status;

  recordOverride(runId, sku, assertId, originalVerdict, override, reason);
  console.log(ok(`\n✓ Override recorded`));
  console.log(dim(`  Run: ${runId}`));
  console.log(dim(`  Item SKU: ${sku}  |  Assertion: ${assertId}`));
  console.log(dim(`  Original: ${originalVerdict}  →  Override: ${override}`));
  if (reason) console.log(dim(`  Reason: ${reason}`));
  console.log('');
}

// ─── Command: stats ───────────────────────────────────────────────────────────

function cmdStats() {
  const suiteName = getArg('--suite');
  const daysArg   = getArg('--days');
  const windowDays = daysArg ? parseInt(daysArg, 10) : null;
  const stats = getStats(suiteName || null, windowDays ? { windowDays } : {});

  if (stats.length === 0) {
    const scope = windowDays ? ` in the last ${windowDays} days` : '';
    console.log(dim(`\nNo run data found${suiteName ? ` for suite "${suiteName}"` : ''}${scope}. Run "agentqa run" first.`));
    return;
  }

  const title = suiteName || 'all suites';
  const windowNote = windowDays ? dim(` (last ${windowDays} days)`) : '';
  console.log(`\n${bold('AgentQA — Assertion Stats')}: ${C.cyan}${title}${C.reset}${windowNote}\n`);

  for (const s of stats) {
    const healthIcon = s.health === 'healthy' ? ok('✓') : wrn('⚠');
    const fpStr = s.fpRate > 20 ? wrn(`${s.fpRate}% FP`) : dim(`${s.fpRate}% FP`);
    const fnStr = s.fnRate > 5  ? wrn(`${s.fnRate}% FN`) : dim(`${s.fnRate}% FN`);
    const runsStr = dim(`${s.runCount} runs`);
    console.log(`  ${healthIcon}  ${(s.name || s.assertionId).padEnd(45)}  ${runsStr}  ${fpStr}  ${fnStr}`);
    if (s.recommendation) {
      console.log(dim(`       → ${s.recommendation}`));
    }
  }
  console.log('');
}

// ─── Command: health ──────────────────────────────────────────────────────────

async function cmdHealth() {
  const suiteName = getArg('--suite');
  const apply     = hasFlag('--apply');
  const yes       = hasFlag('--yes') || hasFlag('-y');
  const daysArg   = getArg('--days');
  const windowDays = daysArg ? parseInt(daysArg, 10) : null;

  if (!suiteName) {
    console.error(err('Usage: agentqa health --suite <name> [--apply] [--yes] [--days N]'));
    process.exit(1);
  }

  const h = evaluateSuiteHealth(suiteName, windowDays ? { windowDays } : {});
  console.log(`\n${bold('AgentQA — Suite Health')}: ${C.cyan}${suiteName}${C.reset}\n`);

  if (h.disabled.length) {
    console.log(`  ${err('disabled')} (${h.disabled.length})`);
    for (const a of h.disabled) {
      console.log(`    ${err('✗')} ${(a.name || a.assertionId).padEnd(45)} ${dim(a.override.reason)}`);
    }
    console.log(dim(`  Re-enable with: agentqa reenable --suite ${suiteName} --assertion <id>`));
  }

  if (h.shouldDisable.length) {
    console.log(`\n  ${wrn('pending auto-disable')} (${h.shouldDisable.length})`);
    for (const a of h.shouldDisable) {
      console.log(`    ${wrn('!')} ${(a.name || a.assertionId).padEnd(45)} FP ${a.fpRate}% over ${a.runCount} runs`);
    }
    if (apply) {
      const confirmed = yes || await confirmPrompt(`\nDisable ${h.shouldDisable.length} assertion(s) in "${suiteName}"? This filters them from every future run. [y/N] `);
      if (!confirmed) {
        console.log(dim(`\n  Aborted — no changes written.`));
      } else {
        const applied = autoDisable(suiteName, h.shouldDisable);
        console.log(ok(`\n  ✓ Disabled ${applied.length} assertion(s): ${applied.join(', ')}`));
        console.log(dim(`  Audit: agentqa/overrides-audit.jsonl`));
      }
    } else {
      console.log(dim(`\n  Re-run with --apply to disable (will prompt for confirmation; add --yes to skip prompt).`));
    }
  }

  if (h.atRisk.length) {
    console.log(`\n  ${wrn('at risk')} (${h.atRisk.length})`);
    for (const a of h.atRisk) {
      const note = a.fpRate > HEALTH_THRESHOLDS.atRisk.fpRate
        ? `FP ${a.fpRate}%`
        : `FN ${a.fnRate}%`;
      console.log(`    ${wrn('⚠')} ${(a.name || a.assertionId).padEnd(45)} ${note}  ${dim(`(${a.runCount} runs)`)}`);
    }
  }

  if (h.healthy.length) {
    console.log(`\n  ${ok('healthy')} (${h.healthy.length})`);
    for (const a of h.healthy) {
      console.log(dim(`    ✓ ${(a.name || a.assertionId).padEnd(45)} ${a.runCount} runs`));
    }
  }

  if (!h.disabled.length && !h.shouldDisable.length && !h.atRisk.length && !h.healthy.length) {
    console.log(dim(`  No run data yet. Run "agentqa run --suite ${suiteName}" first.`));
  }
  console.log('');
}

// ─── Command: cost ────────────────────────────────────────────────────────────

function cmdCost() {
  const suiteName = getArg('--suite');
  const daysArg   = getArg('--days');
  const days      = daysArg ? parseInt(daysArg, 10) : 30;

  // Read runs.jsonl directly — avoids coupling to getStats aggregation.
  const runsFile = join(__dirname, 'runs.jsonl');
  if (!existsSync(runsFile)) {
    console.log(dim(`\nNo runs recorded yet.\n`));
    return;
  }
  const raw = readFileSync(runsFile, 'utf-8');
  const allRuns = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { allRuns.push(JSON.parse(line)); } catch { /* skip */ }
  }

  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const runs = allRuns
    .filter(r => r.cost)
    .filter(r => !suiteName || r.suite === suiteName)
    .filter(r => new Date(r.ranAt).getTime() >= cutoffMs);

  const title = suiteName || 'all suites';
  console.log(`\n${bold('AgentQA — AI Evaluator Cost')}: ${C.cyan}${title}${C.reset}${dim(` (last ${days} days)`)}\n`);

  if (runs.length === 0) {
    console.log(dim(`  No runs with cost data in window. Cost is stamped on runs that include ai-title-eval verdicts.\n`));
    return;
  }

  // Per-suite totals
  const bySuite = {};
  let grandTotal = 0, grandInput = 0, grandOutput = 0, grandCalls = 0;
  for (const r of runs) {
    const k = r.suite;
    if (!bySuite[k]) bySuite[k] = { runCount: 0, totalCost: 0, inputTokens: 0, outputTokens: 0, callCount: 0 };
    bySuite[k].runCount++;
    bySuite[k].totalCost    += r.cost.totalCost    || 0;
    bySuite[k].inputTokens  += r.cost.inputTokens  || 0;
    bySuite[k].outputTokens += r.cost.outputTokens || 0;
    bySuite[k].callCount    += r.cost.callCount    || 0;
    grandTotal  += r.cost.totalCost    || 0;
    grandInput  += r.cost.inputTokens  || 0;
    grandOutput += r.cost.outputTokens || 0;
    grandCalls  += r.cost.callCount    || 0;
  }

  const maxSuite = Object.keys(bySuite).reduce((m, s) => Math.max(m, s.length), 8);
  console.log(dim(`  ${'suite'.padEnd(maxSuite)}  runs  calls  input-tok  output-tok   $`));
  for (const [s, v] of Object.entries(bySuite).sort((a, b) => b[1].totalCost - a[1].totalCost)) {
    const cost = '$' + v.totalCost.toFixed(4);
    console.log(`  ${s.padEnd(maxSuite)}  ${String(v.runCount).padStart(4)}  ${String(v.callCount).padStart(5)}  ${String(v.inputTokens).padStart(9)}  ${String(v.outputTokens).padStart(10)}   ${cost.padStart(8)}`);
  }

  console.log(`\n  ${bold('Total:')} ${grandCalls} evaluator calls across ${runs.length} runs`);
  console.log(`  ${bold('Tokens:')} ${grandInput.toLocaleString()} input + ${grandOutput.toLocaleString()} output`);
  console.log(`  ${bold('Cost:')}  $${grandTotal.toFixed(4)} (rates as of ${RATES_AS_OF})`);
  console.log(dim(`  Use provider dashboards for finance-grade accuracy; this is operator visibility.`));
  console.log('');
}

// ─── Command: reenable ────────────────────────────────────────────────────────

function cmdReenable() {
  const suiteName  = getArg('--suite');
  const assertId   = getArg('--assertion');
  const reason     = getArg('--reason') || '';

  if (!suiteName || !assertId) {
    console.error(err('Usage: agentqa reenable --suite <name> --assertion <id> [--reason "..."]'));
    process.exit(1);
  }

  const ok_ = reenableAssertion(suiteName, assertId, reason, 'cli');
  if (!ok_) {
    console.error(err(`\nAssertion "${assertId}" is not currently disabled in suite "${suiteName}".`));
    process.exit(1);
  }
  console.log(ok(`\n✓ Re-enabled ${assertId} in ${suiteName}`));
  if (reason) console.log(dim(`  Reason: ${reason}`));
  console.log(dim(`  Audit: agentqa/overrides-audit.jsonl\n`));
}

// ─── Command: trend ───────────────────────────────────────────────────────────

function cmdTrend() {
  const suiteName = getArg('--suite');
  const daysArg   = getArg('--days');
  const ppArg     = getArg('--regression-pp');
  const days      = daysArg ? parseInt(daysArg, 10) : 30;
  const regressionPP = ppArg ? parseFloat(ppArg) : undefined;

  if (!suiteName) {
    console.error(err('Usage: agentqa trend --suite <name> [--days 30] [--regression-pp 5]'));
    process.exit(1);
  }

  const result = computeTrend(suiteName, { days, regressionPP });
  const windowNote = dim(` (last ${days} days)`);

  console.log(`\n${bold('AgentQA — Score Trend')}: ${C.cyan}${suiteName}${C.reset}${windowNote}\n`);

  if (result.buckets.length === 0) {
    console.log(dim(`  No runs recorded in window.`));
    console.log('');
    return;
  }

  // Per-day bucket table
  const maxDay = result.buckets.reduce((mx, b) => Math.max(mx, b.day.length), 10);
  console.log(dim(`  ${'day'.padEnd(maxDay)}  runs  mean   p10    min    max`));
  for (const b of result.buckets) {
    const mean = b.mean.toFixed(1).padStart(5);
    const p10  = (b.p10 ?? 0).toFixed(1).padStart(5);
    const min  = b.min.toFixed(1).padStart(5);
    const max  = b.max.toFixed(1).padStart(5);
    const runs = String(b.runCount).padStart(4);
    console.log(`  ${b.day.padEnd(maxDay)}  ${runs}  ${mean}  ${p10}  ${min}  ${max}`);
  }

  // Overall
  console.log(`\n  ${bold('Overall:')} ${result.overall.runCount} runs · mean ${result.overall.mean ?? '—'}% · p10 ${result.overall.p10 ?? '—'}%`);

  // Regression verdict
  const r = result.regression;
  if (r.detected) {
    console.log(`\n  ${err('⚠ REGRESSION')}  ${r.reason}`);
    console.log(dim(`  Prior half mean: ${r.priorMean}%   Recent half mean: ${r.recentMean}%   Δ ${r.deltaPP}pp`));
  } else if (r.recentMean != null) {
    const delta = r.deltaPP >= 0 ? `+${r.deltaPP}` : `${r.deltaPP}`;
    console.log(`\n  ${ok('✓ stable')}  prior=${r.priorMean}% · recent=${r.recentMean}% · Δ ${delta}pp`);
  } else {
    console.log(dim(`\n  Regression check: ${r.reason}`));
  }
  console.log('');

  // Exit code: 1 if regression, 0 if clean. Lets CI block on trend drift.
  process.exit(r.detected ? 1 : 0);
}

// ─── Command: list-suites ─────────────────────────────────────────────────────

function cmdListSuites() {
  const suites = listSuiteNames();
  console.log(`\n${bold('Available suites:')}\n`);
  for (const name of suites) {
    const suite = JSON.parse(readFileSync(join(SUITES_DIR, `${name}.json`), 'utf-8'));
    const assertionCount = suite.assertions?.length || 0;
    console.log(`  ${C.cyan}${name.padEnd(20)}${C.reset}  ${dim(`v${suite.version || '?'}`)}  ${assertionCount} assertions  —  ${suite.description || ''}`);
  }
  console.log('');
}

// ─── Command: show-capture ────────────────────────────────────────────────────

function cmdShowCapture() {
  const captureId = args[1];
  if (!captureId) {
    console.error(err('Usage: agentqa show-capture <captureId>'));
    process.exit(1);
  }

  const record = loadCapture(captureId);
  if (!record) {
    console.error(err(`Capture not found: ${captureId}`));
    process.exit(1);
  }

  console.log(JSON.stringify(record, null, 2));
}

// ─── Command: canary ──────────────────────────────────────────────────────────
// Self-test the verifier: inject known-bad fixtures and confirm each is caught.
// Bypasses startCapture / recordRun / writeScorecard entirely — a canary run
// NEVER writes data.json / runs.jsonl / captures / Nifty.

// ─── alert-test — end-to-end synthetic alert (launch-plan A6) ────────────────
// Proves the alert path actually reaches the operator. The original Slack wiring
// was a silent no-op for the product's entire life; "configured" is not "working".
async function cmdAlertTest() {
  const transport = resolveTransport();
  if (!transport) {
    console.error('✗ No alert transport configured (set AGENTQA_NTFY_TOPIC or AGENTQA_SLACK_WEBHOOK)');
    process.exit(1);
  }
  console.log(`Transport: ${transport.kind} → ${transport.url.replace(/[^/]{6}$/, '******')}`);
  const scorecard = {
    suite: 'alert-test',
    runAt: new Date().toISOString(),
    captureId: 'synthetic',
    overall: { score: 0, total: 1, passed: 0, warned: 0, failed: 1, notEvaluated: 0 },
    failures: [{ assertionId: 'alert-path-heartbeat', message: 'Synthetic test alert — if you can read this, the AgentQA alert path works', index: 'batch' }],
    warnings: [],
  };
  const result = await sendWebhookAlert(scorecard, null, { skipCooldown: true });
  console.log(result.sent ? `✓ ${result.reason}` : `✗ ${result.reason}`);
  process.exit(result.sent ? 0 : 1);
}

async function cmdCanary() {
  const canaries = loadCanaries();
  if (canaries.length === 0) {
    console.error(err('\nNo canary fixtures found in agentqa/fixtures/canaries/.'));
    process.exit(1);
  }

  // Build the suites map for every suite the canaries reference (+ the default).
  const suiteNames = new Set([CANARY_DEFAULT_SUITE]);
  for (const c of canaries) if (c._canaryExpect?.suite) suiteNames.add(c._canaryExpect.suite);
  const suites = {};
  for (const name of suiteNames) suites[name] = loadSuite(name);

  console.log(`\n${bold('AgentQA — Verifier Canary')}  ${dim(`(${canaries.length} fixture${canaries.length === 1 ? '' : 's'})`)}\n`);

  const { ok: allCaught, results } = await runCanaries(canaries, verifyBatch, suites, { pipelineAvailable: PIPELINE_AVAILABLE });

  for (const r of results) {
    const icon = r.skipped ? wrn('⊘') : r.ok ? ok('✓') : err('✗');
    const detail = r.skipped
      ? dim(`${r.assertion} → ${r.reason} · ${r.suite}`)
      : r.ok
      ? dim(`${r.assertion} → ${r.actual} (as expected) · ${r.suite}`)
      : err(`${r.assertion}: ${r.reason}`);
    console.log(`  ${icon}  ${r.file.padEnd(28)}  ${detail}`);
  }
  console.log('');

  if (!allCaught) {
    console.error(err(`✗ CANARY FAILED — the verifier did not catch ${results.filter(r => !r.ok).length} known-bad item(s).`));
    console.error(dim('  A canary that passes or returns NOT_EVALUATED means the checker is broken. Halt and investigate.'));
    process.exit(1);
  }
  const skipped = results.filter(r => r.skipped).length;
  const caught = results.length - skipped;
  console.log(ok(`✓ All ${caught} canaries caught — the verifier is live.${skipped ? dim(` (${skipped} skipped — pipeline not present)`) : ''}`));
  console.log('');
}

// ─── Command: frozen ──────────────────────────────────────────────────────────
// Amendment 10: zero-variance assertion detector. Flags assertions whose
// (passed,warned,failed,notEvaluated) tuple is identical across >= minRuns runs
// with a nonzero fail/warn count (assertion rot), and suites whose score is
// pinned while item count moves. Exit 1 when anything is frozen — CI-gateable.

async function cmdFrozen() {
  const suiteName  = getArg('--suite');
  const daysArg    = getArg('--days');
  const minRunsArg = getArg('--min-runs');

  const { detectFrozenAssertions } = await import('./lib/frozen-assertion.js');
  const result = detectFrozenAssertions({
    suite: suiteName || null,
    days: daysArg ? parseInt(daysArg, 10) : 14,
    minRuns: minRunsArg ? parseInt(minRunsArg, 10) : 5,
  });

  const scope = suiteName ? `${suiteName}` : 'all suites';
  console.log(`\n${bold('AgentQA — Frozen Assertion Detector')}: ${C.cyan}${scope}${C.reset}${dim(` (last ${result.windowDays} days, min ${result.minRuns} runs, ${result.runsAnalyzed} runs analyzed)`)}\n`);

  if (result.runsAnalyzed === 0) {
    console.log(dim('  No runs recorded in window.\n'));
    process.exit(0);
  }

  if (result.frozen.length > 0) {
    console.log(bold(err(`  Frozen assertions (${result.frozen.length}):`)));
    const w1 = Math.max(...result.frozen.map(f => f.assertionId.length), 12);
    const w2 = Math.max(...result.frozen.map(f => f.suite.length), 5);
    console.log(dim(`  ${'assertion'.padEnd(w1)}  ${'suite'.padEnd(w2)}  runs  signature`));
    for (const f of result.frozen) {
      console.log(`  ${err(f.assertionId.padEnd(w1))}  ${f.suite.padEnd(w2)}  ${String(f.runs).padStart(4)}  ${f.signature}`);
      console.log(dim(`  ${''.padEnd(w1)}  first ${f.firstSeen.split('T')[0]} → last ${f.lastSeen.split('T')[0]} — ${f.reason}`));
    }
    console.log('');
  }

  if (result.pinned.length > 0) {
    console.log(bold(err(`  Pinned suite scores (${result.pinned.length}):`)));
    for (const p of result.pinned) {
      console.log(`  ${err('•')} ${p.suite} — score ${bold(String(p.score))} across ${p.runs} runs while item count changed (${p.itemCounts.join(' → ')})`);
      console.log(dim(`    first ${p.firstSeen.split('T')[0]} → last ${p.lastSeen.split('T')[0]}`));
    }
    console.log('');
  }

  if (result.healthy) {
    console.log(ok(`  ✓ No frozen assertions, no pinned scores — counters are moving with the data.`));
    console.log('');
    process.exit(0);
  }

  console.error(err(`✗ FROZEN — ${result.frozen.length} frozen assertion(s), ${result.pinned.length} pinned score(s). A counter that never moves is measuring a fossil.`));
  console.log('');
  process.exit(1);
}

// ─── Command: help ────────────────────────────────────────────────────────────

function cmdHelp() {
  console.log(`
${bold('AgentQA')} — Trust infrastructure for AI agent outputs

${bold('Commands:')}
  ${C.cyan}run${C.reset}           Run a test suite against a data file
  ${C.cyan}feedback${C.reset}      Record a human override (false positive / negative)
  ${C.cyan}stats${C.reset}         Show per-assertion accuracy stats for a suite (--days N for window)
  ${C.cyan}trend${C.reset}         Score trajectory + regression alarm for a suite (--days N)
  ${C.cyan}cost${C.reset}          Roll up AI-evaluator spend (--suite, --days N)
  ${C.cyan}health${C.reset}        Show suite health; auto-disable noisy assertions with --apply (prompts; --yes to skip)
  ${C.cyan}reenable${C.reset}      Re-enable a previously auto-disabled assertion
  ${C.cyan}canary${C.reset}        Self-test the verifier with seeded known-bad fixtures (exit 1 if any is not caught)
  ${C.cyan}frozen${C.reset}        Detect zero-variance assertions + pinned scores in runs.jsonl (--suite X, --days N, --min-runs N; exit 1 if any found)
  ${C.cyan}list-suites${C.reset}   List available suites
  ${C.cyan}show-capture${C.reset}  Show a capture record by ID

${bold('Examples:')}
  node agentqa/agentqa.js run --suite sanity-check --data data.json
  node agentqa/agentqa.js run --suite sanity-check --data data.json --alert
  node agentqa/agentqa.js run --suite agent-topology --topology topologies/research-skill.json --verbose
  node agentqa/agentqa.js feedback --run-id capture-177... --item 10527 --assertion sku-unique --override pass --reason "hyphenated SKU valid"
  node agentqa/agentqa.js stats --suite sanity-check
  node agentqa/agentqa.js list-suites

${bold('Flags (run command):')}
  --suite <name>    Suite to run (required)
  --data <file>     data.json input file (required)
  --limit <n>       Process only N items
  --start <n>       Start from item index N
  --alert           Send Slack/webhook alert on failures (requires AGENTQA_SLACK_WEBHOOK env var)
  --verbose         Print per-item status during run
  --dry-run         Score + print; skip assertion-log, scorecard file, and webhook
  --force           Record in tracker even when runKey matches a prior run
  --fail-on-not-evaluated   Escalate NOT_EVALUATED verdicts to hard failures (also via suite "failOnNotEvaluated":true or AGENTQA_FAIL_ON_NOT_EVALUATED=1)
`);
}

// ─── Dispatch ─────────────────────────────────────────────────────────────────

switch (command) {
  case 'run':          await cmdRun();         break;
  case 'feedback':     cmdFeedback();          break;
  case 'stats':        cmdStats();             break;
  case 'trend':        cmdTrend();             break;
  case 'cost':         cmdCost();              break;
  case 'health':       await cmdHealth();      break;
  case 'reenable':     cmdReenable();          break;
  case 'canary':       await cmdCanary();      break;
  case 'frozen':       await cmdFrozen();      break;
  case 'alert-test':   await cmdAlertTest();   break;
  case 'list-suites':  cmdListSuites();        break;
  case 'show-capture': cmdShowCapture();       break;
  case 'help':
  case '--help':
  case '-h':           cmdHelp();              break;
  default:
    console.error(err(`\nUnknown command: "${command || '(none)'}"`));
    cmdHelp();
    process.exit(1);
}
