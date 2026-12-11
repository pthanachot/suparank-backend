/**
 * Version checks for the provider monitor (pub/SPEC.md D7, D17.1).
 *
 *   WordPress  latest core release (version-check 1.7 offers) vs the version
 *              our code is verified on (major.minor compare).
 *   Shopify    the pinned version's support window (watch under 90 days,
 *              action_required under 30 or past the end) and, through one
 *              healthy connection, publicApiVersions (supported false or
 *              missing = action_required).
 *   HubSpot    the pinned date version's 18 month window, same thresholds,
 *              and the Files API version's own window (image uploads).
 *   Webflow    a stable hash of only the OpenAPI operations we call; a change
 *              against the stored hash names the paths that changed. The
 *              endpoints the spec does not list (single item updates) are
 *              watched through a hash of their doc pages (checkDocPages).
 *   Wix        changelog only (no version endpoint exists).
 *
 * Every check returns reasons as { id, severity, title, detail, url }.
 * Reason ids that depend on a state (window watch vs action_required) carry
 * it in the id, so an escalation is a new reason and alerts again.
 * Nothing here throws.
 */

const crypto = require('crypto');
const { SHOPIFY_SUPPORT_ENDS } = require('./providerWatch');

const DAY_MS = 24 * 60 * 60 * 1000;
const WATCH_DAYS = 90;
const ACTION_DAYS = 30;
const HUBSPOT_SUPPORT_MONTHS = 18;
const SPEC_MAX_BYTES = 8 * 1024 * 1024; // the Webflow v2 spec is about 3.4 MB
const VERSION_MAX_BYTES = 512 * 1024;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function fmtDate(d) {
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return 'an unknown date';
  return `${MONTHS[x.getUTCMonth()]} ${x.getUTCDate()}, ${x.getUTCFullYear()}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// ─── WordPress ─────────────────────────────────────────────────────────────

/** [major, minor] from '7.2' or '7.2.1', or null. */
function majorMinor(v) {
  const m = /^(\d{1,3})\.(\d{1,3})(?:\.\d{1,4})?$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** -1, 0 or 1 comparing major.minor only; null when either is not a version. */
function compareMajorMinor(a, b) {
  const x = majorMinor(a);
  const y = majorMinor(b);
  if (!x || !y) return null;
  if (x[0] !== y[0]) return x[0] < y[0] ? -1 : 1;
  if (x[1] !== y[1]) return x[1] < y[1] ? -1 : 1;
  return 0;
}

/** The higher of two versions (major.minor); either may be empty. */
function higherVersion(a, b) {
  if (!majorMinor(a)) return majorMinor(b) ? b : (a || b || null);
  if (!majorMinor(b)) return a;
  return compareMajorMinor(a, b) >= 0 ? a : b;
}

/** The latest stable release from a version-check 1.7 body, or null. */
function parseWpVersionCheck(json) {
  const offers = json && Array.isArray(json.offers) ? json.offers : null;
  if (!offers || !offers.length) return null;
  // offers[0] is the newest release; 'upgrade' is the stable offer.
  const best = offers.find((o) => o && o.response === 'upgrade' && majorMinor(o.current)) || offers.find((o) => o && majorMinor(o.current));
  return best ? String(best.current) : null;
}

function wpReleaseReasonId(version) {
  const mm = majorMinor(version);
  return mm ? `wp.release.${mm[0]}_${mm[1]}` : null;
}

/**
 * The release notes page of a WordPress major.minor, from a template with
 * {major} and {minor} (providerWatch WATCH.wordpress.releaseNotesTemplate,
 * for example .../wordpress-version/version-7-2/). Null without a template.
 */
function wpReleaseNotesUrl(version, template) {
  const mm = majorMinor(version);
  if (!mm || !template) return null;
  return String(template).replace('{major}', String(mm[0])).replace('{minor}', String(mm[1]));
}

/**
 * Latest WordPress vs `verified`. Returns { ok, latest, reasons }.
 * `fetcher(url, { json: true })`. The reason links to the release notes of
 * that version (`releaseNotesTemplate`), else to the releases list.
 */
async function checkWordPress({ url, verified, releasesUrl, releaseNotesTemplate, fetcher }) {
  let latest = null;
  try {
    const res = await fetcher(url, { maxBytes: VERSION_MAX_BYTES, accept: 'application/json', json: true });
    latest = res && res.ok ? parseWpVersionCheck(res.json) : null;
  } catch {
    latest = null;
  }
  if (!latest) {
    return {
      ok: false,
      latest: null,
      reasons: [{ id: 'check.version', severity: 'info', title: 'We could not read the latest WordPress version.', detail: 'The check runs again tomorrow.', url: null }],
    };
  }
  const cmp = compareMajorMinor(latest, verified);
  if (cmp === 1) {
    const mm = majorMinor(latest).join('.');
    const tested = majorMinor(verified) ? majorMinor(verified).join('.') : verified;
    return {
      ok: true,
      latest,
      reasons: [{
        id: wpReleaseReasonId(latest),
        severity: 'watch',
        title: `WordPress ${mm} is out. We tested up to ${tested}.`,
        detail: `Publish a test post to a WordPress ${mm} site. If it works, mark ${mm} as verified.`,
        url: wpReleaseNotesUrl(latest, releaseNotesTemplate) || releasesUrl || null,
      }],
    };
  }
  return { ok: true, latest, reasons: [] };
}

// ─── support windows (Shopify, HubSpot) ───────────────────────────────────

function parseYearMonth(v) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(v || '').trim());
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year: Number(m[1]), month };
}

/** When Shopify stops answering `version` (accessible until), or null. */
function shopifySupportEnd(version) {
  if (SHOPIFY_SUPPORT_ENDS[version]) return new Date(SHOPIFY_SUPPORT_ENDS[version]);
  const ym = parseYearMonth(version);
  if (!ym) return null;
  // Rule from the versioning table: (YYYY+1)-MM-16 15:00 UTC.
  return new Date(Date.UTC(ym.year + 1, ym.month - 1, 16, 15, 0, 0));
}

/**
 * When HubSpot support for date version `version` ends: 18 months after GA,
 * read as the first day of that month (HubSpot gives only the month), or
 * the adapter's `supportedUntil` ('YYYY-MM') when present.
 */
function hubspotSupportEnd(version, supportedUntil) {
  const until = parseYearMonth(supportedUntil);
  if (until) return new Date(Date.UTC(until.year, until.month - 1, 1));
  const ym = parseYearMonth(version);
  if (!ym) return null;
  return new Date(Date.UTC(ym.year, ym.month - 1 + HUBSPOT_SUPPORT_MONTHS, 1));
}

/**
 * A support window reason for `label` (e.g. 'Shopify API 2026-10').
 * `idBase` names the window, so two windows of one provider (HubSpot posts
 * and files) are separate reasons and alerts.
 * Returns { supportEndsAt, daysLeft, supported, reasons }.
 */
function windowCheck({ label, endsAt, now, upgradeHint, url, idBase = 'version.window' }) {
  if (!endsAt) return { supportEndsAt: null, daysLeft: null, supported: null, reasons: [] };
  const daysLeft = Math.floor((endsAt.getTime() - now) / DAY_MS);
  const when = fmtDate(endsAt);
  if (daysLeft < 0) {
    return {
      supportEndsAt: endsAt, daysLeft, supported: false,
      reasons: [{ id: `${idBase}.action_required`, severity: 'action_required', title: `${label} is no longer supported.`, detail: `Support ended on ${when}. ${upgradeHint}`, url }],
    };
  }
  if (daysLeft < ACTION_DAYS) {
    return {
      supportEndsAt: endsAt, daysLeft, supported: true,
      reasons: [{ id: `${idBase}.action_required`, severity: 'action_required', title: `${label} support ends in ${plural(daysLeft, 'day', 'days')}.`, detail: `Support ends on ${when}. ${upgradeHint}`, url }],
    };
  }
  if (daysLeft < WATCH_DAYS) {
    return {
      supportEndsAt: endsAt, daysLeft, supported: true,
      reasons: [{ id: `${idBase}.watch`, severity: 'watch', title: `${label} support ends in ${plural(daysLeft, 'day', 'days')}.`, detail: `Support ends on ${when}. ${upgradeHint}`, url }],
    };
  }
  return { supportEndsAt: endsAt, daysLeft, supported: true, reasons: [] };
}

function checkShopifyWindow({ pinned, now, releaseNotesUrl }) {
  return windowCheck({
    label: `Shopify API ${pinned}`,
    endsAt: shopifySupportEnd(pinned),
    now,
    upgradeHint: 'Move the Shopify adapter to a newer API version before then.',
    url: releaseNotesUrl ? `${releaseNotesUrl}${pinned}` : null,
  });
}

const HUBSPOT_VERSIONING_URL = 'https://developers.hubspot.com/docs/developer-tooling/platform/versioning';

function checkHubspotWindow({ pinned, supportedUntil, now }) {
  return windowCheck({
    label: `HubSpot API ${pinned}`,
    endsAt: hubspotSupportEnd(pinned, supportedUntil),
    now,
    upgradeHint: 'Move the HubSpot adapter to a newer date version before then.',
    url: HUBSPOT_VERSIONING_URL,
  });
}

/**
 * The HubSpot Files API version (image uploads) has its own window: we pin
 * files 2026-03 (GA stable), which goes unsupported in September 2027 (18
 * months after GA, research provider-hubspot.md 1.1). Reason ids are
 * version.files_window.*, apart from the blog posts window.
 */
function checkHubspotFilesWindow({ filesVersion, supportedUntil = null, now }) {
  return windowCheck({
    label: `HubSpot Files API ${filesVersion}`,
    endsAt: hubspotSupportEnd(filesVersion, supportedUntil),
    now,
    upgradeHint: 'Move the HubSpot image upload to a newer Files API version before then.',
    url: HUBSPOT_VERSIONING_URL,
    idBase: 'version.files_window',
  });
}

/**
 * Shopify's own version list (publicApiVersions) vs `pinned`.
 * `list` = [{ handle, supported }] or null with `skipped` = a plain reason.
 * Returns { ok, latest, supported, reasons }.
 */
function checkShopifyLive({ pinned, list, skipped }) {
  if (!Array.isArray(list)) {
    return {
      ok: false, latest: null, supported: null,
      reasons: [{ id: 'version.live_check_skipped', severity: 'info', title: 'We did not read the live Shopify version list.', detail: skipped || 'No healthy Shopify connection was available.', url: null }],
    };
  }
  const stable = list.filter((v) => v && v.supported === true && parseYearMonth(v.handle)).map((v) => v.handle).sort();
  const latest = stable.length ? stable[stable.length - 1] : null;
  const mine = list.find((v) => v && v.handle === pinned);
  const reasons = [];
  if (!mine) {
    reasons.push({ id: 'version.missing', severity: 'action_required', title: `Shopify no longer lists API ${pinned}.`, detail: 'Shopify answers requests for it with an older or newer version. Move the Shopify adapter to a supported version.', url: null });
  } else if (mine.supported !== true) {
    reasons.push({ id: 'version.unsupported', severity: 'action_required', title: `Shopify says API ${pinned} is not supported.`, detail: 'Move the Shopify adapter to a supported version.', url: null });
  }
  if (latest && latest > pinned) {
    reasons.push({ id: `version.newer.${latest}`, severity: 'info', title: `Shopify API ${latest} is available.`, detail: `We use ${pinned}.`, url: null });
  }
  return { ok: true, latest, supported: mine ? mine.supported === true : false, reasons };
}

// ─── Webflow OpenAPI fingerprint ──────────────────────────────────────────

// Keys that change wording, not the contract.
const DOC_KEYS = new Set(['description', 'summary', 'example', 'examples', 'externalDocs', 'operationId', 'tags', 'title', 'x-codeSamples']);
const UNORDERED_ARRAYS = new Set(['required', 'enum', 'type']);
const MAX_DEPTH = 40;

function resolveRef(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let node = spec;
  for (const raw of ref.slice(2).split('/')) {
    const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!node || typeof node !== 'object' || !(part in node)) return undefined;
    node = node[part];
  }
  return node;
}

/** The node with $refs resolved, doc-only keys dropped and keys sorted. */
function normalizeNode(spec, node, seen = new Set(), depth = 0, parentKey = '') {
  if (depth > MAX_DEPTH) return '[deep]';
  if (Array.isArray(node)) {
    const arr = node.map((n) => normalizeNode(spec, n, seen, depth + 1));
    return UNORDERED_ARRAYS.has(parentKey) ? arr.map((x) => JSON.stringify(x)).sort().map((x) => JSON.parse(x)) : arr;
  }
  if (!node || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string') {
    if (seen.has(node.$ref)) return { $circular: node.$ref };
    const target = resolveRef(spec, node.$ref);
    if (target === undefined) return { $missing: node.$ref };
    const next = new Set(seen);
    next.add(node.$ref);
    return normalizeNode(spec, target, next, depth + 1, parentKey);
  }
  const out = {};
  for (const key of Object.keys(node).sort()) {
    if (DOC_KEYS.has(key) || key.startsWith('x-')) continue;
    out[key] = normalizeNode(spec, node[key], seen, depth + 1, key);
  }
  return out;
}

function sha(text, len) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, len);
}

/** 'POST /collections/{collection_id}/items/live' -> ['post', '/collections/{collection_id}/items/live']. */
function splitOp(op) {
  const m = /^([A-Za-z]+)\s+(\S+)/.exec(String(op || '').trim());
  return m ? [m[1].toLowerCase(), m[2]] : null;
}

/**
 * { all, ops: { 'GET /sites': '<16 hex>' | 'missing' } } for the operations
 * we call. Path-level parameters are part of each operation's hash.
 */
function specFingerprint(spec, ops) {
  const paths = (spec && typeof spec === 'object' && spec.paths) || {};
  const out = {};
  for (const op of [...new Set(ops)].sort()) {
    const parts = splitOp(op);
    if (!parts) continue;
    const [method, path] = parts;
    const item = paths[path];
    const operation = item && item[method];
    if (!operation) {
      out[op] = 'missing';
      continue;
    }
    const norm = normalizeNode(spec, { parameters: item.parameters || [], operation });
    out[op] = sha(JSON.stringify(norm), 16);
  }
  const all = sha(Object.keys(out).sort().map((k) => `${k}=${out[k]}`).join('\n'), 32);
  return { all, ops: out };
}

/**
 * The OLD storage: specHash holding JSON { v, all, ops } (rows written
 * before specHashes existed), or a bare hash. Parsed, or null.
 */
function parseStoredSpec(stored) {
  if (!stored || typeof stored !== 'string') return null;
  try {
    const p = JSON.parse(stored);
    if (p && typeof p.all === 'string') return { all: p.all, ops: p.ops && typeof p.ops === 'object' ? p.ops : {} };
  } catch { /* a bare hash */ }
  return { all: stored, ops: {} };
}

// specHashes keys are '<METHOD> <path>'. A Mongo field name may not hold a
// dot or start with '$', so both are percent-encoded (and '%' itself first,
// so decoding is exact).
function encodeSpecKey(op) {
  return String(op).replace(/%/g, '%25').replace(/\./g, '%2E').replace(/^\$/, '%24');
}
function decodeSpecKey(key) {
  return String(key).replace(/%2E/g, '.').replace(/%24/g, '$').replace(/%25/g, '%');
}

/** { op: hash } -> the object stored in PublishProviderStatus.specHashes. */
function encodeSpecHashes(ops) {
  const out = {};
  for (const [op, hash] of Object.entries(ops || {})) out[encodeSpecKey(op)] = String(hash);
  return out;
}

/**
 * The stored spec state of a PublishProviderStatus row as { all, ops } or
 * null: specHash (the overall hash) + specHashes (per operation). A row
 * from before specHashes keeps JSON in specHash; that is read once and the
 * next successful check stores the new shape.
 */
function readStoredSpec(specHash, specHashes) {
  const plainHash = typeof specHash === 'string' && specHash && !specHash.trim().startsWith('{');
  if (plainHash && specHashes && typeof specHashes === 'object' && !Array.isArray(specHashes)) {
    const ops = {};
    for (const [k, v] of Object.entries(specHashes)) if (typeof v === 'string') ops[decodeSpecKey(k)] = v;
    return { all: specHash, ops };
  }
  return parseStoredSpec(specHash);
}

/** The operations whose hash changed (only operations both runs know). */
function diffSpec(prev, next) {
  if (!prev || !next || prev.all === next.all) return [];
  const known = Object.keys(prev.ops || {});
  if (!known.length) return ['(the paths we use; no earlier per-path hashes)'];
  return known.filter((op) => op in next.ops && next.ops[op] !== prev.ops[op]).sort();
}

/**
 * Webflow spec check. `prevStored` / `prevHashes` are the row's specHash and
 * specHashes. Returns { ok, specHash (the overall hash), specHashes (per
 * operation, keys encoded for Mongo), changed, reasons }; when the spec
 * cannot be read, the stored values come back unchanged. The first run
 * stores a baseline and raises nothing.
 */
async function checkWebflowSpec({ url, ops, prevStored, prevHashes = null, fetcher }) {
  let spec = null;
  try {
    const res = await fetcher(url, { maxBytes: SPEC_MAX_BYTES, accept: 'application/json', json: true });
    spec = res && res.ok && res.json && typeof res.json === 'object' && res.json.paths ? res.json : null;
  } catch {
    spec = null;
  }
  if (!spec) {
    return {
      ok: false, specHash: prevStored || null, specHashes: prevHashes || null, changed: [],
      reasons: [{ id: 'check.spec', severity: 'info', title: 'We could not read the Webflow API spec.', detail: 'The check runs again tomorrow.', url: null }],
    };
  }
  const next = specFingerprint(spec, ops);
  const prev = readStoredSpec(prevStored, prevHashes);
  const changed = diffSpec(prev, next);
  const reasons = [];
  // A path we call that the spec once listed and no longer does.
  const gone = prev ? Object.keys(prev.ops || {}).filter((op) => prev.ops[op] !== 'missing' && next.ops[op] === 'missing') : [];
  if (changed.length) {
    reasons.push({
      id: `spec.changed.${next.all.slice(0, 10)}`,
      severity: 'watch',
      title: `The Webflow API spec changed for ${plural(changed.length, 'path', 'paths')} we use.`,
      detail: `${gone.length ? `No longer in the spec: ${gone.join(', ')}. ` : ''}Changed: ${changed.join(', ')}.`.slice(0, 1000),
      url: url || null,
    });
  }
  return { ok: true, specHash: next.all, specHashes: encodeSpecHashes(next.ops), changed, reasons };
}

// ─── doc pages of endpoints the spec does not list ────────────────────────

const DOC_MAX_BYTES = 1024 * 1024;
const DOC_CHANGED_PREFIX = 'spec.docs_changed.';

/** Doc page text as hashed: whitespace runs count as one space. */
function normalizeDocText(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

/** The page a person reads for a '.md' doc page address. */
function docPageLink(url) {
  return String(url || '').replace(/\.md$/i, '') || null;
}

/**
 * Doc pages of endpoints the API spec does not list (Webflow single item
 * updates, adapter listDocPages()). `pages` = [{ url (to fetch), defaultUrl
 * (the stored key) }], `prev` = the row's docPages [{ url, hash, checkedAt }].
 * The first read of a page stores its baseline and raises nothing; a later
 * read with another hash raises one 'watch' reason for the run. A page that
 * cannot be read keeps its stored hash. Returns { ok, note, failed,
 * changed, docPages, reasons }. Never throws.
 */
async function checkDocPages({ name = 'The provider', pages, prev, fetcher, now = Date.now() }) {
  const prevByUrl = new Map((Array.isArray(prev) ? prev : []).filter((p) => p && p.url).map((p) => [p.url, p]));
  const results = await Promise.all((Array.isArray(pages) ? pages : []).map(async (page) => {
    const old = prevByUrl.get(page.defaultUrl) || null;
    let text = '';
    try {
      const res = await fetcher(page.url, { maxBytes: DOC_MAX_BYTES, accept: 'text/markdown, text/plain;q=0.9, */*;q=0.5' });
      text = res && res.ok ? normalizeDocText(res.text) : '';
    } catch {
      text = '';
    }
    if (!text) {
      const kept = old ? { url: old.url, hash: old.hash || null, checkedAt: old.checkedAt || null } : null;
      return { page, ok: false, changed: false, entry: kept };
    }
    const hash = sha(text, 16);
    return { page, ok: true, changed: !!(old && old.hash && old.hash !== hash), entry: { url: page.defaultUrl, hash, checkedAt: new Date(now) } };
  }));
  const failed = results.filter((r) => !r.ok).map((r) => r.page.defaultUrl);
  const changed = results.filter((r) => r.changed).map((r) => r.entry);
  const reasons = [];
  if (changed.length) {
    reasons.push({
      id: `${DOC_CHANGED_PREFIX}${sha(changed.map((c) => `${c.url}=${c.hash}`).sort().join('|'), 10)}`,
      severity: 'watch',
      title: `The ${name} docs changed for ${plural(changed.length, 'endpoint', 'endpoints')} we call.`,
      detail: `These endpoints are not in the API spec, so we watch their doc pages. Check that our requests still match. Changed: ${changed.map((c) => docPageLink(c.url)).join(', ')}.`.slice(0, 1000),
      url: docPageLink(changed[0].url),
    });
  }
  if (failed.length) {
    reasons.push({
      id: 'check.docs',
      severity: 'info',
      title: `We could not read ${plural(failed.length, `${name} doc page`, `${name} doc pages`)}.`,
      detail: 'The check runs again tomorrow. Until then, changes on those pages are not seen.',
      url: null,
    });
  }
  return {
    ok: failed.length === 0,
    note: failed.length ? `Could not read ${failed.join(', ')}.` : null,
    failed,
    changed: changed.map((c) => c.url),
    docPages: results.map((r) => r.entry).filter(Boolean),
    reasons,
  };
}

module.exports = {
  checkWordPress,
  checkShopifyWindow,
  checkShopifyLive,
  checkHubspotWindow,
  checkHubspotFilesWindow,
  checkWebflowSpec,
  checkDocPages,
  normalizeDocText,
  wpReleaseNotesUrl,
  DOC_CHANGED_PREFIX,
  parseWpVersionCheck,
  compareMajorMinor,
  higherVersion,
  majorMinor,
  wpReleaseReasonId,
  shopifySupportEnd,
  hubspotSupportEnd,
  specFingerprint,
  parseStoredSpec,
  readStoredSpec,
  encodeSpecKey,
  decodeSpecKey,
  encodeSpecHashes,
  diffSpec,
  WATCH_DAYS,
  ACTION_DAYS,
  DAY_MS,
};
