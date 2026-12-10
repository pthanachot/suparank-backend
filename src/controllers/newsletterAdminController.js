/**
 * Admin API for the newsletter: overview, campaigns (CRUD, preview, test,
 * schedule, send, pause, resume, cancel, report, recipients) and settings.
 * Routes: routes/adminRoutes.js BLOCK B (flat, behind adminMiddleware).
 *
 * Errors are `{ error, code? }` (plus `version` on version_conflict). The UI
 * shows `error` verbatim. Every mutation is audited (targetType 'newsletter').
 */
const campaignService = require('../services/newsletter/campaignService');
const settingsService = require('../services/newsletter/settingsService');
const links = require('../services/newsletter/links');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');

const { NewsletterError } = campaignService;
const SUBSCRIBER_STATUSES = ['pending', 'subscribed', 'unsubscribed', 'bounced', 'complained'];

// Lazy: BE-A's module, and faked in tests.
const subscriberService = () => require('../services/newsletter/subscriberService');
const systemSettings = () => require('../services/systemSettingsService');

const by = (req) => req.user?.email || '';

function sendError(res, err) {
  const status = Number(err?.status);
  if (status >= 400 && status < 500) {
    return res.status(status).json({
      error: err.message || 'Request failed.',
      ...(err.code && { code: err.code }),
      ...(err.extra || {}),
    });
  }
  console.error('[newsletter admin]', err);
  return res.status(500).json({ error: 'Something went wrong. Try again.' });
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    sendError(res, err);
  }
};

function audit(req, action, targetId, meta) {
  adminAudit.fromReq(req, {
    action,
    targetType: 'newsletter',
    targetId: targetId != null ? String(targetId) : null,
    meta: meta || null,
  });
}

// ─── settings + setup ───────────────────────────────────────────────────────

function serializeSettings(s) {
  const out = { ...s };
  delete out._id;
  delete out.__v;
  delete out.key;
  for (const k of ['createdAt', 'updatedAt']) if (out[k]) out[k] = new Date(out[k]).toISOString();
  return out;
}

/**
 * Where the newsletter's own sending domain stands, for the Settings panel and
 * the Overview checklist. Reported, never enforced: sending is not blocked on
 * it. `newsletterUrl` is the origin emailed links are built on, which moves
 * only when NEWSLETTER_URL names a different host. The Brevo webhook URL is
 * NOT part of this: it stays on the app origin for good (see links.js).
 */
function sendingDomainSetup(settings) {
  const s = settingsService.resolveSendingDomain(settings);
  return {
    fromEmail: s.fromEmail,
    domain: s.domain,
    transactionalDomain: s.transactionalDomain,
    separate: s.separate,
    configured: s.configured,
    newsletterUrl: links.newsletterOrigin(),
    linksOnOwnDomain: links.linksOnOwnDomain(),
    // Which backend env vars of the setup steps are already in place. The
    // frontend one (NEXT_PUBLIC_NEWSLETTER_HOST) is inlined at build time, so
    // only the frontend can report on it.
    envSet: {
      newsletterUrl: links.newsletterUrlConfigured(),
      emailFrom: s.envFromEmailSet,
    },
  };
}

function buildSetup(settings) {
  let webhookUrl = null;
  try {
    webhookUrl = links.brevoWebhookUrl();
  } catch (err) {
    console.error('[newsletter admin] webhook URL unavailable:', err.message);
  }
  const system = systemSettings().getSettings() || {};
  return {
    postalAddress: Boolean(String(settings.postalAddress || '').trim()),
    smtpConfigured: Boolean(process.env.EMAIL_HOST && process.env.EMAIL_USER),
    emailEnabled: system.emailNotificationsEnabled !== false,
    webhookUrl,
    fromAddress: settingsService.resolveFromEmail(settings),
    sendingDomain: sendingDomainSetup(settings),
  };
}

const getSettings = wrap(async (req, res) => {
  const settings = await settingsService.getSettings({ fresh: true });
  res.json({ settings: serializeSettings(settings), setup: buildSetup(settings) });
});

const updateSettings = wrap(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { settings } = await settingsService.updateSettings(body, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_SETTINGS_UPDATE, 'settings', { changed: Object.keys(body).slice(0, 30) });
  res.json({ settings: serializeSettings(settings), setup: buildSetup(settings) });
});

// ─── overview ───────────────────────────────────────────────────────────────

function utcDay(d) {
  return new Date(d).toISOString().slice(0, 10);
}

function normalizeCounts(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const counts = {};
  let sum = 0;
  for (const s of SUBSCRIBER_STATUSES) {
    counts[s] = Number(src[s]) || 0;
    sum += counts[s];
  }
  return { total: Number.isFinite(Number(src.total)) && src.total != null ? Number(src.total) : sum, ...counts };
}

/** 30 zero-filled UTC days ending today, whatever shape growth() returned. */
function normalizeGrowth(raw, days, now = new Date()) {
  const byDate = new Map();
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!r || !r.date) continue;
    const key = String(r.date).slice(0, 10);
    byDate.set(key, { subscribed: Number(r.subscribed) || 0, unsubscribed: Number(r.unsubscribed) || 0 });
  }
  const out = [];
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = days - 1; i >= 0; i -= 1) {
    const date = utcDay(today - i * 86400000);
    const v = byDate.get(date) || { subscribed: 0, unsubscribed: 0 };
    out.push({ date, subscribed: v.subscribed, unsubscribed: v.unsubscribed });
  }
  return out;
}

const getOverview = wrap(async (req, res) => {
  const subs = subscriberService();
  const [settings, rawCounts, rawGrowth, camp] = await Promise.all([
    settingsService.getSettings(),
    subs.counts(),
    subs.growth(30),
    campaignService.overviewCampaigns(),
  ]);
  const growth = normalizeGrowth(rawGrowth, 30);
  res.json({
    counts: normalizeCounts(rawCounts),
    last30: {
      newSubscribers: growth.reduce((n, d) => n + d.subscribed, 0),
      unsubscribes: growth.reduce((n, d) => n + d.unsubscribed, 0),
    },
    growth,
    recentCampaigns: camp.recentCampaigns,
    averages: camp.averages,
    sending: camp.sending,
    setup: buildSetup(settings),
  });
});

// ─── campaigns ──────────────────────────────────────────────────────────────

const ser = campaignService.serialize;

const listCampaigns = wrap(async (req, res) => {
  const { status, page, limit } = req.query || {};
  res.json(await campaignService.list({ status, page, limit }));
});

const createCampaign = wrap(async (req, res) => {
  const c = await campaignService.create(req.body, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_CREATE, c._id, { subject: c.subject });
  res.status(201).json({ campaign: ser(c) });
});

const previewCampaign = wrap(async (req, res) => {
  res.json(await campaignService.preview(req.body));
});

const getCampaign = wrap(async (req, res) => {
  const c = await campaignService.get(req.params.id);
  // An audience that cannot be counted (its saved segment was deleted, a rule
  // set over the size limit) must not keep the editor from opening: the count
  // is null and the editor lets the admin pick another audience.
  const [audienceCount, warnings] = await Promise.all([
    campaignService.audienceCount(c.audience).catch(() => null),
    campaignService.warningsFor(c),
  ]);
  res.json({ campaign: ser(c), audienceCount, warnings });
});

// The editor autosaves about a second after every pause in typing. Auditing
// each PATCH would bury the audit log, so text-only edits are recorded at most
// once per admin per campaign every 10 minutes. Changes to who receives the
// email or how it is tracked are always recorded.
const AUDIT_EDIT_WINDOW_MS = 10 * 60 * 1000;
const ALWAYS_AUDIT_FIELDS = ['audience', 'trackOpens', 'trackClicks'];
const lastEditAudit = new Map();

function shouldAuditEdit(req, campaignId, changed) {
  const fields = Array.isArray(changed) ? changed : Object.keys(changed || {});
  if (fields.some((f) => ALWAYS_AUDIT_FIELDS.includes(f))) return true;
  const key = `${req.user?.email || ''}:${campaignId}`;
  const now = Date.now();
  const last = lastEditAudit.get(key) || 0;
  if (now - last < AUDIT_EDIT_WINDOW_MS) return false;
  lastEditAudit.set(key, now);
  if (lastEditAudit.size > 1000) lastEditAudit.delete(lastEditAudit.keys().next().value);
  return true;
}

const updateCampaign = wrap(async (req, res) => {
  const { campaign, changed } = await campaignService.update(req.params.id, req.body, { by: by(req) });
  if (shouldAuditEdit(req, String(campaign._id), changed)) {
    audit(req, AUDIT.NEWSLETTER_CAMPAIGN_UPDATE, campaign._id, { changed, version: campaign.version });
  }
  res.json({ campaign: ser(campaign) });
});

const deleteCampaign = wrap(async (req, res) => {
  await campaignService.remove(req.params.id);
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_DELETE, req.params.id);
  res.json({ success: true });
});

const duplicateCampaign = wrap(async (req, res) => {
  const c = await campaignService.duplicate(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_CREATE, c._id, { duplicateOf: String(req.params.id) });
  res.status(201).json({ campaign: ser(c) });
});

const testCampaign = wrap(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = await campaignService.testSend(req.params.id, body.emails, { overrides: body });
  audit(req, AUDIT.NEWSLETTER_TEST_SEND, req.params.id, { sent: result.sent, failed: result.failed.length });
  res.json(result);
});

const scheduleCampaign = wrap(async (req, res) => {
  const c = await campaignService.schedule(req.params.id, req.body?.scheduledAt, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_SCHEDULE, c._id, { scheduledAt: c.scheduledAt });
  res.json({ campaign: ser(c) });
});

const unscheduleCampaign = wrap(async (req, res) => {
  const c = await campaignService.unschedule(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_SCHEDULE, c._id, { unscheduled: true });
  res.json({ campaign: ser(c) });
});

const sendCampaign = wrap(async (req, res) => {
  if (req.body?.confirm !== true) {
    throw new NewsletterError(400, 'Confirm the send first.', 'confirm_required');
  }
  const c = await campaignService.sendNow(req.params.id, { by: by(req) });
  // The send has started: a failed count only leaves it out of the audit meta.
  const audienceCount = await campaignService.audienceCount(c.audience).catch(() => null);
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_SEND, c._id, { audienceCount });
  res.json({ campaign: ser(c) });
});

const pauseCampaign = wrap(async (req, res) => {
  const c = await campaignService.pause(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_PAUSE, c._id);
  res.json({ campaign: ser(c) });
});

// No dedicated RESUME action: resuming restarts the send, audited as a send.
const resumeCampaign = wrap(async (req, res) => {
  const c = await campaignService.resume(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_SEND, c._id, { resumed: true });
  res.json({ campaign: ser(c) });
});

const cancelCampaign = wrap(async (req, res) => {
  const c = await campaignService.cancel(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_CANCEL, c._id);
  res.json({ campaign: ser(c) });
});

const campaignReport = wrap(async (req, res) => {
  const r = await campaignService.report(req.params.id);
  // `accounts`: SupaRank signups attributed to this issue (anonymous campaign
  // tag on the account, never a subscriber matched to a user). null when the
  // count was unavailable, which the UI shows as "n/a" rather than as a zero.
  res.json({ campaign: ser(r.campaign), stats: r.stats, links: r.links, timeline: r.timeline, accounts: r.accounts });
});

const campaignRecipients = wrap(async (req, res) => {
  const { status, q, page, limit, filter } = req.query || {};
  res.json(await campaignService.recipients(req.params.id, { status, q, page, limit, filter }));
});

module.exports = {
  getOverview,
  listCampaigns,
  createCampaign,
  previewCampaign,
  getCampaign,
  updateCampaign,
  deleteCampaign,
  duplicateCampaign,
  testCampaign,
  scheduleCampaign,
  unscheduleCampaign,
  sendCampaign,
  pauseCampaign,
  resumeCampaign,
  cancelCampaign,
  campaignReport,
  campaignRecipients,
  getSettings,
  updateSettings,
  // pure helpers (tests)
  _normalizeGrowth: normalizeGrowth,
  _normalizeCounts: normalizeCounts,
  _buildSetup: buildSetup,
};
