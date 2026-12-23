/**
 * The agency's webhook: one https address that gets our events (aud/SPEC.md
 * section 4 and D18). HighLevel, Zapier and Make read it, so the body is flat
 * and every key is always there.
 *
 * At least once: an event is a row (VisibilityAuditDelivery) that is claimed,
 * sent and closed. A crash while sending means a second send with the same
 * event id, which is what the receiver uses to drop doubles. The event id is
 * made from what happened, so calling enqueue twice stores one row.
 *
 * Retries: 1 min, 5 min, 30 min, 2 h, 12 h after a failed try, then the event
 * is failed. 410 pauses the webhook at once; 10 failed events in a row pause
 * it too. While it is paused, new events are kept as failed rows that the
 * agency can send again from the list.
 *
 * Retries run for about 15 hours, so the plan and the state of the
 * organization are checked again before every send (closedReason).
 */

const crypto = require('crypto');
const Organization = require('../../models/Organization');
const VisibilityAuditPage = require('../../models/VisibilityAuditPage');
const VisibilityAuditDelivery = require('../../models/VisibilityAuditDelivery');
const tierService = require('../tierService');
const reportEmailService = require('../reportEmailService');
const webhookHttp = require('./webhookHttp');
const brand = require('./brand');
const config = require('./config');
const { factsOf } = require('./facts');

const MINUTE = 60 * 1000;
const RETRY_AFTER_MS = Object.freeze([1 * MINUTE, 5 * MINUTE, 30 * MINUTE, 120 * MINUTE, 720 * MINUTE]);
const MAX_ATTEMPTS = RETRY_AFTER_MS.length + 1;
const PAUSE_AFTER_FAILURES = 10;
// A send takes 10 s at most, so a claim older than this was lost in a crash.
const STALE_CLAIM_MS = 2 * MINUTE;
const WORKERS = 5;
const MAX_PER_DRAIN = 200;
const LIST_SIZE = 20;

const { REASONS } = webhookHttp;
// As in events.js: nothing leaves an organization in one of these states.
const BLOCKED_LIFECYCLE = new Set(['suspending', 'suspended', 'purging', 'restoring']);

const defaults = {
  now: () => Date.now(),
  post: webhookHttp.post,
  autoKick: true,
};
let deps = { ...defaults };

// ─── Body ───────────────────────────────────────────────────────

const orNull = (v) => (v === undefined || v === '' ? null : v);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The address of a report that can be opened, else null. */
async function reportUrlOf(orgId, audit) {
  if (!audit || audit.status !== 'done' || audit.revokedAt) return null;
  const token = reportEmailService.openSecret(audit.reportTokenEnc);
  return token ? (await brand.linksFor(orgId)).report(token) : null;
}

/** The flat body. Pure: every key is present, unknown is null. */
function buildPayload({ event, eventId, occurredAt, lead = {}, audit = null, reportUrl = null }) {
  const f = factsOf(audit);
  const from = lead.attribution || {};
  return {
    event,
    event_id: eventId,
    occurred_at: new Date(occurredAt).toISOString(),
    lead_id: lead._id ? String(lead._id) : null,
    source: orNull(lead.source),
    website: lead.host ? `https://${lead.host}` : null,
    business_name: orNull(lead.businessName),
    service: orNull(lead.service),
    area: orNull(lead.area),
    country: orNull(lead.countryCode),
    email: orNull(lead.email),
    first_name: orNull(String(lead.contactName || '').trim().split(/\s+/)[0]),
    phone: orNull(lead.phone),
    marketing_consent: Boolean(lead.consent && lead.consent.marketing),
    status: orNull(lead.status),
    score: f.score,
    named_answers: f.named,
    total_answers: f.measured,
    level: f.level,
    top_competitor: f.topRival,
    top_competitor_answers: f.topRivalNamed,
    top_fix: f.topFix,
    report_url: reportUrl,
    customer_value: orNull(lead.customerValue),
    currency: orNull(lead.currency),
    utm_source: orNull(from.source),
    utm_medium: orNull(from.medium),
    utm_campaign: orNull(from.campaign),
  };
}

/** One id per thing that happened. A view or a click counts once a day. */
function eventIdFor(event, { lead, audit, at }) {
  const perDay = event === 'report.viewed' || event === 'booking.clicked';
  const perLead = event === 'lead.created' || event === 'lead.converted';
  const parts = [event, perLead || !audit ? lead._id : audit._id, ...(perDay ? [isoDay(at)] : [])];
  return `evt_${crypto.createHash('sha256').update(parts.map(String).join(':')).digest('hex').slice(0, 32)}`;
}

// ─── Signature ──────────────────────────────────────────────────

/** A new signing secret and its sealed copy. The plain one is shown once. */
function createSecret() {
  const secret = `whsec_${crypto.randomBytes(32).toString('hex')}`;
  return { secret, secretEnc: reportEmailService.sealSecret(secret) };
}

/** v1=<hex HMAC-SHA256 of "timestamp.body">. */
function signatureFor(secret, timestamp, body) {
  return `v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function headersFor(row, page, body) {
  // The time of THIS try, so a receiver can refuse old copies.
  const timestamp = String(Math.floor(deps.now() / 1000));
  const headers = { 'x-webhook-id': row.eventId, 'x-webhook-timestamp': timestamp };
  const { secretEnc } = page.webhook;
  const secret = secretEnc ? reportEmailService.openSecret(secretEnc) : null;
  if (secret) headers['x-webhook-signature'] = signatureFor(secret, timestamp, body);
  // Still sent: most tools do not check a signature, and a lost lead is worse.
  else if (secretEnc) console.error('[visibility-audit] a webhook secret cannot be opened; sent without a signature');
  return headers;
}

// ─── Queue ──────────────────────────────────────────────────────

/** The webhook is part of the plans with a public page (D1). */
async function planAllows(orgId) {
  try {
    return config.planOf(await tierService.getOrgTierConfig(orgId)).publicPage;
  } catch (err) {
    // Not knowing must not lose a lead: the event is stored, then sent.
    console.error('[visibility-audit] plan lookup for a webhook failed:', err.message);
    return true;
  }
}

/** Why lead data may not leave this organization now, or null. Shown in the list of deliveries. */
async function closedReason(orgId) {
  const org = await Organization.findById(orgId).select('lifecycleStatus').lean();
  if (!org || BLOCKED_LIFECYCLE.has(org.lifecycleStatus)) return 'The account is not active.';
  return (await planAllows(orgId)) ? null : 'Your plan does not include webhooks.';
}

/**
 * Store one event for the agency's webhook and start sending. Answers the row,
 * or null when there is no webhook to send to or the event is stored already.
 */
async function enqueue({ orgId, event, lead, audit = null }) {
  const page = await VisibilityAuditPage.findOne({ organizationId: orgId }).select('webhook').lean();
  const hook = page && page.webhook;
  if (!hook || !hook.enabled || !hook.url || !(await planAllows(orgId))) return null;

  const at = deps.now();
  const eventId = eventIdFor(event, { lead, audit, at });
  const payload = buildPayload({ event, eventId, occurredAt: at, lead, audit, reportUrl: await reportUrlOf(orgId, audit) });
  let row;
  try {
    row = await VisibilityAuditDelivery.create({
      organizationId: orgId,
      leadId: lead._id,
      auditId: audit ? audit._id : null,
      event,
      eventId,
      payload,
      runAt: new Date(at),
      ...(hook.pausedReason ? { state: 'failed', reason: REASONS.paused } : {}),
    });
  } catch (err) {
    if (err && err.code === 11000) return null;
    throw err;
  }
  if (row.state === 'pending' && deps.autoKick) {
    setImmediate(() => { drain().catch((err) => console.error('[visibility-audit] webhook drain failed:', err.message)); });
  }
  return row;
}

async function claimNext() {
  const now = deps.now();
  return VisibilityAuditDelivery.findOneAndUpdate(
    {
      $or: [
        { state: 'pending', runAt: { $lte: new Date(now) } },
        { state: 'sending', claimedAt: { $lte: new Date(now - STALE_CLAIM_MS) } },
      ],
    },
    { $set: { state: 'sending', claimedAt: new Date(now) }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, new: true }
  ).lean();
}

/** Close a claimed row. Does nothing when another worker took it over. */
function closeRow(row, set) {
  return VisibilityAuditDelivery.findOneAndUpdate(
    { _id: row._id, state: 'sending', claimedAt: row.claimedAt },
    { $set: set },
    { new: true }
  ).lean();
}

/**
 * Send one claimed row and close it. `manual` (Send test, Retry): a person is
 * looking, so a success also ends a pause and a failure is not counted.
 */
async function deliver(row, page, { manual = false, last = false } = {}) {
  const { url } = page.webhook;
  const body = JSON.stringify(row.payload);
  const answer = await deps.post(url, { headers: headersFor(row, page, body), body });
  const at = new Date(deps.now());
  // Only while the address is still the one we called.
  const samePage = { _id: page._id, 'webhook.url': url };
  const seen = { 'webhook.lastStatus': answer.status, 'webhook.lastAt': at };

  if (answer.ok) {
    await VisibilityAuditPage.updateOne(samePage, {
      $set: { ...seen, 'webhook.failures': 0, ...(manual ? { 'webhook.pausedReason': null } : {}) },
    });
    return closeRow(row, { state: 'sent', httpStatus: answer.status, reason: null, sentAt: at });
  }

  const final = last || answer.gone || row.attempts >= MAX_ATTEMPTS;
  if (final && !manual && !answer.gone) {
    const after = await VisibilityAuditPage.findOneAndUpdate(
      samePage,
      { $set: seen, $inc: { 'webhook.failures': 1 } },
      { new: true }
    ).select('webhook.failures webhook.pausedReason').lean();
    if (after && after.webhook.failures >= PAUSE_AFTER_FAILURES && !after.webhook.pausedReason) {
      await VisibilityAuditPage.updateOne({ ...samePage, 'webhook.pausedReason': null }, { $set: { 'webhook.pausedReason': 'failing' } });
    }
  } else {
    await VisibilityAuditPage.updateOne(samePage, {
      $set: { ...seen, ...(answer.gone ? { 'webhook.pausedReason': 'gone' } : {}) },
    });
  }
  return closeRow(row, {
    httpStatus: answer.status,
    reason: answer.reason,
    ...(final
      ? { state: 'failed' }
      : { state: 'pending', runAt: new Date(at.getTime() + RETRY_AFTER_MS[row.attempts - 1]) }),
  });
}

async function processRow(row) {
  const page = await VisibilityAuditPage.findOne({ organizationId: row.organizationId }).select('webhook').lean();
  const hook = page && page.webhook;
  if (!hook || !hook.url || !hook.enabled) return closeRow(row, { state: 'failed', reason: REASONS.off });
  if (hook.pausedReason) return closeRow(row, { state: 'failed', reason: REASONS.paused });
  const closed = await closedReason(row.organizationId);
  if (closed) return closeRow(row, { state: 'failed', reason: closed });
  return deliver(row, page);
}

let running = null;
let again = false;

async function drainOnce() {
  let left = MAX_PER_DRAIN;
  let sent = 0;
  const worker = async () => {
    while (left > 0) {
      left -= 1;
      const row = await claimNext();
      if (!row) return;
      try {
        const closed = await processRow(row);
        if (closed && closed.state === 'sent') sent += 1;
      } catch (err) {
        // The claim gets stale and the row is tried again.
        console.error('[visibility-audit] webhook delivery failed:', err.message);
      }
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  return sent;
}

/**
 * Send everything that is due. Called every minute and right after an event is
 * stored. One run at a time in this process; a call during a run makes it look
 * once more. Answers how many were sent.
 */
function drain() {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    let sent = 0;
    try {
      do {
        again = false;
        sent += await drainOnce();
      } while (again);
    } finally {
      running = null;
    }
    return sent;
  })();
  return running;
}

// ─── What the agency does and sees ──────────────────────────────

/** WebhookDelivery (types.ts). */
function toDelivery(row) {
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    id: String(row._id),
    event: row.event,
    state: row.state,
    attempts: row.attempts || 0,
    httpStatus: row.httpStatus == null ? null : row.httpStatus,
    reason: row.reason || null,
    createdAt: iso(row.createdAt),
    sentAt: iso(row.sentAt),
  };
}

function refusal(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/** A sample with a value in every field, so a tool can map them all. */
async function samplePayload(page, eventId, at) {
  const links = await brand.linksFor(page.organizationId);
  return {
    ...buildPayload({ event: 'test', eventId, occurredAt: at }),
    lead_id: '000000000000000000000000',
    source: 'form',
    website: 'https://example.com',
    business_name: 'Example Plumbing',
    service: 'plumber',
    area: 'Austin',
    country: 'US',
    email: 'dana@example.com',
    first_name: 'Dana',
    phone: '+1 512 555 0100',
    marketing_consent: true,
    status: 'new',
    score: 6,
    named_answers: 2,
    total_answers: 36,
    level: 'rarely',
    top_competitor: 'Sample Rival',
    top_competitor_answers: 19,
    top_fix: 'Let AI crawlers read your site',
    report_url: links.report('sample'),
    customer_value: 1500,
    currency: 'USD',
    utm_source: 'newsletter',
    utm_medium: 'email',
    utm_campaign: 'spring',
  };
}

/**
 * One direct try with a sample, no retries. Works while the webhook is off or
 * paused, so it can be checked before it goes on. Answers a WebhookDelivery.
 */
async function sendTest(page) {
  const fresh = await VisibilityAuditPage.findById(page._id).select('organizationId webhook').lean();
  if (!fresh || !fresh.webhook || !fresh.webhook.url) throw refusal(400, 'NO_WEBHOOK', 'Add a webhook address first.');
  const at = deps.now();
  const eventId = `evt_${crypto.randomBytes(16).toString('hex')}`;
  const row = await VisibilityAuditDelivery.create({
    organizationId: fresh.organizationId,
    event: 'test',
    eventId,
    payload: await samplePayload(fresh, eventId, at),
    state: 'sending',
    attempts: 1,
    runAt: new Date(at),
    claimedAt: new Date(at),
  });
  const closed = await deliver(row.toObject(), fresh, { manual: true, last: true });
  return toDelivery(closed || row);
}

/** The last 20 deliveries, newest first. */
async function list(orgId, limit = LIST_SIZE) {
  const rows = await VisibilityAuditDelivery.find({ organizationId: orgId }).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map(toDelivery);
}

/**
 * Send a failed (or still waiting) event again now, with the same event id.
 * Null when it is not this organization's. Throws 409 when it was sent or is
 * being sent, 400 when there is no address any more, 403 when the plan or the
 * account does not allow it.
 */
async function retry(orgId, deliveryId) {
  const own = { _id: deliveryId, organizationId: orgId };
  const page = await VisibilityAuditPage.findOne({ organizationId: orgId }).select('webhook').lean();
  if (!page || !page.webhook || !page.webhook.url) throw refusal(400, 'NO_WEBHOOK', 'Add a webhook address first.');
  const notNow = await closedReason(orgId);
  if (notNow) throw refusal(403, 'WEBHOOK_NOT_ALLOWED', notNow);
  const claimedAt = new Date(deps.now());
  const before = await VisibilityAuditDelivery.findOneAndUpdate(
    { ...own, state: { $in: ['failed', 'pending'] } },
    { $set: { state: 'sending', claimedAt }, $inc: { attempts: 1 } }
  ).lean();
  if (!before) {
    if (!(await VisibilityAuditDelivery.exists(own))) return null;
    throw refusal(409, 'ALREADY_SENT', 'This event was sent already.');
  }
  const row = { ...before, state: 'sending', claimedAt, attempts: before.attempts + 1 };
  // A waiting event keeps its own later tries when this one fails.
  const closed = await deliver(row, page, { manual: true, last: before.state === 'failed' });
  return toDelivery(closed || row);
}

module.exports = {
  enqueue,
  drain,
  sendTest,
  list,
  retry,
  createSecret,
  checkUrl: webhookHttp.checkUrl,
  signatureFor,
  buildPayload,
  toDelivery,
  RETRY_AFTER_MS,
  MAX_ATTEMPTS,
  PAUSE_AFTER_FAILURES,
  __setTestDeps(d) { deps = { ...deps, ...d }; },
  __resetTestDeps() { deps = { ...defaults }; },
};
