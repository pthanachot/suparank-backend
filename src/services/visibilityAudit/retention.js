/**
 * AI Audits retention (aud/SPEC.md D14), once a day.
 *
 *  - A lead that is not a client and that nobody touched for 24 months is
 *    deleted, with its audits and webhook rows. "Touched" is updatedAt: an
 *    edit, a new check, a report view and a booking click all move it. A
 *    client is a converted lead whose workspace is still in this organization.
 *  - A lead that said "do not contact" is emptied and hidden instead: the
 *    website stays, because D13 promises it is never audited again, the person
 *    does not.
 *  - Raw answers of audits older than 12 months are removed. The frozen result
 *    keeps the proof answer, so an old report still opens.
 *
 * Every write repeats its own condition and the audits go before their lead,
 * so replicas may overlap and a run that stops halfway is finished by the next.
 */

const Organization = require('../../models/Organization');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const VisibilityAuditDelivery = require('../../models/VisibilityAuditDelivery');
const Workspace = require('../../models/Workspace');
const config = require('./config');

const BATCH = 200;
// Bounds one run. What is left waits for the next day.
const MAX_BATCHES = 50;

/** The same moment `months` earlier (31 March minus one month = 28 February). */
function monthsBefore(now, months) {
  const d = new Date(now);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * What stays of a "do not contact" lead: its website, service and place. The
 * same values that DELETE lead writes (leads.js).
 */
const EMPTY_LEAD = Object.freeze({
  businessName: null, email: null, contactName: null, phone: null,
  consent: { marketing: false, text: null, at: null, page: null }, consentLog: [], sentFrom: null,
  attribution: { source: null, medium: null, campaign: null, referrerHost: null, embedded: false },
  customerValue: null, currency: null, notes: '', events: [], customQuestions: [],
  waiting: false, waitingReason: null, latestAuditId: null,
  latest: { state: null, score: null, named: null, measured: null, topRival: null, topRivalNamed: null, finishedAt: null },
  reportViews: 0, firstViewedAt: null, lastViewedAt: null, bookingClickedAt: null,
});

// Their data is being put away or brought back: a missing workspace proves nothing.
const MOVING_LIFECYCLE = ['suspending', 'suspended', 'purging', 'restoring'];

/**
 * The leads of `rows` that are no client any more: not converted, or the
 * client's workspace is gone or belongs to another organization.
 */
async function withoutClient(rows) {
  const converted = rows.filter((l) => l.convertedWorkspaceId || l.convertedAt);
  if (!converted.length) return rows;
  const [workspaces, moving] = await Promise.all([
    Workspace.find({ _id: { $in: converted.map((l) => l.convertedWorkspaceId).filter(Boolean) } }).select('organizationId').lean(),
    Organization.find({ _id: { $in: converted.map((l) => l.organizationId) }, lifecycleStatus: { $in: MOVING_LIFECYCLE } }).select('_id').lean(),
  ]);
  const ownerOf = new Map(workspaces.map((w) => [String(w._id), String(w.organizationId)]));
  const busy = new Set(moving.map((o) => String(o._id)));
  const isClient = (l) => (l.convertedWorkspaceId || l.convertedAt)
    && (busy.has(String(l.organizationId)) || ownerOf.get(String(l.convertedWorkspaceId)) === String(l.organizationId));
  return rows.filter((l) => !isClient(l));
}

async function expireLeads(now) {
  const stale = { updatedAt: { $lt: monthsBefore(now, config.LEAD_RETENTION_MONTHS) } };
  let leads = 0;
  let audits = 0;
  let after = null;
  for (let i = 0; i < MAX_BATCHES; i++) {
    // By id: clients stay in the table, so "the first 200" would never move on.
    const rows = await VisibilityAuditLead.find({ ...stale, ...(after && { _id: { $gt: after } }) })
      .select('organizationId convertedWorkspaceId convertedAt').sort({ _id: 1 }).limit(BATCH).lean();
    if (!rows.length) break;
    after = rows[rows.length - 1]._id;
    const ids = (await withoutClient(rows)).map((r) => r._id);
    if (ids.length) {
      const gone = await VisibilityAudit.deleteMany({ leadId: { $in: ids } });
      await VisibilityAuditDelivery.deleteMany({ leadId: { $in: ids } });
      // Emptied first: this moves updatedAt, so the delete below passes it by.
      const kept = await VisibilityAuditLead.updateMany({ ...stale, _id: { $in: ids }, doNotContact: true }, { $set: { ...EMPTY_LEAD, deletedAt: now } });
      const removed = await VisibilityAuditLead.deleteMany({ ...stale, _id: { $in: ids }, doNotContact: { $ne: true } });
      audits += gone.deletedCount || 0;
      leads += (removed.deletedCount || 0) + (kept.modifiedCount || 0);
    }
    if (rows.length < BATCH) break;
  }
  return { leads, audits };
}

async function dropRawAnswers(now) {
  const old = {
    createdAt: { $lt: monthsBefore(now, config.ANSWER_RETENTION_MONTHS) },
    answers: { $exists: true },
    active: false,
  };
  let answers = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = await VisibilityAudit.find(old).select('_id').limit(BATCH).lean();
    if (!rows.length) break;
    // timestamps off: an old report did not change for anyone who looks at it.
    const r = await VisibilityAudit.updateMany({ ...old, _id: { $in: rows.map((a) => a._id) } }, { $unset: { answers: '' } }, { timestamps: false });
    answers += r.modifiedCount || 0;
    if (rows.length < BATCH) break;
  }
  return answers;
}

/** @returns {Promise<{ leads: number, audits: number, answers: number }>} */
async function run({ now = new Date() } = {}) {
  const { leads, audits } = await expireLeads(now);
  const answers = await dropRawAnswers(now);
  return { leads, audits, answers };
}

module.exports = { run, monthsBefore, EMPTY_LEAD };
