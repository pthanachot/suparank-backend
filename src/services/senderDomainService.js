/**
 * Sender-domain ownership on the shared Brevo account (D25, EML-2, ISO-12).
 *
 * Rules:
 *   - The platform's own sending domains (EMAIL_FROM, the newsletter sender,
 *     the support relay, PLATFORM_HOSTS, the tenant fallback origin) can
 *     never be claimed, by exact match or by suffix in either direction.
 *   - A domain that already exists on the Brevo account is adopted only with
 *     the org's TXT proof: _wl-verify.<domain> = the org's token. The legacy
 *     _suparank-verify.<domain> name is still accepted.
 *   - An org that created the domain on Brevo needs no proof, unless another
 *     org also claims it (then everyone proves).
 *   - Releasing a claim deletes the Brevo domain only when this org created
 *     it and no other org claims it. A failed Brevo delete leaves a
 *     'removing' tombstone that the daily re-check retries.
 *
 * Every Brevo and DNS call here is bounded (brevoService has a 10 s timeout;
 * DNS answers come from the system resolver).
 */

const crypto = require('crypto');
const dns = require('dns');
const { domainToASCII } = require('url');
const EmailSenderDomain = require('../models/EmailSenderDomain');
const brevoService = require('./brevoService');

const PROOF_PREFIX = '_wl-verify';
const LEGACY_PROOF_PREFIX = '_suparank-verify';
const PENDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const DEFAULT_PLATFORM_HOSTS = 'app.suparank.ai,suparank.ai,www.suparank.ai';
const DEFAULT_FALLBACK_ORIGIN = 'wl.suparank.ai';
// The platform's own mail domain is reserved even if every env override
// forgets it.
const ALWAYS_RESERVED = ['suparank.ai', 'suparank.com'];

const FQDN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

let _dnsResolver = dns.promises;

/** Test hook: inject a stub resolver; pass nothing to restore the real one. */
function _setDnsResolver(resolver) {
  _dnsResolver = resolver || dns.promises;
}

function _domainOfAddress(value) {
  const s = String(value || '');
  const inBrackets = s.match(/<([^>]+)>/);
  const address = (inBrackets ? inBrackets[1] : s).trim();
  const at = address.lastIndexOf('@');
  return at > 0 ? address.slice(at + 1).trim().toLowerCase().replace(/\.$/, '') : '';
}

/**
 * Normalize what a person typed: scheme, path, port, trailing dot, case,
 * an address ("no-reply@mail.acme.com"), IDN to punycode.
 * Returns { ok: true, domain } or { ok: false, error }.
 */
function normalizeEmailDomain(input) {
  let value = String(input || '').trim().toLowerCase();
  if (!value) return { ok: false, error: 'Enter a domain, like mail.youragency.com.' };
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  if (value.includes('@')) value = value.slice(value.lastIndexOf('@') + 1);
  value = value.split(/[/?#]/)[0].split(':')[0].replace(/\.+$/, '');
  const ascii = domainToASCII(value);
  if (!ascii || !FQDN.test(ascii)) {
    return { ok: false, error: 'Enter a valid domain, like mail.youragency.com.' };
  }
  return { ok: true, domain: ascii };
}

/** Every domain the platform itself sends from or serves. */
async function platformSendingDomains() {
  const out = new Set(ALWAYS_RESERVED);
  const add = (d) => {
    const v = String(d || '').trim().toLowerCase().replace(/\.$/, '');
    if (v) out.add(v);
  };
  add(_domainOfAddress(process.env.EMAIL_FROM || 'SupaRank <no-reply@suparank.ai>'));
  add(_domainOfAddress(process.env.SUPPORT_SMTP_USER));
  for (const h of String(process.env.PLATFORM_HOSTS || DEFAULT_PLATFORM_HOSTS).split(',')) add(h);
  add(process.env.CF_FALLBACK_ORIGIN || DEFAULT_FALLBACK_ORIGIN);
  for (const h of String(process.env.PLATFORM_EMAIL_DOMAINS || '').split(',')) add(h);
  try {
    const settingsService = require('./newsletter/settingsService');
    const settings = await settingsService.getSettings();
    add(_domainOfAddress(settings && settings.fromEmail));
  } catch (err) {
    // The static list above still covers the platform defaults.
    console.error('[senderDomain] newsletter settings lookup failed:', err.message);
  }
  return out;
}

/** True when the domain is, contains or sits under a platform domain. */
async function isPlatformSendingDomain(domain) {
  const d = String(domain || '').toLowerCase();
  for (const r of await platformSendingDomains()) {
    if (d === r || d.endsWith(`.${r}`) || r.endsWith(`.${d}`)) return true;
  }
  return false;
}

function proofRecordName(domain) {
  return `${PROOF_PREFIX}.${domain}`;
}

function newToken() {
  return crypto.randomBytes(16).toString('hex');
}

/** TXT proof check on both record names. Returns { ok, detail }. Never throws. */
async function checkTxtProof(domain, token) {
  if (!token) return { ok: false, detail: 'No verification token' };
  let lastDetail = '';
  for (const prefix of [PROOF_PREFIX, LEGACY_PROOF_PREFIX]) {
    const name = `${prefix}.${domain}`;
    try {
      const records = await _dnsResolver.resolveTxt(name);
      const values = records.map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)).trim());
      if (values.includes(token)) return { ok: true, detail: '' };
      lastDetail = `TXT record ${name} does not match`;
    } catch (err) {
      lastDetail = `TXT record ${name} not found (${err.code || err.message})`;
    }
  }
  return { ok: false, detail: lastDetail };
}

/**
 * Brevo's answer for a sender domain, read tolerantly: top-level
 * verified+authenticated, or every DNS record reported ok.
 */
function isBrevoDomainVerified(info) {
  const recordStatuses = Object.values(info?.dns_records || {})
    .map((r) => String(r?.status ?? '').toLowerCase())
    .filter((s) => s !== '');
  const dnsAllOk =
    recordStatuses.length > 0 && recordStatuses.every((s) => ['verified', 'success', 'ok', 'true'].includes(s));
  return Boolean((info?.verified && info?.authenticated) || dnsAllOk);
}

/** Another org (record or legacy BrandConfig claim) also wants this domain. */
async function isContested(domain, orgId) {
  const BrandConfig = require('../models/BrandConfig');
  const [rec, legacy] = await Promise.all([
    EmailSenderDomain.exists({
      domain,
      organizationId: { $ne: orgId },
      status: { $in: ['pending', 'verified'] },
    }),
    BrandConfig.exists({ 'emailDomain.domain': domain, organizationId: { $ne: orgId } }),
  ]);
  return Boolean(rec || legacy);
}

/** A verified claim on this domain held by ANOTHER org (record or legacy). */
async function verifiedElsewhere(domain, orgId) {
  const BrandConfig = require('../models/BrandConfig');
  const [rec, legacy] = await Promise.all([
    EmailSenderDomain.exists({ domain, organizationId: { $ne: orgId }, status: 'verified' }),
    BrandConfig.exists({
      'emailDomain.domain': domain,
      'emailDomain.status': 'verified',
      organizationId: { $ne: orgId },
    }),
  ]);
  return Boolean(rec || legacy);
}

function createdByThisOrg(record, orgId) {
  return Boolean(record && record.createdByOrg && String(record.createdByOrg) === String(orgId));
}

/** True when this org must publish the TXT token before the domain verifies. */
async function proofRequired(record, orgId) {
  if (!createdByThisOrg(record, orgId)) return true;
  return isContested(record.domain, orgId);
}

/** The TXT instruction the settings page shows. */
function verificationInstruction(record, required) {
  if (!record) return null;
  return {
    type: 'TXT',
    name: proofRecordName(record.domain),
    value: record.verificationToken,
    required: Boolean(required),
  };
}

/**
 * Let go of a claim. Deletes the Brevo domain only when this org created it
 * and no other org claims it; hands the creator role to a verified claimant
 * otherwise. A failed delete leaves a 'removing' tombstone for the re-check.
 * Returns { brevoDeleted, tombstoned }. Throws only on database errors.
 */
async function releaseClaim(record) {
  const orgId = record.organizationId;
  if (!createdByThisOrg(record, orgId)) {
    await EmailSenderDomain.deleteOne({ _id: record._id });
    return { brevoDeleted: false, tombstoned: false };
  }
  if (await isContested(record.domain, orgId)) {
    // Another org still claims it: keep the Brevo domain. When that org
    // proved control (verified), it becomes the creator and may delete it.
    const verifiedOther = await EmailSenderDomain.findOne({
      domain: record.domain,
      organizationId: { $ne: orgId },
      status: 'verified',
    })
      .select('_id organizationId')
      .lean();
    if (verifiedOther) {
      await EmailSenderDomain.updateOne(
        { _id: verifiedOther._id },
        { $set: { createdByOrg: verifiedOther.organizationId } }
      );
    }
    await EmailSenderDomain.deleteOne({ _id: record._id });
    return { brevoDeleted: false, tombstoned: false };
  }
  if (!brevoService.isConfigured()) {
    await EmailSenderDomain.deleteOne({ _id: record._id });
    return { brevoDeleted: false, tombstoned: false };
  }
  try {
    await brevoService.deleteSenderDomain(record.domain);
  } catch (err) {
    if (err && err.status === 404) {
      // Already gone on Brevo: nothing left to clean.
    } else {
      console.error('[senderDomain] Brevo delete failed, will retry:', err && err.message);
      await EmailSenderDomain.updateOne(
        { _id: record._id },
        { $set: { status: 'removing', lastError: String((err && err.message) || 'delete failed').slice(0, 300) } }
      );
      return { brevoDeleted: false, tombstoned: true };
    }
  }
  await EmailSenderDomain.deleteOne({ _id: record._id });
  return { brevoDeleted: true, tombstoned: false };
}

module.exports = {
  PROOF_PREFIX,
  LEGACY_PROOF_PREFIX,
  PENDING_MAX_AGE_MS,
  normalizeEmailDomain,
  platformSendingDomains,
  isPlatformSendingDomain,
  proofRecordName,
  newToken,
  checkTxtProof,
  isBrevoDomainVerified,
  isContested,
  verifiedElsewhere,
  createdByThisOrg,
  proofRequired,
  verificationInstruction,
  releaseClaim,
  _setDnsResolver,
};
