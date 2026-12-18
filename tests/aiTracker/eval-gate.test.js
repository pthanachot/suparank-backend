/**
 * Phase 6 — analyzer eval gate.
 *
 * Replays the recorded Kimi outputs through the REAL analyzeResponse and
 * enforces per-field floors against the ground-truth labels.
 *
 * As of the D1 live recording pass (2026-08-02) recorded/kimi.json holds
 * REAL model outputs, so this is now a MODEL-QUALITY gate: it measures how
 * well Kimi actually extracts brands/citations/sentiment, on top of the
 * pipeline correctness it always covered. Deterministic replay means a
 * score change is a real change (prompt, parser, or model), never noise.
 *
 * The degradation check proves the gate can FAIL: the no-key regex
 * fallback must score far below the floors on the fields it degrades.
 *
 * Run: node --test tests/aiTracker/eval-gate.test.js
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { runEval, runAgreement, agreementOf, RECORDED_FILE, BATCH_RECORDED_FILE, AGREE_FLOOR_DEFAULT } = require('./eval/run.js');

// Floors calibrated against REAL Kimi output (D1 live recording pass,
// 2026-08-02): mentioned 92.3 · cited 100 · sentiment 86.2 · brandRecall 100
// · brandPrecision 85.3 · positionPresent 100. Set a few points below each
// observed value: replays are deterministic, so any drift means the PROMPT,
// the PARSER, or the model changed — not noise. Re-calibrate (never silently
// lower) after a deliberate prompt/model change.
const FLOORS = {
  mentionedAcc: 88,
  citedAcc: 97,
  sentimentAcc: 80,
  brandRecall: 95,
  brandPrecision: 80,
  positionPresent: 97,
};

const hasRecordings = fs.existsSync(RECORDED_FILE);

// Phase 9 review (F6): this used to SKIP the whole suite when the recordings
// were absent. A skipped node:test suite reports `# pass 0 # fail 0` and exits
// 0, so a missing (and currently untracked) 55 KB corpus file turned the
// analyzer gate into a green no-op — the exact "reports green without running"
// pattern the engine's eval gate was hardened against in Phase C1.
// A GATE must fail when it cannot run. EVAL_ALLOW_MISSING=1 restores the old
// behaviour for a genuinely corpus-less checkout, and says so loudly.
describe('analyzer eval gate — corpus present', () => {
  it('recorded/kimi.json exists (the gate cannot run without it)', () => {
    if (!hasRecordings && process.env.EVAL_ALLOW_MISSING === '1') {
      console.log('# WARNING: eval corpus missing and EVAL_ALLOW_MISSING=1 — the analyzer gate is NOT enforcing');
      return;
    }
    assert.ok(
      hasRecordings,
      `missing ${RECORDED_FILE}. The analyzer eval gate cannot run, so a green suite would prove nothing. `
      + 'Restore the corpus (run.js --live --record), or set EVAL_ALLOW_MISSING=1 to acknowledge an unguarded build.',
    );
  });
});

describe('analyzer eval gate', { skip: !hasRecordings && 'no recorded/kimi.json — see the corpus-present test above' }, () => {
  let report;
  let fallbackReport;

  before(async () => {
    report = await runEval({ mode: 'mocked' });
    fallbackReport = await runEval({ mode: 'fallback' });
  });

  it('scores a meaningful corpus (labeled, recorded, non-draft)', () => {
    assert.ok(report.scored >= 35, `only ${report.scored} rows scored — corpus shrank or recordings are stale`);
    assert.equal(report.skippedNoRecording, 0, 'every labeled row must have a recording (regenerate after adding rows)');
  });

  it('holds every per-field floor', () => {
    for (const [field, floor] of Object.entries(FLOORS)) {
      const got = report.scores[field];
      assert.ok(
        got !== null && got >= floor,
        `${field} = ${got} < floor ${floor}; sample failures: ${JSON.stringify(report.failures.slice(0, 5))}`,
      );
    }
  });

  it('ZERO unsafe citation URLs survive the pipeline (hard security floor)', () => {
    assert.equal(
      report.scores.unsafeLeakRows,
      0,
      `unsafe citedUrls leaked: ${JSON.stringify(report.failures.filter((f) => f.field === 'unsafeCitationLeak'))}`,
    );
  });

  it('reports known limitations without letting them poison the floors', () => {
    // adv-05 (slice-8000) is live-mode-only; in mocked mode it has no
    // recording by design and must not appear in the scored set.
    assert.ok(!report.failures.some((f) => f.id === 'adv-05'));
  });

  it('DEGRADATION PROOF: the regex fallback scores far below the floors — the gate can actually fail', () => {
    const s = fallbackReport.scores;
    assert.ok(s.brandRecall === 0 || s.brandRecall < 20, `fallback brandRecall ${s.brandRecall} should collapse`);
    assert.ok(s.sentimentAcc === 0 || s.sentimentAcc < 20, `fallback sentimentAcc ${s.sentimentAcc} should collapse`);
    assert.ok(s.positionPresent === 0 || s.positionPresent < 20, `fallback positionPresent ${s.positionPresent} should collapse`);
    // And the fallback's mentioned accuracy stays decent — that asymmetry is
    // exactly why F3-13's fallback logging matters in production.
    assert.ok(s.mentionedAcc >= 70, `fallback mentionedAcc ${s.mentionedAcc} — regex should still catch most names`);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Tracker 2.0 (SPEC T4, tracker2.md 4.7): the batched analyzer.
//
// recorded/batch.json is SYNTHETIC today (genBatchRecordings.js derives each
// row's batch entry from the recorded Kimi output; no model call), so this is
// a PIPELINE gate for the batch path: prompt blocks, id lookup (the replay
// answers in reverse order), per-entry validation, cited URLs computed in
// code, and the per-answer merge. The same floors as the per-answer gate
// apply. The model-quality gate for the switch is the owner's billed run
// (run.js --live --agree, at least 95% agreement on 200 stored answers).
// ═══════════════════════════════════════════════════════════════════════

const hasBatchRecordings = fs.existsSync(BATCH_RECORDED_FILE);

describe('analyzer eval gate (batched) — corpus present', () => {
  it('recorded/batch.json exists (the batched gate cannot run without it)', () => {
    if (!hasBatchRecordings && process.env.EVAL_ALLOW_MISSING === '1') {
      console.log('# WARNING: batch eval corpus missing and EVAL_ALLOW_MISSING=1 — the batched analyzer gate is NOT enforcing');
      return;
    }
    assert.ok(hasBatchRecordings, `missing ${BATCH_RECORDED_FILE}. Regenerate it (eval/genBatchRecordings.js) or record it (run.js --live --batched --record).`);
  });
});

describe('analyzer eval gate (batched)', { skip: (!hasRecordings || !hasBatchRecordings) && 'no recordings — see the corpus-present tests' }, () => {
  let report;
  let agreement;

  before(async () => {
    report = await runEval({ mode: 'mocked', analyzer: 'batched' });
    agreement = await runAgreement({ mode: 'mocked' });
  });

  it('scores the same corpus, every row through the batch (none fell back)', () => {
    assert.ok(report.scored >= 35, `only ${report.scored} rows scored`);
    assert.equal(report.skippedNoRecording, 0);
    assert.equal(report.batchedRows, report.scored, `${report.perAnswerRows} row(s) went to the per-answer chain`);
  });

  it('holds every per-field floor', () => {
    for (const [field, floor] of Object.entries(FLOORS)) {
      const got = report.scores[field];
      assert.ok(got !== null && got >= floor, `${field} = ${got} < floor ${floor}; sample failures: ${JSON.stringify(report.failures.slice(0, 5))}`);
    }
  });

  it('ZERO unsafe citation URLs survive the batch path (hard security floor)', () => {
    assert.equal(report.scores.unsafeLeakRows, 0);
  });

  it(`agrees with the per-answer analyzer on at least ${AGREE_FLOOR_DEFAULT}% of the replayed answers`, () => {
    assert.ok(agreement.compared >= 45, `only ${agreement.compared} answers compared`);
    assert.ok(agreement.pass, `agreement ${agreement.rate}%: ${JSON.stringify(agreement.disagreements.slice(0, 5))}`);
    // The one known difference: adv-05 cites a URL past the per-answer
    // prompt's 8,000-character slice, which the code-computed list keeps.
    assert.deepEqual(agreement.disagreements.map((d) => `${d.id}:${d.fields.join(',')}`), ['adv-05:cited']);
  });

  it('the agreement rule fails on each field it checks', () => {
    const base = { mentioned: true, cited: true, rank: 2, sentiment: 'positive', brandRanking: [{ brandName: 'A' }, { brandName: 'B' }, { brandName: 'C' }, { brandName: 'D' }, { brandName: 'E' }] };
    assert.equal(agreementOf(base, { ...base }).agree, true);
    assert.equal(agreementOf(base, { ...base, mentioned: false }).fields.mentioned, false);
    assert.equal(agreementOf(base, { ...base, cited: false }).fields.cited, false);
    assert.equal(agreementOf(base, { ...base, rank: null }).fields.rank, false);
    assert.equal(agreementOf({ ...base, rank: null }, { ...base, rank: undefined }).fields.rank, true, 'both null');
    assert.equal(agreementOf(base, { ...base, sentiment: 'neutral' }).fields.sentiment, false);
    // 4 of 5 brands = 0.8 passes; 3 of 5 fails.
    assert.equal(agreementOf(base, { ...base, brandRanking: base.brandRanking.slice(0, 4) }).fields.brands, true);
    assert.equal(agreementOf(base, { ...base, brandRanking: base.brandRanking.slice(0, 3) }).fields.brands, false);
  });
});
