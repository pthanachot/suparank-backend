/**
 * Tracker 2.0 (T4 step 6): SYNTHETIC batch-analyzer recordings, derived from
 * recorded/kimi.json (no billed call was made to build them).
 *
 * recorded/batch.json holds, per eval row, the entry the batched analyzer
 * returns for that answer: { brands: [{ name, mentions }], sentiment }. Here
 * each entry is the recorded per-answer Kimi output converted to the batch
 * schema (citationUrls dropped: the batch computes cited URLs in code;
 * repeated brand strings folded into mention counts). Replaying it makes
 * `run.js --batched` and `run.js --agree` a PIPELINE check of the batch path
 * (prompt blocks, id lookup, per-entry validation, deterministic citations,
 * per-answer fallback merge), not a model-quality check.
 *
 * Replace with real outputs by the owner's billed run:
 *   node tests/aiTracker/eval/run.js --live --batched --record
 *
 * Usage: node tests/aiTracker/eval/genBatchRecordings.js
 */

const fs = require('fs');
const path = require('path');

const EVAL_DIR = __dirname;
const KIMI = path.join(EVAL_DIR, 'recorded/kimi.json');
const OUT = path.join(EVAL_DIR, 'recorded/batch.json');

const kimi = JSON.parse(fs.readFileSync(KIMI, 'utf8'));

/** The Kimi reply's JSON (fence stripped like parseAnalyzerOutput), or null. */
function kimiJson(body) {
  const text = String(body?.choices?.[0]?.message?.content || '');
  const fence = text.match(/```(?:json)?\s*\n([\s\S]*?)(?:\n```|$)/i);
  try {
    return JSON.parse(fence ? fence[1].trim() : text.trim());
  } catch {
    return null;
  }
}

/** Per-answer brands (strings or {name, mentions}) as batch entries, in first-seen order. */
function toBatchBrands(brands) {
  const out = [];
  const list = Array.isArray(brands) ? brands : brands && typeof brands === 'object' ? Object.values(brands) : [];
  for (const b of list) {
    const name = typeof b === 'string' ? b : b && typeof b.name === 'string' ? b.name : null;
    if (!name || !name.trim()) continue;
    const n = typeof b === 'object' && Number.isFinite(Number(b.mentions)) ? Math.max(1, Math.round(Number(b.mentions))) : 1;
    const same = out.find((x) => x.name === name);
    if (same) same.mentions += n;
    else out.push({ name, mentions: n });
  }
  return out;
}

const out = {
  _meta: {
    synthetic: true,
    source: 'derived from recorded/kimi.json by genBatchRecordings.js (no model call)',
    note: 'Pipeline check only. Replace via run.js --live --batched --record (billed, owner).',
  },
};
let n = 0;
for (const [id, body] of Object.entries(kimi)) {
  if (id.startsWith('_')) continue;
  const parsed = kimiJson(body);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
  const s = parsed.sentiment;
  out[id] = {
    brands: toBatchBrands(parsed.brands),
    sentiment: s && typeof s === 'object' && typeof s.label === 'string'
      ? { label: s.label, score: Number.isFinite(Number(s.score)) ? Math.round(Number(s.score)) : 50 }
      : null,
  };
  n++;
}

fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify({ entries: n, out: OUT }));
