/**
 * Data export controller (Phase 18B). Streams a tar.gz of a workspace's or an
 * org's data for offboarding / GDPR portability. Routes are gated behind the
 * dark `dataExport` feature flag (requireFeature) so this ships inert.
 *
 * wl-fix LIFE-7: the archive is streamed (exportService.stream*Archive), never
 * built in memory. One export per workspace / org runs at a time in this
 * process (a second click gets 429 EXPORT_IN_PROGRESS). There is no
 * Content-Length (the size is unknown until the end); a failure after the
 * first byte destroys the response so the client sees a broken download, not
 * a truncated archive that looks complete.
 * LIFE-3: the org export (owner or full admin only) includes locked content.
 */

const exportService = require('../services/exportService');
const orgMemberController = require('./orgMemberController');
const auditService = require('../services/auditService');

const _running = new Set();

function _headers(res, filename) {
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${String(filename).replace(/["\r\n]/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
}

function _busy(res) {
  return res.status(429).json({
    error: 'An export is already running. Try again when it finishes.',
    code: 'EXPORT_IN_PROGRESS',
  });
}

function _fail(res, err, label) {
  console.error(`[export] ${label} failed:`, err.message);
  if (!res.headersSent) return res.status(500).json({ error: 'Export failed' });
  if (typeof res.destroy === 'function') res.destroy(err);
  return undefined;
}

/** GET /:workspaceNumber/export: requires resolved workspace + read access. */
async function exportWorkspace(req, res) {
  const key = `ws:${req.workspace?._id}`;
  if (_running.has(key)) return _busy(res);
  _running.add(key);
  try {
    const filename = await exportService.workspaceArchiveName(req.workspace._id);
    _headers(res, filename);
    const out = await exportService.streamWorkspaceArchive(req.workspace._id, res, { viewerUserId: req.user?.userId || null });
    auditService.fromReq(req, {
      action: 'data.workspace_exported',
      resourceId: req.workspace._id,
      meta: { filename, bytes: out?.bytes || 0, entries: out?.entries || 0 },
    });
    return undefined;
  } catch (err) {
    return _fail(res, err, 'workspace export');
  } finally {
    _running.delete(key);
  }
}

/** GET /organizations/:orgId/export: owner or org-wide admin only. */
async function exportOrg(req, res) {
  let key = null;
  try {
    const result = await orgMemberController.resolveOrgWithAccess(req, res, true);
    if (!result) return undefined; // resolveOrgWithAccess already sent 403/404
    const { org, callerRole, accessScope } = result;

    // resolveOrgWithAccess(…, true) only checks role==='admin', NOT accessScope.
    // An 'assigned'-scope admin is limited to specific workspaces and must not
    // pull a whole-org export (every other org-wide read enforces this guard:
    // listMembers/listAuditLog). Without it a restricted agency-staff member
    // could exfiltrate every other client's data + the org's client subs.
    if (accessScope === 'assigned' && callerRole !== 'owner') {
      return res.status(403).json({ error: 'You do not have access to a full-organization export' });
    }

    key = `org:${org._id}`;
    if (_running.has(key)) { key = null; return _busy(res); }
    _running.add(key);

    const filename = await exportService.orgArchiveName(org._id);
    _headers(res, filename);
    const out = await exportService.streamOrgArchive(org._id, res, {
      viewerUserId: req.user?.userId || null,
      includeLocked: true, // LIFE-3: the owner's own data on the way out
    });
    auditService.record({
      organizationId: org._id,
      userId: req.user?.userId,
      actorEmail: req.user?.email,
      impersonatedBy: req.user?.impersonatedBy || null,
      action: 'data.org_exported',
      resourceId: org._id,
      meta: { filename, bytes: out?.bytes || 0, entries: out?.entries || 0 },
    });
    return undefined;
  } catch (err) {
    return _fail(res, err, 'org export');
  } finally {
    if (key) _running.delete(key);
  }
}

module.exports = { exportWorkspace, exportOrg, _running };
