/**
 * Tenant custom domains (Phase 8) + tenant-aware base URLs (Phase 9).
 *
 * Verification flow:
 *   1. createDomain     → doc in 'pending_dns' with a 32-hex TXT token.
 *                         Pending rows never block other orgs (D24).
 *   2. customer adds    CNAME <hostname> → CF_FALLBACK_ORIGIN
 *                       TXT   _wl-verify.<hostname> → token
 *                       (the legacy _suparank-verify.<hostname> name is
 *                       still accepted)
 *   3. verifyDomain     → entitlement + Branding gate + TXT ownership +
 *                         routing (CNAME, or a flattened/proxied record that
 *                         resolves to the fallback origin's addresses) →
 *                         claims the hostname ('pending_ssl') → Cloudflare
 *                         custom hostname → 'active' once Cloudflare reports
 *                         both the hostname and its certificate active.
 *   4. recheckDomains   → daily cron (D23, D24, DOM-7): purge stale pending
 *                         claims, retry failed Cloudflare deletes, advance
 *                         pending_ssl, demote a live domain only after 3
 *                         consecutive failed daily checks, recover failed
 *                         domains, email the org owner on demotion/recovery.
 *
 * INVARIANT I1: every tenant-facing link the backend emits for an org must
 * be built from resolveBaseUrl(orgId) — never raw FRONTEND_URL — so agency
 * customers' users stay on the agency's domain.
 *
 * D5: a custom domain resolves (resolveOrgByHost, resolveTenantFromRequest,
 * resolveBaseUrl) and can be verified only while the org is white-label
 * entitled (brandService.isWhiteLabelEntitled, which also honors the
 * winding_down grace). The Domain row and its Cloudflare hostname are kept,
 * so a re-upgrade restores the domain with no DNS work.
 *
 * Host→org and org→baseUrl lookups sit on the request/email path, so both
 * are cached (brandService-style 5-min TTL Map) with explicit invalidation
 * on every domain mutation.
 */

const crypto = require('crypto');
const dns = require('dns');
const url = require('url');
const Domain = require('../models/Domain');
const cloudflareService = require('./cloudflareService');
const { appUrl } = require('../config/appUrl');

const DEFAULT_PLATFORM_HOSTS = 'app.suparank.ai,suparank.ai,www.suparank.ai';
const DEFAULT_FALLBACK_ORIGIN = 'wl.suparank.ai';

// D24: neutral TXT name; the legacy name stays accepted for domains whose
// agencies followed the old instructions.
const TXT_PREFIX = '_wl-verify';
const LEGACY_TXT_PREFIX = '_suparank-verify';

const CLAIMED_STATUSES = Domain.CLAIMED_STATUSES || [
  'pending_ssl', 'active', 'failed', 'suspended', 'removing',
];
const PENDING_CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000; // D24
const DEMOTE_AFTER_FAILURES = 3; // D23
const MAX_DOMAINS_PER_ORG = 20;

// Resolver answers that say "there is no such record". Everything else
// (ETIMEOUT, ESERVFAIL, ECONNREFUSED, EREFUSED, unknown) is a temporary
// problem and must never count against a live domain (DOM-2, LIFE-9).
const DEFINITIVE_DNS_CODES = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

// Cloudflare states that mean the hostname no longer routes to us.
const CF_GONE_STATUSES = new Set(['moved', 'deleted', 'pending_deletion', 'blocked']);
// Certificate states that never progress without a new validation (DOM-7).
const CF_TERMINAL_SSL = new Set([
  'expired', 'validation_timed_out', 'issuance_timed_out', 'deleted', 'revoked',
]);

const LEGAL_DETAIL =
  'Add your product name and your Terms of Service and Privacy Policy URLs in Branding settings before this domain can activate.';
const NOT_ENTITLED_DETAIL =
  'Custom domains need the Agency plan. Upgrade to activate this domain.';
const CF_NOT_CONFIGURED_DETAIL =
  'Cloudflare not configured. Hostname verified, SSL provisioning pending platform setup.';
const IN_USE_DETAIL =
  'This domain is connected to another organization. To move it here, remove the other verification record from your DNS and verify again.';

// Injectable DNS resolver (node's dns.promises in production; tests swap in
// a stub — no network in the test suite).
let _dnsResolver = dns.promises;

/** Test hook — inject a stub resolver; pass nothing to restore the real one. */
function _setDnsResolver(resolver) {
  _dnsResolver = resolver || dns.promises;
}

// ─── TTL cache (host→org and org→baseUrl) ───────────────────────

const CACHE_TTL = 5 * 60 * 1000;
// Hard cap: host lookups are keyed on ATTACKER-CONTROLLED hostnames via the
// public X-Tenant-Host header (pre-auth signup path) — without a cap, a
// loop of unique hostnames grows the Map unboundedly (memory DoS).
const CACHE_MAX_ENTRIES = 5000;
const _cache = new Map(); // key → { value, ts }

function _getCached(key) {
  const entry = _cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > CACHE_TTL) {
    _cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function _setCached(key, value) {
  if (_cache.size >= CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, entry] of _cache) {
      if (now - entry.ts > CACHE_TTL) _cache.delete(k);
    }
    // Still full after expiry sweep → evict oldest-inserted
    while (_cache.size >= CACHE_MAX_ENTRIES) {
      _cache.delete(_cache.keys().next().value);
    }
  }
  _cache.set(key, { value, ts: Date.now() });
}

function clearDomainCache() {
  _cache.clear();
}

// ─── Launch kill switch + entitlement ───────────────────────────

/**
 * Tenant domains ship dark: the 'customDomains' FeatureFlag (enabled &&
 * implemented) is the single backend switch. While off, host→org
 * resolution returns null (tenant hosts see the platform brand) and
 * resolveBaseUrl always returns the platform URL — even for domains
 * already marked active. Fail-closed via flagService.
 */
function isCustomDomainsEnabled() {
  return require('./flagService').isFlagLive('customDomains');
}

/** D5 entitlement (tier white-label OR winding_down grace). Fails closed. */
async function _isEntitled(orgId) {
  if (!orgId) return false;
  try {
    return Boolean(await require('./brandService').isWhiteLabelEntitled(orgId));
  } catch (err) {
    console.error('[domainService] entitlement lookup failed:', err.message);
    return false;
  }
}

// ─── Hostname normalization + validation ────────────────────────

// Full FQDN: labels of a-z 0-9 and hyphens (no leading/trailing hyphen),
// at least two labels, alphabetic TLD of 2+ chars or a punycode TLD.
const FQDN =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

// Second-level labels used under two-letter country TLDs as public
// suffixes (acme.co.uk, acme.com.au, acme.co.th). Used to tell a root
// domain from a subdomain without a full public suffix list.
const SECOND_LEVEL_SUFFIX_LABELS = new Set([
  'co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob',
  'mil', 'ltd', 'plc', 'sch', 'in', 'nom', 'gen', 'firm',
]);

function _fallbackOrigin() {
  return (process.env.CF_FALLBACK_ORIGIN || DEFAULT_FALLBACK_ORIGIN).trim().toLowerCase().replace(/\.$/, '');
}

function _platformHosts() {
  const raw = process.env.PLATFORM_HOSTS || DEFAULT_PLATFORM_HOSTS;
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Platform hosts, their subdomains and the fallback origin are never tenant hosts. */
function _isReservedHost(hostname) {
  if (hostname === _fallbackOrigin()) return true;
  return _platformHosts().some((p) => hostname === p || hostname.endsWith(`.${p}`));
}

/**
 * Normalize user or header input into a bare ASCII hostname (D24): drop
 * scheme, credentials, path, query, port and trailing dot, lowercase, and
 * convert an IDN to punycode. Returns '' when nothing usable is left.
 */
function normalizeHostInput(raw) {
  let v = String(raw || '').split(',')[0].trim().toLowerCase();
  if (!v) return '';
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  v = v.split(/[/?#]/)[0];
  v = v.replace(/^[^@]*@/, '');
  v = v.replace(/:\d*$/, '');
  v = v.replace(/\.+$/, '');
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(v)) v = url.domainToASCII(v) || '';
  return v;
}

/** True for a root domain (acme.com, acme.co.uk), false for a subdomain. */
function _isApex(hostname) {
  const labels = hostname.split('.');
  if (labels.length <= 2) return true;
  if (labels.length === 3) {
    const [, sld, tld] = labels;
    if (tld.length === 2 && SECOND_LEVEL_SUFFIX_LABELS.has(sld)) return true;
  }
  return false;
}

/** The registrable zone of a subdomain (app.acme.com → acme.com). */
function _zoneOf(hostname) {
  const labels = hostname.split('.');
  const lastTwo = labels.slice(-2);
  const twoPartSuffix =
    labels.length >= 3 && lastTwo[1].length === 2 && SECOND_LEVEL_SUFFIX_LABELS.has(lastTwo[0]);
  return labels.slice(twoPartSuffix ? -3 : -2).join('.');
}

/**
 * Normalize + validate a customer hostname.
 * Returns { ok: true, hostname } or { ok: false, error }.
 */
function validateHostname(hostname) {
  const value = normalizeHostInput(hostname);
  if (!value) return { ok: false, error: 'Hostname is required' };
  if (value.length > 253) {
    return { ok: false, error: 'Hostname must be at most 253 characters' };
  }
  if (!FQDN.test(value)) {
    return {
      ok: false,
      error:
        'Enter a valid domain like app.youragency.com (letters, numbers and hyphens only)',
    };
  }
  if (_isReservedHost(value)) {
    return { ok: false, error: 'This hostname is reserved by the platform' };
  }
  if (_isApex(value)) {
    return {
      ok: false,
      error:
        'Use a subdomain like app.youragency.com. Root domains like youragency.com cannot be connected.',
    };
  }
  return { ok: true, hostname: value };
}

function _isAbsHttps(value) {
  const s = String(value || '').trim();
  if (!s || s.length > 2048) return false;
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
}

function _setStatus(domain, status) {
  domain.status = status;
  domain.claimed = CLAIMED_STATUSES.includes(status);
}

function _utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

// ─── CRUD ───────────────────────────────────────────────────────

/**
 * Create a domain in 'pending_dns'. The org's first domain becomes primary.
 * A pending row never blocks another org (D24); the TXT proof decides who
 * gets the hostname. Throws Error with .status (400 invalid, 409 duplicate
 * in this org).
 */
async function createDomain(orgId, hostname) {
  const validated = validateHostname(hostname);
  if (!validated.ok) {
    const err = new Error(validated.error);
    err.status = 400;
    throw err;
  }

  const existing = await Domain.findOne({ organizationId: orgId, hostname: validated.hostname })
    .select('_id status')
    .lean();
  if (existing) {
    const err = new Error(
      existing.status === 'removing'
        ? 'This domain is still being removed. Try again in a few minutes.'
        : 'This domain is already added.'
    );
    err.status = 409;
    throw err;
  }

  const existingCount = await Domain.countDocuments({
    organizationId: orgId,
    status: { $ne: 'removing' },
  });
  if (existingCount >= MAX_DOMAINS_PER_ORG) {
    const err = new Error(`You can connect up to ${MAX_DOMAINS_PER_ORG} domains.`);
    err.status = 400;
    throw err;
  }

  const verificationToken = crypto.randomBytes(16).toString('hex'); // 32 hex chars

  let doc;
  try {
    doc = await Domain.create({
      hostname: validated.hostname,
      organizationId: orgId,
      verificationToken,
      isPrimary: existingCount === 0,
    });
  } catch (err) {
    if (err.code === 11000) {
      // A double click raced this org's own insert, or the legacy global
      // unique index (pre-migration) still exists.
      const friendly = new Error('This domain is already connected to an organization');
      friendly.status = 409;
      throw friendly;
    }
    throw err;
  }

  clearDomainCache();
  return doc;
}

/**
 * DNS records the customer must publish for this domain. `name` is the
 * full record name; `host` is the same name relative to the zone, for DNS
 * providers that append the zone themselves. Keep the TXT record: it is
 * the proof of ownership if the domain ever moves between accounts.
 */
function dnsInstructions(domain) {
  const hostname = String(domain.hostname || '');
  const zone = hostname ? _zoneOf(hostname) : '';
  const relative = (name) =>
    zone && name.endsWith(`.${zone}`) ? name.slice(0, -(zone.length + 1)) : name;
  const txtName = `${TXT_PREFIX}.${hostname}`;
  return {
    zone,
    cname: {
      name: hostname,
      host: relative(hostname),
      target: _fallbackOrigin(),
    },
    txt: {
      name: txtName,
      host: relative(txtName),
      value: domain.verificationToken,
      // The legacy _suparank-verify name is still ACCEPTED by verify
      // (_readTxtValues) but never published: the payload stays neutral.
      keep: true,
    },
    // Cloudflare DNS users: set the CNAME to "DNS only" (grey cloud).
    dnsOnly: true,
  };
}

/**
 * R4-8: a ready sentence for Domain.failureReason, which is a code
 * ('dns' = demoted by the daily check, 'legal' = turned off by the
 * Branding gate). The API sends both so the Domains page never guesses.
 * '' when there is no failure reason or the code is unknown.
 */
function failureMessage(domain) {
  const reason = String(domain?.failureReason || '');
  if (reason === 'dns') {
    return `This domain failed ${DEMOTE_AFTER_FAILURES} daily checks in a row. Check that its DNS record points to ${_fallbackOrigin()}. It turns back on by itself once it works.`;
  }
  if (reason === 'legal') {
    return 'This domain is off because Branding is missing your product name or your Terms of Service and Privacy Policy URLs. Add them in Branding settings, then verify the domain again.';
  }
  return '';
}

// ─── DNS checks ─────────────────────────────────────────────────

function _isTransientDnsError(err) {
  const code = String(err?.code || '').toUpperCase();
  return !DEFINITIVE_DNS_CODES.has(code);
}

async function _settle(promiseFactory) {
  try {
    return { values: (await promiseFactory()) || [] };
  } catch (error) {
    return { error, values: [] };
  }
}

/** Every TXT value published at the neutral and the legacy name. */
async function _readTxtValues(hostname) {
  const names = [`${TXT_PREFIX}.${hostname}`, `${LEGACY_TXT_PREFIX}.${hostname}`];
  const results = await Promise.all(
    names.map((n) => _settle(() => _dnsResolver.resolveTxt(n)))
  );
  // Each TXT record arrives as an array of ≤255-char chunks — flatten
  const values = results.flatMap((r) =>
    (r.values || []).map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)))
  );
  const firstError = results.find((r) => r.error)?.error || null;
  return { values, firstError };
}

/** TXT ownership check. Returns { ok, detail, values }. Never throws. */
async function _checkTxt(domain) {
  const record = `${TXT_PREFIX}.${domain.hostname}`;
  const { values, firstError } = await _readTxtValues(domain.hostname);
  if (values.includes(domain.verificationToken)) return { ok: true, detail: '', values };
  if (values.length) {
    return {
      ok: false,
      values,
      detail: `TXT record ${record} found but its value does not match the verification token.`,
    };
  }
  const code = firstError ? firstError.code || firstError.message : 'ENODATA';
  return { ok: false, values, detail: `TXT record ${record} not found (${code}).` };
}

/**
 * D24 flattened/proxied setups: the hostname has no visible CNAME but
 * resolves to the same addresses as the fallback origin.
 * Returns { ok, transient, found }.
 */
async function _checkFlattened(hostname, expected) {
  const [h4, h6, o4, o6] = await Promise.all([
    _settle(() => _dnsResolver.resolve4(hostname)),
    _settle(() => _dnsResolver.resolve6(hostname)),
    _settle(() => _dnsResolver.resolve4(expected)),
    _settle(() => _dnsResolver.resolve6(expected)),
  ]);
  const hostAddrs = [...h4.values, ...h6.values].map(String);
  const found = hostAddrs.join(', ');
  if (hostAddrs.length === 0) {
    const transient = [h4, h6].some((r) => r.error && _isTransientDnsError(r.error));
    return { ok: false, transient, found };
  }
  const originAddrs = new Set([...o4.values, ...o6.values].map(String));
  if (originAddrs.size === 0) {
    // Cannot compare without the origin's addresses
    const transient = [o4, o6].some((r) => r.error && _isTransientDnsError(r.error));
    return { ok: false, transient, found };
  }
  const v4ok = h4.values.every((a) => originAddrs.has(String(a)));
  const v6ok = h6.values.every((a) => originAddrs.has(String(a)));
  return { ok: v4ok && v6ok, transient: false, found };
}

/**
 * Routing check: CNAME → fallback origin, or a flattened/proxied record
 * with the fallback origin's addresses. Returns { ok, transient, detail }.
 * `transient` is true when the resolver could not give a definitive
 * answer (timeouts, SERVFAIL, refused). Never throws.
 */
async function _checkRouting(hostname) {
  const expected = _fallbackOrigin();
  const normalize = (v) => String(v).toLowerCase().replace(/\.$/, '');

  let cnameError = null;
  try {
    const cnames = await _dnsResolver.resolveCname(hostname);
    const targets = (cnames || []).map(normalize);
    if (targets.includes(expected)) return { ok: true, transient: false, detail: '' };
    return {
      ok: false,
      transient: false,
      detail: `CNAME for ${hostname} points to ${targets.join(', ') || 'nothing'} instead of ${expected}.`,
    };
  } catch (err) {
    cnameError = err;
  }

  if (_isTransientDnsError(cnameError) && String(cnameError?.code || '') !== '') {
    return {
      ok: false,
      transient: true,
      detail: `The DNS lookup for ${hostname} did not finish (${cnameError.code}). Try again in a few minutes.`,
    };
  }

  const flat = await _checkFlattened(hostname, expected);
  if (flat.ok) return { ok: true, transient: false, detail: '' };
  const transient = flat.transient || (_isTransientDnsError(cnameError) && !flat.found);
  if (transient) {
    return {
      ok: false,
      transient: true,
      detail: `The DNS lookup for ${hostname} did not finish (${cnameError?.code || cnameError?.message || 'error'}). Try again in a few minutes.`,
    };
  }
  return {
    ok: false,
    transient: false,
    detail: `No CNAME to ${expected} found for ${hostname}${flat.found ? ` (it resolves to ${flat.found})` : ''}.`,
  };
}

// ─── Branding gate (D6) ─────────────────────────────────────────

/**
 * Activation gate (D6, D7, DOM-14, BRD-13): brandService.checkDomainActivation
 * on the org's RAW brand config. It needs a productName plus absolute https
 * Terms and Privacy URLs that do not point at a platform host.
 * Returns { ok, message }. Throws on lookup failure (callers fail closed).
 */
async function _brandingReady(orgId) {
  const brandService = require('./brandService');
  const { config } = await brandService.getBrandForOrg(orgId);
  if (typeof brandService.checkDomainActivation === 'function') {
    const gate = brandService.checkDomainActivation(config || {});
    return { ok: Boolean(gate?.ok), message: gate?.message || LEGAL_DETAIL };
  }
  const ok =
    Boolean(String(config?.productName || '').trim()) &&
    _isAbsHttps(config?.termsUrl) &&
    _isAbsHttps(config?.privacyUrl);
  return { ok, message: LEGAL_DETAIL };
}

// ─── Cloudflare helpers (DOM-7) ─────────────────────────────────

/** One clean sentence from an error message: no semicolons, ends with a period. */
function _sentence(message) {
  const s = String(message || 'Unknown error').replace(/;\s*/g, '. ').replace(/[\s.]+$/, '');
  return `${s}.`;
}

function _cfErrorsDetail(info) {
  const msgs = [...(info?.validationErrors || []), ...(info?.verificationErrors || [])]
    .map((m) => String(m).trim().replace(/[.;]+$/, ''))
    .filter(Boolean);
  return msgs.length ? ` Cloudflare says: ${msgs.join('. ')}.` : '';
}

/**
 * Create the Cloudflare custom hostname, or adopt the existing one when
 * Cloudflare reports a duplicate and no other Domain doc references it.
 */
async function _ensureCloudflareHostname(domain) {
  try {
    return await cloudflareService.createCustomHostname(domain.hostname);
  } catch (err) {
    if (!err.duplicate) throw err;
    const existing = await cloudflareService.findCustomHostnameByName(domain.hostname);
    if (!existing || !existing.id) throw err;
    const other = await Domain.findOne({ cloudflareId: existing.id, _id: { $ne: domain._id } })
      .select('_id')
      .lean();
    if (other) {
      throw new Error('This hostname is still set up for another domain record. Try again later.');
    }
    return existing;
  }
}

/** Delete a Domain's Cloudflare hostname. true when gone (or none), false when it must be retried. */
async function _deleteCloudflareHostname(domain) {
  if (!domain.cloudflareId) return true;
  if (!cloudflareService.isConfigured()) return false;
  try {
    await cloudflareService.deleteCustomHostname(domain.cloudflareId);
    return true;
  } catch (err) {
    console.error(
      `[domainService] Cloudflare hostname delete failed for ${domain.hostname} (id kept for retry):`,
      err.message
    );
    return false;
  }
}

/**
 * Drive a verified domain (pending_ssl or failed, ownership proven,
 * entitled, branding ready) toward 'active' through Cloudflare. Mutates
 * the doc; the caller persists it. Activates only when Cloudflare reports
 * both the hostname and its certificate active. Restarts validation for a
 * timed-out or expired certificate.
 */
async function _advance(domain) {
  const startStatus = domain.status;
  // A live domain, or one demoted by the daily check, keeps its status until
  // Cloudflare confirms it. Other failed rows (Branding gate) wait in
  // pending_ssl like a fresh verification.
  const keepStatus =
    startStatus === 'active' || (startStatus === 'failed' && domain.failureReason === 'dns');

  if (!cloudflareService.isConfigured()) {
    if (startStatus === 'failed' && domain.failureReason === 'dns') {
      // Demoted by the daily check and the caller saw DNS route again.
      _markActive(domain);
      return;
    }
    if (startStatus === 'active') return; // nothing to poll
    _setStatus(domain, 'pending_ssl');
    domain.failureReason = '';
    domain.statusDetail = CF_NOT_CONFIGURED_DETAIL;
    return;
  }

  let info;
  try {
    if (domain.cloudflareId) {
      try {
        info = await cloudflareService.getCustomHostname(domain.cloudflareId);
      } catch (err) {
        if (!err.notFound) throw err;
        domain.cloudflareId = ''; // gone at Cloudflare: create or adopt below
      }
    }
    if (!domain.cloudflareId) {
      info = await _ensureCloudflareHostname(domain);
      domain.cloudflareId = info.id || '';
    }
  } catch (err) {
    if (!keepStatus) _setStatus(domain, 'pending_ssl');
    domain.statusDetail = `DNS verified, but SSL provisioning failed: ${_sentence(err.message)} We will try again.`;
    return;
  }

  if (info.status === 'active' && info.sslStatus === 'active') {
    _markActive(domain);
    return;
  }

  let detail;
  if (CF_TERMINAL_SSL.has(info.sslStatus) || CF_GONE_STATUSES.has(info.status)) {
    try {
      info = await cloudflareService.retryValidation(domain.cloudflareId);
      detail = 'The SSL certificate check stopped. We started it again.';
    } catch (err) {
      detail = `The SSL certificate check stopped and could not be restarted (${_sentence(err.message).replace(/\.$/, '')}). We will try again.`;
    }
  } else {
    detail = `DNS verified. Waiting for the SSL certificate (Cloudflare status: ${info.sslStatus || info.status || 'pending'}).`;
  }
  if (!keepStatus) _setStatus(domain, 'pending_ssl');
  domain.statusDetail = `${detail}${_cfErrorsDetail(info)}`;
}

function _markActive(domain) {
  // D23: a domain the daily check had turned off works again. The Domains
  // page shows "working again" for a few days (recoveredAt).
  if (domain.status === 'failed' && (domain.failureReason === 'dns' || domain.demotedAt)) {
    domain.recoveredAt = new Date();
  }
  _setStatus(domain, 'active');
  domain.statusDetail = '';
  domain.consecutiveFailures = 0;
  domain.lastFailureDay = '';
  domain.failureReason = '';
  domain.demotedAt = null;
}

// ─── Hostname claims (D24) ──────────────────────────────────────

/**
 * The TXT proof passed for `domain`. If another org holds a claim on the
 * hostname, displace it only when that org's own verification token is no
 * longer published (the DNS owner removed it). Returns { ok, detail }.
 */
async function _claimHostname(domain, txtValues) {
  const holders = await Domain.find({
    hostname: domain.hostname,
    organizationId: { $ne: domain.organizationId },
    status: { $in: CLAIMED_STATUSES },
  });
  for (const holder of holders) {
    if (holder.status === 'removing') {
      return {
        ok: false,
        detail: 'This domain is still being removed from another organization. Try again later.',
      };
    }
    if (txtValues.includes(holder.verificationToken)) {
      return { ok: false, detail: IN_USE_DETAIL };
    }
  }
  for (const holder of holders) {
    // The CF hostname (if any) stays; the new claimant adopts it.
    const previousStatus = holder.status;
    _setStatus(holder, 'pending_dns');
    holder.cloudflareId = '';
    holder.isPrimary = false;
    holder.consecutiveFailures = 0;
    holder.lastFailureDay = '';
    holder.failureReason = '';
    holder.statusDetail =
      'The owner of this domain verified it for another organization. Add your verification record again to reconnect it.';
    await holder.save();
    console.warn(
      `[domainService] ${domain.hostname} moved from org ${holder.organizationId} (${previousStatus}) to org ${domain.organizationId} after a TXT proof`
    );
    if (previousStatus === 'active') await _notifyOwner(holder, 'displaced');
  }
  if (holders.length) clearDomainCache();
  return { ok: true, detail: '' };
}

// ─── Verification + status ──────────────────────────────────────

/**
 * Run the full verification for a domain. All failure modes land in
 * status/statusDetail — this never throws for DNS/CF problems.
 * Returns the updated domain doc (null when not found).
 *
 * - suspended / removing rows are never re-activated here (restoreService
 *   resets suspended rows to pending_dns before calling this).
 * - unentitled orgs cannot verify (D5).
 * - Branding must be ready (D6) or the domain cannot activate.
 * - pending_dns rows need the TXT proof and routing; verified rows
 *   (pending_ssl, active, failed) need routing only. A manual verify never
 *   demotes a live domain: the daily check decides that (D23).
 */
async function verifyDomain(domainId) {
  const domain = await Domain.findById(domainId);
  if (!domain) return null;

  domain.lastCheckedAt = new Date();

  if (domain.status === 'suspended' || domain.status === 'removing') {
    await domain.save();
    return domain;
  }

  if (!(await _isEntitled(domain.organizationId))) {
    domain.statusDetail = NOT_ENTITLED_DETAIL;
    await domain.save();
    return domain;
  }

  // Phase 10 / D6 gate: a tenant login page must link the AGENCY's legal
  // pages and name the agency's product. Block activation until Branding
  // has productName and absolute https Terms and Privacy URLs.
  try {
    const gate = await _brandingReady(domain.organizationId);
    if (!gate.ok) {
      // An ACTIVE domain whose org later cleared its legal URLs must stop
      // resolving (resolveOrgByHost only matches status 'active').
      if (domain.status === 'active' || domain.status === 'pending_ssl') {
        _setStatus(domain, 'failed');
        domain.failureReason = 'legal';
      }
      domain.statusDetail = gate.message;
      await domain.save();
      clearDomainCache();
      return domain;
    }
  } catch (err) {
    console.error('[domainService] legal-gate lookup failed:', err.message);
    // Fail closed on activation-critical checks
    domain.statusDetail = 'Could not verify branding settings. Try again shortly.';
    await domain.save();
    return domain;
  }

  const alreadyVerified = ['pending_ssl', 'active', 'failed'].includes(domain.status);

  if (!alreadyVerified) {
    const [txt, route] = await Promise.all([_checkTxt(domain), _checkRouting(domain.hostname)]);
    if (txt.ok) domain.verifiedAt = new Date();

    if (!txt.ok || !route.ok) {
      _setStatus(domain, 'pending_dns');
      domain.statusDetail = [txt.detail, route.detail].filter(Boolean).join(' ');
      await domain.save();
      clearDomainCache();
      return domain;
    }

    const claim = await _claimHostname(domain, txt.values);
    if (!claim.ok) {
      _setStatus(domain, 'pending_dns');
      domain.statusDetail = claim.detail;
      await domain.save();
      return domain;
    }

    _setStatus(domain, 'pending_ssl');
    domain.statusDetail = 'DNS verified. SSL certificate is being provisioned.';
    try {
      await domain.save();
    } catch (err) {
      if (err.code !== 11000) throw err;
      // Another org won the claim in the same moment.
      _setStatus(domain, 'pending_dns');
      domain.statusDetail = IN_USE_DETAIL;
      await domain.save();
      return domain;
    }
  } else {
    const route = await _checkRouting(domain.hostname);
    if (!route.ok) {
      domain.statusDetail = route.detail;
      await domain.save();
      clearDomainCache();
      return domain;
    }
  }

  await _advance(domain);
  await domain.save();
  clearDomainCache();
  return domain;
}

/**
 * Liveness of an active domain. Cloudflare's hostname + certificate status
 * is the main signal when configured, DNS routing otherwise.
 * Returns { ok, transient, detail }.
 */
async function _liveness(domain) {
  if (cloudflareService.isConfigured() && domain.cloudflareId) {
    let info;
    try {
      info = await cloudflareService.getCustomHostname(domain.cloudflareId);
    } catch (err) {
      if (!err.notFound) return { ok: false, transient: true, detail: '' };
      // Hostname gone at Cloudflare: if DNS still routes, re-create it
      // (not a strike), otherwise it is a real failure.
      const route = await _checkRouting(domain.hostname);
      if (!route.ok) return route;
      try {
        const created = await _ensureCloudflareHostname(domain);
        await Domain.updateOne({ _id: domain._id }, { $set: { cloudflareId: created.id || '' } });
      } catch (createErr) {
        console.error(`[domainService] re-create hostname failed for ${domain.hostname}:`, createErr.message);
      }
      return { ok: false, transient: true, detail: '' };
    }
    if (info.status === 'active' && info.sslStatus === 'active') {
      return { ok: true, transient: false, detail: '' };
    }
    if (CF_GONE_STATUSES.has(info.status)) {
      const route = await _checkRouting(domain.hostname);
      if (!route.ok) return route;
      // DNS routes again: ask Cloudflare to re-check, not a strike.
      try {
        await cloudflareService.retryValidation(domain.cloudflareId);
      } catch (err) {
        console.error(`[domainService] revalidation failed for ${domain.hostname}:`, err.message);
      }
      return { ok: false, transient: true, detail: '' };
    }
    if (CF_TERMINAL_SSL.has(info.sslStatus)) {
      try {
        await cloudflareService.retryValidation(domain.cloudflareId);
      } catch (err) {
        console.error(`[domainService] certificate retry failed for ${domain.hostname}:`, err.message);
      }
      return {
        ok: false,
        transient: false,
        detail: `The SSL certificate for ${domain.hostname} is not valid (${info.sslStatus}). We asked Cloudflare to issue it again.${_cfErrorsDetail(info)}`,
      };
    }
    // Renewal in progress and similar non-final states: not a strike.
    return { ok: false, transient: true, detail: '' };
  }
  return _checkRouting(domain.hostname);
}

async function _recheckActive(domain, { day, now }) {
  const live = await _liveness(domain);
  if (live.ok) {
    const $set = { lastCheckedAt: now };
    if (domain.consecutiveFailures > 0 || domain.lastFailureDay) {
      Object.assign($set, { consecutiveFailures: 0, lastFailureDay: '', statusDetail: '' });
    }
    await Domain.updateOne({ _id: domain._id, status: 'active' }, { $set });
    return 'ok';
  }
  if (live.transient) {
    await Domain.updateOne({ _id: domain._id }, { $set: { lastCheckedAt: now } });
    return 'transient';
  }

  // One strike per UTC day, even with several instances running the cron.
  const counted = await Domain.findOneAndUpdate(
    { _id: domain._id, status: 'active', lastFailureDay: { $ne: day } },
    {
      $inc: { consecutiveFailures: 1 },
      $set: { lastFailureDay: day, lastCheckedAt: now, statusDetail: live.detail },
    },
    { new: true }
  ).lean();
  if (!counted) return 'already-counted';

  const strikes = Number(counted.consecutiveFailures) || 0;
  if (strikes < DEMOTE_AFTER_FAILURES) {
    await Domain.updateOne(
      { _id: domain._id, status: 'active' },
      {
        $set: {
          statusDetail: `${live.detail} Daily check ${strikes} of ${DEMOTE_AFTER_FAILURES} failed. The domain stops working after ${DEMOTE_AFTER_FAILURES} failed checks in a row.`,
        },
      }
    );
    return 'warned';
  }

  const res = await Domain.updateOne(
    { _id: domain._id, status: 'active' },
    {
      $set: {
        status: 'failed',
        claimed: true,
        failureReason: 'dns',
        demotedAt: now,
        statusDetail: `${live.detail} This domain stopped working after ${DEMOTE_AFTER_FAILURES} failed daily checks. We check it every day and turn it back on when it works.`,
      },
    }
  );
  if (res.modifiedCount !== 1) return 'already-demoted';
  clearDomainCache();
  await _notifyOwner(domain, 'demoted');
  return 'demoted';
}

async function _recheckFailed(domain, { now }) {
  if (!(await _isEntitled(domain.organizationId))) {
    await Domain.updateOne({ _id: domain._id }, { $set: { lastCheckedAt: now } });
    return 'skipped';
  }
  let gate;
  try {
    gate = await _brandingReady(domain.organizationId);
  } catch (err) {
    console.error('[domainService] legal-gate lookup failed:', err.message);
    return 'skipped';
  }
  if (!gate.ok) {
    await Domain.updateOne(
      { _id: domain._id, status: 'failed' },
      { $set: { lastCheckedAt: now, statusDetail: gate.message } }
    );
    return 'failed';
  }

  const route = await _checkRouting(domain.hostname);
  if (!route.ok) {
    const $set = { lastCheckedAt: now };
    if (!route.transient) $set.statusDetail = route.detail;
    await Domain.updateOne({ _id: domain._id, status: 'failed' }, { $set });
    return 'failed';
  }

  const wasDemoted = domain.failureReason === 'dns' || Boolean(domain.demotedAt);
  await _advance(domain);
  domain.lastCheckedAt = now;

  const $set = {
    status: domain.status,
    claimed: CLAIMED_STATUSES.includes(domain.status),
    statusDetail: domain.statusDetail,
    cloudflareId: domain.cloudflareId || '',
    lastCheckedAt: now,
    consecutiveFailures: domain.consecutiveFailures || 0,
    lastFailureDay: domain.lastFailureDay || '',
    failureReason: domain.failureReason || '',
    demotedAt: domain.demotedAt || null,
    recoveredAt: domain.recoveredAt || null,
  };
  // Compare-and-set on the status: overlapping runs recover (and email) once.
  const res = await Domain.updateOne({ _id: domain._id, status: 'failed' }, { $set });
  if (domain.status !== 'active') return 'failed';
  if (res.modifiedCount !== 1) return 'already-recovered';
  clearDomainCache();
  if (wasDemoted) await _notifyOwner(domain, 'recovered');
  return 'recovered';
}

async function _recheckPendingSsl(domain, { now }) {
  domain.lastCheckedAt = now;
  if (!(await _isEntitled(domain.organizationId))) {
    domain.statusDetail = NOT_ENTITLED_DETAIL;
    await domain.save();
    return 'skipped';
  }
  let gate;
  try {
    gate = await _brandingReady(domain.organizationId);
  } catch (err) {
    console.error('[domainService] legal-gate lookup failed:', err.message);
    return 'skipped';
  }
  if (!gate.ok) {
    domain.statusDetail = gate.message;
    await domain.save();
    return 'pending';
  }
  if (!cloudflareService.isConfigured()) {
    await domain.save(); // nothing to poll; stay pending_ssl
    return 'pending';
  }
  await _advance(domain);
  await domain.save();
  clearDomainCache();
  return domain.status === 'active' ? 'activated' : 'pending';
}

/**
 * Cron re-check of one domain (pending_ssl, active or failed). Never
 * throws for DNS/CF problems. Returns an outcome string: ok, transient,
 * warned, demoted, recovered, activated, pending, failed, skipped, ...
 */
async function refreshDomainStatus(domain, { now = new Date(), day = _utcDay(now) } = {}) {
  try {
    if (domain.status === 'active') return await _recheckActive(domain, { day, now });
    if (domain.status === 'failed') return await _recheckFailed(domain, { now });
    if (domain.status === 'pending_ssl') return await _recheckPendingSsl(domain, { now });
    return 'skipped';
  } catch (err) {
    console.error(`[domainService] re-check failed for ${domain.hostname}:`, err.message);
    return 'error';
  }
}

/**
 * CONTRACT C3: daily re-check entry point (D23, D24 purge, DOM-7 retries).
 * Sequential on purpose — domain counts are small and we would rather not
 * burst DNS/Cloudflare lookups. Never throws.
 */
async function recheckDomains({ now = new Date() } = {}) {
  const day = _utcDay(now);
  const summary = {
    checked: 0, purged: 0, removed: 0, demoted: 0, recovered: 0, activated: 0, warned: 0, errors: 0,
  };

  // D24: pending claims that never passed the TXT proof expire after 14 days.
  try {
    const res = await Domain.deleteMany({
      status: 'pending_dns',
      verifiedAt: null,
      cloudflareId: { $in: ['', null] },
      createdAt: { $lt: new Date(now.getTime() - PENDING_CLAIM_TTL_MS) },
    });
    summary.purged = res?.deletedCount || 0;
  } catch (err) {
    summary.errors++;
    console.error('[domainService] pending claim purge failed:', err.message);
  }

  // DOM-7: retry Cloudflare deletes that failed when the domain was removed.
  try {
    const removing = await Domain.find({ status: 'removing' });
    for (const d of removing) {
      if (await _deleteCloudflareHostname(d)) {
        await Domain.deleteOne({ _id: d._id, status: 'removing' });
        summary.removed++;
      }
    }
  } catch (err) {
    summary.errors++;
    console.error('[domainService] removing retry failed:', err.message);
  }

  let domains = [];
  try {
    domains = await Domain.find({ status: { $in: ['pending_ssl', 'active', 'failed'] } });
  } catch (err) {
    summary.errors++;
    console.error('[domainService] domain re-check query failed:', err.message);
  }

  // ORG-4 / ISO-15: rows left behind by an org deleted before teardown
  // removed its domains. Remove them (Cloudflare first) instead of
  // re-checking them. Skipped when the org lookup itself fails.
  summary.orphansRemoved = 0;
  try {
    // Suspended and pending rows are not re-checked, but a deleted org's
    // suspended row still holds a Cloudflare hostname: include their orgs.
    let idleOrgIds = [];
    try {
      idleOrgIds = (await Domain.distinct('organizationId', { status: { $in: ['suspended', 'pending_dns'] } })) || [];
    } catch (err) {
      summary.errors++;
      console.error('[domainService] idle domain org lookup failed:', err.message);
    }
    const orgIds = [
      ...new Set([...domains.map((d) => String(d.organizationId)), ...idleOrgIds.filter(Boolean).map(String)]),
    ];
    if (orgIds.length) {
      const Organization = require('../models/Organization');
      const existing = await Organization.find({ _id: { $in: orgIds } }).select('_id').lean();
      const alive = new Set((existing || []).map((o) => String(o._id)));
      let orphanOrgs = orgIds.filter((id) => !alive.has(id));
      if (orphanOrgs.length > 3 && alive.size === 0) {
        // Every org "missing" at once looks like a lookup problem, not a
        // mass deletion. Do nothing destructive this run.
        console.error(`[domainService] orphan check skipped: none of ${orgIds.length} orgs found`);
        orphanOrgs = [];
      }
      for (const orgId of orphanOrgs) {
        const r = await removeAllForOrg(orgId);
        summary.orphansRemoved += r.removed;
        console.warn(`[domainService] removed ${r.removed} domain(s) of deleted org ${orgId}`);
      }
      if (orphanOrgs.length) {
        const gone = new Set(orphanOrgs);
        domains = domains.filter((d) => !gone.has(String(d.organizationId)));
      }
    }
  } catch (err) {
    summary.errors++;
    console.error('[domainService] orphan domain check failed:', err.message);
  }

  for (const d of domains) {
    summary.checked++;
    const outcome = await refreshDomainStatus(d, { now, day });
    if (outcome === 'demoted') summary.demoted++;
    else if (outcome === 'recovered') summary.recovered++;
    else if (outcome === 'activated') summary.activated++;
    else if (outcome === 'warned') summary.warned++;
    else if (outcome === 'error') summary.errors++;
  }

  if (summary.purged || summary.removed || summary.demoted || summary.recovered || summary.activated) {
    clearDomainCache();
  }
  return summary;
}

// ─── Owner notifications (D23) ──────────────────────────────────

const NOTICE_COPY = {
  demoted: (host, target) => ({
    subject: `${host} stopped working`,
    lines: [
      `We could not reach ${host} on 3 daily checks in a row.`,
      'It no longer opens your app.',
      `Check that its DNS record still points to ${target}.`,
      'We check it every day. It turns back on by itself once it works.',
    ],
  }),
  recovered: (host) => ({
    subject: `${host} works again`,
    lines: [`${host} passed today's check.`, 'It opens your app again.'],
  }),
  displaced: (host) => ({
    subject: `${host} was connected to another account`,
    lines: [
      `The owner of ${host} verified it for a different account.`,
      'It no longer opens your app.',
      'If this is a mistake, add your verification record again in your domain settings.',
    ],
  }),
};

/**
 * Email the org owner about a domain state change. Uses the org brand
 * (platform brand when not entitled) and the org sender. Best effort:
 * never throws.
 *
 * R4-10: while customDomains is dark the daily re-check still keeps domain
 * state accurate (so a re-enable needs no catch-up), but owners are never
 * emailed about a feature they cannot use or see. Fails closed: a flag
 * lookup error sends nothing.
 */
async function _notifyOwner(domain, kind) {
  try {
    const copy = NOTICE_COPY[kind];
    if (!copy) return false;
    if (!(await isCustomDomainsEnabled())) return false;
    const Organization = require('../models/Organization');
    const User = require('../models/User');
    const { sendEmail } = require('../utils/emailService');
    const { htmlEscape } = require('../utils/htmlEscape');
    const brandService = require('./brandService');

    const org = await Organization.findById(domain.organizationId).select('ownerId name').lean();
    if (!org?.ownerId) return false;
    const owner = await User.findById(org.ownerId).select('email').lean();
    if (!owner?.email) return false;

    let productName = '';
    try {
      productName = (await brandService.getBrandForOrg(org._id || domain.organizationId))?.brand?.productName || '';
    } catch {
      productName = '';
    }
    const base = await resolveBaseUrl(org._id || domain.organizationId);
    const settingsUrl = `${base}/settings/domains`;
    const { subject, lines } = copy(domain.hostname, _fallbackOrigin());

    const html = [
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#111827;max-width:560px">',
      productName ? `<p style="font-weight:600;font-size:17px">${htmlEscape(productName)}</p>` : '',
      ...lines.map((l) => `<p>${htmlEscape(l)}</p>`),
      `<p><a href="${htmlEscape(settingsUrl)}">Open domain settings</a></p>`,
      '</div>',
    ].join('');
    const text = [...lines, '', `Open domain settings: ${settingsUrl}`].join('\n');

    await sendEmail({ to: owner.email, subject, html, text, orgId: org._id || domain.organizationId });
    return true;
  } catch (err) {
    console.error(`[domainService] ${kind} email failed for ${domain.hostname}:`, err.message);
    return false;
  }
}

// ─── Request-path resolution (cached) ───────────────────────────

/**
 * D11b: a tenant lookup that FAILED (database, flag or entitlement error),
 * as opposed to "no such tenant". Thrown only in strict mode so auth
 * endpoints can answer 503 TENANT_LOOKUP_FAILED instead of minting an
 * unpinned session.
 */
class TenantLookupError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'TenantLookupError';
    this.code = 'TENANT_LOOKUP_FAILED';
    this.status = 503;
    if (cause) this.cause = cause;
  }
}

function isTenantLookupError(err) {
  return Boolean(err && (err instanceof TenantLookupError || err.code === 'TENANT_LOOKUP_FAILED'));
}

/**
 * Host header → organizationId. Resolves only an 'active' domain of an org
 * that still exists (ORG-4: rows left by a deleted org never resolve) and is
 * white-label entitled (D5), while the customDomains flag is live.
 * Returns an ObjectId or null. Cached 5 min (host + entitlement together).
 *
 * Lookup errors are never cached.
 *  - default mode (unchanged contract): a database error throws as before.
 *    An entitlement lookup error resolves to null (fail closed).
 *  - `{ strict: true }` (D11b): every lookup error (flag, database,
 *    entitlement) throws a TenantLookupError.
 */
async function resolveOrgByHost(host, { strict = false } = {}) {
  const hostname = normalizeHostInput(host);
  if (!hostname || hostname.length > 253 || !FQDN.test(hostname)) return null;

  let enabled;
  try {
    enabled = await require('./flagService').isFlagLive('customDomains', { strict });
  } catch (err) {
    throw new TenantLookupError('customDomains flag lookup failed', err);
  }
  if (!enabled) return null;

  const key = `host:${hostname}`;
  const cached = _getCached(key);
  if (cached !== undefined) return cached;

  const wrap = (err) => (strict ? new TenantLookupError('Tenant lookup failed', err) : err);

  let doc;
  try {
    doc = await Domain.findOne({ hostname, status: 'active' }).select('organizationId').lean();
  } catch (err) {
    throw wrap(err);
  }

  let orgId = null;
  if (doc && doc.organizationId) {
    let orgExists;
    try {
      const Organization = require('../models/Organization');
      orgExists = await Organization.exists({ _id: doc.organizationId });
    } catch (err) {
      throw wrap(err);
    }
    if (orgExists) {
      let entitled;
      try {
        entitled = await require('./brandService').isWhiteLabelEntitled(doc.organizationId, {
          strict: true,
        });
      } catch (err) {
        if (strict) throw wrap(err);
        console.error('[domainService] entitlement lookup failed:', err.message);
        return null; // fail closed, not cached: the next request tries again
      }
      if (entitled) orgId = doc.organizationId;
    }
  }
  _setCached(key, orgId);
  return orgId;
}

/**
 * INVARIANT I1 — the base URL for every tenant-facing link.
 * Entitled org with an active primary domain → https://<hostname>;
 * otherwise the platform frontend. Cached per org (5 min).
 */
async function resolveBaseUrl(orgId) {
  const fallback = appUrl();
  if (!orgId) return fallback;
  if (!(await isCustomDomainsEnabled())) return fallback;

  const key = `base:${String(orgId)}`;
  const cached = _getCached(key);
  if (cached !== undefined) return cached;

  let baseUrl = fallback;
  try {
    const domain =
      (await Domain.findOne({ organizationId: orgId, status: 'active', isPrimary: true })
        .select('hostname')
        .lean()) ||
      // Primary got deleted but another domain is live — still theirs
      (await Domain.findOne({ organizationId: orgId, status: 'active' })
        .select('hostname')
        .lean());
    // D5: an unentitled org's host shows "not available", so links go to the platform
    if (domain && (await _isEntitled(orgId))) baseUrl = `https://${domain.hostname}`;
  } catch (err) {
    // A broken lookup must never break email sends — use the platform URL
    console.error('[domainService] resolveBaseUrl failed:', err.message);
  }

  _setCached(key, baseUrl);
  return baseUrl;
}

/**
 * CONTRACT C3 (SPEC.md): the verified tenant behind this request, or null.
 *
 * Backend trust rule (D9): the only input is the `x-tenant-host` header the
 * Next proxies forward (they set it from the middleware-validated host,
 * contract C8). The Host header and X-Forwarded-Host are never used. The
 * header is a hint, not proof: it counts only when it names an ACTIVE
 * domain of an ENTITLED org while customDomains is live. Platform hosts,
 * malformed values and unknown hosts resolve to null.
 *
 * Returns { hostname, orgId } with orgId as a string, or null. Never throws
 * by default (a lookup error resolves to null).
 *
 * D11b: with `{ strict: true }` a lookup that FAILED (flag, database or
 * entitlement error) for a request that names a candidate tenant host
 * throws a TenantLookupError (code TENANT_LOOKUP_FAILED, status 503), so
 * auth endpoints that mint or refresh a session can refuse instead of
 * minting an unpinned session. "No such tenant" is still null. Requests
 * without a usable header, or naming a platform host, are null without any
 * lookup in both modes.
 */
async function resolveTenantFromRequest(req, { strict = false } = {}) {
  let hostname;
  try {
    let raw = req && req.headers ? req.headers['x-tenant-host'] : '';
    if (Array.isArray(raw)) raw = raw[0];
    hostname = normalizeHostInput(raw);
  } catch {
    return null;
  }
  if (!hostname || hostname.length > 253 || !FQDN.test(hostname)) return null;
  if (_isReservedHost(hostname)) return null;
  try {
    const orgId = await resolveOrgByHost(hostname, { strict });
    return orgId ? { hostname, orgId: String(orgId) } : null;
  } catch (err) {
    if (strict) {
      console.error('[domainService] tenant lookup failed (strict):', err.message);
      throw isTenantLookupError(err) ? err : new TenantLookupError('Tenant lookup failed', err);
    }
    console.error('[domainService] resolveTenantFromRequest failed:', err.message);
    return null;
  }
}

/**
 * INVARIANT I1 for pre-auth flows (signup verification links): when the
 * request arrived on a verified tenant host (resolveTenantFromRequest),
 * links in the resulting emails stay on it. Otherwise the platform URL.
 *
 * RESIDUAL SCOPE (accepted): the header may name a DIFFERENT tenant's
 * active domain than the one the user is actually signing up on — for
 * anonymous signup there is no org context to cross-check, so a crafted
 * request can steer the verify link onto another (vetted, SSL'd) agency
 * domain. Impact is brand confusion, not credential theft: the link only
 * controls where the verify page opens, tokens are org-agnostic, and the
 * host pool is limited to verified paying tenants. Authenticated flows
 * that know the user's orgs should prefer resolveBaseUrl(orgId).
 */
async function resolveBaseUrlFromRequest(req) {
  const fallback = appUrl();
  try {
    const tenant = await resolveTenantFromRequest(req || { headers: {} });
    return tenant ? `https://${tenant.hostname}` : fallback;
  } catch (err) {
    // Same guarantee as resolveBaseUrl: a broken lookup must never break
    // the signup/profile flows that build email links — platform URL wins.
    console.error('[domainService] resolveBaseUrlFromRequest failed:', err.message);
    return fallback;
  }
}

/**
 * CONTRACT C3: remove every domain of an org (Cloudflare hostnames + Domain
 * rows) for org teardown. A Cloudflare delete that fails keeps its row as
 * 'removing' with the cloudflareId (it never resolves), and the daily cron
 * retries the delete before dropping the row. Never throws.
 * Returns { removed, errors } where errors lists { hostname, error }.
 */
async function removeAllForOrg(orgId) {
  const result = { removed: 0, errors: [] };
  if (!orgId) return result;
  let domains = [];
  try {
    domains = await Domain.find({ organizationId: orgId });
  } catch (err) {
    result.errors.push({ hostname: null, error: err.message });
    return result;
  }
  for (const d of domains) {
    try {
      if (await _deleteCloudflareHostname(d)) {
        await Domain.deleteOne({ _id: d._id });
        result.removed++;
      } else {
        await Domain.updateOne(
          { _id: d._id },
          {
            $set: {
              status: 'removing',
              claimed: true,
              isPrimary: false,
              statusDetail: 'Removing. The SSL hostname cleanup will be retried.',
            },
          }
        );
        result.errors.push({ hostname: d.hostname, error: 'Cloudflare hostname delete failed. The daily check retries it.' });
      }
    } catch (err) {
      result.errors.push({ hostname: d.hostname, error: err.message });
    }
  }
  clearDomainCache();
  return result;
}

/**
 * Remove one domain (the agency's Delete action). Deletes the Cloudflare
 * hostname first. If that fails, the row becomes 'removing' (keeps its
 * cloudflareId, never resolves) and the daily cron retries (DOM-7).
 * Returns { removed: true } or { removed: false, removing: true }.
 */
async function removeDomain(domain) {
  if (await _deleteCloudflareHostname(domain)) {
    await Domain.deleteOne({ _id: domain._id });
    clearDomainCache();
    return { removed: true };
  }
  await Domain.updateOne(
    { _id: domain._id },
    {
      $set: {
        status: 'removing',
        claimed: true,
        isPrimary: false,
        statusDetail: 'Removing. The SSL hostname cleanup will be retried.',
      },
    }
  );
  clearDomainCache();
  return { removed: false, removing: true };
}

module.exports = {
  resolveTenantFromRequest,
  removeAllForOrg,
  recheckDomains,
  removeDomain,
  validateHostname,
  normalizeHostInput,
  createDomain,
  dnsInstructions,
  failureMessage,
  verifyDomain,
  refreshDomainStatus,
  resolveOrgByHost,
  resolveBaseUrl,
  resolveBaseUrlFromRequest,
  isCustomDomainsEnabled,
  TenantLookupError,
  isTenantLookupError,
  clearDomainCache,
  _setDnsResolver,
  TXT_PREFIX,
  LEGACY_TXT_PREFIX,
  DEMOTE_AFTER_FAILURES,
  PENDING_CLAIM_TTL_MS,
  MAX_DOMAINS_PER_ORG,
};
