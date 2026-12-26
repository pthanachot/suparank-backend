'use strict';

/**
 * AI Audits: `latestAuditId` and `latest` on a lead, the copy the agency's
 * list sorts and filters by. Only this file writes them.
 *
 *  - They belong together: `latest` always describes `latestAuditId`.
 *  - While an audit waits or runs, `latest.state` says so and the numbers are
 *    null.
 *  - When a new check fails and the lead has an older report, both go back to
 *    that report: a failed check must not hide a report that exists.
 *
 * Every write is conditional on `latestAuditId`, so a late write of an old
 * audit never covers a newer one. What a crash loses is put right by repair().
 */

const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const { factsOf } = require('./facts');

const MINUTE = 60 * 1000;
/** All that factsOf and latestOf read. */
const FACT_FIELDS = 'leadId status finishedAt edits.hiddenRivals result.headline result.score result.summary result.rivalsAll';

function latestOf(audit) {
  const done = audit.status === 'done';
  const f = done ? factsOf(audit) : {};
  return {
    state: audit.status,
    score: f.score ?? null,
    named: f.named ?? null,
    measured: f.measured ?? null,
    topRival: f.topRival ?? null,
    topRivalNamed: f.topRivalNamed ?? null,
    finishedAt: audit.finishedAt || null,
  };
}

/** A new audit of this lead was saved: it is the latest one now. */
function attach(leadId, audit) {
  return VisibilityAuditLead.updateOne({ _id: leadId }, {
    $set: { latestAuditId: audit._id, latest: latestOf(audit), waiting: false, waitingReason: null },
  });
}

/** The audit runs. Also links a lead whose attach() was lost in a crash. */
function running(audit) {
  return VisibilityAuditLead.updateOne(
    { _id: audit.leadId, $or: [{ latestAuditId: audit._id }, { latestAuditId: null }, { waiting: true }] },
    { $set: { latestAuditId: audit._id, latest: latestOf({ status: 'running' }), waiting: false, waitingReason: null } },
  );
}

/**
 * The report is ready. The name found on the website fills an empty one. A name
 * guessed from the address does not: the next check would take it for a typed one.
 */
async function done(audit) {
  await VisibilityAuditLead.updateOne({ _id: audit.leadId, latestAuditId: audit._id }, { $set: { latest: latestOf(audit) } });
  const business = audit.result && audit.result.business;
  if (business && business.name && business.name !== business.host && !business.nameGuessed) {
    await VisibilityAuditLead.updateOne({ _id: audit.leadId, businessName: null }, { $set: { businessName: String(business.name).slice(0, 120) } });
  }
}

/** No report came out of it. */
async function failed(audit) {
  const older = await VisibilityAudit.findOne({ leadId: audit.leadId, status: 'done' })
    .sort({ createdAt: -1 }).select(FACT_FIELDS).lean();
  await VisibilityAuditLead.updateOne({ _id: audit.leadId, latestAuditId: audit._id }, {
    $set: older
      ? { latestAuditId: older._id, latest: latestOf(older) }
      : { latest: latestOf({ status: 'failed', finishedAt: audit.finishedAt }) },
  });
}

/**
 * Leads that still say "running" for an audit that ended: the process died
 * between the two writes. Looks at audits that ended in the last `sinceMs`,
 * except the last minute, where the normal path is at work.
 * @returns {Promise<number>} leads put right
 */
async function repair({ now = new Date(), sinceMs = 60 * MINUTE } = {}) {
  const from = new Date(now.getTime() - sinceMs);
  const ended = await VisibilityAudit.find({
    status: { $in: ['done', 'failed'] },
    priority: { $in: [0, 1, 2] }, // the bounds of the { status, priority, runAt } index
    runAt: { $gte: new Date(from.getTime() - 120 * MINUTE) },
    finishedAt: { $gte: from, $lte: new Date(now.getTime() - MINUTE) },
  }).select('leadId').lean();
  if (!ended.length) return 0;
  const behind = await VisibilityAuditLead.find({
    _id: { $in: ended.map((a) => a.leadId) },
    latestAuditId: { $in: ended.map((a) => a._id) },
    'latest.state': { $in: ['queued', 'running'] },
  }).select('latestAuditId').lean();
  for (const lead of behind) {
    const audit = await VisibilityAudit.findById(lead.latestAuditId).select(`${FACT_FIELDS} result.business`).lean();
    if (audit) await (audit.status === 'done' ? done(audit) : failed(audit));
  }
  return behind.length;
}

module.exports = { attach, running, done, failed, repair, latestOf };
