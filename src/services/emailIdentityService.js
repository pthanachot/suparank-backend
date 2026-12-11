/**
 * Per-tenant sender identity (Phase 11).
 *
 * Fallback ladder for an org's outbound email FROM:
 *   1. verified sender domain  → "FromName <no-reply@agency-domain>"
 *   2. custom name only        → "FromName <platform address>"
 *   3. otherwise               → null (caller uses the platform default)
 *
 * One switch state for email (EML-12): tenant From identity AND tenant
 * templates apply only while the org is white-label entitled AND the
 * whiteLabel flag is live AND the whiteLabelEmail flag is live. Killing
 * whiteLabel therefore de-brands the From line and the templates too, not
 * only the body (getEmailBrandState is the one place this is computed;
 * emailPortalController.getTemplateForTrigger uses it as well).
 *
 * Reply-To (D15): an email sent with an entitled org's custom brand carries
 * Reply-To = that brand's support email when one is set, independent of
 * whiteLabelEmail. Never the platform support address (an empty tenant field
 * would otherwise route a client's reply to SupaRank).
 *
 * Fail-open to the platform identity by default: a broken lookup must never
 * block an email send. Client-facing sends (applyCustomTemplate marks them
 * with emailOptions.brandStrict) pass { strict: true } instead: a failed
 * brand or flag lookup throws a BrandLookupError (code BRAND_LOOKUP_FAILED,
 * retryable) so the send is retried later rather than reaching an agency's
 * client From SupaRank.
 */

const flagService = require('./flagService');

function platformFromAddress() {
  const defaultFrom = process.env.EMAIL_FROM || 'SupaRank <no-reply@suparank.ai>';
  return defaultFrom.match(/<(.+)>/)?.[1] || 'no-reply@suparank.ai';
}

// Mirrors emailService.isSingleRecipient (kept local: no require cycle).
function _isSingleAddress(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 254) return false;
  if (/[\s,;:<>()"\\[\]]/.test(value)) return false;
  const at = value.indexOf('@');
  return at > 0 && at === value.lastIndexOf('@') && at < value.length - 1 && value.slice(at + 1).includes('.');
}

/**
 * A From display name that cannot carry an address (EML-1/BRD-7). The From
 * header is an address object, so nodemailer quotes the name and commas or
 * quotes are harmless. Control characters, '<', '>' and '@' are dropped so a
 * stored name like 'Billing <no-reply@other.com> (' reads as plain text and
 * no inbox shows a forged address in the name. Max 60 characters.
 */
function sanitizeDisplayName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f<>@]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
}

/** The BrandLookupError strict callers get, whatever failed underneath. */
function _strictError(label, err) {
  const brandService = require('./brandService');
  if (err && err.code === 'BRAND_LOOKUP_FAILED') return err;
  if (typeof brandService.BrandLookupError === 'function') return new brandService.BrandLookupError(label, err);
  const out = new Error(label);
  out.code = 'BRAND_LOOKUP_FAILED';
  out.status = 503;
  out.retryable = true;
  if (err) out.cause = err;
  return out;
}

/**
 * The email switch state of an org.
 * Returns { entitled, whiteLabelLive, emailLive, brandActive, emailActive,
 *           config, brand }.
 *   brandActive  org brand applies to email bodies and Reply-To
 *   emailActive  org sender identity and tenant templates apply
 * Never throws by default (a failure reads as "all off"). With
 * { strict: true } a failed lookup throws a BrandLookupError instead.
 */
async function getEmailBrandState(orgId, { strict = false } = {}) {
  const off = {
    entitled: false,
    whiteLabelLive: false,
    emailLive: false,
    brandActive: false,
    emailActive: false,
    config: null,
    brand: null,
  };
  if (!orgId) return off;
  try {
    // Lazy require: brandService pulls tierService/models; keep this module
    // loadable from emailService (utils) without a require cycle.
    const brandService = require('./brandService');
    const opts = strict ? { strict: true } : undefined;
    const [result, whiteLabelLive, emailLive] = await Promise.all([
      brandService.getBrandForOrg(orgId, opts),
      flagService.isFlagLive('whiteLabel', opts),
      flagService.isFlagLive('whiteLabelEmail', opts),
    ]);
    const entitled = result?.entitled === true;
    const brandActive = entitled && whiteLabelLive === true;
    return {
      entitled,
      whiteLabelLive: whiteLabelLive === true,
      emailLive: emailLive === true,
      brandActive,
      emailActive: brandActive && emailLive === true,
      config: result?.config || null,
      brand: result?.brand || null,
    };
  } catch (err) {
    console.error('[emailIdentity] brand state lookup failed:', err.message);
    if (strict) throw _strictError('Email brand lookup failed', err);
    return off;
  }
}

function _identityFromState(state) {
  if (!state.emailActive || !state.config) return null;
  const { config, brand } = state;
  const rawName =
    config.emailFromName || config.productName || (brand?.isCustom ? brand.emailFromName || brand.productName : '') || '';
  const fromName = sanitizeDisplayName(rawName);
  const domainVerified = config.emailDomain?.status === 'verified' && config.emailDomain?.domain;

  if (domainVerified) {
    return {
      fromName: fromName || 'Notifications',
      fromEmail: `no-reply@${config.emailDomain.domain}`,
    };
  }
  if (fromName) {
    // Agency's name on the platform's verified address — deliverable
    // without their DNS setup, still de-SupaRanks the inbox line.
    return { fromName, fromEmail: platformFromAddress() };
  }
  return null;
}

function _replyToFromState(state) {
  if (!state.brandActive) return null;
  const candidate = state.brand?.isCustom ? state.brand.supportEmail : state.config?.supportEmail;
  const value = String(candidate || '').trim().toLowerCase();
  return _isSingleAddress(value) ? value : null;
}

/**
 * Returns { fromName, fromEmail } or null (use platform default).
 * { strict: true } (client sends): a failed lookup throws a BrandLookupError
 * instead of answering null.
 */
async function resolveSenderIdentity(orgId, { strict = false } = {}) {
  try {
    if (!orgId) return null;
    if (!(await flagService.isFlagLive('whiteLabelEmail', strict ? { strict: true } : undefined))) return null;
    return _identityFromState(await getEmailBrandState(orgId, { strict }));
  } catch (err) {
    console.error('[emailIdentity] resolve failed:', err.message);
    if (strict) throw _strictError('Sender identity lookup failed', err);
    return null;
  }
}

/**
 * Everything sendEmail needs for an org send, from one brand lookup.
 * Returns { identity: {fromName, fromEmail} | null, replyTo: string | null }.
 * { strict: true } (client sends): a failed lookup throws a BrandLookupError.
 */
async function resolveOrgEmailContext(orgId, { strict = false } = {}) {
  try {
    if (!orgId) return { identity: null, replyTo: null };
    const state = await getEmailBrandState(orgId, { strict });
    return { identity: _identityFromState(state), replyTo: _replyToFromState(state) };
  } catch (err) {
    console.error('[emailIdentity] context failed:', err.message);
    if (strict) throw _strictError('Email context lookup failed', err);
    return { identity: null, replyTo: null };
  }
}

/**
 * EML-6: a definite refusal of the SENDER at MAIL FROM (SMTP 5xx). Only this
 * case is retried with the platform sender. Timeouts and errors at or after
 * DATA are never retried: the message may already be accepted.
 */
function isSenderRejection(err) {
  const code = Number(err && err.responseCode);
  return code >= 500 && code < 600 && /^MAIL FROM/i.test(String((err && err.command) || ''));
}

// ─── Contract C4 ────────────────────────────────────────────────

const DEMOTE_AFTER_FAILURES = 3;

async function _clearBrandClaim(orgId, domain) {
  // Not brandService.updateBrand: that upserts, and teardown may already
  // have deleted the BrandConfig doc.
  const BrandConfig = require('../models/BrandConfig');
  const brandService = require('./brandService');
  await BrandConfig.updateOne(
    { organizationId: orgId, ...(domain ? { 'emailDomain.domain': domain } : {}) },
    { $set: { 'emailDomain.domain': '', 'emailDomain.status': 'unverified', 'emailDomain.providerId': '' } }
  );
  brandService.clearBrandCache(orgId);
}

/**
 * CONTRACT C4 (SPEC.md): remove the org's sender domain on org teardown.
 * Deletes the Brevo domain only when this org created it and no other org
 * claims it (D25); a failed delete is retried by recheckEmailDomains. Never
 * throws (teardown must go on); errors are logged.
 */
async function removeEmailDomainForOrg(orgId) {
  if (!orgId) return;
  try {
    const EmailSenderDomain = require('../models/EmailSenderDomain');
    const senderDomainService = require('./senderDomainService');
    const records = await EmailSenderDomain.find({ organizationId: orgId, status: { $ne: 'removing' } }).lean();
    for (const record of records) {
      try {
        await senderDomainService.releaseClaim(record);
      } catch (err) {
        console.error(`[emailIdentity] release of ${record.domain} failed:`, err.message);
      }
    }
    await _clearBrandClaim(orgId, null);
  } catch (err) {
    console.error('[emailIdentity] removeEmailDomainForOrg failed:', err.message);
  }
}

async function _notifyOwner(orgId, kind, domain) {
  try {
    const Organization = require('../models/Organization');
    const User = require('../models/User');
    const brandService = require('./brandService');
    const { sendEmail } = require('../utils/emailService');
    const { htmlEscape } = require('../utils/htmlEscape');
    const org = await Organization.findById(orgId).select('ownerId').lean();
    const owner = org?.ownerId ? await User.findById(org.ownerId).select('email').lean() : null;
    if (!owner?.email) return;
    const { brand } = await brandService.getBrandForOrg(orgId);
    const name = htmlEscape(brand?.productName || '');
    const d = htmlEscape(domain);
    const subject =
      kind === 'demoted'
        ? `Your sender domain ${domain} needs attention`
        : `Your sender domain ${domain} works again`;
    const body =
      kind === 'demoted'
        ? `<p>We could not confirm the email records for <strong>${d}</strong> for ${DEMOTE_AFTER_FAILURES} days in a row.</p>
<p>Emails now go out from the default address. Open Settings, then Emails, to check the DNS records.</p>`
        : `<p>The email records for <strong>${d}</strong> are working again.</p>
<p>Emails go out from this domain again.</p>`;
    // Platform sender on purpose: the tenant sender is the thing that broke.
    await sendEmail({
      to: owner.email,
      subject,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;">${name ? `<p><strong>${name}</strong></p>` : ''}${body}</div>`,
    });
  } catch (err) {
    console.error('[emailIdentity] owner notice failed:', err.message);
  }
}

/**
 * CONTRACT C4: daily re-check of sender domains (EML-6, D25).
 *   1. Tombstones ('removing'): retry the Brevo delete.
 *   2. Pending claims older than 14 days: released (never verified).
 *   3. Verified: ask Brevo. A definite negative (404, or not authenticated)
 *      counts a failure; after 3 in a row the domain is demoted to pending
 *      and the owner is emailed. Lookup outages change nothing. A healthy
 *      domain re-registers its sender (idempotent).
 *   4. Demoted (pending, verified before): recovered automatically once Brevo
 *      and the TXT proof (when required) pass again; the owner is emailed.
 * Returns counts. Never throws.
 */
async function recheckEmailDomains({ now = new Date() } = {}) {
  const out = { checked: 0, demoted: 0, recovered: 0, purged: 0, cleaned: 0, errors: 0 };
  let EmailSenderDomain;
  let senderDomainService;
  let brevoService;
  try {
    EmailSenderDomain = require('../models/EmailSenderDomain');
    senderDomainService = require('./senderDomainService');
    brevoService = require('./brevoService');
  } catch (err) {
    console.error('[emailIdentity] recheck setup failed:', err.message);
    return out;
  }
  if (!brevoService.isConfigured()) return out;

  // 1. Tombstones
  try {
    const tombstones = await EmailSenderDomain.find({ status: 'removing' }).lean();
    for (const t of tombstones) {
      try {
        const res = await senderDomainService.releaseClaim(t);
        if (!res.tombstoned) out.cleaned += 1;
      } catch (err) {
        out.errors += 1;
        console.error('[emailIdentity] tombstone retry failed:', err.message);
      }
    }
  } catch (err) {
    out.errors += 1;
    console.error('[emailIdentity] tombstone scan failed:', err.message);
  }

  // 2. Stale pending claims (never verified)
  try {
    const cutoff = new Date(now.getTime() - senderDomainService.PENDING_MAX_AGE_MS);
    const stale = await EmailSenderDomain.find({
      status: 'pending',
      verifiedAt: null,
      createdAt: { $lt: cutoff },
    }).lean();
    for (const s of stale) {
      try {
        await senderDomainService.releaseClaim(s);
        const BrandConfig = require('../models/BrandConfig');
        await BrandConfig.updateOne(
          { organizationId: s.organizationId, 'emailDomain.domain': s.domain, 'emailDomain.status': { $ne: 'verified' } },
          { $set: { 'emailDomain.domain': '', 'emailDomain.status': 'unverified', 'emailDomain.providerId': '' } }
        );
        require('./brandService').clearBrandCache(s.organizationId);
        out.purged += 1;
      } catch (err) {
        out.errors += 1;
        console.error('[emailIdentity] stale claim purge failed:', err.message);
      }
    }
  } catch (err) {
    out.errors += 1;
    console.error('[emailIdentity] stale scan failed:', err.message);
  }

  // 3 + 4. Verified and demoted
  let records = [];
  try {
    records = await EmailSenderDomain.find({
      $or: [{ status: 'verified' }, { status: 'pending', verifiedAt: { $ne: null } }],
    }).lean();
  } catch (err) {
    out.errors += 1;
    console.error('[emailIdentity] recheck scan failed:', err.message);
    return out;
  }

  for (const rec of records) {
    out.checked += 1;
    let info = null;
    let negative = false;
    try {
      info = await brevoService.getSenderDomain(rec.domain);
      negative = !senderDomainService.isBrevoDomainVerified(info);
    } catch (err) {
      if (err && err.status === 404) {
        negative = true;
      } else {
        // Outage or timeout: no verdict today.
        await EmailSenderDomain.updateOne(
          { _id: rec._id },
          { $set: { lastCheckedAt: now, lastError: String(err?.message || '').slice(0, 300) } }
        ).catch(() => {});
        continue;
      }
    }

    try {
      if (rec.status === 'verified') {
        if (!negative) {
          await EmailSenderDomain.updateOne(
            { _id: rec._id },
            { $set: { lastCheckedAt: now, consecutiveFailures: 0, lastError: '' } }
          );
          await _registerSender(rec.organizationId, rec.domain, brevoService);
          continue;
        }
        const failures = (rec.consecutiveFailures || 0) + 1;
        if (failures < DEMOTE_AFTER_FAILURES) {
          await EmailSenderDomain.updateOne(
            { _id: rec._id },
            { $set: { lastCheckedAt: now, consecutiveFailures: failures, lastError: 'Brevo does not report the domain as authenticated' } }
          );
          continue;
        }
        await EmailSenderDomain.updateOne(
          { _id: rec._id },
          { $set: { status: 'pending', lastCheckedAt: now, consecutiveFailures: failures } }
        );
        await _setBrandStatus(rec.organizationId, rec.domain, 'pending');
        out.demoted += 1;
        await _notifyOwner(rec.organizationId, 'demoted', rec.domain);
      } else {
        // Demoted earlier: recover when everything passes again.
        if (negative) {
          await EmailSenderDomain.updateOne({ _id: rec._id }, { $set: { lastCheckedAt: now } });
          continue;
        }
        if (await senderDomainService.proofRequired(rec, rec.organizationId)) {
          const proof = await senderDomainService.checkTxtProof(rec.domain, rec.verificationToken);
          if (!proof.ok) {
            await EmailSenderDomain.updateOne({ _id: rec._id }, { $set: { lastCheckedAt: now, lastError: proof.detail } });
            continue;
          }
        }
        if (await senderDomainService.verifiedElsewhere(rec.domain, rec.organizationId)) continue;
        await EmailSenderDomain.updateOne(
          { _id: rec._id },
          { $set: { status: 'verified', lastCheckedAt: now, consecutiveFailures: 0, lastError: '' } }
        );
        await _setBrandStatus(rec.organizationId, rec.domain, 'verified');
        await _registerSender(rec.organizationId, rec.domain, brevoService);
        out.recovered += 1;
        await _notifyOwner(rec.organizationId, 'recovered', rec.domain);
      }
    } catch (err) {
      out.errors += 1;
      console.error(`[emailIdentity] recheck of ${rec.domain} failed:`, err.message);
    }
  }
  return out;
}

async function _setBrandStatus(orgId, domain, status) {
  const BrandConfig = require('../models/BrandConfig');
  await BrandConfig.updateOne(
    { organizationId: orgId, 'emailDomain.domain': domain },
    { $set: { 'emailDomain.status': status } }
  );
  require('./brandService').clearBrandCache(orgId);
}

async function _registerSender(orgId, domain, brevoService) {
  try {
    const { config, brand } = await require('./brandService').getBrandForOrg(orgId);
    const name =
      sanitizeDisplayName(config?.emailFromName || config?.productName || brand?.productName || '') || 'Notifications';
    await brevoService.createSender({ name, email: `no-reply@${domain}` });
  } catch (err) {
    console.error('[emailIdentity] sender registration failed:', err.message);
  }
}

module.exports = {
  resolveSenderIdentity,
  resolveOrgEmailContext,
  getEmailBrandState,
  sanitizeDisplayName,
  isSenderRejection,
  platformFromAddress,
  removeEmailDomainForOrg,
  recheckEmailDomains,
  DEMOTE_AFTER_FAILURES,
};
