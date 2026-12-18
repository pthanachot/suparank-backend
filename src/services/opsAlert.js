'use strict';

/**
 * QA R9 item 2: operational alerts. B35 (the backend OpenRouter key refused,
 * so Content Audit and Writing Quality failed for every user) stayed broken
 * for four QA rounds because its only signal was a log line nobody watched.
 *
 * An alert is one OpsAlert row per key. When it opens, the team is told on
 * three channels:
 *   - a log line `[ops-alert] OPEN <key> cause=<cause> count=<n>` (Railway),
 *   - an in-app notification (type 'ops.alert') to every platform admin,
 *   - an email to OPS_ALERT_EMAILS (else the ADMIN_EMAILS addresses, else
 *     support@suparank.ai), one message per recipient, when SMTP is set.
 * While it stays open the team is told again at most every
 * OPS_ALERT_REPEAT_HOURS (default 6). The claim on lastNotifiedAt is atomic,
 * so several backend replicas notify once.
 *
 * Keys keep two questions apart (QA R9 critique):
 *   - backend.openrouter.probe: the free key check (GET /api/v1/key) says the
 *     key is invalid, over its limit or missing. Closed by the check saying ok.
 *   - backend.openrouter.calls: real Content Audit, Writing Quality or AI
 *     Tracker calls are refused (llm_auth). Closed ONLY by a successful call,
 *     because the key check can pass while completions still fail (no credit,
 *     access denied, an edge page). A boot that reads the key as ok closes
 *     nothing here.
 *   - seo-engine.openrouter.probe: the SEO engine's own key check.
 *   - seo-engine.ai-search: AI Search phrase analysis failed on 3 analyses in
 *     a row (the AI Search score depends on the SEO engine's keys, which the
 *     backend key does not cover).
 *   - connect.client-billing: SaaS mode client billing on an agency's Stripe
 *     Connect account needs a person (a refused checkout, a cancel Stripe
 *     did not take, a revoked account, an event from the wrong account).
 *     Raised by services/clientBilling.alertOps. Each cause is a one-off
 *     case, so no success closes it: it stays open, the body names the
 *     newest case (cause + ids) and the count, and the team is told again at
 *     most every repeat window. There is no admin "resolve" action yet.
 *
 * Every function here never throws and never rejects: an alert is a side
 * effect of real work. Disabled under test (tests build their own instance
 * with createOpsAlert) and skipped while the database is not connected.
 * Never carries key material: causes are short codes.
 */

const mongoose = require('mongoose');

const KEYS = Object.freeze({
  BACKEND_CALLS: 'backend.openrouter.calls',
  BACKEND_PROBE: 'backend.openrouter.probe',
  SEO_ENGINE_PROBE: 'seo-engine.openrouter.probe',
  SEO_ENGINE_AI_SEARCH: 'seo-engine.ai-search',
  CONNECT_CLIENT_BILLING: 'connect.client-billing',
  // Pricing launch (T5): the AI Tracker cost guard tripped (services/trackerCostGuard.js).
  TRACKER_COST_GUARD: 'tracker.cost-guard',
  // Tracker 2.0 (T4, tracker2-engines): the DataForSEO LLM Scraper refused the
  // account (auth, funds, access); the API fallback daily cap was reached.
  TRACKER_SCRAPER: 'tracker.llm-scraper',
  TRACKER_FALLBACK_CAP: 'tracker.api-fallback-cap',
});

// Where an alert notification takes an admin: the health board, or the
// Publishing page for the provider monitor's alerts (keys 'publish.*').
const HEALTH_LINK = '/admin-dashboard?tab=health';
const PUBLISHING_LINK = '/admin-dashboard?tab=publishing';
const COSTS_LINK = '/admin-dashboard?tab=costs';
const DEFAULT_REPEAT_HOURS = 6;
// AI Search failures in a row before seo-engine.ai-search opens: one failed
// run can be a provider blip, three in a row is a broken key or engine.
const AI_SEARCH_ALERT_STREAK = 3;
const AI_SEARCH_FAILED = ['failed', 'timeout', 'engines_unavailable'];
// A success that found nothing to close skips the next ones for this long,
// so a busy audit or tracker scan does not write on every call.
const CLEAN_CACHE_MS = 60 * 1000;
const FALLBACK_RECIPIENT = 'support@suparank.ai';

function underTest() {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

function repeatMsFromEnv() {
  const h = Number(process.env.OPS_ALERT_REPEAT_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : DEFAULT_REPEAT_HOURS) * 60 * 60 * 1000;
}

/** OPS_ALERT_EMAILS (comma list), else the ADMIN_EMAILS addresses. */
function configuredRecipients() {
  const raw = typeof process.env.OPS_ALERT_EMAILS === 'string' ? process.env.OPS_ALERT_EMAILS : '';
  const listed = raw.split(',').map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@'));
  if (listed.length) return [...new Set(listed)];
  return [...require('../utils/adminEmails').adminEmailSet()];
}

function defaultRecipients() {
  const list = configuredRecipients();
  return list.length ? list : [FALLBACK_RECIPIENT];
}

async function defaultAdminUserIds() {
  const emails = [...require('../utils/adminEmails').adminEmailSet()];
  if (!emails.length) return [];
  const User = require('../models/User');
  const users = await User.find({ email: { $in: emails } }, { _id: 1 }).lean();
  return (users || []).map((u) => u._id);
}

/** The cause as a short code ('key_missing (the variable ...)' reads key_missing). */
function causeCode(cause) {
  return String(cause == null ? '' : cause).trim().split(/\s/)[0].slice(0, 60);
}

// ─── Copy ───────────────────────────────────────────────────────
// Plain short sentences, no em dashes, no semicolons, never a key.

const BACKEND_IMPACT = 'Content Audit, Writing Quality and AI Tracker analysis fail for every user.';
const BACKEND_FIX_REPLACE = 'Replace OPENROUTER_API_KEY on the backend service in Railway (Variables), then open /health. credentials.openRouterKey.status should read ok.';

// cause → [problem (subject), what happened, what to do].
const BACKEND_CAUSES = {
  key_missing: ['the backend AI key is missing', 'OPENROUTER_API_KEY is not set on the backend service.', 'Set OPENROUTER_API_KEY on the backend service in Railway (Variables), then open /health. credentials.openRouterKey.status should read ok.'],
  missing: ['the backend AI key is missing', 'OPENROUTER_API_KEY is not set on the backend service.', 'Set OPENROUTER_API_KEY on the backend service in Railway (Variables), then open /health. credentials.openRouterKey.status should read ok.'],
  key_malformed: ['the backend AI key is malformed', 'OPENROUTER_API_KEY on the backend holds a space, a line break or another character no key contains.', 'Paste the key again in Railway (backend service, Variables), then open /health. credentials.openRouterKey.status should read ok.'],
  key_not_sent: ['the AI provider found no backend AI key', 'The AI provider found no key it can read in the request.', BACKEND_FIX_REPLACE],
  key_rejected: ['the backend AI key is refused', "The AI provider refused the backend service's OPENROUTER_API_KEY. It is wrong, revoked, disabled or expired.", BACKEND_FIX_REPLACE],
  invalid: ['the backend AI key is refused', "The AI provider refused the backend service's OPENROUTER_API_KEY. It is wrong, revoked, disabled or expired.", BACKEND_FIX_REPLACE],
  key_limit_reached: ['the backend AI key reached its spend limit', 'The key is valid but its spend limit is used up.', 'Raise the key limit on OpenRouter or replace the key, then open /health.'],
  limit_reached: ['the backend AI key reached its spend limit', 'The key is valid but its spend limit is used up.', 'Raise the key limit on OpenRouter or replace the key, then open /health.'],
  no_credit: ['the AI provider account has no credit', 'The OpenRouter account behind the backend key cannot pay for requests.', 'Add credit to the OpenRouter account, then run a Content Audit to check.'],
  access_denied: ['the AI provider denies the backend AI key', 'The provider refused this key for these requests. That is a key or account restriction, or a provider or region policy.', 'Check the key and account settings on OpenRouter, and that the audit models are allowed.'],
  edge_blocked: ['a firewall page blocks the AI provider', 'An edge or firewall page answered instead of the AI provider, so the key was not checked.', "Check the backend service's network path to openrouter.ai."],
};
const BACKEND_OTHER = ['the backend AI calls fail', 'The AI provider refused the backend requests.', 'Check OPENROUTER_API_KEY on the backend service and the backend logs.'];

// connect.client-billing (SaaS mode). cause → [problem (subject), what happened, what to do].
// The detail line (sub, account, org and workspace ids) is added to the body.
const CONNECT_IMPACT = 'A client billing case on an agency Stripe account needs a manual check.';
const CONNECT_CHECK_REFUND = "If canceled reads no_access, cancel and refund the subscription in the agency's Stripe account.";
const CONNECT_CAUSES = {
  workspace_cancel_failed: [
    'a client subscription was not canceled',
    'A client-billed workspace was deleted, moved or detached, but Stripe did not cancel its subscription.',
    "Retry the action, or cancel the subscription in the agency's Stripe account. The client may still be charged until then.",
  ],
  org_teardown_cancel_failed: [
    'client subscriptions were not canceled at org teardown',
    'An organization was deleted or suspended, but Stripe did not cancel some of its client subscriptions.',
    "Cancel the listed subscriptions in the agency's Stripe account. The clients may still be charged until then.",
  ],
  suspend_retry_exhausted: [
    'client subscriptions were not canceled at suspension',
    'An organization was suspended, but canceling its client subscriptions kept failing.',
    "Cancel the remaining subscriptions in the agency's Stripe account.",
  ],
  account_deauthorized: [
    'an agency removed the platform from its Stripe account',
    'The agency revoked our access to its Stripe account. Its client billing rows were detached and its plans turned off.',
    'Contact the agency. Its clients are still billed by Stripe until the agency cancels them itself.',
  ],
  event_account_mismatch: [
    'a Stripe event came from the wrong account',
    'A client subscription event came from a Stripe account the subscription is not bound to. It was ignored.',
    'Check the account in the detail. Repeated events can mean an agency is probing other organizations.',
  ],
  event_invalid: [
    'a Stripe event could not be processed',
    'A Connect event failed validation and was recorded without changes.',
    'Check the event in the detail and the backend logs.',
  ],
  provision_invite_conflict: [
    'a new client did not get an invite',
    'A client paid and a workspace was created, but the address already has a pending invite with another role.',
    'The agency owner was emailed. Check that the client gets access.',
  ],
  provision_invite_failed: [
    'a new client did not get an invite',
    'A client paid and a workspace was created, but the client invite could not be created or sent.',
    'The agency owner was emailed. Check that the client gets access.',
  ],
};
const CONNECT_CHECKOUT_REFUSED = {
  metadata_mismatch: 'The checkout named another organization. It was refused and recorded.',
  unknown_intent: 'The checkout carried a checkout id we never issued.',
  account_mismatch: 'The checkout came from a Stripe account that does not own it.',
  session_mismatch: 'The checkout session does not match the one we created.',
  account_unlinked: 'The client paid after the agency disconnected Stripe.',
  duplicate: 'The workspace already has a live subscription.',
  org_inactive: 'The client paid while the organization is suspended.',
  plan_missing: 'The client paid for a plan that no longer exists.',
  price_mismatch: 'The client paid a price that does not match the plan.',
  workspace_gone: 'The client paid for a workspace that no longer exists in the organization.',
  workspace_not_billable: 'The client paid for a workspace that cannot be client billed.',
};

function connectCopy(c) {
  if (CONNECT_CAUSES[c]) return CONNECT_CAUSES[c];
  if (c.startsWith('checkout_')) {
    const reason = c.slice('checkout_'.length);
    const what = CONNECT_CHECKOUT_REFUSED[reason] || 'A paid client checkout was refused.';
    if (reason === 'metadata_mismatch') {
      return ['a client checkout named another organization', what, 'Check the account in the detail. This can be an agency trying to bind into another organization.'];
    }
    return ['a client checkout was refused', `${what} The subscription was canceled and refunded where we had access.`, CONNECT_CHECK_REFUND];
  }
  return ['client billing needs a check', 'A client billing step on a Connect account failed.', 'Check the detail and the backend logs.'];
}

// Publish provider monitor (pub/SPEC.md D17): keys are
// publish.<provider>.<reasonId>, and the row's detail holds the monitor's
// sentence about the reason. The monitor's reason ids (monitor/*.js):
// wp.release.<major>_<minor>, version.* (support windows, Shopify's live
// version list), spec.changed.* (Webflow API spec), feed.* (changelogs),
// status.incident, signal.* (live traffic), traffic.error_spike,
// connections.mass_failure, monitor.<check>.failing and check.* (a check
// that could not read its source).
const PUBLISH_PROVIDER_NAMES = { wordpress: 'WordPress', webflow: 'Webflow', shopify: 'Shopify', hubspot: 'HubSpot', wix: 'Wix' };
const PUBLISH_REASON_PROBLEMS = [
  [/^wp\.release/, (p) => `a new ${p} version is out`],
  [/^(version|apiversion|api_version|support|window)/, (p) => `${p} publishing needs an API version check`],
  [/^(changelog|feed)/, (p) => `${p} posted a change that may affect publishing`],
  [/^(status|incident)/, (p) => `${p} reports an incident`],
  [/^(signal|deprecat|sunset|drift|contract|shape|spec)/, (p) => `${p} sent a sign that its API is changing`],
  [/^(error|spike|failure|traffic|connections)/, (p) => `publishing to ${p} fails for several customers`],
  [/^(monitor|check)/, (p) => `the ${p} publishing monitor cannot run one of its checks`],
];

function isPublishKey(key) {
  return typeof key === 'string' && key.startsWith('publish.');
}

/** Where the in-app notice and the email of alert `key` take an admin. */
function alertLink(key) {
  if (key === KEYS.TRACKER_COST_GUARD) return { path: COSTS_LINK, label: 'Open Costs' };
  return isPublishKey(key)
    ? { path: PUBLISHING_LINK, label: 'Open Publishing' }
    : { path: HEALTH_LINK, label: 'Open the health board' };
}

function publishAlertCopy(key, doc) {
  const [, providerId = '', ...rest] = String(key).split('.');
  const name = PUBLISH_PROVIDER_NAMES[providerId] || providerId || 'a publishing platform';
  const reasonId = rest.join('.').toLowerCase();
  const match = PUBLISH_REASON_PROBLEMS.find(([re]) => re.test(reasonId));
  const problem = match ? match[1](name) : `the ${name} publishing check found something to review`;
  const said = String((doc && doc.detail) || '').replace(/\s+/g, ' ').trim();
  const what = said ? (/[.!?]$/.test(said) ? said : `${said}.`) : 'The provider monitor found something that may break publishing.';
  return {
    problem,
    what,
    impact: `Publishing to ${name} may fail for customers.`,
    fix: 'Open Publishing in the admin dashboard to see the reason. Acknowledge it there once it is handled.',
    fixedProblem: `the ${name} publishing check is clear again`,
  };
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function fmtTime(at) {
  const d = at ? new Date(at) : null;
  if (!d || Number.isNaN(d.getTime())) return 'just now';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/**
 * The words of one alert, built from its key and the logged cause.
 * `doc` (optional): { count, firstSeenAt } for the email body.
 */
function alertCopy(key, cause, doc = {}) {
  const c = causeCode(cause);
  let problem; let what; let fix; let impact; let fixedProblem; let writerSees = '';
  if (key === KEYS.BACKEND_CALLS || key === KEYS.BACKEND_PROBE) {
    [problem, what, fix] = BACKEND_CAUSES[c] || BACKEND_OTHER;
    impact = BACKEND_IMPACT;
    fixedProblem = 'the backend AI key works again';
    const copy = require('./clientPresenter').ERROR_COPY.llm_auth;
    writerSees = copy && copy.message ? ` Writers see: "${copy.message}"` : '';
  } else if (key === KEYS.SEO_ENGINE_PROBE) {
    const missing = c === 'missing';
    problem = missing ? 'the SEO engine AI key is missing' : 'the SEO engine AI key is refused';
    what = missing ? 'OPENROUTER_API_KEY is not set on the SEO engine service.' : "The AI provider refused the SEO engine service's OPENROUTER_API_KEY.";
    impact = 'New analyses and AI Search phrases can fail.';
    fix = "Set a valid OPENROUTER_API_KEY on the SEO engine service in Railway, then open the engine's /api/health. credentialChecks.openrouter.status should read ok.";
    fixedProblem = 'the SEO engine AI key works again';
  } else if (key === KEYS.SEO_ENGINE_AI_SEARCH) {
    problem = 'AI Search phrase analysis is failing';
    what = `${AI_SEARCH_ALERT_STREAK} or more analyses in a row ended with AI Search ${c || 'failed'}.`;
    impact = 'AI Search scores cannot be computed for new analyses.';
    fix = "Check CHATGPT_SEARCH_KEY and OPENROUTER_API_KEY on the SEO engine service. The engine log line '[analyze] AI answer analysis failed' names the cause.";
    fixedProblem = 'AI Search phrase analysis works again';
  } else if (key === KEYS.CONNECT_CLIENT_BILLING) {
    [problem, what, fix] = connectCopy(c);
    impact = CONNECT_IMPACT;
    const detail = String(doc.detail || '').trim().replace(/[.\s]+$/, '');
    if (detail) what = `${what} Detail: ${detail}.`;
    fixedProblem = 'the client billing case is closed';
  } else if (key === KEYS.TRACKER_COST_GUARD) {
    problem = 'AI Tracker refresh cost is over its limit';
    const detail = String(doc.detail || '').replace(/\s+/g, ' ').trim();
    what = detail || 'The p90 cost of a scheduled refresh went over the guard limit.';
    if (c === 'p90_over_enforce') impact = 'Scheduled AI Tracker scans on API engines now run weekly.';
    else if (c === 'p90_over_override') impact = 'No cadence change: an admin set the guard to force normal.';
    else impact = 'No cadence change: the guard is in observe mode.';
    fix = 'Open Admin > Costs to see which engine moved.';
    fixedProblem = 'AI Tracker refresh cost is back under its limit';
  } else if (key === KEYS.TRACKER_SCRAPER) {
    problem = c === 'funds' ? 'the DataForSEO balance is too low for AI Tracker' : 'DataForSEO refused the AI Tracker account';
    what = c === 'funds'
      ? 'DataForSEO answered that the account has no funds.'
      : 'DataForSEO refused DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD or the account has no AI Optimization access.';
    impact = 'ChatGPT and Gemini app answers, AI Overviews and AI Mode fail. ChatGPT and Gemini use their APIs within the daily fallback cap.';
    fix = 'Check the DataForSEO account (balance and API access) and the credentials on the backend service in Railway.';
    fixedProblem = 'DataForSEO answers AI Tracker again';
  } else if (key === KEYS.TRACKER_FALLBACK_CAP) {
    problem = 'AI Tracker API fallback cap reached';
    const detail = String(doc.detail || '').replace(/\s+/g, ' ').trim();
    what = detail || "Today's ChatGPT and Gemini API fallback calls are used.";
    impact = 'ChatGPT and Gemini answers that the app scraper cannot read fail until tomorrow (UTC). Those prompts stay due.';
    fix = 'Check why the DataForSEO LLM Scraper fails (backend log "[ai-tracker] ... app answer failed"). Raise TRACKER_API_FALLBACK_DAILY_CAP only if the spend is fine.';
    fixedProblem = 'AI Tracker API fallback is under its cap again';
  } else if (isPublishKey(key)) {
    ({ problem, what, impact, fix, fixedProblem } = publishAlertCopy(key, doc));
  } else {
    problem = `${key} is failing`;
    what = 'An operational check failed.';
    impact = '';
    fix = 'Check the backend logs.';
    fixedProblem = `${key} works again`;
  }
  const count = Number(doc.count) || 0;
  const since = count > 1 ? ` ${plural(count, 'failure', 'failures')} so far.` : '';
  const body = `${impact ? `${impact} ` : ''}${what} (cause: ${c || 'unknown'}). First seen ${fmtTime(doc.firstSeenAt)}.${since} ${fix}${writerSees}`;
  return {
    title: capitalize(problem),
    subject: `SupaRank alert: ${problem}`,
    body,
    inAppBody: `${impact ? `${impact} ` : ''}${fix}`,
    resolvedTitle: `Resolved: ${fixedProblem}`,
    resolvedSubject: `SupaRank resolved: ${fixedProblem}`,
    resolvedBody: `${capitalize(fixedProblem)}. The alert "${capitalize(problem)}" is closed.`,
  };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ─── The service ────────────────────────────────────────────────

/**
 * Build an alert service. Everything it touches is injectable for tests:
 * `model` (the OpsAlert model), `sendEmail`, `emit` (notificationService),
 * `adminUserIds`, `recipients`, `mailConfigured`, `connected`, `enabled`,
 * `now`, `repeatMs`, `log`.
 */
function createOpsAlert({
  model = () => require('../models/OpsAlert'),
  sendEmail = (msg) => require('../utils/emailService').sendEmail(msg),
  emit = (n) => require('./notificationService').emit(n),
  adminUserIds = defaultAdminUserIds,
  recipients = defaultRecipients,
  mailConfigured = () => require('../config/configStatus').smtpConfigured(),
  connected = () => mongoose.connection.readyState === 1,
  enabled = () => !underTest(),
  now = () => Date.now(),
  repeatMs = repeatMsFromEnv,
  log = console,
} = {}) {
  const cleanUntil = new Map();

  async function notify(doc, kind) {
    const copy = alertCopy(doc.key, doc.cause, doc);
    if (kind === 'open') log.error(`[ops-alert] OPEN ${doc.key} cause=${causeCode(doc.cause) || 'unknown'} count=${doc.count}`);
    else log.log(`[ops-alert] RESOLVED ${doc.key}`);
    const title = kind === 'open' ? copy.title : copy.resolvedTitle;
    const text = kind === 'open' ? copy.body : copy.resolvedBody;
    const link = alertLink(doc.key);
    try {
      const ids = await adminUserIds();
      for (const userId of ids || []) {
        await emit({ userId, type: 'ops.alert', title, body: kind === 'open' ? copy.inAppBody : copy.resolvedBody, link: link.path });
      }
    } catch (e) {
      log.error(`[ops-alert] in-app notice for ${doc.key} failed (non-fatal): ${e && e.message}`);
    }
    if (!mailConfigured()) {
      log.warn(`[ops-alert] no email for ${doc.key}: SMTP is not configured (EMAIL_HOST, EMAIL_USER, EMAIL_PASSWORD)`);
      return;
    }
    const subject = kind === 'open' ? copy.subject : copy.resolvedSubject;
    const html = `<div style="font-family: Arial, sans-serif; max-width: 560px;"><p>${escapeHtml(text)}</p><p><a href="${escapeHtml(require('../config/appUrl').appUrl() + link.path)}">${escapeHtml(link.label)}</a></p></div>`;
    // One message per recipient, each `to` a string: the support@ address is
    // routed through its own transport only for a string `to`.
    for (const to of recipients() || []) {
      try {
        await sendEmail({ to, subject, html, text });
      } catch (e) {
        log.error(`[ops-alert] email for ${doc.key} to one recipient failed (non-fatal): ${e && e.message}`);
      }
    }
  }

  /**
   * One failure for `key`. Opens the alert once `threshold` failures came in
   * a row, and notifies when the repeat window allows. Resolves to the row,
   * or null when skipped or on any error.
   */
  async function raise({ key, cause = '', detail = '', threshold = 1 } = {}) {
    try {
      if (!key || !enabled() || !connected()) return null;
      cleanUntil.delete(key);
      const M = model();
      const at = new Date(now());
      const code = causeCode(cause);
      const bump = () => M.findOneAndUpdate(
        { key },
        {
          $inc: { count: 1, streak: 1 },
          $set: { lastSeenAt: at, cause: code, detail: String(detail || '').slice(0, 300), title: alertCopy(key, code).title },
          $setOnInsert: { firstSeenAt: at },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ).lean();
      // Two replicas creating the row at once: one upsert loses on the unique
      // key, and its retry updates the row the other created.
      let doc = await bump().catch((e) => {
        if (e && e.code === 11000) return bump();
        throw e;
      });
      if (!doc) return null;
      if (doc.status !== 'open') {
        if ((doc.streak || 0) < threshold) return doc;
        // A new incident. Its count starts with the failures in a row.
        doc = (await M.findOneAndUpdate(
          { key, status: { $ne: 'open' } },
          { $set: { status: 'open', firstSeenAt: at, count: doc.streak, resolvedAt: null, lastNotifiedAt: null } },
          { new: true },
        ).lean()) || doc;
      }
      const claimed = await M.findOneAndUpdate(
        { key, status: 'open', $or: [{ lastNotifiedAt: null }, { lastNotifiedAt: { $lt: new Date(now() - repeatMs()) } }] },
        { $set: { lastNotifiedAt: at } },
        { new: true },
      ).lean();
      if (claimed) await notify(claimed, 'open');
      return claimed || doc;
    } catch (e) {
      log.error(`[ops-alert] raise ${key} failed (non-fatal): ${e && e.message}`);
      return null;
    }
  }

  /**
   * A success for `key`: closes an open alert (one "resolved" notice when the
   * team was told about it) and ends a streak below the threshold. `quiet`
   * closes it without the notice (nothing was fixed: the provider monitor's
   * reason expired or turned into a more urgent one).
   * Resolves true when an open alert was closed.
   */
  async function resolve(key, { quiet = false } = {}) {
    try {
      if (!key || !enabled() || !connected()) return false;
      if ((cleanUntil.get(key) || 0) > now()) return false;
      const M = model();
      const at = new Date(now());
      // The pre-update row: was the team told?
      const prev = await M.findOneAndUpdate({ key, status: 'open' }, { $set: { status: 'resolved', resolvedAt: at, streak: 0 } }).lean();
      if (!prev) {
        await M.updateOne({ key, streak: { $gt: 0 } }, { $set: { streak: 0 } });
        cleanUntil.set(key, now() + CLEAN_CACHE_MS);
        return false;
      }
      if (quiet === true) log.log(`[ops-alert] RESOLVED ${key} quietly`);
      else if (prev.lastNotifiedAt) await notify({ ...prev, status: 'resolved', resolvedAt: at }, 'resolved');
      return true;
    } catch (e) {
      log.error(`[ops-alert] resolve ${key} failed (non-fatal): ${e && e.message}`);
      return false;
    }
  }

  /** The open alerts, newest first, for the admin health board. */
  async function listOpen() {
    try {
      if (!connected()) return [];
      const rows = await model().find({ status: 'open' }).sort({ lastSeenAt: -1 }).limit(50).lean();
      return (rows || []).map((r) => ({
        key: r.key, title: r.title, cause: r.cause, status: r.status, count: r.count || 0,
        firstSeenAt: r.firstSeenAt || null, lastSeenAt: r.lastSeenAt || null, lastNotifiedAt: r.lastNotifiedAt || null,
      }));
    } catch (e) {
      log.error(`[ops-alert] list failed (non-fatal): ${e && e.message}`);
      return [];
    }
  }

  // ─── The hooks the code calls ───
  /** A Content Audit, Writing Quality or AI Tracker call got llm_auth. */
  function noteBackendCallFailure(cause, detail) {
    // A moderation refusal of one text: the key is fine.
    if (causeCode(cause) === 'input_flagged') return Promise.resolve(null);
    return raise({ key: KEYS.BACKEND_CALLS, cause, detail });
  }
  /** One of those calls succeeded. */
  function noteBackendCallSuccess() {
    return resolve(KEYS.BACKEND_CALLS);
  }
  /** The backend key check's verdict (credentialProbe). */
  function noteBackendProbe(status) {
    if (status === 'invalid' || status === 'limit_reached' || status === 'missing') return raise({ key: KEYS.BACKEND_PROBE, cause: status });
    if (status === 'ok') return resolve(KEYS.BACKEND_PROBE);
    return Promise.resolve(null); // unreachable / unchecked say nothing about the key
  }
  /** The SEO engine's key check (its /api/health credentialChecks). */
  function noteSeoEngineProbe(status) {
    if (status === 'invalid' || status === 'missing') return raise({ key: KEYS.SEO_ENGINE_PROBE, cause: status });
    if (status === 'ok') return resolve(KEYS.SEO_ENGINE_PROBE);
    return Promise.resolve(null);
  }
  /** How the AI Search part of an analysis or a re-score ended. */
  function noteAiSearchOutcome(status) {
    if (status === 'ok') return resolve(KEYS.SEO_ENGINE_AI_SEARCH);
    if (AI_SEARCH_FAILED.includes(status)) return raise({ key: KEYS.SEO_ENGINE_AI_SEARCH, cause: status, threshold: AI_SEARCH_ALERT_STREAK });
    return Promise.resolve(null); // no_conversations: engines answered nothing, not a key problem
  }

  return {
    raise, resolve, listOpen,
    noteBackendCallFailure, noteBackendCallSuccess, noteBackendProbe, noteSeoEngineProbe, noteAiSearchOutcome,
  };
}

const defaultInstance = createOpsAlert();

module.exports = {
  ...defaultInstance,
  createOpsAlert,
  alertCopy,
  configuredRecipients,
  KEYS,
  HEALTH_LINK,
  PUBLISHING_LINK,
  AI_SEARCH_ALERT_STREAK,
};
