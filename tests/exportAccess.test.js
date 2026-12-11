/**
 * Phase 18B review fix — org-export authorization. resolveOrgWithAccess(…, true)
 * only checks role==='admin', NOT accessScope, so an 'assigned'-scope admin
 * (restricted to specific workspaces) must be blocked from a whole-org export by
 * an explicit guard in exportController.exportOrg — matching listMembers /
 * listAuditLog. Verifies the block + that owner/all-scope admin still proceed.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const exportController = require('../src/controllers/exportController');
const orgMemberController = require('../src/controllers/orgMemberController');
const exportService = require('../src/services/exportService');

const real = {};
let resolveResult, archiveCalledWith;

function mockRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.send = (b) => { res.sent = b; return res; };
  return res;
}

// wl-fix LIFE-7: the controller streams (streamOrgArchive + orgArchiveName)
// instead of building a buffer (exportOrgArchive). Harness updated to match.
let streamOpts;
beforeEach(() => {
  real.resolve = orgMemberController.resolveOrgWithAccess;
  real.stream = exportService.streamOrgArchive;
  real.name = exportService.orgArchiveName;
  archiveCalledWith = null; streamOpts = null;
  // resolveOrgWithAccess returns a result (already passed its own role check).
  orgMemberController.resolveOrgWithAccess = async () => resolveResult;
  exportService.orgArchiveName = async () => 'org-acme-export.tar.gz';
  exportService.streamOrgArchive = async (orgId, out, opts) => {
    archiveCalledWith = orgId; streamOpts = opts;
    return { entries: 1, bytes: 2 };
  };
});
afterEach(() => {
  orgMemberController.resolveOrgWithAccess = real.resolve;
  exportService.streamOrgArchive = real.stream;
  exportService.orgArchiveName = real.name;
});

describe('exportOrg — assigned-scope isolation', () => {
  it('403s an assigned-scope admin (must not export the whole org)', async () => {
    resolveResult = { org: { _id: 'org1' }, callerRole: 'admin', accessScope: 'assigned' };
    const res = mockRes();
    await exportController.exportOrg({ user: { userId: 'u1' } }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(archiveCalledWith, null, 'no archive built for a blocked caller');
  });

  it('lets an OWNER export the whole org', async () => {
    resolveResult = { org: { _id: 'org1' }, callerRole: 'owner', accessScope: 'all' };
    const res = mockRes();
    await exportController.exportOrg({ user: { userId: 'u1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(archiveCalledWith, 'org1');
    assert.equal(res.headers['Content-Disposition'], 'attachment; filename="org-acme-export.tar.gz"');
  });

  it('includes locked content for the owner (LIFE-3) and refuses a second concurrent export (LIFE-7)', async () => {
    resolveResult = { org: { _id: 'org1' }, callerRole: 'owner', accessScope: 'all' };
    let release;
    exportService.streamOrgArchive = async (orgId, out, opts) => {
      archiveCalledWith = orgId; streamOpts = opts;
      await new Promise((r) => { release = r; });
      return { entries: 1, bytes: 2 };
    };
    const first = exportController.exportOrg({ user: { userId: 'u1' } }, mockRes());
    await new Promise((r) => setImmediate(r));
    const res2 = mockRes();
    await exportController.exportOrg({ user: { userId: 'u1' } }, res2);
    assert.equal(res2.statusCode, 429);
    assert.equal(res2.body.code, 'EXPORT_IN_PROGRESS');
    release();
    await first;
    assert.equal(streamOpts.includeLocked, true);
    const res3 = mockRes();
    exportService.streamOrgArchive = async () => ({ entries: 1, bytes: 2 });
    await exportController.exportOrg({ user: { userId: 'u1' } }, res3);
    assert.equal(res3.statusCode, 200, 'the lock is released after the first export');
  });

  it('lets an all-scope admin export the whole org', async () => {
    resolveResult = { org: { _id: 'org1' }, callerRole: 'admin', accessScope: 'all' };
    const res = mockRes();
    await exportController.exportOrg({ user: { userId: 'u1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(archiveCalledWith, 'org1');
  });
});
