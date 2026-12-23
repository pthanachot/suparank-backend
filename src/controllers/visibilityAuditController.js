/**
 * AI Audits, the agency's side (aud/SPEC.md section 4, routes in
 * visibilityAuditRoutes). Thin: every rule is in services/visibilityAudit.
 *
 * Each handler starts with the same gate: the organization of the address, and
 * its owner or a full-access admin (SPEC D2). An assigned admin, a member and
 * a client get 403. The services then only read rows of that organization.
 *
 * Errors with a status are written for the person and sent as
 * { error, code, ... }. Anything else is a 500 with a fixed text, and the log
 * gets the kind of error and the place, never its message: a database error
 * can quote an email or a website.
 */
const { resolveOrgWithAccess } = require('./orgMemberController');
const creditService = require('../services/creditService');
const config = require('../services/visibilityAudit/config');
const convertService = require('../services/visibilityAudit/convert');
const leads = require('../services/visibilityAudit/leads');
const pageSettings = require('../services/visibilityAudit/pageSettings');
const webhooks = require('../services/visibilityAudit/webhooks');
const { refusal } = require('../services/visibilityAudit/agencyInput');

// An organization that is suspended or being deleted: nothing opens or changes.
const CLOSED = new Set(['suspending', 'suspended', 'restoring', 'purging']);
/** What an error may carry to the browser, next to `error` and `code`. */
const ERROR_FIELDS = ['field', 'blockers', 'retryAfter', 'overflowCredits', 'quota', 'addOn', 'leadId', 'businessName', 'notes'];

async function errorBody(err, { orgId, userId }) {
  const from = { ...err, ...err.extra };
  const body = { error: err.message, code: err.code };
  for (const field of ERROR_FIELDS) if (from[field] !== undefined) body[field] = from[field];
  if (err.code === 'INSUFFICIENT_CREDITS') {
    body.required = config.CREDITS_PER_AUDIT;
    // The refusal stands without it: the balance is only for the text.
    const balance = await creditService.getBalance(orgId, userId).catch(() => null);
    if (balance) body.balance = balance.total;
  }
  return body;
}

async function sendError(res, err, who) {
  if (err && err.code === 'LOCK_BUSY') {
    return res.status(409).json({ error: 'Somebody is doing this right now. Try again in a moment.', code: 'BUSY' });
  }
  if (err && err.status && err.code) {
    const body = await errorBody(err, who);
    if (body.retryAfter) res.set('Retry-After', String(body.retryAfter));
    return res.status(err.status).json(body);
  }
  const place = String((err && err.stack) || '').split('\n').find((l) => l.trim().startsWith('at ')) || '';
  console.error('[visibility-audit] request failed:', (err && err.name) || 'Error', (err && err.code) || '', place.trim());
  return res.status(500).json({ error: 'Something went wrong. Please try again.', code: 'INTERNAL' });
}

/** `run` gets { org, userId, body, req, res } and answers the JSON body, or sends its own answer. */
function route(run, { status = 200 } = {}) {
  return async (req, res) => {
    const who = { orgId: req.params.orgId, userId: req.user.userId };
    try {
      const access = await resolveOrgWithAccess(req, res, true);
      if (!access) return;
      const { org } = access;
      if (CLOSED.has(org.lifecycleStatus)) {
        throw refusal(409, 'ORG_INACTIVE', 'This organization is suspended, so its audits are not available.');
      }
      const body = await run({ org, userId: who.userId, body: req.body, req, res });
      if (!res.headersSent && body !== undefined) res.status(status).json(body);
    } catch (err) {
      if (res.headersSent) {
        console.error('[visibility-audit] request failed after its answer:', err.name, err.code || '');
        return;
      }
      await sendError(res, err, who);
    }
  };
}

function sendFile(res, { type, filename, content }) {
  res.set('Content-Type', type);
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.set('Cache-Control', 'private, no-store');
  res.send(content);
}

const leadIdOf = (req) => req.params.leadId;
const auditIdOf = (req) => req.params.auditId;

// ─── Page and settings ──────────────────────────────────────────────────────

const getOverview = route((ctx) => leads.overview(ctx));
const updatePage = route((ctx) => pageSettings.updatePage(ctx));
const rotateWebhookSecret = route((ctx) => pageSettings.rotateSecret(ctx));
const testWebhook = route(async ({ org, userId }) => webhooks.sendTest(await pageSettings.ensurePage(org, userId)));
const listDeliveries = route(async ({ org }) => ({ deliveries: await webhooks.list(org._id) }));
const retryDelivery = route(async ({ org, req }) => {
  const row = await webhooks.retry(org._id, req.params.deliveryId);
  if (!row) throw refusal(404, 'DELIVERY_NOT_FOUND', 'This event does not exist any more.');
  return row;
});

// ─── Leads ──────────────────────────────────────────────────────────────────

const listLeads = route(({ org, req }) => leads.list(org, req.query));
const exportLeads = route(async ({ org, res }) => {
  const { filename, csv } = await leads.exportCsv(org);
  sendFile(res, { type: 'text/csv; charset=utf-8', filename, content: csv });
});
const getLead = route(({ org, req }) => leads.detailOf(org, leadIdOf(req)));
const updateLead = route((ctx) => leads.update({ ...ctx, leadId: leadIdOf(ctx.req) }));
const deleteLead = route((ctx) => leads.remove({ ...ctx, leadId: leadIdOf(ctx.req) }));
const runLead = route((ctx) => leads.runLead({ ...ctx, leadId: leadIdOf(ctx.req) }), { status: 202 });

const convertPreview = route((ctx) => convertService.preview({ ...ctx, leadId: leadIdOf(ctx.req) }));
const convertLead = route(async (ctx) => {
  const { created, body } = await convertService.convert({ ...ctx, leadId: leadIdOf(ctx.req) });
  ctx.res.status(created ? 201 : 200).json(body);
});

// ─── Audits ─────────────────────────────────────────────────────────────────

const previewQuestions = route(({ body }) => leads.previewQuestions(body));
const createAudit = route((ctx) => leads.start(ctx), { status: 202 });
const createBatch = route((ctx) => leads.startBatch(ctx));
const updateEdits = route((ctx) => leads.saveEdits({ ...ctx, auditId: auditIdOf(ctx.req) }));
const setLink = route((ctx) => leads.setLink({ ...ctx, auditId: auditIdOf(ctx.req) }));
const auditPdf = route(async ({ org, req, res }) => {
  const { buffer, filename } = await leads.reportPdf({ org, auditId: auditIdOf(req) });
  sendFile(res, { type: 'application/pdf', filename, content: buffer });
});

module.exports = {
  getOverview,
  updatePage,
  rotateWebhookSecret,
  testWebhook,
  listDeliveries,
  retryDelivery,
  listLeads,
  exportLeads,
  getLead,
  updateLead,
  deleteLead,
  runLead,
  convertPreview,
  convertLead,
  previewQuestions,
  createAudit,
  createBatch,
  updateEdits,
  setLink,
  auditPdf,
};
