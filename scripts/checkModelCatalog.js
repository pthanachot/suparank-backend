#!/usr/bin/env node
'use strict';

/**
 * checkModelCatalog — a free check that every OpenRouter model id we route to
 * is still served, and is not about to be retired.
 *
 * Why: in Dec 2026 four default ids (google/gemini-2.5-flash, -2.5-pro,
 * moonshotai/kimi-k2-0905, xiaomi/mimo-v2.5) silently dropped off OpenRouter
 * and paid writing/analysis failed with 404 "No endpoints found". This script
 * would have flagged each of them in advance (SPEC M7).
 *
 * What it checks:
 *  - every `provider: 'openrouter'` id in src/config/modelRegistry.js that is
 *    not marked `retired: true` (historical rows keep their price there);
 *  - optionally, every model the writing engine can route to: roles, presets
 *    and modelFallbacks of its models.json (modelPricing is prices only and
 *    is not checked);
 * against the public, unauthenticated catalogue GET
 * https://openrouter.ai/api/v1/models (no key, no billing).
 *
 * An id FAILS when it is missing from the catalogue, or its
 * `expiration_date` is within --days (default 60) or already past.
 *
 * Usage:
 *   node scripts/checkModelCatalog.js
 *   node scripts/checkModelCatalog.js --models-json ../writing-engine/models.json
 *   node scripts/checkModelCatalog.js ../writing-engine/models.json --days 45 --json
 *   node scripts/checkModelCatalog.js --models-json-optional ../writing-engine/models.json
 *
 * --models-json fails (exit 2) when the file is missing, so a typo never
 * passes silently. --models-json-optional (what `npm run check:models`
 * uses) checks the file when it exists and otherwise warns on stderr and
 * checks the registry only: a backend-only CI checkout has no sibling
 * writing-engine folder. Run the writing-engine half from a checkout that
 * has both repos, or from the writing engine's own CI.
 *
 * Exit code: 0 all good, 1 an id is missing or expiring, 2 the check could
 * not run (network or parse error, bad arguments).
 */

const fs = require('node:fs');
const path = require('node:path');

const CATALOG_URL = 'https://openrouter.ai/api/v1/models';
const DEFAULT_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

/** OpenRouter ids from the registry (live entries only), as {id, sources}. */
function registryIds(models) {
  const out = [];
  for (const [id, m] of Object.entries(models || {})) {
    if (!m || m.provider !== 'openrouter' || m.retired) continue;
    out.push({ id, sources: ['modelRegistry'] });
  }
  return out;
}

/**
 * Every model the writing engine can route to, from a parsed models.json:
 * base roles, every preset role, and both sides of modelFallbacks.
 */
function modelsJsonIds(cfg) {
  const ids = new Set();
  for (const role of Object.values((cfg && cfg.models) || {})) {
    if (role && typeof role.model === 'string' && role.model) ids.add(role.model);
  }
  for (const preset of Object.values((cfg && cfg.presets) || {})) {
    for (const [role, model] of Object.entries(preset || {})) {
      if (!role.startsWith('$') && typeof model === 'string' && model) ids.add(model);
    }
  }
  for (const [primary, list] of Object.entries((cfg && cfg.modelFallbacks) || {})) {
    if (primary.startsWith('$')) continue;
    ids.add(primary);
    for (const m of Array.isArray(list) ? list : []) if (typeof m === 'string' && m) ids.add(m);
  }
  return [...ids].map((id) => ({ id, sources: ['writing-engine/models.json'] }));
}

/** Merge id lists, keeping every source an id came from. Sorted by id. */
function mergeIds(...lists) {
  const byId = new Map();
  for (const list of lists) {
    for (const { id, sources } of list || []) {
      const key = String(id).trim();
      if (!key) continue;
      const entry = byId.get(key) || { id: key, sources: [] };
      for (const s of sources || []) if (!entry.sources.includes(s)) entry.sources.push(s);
      byId.set(key, entry);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Map id -> catalogue entry from the /api/v1/models response body. */
function indexCatalog(body) {
  const data = body && Array.isArray(body.data) ? body.data : null;
  if (!data) throw new Error('catalogue response has no data[] array');
  const byId = new Map();
  for (const m of data) {
    if (m && typeof m.id === 'string') byId.set(m.id, m);
  }
  return byId;
}

/** Days from `now` to an ISO date (YYYY-MM-DD or full ISO), or null. */
function daysUntil(dateStr, now) {
  if (!dateStr) return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? `${dateStr}T00:00:00Z` : dateStr);
  if (!Number.isFinite(t)) return null;
  return Math.floor((t - now.getTime()) / DAY_MS);
}

/**
 * Check ids against the indexed catalogue.
 * @returns {{ missing: object[], expiring: object[], ok: object[] }}
 */
function checkIds(ids, catalog, { now = new Date(), days = DEFAULT_DAYS } = {}) {
  const missing = [];
  const expiring = [];
  const ok = [];
  for (const entry of ids) {
    const m = catalog.get(entry.id);
    if (!m) {
      missing.push(entry);
      continue;
    }
    const left = daysUntil(m.expiration_date, now);
    if (left != null && left <= days) {
      expiring.push({ ...entry, expirationDate: m.expiration_date, daysLeft: left });
    } else {
      ok.push({ ...entry, expirationDate: m.expiration_date || null });
    }
  }
  return { missing, expiring, ok };
}

/** Human-readable report lines. */
function formatReport(result, { days = DEFAULT_DAYS } = {}) {
  const lines = [];
  const total = result.missing.length + result.expiring.length + result.ok.length;
  lines.push(`OpenRouter catalogue check: ${total} id(s), window ${days} days`);
  for (const m of result.missing) {
    lines.push(`  MISSING   ${m.id}  (not in ${CATALOG_URL}; used by ${m.sources.join(', ')})`);
  }
  for (const m of result.expiring) {
    const when = m.daysLeft < 0 ? `expired ${-m.daysLeft} day(s) ago` : `expires in ${m.daysLeft} day(s)`;
    lines.push(`  EXPIRING  ${m.id}  ${m.expirationDate}, ${when} (used by ${m.sources.join(', ')})`);
  }
  for (const m of result.ok) {
    const note = m.expirationDate ? `  (expiration_date ${m.expirationDate})` : '';
    lines.push(`  ok        ${m.id}${note}`);
  }
  const bad = result.missing.length + result.expiring.length;
  lines.push(bad ? `FAIL: ${bad} id(s) need a successor.` : 'PASS: every id is served.');
  return lines.join('\n');
}

/** 0 when nothing is missing or expiring, else 1. */
function exitCodeFor(result) {
  return result.missing.length || result.expiring.length ? 1 : 0;
}

function parseArgs(argv) {
  const opts = { modelsJson: null, days: DEFAULT_DAYS, json: false, url: CATALOG_URL };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--models-json') opts.modelsJson = argv[++i];
    else if (a === '--models-json-optional') {
      opts.modelsJson = argv[++i];
      opts.modelsJsonOptional = true;
    } else if (a === '--days') opts.days = Number(argv[++i]);
    else if (a === '--json') opts.json = true;
    else if (a === '--url') opts.url = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (!a.startsWith('--') && !opts.modelsJson) opts.modelsJson = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(opts.days) || opts.days < 0) throw new Error('--days must be a number >= 0');
  if (opts.modelsJson === undefined) throw new Error('--models-json needs a path');
  return opts;
}

async function fetchCatalog(url = CATALOG_URL, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
  return indexCatalog(await res.json());
}

async function main(argv, {
  fetchImpl = globalThis.fetch, now = new Date(), log = console.log, warn = console.error, models,
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    log(`checkModelCatalog: ${e.message}`);
    return 2;
  }
  if (opts.help) {
    log('Usage: node scripts/checkModelCatalog.js [--models-json <path> | --models-json-optional <path>] [--days 60] [--json]');
    return 0;
  }
  try {
    const registry = models || require('../src/config/modelRegistry').MODELS;
    const lists = [registryIds(registry)];
    if (opts.modelsJson) {
      const file = path.resolve(opts.modelsJson);
      if (opts.modelsJsonOptional && !fs.existsSync(file)) {
        // Backend-only checkout (CI): warn, check the registry half only.
        warn(`checkModelCatalog: WARNING ${file} not found; writing-engine models are NOT checked (registry only)`);
      } else {
        lists.push(modelsJsonIds(JSON.parse(fs.readFileSync(file, 'utf8'))));
      }
    }
    const ids = mergeIds(...lists);
    const catalog = await fetchCatalog(opts.url, fetchImpl);
    const result = checkIds(ids, catalog, { now, days: opts.days });
    log(opts.json ? JSON.stringify({ days: opts.days, ...result }, null, 2) : formatReport(result, opts));
    return exitCodeFor(result);
  } catch (e) {
    log(`checkModelCatalog: could not run: ${e.message}`);
    return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = {
  CATALOG_URL,
  DEFAULT_DAYS,
  registryIds,
  modelsJsonIds,
  mergeIds,
  indexCatalog,
  daysUntil,
  checkIds,
  formatReport,
  exitCodeFor,
  parseArgs,
  fetchCatalog,
  main,
};
