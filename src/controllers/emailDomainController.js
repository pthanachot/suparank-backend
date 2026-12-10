/**
 * Per-tenant sender-domain endpoints (Phase 11) — Brevo-backed.
 *
 *   GET    /api/org/organizations/:orgId/email-domain          status + DNS records
 *   PUT    /api/org/organizations/:orgId/email-domain {domain} register with Brevo
 *   POST   /api/org/organizations/:orgId/email-domain/verify   ask Brevo to authenticate
 *   DELETE /api/org/organizations/:orgId/email-domain          remove
 *
 * All owner/full-admin + white-label entitlement; routes additionally sit
 * behind the whiteLabelEmail launch flag (requireFeature).
 *
 * Ownership (D25, see services/senderDomainService): every org's domain lives
 * on ONE shared Brevo account. A domain that already exists there is adopted
 * only with this org's TXT proof (_wl-verify.<domain>); the platform's own
 * sending domains are never claimable; DELETE removes the Brevo domain only
 * when this org created it and no other org claims it. Brevo's account-level
 * "authenticated" state alone never proves which org controls a domain.
 */

const brandService = require('../services/brandService');
const brevoService = require('../services/brevoService');
const auditService = require('../services/auditService');
const senderDomainService = require('../services/senderDomainService');
const EmailSenderDomain = require('../models/EmailSenderDomain');
const { sanitizeDisplayName } = require('../services/emailIdentityService');
const { resolveOrgWithAccess } = require('./orgMemberController');

const NOT_CONFIGURED = 'Email-domain verification is pending platform setup (Brevo not configured)';

/** Shared gate: owner or org-wide admin, entitled org. Writes the error response itself. */
async function _gate(req, res) {
  const result = await resolveOrgWithAccess(req, res, true);
  if (!result) return null;
  const { org, callerRole, accessScope } = result;
  if (accessScope === 'assigned' && callerRole !== 'owner') {
    res.status(403).json({ error: 'You do not have access to email settings' });
    return null;
  }
  if (!(await brandService.isWhiteLabelEntitled(org._id))) {
    res.status(403).json({
      error: 'White-label email requires the Agency plan',
      code: 'UPGRADE_REQUIRED',
    });
    return null;
  }
  return org;
}

/** D29 (defense in depth; C7 enforces it centrally too). */
function _denyImpersonation(req, res) {
  if (!req.user?.impersonatedBy) return false;
  res.status(403).json({
    error: 'This action is not available while you are signed in as someone else.',
    code: 'IMPERSONATION_FORBIDDEN',
  });
  return true;
}

function _audit(req, org, action, meta) {
  auditService.record({
    organizationId: org._id,
    userId: req.user.userId,
    actorEmail: req.user.email,
    impersonatedBy: req.user?.impersonatedBy || null,
    action,
    resourceId: org._id,
    meta,
    ip: req.ip,
  });
}

function _senderName(config) {
  return sanitizeDisplayName(config?.emailFromName || config?.productName || '') || 'Notifications';
}

/** This org's claim record for the domain; creates one for a legacy claim. */
async function _recordFor(orgId, domain) {
  let record = await EmailSenderDomain.findOne({ organizationId: orgId, domain }).lean();
  if (!record) {
    // Claimed before ownership records existed: unknown creator, so the
    // org proves control like any adopter.
    record = await EmailSenderDomain.findOneAndUpdate(
      { organizationId: orgId, domain },
      {
        $setOnInsert: {
          organizationId: orgId,
          domain,
          createdByOrg: null,
          verificationToken: senderDomainService.newToken(),
          status: 'pending',
        },
      },
      { upsert: true, new: true }
    ).lean();
  }
  return record;
}

async function _verificationView(record, orgId) {
  if (!record) return null;
  const required = await senderDomainService.proofRequired(record, orgId);
  return senderDomainService.verificationInstruction(record, required);
}

// ─── GET: current state + DNS records ────────────────────────────

const getEmailDomain = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;

    const { config } = await brandService.getBrandForOrg(org._id);
    const emailDomain = config?.emailDomain?.domain ? config.emailDomain : null;

    let dnsRecords = null;
    let brevoLookupFailed = false;
    let verification = null;
    if (emailDomain) {
      const record = await _recordFor(org._id, emailDomain.domain);
      verification = await _verificationView(record, org._id);
    }
    if (emailDomain && brevoService.isConfigured()) {
      try {
        const info = await brevoService.getSenderDomain(emailDomain.domain);
        dnsRecords = info?.dns_records || null;
        // Self-heal: sender registration is idempotent and can have failed
        // transiently at verify time — reattempt on settings visits so a
        // verified domain never sits with an unregistered from-address.
        if (emailDomain.status === 'verified') {
          brevoService
            .createSender({ name: _senderName(config), email: `no-reply@${emailDomain.domain}` })
            .catch(() => {});
        }
      } catch (err) {
        // Domain may have been removed on the Brevo side, or Brevo is down
        // (bounded by brevoService's timeout) — surface it so the UI doesn't
        // show a healthy status with no records to fix
        brevoLookupFailed = true;
        console.error('[emailDomain] Brevo status lookup failed:', err.message);
      }
    }

    res.json({
      emailDomain,
      dnsRecords,
      verification,
      brevoLookupFailed,
      brevoConfigured: brevoService.isConfigured(),
    });
  } catch (error) {
    console.error('Get email domain error:', error);
    res.status(500).json({ error: 'Failed to load email domain settings' });
  }
};

// ─── PUT: register a sender domain ───────────────────────────────

const setEmailDomain = async (req, res) => {
  try {
    if (_denyImpersonation(req, res)) return;
    const org = await _gate(req, res);
    if (!org) return;

    const validated = senderDomainService.normalizeEmailDomain(req.body?.domain);
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }
    const domain = validated.domain;

    if (await senderDomainService.isPlatformSendingDomain(domain)) {
      return res.status(400).json({
        error: 'This domain belongs to the platform. Use a domain your agency owns.',
        code: 'PLATFORM_DOMAIN',
      });
    }

    if (!brevoService.isConfigured()) {
      return res.status(503).json({ error: NOT_CONFIGURED });
    }

    const { config } = await brandService.getBrandForOrg(org._id);
    const current = config?.emailDomain?.domain || '';
    if (current && current !== domain) {
      // Replacing would strand the old domain on the shared account.
      return res.status(409).json({
        error: `Remove ${current} first. Then add the new domain.`,
        code: 'EMAIL_DOMAIN_EXISTS',
      });
    }

    // Only a VERIFIED claim blocks other orgs (a pending claim cannot squat
    // a domain: the real owner proves control with the TXT record).
    if (await senderDomainService.verifiedElsewhere(domain, org._id)) {
      return res
        .status(409)
        .json({ error: 'This domain is already connected to another organization' });
    }

    const existing = await EmailSenderDomain.findOne({ organizationId: org._id, domain }).lean();

    let dnsRecords = null;
    let createdHere = false;
    try {
      const created = await brevoService.createSenderDomain(domain);
      dnsRecords = created?.dns_records || null;
      createdHere = true;
    } catch (err) {
      // Already on the shared Brevo account: adopted. Never trusted without
      // this org's TXT proof (unless this org created it earlier).
      if (/already/i.test(err.message)) {
        try {
          const info = await brevoService.getSenderDomain(domain);
          dnsRecords = info?.dns_records || null;
        } catch (lookupErr) {
          console.error('[emailDomain] Brevo lookup after "already exists" failed:', lookupErr.message);
        }
      } else {
        return res.status(err.status && err.status < 500 ? 400 : 503).json({
          error:
            err.status && err.status < 500
              ? `The email provider rejected the domain: ${err.message}`
              : 'The email provider is not available right now. Try again in a few minutes.',
        });
      }
    }

    const createdByOrg = createdHere
      ? org._id
      : senderDomainService.createdByThisOrg(existing, org._id)
        ? org._id
        : null;
    const record = await EmailSenderDomain.findOneAndUpdate(
      { organizationId: org._id, domain },
      {
        $set: {
          status: existing?.status === 'verified' ? 'verified' : 'pending',
          createdByOrg,
          lastError: '',
        },
        $setOnInsert: {
          organizationId: org._id,
          domain,
          verificationToken: senderDomainService.newToken(),
        },
      },
      { upsert: true, new: true }
    ).lean();

    if (current !== domain) {
      await brandService.updateBrand(org._id, {
        'emailDomain.domain': domain,
        'emailDomain.status': 'pending',
        'emailDomain.providerId': 'brevo',
      });
    }

    _audit(req, org, 'brand.email_domain_add', { domain, adopted: !createdByOrg });
    const fresh = await brandService.getBrandForOrg(org._id);
    res.status(201).json({
      emailDomain: fresh.config?.emailDomain || null,
      dnsRecords,
      verification: await _verificationView(record, org._id),
    });
  } catch (error) {
    console.error('Set email domain error:', error);
    res.status(500).json({ error: 'Failed to register email domain' });
  }
};

// ─── POST verify: ask Brevo to authenticate ──────────────────────

const verifyEmailDomain = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;

    const { config } = await brandService.getBrandForOrg(org._id);
    const domain = config?.emailDomain?.domain;
    if (!domain) {
      return res.status(400).json({ error: 'No email domain configured' });
    }
    if (!brevoService.isConfigured()) {
      return res.status(503).json({ error: NOT_CONFIGURED });
    }

    const record = await _recordFor(org._id, domain);
    const verification = await _verificationView(record, org._id);

    let brevoOk = false;
    let dnsRecords = null;
    try {
      try {
        await brevoService.authenticateSenderDomain(domain);
      } catch (err) {
        // authenticate 4xx while DNS is missing: the status GET below is the
        // source of truth. Outages (timeouts, 5xx) fail now, not twice.
        if (!(err.status && err.status < 500)) throw err;
      }
      const info = await brevoService.getSenderDomain(domain);
      dnsRecords = info?.dns_records || null;
      brevoOk = senderDomainService.isBrevoDomainVerified(info);
    } catch (err) {
      return res.status(503).json({
        error: 'The email provider is not available right now. Try again in a few minutes.',
        code: err.code || 'BREVO_UNAVAILABLE',
      });
    }

    let proofOk = true;
    let proofDetail = '';
    if (verification?.required) {
      const proof = await senderDomainService.checkTxtProof(domain, record.verificationToken);
      proofOk = proof.ok;
      proofDetail = proof.detail;
    }

    const respond = async (extra = {}) => {
      const fresh = await brandService.getBrandForOrg(org._id);
      res.json({
        emailDomain: fresh.config?.emailDomain || null,
        dnsRecords,
        verification,
        ...extra,
      });
    };

    if (!brevoOk || !proofOk) {
      const message = !proofOk
        ? `Add the TXT record ${verification.name} with the value shown. Then verify again.`
        : 'The email records are not published yet. DNS changes can take up to an hour.';
      return respond({ verified: false, proofMissing: !proofOk, message, ...(proofDetail && { proofDetail }) });
    }

    if (await senderDomainService.verifiedElsewhere(domain, org._id)) {
      return res.status(409).json({ error: 'This domain is already connected to another organization' });
    }

    // Register the from-address BEFORE calling the domain verified: sends
    // from an unregistered address are refused.
    try {
      await brevoService.createSender({ name: _senderName(config), email: `no-reply@${domain}` });
    } catch (err) {
      console.error('[emailDomain] sender registration failed:', err.message);
      return res.status(503).json({
        error: 'The domain checks out, but the sender address could not be registered. Try again in a few minutes.',
        code: 'SENDER_REGISTRATION_FAILED',
      });
    }

    try {
      await EmailSenderDomain.updateOne(
        { _id: record._id },
        {
          $set: {
            status: 'verified',
            verifiedAt: new Date(),
            lastCheckedAt: new Date(),
            consecutiveFailures: 0,
            lastError: '',
          },
        }
      );
    } catch (err) {
      if (err && err.code === 11000) {
        // Another org verified it a moment earlier (unique verified index).
        return res.status(409).json({ error: 'This domain is already connected to another organization' });
      }
      throw err;
    }
    if (config.emailDomain.status !== 'verified') {
      await brandService.updateBrand(org._id, { 'emailDomain.status': 'verified' });
      _audit(req, org, 'brand.email_domain_verified', { domain });
    }
    return respond({ verified: true });
  } catch (error) {
    console.error('Verify email domain error:', error);
    res.status(500).json({ error: 'Failed to verify email domain' });
  }
};

// ─── DELETE ──────────────────────────────────────────────────────

const removeEmailDomain = async (req, res) => {
  try {
    if (_denyImpersonation(req, res)) return;
    const org = await _gate(req, res);
    if (!org) return;

    const { config } = await brandService.getBrandForOrg(org._id);
    const domain = config?.emailDomain?.domain;
    if (!domain) {
      return res.status(404).json({ error: 'No email domain configured' });
    }

    let cleanupPending = false;
    const record = await EmailSenderDomain.findOne({ organizationId: org._id, domain }).lean();
    if (record) {
      // Deletes the Brevo domain only when this org created it and nobody
      // else claims it. A failed delete is kept as a tombstone and retried
      // by the daily re-check, never silently dropped.
      const result = await senderDomainService.releaseClaim(record);
      cleanupPending = result.tombstoned;
    }

    await brandService.updateBrand(org._id, {
      'emailDomain.domain': '',
      'emailDomain.status': 'unverified',
      'emailDomain.providerId': '',
    });

    _audit(req, org, 'brand.email_domain_remove', { domain, cleanupPending });
    res.json({ success: true, cleanupPending });
  } catch (error) {
    console.error('Remove email domain error:', error);
    res.status(500).json({ error: 'Failed to remove email domain' });
  }
};

module.exports = { getEmailDomain, setEmailDomain, verifyEmailDomain, removeEmailDomain };
