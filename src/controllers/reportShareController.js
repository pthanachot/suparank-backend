/**
 * Client Reports QA (crq): one stable client link per Report Builder design.
 * Owners and admins (members:manage), after resolveWorkspaceWithRole:
 *
 *   GET    /:workspaceNumber/report-designs/:designId/share
 *          -> { share: ShareInfo | null, published: { period, at } | null }
 *   POST   /:workspaceNumber/report-designs/:designId/share
 *          { expiresInDays: 30 | 90 | 365 | 0, password?: string | null, replace?: boolean }
 *          -> 201 { share }; 404 design; 409 not_published; 409 share_exists { share }
 *   PATCH  /:workspaceNumber/report-designs/:designId/share
 *          { expiresInDays?, password? (string sets, null removes) } -> { share } (same URL)
 *   DELETE /:workspaceNumber/report-designs/:designId/share
 *          -> { success: true, restorable } (soft: Undo restores the same URL)
 *   POST   /:workspaceNumber/report-designs/:designId/share/restore
 *          -> { share }; 409 restore_unavailable
 *
 * ShareInfo = { url | null, revealable, createdAt, expiresAt (validUntil,
 * null = never), hasPassword, period (published month the link shows) }.
 * The link shows the design's PUBLISHED state only (reportService).
 */

const mongoose = require('mongoose');
const reportService = require('../services/reportService');
const auditService = require('../services/auditService');

function _designIdOf(req, res) {
  const id = req.params?.designId;
  if (typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id)) {
    res.status(404).json({ error: 'Report not found', code: 'not_found' });
    return null;
  }
  return id;
}

/** Answer a service error that carries a status (400 / 404 / 409); false when it has none. */
function _sendServiceError(res, err) {
  if (!err || !err.status || err.status >= 500) return false;
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (err.share) body.share = err.share;
  res.status(err.status).json(body);
  return true;
}

/** expiresInDays from the body: undefined when absent; NaN-safe (validated by the service). */
function _expiryOf(body) {
  if (!body || !('expiresInDays' in body)) return undefined;
  const v = body.expiresInDays;
  return typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
}

function _validatePassword(res, password) {
  if (password === undefined || password === null) return true;
  const problem = reportService.sharePasswordError(password);
  if (problem) {
    res.status(400).json({ error: problem, code: 'invalid_password' });
    return false;
  }
  return true;
}

function _validateExpiry(res, expiresInDays) {
  if (expiresInDays === undefined || reportService.isValidExpiryChoice(expiresInDays)) return true;
  res.status(400).json({ error: 'Choose 30 days, 90 days, 1 year or no expiry.', code: 'invalid_expiry' });
  return false;
}

const getDesignShare = async (req, res) => {
  try {
    const designId = _designIdOf(req, res);
    if (!designId) return;
    const out = await reportService.getDesignShare({
      workspaceId: req.workspace._id,
      organizationId: req.workspace.organizationId || null,
      designId,
    });
    res.json(out);
  } catch (err) {
    if (_sendServiceError(res, err)) return;
    console.error('Get design share error:', err);
    res.status(500).json({ error: 'Failed to load the link' });
  }
};

const createDesignShare = async (req, res) => {
  try {
    const designId = _designIdOf(req, res);
    if (!designId) return;
    const body = req.body || {};
    const expiresInDays = _expiryOf(body);
    if (expiresInDays === undefined) {
      return res.status(400).json({ error: 'Choose when the link expires.', code: 'invalid_expiry' });
    }
    if (!_validateExpiry(res, expiresInDays)) return;
    const password = body.password === '' ? null : body.password;
    if (!_validatePassword(res, password)) return;
    if (body.replace !== undefined && typeof body.replace !== 'boolean') {
      return res.status(400).json({ error: 'replace must be true or false.' });
    }

    const { share } = await reportService.createDesignShare({
      workspaceId: req.workspace._id,
      organizationId: req.workspace.organizationId || null,
      designId,
      expiresInDays,
      password: password === undefined ? null : password,
      replace: body.replace === true,
      createdBy: req.user?.userId || null,
    });

    auditService.fromReq(req, {
      action: 'report.share',
      resourceId: designId,
      meta: {
        designId,
        kind: 'design',
        period: share.period,
        expiresAt: share.expiresAt,
        hasPassword: share.hasPassword,
        ...(body.replace === true && { replaced: true }),
      },
    });

    res.status(201).json({ share });
  } catch (err) {
    if (_sendServiceError(res, err)) return;
    console.error('Create design share error:', err);
    res.status(500).json({ error: 'Failed to create the link' });
  }
};

const updateDesignShare = async (req, res) => {
  try {
    const designId = _designIdOf(req, res);
    if (!designId) return;
    const body = req.body || {};
    const expiresInDays = _expiryOf(body);
    if (!_validateExpiry(res, expiresInDays)) return;
    let password;
    if ('password' in body) password = body.password === '' ? null : body.password;
    if (!_validatePassword(res, password)) return;
    if (expiresInDays === undefined && password === undefined) {
      return res.status(400).json({ error: 'Nothing to change.' });
    }

    const { share } = await reportService.updateDesignShare({
      workspaceId: req.workspace._id,
      organizationId: req.workspace.organizationId || null,
      designId,
      expiresInDays,
      password,
    });

    auditService.fromReq(req, {
      action: 'report.share_updated',
      resourceId: designId,
      meta: {
        designId,
        kind: 'design',
        ...(expiresInDays !== undefined && { expiresAt: share.expiresAt }),
        ...(password !== undefined && { hasPassword: share.hasPassword }),
      },
    });

    res.json({ share });
  } catch (err) {
    if (_sendServiceError(res, err)) return;
    console.error('Update design share error:', err);
    res.status(500).json({ error: 'Failed to update the link' });
  }
};

const revokeDesignShare = async (req, res) => {
  try {
    const designId = _designIdOf(req, res);
    if (!designId) return;
    const { revoked, restorable } = await reportService.revokeDesignShare({
      workspaceId: req.workspace._id,
      designId,
    });
    if (revoked > 0) {
      auditService.fromReq(req, {
        action: 'report.share_revoked',
        resourceId: designId,
        meta: { designId, kind: 'design' },
      });
    }
    res.json({ success: true, restorable });
  } catch (err) {
    if (_sendServiceError(res, err)) return;
    console.error('Revoke design share error:', err);
    res.status(500).json({ error: 'Failed to turn off the link' });
  }
};

const restoreDesignShare = async (req, res) => {
  try {
    const designId = _designIdOf(req, res);
    if (!designId) return;
    const { share } = await reportService.restoreDesignShare({
      workspaceId: req.workspace._id,
      organizationId: req.workspace.organizationId || null,
      designId,
    });
    auditService.fromReq(req, {
      action: 'report.share_restored',
      resourceId: designId,
      meta: { designId, kind: 'design' },
    });
    res.json({ share });
  } catch (err) {
    if (_sendServiceError(res, err)) return;
    console.error('Restore design share error:', err);
    res.status(500).json({ error: 'Failed to turn the link back on' });
  }
};

module.exports = {
  getDesignShare,
  createDesignShare,
  updateDesignShare,
  revokeDesignShare,
  restoreDesignShare,
};
