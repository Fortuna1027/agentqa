# AgentQA

**Your agents say "done." AgentQA checks.**

Assertion-based QA for AI agent pipelines. A *checker* that executes verification against what your agents actually produced — and ignores what they claim they did.

---

## The problem

The market just got a vocabulary for this. Agents now run in org charts: a boss delegates to workers, workers report back "done." The failure mode is that **everyone trusts the self-report.** A worker says the listing is priced correctly; the boss believes it; the bad price ships. No rank is exempt — including the checker itself.

AgentQA is the checker that doesn't take "done" for an answer. It runs assertion suites against agent *output* (data files, listing batches, coordination graphs), scores every item, and — critically — knows when it *can't* verify something and says so out loud instead of green-lighting it.

Who checks the checker? That's the part most tools skip. AgentQA ships a `canary` self-test and a maker-checker health signal so the verifier can catch *itself* going stale. (It has to — ours did. See "Why we built it" below.)

---

## What it actually is (honest scope)

- **A generic assertion engine** — pure primitives (presence, range, enum, uniqueness, drop-rate, custom), a suite runner, scoring, `NOT_EVALUATED` liveness verdicts, a verifier self-test (`canary`), and a frozen-assertion / maker-checker health layer. This runs standalone.
- **An agent-topology suite** — span-of-control analysis for agent coordination graphs, grounded in [arXiv:2512.08296](https://arxiv.org/abs/2512.08296) (the empirical ~4-agent coordination plateau) + 50 years of Incident-Command-System doctrine. Runs standalone.
- **A `sanity-check` suite** — a small, fully generic demo suite (SKU uniqueness, a positive-price check, SKU-confidence liveness) that ships so `canary` has something to exercise in a bare clone. It's also a clean starting point for writing your own suite.
- **A private dogfood layer (not in this repo)** — a set of reselling suites wired to a live eBay/Poshmark listing pipeline: pricing-formula conformance, brand-tier tables, sourcing-verdict gates. That's the real-world example the engine was hardened against, but it depends on that pipeline's proprietary pricing data, so it never ships publicly — it runs *inside* the private pipeline, not in a bare clone.

What it is **not**: an enterprise eval platform, an LLM-scoring leaderboard, or a dashboard product. It's a verdict machine for solo operators and small teams running agent pipelines in production. Verdicts, not dashboards.

---

## Quickstart (60 seconds, standalone)

```bash
git clone https://github.com/Fortuna1027/agentqa.git
cd agentqa
node agentqa.js --help          # no deps to install — pure Node ≥ 20, ESM

node agentqa.js list-suites      # what's on board

# The headline check: span-of-control on an agent coordination graph
node agentqa.js run --suite agent-topology --topology topologies/research-skill.json

# Prove the verifier itself works (self-test against seeded known-bad fixtures)
node agentqa.js canary
```

`canary` output in a bare clone:

```
AgentQA — Verifier Canary  (3 fixtures)

  ✓  price-zero.json             field-positive-ebayPrice → fail (as expected)
  ✓  sku-duplicate-pair.json     sku-unique → fail (as expected)
  ✓  sku-undefined.json          sku-confidence → not-evaluated (as expected)

✓ All 3 canaries caught — the verifier is live.
```

**Honest caveat:** the private dogfood suites (pricing conformance, brand-tier checks, sourcing gates) are coupled to a live listing pipeline's pricing/brand modules and don't ship in this repo at all — publishing them would leak the pricing formula they encode, and that formula is the part of this product that isn't for sale. What ships here is the engine + the topology suite + a generic demo suite, all fully standalone. To verify assertions against fields you own, write a suite against `suites/sanity-check.json` as a template (see "Adding a new suite" below).

---

## Why we built it (the part competitors can't copy)

We built a QA tool for AI agents. Then **its own assertions rotted.**

For six weeks an unevaluable assertion silently pinned the score near 50 in the private dogfood pipeline. The day we dropped that one assertion, the score jumped to 90 — **with zero change to the underlying data.** The number had been lying, and only a human audit caught it. Separately, one price checker was manufacturing hundreds of false "failures" against a baseline items were never priced from — convicting good data of a crime it didn't commit — while a second checker on the same property passed those same items. Two checkers, same field, wildly disagreeing: that gap *is* the signal that your verifier is broken.

So we built the machinery a checker needs to check itself:

- **`NOT_EVALUATED` as a first-class verdict** — "I couldn't verify this" is never silently a pass.
- **`canary`** — seeded known-bad fixtures injected every run; if the verifier passes one (or can't evaluate one it should catch), the verifier is broken. Halt.
- **Maker-checker health** — when two assertions on the same property disagree past a threshold, that's flagged as verifier rot, not data quality.
- **Frozen-assertion detection** — an assertion whose pass/fail counts never move across runs is a dead thermometer; `agentqa frozen` surfaces it.

Every SaaS eval tool ships evaluators with **zero** machinery to detect their own evaluators going stale. This one has scar tissue.

---

## CLI reference

```
Commands:
  run           Run a suite against a data file or topology
  canary        Self-test the verifier with seeded known-bad fixtures (exit 1 if any is missed)
  frozen        Detect zero-variance assertions + pinned scores in runs.jsonl
  list-suites   List all available suites
  feedback      Record a human override (false positive / negative)
  stats         Per-assertion accuracy stats for a suite (--days N)
  trend         Score trajectory + regression alarm for a suite (--days N)
  cost          Roll up AI-evaluator spend (--suite, --days N)
  health        Show suite health; auto-disable noisy assertions with --apply
  reenable      Re-enable a previously auto-disabled assertion
  alert-test    Send a test alert through the configured transport
  show-capture  Show a run capture record by ID

Flags (run):
  --suite <name>            Suite to run (required)
  --data <file>             Item data file
  --topology <file>         Agent topology file (for topology suites)
  --limit <n> / --start <n> Window the batch
  --alert                   Send alert on failures (ntfy / Slack / webhook)
  --verbose                 Print per-item status
  --dry-run                 Score + print; skip logs, scorecard file, and alerts
  --fail-on-not-evaluated   Escalate NOT_EVALUATED verdicts to hard failures
```

---

## Suites

This repository ships two suites — everything else described in "What it actually is" above is private/dogfood and intentionally not included.

| Suite | Purpose | Input | Standalone? |
|-------|---------|-------|-------------|
| `agent-topology` | Span-of-control audit for agent coordination graphs (AQA-1) | `--topology` | ✓ |
| `sanity-check` | Minimal generic demo suite (SKU uniqueness, positive-price, SKU-confidence liveness) — what `canary` exercises in a bare clone | `--data` | ✓ |

---

## Assertion engine

All primitives live in `lib/assertions.js` as pure functions. Each returns a verdict:

```js
{ assertionId: 'field-positive-ebayPrice', name: 'eBay price is set (> $0)',
  status: 'pass' | 'warn' | 'fail' | 'not-evaluated',
  value: 38, message: null, meta: {} }
```

| Function | Checks |
|----------|--------|
| `assertPresence(value)` | Non-null, non-empty |
| `assertRange(value, min, max)` | Numeric bounds |
| `assertRegex(value, pattern)` | String pattern match |
| `assertEnum(value, allowed[])` | Value in allowed set |
| `assertUnique(value, seenSet)` | No duplicates across batch |
| `assertDropRate(items, opts)` | Batch-level drop rate |
| `assertCustom(value, fn)` | Arbitrary predicate |
| `makeNotEvaluated(id, name, msg)` | Explicit "couldn't verify" verdict |

### Scoring

```
score = (passed + 0.5 × warned) / total × 100
```

Warnings count as half a failure. `NOT_EVALUATED` items count toward the total but not toward passed — so unverifiable data *lowers* the score instead of inflating it. Score ≥ 90 = GOOD, ≥ 70 = NEEDS REVIEW, < 70 = ACTION REQUIRED. A 0-item batch scores `NO DATA`, never a vacuous 100.

---

## Adding a new suite

1. Create `suites/your-suite.json` (copy `suites/sanity-check.json` as a starting point):

```json
{
  "id": "your-suite",
  "version": "0.1.0",
  "description": "What this suite checks",
  "assertions": [
    { "id": "some-check", "name": "Human-readable name",
      "type": "field-present", "level": "error",
      "params": { "field": "title" } }
  ]
}
```

2. Need a new assertion type? Add a handler to `lib/batch-verifier.js` `ASSERTION_REGISTRY` (each handler is `(item, params, context) => verdict`). Batch-level checks use `"batchLevel": true`.
3. Verify with `node agentqa.js list-suites`.

---

## Agent topology assertions (AQA-1)

Span-of-control on a coordination graph:

```json
{
  "id": "my-agent-system",
  "nodes": [
    { "id": "orchestrator", "role": "orchestrator" },
    { "id": "worker-1", "role": "researcher", "parentId": "orchestrator" },
    { "id": "worker-2", "role": "researcher", "parentId": "orchestrator" }
  ]
}
```

Thresholds (configurable in the suite JSON): `warnThreshold: 5` (elevated coordination risk), `failThreshold: 7` (beyond safe range). The check is the same one FEMA's Incident Command System has mandated for 50 years — one supervisor, ≤5–7 subordinates — now applied to agents.

---

## Alerts (ntfy / Slack / webhook)

`lib/webhook.js` resolves the transport in priority order: explicit URL arg → `AGENTQA_SLACK_WEBHOOK` → `AGENTQA_NTFY_TOPIC` (env or a gitignored repo `.env`). If none is set, alerts are skipped with a logged reason — never a silent no-op.

```bash
node agentqa.js run --suite sanity-check --data data.json --alert
node agentqa.js alert-test          # verify the transport end-to-end
```

---

## File structure

```
agentqa/
├── agentqa.js              CLI entry point
├── lib/
│   ├── assertions.js       Pure assertion primitives
│   ├── batch-verifier.js   Suite runner + assertion registry
│   ├── scorecard.js        Report builder + printer
│   ├── topology.js         Agent topology model + span-of-control
│   ├── canary.js           Verifier self-test
│   ├── verifier-health.js  Maker-checker disagreement alarm
│   ├── frozen-assertion.js Zero-variance / pinned-score detector
│   ├── suite-validator.js  Shape-validates suite JSON before the runner loads it
│   ├── webhook.js          ntfy / Slack / webhook alerts
│   ├── ai-evaluator.js     LLM-as-judge for title quality (lazy-loaded)
│   └── assertion-tracker.js  FP/FN tracking + accuracy stats
├── suites/                 Suite JSON (agent-topology, sanity-check)
├── fixtures/canaries/      Seeded known-bad items for the self-test
├── topologies/             Example agent coordination graphs
└── prompts/                LLM-judge prompt templates (ai-title-eval)
```

---

## Roadmap

| Item | Status | Notes |
|------|--------|-------|
| AQA-1: Span-of-control | ✓ Done | arXiv:2512.08296 + ICS doctrine |
| Verifier health (canary / maker-checker / frozen) | ✓ Done | The self-checking layer |
| AQA-2: Coordination-overhead score | Planned | Gated on beta demand |
| Ground-truth assertions (check live systems, not self-consistency) | Planned | The highest-signal class |

MIT licensed. Built by a reseller, for anyone running agents in production.
