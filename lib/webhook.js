/**
 * webhook.js - Send AgentQA scorecard alerts via ntfy, Slack, or generic webhook
 *
 * Sends a formatted POST when scorecard failures or warnings cross threshold.
 * Transport priority: explicit URL arg → AGENTQA_SLACK_WEBHOOK env →
 * AGENTQA_NTFY_TOPIC (env or repo .env) → skip with reason.
 * ntfy is the operator-proven channel (launch-plan Amendment 3, 2026-07-02):
 * the Slack webhook env was empty since launch and Slack-only alerts were
 * missed even when wired — the topic lives in .env, NOT in this public repo.
 * Never throws — all errors are caught and returned as { sent: false, reason }.
 *
 * Dedup: alerts are suppressed for COOLDOWN_MS when a run with the same
 * (suite, failure-signature) fires repeatedly. State is persisted to
 * webhook-cooldown.json so the cooldown survives process restarts.
 *
 * Uses retryWithBackoff() from lib/config.js for resilience.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
// retryWithBackoff is a pipeline convenience; load it lazily so this module (and
// therefore the whole CLI, which imports it eagerly) loads in a bare clone. The
// standalone fallback is an equivalent exponential backoff.
let retryWithBackoff;
try {
  ({ retryWithBackoff } = await import('../../lib/config.js'));
} catch {
  retryWithBackoff = async (fn, { maxAttempts = 3, initialDelay = 500 } = {}) => {
    let lastErr;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try { return await fn(); }
      catch (e) {
        lastErr = e;
        if (attempt < maxAttempts - 1) await new Promise(r => setTimeout(r, initialDelay * 2 ** attempt));
      }
    }
    throw lastErr;
  };
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const COOLDOWN_FILE = join(__dirname, '..', 'webhook-cooldown.json');
const COOLDOWN_MS = 5 * 60 * 1000; // 5 min

function loadCooldown() {
  if (!existsSync(COOLDOWN_FILE)) return {};
  try { return JSON.parse(readFileSync(COOLDOWN_FILE, 'utf-8')); }
  catch { return {}; }
}

function saveCooldown(state) {
  try { writeFileSync(COOLDOWN_FILE, JSON.stringify(state, null, 2)); }
  catch { /* cooldown state is best-effort */ }
}

// Resolve the ntfy topic without requiring the caller to have loaded dotenv:
// env var first, then a lightweight parse of the repo-root .env (gitignored).
function resolveNtfyTopic() {
  if (process.env.AGENTQA_NTFY_TOPIC) return process.env.AGENTQA_NTFY_TOPIC.trim();
  try {
    const envPath = join(__dirname, '..', '.env');
    if (!existsSync(envPath)) return null;
    const m = readFileSync(envPath, 'utf-8').match(/^AGENTQA_NTFY_TOPIC=(.+)$/m);
    return m ? m[1].trim() : null;
  } catch { return null; }
}

/** Resolve the alert transport. Exported for the alert-test command. */
export function resolveTransport(webhookUrl = null) {
  if (webhookUrl) return { kind: 'webhook', url: webhookUrl };
  if (process.env.AGENTQA_SLACK_WEBHOOK) return { kind: 'webhook', url: process.env.AGENTQA_SLACK_WEBHOOK };
  const topic = resolveNtfyTopic();
  if (topic) return { kind: 'ntfy', url: `https://ntfy.sh/${topic}` };
  return null;
}

async function postAlert(transport, title, text) {
  if (transport.kind === 'ntfy') {
    // ntfy takes a plain-text body + Title header (markdown renders poorly there).
    // HTTP headers are ByteString — strip non-ASCII (the emoji renders via Tags).
    const asciiTitle = title.replace(/[^\x20-\x7E]/g, '').trim();
    const res = await fetch(transport.url, {
      method: 'POST',
      headers: { Title: asciiTitle, Priority: 'high', Tags: 'rotating_light,agentqa' },
      body: text.replace(/\*/g, '').replace(/_/g, '').replace(/`/g, ''),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${await res.text()}`);
    return;
  }
  const res = await fetch(transport.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `${title}\n${text}` }),
  });
  if (!res.ok) throw new Error(`Webhook HTTP ${res.status}: ${await res.text()}`);
}

// Signature the cooldown keys on: suite + sorted failing assertion IDs.
// Identical failures within the window dedup; different failures send through.
function failureSignature(scorecard) {
  const ids = (scorecard.failures || []).map(f => f.assertionId).sort();
  // Include a not-evaluated dimension so a not-evaluated-only alert (no fails)
  // doesn't dedup under the 'warn-only' bucket against an unrelated warn run.
  const neCount = scorecard.overall?.notEvaluated || 0;
  const neTag = neCount > 0 ? `ne:${neCount}` : '';
  return `${scorecard.suite}::${ids.join(',') || 'warn-only'}${neTag ? '::' + neTag : ''}`;
}

/**
 * Send a Slack/webhook alert for a scorecard result.
 *
 * @param {Object} scorecard    - from buildScorecard()
 * @param {string} webhookUrl   - Slack incoming webhook URL (or any webhook endpoint)
 * @param {Object} options      - { failureThreshold: 1, warnThreshold: Infinity }
 * @returns {Object} { sent: boolean, reason: string }
 */
export async function sendWebhookAlert(scorecard, webhookUrl = null, options = {}) {
  const { failureThreshold = 1, warnThreshold = Infinity, notEvaluatedThreshold = Infinity, skipCooldown = false } = options;

  // Resolve transport: explicit URL → Slack env → ntfy topic (env or .env)
  const transport = resolveTransport(webhookUrl);
  if (!transport) {
    return { sent: false, reason: 'No alert transport configured (set AGENTQA_NTFY_TOPIC or AGENTQA_SLACK_WEBHOOK)' };
  }

  const { overall, suite, failures, warnings, runAt, captureId } = scorecard;

  // Check thresholds. notEvaluatedThreshold is opt-in (default Infinity): when a
  // run escalates via failOnNotEvaluated, those land in `failed` and trip the
  // failure threshold; this dimension only fires for NON-escalated not-evaluated
  // runs where a caller explicitly set the threshold.
  const neCount = overall.notEvaluated || 0;
  if (overall.failed < failureThreshold && overall.warned < warnThreshold && neCount < notEvaluatedThreshold) {
    return { sent: false, reason: `Below alert threshold (${overall.failed} failures, ${overall.warned} warnings, ${neCount} not-evaluated)` };
  }

  // Cooldown dedup: identical failure signature within the window → skip.
  const signature = failureSignature(scorecard);
  const cooldown = loadCooldown();
  const lastAt = cooldown[signature]?.at ? new Date(cooldown[signature].at).getTime() : 0;
  const now = Date.now();
  if (!skipCooldown && lastAt && (now - lastAt) < COOLDOWN_MS) {
    const minsLeft = Math.ceil((COOLDOWN_MS - (now - lastAt)) / 60000);
    return { sent: false, reason: `Cooldown: identical failure signature alerted ${Math.round((now - lastAt) / 1000)}s ago (${minsLeft}m remaining)` };
  }

  // Build message
  const status = overall.failed > 0 ? 'FAILED' : 'WARNING';
  const emoji  = overall.failed > 0 ? '🔴' : '⚠️';
  const score  = `${overall.score.toFixed(1)}%`;
  const date   = (runAt || '').split('T')[0];

  const title = `${emoji} [AgentQA] ${suite} — ${status} (${score})`;
  const neLine = (overall.notEvaluated || 0) > 0 ? ` · ${overall.notEvaluated} not-evaluated` : '';
  let text = `${overall.failed} failed · ${overall.warned} warned · ${overall.passed} passed${neLine} of ${overall.total} items\n`;

  if (failures.length > 0) {
    text += `\n*Failures:*\n`;
    for (const f of failures.slice(0, 5)) {
      const loc = f.index === 'batch' ? 'batch' : `SKU ${f.sku || f.index}`;
      text += `• \`${f.assertionId}\` — ${f.message} _(${loc})_\n`;
    }
    if (failures.length > 5) text += `_...and ${failures.length - 5} more_\n`;
  }

  if (warnings.length > 0 && overall.failed === 0) {
    text += `\n*Warnings:*\n`;
    for (const w of warnings.slice(0, 3)) {
      const loc = w.index === 'batch' ? 'batch' : `SKU ${w.sku || w.index}`;
      text += `• \`${w.assertionId}\` — ${w.message} _(${loc})_\n`;
    }
  }

  text += `\n_Run: ${date}${captureId ? ` · ${captureId}` : ''}_`;

  try {
    await retryWithBackoff(async () => {
      await postAlert(transport, title, text);
    }, { maxAttempts: 3, initialDelay: 500 });

    // Record success in cooldown state so identical failures dedup for the window.
    cooldown[signature] = { at: new Date(now).toISOString(), suite, captureId, failedCount: overall.failed };
    // Drop stale entries so the file stays small.
    const cutoff = now - COOLDOWN_MS * 2;
    for (const k of Object.keys(cooldown)) {
      const t = new Date(cooldown[k]?.at || 0).getTime();
      if (t < cutoff) delete cooldown[k];
    }
    saveCooldown(cooldown);

    return { sent: true, reason: `Alert sent to webhook (${overall.failed} failures, ${overall.warned} warnings)` };
  } catch (err) {
    return { sent: false, reason: `Webhook send failed: ${err.message}` };
  }
}
