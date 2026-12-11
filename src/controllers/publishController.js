/**
 * Publish routes (pub/SPEC.md section 5), mounted at /api/workspace by
 * routes/publishRoutes.js. Every handler runs after resolveWorkspaceWithRole
 * (req.workspace, req.workspaceRole), requireFeature('publish') and the
 * publish permission checks; mutating routes also refuse impersonated
 * sessions (denyImpersonation).
 *
 * Errors: { error: <plain sentence>, code, retryAfter? } through
 * errors.toHttp, plus a Retry-After header when there is a wait. Views come
 * from services/publish/presenters (never a secret).
 */

const PublishConnection = require('../models/PublishConnection');
const PublishProviderStatus = require('../models/PublishProviderStatus');
const { roleHasPermission } = require('../middleware/orgWideManage');
const registry = require('../services/publish/providers');
const presenters = require('../services/publish/presenters');
const connectionService = require('../services/publish/connectionService');
const publishService = require('../services/publish/publishService');
const { toHttp } = require('../services/publish/errors');

function sendError(res, err) {
  const { status, body } = toHttp(err);
  if (body.retryAfter) res.set('Retry-After', String(body.retryAfter));
  return res.status(status).json(body);
}

/** Who is acting, for the audit trail. */
function actorOf(req) {
  return {
    userId: req.user.userId,
    email: req.user.email || '',
    ip: req.ip || null,
    impersonatedBy: req.user.impersonatedBy || null,
  };
}

/**
 * isManager: the role may manage connections (shows keyHint).
 * canManage / canPublish: what the UI may offer. An impersonating support
 * admin reads but never writes (D5), so both are false for them.
 */
async function abilities(req) {
  const role = req.workspaceRole;
  const [manage, use] = await Promise.all([
    roleHasPermission(role, 'publish', 'manage'),
    roleHasPermission(role, 'publish', 'use'),
  ]);
  const writable = !(req.user && req.user.impersonatedBy);
  return { isManager: manage, canManage: manage && writable, canPublish: use && writable };
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    sendError(res, err);
  }
};

// ─── providers and connections ────────────────────────────────────────────

/** GET /providers -> { providers, canManage, canPublish, maxConnections, used } */
const listProviders = handle(async (req, res) => {
  const { canManage, canPublish } = await abilities(req);
  const adapters = registry.listAdapters();
  const [statuses, used] = await Promise.all([
    PublishProviderStatus.find({ provider: { $in: adapters.map((a) => a.id) } }).select('provider statusPage').lean(),
    PublishConnection.countDocuments({ workspaceId: req.workspace._id }),
  ]);
  const byProvider = new Map(statuses.map((s) => [s.provider, s]));
  res.json({
    providers: adapters.map((a) => presenters.providerView(a, byProvider.get(a.id) || null)),
    canManage,
    canPublish,
    maxConnections: connectionService.MAX_CONNECTIONS_PER_WORKSPACE,
    used,
  });
});

/** GET /connections -> { connections, canManage, canPublish } */
const listConnections = handle(async (req, res) => {
  const { isManager, canManage, canPublish } = await abilities(req);
  const connections = await connectionService.listConnections(req.workspace, { canManage: isManager });
  res.json({ connections, canManage, canPublish });
});

/** GET /connections/:connectionId -> { connection } */
const getConnection = handle(async (req, res) => {
  const { isManager } = await abilities(req);
  const conn = await connectionService.getConnection(req.workspace, req.params.connectionId);
  res.json({ connection: await connectionService.connectionView(conn, { canManage: isManager }) });
});

/** POST /connections { provider, method, name?, fields } -> 201 { connection } */
const createConnection = handle(async (req, res) => {
  const { provider, method, name, fields } = req.body;
  const conn = await connectionService.createConnection({
    workspace: req.workspace, actor: actorOf(req), provider, method, name, fields,
  });
  res.status(201).json({ connection: await connectionService.connectionView(conn, { canManage: true }) });
});

/** PATCH /connections/:connectionId { name?, settings?, editorsCanPublish? } -> { connection } */
const updateConnection = handle(async (req, res) => {
  const conn = await connectionService.updateConnection({
    workspace: req.workspace, actor: actorOf(req), connectionId: req.params.connectionId, patch: req.body,
  });
  res.json({ connection: await connectionService.connectionView(conn, { canManage: true }) });
});

/** PUT /connections/:connectionId/credentials { method, fields } -> { connection } */
const replaceCredentials = handle(async (req, res) => {
  const conn = await connectionService.replaceCredentials({
    workspace: req.workspace, actor: actorOf(req), connectionId: req.params.connectionId, method: req.body.method, fields: req.body.fields,
  });
  res.json({ connection: await connectionService.connectionView(conn, { canManage: true }) });
});

/** POST /connections/:connectionId/test -> { connection, check } */
const testConnection = handle(async (req, res) => {
  const { connection, check } = await connectionService.testConnection({
    workspace: req.workspace, connectionId: req.params.connectionId,
  });
  res.json({
    connection: connection ? await connectionService.connectionView(connection, { canManage: true }) : null,
    check,
  });
});

/** GET /connections/:connectionId/destinations?refresh=1 -> { destinations, fetchedAt } */
const getDestinations = handle(async (req, res) => {
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  res.json(await connectionService.getDestinations({
    workspace: req.workspace, connectionId: req.params.connectionId, refresh,
  }));
});

/** DELETE /connections/:connectionId -> 204 */
const deleteConnection = handle(async (req, res) => {
  await connectionService.deleteConnection({
    workspace: req.workspace, actor: actorOf(req), connectionId: req.params.connectionId,
  });
  res.status(204).end();
});

// ─── records ──────────────────────────────────────────────────────────────

/** GET /records?connectionId=&status=&q=&page=&limit= */
const listRecords = handle(async (req, res) => {
  res.json(await publishService.listRecords({ workspace: req.workspace, query: req.query || {} }));
});

/** POST /records/:recordId/refresh -> { record } */
const refreshRecord = handle(async (req, res) => {
  const record = await publishService.refreshRecord({
    workspace: req.workspace, actor: actorOf(req), recordId: req.params.recordId,
  });
  res.json({ record });
});

/** DELETE /records/:recordId -> 204 (local only) */
const unlinkRecord = handle(async (req, res) => {
  await publishService.unlinkRecord({ workspace: req.workspace, actor: actorOf(req), recordId: req.params.recordId });
  res.status(204).end();
});

/** GET /content/:contentNumber -> the editor's publish state */
const getContentState = handle(async (req, res) => {
  const { isManager, canManage, canPublish } = await abilities(req);
  res.json(await publishService.getContentState({
    workspace: req.workspace,
    contentNumber: req.params.contentNumber,
    role: req.workspaceRole,
    canPublish,
    canManage,
    isManager,
  }));
});

// ─── jobs ─────────────────────────────────────────────────────────────────

/** POST /jobs -> 202 { job } */
const createJob = handle(async (req, res) => {
  const job = await publishService.enqueueJob({
    workspace: req.workspace, actor: actorOf(req), role: req.workspaceRole, input: req.body,
  });
  const { job: view } = await publishService.getJob({ workspace: req.workspace, jobId: job._id });
  res.status(202).json({ job: view });
});

/** GET /jobs?state=&page= -> { jobs, total } */
const listJobs = handle(async (req, res) => {
  res.json(await publishService.listJobs({ workspace: req.workspace, query: req.query || {} }));
});

/** GET /jobs/:jobId -> { job, record } */
const getJob = handle(async (req, res) => {
  res.json(await publishService.getJob({ workspace: req.workspace, jobId: req.params.jobId }));
});

/** POST /jobs/:jobId/cancel -> { job } */
const cancelJob = handle(async (req, res) => {
  const job = await publishService.cancelJob({ workspace: req.workspace, actor: actorOf(req), jobId: req.params.jobId });
  const { job: view } = await publishService.getJob({ workspace: req.workspace, jobId: job._id });
  res.json({ job: view });
});

/** POST /jobs/:jobId/retry -> 202 { job } (a new job that looks the post up first) */
const retryJob = handle(async (req, res) => {
  const job = await publishService.retryJob({
    workspace: req.workspace, actor: actorOf(req), role: req.workspaceRole, jobId: req.params.jobId,
  });
  const { job: view } = await publishService.getJob({ workspace: req.workspace, jobId: job._id });
  res.status(202).json({ job: view });
});

module.exports = {
  listProviders,
  listConnections,
  getConnection,
  createConnection,
  updateConnection,
  replaceCredentials,
  testConnection,
  getDestinations,
  deleteConnection,
  listRecords,
  refreshRecord,
  unlinkRecord,
  getContentState,
  createJob,
  listJobs,
  getJob,
  cancelJob,
  retryJob,
  _internals: { abilities, actorOf, sendError },
};
