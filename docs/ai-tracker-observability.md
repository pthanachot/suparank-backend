# AI Tracker — observability & alerting (test plan Phase 9)

What the system emits, and what should page someone. Before Phase 9 a
successful scan was **silent** (F4 §8.1) — you could not answer "did the 3 AM
sweep run?" or "why did billing spike?" from logs alone.

## The two summary lines

**Engine, per scan** (`aiTrackerScanEngine.js`, end of `runScan`):

```
[ai-tracker] scan complete: prompts=12 platforms=4 errors=1 words=8421 competitors=7 \
  durationMs=184300 analyzerCalls=48 fallbacks=0 fallbackRate=0%
```

**Controller, per scan** (`aiTrackerController.js`, success exit of `executeScan`):

```
[ai-tracker-scan] COMPLETE tracker=<id> action=trackerRefreshAll durationMs=186900 \
  prompts=12 platforms=4 errors=1 fallbackRate=0% credits=60 scanId=<id>
```

`COMPLETE` is the line to grep for "did this scan finish, and what did it
cost". `credits=` is the settled amount, so summing it over a day reconciles
against the credit ledger.

## Alert conditions

| Condition | Signal | Why it matters |
|---|---|---|
| **`fallbackRate` > 5% sustained** | `COMPLETE`/engine lines, or `analyzeResponse fallback engaged` warnings | The analyzer is degraded (dead key, vendor outage). Every downstream metric silently loses position, brand ranking and sentiment — data looks normal but is wrong (F3-13). **Currently firing in dev: the OpenRouter key returns 401.** |
| **Zero `COMPLETE` lines in 24h** (with active trackers) | absence | The cron never ran, or every scan is failing before the success exit. Absence-of-signal needs an explicit check — nothing else reports it. |
| **Any `refund failed`** | `console.error` in creditService/executeScan | Money is stuck. Pair with `scripts/reconcileTrackerCredits.js`. |
| **Any `settle failed`** | `console.error` | Scan results are discarded (S74) and the user was charged pending a refund. |
| **`errors=` ≥ platform count** (all platforms failing) | `COMPLETE` line | Vendor outage or key revocation — cross-check with the daily smoke. |
| **`noAnswers=` equal to every Google result in a sweep** | `COMPLETE` line | Probable DataForSEO SERP shape drift (noAnswer is not an error, so `errors=` stays 0); cross-check the `ai_overview` / `ai_mode` smoke probes. |
| **`durationMs` p95 doubling week-over-week** | `COMPLETE` line | Vendor latency creep or the F4-08 write fan-out regressing; `perf-smoke.test.js` guards the write side in CI. |
| **Smoke exit ≠ 0** | `scripts/smokeVendors.js` | Model deprecation, key expiry, or a response-schema change — the drift the mocked suites structurally cannot see. |
| **Reconciliation exit ≠ 0** | `scripts/reconcileTrackerCredits.js` | Orphaned pre-deductions, stuck settle/refund claims, or negative pools. |

## Batched analyzer (Tracker 2.0, T4)

Off by default. `TRACKER_ANALYZER_MODE=batched` (or `TRACKER_BATCH_ANALYZER=on`
when the mode is unset) makes one analyzer call per prompt on
`claude-haiku-5-5` (Anthropic API, structured output, thinking off) instead of
one call per answer. It needs `ANTHROPIC_API_KEY`; without it scans stay per
answer. Any missing or invalid entry is analysed by the per-answer chain.

| Env | Default | Meaning |
|---|---|---|
| `TRACKER_ANALYZER_MODE` | `per_answer` | `per_answer` or `batched` |
| `TRACKER_ANALYZER_MODELS` | `claude-haiku-5-5` | Anthropic model ids, tried in order when a call gets no usable reply (max 3) |
| `TRACKER_ANALYZER_BATCH_CONCURRENCY` | `4` | batch calls in flight per scan (1 to 16) |

Signals: the engine line gains `analyzerMode=batched batches=N
perAnswerFallbacks=M` (`analyzerCalls` still counts answers, so
`fallbackRate` keeps its meaning). Ledger rows: one `step: analyze_batch`,
`engine: analyzer` row per call with `metadata.answers`. A
`perAnswerFallbacks` share above about 10% means the batch output is often
unusable (schema, refusal, cut-off): check the `analyzeAnswersBatch` warnings.
Before switching it on, run the agreement gate (billed) on stored production
answers:

```bash
node tests/aiTracker/eval/run.js --live --agree --answers stored-answers.json
```

`stored-answers.json` is a JSON array of `{ id, query, targetBrand, domain,
answer, engine }` (every field a string, ids unique), at least 200 answers
from real scans (about 50 prompts x 4 to 6 engines). It must PASS: at least
95% agreement over at least 200 answers the batch analysed, and batch
fallbacks and per-answer (reference) fallbacks each at most 5% of the
answers. `failReasons` in the JSON output says why a run failed. Flags:
`--floor`, `--min-answers`, `--max-fallback`. Do not add `--record`: it is
refused with `--answers` (customer data must not land in the tracked
`recorded/*.json` files).

## Scheduled jobs

```bash
BIN=~/.nvm/versions/node/v22.12.0/bin/node
# daily — vendor drift tripwire (real, billed calls; alert on non-zero exit)
SMOKE=1 $BIN scripts/smokeVendors.js --json
# nightly — ledger health against the dev database
MONGODB_URI=... $BIN scripts/reconcileTrackerCredits.js
```

## Known gaps (deliberate, not oversights)

- **No structured logging.** Lines are free-form text with `key=value`
  fields, greppable but not JSON. Fine for the current single-instance dev
  deployment; revisit before multi-instance production.
- **No per-tracker latency histogram.** `durationMs` per scan is enough to
  spot regressions; percentiles need log aggregation.
- **No metric for scans that skipped as not-due** — the cron logs those
  separately (`No prompts due …`), and they are the normal case.

## Cost per refresh, the launch gate and the cost guard (pricing launch, T5)

Every tracker ledger row (`AiCostLedger`, action `tracker_scan`) now carries
`runId` (the scan id), `promptId` (runScan gives every prompt-and-engine call
its own cost ctx), `metadata.trigger`, `metadata.platform` (the answer engine,
on analyzer rows too), `metadata.promptCount`, `metadata.platformCount` (the
engines that prompt was really asked on: on the monitor, key set, allowed by
the prompt's own engine list), and the vendor fees (`fees`, `feeUsd`,
`tokenCostUsd`, `pricing`). Fee prices live in `src/config/vendorFees.js`
(env `AI_COST_*`). Until the per-engine extractors are wired, a search row
books the engine's list fee as an estimate (`pricing: 'estimate'`); "assumed
fees" in the report are the fee part of those rows only.

A refresh unit is one prompt in one scan. A row with no `promptId` (a
scan-level row from some other caller) is split evenly across the scan's
prompts and marked split. Split units carry the scan mean, so the gate and the
cost guard leave them out; the report counts them under coverage.

Read it:

```
node scripts/trackerCostReport.js --days 7 --trigger scheduled        # or: npm run report:tracker-cost -- --days 7
node scripts/trackerCostReport.js --days 7 --tracker <id> --json
```

or Admin > Costs (`GET /api/admin/costs/tracker`). Exit codes: 0 PASS, 1 FAIL,
2 not enough data or bad flags, 3 no database.

Gate runbook:
1. Deploy the new stack. Rows written before it have no run id and are not counted.
2. In an internal paid org, create one monitor with 50 real prompts on every
   engine, frequency Daily. Note its id. Do not refresh it by hand.
3. Let 7 scheduled ticks run (03:00 UTC).
4. `node scripts/trackerCostReport.js --days 7 --tracker <id> --trigger scheduled`.
   PASS needs a full-refresh p90 at or under $0.035 on at least 50 measured
   full refreshes (one per prompt per scan, split units never count) over at
   least 7 days (`TRACKER_COST_GATE_*` env to change). With 50 Daily prompts
   the sample is 350 refreshes. Check that the report shows
   "split from scan totals 0" and no "partial" warning: a partial refresh
   (an engine failed) is left out of the gate, so a failing engine shows up
   as a short sample, not as a cheap one.
5. Reconcile the 7-day ledger total with the vendor consoles (OpenAI usage,
   Google AI Studio billing, Anthropic console, Perplexity, DataForSEO,
   OpenRouter). A gap over 10% is a fee-table bug: fix it before trusting the verdict.
6. Only then publish the new limits.

Cost guard (`src/services/trackerCostGuard.js`), evaluated in the 03:00 cron:

| Env | Default | Meaning |
|---|---|---|
| `TRACKER_COST_GUARD` | `observe` | `off` / `observe` (alert only) / `enforce` |
| `TRACKER_COST_GUARD_TRIP_P90_USD` | `0.05` | trip when the scheduled-refresh p90 is above this |
| `TRACKER_COST_GUARD_CLEAR_P90_USD` | `0.035` | clear at or under this |
| `TRACKER_COST_GUARD_WINDOW_DAYS` | `3` | rolling window |
| `TRACKER_COST_GUARD_MIN_REFRESHES` | `30` | fewer measured refreshes (split units never count): no state change |
| `TRACKER_COST_GUARD_SLOW_FREQUENCY` | `Weekly` | cadence of slowed prompts |

A trip opens ops alert `tracker.cost-guard` (link: Admin > Costs); a clear
resolves it. In enforce mode, while tripped, scheduled Daily prompts whose
engines are all API engines run weekly (executeScan reads each prompt through
`scheduleView`). Manual refreshes are never slowed. Admin override
(auto / force slow / force normal) is audited as `admin.tracker_cost_guard.override`.
Overrides act in enforce mode only: observe never changes a cadence, force
slow is refused outside enforce, and a force slow set under enforce stops
(monitors re-armed at the next check) once the env moves to observe or off.
Keep `observe` until the new stack passes the gate.
