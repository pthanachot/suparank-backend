/**
 * Client Dashboard: HTTP for the signed in routes (clientDashboardRoutes) and
 * the client link (dashboardPublicRoutes). The work is in services/dashboards.
 *
 * The role `client` uses the same read routes as the team and gets only
 * published dashboards in the form of the client link: no draft, no sources,
 * no address of the link.
 */

const service = require('../services/dashboards/service');
const links = require('../services/dashboards/share');
const view = require('../services/dashboards/publicView');
const auditService = require('../services/auditService');
const domainService = require('../services/domainService');
const { resolveWorkspaceAccess } = require('../middleware/permissions');
const { roleHasPermission } = require('../middleware/orgWideManage');
const { isPaidOrg } = require('../middleware/requirePaidPlan');
const { visitorKey } = require('../utils/visitorKey');
const catalog = require('../config/dashboardCatalog.json');

const OUR_FAULT = 'Something went wrong. Try again in a moment.';

/** A refusal as JSON, or a plain 500 that says nothing about the server. */
function answerError(res, err, where) {
  if (res.headersSent) return undefined;
  if (err && err.status && err.code) {
    if (err.status >= 500 || err.retryAfter) res.set('Retry-After', String(err.retryAfter || 10));
    return res.status(err.status).json({
      error: err.status >= 500 ? OUR_FAULT : err.message,
      code: err.code,
      ...(err.path ? { path: err.path } : {}),
      ...(err.field ? { field: err.field } : {}),
      ...(err.current ? { current: err.current } : {}),
      ...(err.brand ? { brand: err.brand } : {}),
    });
  }
  console.error(`[dashboards] ${where}:`, err);
  return res.status(500).json({ error: OUR_FAULT, code: 'SERVER_ERROR' });
}

const handle = (where, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    answerError(res, err, where);
  }
};

const isClient = (req) => req.workspaceRole === 'client';
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const userOf = (req) => (req.user && req.user.userId) || null;

function audit(req, action, resourceId, meta = {}, extra = {}) {
  Promise.resolve(auditService.fromReq(req, { action: `dashboard.${action}`, resource: 'dashboard', resourceId, meta, ...extra })).catch(() => {});
}

/** Usage counters. Never a name, a token or a number of a client. */
function observe(event, workspace, payload = {}, userId = null) {
  try {
    // Loaded on first use: the telemetry controller is not needed to answer.
    Promise.resolve(require('./observeController').recordObservation(event, {
      workspaceNumber: workspace.workspaceNumber,
      orgId: workspace.organizationId || null,
      ...payload,
    }, userId)).catch(() => {});
  } catch { /* counting never breaks an answer */ }
}

/** What this role may do, and whether the plan covers it. */
async function canOf(req) {
  const role = req.workspaceRole;
  const [entitled, edit, share] = await Promise.all([
    isPaidOrg(req.workspace.organizationId),
    roleHasPermission(role, 'dashboards', 'use'),
    roleHasPermission(role, 'dashboards', 'manage'),
  ]);
  return { entitled, edit, share };
}

async function linkFor(req, row, canShare) {
  if (!row) return null;
  const baseUrl = canShare ? await domainService.resolveBaseUrl(req.workspace.organizationId || null) : '';
  return links.linkInfo(row, { baseUrl, address: canShare });
}

// ─── Signed in ──────────────────────────────────────────────────

const list = handle('list', async (req, res) => {
  const can = await canOf(req);
  if (isClient(req)) {
    const dashboards = await service.listForClient(req.workspace, { entitled: can.entitled });
    return res.json({ dashboards, can, sources: null });
  }
  const [dashboards, sources] = await Promise.all([
    service.list(req.workspace, { entitled: can.entitled, withMail: can.share }),
    // ?site= : the sources and connections of another website of this workspace.
    can.edit ? service.listSources(req.workspace._id, { siteId: service.isId(req.query.site) ? req.query.site : null }) : null,
  ]);
  const states = sources ? await service.connectionStates(req.workspace, sources.suggested) : {};
  return res.json({ dashboards, can, sources: sources ? { ...sources, states } : null });
});

const getCatalog = (req, res) => res.json(catalog);

const get = handle('get', async (req, res) => {
  // Read beside the rights. Nothing of it is used before they are known.
  const loading = service.mustLoad(req.workspace, req.params.dashboardId);
  loading.catch(() => {}); // told below
  const can = await canOf(req);
  if (isClient(req)) {
    const row = await publishedRow(req, can, loading);
    const [brand, engines] = await Promise.all([
      view.brandOf(req.workspace.organizationId),
      publishedEngines(req.workspace, row),
    ]);
    return res.json({ dashboard: { id: String(row._id), ...view.payload(row, brand, { engines }) }, share: null, brand, can, states: {} });
  }
  const row = await loading;
  const [share, brand, [sources, states, engines]] = await Promise.all([
    links.currentLink(row._id).then((link) => linkFor(req, link, can.share)),
    // The editor opens without a brand rather than not at all.
    view.brandOf(req.workspace.organizationId).catch(() => null),
    service.liveSources(req.workspace._id, row.sources).then(async (live) => [live, ...await Promise.all([
      service.connectionStates(req.workspace, live),
      service.enginesOf(req.workspace._id, live.monitorId),
    ])]),
  ]);
  return res.json({
    dashboard: { ...service.toRecord(row), status: service.statusOf(row, { entitled: can.entitled, link: share }) },
    share,
    brand,
    can,
    states,
    engines,
    // Deleted since they were chosen. The editor asks for another one.
    gone: service.goneSources(row.sources, sources),
  });
});

/** The published dashboard a signed in client may see. A draft does not exist for them. */
async function publishedRow(req, can, loading = service.mustLoad(req.workspace, req.params.dashboardId)) {
  const row = await loading;
  if (!row.published) throw service.notFound();
  if (!can.entitled) throw service.fail(410, 'dashboard_paused', 'This page is paused.');
  return row;
}

const create = handle('create', async (req, res) => {
  const dashboard = await service.create(req.workspace, bodyOf(req), userOf(req));
  audit(req, 'create', dashboard.id, { name: dashboard.name, templateKey: dashboard.templateKey });
  observe('dashboard_created', req.workspace, { templateKey: dashboard.templateKey, tabs: dashboard.draft.tabs.length }, userOf(req));
  res.status(201).json({ dashboard });
});

const save = handle('save', async (req, res) => {
  const saved = await service.save(req.workspace, req.params.dashboardId, bodyOf(req), userOf(req));
  // Autosave: one line per person and dashboard in half an hour is enough.
  audit(req, 'update', req.params.dashboardId, {}, { dedupeMinutes: 30 });
  res.json(saved);
});

const publish = handle('publish', async (req, res) => {
  const { first, ...saved } = await service.publish(req.workspace, req.params.dashboardId, bodyOf(req), userOf(req));
  audit(req, 'publish', req.params.dashboardId);
  observe('dashboard_published', req.workspace, { first }, userOf(req));
  res.json(saved);
});

const discard = handle('discard', async (req, res) => {
  const dashboard = await service.discard(req.workspace, req.params.dashboardId, bodyOf(req), userOf(req));
  audit(req, 'discard', dashboard.id);
  res.json({ dashboard });
});

const duplicate = handle('duplicate', async (req, res) => {
  const body = bodyOf(req);
  let target = req.workspace;
  if (body.workspaceNumber !== undefined && body.workspaceNumber !== null && body.workspaceNumber !== req.workspace.workspaceNumber) {
    target = await service.targetWorkspace(req.workspace, body.workspaceNumber);
    // Not there, another organization, no access or no right to edit: one answer for all.
    const access = target ? await resolveWorkspaceAccess(target, userOf(req), { tenantOrgId: req.user && req.user.tenantOrgId }) : { role: null };
    if (!access.role || !(await roleHasPermission(access.role, 'dashboards', 'use'))) {
      throw service.fail(404, 'WORKSPACE_NOT_FOUND', 'This workspace was not found.');
    }
    if (target.locked) throw service.fail(403, 'WORKSPACE_LOCKED', 'This workspace is locked. Upgrade your plan to use it.');
  }
  const { dashboard, check } = await service.duplicate(req.workspace, req.params.dashboardId, body, userOf(req), target);
  audit(req, 'duplicate', dashboard.id, { name: dashboard.name, workspaceNumber: target.workspaceNumber });
  res.status(201).json({ dashboard, workspaceNumber: target.workspaceNumber, check });
});

const remove = handle('delete', async (req, res) => {
  const { name, restorableUntil } = await service.remove(req.workspace, req.params.dashboardId);
  audit(req, 'delete', req.params.dashboardId, { name });
  res.json({ deleted: true, restorableUntil });
});

const restore = handle('restore', async (req, res) => {
  const dashboard = await service.restore(req.workspace, req.params.dashboardId);
  audit(req, 'restore', dashboard.id, { name: dashboard.name });
  res.json({ dashboard });
});

/** The AI engines of a published dashboard. A monitor that was deleted has none. */
const publishedEngines = (workspace, row) => service.enginesOf(workspace._id, (row.publishedMeta || {}).sources?.monitorId);

/** The AI engines a client may pick, read only when one was picked. */
async function enginesFor(workspace, row, asked) {
  return asked ? publishedEngines(workspace, row) : null;
}

const data = handle('data', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!isClient(req)) {
    const mayEdit = await roleHasPermission(req.workspaceRole, 'dashboards', 'use');
    return res.json(await service.data(req.workspace, req.params.dashboardId, bodyOf(req), { mayEdit }));
  }
  const row = await publishedRow(req, { entitled: true }); // requirePaidPlan ran before
  const doc = view.publishedDoc(row);
  const body = bodyOf(req);
  const range = body.range && typeof body.range === 'object' ? body.range : {};
  const filters = body.filters && typeof body.filters === 'object' ? body.filters : {};
  const engines = await enginesFor(req.workspace, row, filters.engine);
  const query = view.readQuery(doc, { tab: body.tabId, compare: body.compare, engine: filters.engine, device: filters.device, country: filters.country }, { engines });
  // Inside the app a client may also pick free dates (when the owner allows dates).
  if (doc.viewer.dates && (range.preset || range.month || range.start)) query.range = service.readRange(range, doc.defaults.range);
  return res.json(view.publicAnswer(await service.publishedData(req.workspace, row, query), query.tab.tiles));
});

const previewData = handle('preview data', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await service.previewData(req.workspace, bodyOf(req)));
});

// ─── The client link (owners and admins) ────────────────────────

const shareOptions = (body) => ({
  ...(body.password === undefined ? {} : { password: body.password }),
  ...(body.expiresIn === undefined ? {} : { expiresIn: body.expiresIn }),
});

/** Never the password, only whether there is one. */
const shareMeta = (share) => ({ hasPassword: share.hasPassword, expiresAt: share.expiresAt });

const createShare = handle('share', async (req, res) => {
  const row = await service.mustLoad(req.workspace, req.params.dashboardId);
  if (!row.published) throw service.fail(409, 'DASH_NOT_PUBLISHED', 'Publish this dashboard before you share it.');
  const { row: link, created } = await links.turnOn(row, { ...shareOptions(bodyOf(req)), userId: userOf(req) });
  const share = await linkFor(req, link, true);
  audit(req, 'share', String(row._id), { name: row.name, ...shareMeta(share) });
  observe('dashboard_shared', req.workspace, { created, hasPassword: share.hasPassword }, userOf(req));
  res.status(created ? 201 : 200).json({ share });
});

const updateShare = handle('share update', async (req, res) => {
  const row = await service.mustLoad(req.workspace, req.params.dashboardId);
  const share = await linkFor(req, await links.changeLink(row, shareOptions(bodyOf(req))), true);
  audit(req, 'share_updated', String(row._id), { name: row.name, ...shareMeta(share) });
  res.json({ share });
});

const revokeShare = handle('share off', async (req, res) => {
  const row = await service.mustLoad(req.workspace, req.params.dashboardId);
  const ids = await links.turnOff(row._id);
  if (ids.length) audit(req, 'share_revoked', String(row._id), { name: row.name });
  res.json({ share: await linkFor(req, await links.currentLink(row._id), true), restorable: ids.length > 0 });
});

const restoreShare = handle('share restore', async (req, res) => {
  const row = await service.mustLoad(req.workspace, req.params.dashboardId);
  const share = await linkFor(req, await links.restoreLink(row._id), true);
  audit(req, 'share_restored', String(row._id), { name: row.name });
  res.json({ share });
});

const rotateShare = handle('share rotate', async (req, res) => {
  const row = await service.mustLoad(req.workspace, req.params.dashboardId);
  const share = await linkFor(req, await links.rotateLink(row, { userId: userOf(req) }), true);
  audit(req, 'share_rotated', String(row._id), { name: row.name });
  res.status(201).json({ share });
});

// ─── Without an account ─────────────────────────────────────────

const NO_LINK = Object.freeze({ error: 'This link does not open a page. Ask for a new one.', code: 'link_not_found' });
/** The password that came along and who sent it, for the counter of wrong tries. */
const keyOf = (req) => ({ password: req.headers['x-report-password'], visitor: visitorKey(req.ip) });

const publicGet = handle('public page', async (req, res) => {
  const opened = await view.openLink(req.params.token, keyOf(req));
  if (!opened) return res.status(404).json({ ...NO_LINK });
  const { share, dashboard, workspace, brand } = opened;
  const engines = await publishedEngines(workspace, dashboard);
  res.json(view.payload(dashboard, brand, { engines }));
  // After the answer: counting never makes a client wait.
  const visitor = `${visitorKey(req.ip)}\n${String(req.headers['user-agent'] || '').slice(0, 300)}`;
  if (await links.countView(share, visitor)) observe('dashboard_share_opened', workspace);
  return undefined;
});

/** Head and preview card of the page. Never counted. With a password the name of the client stays out. */
const publicMeta = handle('public meta', async (req, res) => {
  const opened = await view.openLink(req.params.token, { askPassword: false }).catch((err) => {
    if (err instanceof view.PublicRefusal) return null;
    throw err;
  });
  if (!opened) return res.status(404).json({ ...NO_LINK });
  const { share, dashboard, brand } = opened;
  const meta = dashboard.publishedMeta || {};
  const title = share.passwordHash
    ? (brand.name ? `${brand.name} dashboard` : 'Dashboard')
    : [meta.name || dashboard.name, meta.clientName].filter(Boolean).join(' | ');
  return res.json({ title, description: 'Live numbers from search and AI answers.', brand });
});

const publicData = handle('public data', async (req, res) => {
  const opened = await view.openLink(req.params.token, keyOf(req));
  if (!opened) return res.status(404).json({ ...NO_LINK });
  const { share, dashboard, workspace } = opened;
  const engines = await enginesFor(workspace, dashboard, req.query.engine);
  const query = view.readQuery(view.publishedDoc(dashboard), req.query, { engines });
  // A page that was open when the agency published reads the new version.
  const version = dashboard.publishedAt ? new Date(dashboard.publishedAt).toISOString() : null;
  const answer = await service.publishedData(workspace, dashboard, query, { linkId: share._id });
  return res.json({ ...view.publicAnswer(answer, query.tab.tiles), version });
});

module.exports = {
  list,
  getCatalog,
  get,
  create,
  save,
  publish,
  discard,
  duplicate,
  remove,
  restore,
  data,
  previewData,
  createShare,
  updateShare,
  revokeShare,
  restoreShare,
  rotateShare,
  publicGet,
  publicMeta,
  publicData,
  // For dashboardMailController.
  handle,
  audit,
  bodyOf,
  userOf,
};
