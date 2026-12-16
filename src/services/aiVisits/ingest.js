/**
 * AI Visits: ingest processing (aiv/SPEC.md section 5). No HTTP here: the
 * controller (controllers/aiVisitsIngestController.js) authenticates, rate
 * limits and answers; this module validates the parsed body (zod), classifies
 * each hit, picks and verifies the IP and hands events to the aggregator.
 *
 * Two inputs that never mix (D5):
 *  - POST /collect (server trackers): AI BOT hits only. A User-Agent that is
 *    not a catalog bot is ignored, the SEO engine's probe is ignored, the
 *    install check is recorded as a check (never counted). A hit whose host
 *    is another public website (not the site, www, a subdomain or an extra
 *    host) is ignored.
 *  - POST /b (the visitor tag): AI REFERRAL visits only, counted when the
 *    page host belongs to the site and the referrer or utm_source is an AI
 *    assistant. utm_source=aiv-check is the tag's install check.
 *
 * Event time is server time; a bot hit's own ts is used only within 10
 * minutes of it, and an install check always takes server time. No IP address
 * is ever stored (verification happens here, in memory).
 */

const { z } = require('zod');
const catalog = require('./catalog');
const { normalizePath } = require('./paths');
const ipRanges = require('./ipRanges');
const aggregator = require('./aggregator');

const MAX_HITS = 100;
const TS_WINDOW_MS = 10 * 60 * 1000;
const COLLECT_SOURCES = Object.freeze(['wordpress', 'cloudflare', 'nextjs', 'node', 'php', 'api']);
const CHECK_NONCE_RE = /[?&]aiv_check=([A-Za-z0-9_-]{1,64})/;

/** Kill switch (D18): AI_VISITS_INGEST=off. */
function ingestEnabled() {
  return String(process.env.AI_VISITS_INGEST || '').trim().toLowerCase() !== 'off';
}

// ─── schemas ──────────────────────────────────────────────────────────────

const cut = (max) => (v) => (typeof v === 'string' ? v.slice(0, max) : null);
const optText = (max) => z.union([z.string(), z.null()]).optional().transform(cut(max));
// A field the tracker did not send stays undefined (it is not overwritten);
// null or '' clears it.
const metaValue = (max) => z
  .union([z.string(), z.number(), z.boolean(), z.null()])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    return v === null || v === '' ? null : String(v).slice(0, max);
  });

const hitSchema = z.object({
  ua: z.string().transform(cut(1024)),
  path: optText(4096),
  status: z.union([z.number(), z.string(), z.null()]).optional(),
  ip: optText(256),
  cfip: optText(256),
  // The whole chain is welcome; only its right end (the proxies' side) is kept.
  xff: z.union([z.string(), z.null()]).optional().transform((v) => (typeof v === 'string' ? ipRanges.capXff(v) : null)),
  ts: z.union([z.number(), z.string(), z.null()]).optional(),
  host: optText(253),
  sig: optText(512),
  method: optText(16),
});

const collectSchema = z.object({
  v: z.union([z.literal(1), z.literal('1')]).optional(),
  source: z.string().max(32).optional(),
  // Each hit is checked on its own: one odd hit never fails the batch.
  hits: z.array(z.unknown()).max(MAX_HITS).optional(),
  meta: z
    .object({ plugin: metaValue(32), wp: metaValue(32), php: metaValue(32), cache: metaValue(64) })
    .nullable()
    .optional(),
  test: z.boolean().optional(),
});

const beaconSchema = z.object({
  k: z.string().max(64),
  p: optText(4096),
  r: optText(512),
  u: optText(200),
  h: optText(300),
});

// ─── helpers ──────────────────────────────────────────────────────────────

/** A request body (string from express.text, or an already parsed object) as JSON. */
function parseJsonBody(body) {
  if (typeof body === 'string') {
    if (!body.trim()) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(body) };
    } catch {
      return { ok: false };
    }
  }
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return { ok: true, value: body };
  return { ok: false };
}

/** HTTP status 100..599, else 0 (unknown: bucket s0). */
function normalizeStatus(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value.trim()) : value;
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : 0;
}

/** The hit's own time when it is within 10 minutes of now (ms, s or ISO), else now. */
function eventTime(ts, now) {
  let ms = null;
  const fromNumber = (n) => (n < 1e11 ? n * 1000 : n);
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    ms = fromNumber(ts);
  } else if (typeof ts === 'string' && ts.trim()) {
    const t = ts.trim();
    if (/^\d+(?:\.\d+)?$/.test(t)) ms = fromNumber(Number(t));
    else {
      const parsed = Date.parse(t);
      ms = Number.isFinite(parsed) ? parsed : null;
    }
  }
  if (ms === null || !Number.isFinite(ms) || Math.abs(ms - now.getTime()) > TS_WINDOW_MS) return now;
  return new Date(Math.round(ms));
}

function checkNonce(rawPath) {
  const m = typeof rawPath === 'string' ? CHECK_NONCE_RE.exec(rawPath) : null;
  return m ? m[1] : null;
}

/** A host from a header or body value ("https://www.a.com:443/x" -> "a.com"), or ''. */
function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  let h = value.trim().toLowerCase();
  if (!h || h.length > 300 || h === 'null') return '';
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  h = h.split(/[/?#]/)[0];
  h = h.replace(/^[^@]*@/, '');
  h = h.replace(/:\d+$/, '').replace(/\.$/, '');
  if (h.startsWith('www.')) h = h.slice(4);
  return /^[a-z0-9.-]+$/.test(h) ? h : '';
}

/** The site host itself, a subdomain of it, or one of its extra hosts. */
function hostBelongsToSite(ctx, host) {
  if (!host || !ctx) return false;
  const base = normalizeHost(ctx.host);
  if (base && (host === base || host.endsWith(`.${base}`))) return true;
  return (ctx.extraHosts || []).some((x) => normalizeHost(x) === host);
}

/**
 * Every host the beacon names (body h, Origin, Referer) must belong to the
 * site, and at least one must be there. A tag copied onto another website
 * sends that website's Origin and is not counted.
 */
function beaconHostAllowed(ctx, candidates) {
  const hosts = candidates.map(normalizeHost).filter(Boolean);
  return hosts.length > 0 && hosts.every((h) => hostBelongsToSite(ctx, h));
}

// Names that only exist inside a network: a server behind a reverse proxy can
// see these as its Host (localhost:3000, app, backend.internal...).
const LOCAL_SUFFIXES = ['localhost', 'local', 'internal', 'lan', 'localdomain', 'home.arpa'];

/** A public DNS name the host rule can judge (not an IP, a single label or a local name). */
function isPublicHostName(host) {
  if (!host || !host.includes('.') || /^[\d.]+$/.test(host)) return false;
  return !LOCAL_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

/**
 * /collect host rule (review C46): a hit that names another public website
 * (one server key shared by a multisite network, one server answering for
 * several domains, preview deployments) is not this site's traffic. The site
 * host, www, any subdomain and the extra hosts count. A missing host, an IP
 * or an internal name (what a server behind a proxy often sees) still counts.
 */
function hitHostAllowed(ctx, rawHost) {
  const host = normalizeHost(rawHost);
  if (!isPublicHostName(host)) return true;
  return hostBelongsToSite(ctx, host);
}

// ─── processing ───────────────────────────────────────────────────────────

function processHit(ctx, raw, source, now) {
  const parsed = hitSchema.safeParse(raw);
  if (!parsed.success) return false;
  const hit = parsed.data;
  if (!hitHostAllowed(ctx, hit.host)) return false;
  const cls = catalog.classifyUserAgent(hit.ua, hit.sig);
  if (cls.kind !== 'bot' && cls.kind !== 'check') return false;
  const rawPath = hit.path || '/';
  const path = normalizePath(rawPath);
  if (cls.kind === 'check') {
    // Server receive time, never the tracker's clock: the receipt is compared
    // with check.requestedAt, which this backend's clock wrote (C9, C39).
    return aggregator.record(ctx, { kind: 'check', path, source, at: now, nonce: checkNonce(rawPath) }) !== 'ignored';
  }
  const at = eventTime(hit.ts, now);
  const verified = ipRanges.verifyHit(cls.bot, { ip: hit.ip, cfip: hit.cfip, xff: hit.xff, source });
  const result = aggregator.record(ctx, {
    kind: 'bot',
    botId: cls.bot.id,
    path,
    status: normalizeStatus(hit.status),
    verified,
    source,
    at,
  });
  return result !== 'ignored';
}

/**
 * Process one POST /collect body for a known, enabled site.
 * @returns {{ error: 'bad_body' } | { test: true, source, meta } | { accepted, ignored, source, meta }}
 */
function processCollect(ctx, body, { now = new Date() } = {}) {
  const parsed = collectSchema.safeParse(body);
  if (!parsed.success) return { error: 'bad_body' };
  const data = parsed.data;
  const source = COLLECT_SOURCES.includes(data.source) ? data.source : 'api';
  const meta = data.meta || null;
  if (data.test === true) return { test: true, source, meta };
  let accepted = 0;
  let ignored = 0;
  for (const raw of data.hits || []) {
    if (processHit(ctx, raw, source, now)) accepted += 1;
    else ignored += 1;
  }
  return { accepted, ignored, source, meta };
}

/** A beacon body ({ k, p, r, u, h }) as validated data, or null. */
function parseBeacon(body) {
  const json = parseJsonBody(body);
  if (!json.ok) return null;
  const parsed = beaconSchema.safeParse(json.value);
  return parsed.success ? parsed.data : null;
}

/**
 * The event one beacon stands for, or null when it does not count (paused
 * site, a host that is not the site's, no AI assistant). Records nothing: the
 * controller spends the site's beacon budget only on beacons that pass.
 * @param {object} data parseBeacon() output
 * @param {{ originHost?: string, refererHost?: string, now?: Date }} opts the request's Origin and Referer
 * @returns {{ kind: 'check', path, source, at } | { kind: 'ref', assistantId, path, source, at } | null}
 */
function acceptBeacon(ctx, data, { originHost, refererHost, now = new Date() } = {}) {
  if (!ctx || !ctx.enabled || !data) return null;
  if (!beaconHostAllowed(ctx, [data.h, originHost, refererHost])) return null;
  const assistant = catalog.assistantFor({ refHost: data.r, utm: data.u });
  if (!assistant) return null;
  const path = normalizePath(data.p || '/');
  if (assistant.id === 'check') return { kind: 'check', path, source: 'tag', at: now };
  return { kind: 'ref', assistantId: assistant.id, path, source: 'tag', at: now };
}

/**
 * Count one beacon for a known site (acceptBeacon, then the aggregator).
 * @returns {'ok'|'check'|'capped'|'dropped'|'ignored'}
 */
function processBeacon(ctx, data, opts = {}) {
  const event = acceptBeacon(ctx, data, opts);
  return event ? aggregator.record(ctx, event) : 'ignored';
}

module.exports = {
  ingestEnabled,
  parseJsonBody,
  processCollect,
  parseBeacon,
  acceptBeacon,
  processBeacon,
  normalizeStatus,
  eventTime,
  normalizeHost,
  hostBelongsToSite,
  beaconHostAllowed,
  hitHostAllowed,
  isPublicHostName,
  MAX_HITS,
  COLLECT_SOURCES,
};
