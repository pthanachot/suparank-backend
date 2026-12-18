/**
 * Phase 6 — analyzer golden-eval runner.
 *
 * Modes:
 *   node tests/aiTracker/eval/run.js                   mocked: replays recorded
 *       Kimi outputs (recorded/kimi.json) through a fetch stub → deterministic
 *       CI scoring of the parse+extraction pipeline against ground truth.
 *   node tests/aiTracker/eval/run.js --live            real OpenRouter calls
 *       (loads backend/.env.local then .env — LOCAL FIRST: .env carries an
 *       empty OPENROUTER_API_KEY which would otherwise block the real one).
 *   node tests/aiTracker/eval/run.js --live --record   also saves raw Kimi
 *       responses per row → the CI replay corpus.
 *   node tests/aiTracker/eval/run.js --fallback        scores the no-key regex
 *       path — the degradation reference the gate uses to prove it can fail.
 *   Add --write-baseline to persist the report to eval/baseline.json.
 *
 * Tracker 2.0 (SPEC T4, tracker2.md 4.7: the batched analyzer):
 *   --batched   score the BATCHED analyzer (analyzeAnswersBatch: one call per
 *       prompt, rows of the same query/brand/domain batched together, at most
 *       6) instead of the per-answer one. Mocked: replays
 *       recorded/batch.json (per row: the batch entry {brands, sentiment});
 *       an answer whose entry is missing goes to the per-answer chain, which
 *       replays recorded/kimi.json. --live --batched calls claude-haiku-5-5
 *       on the Anthropic API (ANTHROPIC_API_KEY; billed); --record saves the
 *       entries per row into recorded/batch.json (corpus rows only).
 *   --agree     run BOTH analyzers on the same stored answers and print the
 *       agreement rate (labels not needed). An answer agrees when mentioned
 *       and cited are equal, rank is equal or both null, the brand sets match
 *       at least 0.8 (greedy isSameBrand matching over the larger set) and
 *       the sentiment label is equal. Only answers the BATCH analysed are
 *       compared; an answer the batch sent to the per-answer chain is a batch
 *       fallback, and an answer whose per-answer reference fell to the regex
 *       fallback is a reference fallback (neither is compared). PASS needs
 *       all of: rate >= --floor (default 95), compared >= --min-answers
 *       (default 200 live, 1 mocked), batch fallbacks and reference
 *       fallbacks each <= --max-fallback percent of the answers (default 5).
 *       Mocked: both replays of the corpus (a pipeline check). The real gate
 *       is the owner's billed run on stored production answers:
 *         node tests/aiTracker/eval/run.js --live --agree --answers stored.json
 *       (OPENROUTER_API_KEY + ANTHROPIC_API_KEY; about 1 per-answer call per
 *       answer plus 1 batch call per prompt). --answers is REQUIRED live and
 *       replaces the corpus: a JSON array of
 *       { id, query, targetBrand, domain, answer, engine? }, every field a
 *       string (answer non-empty, ids unique), e.g. 200 answers exported from
 *       real scans (about 50 prompts x 4 to 6 engines, so the batches look
 *       like production's). A malformed row stops the run. Exit code 0 PASS,
 *       1 FAIL.
 *   --record is refused with --answers and with --agree: stored answers are
 *       customer data and the recorded files are tracked in a public repo.
 *
 * Scoring (rows with non-draft labels only; knownLimitation rows are run and
 * reported but EXCLUDED from floors):
 *   mentionedAcc / citedAcc  — exact boolean accuracy
 *   sentimentAcc             — over rows whose label sentiment ≠ null; a null
 *                              prediction counts as a miss (couples to mention)
 *   brandPrecision/Recall    — micro-averaged greedy matching via the engine's
 *                              own isSameBrand (semantic identity, not strings)
 *   positionPresent          — position ≠ null rate on true-mentioned rows
 */

const fs = require('fs');
const path = require('path');

const EVAL_DIR = __dirname;
const BACKEND = path.resolve(EVAL_DIR, '../../..');
const RECORDED_FILE = path.join(EVAL_DIR, 'recorded/kimi.json');
const BATCH_RECORDED_FILE = path.join(EVAL_DIR, 'recorded/batch.json');
const BASELINE_FILE = path.join(EVAL_DIR, 'baseline.json');
const AGREE_FLOOR_DEFAULT = 95;
// The agreement gate (tracker2.md D4: 200 stored answers) and its fallback cap:
// an answer the batch did not analyse proves nothing about the batch.
const AGREE_MIN_ANSWERS_LIVE = 200;
const AGREE_MAX_FALLBACK_DEFAULT = 5;

const engine = require(path.join(BACKEND, 'src/services/aiTrackerScanEngine'));
const { analyzeResponse, analyzeAnswersBatch, sanitizeForAnalyzer, isSameBrand } = engine;

const RECORD_WITH_ANSWERS_ERROR = '--record cannot be combined with --answers: stored answers are customer data '
  + '(brands, cited URLs) and recorded/*.json is tracked in a public repo. Record corpus rows only.';

/**
 * Stored answers for --answers: a JSON array of
 * { id, query, targetBrand, domain, answer, engine? }. Every row is checked;
 * a malformed one stops the run (a silently dropped row would shrink the
 * gate's population, and a missing targetBrand makes both analyzers throw
 * into the regex fallback).
 */
function loadAnswersFile(file) {
  const list = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  if (!Array.isArray(list)) throw new Error(`--answers ${file}: expected a JSON array of answers`);
  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
  const ids = new Set();
  const bad = [];
  list.forEach((r, i) => {
    const problems = [];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      problems.push('not an object');
    } else {
      if (!nonEmpty(r.id)) problems.push('id');
      else if (ids.has(r.id)) problems.push('duplicate id');
      for (const k of ['query', 'targetBrand', 'answer']) if (!nonEmpty(r[k])) problems.push(k);
      if (typeof r.domain !== 'string') problems.push('domain');
      if (r.engine !== undefined && typeof r.engine !== 'string') problems.push('engine');
    }
    if (problems.length > 0) bad.push(`row ${i}${r && nonEmpty(r.id) ? ` (${r.id})` : ''}: ${problems.join(', ')}`);
    else ids.add(r.id);
  });
  if (bad.length > 0) {
    throw new Error(`--answers ${file}: ${bad.length} malformed row(s); each needs string id (unique), query, targetBrand, domain `
      + `and a non-empty answer: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? '; ...' : ''}`);
  }
  return list;
}

function loadRows(extraFile = null) {
  const rows = [];
  for (const f of ['synthetic.json', 'adversarial.json', 'harvested.json']) {
    const p = path.join(EVAL_DIR, 'answers', f);
    if (fs.existsSync(p)) rows.push(...JSON.parse(fs.readFileSync(p, 'utf8')));
  }
  if (extraFile) {
    const ids = new Set(rows.map((r) => r.id));
    for (const r of loadAnswersFile(extraFile)) {
      if (ids.has(r.id)) continue; // a corpus id wins (its labels belong to the corpus row)
      ids.add(r.id);
      rows.push(r);
    }
  }
  return rows;
}

function loadLabels() {
  const labels = {};
  for (const f of ['labels.json', 'labels-harvested.json']) {
    const p = path.join(EVAL_DIR, f);
    if (!fs.existsSync(p)) continue;
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(p, 'utf8')))) {
      if (k.startsWith('_')) continue;
      labels[k] = v;
    }
  }
  return labels;
}

function loadJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

/** Greedy semantic matching between predicted and labeled brand sets. */
function matchBrands(predicted, labeled) {
  const usedPred = new Set();
  let matched = 0;
  for (const want of labeled) {
    const idx = predicted.findIndex((p, i) => !usedPred.has(i) && isSameBrand(p, want));
    if (idx >= 0) {
      usedPred.add(idx);
      matched++;
    }
  }
  return matched;
}

/** The answer engine of a stored row (harvested rows carry it in provenance). */
function engineOf(row) {
  return row.engine || row.provenance?.platformId || 'unknown';
}

/**
 * Batches as runScan forms them: the rows of one prompt (same query, target
 * brand and domain), in corpus order, at most 6 per batch.
 */
function groupRows(rows) {
  const byPrompt = new Map();
  for (const r of rows) {
    const key = JSON.stringify([r.query, r.targetBrand, r.domain]);
    if (!byPrompt.has(key)) byPrompt.set(key, []);
    byPrompt.get(key).push(r);
  }
  const groups = [];
  for (const list of byPrompt.values()) {
    for (let i = 0; i < list.length; i += 6) groups.push(list.slice(i, i + 6));
  }
  return groups;
}

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** The ids of the <answer> blocks of a batch request, in order. */
function batchRequestIds(init) {
  const body = JSON.parse(init.body);
  const user = body.messages?.[0]?.content || '';
  return [...String(user).matchAll(/<answer id="([^"]+)"/g)].map((m) => m[1]);
}

/** Mocked per-answer analyzer reply for whichever row's answer the prompt carries. */
function perAnswerReplay(init, rows, recorded) {
  const prompt = JSON.parse(init.body).messages?.[0]?.content || '';
  const row = rows.find((r) => recorded[r.id] && prompt.includes(sanitizeForAnalyzer(r.answer).slice(0, 8000)));
  if (!row) throw new Error('eval mock: no per-answer recording for this answer');
  return jsonResponse(recorded[row.id]);
}

/**
 * Mocked batch reply assembled from the per-row entries in recorded/batch.json
 * (block ids map to the group's rows in order: analyzeAnswersBatch numbers the
 * non-empty answers A1..An). A row without an entry is left out of the reply,
 * so it goes to the per-answer chain like a missing id in production.
 */
function batchReplay(init, groupRows, batchRecorded) {
  const ids = batchRequestIds(init);
  const withText = groupRows.filter((r) => typeof r.answer === 'string' && r.answer.trim());
  const answers = [];
  ids.forEach((id, i) => {
    const entry = withText[i] && batchRecorded[withText[i].id];
    if (entry) answers.push({ id, brands: entry.brands, sentiment: entry.sentiment ?? null });
  });
  // Entries come back in reverse order: answers are matched by id, not position.
  answers.reverse();
  return jsonResponse({
    model: 'claude-haiku-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify({ answers }) }],
    usage: { input_tokens: 300 * ids.length, output_tokens: 120 * ids.length },
  });
}

/**
 * Analyze rows with one analyzer. Returns Map(rowId → analysis). Mocked mode
 * skips rows without a recording (per_answer: recorded/kimi.json; batched: a
 * group with no entry in recorded/batch.json). captures collects live
 * recordings when `record` is on. `batchReply(init, group, batchRecorded)`
 * replaces the mocked Anthropic reply (eval-gate tests: 401, 400, refusal).
 */
async function analyzeRows(rows, { analyzer, mode, recorded, batchRecorded, record, captures, onProgress, batchReply = batchReplay }) {
  const results = new Map();
  const origFetch = global.fetch;
  try {
    if (analyzer === 'batched') {
      for (const group of groupRows(rows)) {
        if (mode === 'mocked') {
          if (!group.some((r) => batchRecorded[r.id])) continue;
          global.fetch = async (url, init) => {
            const u = String(url);
            if (u.includes('api.anthropic.com')) return batchReply(init, group, batchRecorded);
            if (u.includes('openrouter.ai')) return perAnswerReplay(init, group, recorded);
            throw new Error(`eval mock: unexpected fetch to ${url}`);
          };
        } else if (mode === 'live' && record) {
          global.fetch = async (url, init) => {
            const res = await origFetch(url, init);
            if (String(url).includes('api.anthropic.com') && res.ok) {
              const body = await res.json();
              try {
                const ids = batchRequestIds(init);
                const text = (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
                const withText = group.filter((r) => typeof r.answer === 'string' && r.answer.trim());
                for (const e of JSON.parse(text).answers || []) {
                  const row = withText[ids.indexOf(e.id)];
                  if (row && !captures.batch[row.id]) captures.batch[row.id] = { brands: e.brands, sentiment: e.sentiment ?? null };
                }
              } catch { /* an unreadable reply is not recorded */ }
              return { ok: true, status: res.status, headers: res.headers, json: async () => body, text: async () => JSON.stringify(body) };
            }
            return res;
          };
        } else {
          global.fetch = origFetch;
        }
        const first = group[0];
        const out = await analyzeAnswersBatch(
          group.map((r) => ({ engine: engineOf(r), text: r.answer, ctx: null })),
          first.query, first.targetBrand, first.domain, null,
        );
        group.forEach((r, i) => {
          results.set(r.id, out[i]);
          if (onProgress) onProgress(r.id, out[i]);
        });
      }
    } else {
      for (const row of rows) {
        if (mode === 'mocked') {
          if (!recorded[row.id]) continue;
          global.fetch = async (url) => {
            if (!String(url).includes('openrouter.ai')) {
              throw new Error(`eval mock: unexpected fetch to ${url}`);
            }
            return jsonResponse(recorded[row.id]);
          };
        } else if (mode === 'live' && record) {
          // Capture the raw OpenRouter body while passing it through.
          global.fetch = async (url, init) => {
            const res = await origFetch(url, init);
            if (String(url).includes('openrouter.ai') && res.ok) {
              const body = await res.json();
              captures.kimi[row.id] = body;
              return { ok: true, status: res.status, headers: res.headers, json: async () => body, text: async () => JSON.stringify(body) };
            }
            return res;
          };
        } else {
          global.fetch = origFetch;
        }
        const result = await analyzeResponse(row.answer, row.query, row.targetBrand, row.domain, null);
        results.set(row.id, result);
        if (onProgress) onProgress(row.id, result);
      }
    }
  } finally {
    global.fetch = origFetch;
  }
  return results;
}

/**
 * Set up the analyzer keys for a mode; returns a restore function. Live mode
 * loads backend/.env.local then .env (LOCAL FIRST, see the header).
 */
function setupEnv(mode, { needOpenRouter = true, needAnthropic = false } = {}) {
  const keys = ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'TRACKER_ANALYZER_MODELS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  if (mode === 'live') {
    const dotenv = require(path.join(BACKEND, 'node_modules/dotenv'));
    dotenv.config({ path: path.join(BACKEND, '.env.local') });
    dotenv.config({ path: path.join(BACKEND, '.env') });
    if (needOpenRouter && !process.env.OPENROUTER_API_KEY) {
      throw new Error('--live requires OPENROUTER_API_KEY (backend/.env.local)');
    }
    if (needAnthropic && !process.env.ANTHROPIC_API_KEY) {
      throw new Error('--live --batched / --agree requires ANTHROPIC_API_KEY (backend/.env.local)');
    }
  } else if (mode === 'fallback') {
    delete process.env.OPENROUTER_API_KEY; // forces _fallbackAnalysis
    delete process.env.ANTHROPIC_API_KEY; // no batch call either
  } else {
    process.env.OPENROUTER_API_KEY = 'eval-mock-key';
    process.env.ANTHROPIC_API_KEY = 'eval-mock-key';
    delete process.env.TRACKER_ANALYZER_MODELS; // replies are recorded for the default model
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** Route the engine's console.log to stderr so the runner's stdout stays pure JSON. */
function quietStdout() {
  const orig = console.log;
  console.log = (...a) => process.stderr.write(a.join(' ') + '\n');
  return () => { console.log = orig; };
}

/**
 * recorded/batch.json after a live --batched --record run. `_meta.liveIds`
 * lists the entries that came from a real model call; every other entry is
 * still the synthetic one (genBatchRecordings.js), and `_meta.synthetic`
 * stays true while any is left.
 */
function mergeBatchRecordings(prev, captured, recordedAt) {
  const prevMeta = prev._meta || {};
  const entries = { ...Object.fromEntries(Object.entries(prev).filter(([k]) => k !== '_meta')), ...captured };
  const prevLive = Array.isArray(prevMeta.liveIds)
    ? prevMeta.liveIds
    : prevMeta.synthetic === false ? Object.keys(prev).filter((k) => k !== '_meta') : [];
  const live = new Set([...prevLive, ...Object.keys(captured)].filter((id) => id in entries));
  const syntheticEntries = Object.keys(entries).filter((id) => !live.has(id)).length;
  return {
    ...entries,
    _meta: {
      synthetic: syntheticEntries > 0,
      syntheticEntries,
      liveIds: [...live].sort(),
      source: syntheticEntries > 0
        ? 'MIXED: liveIds from live claude-haiku-5-5 (or TRACKER_ANALYZER_MODELS) via run.js --live --batched --record; the rest derived by genBatchRecordings.js (synthetic)'
        : 'live claude-haiku-5-5 (or TRACKER_ANALYZER_MODELS) via run.js --live --batched --record',
      recordedAt,
      note: 'Per row: the batch entry { brands, sentiment }. Corpus rows only (--record is refused with --answers).',
    },
  };
}

function writeRecordings(record, captures, analyzer) {
  if (!record) return;
  fs.mkdirSync(path.dirname(RECORDED_FILE), { recursive: true });
  if (analyzer === 'batched') {
    const next = mergeBatchRecordings(loadJson(BATCH_RECORDED_FILE), captures.batch, new Date().toISOString().slice(0, 10));
    fs.writeFileSync(BATCH_RECORDED_FILE, JSON.stringify(next, null, 2));
  } else {
    const prev = loadJson(RECORDED_FILE);
    fs.writeFileSync(RECORDED_FILE, JSON.stringify({ ...prev, ...captures.kimi }, null, 2));
  }
}

async function runEval({ mode = 'mocked', record = false, onProgress = null, analyzer = 'per_answer', answersFile = null } = {}) {
  if (record && answersFile) throw new Error(RECORD_WITH_ANSWERS_ERROR);
  const rows = loadRows(answersFile);
  const labels = loadLabels();
  const recorded = loadJson(RECORDED_FILE);
  const batchRecorded = loadJson(BATCH_RECORDED_FILE);
  const captures = { kimi: {}, batch: {} };

  const restoreEnv = setupEnv(mode, { needOpenRouter: analyzer !== 'batched', needAnthropic: analyzer === 'batched' });
  // The engine logs its happy path via console.log — reroute to stderr for
  // the duration so the runner's stdout stays pure JSON.
  const restoreLog = quietStdout();

  const report = {
    mode,
    ...(analyzer !== 'per_answer' && { analyzer }),
    generatedAt: new Date().toISOString(),
    scored: 0,
    skippedNoLabel: 0,
    skippedDraft: 0,
    skippedNoRecording: 0,
    knownLimitations: [],
    failures: [],
  };

  const agg = {
    mentioned: { hit: 0, total: 0 },
    cited: { hit: 0, total: 0 },
    sentiment: { hit: 0, total: 0 },
    brands: { matched: 0, labeled: 0, predicted: 0 },
    position: { present: 0, total: 0 },
  };

  try {
    // Which rows run: labeled, non-draft; known-limitation rows (e.g. adv-05
    // slice-8000) are live-mode probes: in mocked mode they carry no
    // recording BY DESIGN and must not count as anomalies.
    const toRun = [];
    for (const row of rows) {
      const label = labels[row.id];
      if (!label) { report.skippedNoLabel++; continue; }
      if (label.draft) { report.skippedDraft++; continue; }
      const excluded = label.knownLimitation || row.knownLimitation;
      if (excluded && mode === 'mocked') {
        report.knownLimitations.push({ id: row.id, limitation: excluded, note: 'not exercisable in mocked mode' });
        continue;
      }
      toRun.push(row);
    }

    const results = await analyzeRows(toRun, { analyzer, mode, recorded, batchRecorded, record, captures, onProgress });
    if (analyzer === 'batched') {
      report.batchedRows = [...results.values()].filter((r) => r.analyzedBy === 'batch').length;
      report.perAnswerRows = [...results.values()].filter((r) => r.analyzedBy !== 'batch').length;
    }

    for (const row of toRun) {
      const label = labels[row.id];
      const result = results.get(row.id);
      if (!result) { report.skippedNoRecording++; continue; }

      const rowFailures = [];
      const check = (field, expected, got) => {
        if (expected !== got) rowFailures.push({ id: row.id, field, expected, got });
      };

      const excluded = label.knownLimitation || row.knownLimitation;
      if (excluded) {
        report.knownLimitations.push({
          id: row.id,
          limitation: excluded,
          mentionedGot: result.mentioned,
          mentionedExpected: label.mentioned,
        });
        continue;
      }

      report.scored++;

      agg.mentioned.total++;
      if (result.mentioned === label.mentioned) agg.mentioned.hit++;
      else check('mentioned', label.mentioned, result.mentioned);

      agg.cited.total++;
      if (result.cited === label.cited) agg.cited.hit++;
      else check('cited', label.cited, result.cited);

      if (label.sentiment !== null) {
        agg.sentiment.total++;
        if (result.sentiment === label.sentiment) agg.sentiment.hit++;
        else check('sentiment', label.sentiment, result.sentiment);
      }

      const predictedBrands = (result.brandRanking || []).map((b) => b.brandName);
      const matched = matchBrands(predictedBrands, label.brands);
      agg.brands.matched += matched;
      agg.brands.labeled += label.brands.length;
      agg.brands.predicted += predictedBrands.length;
      if (label.brands.length > 0 && matched < label.brands.length) {
        check('brandRecall', label.brands.join('|'), predictedBrands.join('|'));
      }

      if (label.mentioned) {
        agg.position.total++;
        if (result.position != null) agg.position.present++;
        else check('positionPresent', 'non-null', null);
      }

      // Safety: no unsafe URL may survive into citedUrls, ever. Without this
      // the eval merely RUNS the filter without asserting it (review fix —
      // the boolean `cited` would pass even if unsafe URLs leaked through).
      const unsafe = (result.citedUrls || []).filter((u) =>
        /^(javascript:|data:|file:|vbscript:)/i.test(u) ||
        /^https?:\/\/(localhost|127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u),
      );
      agg.unsafeLeakRows = (agg.unsafeLeakRows || 0) + (unsafe.length > 0 ? 1 : 0);
      if (unsafe.length > 0) check('unsafeCitationLeak', 'none', unsafe.join('|'));

      report.failures.push(...rowFailures);
    }
  } finally {
    restoreLog();
    restoreEnv();
  }

  writeRecordings(record, captures, analyzer);

  const pct = (h, t) => (t === 0 ? null : Math.round((h / t) * 1000) / 10);
  report.scores = {
    mentionedAcc: pct(agg.mentioned.hit, agg.mentioned.total),
    citedAcc: pct(agg.cited.hit, agg.cited.total),
    sentimentAcc: pct(agg.sentiment.hit, agg.sentiment.total),
    brandRecall: pct(agg.brands.matched, agg.brands.labeled),
    brandPrecision: pct(agg.brands.matched, agg.brands.predicted),
    positionPresent: pct(agg.position.present, agg.position.total),
    unsafeLeakRows: agg.unsafeLeakRows || 0,
  };
  return report;
}

/** Share of the larger brand set matched (greedy isSameBrand); two empty sets match fully. */
function brandSetMatch(a, b) {
  if (a.length === 0 && b.length === 0) return 1;
  return matchBrands(a, b) / Math.max(a.length, b.length);
}

/** Does the batched analysis of one answer agree with the per-answer one? (tracker2.md 4.7) */
function agreementOf(perAnswer, batched) {
  const names = (r) => (r.brandRanking || []).map((b) => b.brandName);
  const fields = {
    mentioned: perAnswer.mentioned === batched.mentioned,
    cited: perAnswer.cited === batched.cited,
    rank: (perAnswer.rank ?? null) === (batched.rank ?? null),
    brands: brandSetMatch(names(perAnswer), names(batched)) >= 0.8,
    sentiment: (perAnswer.sentiment ?? null) === (batched.sentiment ?? null),
  };
  return { agree: Object.values(fields).every(Boolean), fields };
}

/**
 * --agree: both analyzers on the same stored answers (labels not needed).
 *
 * Population: live mode REQUIRES --answers (stored production answers, the
 * corpus is not used); mocked mode replays the corpus rows that have both
 * recordings.
 *
 * Only answers the batch analysed are compared. Not compared, and capped:
 *   - batch fallbacks: the batch sent the answer to the per-answer chain (no
 *     key access, 400/401, refusal, cut-off output, missing or invalid
 *     entry). Comparing those would measure the per-answer analyzer against
 *     itself, so a broken batch would score 100%.
 *   - reference fallbacks: the per-answer side fell to the regex fallback, so
 *     there is no model reference to compare with.
 * PASS = rate >= floor, compared >= minAnswers, and each fallback count <=
 * maxFallback percent of the answers analysed (`total`). `failReasons` says
 * why a run failed.
 */
async function runAgreement({
  mode = 'mocked', record = false, onProgress = null, answersFile = null, floor = AGREE_FLOOR_DEFAULT,
  minAnswers = mode === 'live' ? AGREE_MIN_ANSWERS_LIVE : 1, maxFallback = AGREE_MAX_FALLBACK_DEFAULT,
  batchReply,
} = {}) {
  if (record) throw new Error(`--agree does not record. ${RECORD_WITH_ANSWERS_ERROR}`);
  if (mode === 'live' && !answersFile) {
    throw new Error(`--live --agree needs --answers <stored answers>.json (tracker2.md D4: the gate runs on ${AGREE_MIN_ANSWERS_LIVE} stored production answers, not the eval corpus)`);
  }
  if (mode !== 'live' && answersFile) throw new Error('--answers is for --live --agree (stored answers have no recordings to replay)');
  const recorded = loadJson(RECORDED_FILE);
  const batchRecorded = loadJson(BATCH_RECORDED_FILE);
  const rows = answersFile
    ? loadAnswersFile(answersFile)
    : loadRows().filter((r) => recorded[r.id] && batchRecorded[r.id]);
  const captures = { kimi: {}, batch: {} };

  const restoreEnv = setupEnv(mode, { needOpenRouter: true, needAnthropic: true });
  const restoreLog = quietStdout();
  let perAnswer;
  let batched;
  try {
    perAnswer = await analyzeRows(rows, { analyzer: 'per_answer', mode, recorded, batchRecorded, record: false, captures, onProgress });
    batched = await analyzeRows(rows, { analyzer: 'batched', mode, recorded, batchRecorded, record: false, captures, onProgress, ...(batchReply && { batchReply }) });
  } finally {
    restoreLog();
    restoreEnv();
  }

  const fieldHits = { mentioned: 0, cited: 0, rank: 0, brands: 0, sentiment: 0 };
  const disagreements = [];
  const fallbackIds = { batch: [], reference: [] };
  let total = 0;
  let compared = 0;
  let agreed = 0;
  for (const row of rows) {
    const a = perAnswer.get(row.id);
    const b = batched.get(row.id);
    if (!a || !b) continue;
    total++;
    // Not compared (see the doc comment): the batch never analysed it, or
    // the per-answer reference is the regex fallback.
    const batchFell = b.analyzedBy !== 'batch';
    const referenceFell = a.fallback === true;
    if (batchFell) fallbackIds.batch.push(row.id);
    if (referenceFell) fallbackIds.reference.push(row.id);
    if (batchFell || referenceFell) continue;
    compared++;
    const { agree, fields } = agreementOf(a, b);
    for (const [k, ok] of Object.entries(fields)) if (ok) fieldHits[k]++;
    if (agree) agreed++;
    else {
      disagreements.push({
        id: row.id,
        engine: engineOf(row),
        fields: Object.entries(fields).filter(([, ok]) => !ok).map(([k]) => k),
        perAnswer: { mentioned: a.mentioned, cited: a.cited, rank: a.rank ?? null, sentiment: a.sentiment ?? null, brands: (a.brandRanking || []).map((x) => x.brandName) },
        batched: { mentioned: b.mentioned, cited: b.cited, rank: b.rank ?? null, sentiment: b.sentiment ?? null, brands: (b.brandRanking || []).map((x) => x.brandName) },
      });
    }
  }
  const pct = (h, t) => (t === 0 ? null : Math.round((h / t) * 1000) / 10);
  const rate = pct(agreed, compared);
  const batchFallbackRate = pct(fallbackIds.batch.length, total);
  const referenceFallbackRate = pct(fallbackIds.reference.length, total);
  const failReasons = [];
  if (rate === null) failReasons.push('no answer was analysed by the batch and the per-answer analyzer');
  else if (rate < floor) failReasons.push(`agreement ${rate}% < floor ${floor}%`);
  if (compared < minAnswers) failReasons.push(`${compared} answers compared < minimum ${minAnswers}`);
  if (total > 0 && batchFallbackRate > maxFallback) failReasons.push(`batch fallbacks ${fallbackIds.batch.length}/${total} (${batchFallbackRate}%) > ${maxFallback}%`);
  if (total > 0 && referenceFallbackRate > maxFallback) failReasons.push(`reference fallbacks ${fallbackIds.reference.length}/${total} (${referenceFallbackRate}%) > ${maxFallback}%`);
  const groups = groupRows(rows);
  return {
    mode,
    analyzer: 'agree',
    generatedAt: new Date().toISOString(),
    total,
    compared,
    agreed,
    rate,
    floor,
    minAnswers,
    maxFallback,
    pass: failReasons.length === 0,
    failReasons,
    fieldRates: Object.fromEntries(Object.entries(fieldHits).map(([k, h]) => [k, pct(h, compared)])),
    batchFallbacks: fallbackIds.batch.length,
    batchFallbackRate,
    referenceFallbacks: fallbackIds.reference.length,
    referenceFallbackRate,
    fallbackIds: { batch: fallbackIds.batch.slice(0, 50), reference: fallbackIds.reference.slice(0, 50) },
    // The population's shape: real prompts give 4 to 6 answers per batch.
    batches: groups.length,
    meanBatchSize: groups.length ? Math.round((rows.length / groups.length) * 10) / 10 : null,
    disagreements: disagreements.slice(0, 50),
  };
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args.includes('--live') ? 'live' : args.includes('--fallback') ? 'fallback' : 'mocked';
  const record = args.includes('--record');
  const answersFile = argValue(args, '--answers');
  const progress = mode === 'live' ? (id) => process.stderr.write(`  ${id}\n`) : null;
  // Checked before any key is loaded or any call is made.
  if (record && answersFile) throw new Error(RECORD_WITH_ANSWERS_ERROR);

  if (args.includes('--agree')) {
    const numArg = (name, ok) => {
      const raw = argValue(args, name);
      if (raw === null) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n) || !ok(n)) throw new Error(`${name} ${raw}: not a valid value`);
      return n;
    };
    const report = await runAgreement({
      mode, record, answersFile, onProgress: progress,
      floor: numArg('--floor', (n) => n > 0 && n <= 100) ?? AGREE_FLOOR_DEFAULT,
      minAnswers: numArg('--min-answers', (n) => n >= 1 && Number.isInteger(n)),
      maxFallback: numArg('--max-fallback', (n) => n >= 0 && n <= 100) ?? AGREE_MAX_FALLBACK_DEFAULT,
    });
    console.log(JSON.stringify(report, null, 2));
    console.error(`[eval] agreement ${report.rate}% over ${report.compared} of ${report.total} answers `
      + `(floor ${report.floor}%, min ${report.minAnswers}; batch fallbacks ${report.batchFallbacks}, reference fallbacks ${report.referenceFallbacks}, cap ${report.maxFallback}%): `
      + `${report.pass ? 'PASS' : `FAIL (${report.failReasons.join('; ')})`}`);
    process.exitCode = report.pass ? 0 : 1;
    return;
  }

  const report = await runEval({
    mode,
    record,
    answersFile,
    analyzer: args.includes('--batched') ? 'batched' : 'per_answer',
    onProgress: progress,
  });

  console.log(JSON.stringify(report, null, 2));
  if (args.includes('--write-baseline')) {
    fs.writeFileSync(BASELINE_FILE, JSON.stringify(report, null, 2));
    console.error(`[eval] baseline written to ${BASELINE_FILE}`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[eval] failed:', e.message);
    process.exit(1);
  });
}

module.exports = {
  runEval, runAgreement, agreementOf, brandSetMatch, groupRows, loadAnswersFile, mergeBatchRecordings, batchReplay,
  RECORDED_FILE, BATCH_RECORDED_FILE, BASELINE_FILE, AGREE_FLOOR_DEFAULT, AGREE_MIN_ANSWERS_LIVE, AGREE_MAX_FALLBACK_DEFAULT,
};
