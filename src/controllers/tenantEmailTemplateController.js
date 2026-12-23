/**
 * Per-tenant email template endpoints (Phase 12, D26).
 *
 *   GET    /api/org/organizations/:orgId/email-templates                     list triggers + overrides
 *   PUT    /api/org/organizations/:orgId/email-templates/:triggerId          upsert tenant override
 *   DELETE /api/org/organizations/:orgId/email-templates/:triggerId          reset to default
 *   POST   /api/org/organizations/:orgId/email-templates/:triggerId/preview  render a draft (no send)
 *   POST   /api/org/organizations/:orgId/email-templates/:triggerId/test     send a draft to the caller
 *
 * All owner/full-admin + white-label entitlement; routes additionally sit
 * behind the whiteLabelEmail launch flag (requireFeature).
 *
 * D26: only client-facing, tenant-overridable triggers are listed or editable
 * (emailPortalController.TENANT_TEMPLATE_TRIGGERS). Saved HTML is sanitized
 * to an email allowlist, and each trigger's required placeholders must stay
 * (the invite needs {{acceptUrl}}). Preview renders with sample data and the
 * org brand; "Send test to me" goes only to the caller's own account email,
 * a few times per hour per org.
 */

const TriggerableEmailTemplate = require('../models/TriggerableEmailTemplate');
const brandService = require('../services/brandService');
const auditService = require('../services/auditService');
const { resolveOrgWithAccess } = require('./orgMemberController');
const emailPortalController = require('./emailPortalController');
const { sanitizeEmailHtml, placeholdersIn } = require('../utils/sanitizeEmailHtml');
const { subjectSafe } = require('../utils/htmlEscape');

const {
  SYSTEM_TRIGGERS,
  ORIGINAL_DEFAULT_TEMPLATES,
  TENANT_TEMPLATE_TRIGGERS,
  isOverrideStale,
  DEFAULTS_REVISED_AT,
} = emailPortalController;

// Every trigger a tenant may NOT view or override (kept as an export: tests
// and older callers read it).
const EXCLUDED_TRIGGERS = new Set(
  SYSTEM_TRIGGERS.map((t) => t.id).filter((id) => !Object.prototype.hasOwnProperty.call(TENANT_TEMPLATE_TRIGGERS, id))
);

const MAX_SUBJECT_LENGTH = 200;
const MAX_HTML_LENGTH = 50000;

// "Send test to me": per org, rolling hour. In-process (one backend today).
const TEST_SEND_LIMIT = 5;
const TEST_SEND_WINDOW_MS = 60 * 60 * 1000;
const _testSends = new Map(); // orgId → [timestamps]

const _tenantTriggers = () => SYSTEM_TRIGGERS.filter((t) => !EXCLUDED_TRIGGERS.has(t.id));
const _findTrigger = (triggerId) => _tenantTriggers().find((t) => t.id === triggerId) || null;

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

/** Variables a trigger knows about (for unknown-placeholder warnings). */
function _knownVariables(def) {
  const original = ORIGINAL_DEFAULT_TEMPLATES[def.id];
  return new Set([...(original?.variables || def.variables || []), 'preheader', 'supportEmail', 'brandName', 'logoUrl', 'primaryColor']);
}

/**
 * Validate and clean a draft. Returns { ok: true, subject, html, warnings,
 * sanitized } or { ok: false, status, body }.
 */
function _checkDraft(def, body) {
  const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
  const rawHtml = typeof body?.html === 'string' ? body.html : '';
  if (!subject || !rawHtml.trim()) {
    return { ok: false, status: 400, body: { error: 'Add a subject and the email HTML.' } };
  }
  if (/[\r\n]/.test(subject)) {
    return { ok: false, status: 400, body: { error: 'The subject must be one line.' } };
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    return { ok: false, status: 400, body: { error: `The subject can be at most ${MAX_SUBJECT_LENGTH} characters.` } };
  }
  if (rawHtml.length > MAX_HTML_LENGTH) {
    return { ok: false, status: 400, body: { error: `The HTML can be at most ${MAX_HTML_LENGTH} characters.` } };
  }
  const { html, changed } = sanitizeEmailHtml(rawHtml);
  const missing = emailPortalController.missingRequiredPlaceholders(def.id, html, '');
  if (missing.length > 0) {
    return {
      ok: false,
      status: 400,
      body: {
        error: `This email must include ${missing.map((k) => `{{${k}}}`).join(' and ')}. Without it the email does not work.`,
        code: 'MISSING_PLACEHOLDER',
        missing,
      },
    };
  }
  const known = _knownVariables(def);
  const unknown = placeholdersIn(`${subject}\n${html}`).filter((k) => !known.has(k));
  const warnings = [];
  if (unknown.length > 0) {
    warnings.push(`These placeholders are not filled in and will show as typed: ${unknown.map((k) => `{{${k}}}`).join(', ')}.`);
  }
  if (changed) warnings.push('Some HTML that email cannot use safely was removed.');
  return { ok: true, subject, html, warnings, sanitized: changed, unknownPlaceholders: unknown };
}

/** The list-shape row for one trigger. */
function _row(def, tenant, global) {
  const original = ORIGINAL_DEFAULT_TEMPLATES[def.id];
  const policy = TENANT_TEMPLATE_TRIGGERS[def.id];
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    category: def.category,
    audience: policy?.audience || 'clients',
    requiredVariables: policy?.required || [],
    variables: original?.variables || def.variables || [],
    hasTenantOverride: Boolean(tenant?.defaultSubject || tenant?.defaultHtml),
    tenantSubject: tenant?.defaultSubject || null,
    tenantHtml: tenant?.defaultHtml || null,
    // D2: their override is a snapshot of an older default. We never
    // rewrite it (it is their content), so this flag is the only way they
    // learn a newer default exists.
    overrideStale: isOverrideStale(tenant),
    // What the tenant would get without an override: global admin
    // override when set, else the hardcoded original.
    defaultSubject: global?.defaultSubject || original?.subject || '',
    defaultHtml: global?.defaultHtml || original?.html || '',
  };
}

async function _globalRow(triggerId) {
  return TriggerableEmailTemplate.findOne({
    triggerId,
    $or: [{ organizationId: null }, { organizationId: { $exists: false } }],
  }).lean();
}

// ─── GET: all customizable triggers with tenant + default content ─

const listEmailTemplates = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;

    const triggerIds = _tenantTriggers().map((t) => t.id);
    const rows = await TriggerableEmailTemplate.find({
      triggerId: { $in: triggerIds },
      $or: [
        { organizationId: org._id },
        { organizationId: null },
        { organizationId: { $exists: false } },
      ],
    }).lean();

    const tenantMap = {};
    const globalMap = {};
    for (const row of rows) {
      if (row.organizationId && String(row.organizationId) === String(org._id)) {
        tenantMap[row.triggerId] = row;
      } else {
        globalMap[row.triggerId] = row;
      }
    }

    const triggers = _tenantTriggers().map((def) => _row(def, tenantMap[def.id], globalMap[def.id]));
    res.json({ triggers, defaultsRevisedAt: DEFAULTS_REVISED_AT.toISOString() });
  } catch (error) {
    console.error('List tenant email templates error:', error);
    res.status(500).json({ error: 'Failed to load email templates' });
  }
};

// ─── PUT: upsert the tenant override ─────────────────────────────

const updateEmailTemplate = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;

    const def = _findTrigger(req.params.triggerId);
    if (!def) {
      return res.status(404).json({ error: 'This email cannot be customized.' });
    }

    const draft = _checkDraft(def, req.body);
    if (!draft.ok) return res.status(draft.status).json(draft.body);

    const saved = await TriggerableEmailTemplate.findOneAndUpdate(
      { triggerId: def.id, organizationId: org._id },
      { $set: { defaultSubject: draft.subject, defaultHtml: draft.html } },
      { upsert: true, new: true }
    );

    _audit(req, org, 'brand.email_template_update', { triggerId: def.id, sanitized: draft.sanitized });
    const global = await _globalRow(def.id).catch(() => null);
    // The full list-shape row (EML-14): the editor merges it into its list,
    // so overrideStale must be the fresh value (false: just saved).
    const tenant = {
      defaultSubject: draft.subject,
      defaultHtml: draft.html,
      updatedAt: (saved && saved.updatedAt) || new Date(),
    };
    res.json({
      success: true,
      warnings: draft.warnings,
      trigger: { ..._row(def, tenant, global), overrideStale: false },
    });
  } catch (error) {
    console.error('Update tenant email template error:', error);
    res.status(500).json({ error: 'Failed to save email template' });
  }
};

// ─── DELETE: reset to default ────────────────────────────────────

const resetEmailTemplate = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;

    const def = _findTrigger(req.params.triggerId);
    if (!def) {
      return res.status(404).json({ error: 'This email cannot be customized.' });
    }

    await TriggerableEmailTemplate.deleteOne({ triggerId: def.id, organizationId: org._id });

    _audit(req, org, 'brand.email_template_reset', { triggerId: def.id });
    res.json({ success: true, triggerId: def.id });
  } catch (error) {
    console.error('Reset tenant email template error:', error);
    res.status(500).json({ error: 'Failed to reset email template' });
  }
};

// ─── Preview + test send ─────────────────────────────────────────

const SAMPLE_ROW = (cols) =>
  `<tr>${Array.from({ length: cols }, (_, i) => `<td style="padding:8px 14px;border-bottom:1px solid #E5E7EB;">Sample ${i + 1}</td>`).join('')}</tr>`;

/** AI Audits (aud/SPEC.md): the sample lead uses the real markup builder. */
function _auditSamples(def, baseUrl) {
  if (def.id === 'visibility_audit_ready') {
    return {
      host: 'example.com',
      agencyName: 'Your agency',
      agencyLine: 'Prepared for you by Your agency. Questions? Reply to this email.',
      postalAddress: '100 Main Street, Austin, TX 78701',
      stopUrl: `${baseUrl}/audit/stop/sample`,
    };
  }
  const { headline, intro, details, talkTrack } = require('../services/visibilityAudit/emails').buildAgencyEmail({
    kind: 'ready',
    lead: {
      host: 'example.com', contactName: 'Dana Smith', email: 'dana@example.com', phone: '+1 512 555 0100',
      businessName: 'Example Plumbing', service: 'plumber', area: 'Austin',
    },
    audit: {
      result: {
        headline: 'low',
        summary: { score: 6, named: 2, measured: 36, topRival: 'Sample Rival', topRivalNamed: 19, topFix: 'Let AI crawlers read your site' },
      },
    },
  });
  return {
    headline, intro, details, talkTrack,
    leadUrl: `${baseUrl}/workspace/1/ai-audits`,
    footerNote: 'Your reply goes to Dana Smith. You get this because you manage AI Audits for your organization.',
  };
}

/** Sample values for every variable a trigger uses. URLs point at the org's base URL. */
function _sampleData(def, baseUrl, user) {
  const name = user?.name || 'Alex';
  const samples = {
    userName: name,
    loginUrl: `${baseUrl}/login`,
    inviterName: name,
    orgName: 'Your agency',
    role: 'client',
    acceptUrl: `${baseUrl}/accept-invite?token=sample`,
    workspaceName: 'Sample client',
    period: 'November 2026',
    reportUrl: def.id === 'visibility_audit_ready' ? `${baseUrl}/audit/r/sample` : `${baseUrl}/r/sample`,
    unsubscribeUrl: `${baseUrl}/report-email/unsubscribe/sample`,
    contentTitle: 'Sample article',
    editorUrl: `${baseUrl}/workspace/1`,
    trackerName: 'Sample tracker',
    domain: 'example.com',
    scanDate: 'November 1, 2026',
    promptsScanned: '10 scanned',
    visibility: 42,
    mentionRate: 30,
    shareOfVoice: 25,
    citationRate: 12,
    avgSentiment: 'Positive',
    platformRows: SAMPLE_ROW(5),
    promptRows: SAMPLE_ROW(6),
    competitorRows: SAMPLE_ROW(5),
    actionRows: SAMPLE_ROW(3),
    dashboardUrl: `${baseUrl}/workspace/1/ai-tracker`,
    siteName: 'example.com',
    scheduleName: 'weekly',
    summary: '3 new URLs',
    newList: '<p>https://example.com/new</p>',
    removedList: '<p>None</p>',
    brokenList: '<p>None</p>',
    crawlUrl: `${baseUrl}/workspace/1/sitemap`,
    ...(def.id.startsWith('visibility_audit_') ? _auditSamples(def, baseUrl) : {}),
  };
  const out = {};
  for (const v of _knownVariables(def)) {
    if (['brandName', 'supportEmail', 'logoUrl', 'primaryColor', 'preheader'].includes(v)) continue;
    out[v] = Object.prototype.hasOwnProperty.call(samples, v) ? samples[v] : `Sample ${v}`;
  }
  return out;
}

async function _baseUrl(orgId) {
  try {
    return await require('../services/domainService').resolveBaseUrl(orgId);
  } catch {
    return require('../config/appUrl').appUrl();
  }
}

/** The draft from the body, else the saved override, else the default. */
async function _draftOrCurrent(def, org, body) {
  if (body && (typeof body.subject === 'string' || typeof body.html === 'string')) {
    return _checkDraft(def, body);
  }
  const tenant = await TriggerableEmailTemplate.findOne({ triggerId: def.id, organizationId: org._id }).lean();
  const global = tenant?.defaultHtml ? null : await _globalRow(def.id);
  const row = _row(def, tenant, global);
  return {
    ok: true,
    subject: row.tenantSubject || row.defaultSubject,
    html: row.tenantHtml ? sanitizeEmailHtml(row.tenantHtml).html : row.defaultHtml,
    warnings: [],
  };
}

async function _render(def, org, draft, user) {
  const baseUrl = await _baseUrl(org._id);
  const data = _sampleData(def, baseUrl, user);
  const rendered = await emailPortalController.renderTemplatePreview(
    def.id,
    { subject: draft.subject, html: draft.html },
    org._id,
    data
  );
  return { subject: subjectSafe(rendered.subject || ''), html: rendered.html || '' };
}

/**
 * POST preview: render a draft (or the current template) with sample data
 * and the org brand. Nothing is saved or sent. Render the result in a
 * sandboxed iframe (srcdoc, sandbox="").
 */
const previewEmailTemplate = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;
    const def = _findTrigger(req.params.triggerId);
    if (!def) return res.status(404).json({ error: 'This email cannot be customized.' });

    const draft = await _draftOrCurrent(def, org, req.body);
    if (!draft.ok) return res.status(draft.status).json(draft.body);
    const rendered = await _render(def, org, draft, { name: req.user?.name });
    res.json({ subject: rendered.subject, html: rendered.html, warnings: draft.warnings || [] });
  } catch (error) {
    console.error('Preview tenant email template error:', error);
    res.status(500).json({ error: 'Failed to preview the email' });
  }
};

function _takeTestSend(orgId, now = Date.now()) {
  const key = String(orgId);
  const recent = (_testSends.get(key) || []).filter((t) => now - t < TEST_SEND_WINDOW_MS);
  if (recent.length >= TEST_SEND_LIMIT) {
    _testSends.set(key, recent);
    return Math.ceil((TEST_SEND_WINDOW_MS - (now - recent[0])) / 1000);
  }
  recent.push(now);
  _testSends.set(key, recent);
  return 0;
}

/**
 * POST test: send the draft (or the current template) to the CALLER's own
 * account email, through the org's sender identity. Never another address,
 * so this cannot be used as a relay (EML-3). Not available while
 * impersonating: it would mail the impersonated person.
 */
const sendTestEmailTemplate = async (req, res) => {
  try {
    if (req.user?.impersonatedBy) {
      return res.status(403).json({
        error: 'This action is not available while you are signed in as someone else.',
        code: 'IMPERSONATION_FORBIDDEN',
      });
    }
    const org = await _gate(req, res);
    if (!org) return;
    const def = _findTrigger(req.params.triggerId);
    if (!def) return res.status(404).json({ error: 'This email cannot be customized.' });

    const to = String(req.user?.email || '').trim().toLowerCase();
    const emailService = require('../utils/emailService');
    if (!emailService.isSingleRecipient(to)) {
      return res.status(400).json({ error: 'Your account has no email address to send the test to.' });
    }

    const draft = await _draftOrCurrent(def, org, req.body);
    if (!draft.ok) return res.status(draft.status).json(draft.body);

    const retryAfter = _takeTestSend(org._id);
    if (retryAfter > 0) {
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: `You can send ${TEST_SEND_LIMIT} test emails per hour. Try again later.`,
        code: 'TEST_SEND_LIMIT',
        retryAfter,
      });
    }

    const rendered = await _render(def, org, draft, { name: req.user?.name });
    await emailService.sendEmail({
      to,
      orgId: org._id,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
    });
    _audit(req, org, 'brand.email_template_test', { triggerId: def.id });
    res.json({ success: true, sentTo: to, warnings: draft.warnings || [] });
  } catch (error) {
    console.error('Test tenant email template error:', error);
    res.status(500).json({ error: 'The test email could not be sent. Try again in a few minutes.' });
  }
};

function _resetTestSendLimits() {
  _testSends.clear();
}

module.exports = {
  listEmailTemplates,
  updateEmailTemplate,
  resetEmailTemplate,
  previewEmailTemplate,
  sendTestEmailTemplate,
  EXCLUDED_TRIGGERS,
  TEST_SEND_LIMIT,
  _resetTestSendLimits,
};
