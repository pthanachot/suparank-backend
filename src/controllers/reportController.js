/**
 * Monthly workspace reports (Phase 14).
 *
 * Workspace-scoped (after resolveWorkspaceWithRole + requirePermission):
 *   GET    /:workspaceNumber/reports                    analysis:read
 *   POST   /:workspaceNumber/reports/generate           analysis:use
 *   GET    /:workspaceNumber/reports/:period            analysis:read
 *   POST   /:workspaceNumber/reports/:period/share      members:manage
 *          optional JSON { designId } (Report Builder layout)
 *   DELETE /:workspaceNumber/reports/:period/share      members:manage
 *   GET    /:workspaceNumber/reports/:period/pdf        analysis:read
 *          optional ?designId= (Report Builder layout)
 *
 * Public (no auth, mounted under /api/public):
 *   GET /reports/:token
 *   GET /reports/:token/meta   (link previews; never records an open)
 */

const ReportSnapshot = require('../models/ReportSnapshot');
const reportService = require('../services/reportService');
const reportPdfService = require('../services/reportPdfService');
const reportDesignService = require('../services/reportDesignService');
const domainService = require('../services/domainService');
const auditService = require('../services/auditService');

/**
 * Report payload shape shared by generate/get and the public resolver.
 * QA retest 3 (T11): through presentReportData, so a snapshot generated
 * before a fix shows the same cover title and What's Next as the public
 * link (never "My Workspace", never the old content-editor tips).
 */
function _serialize(snapshot) {
  return {
    period: snapshot.period,
    generatedAt: snapshot.generatedAt,
    ...(reportService.presentReportData(snapshot.data || {}) || {}),
  };
}

/** Find the workspace's snapshot for :period, replying 400/404 on failure. */
async function _findSnapshotForPeriod(req, res) {
  const { period } = req.params;
  if (!reportService.isValidPeriod(period)) {
    res.status(400).json({ error: 'Invalid period: expected YYYY-MM' });
    return null;
  }
  const snapshot = await ReportSnapshot.findOne({
    workspaceId: req.workspace._id,
    period,
  });
  if (!snapshot) {
    res.status(404).json({ error: 'No report for this period. Generate it first.' });
    return null;
  }
  return snapshot;
}

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

/**
 * Report Builder: the optional design a share link or PDF renders (body
 * `designId` for share, query `designId` for PDF). Absent, null or '' means
 * the classic layout (returns null). Otherwise it must be the id of a design
 * in THIS workspace: 400 "Invalid design" for a malformed id, 404 "Design not
 * found" for another workspace's or a deleted one. Returns undefined after
 * replying with an error.
 */
async function _designIdFor(req, res, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !OBJECT_ID_RE.test(raw)) {
    res.status(400).json({ error: 'Invalid design' });
    return undefined;
  }
  if (!(await reportDesignService.designExists(req.workspace._id, raw))) {
    res.status(404).json({ error: 'Design not found' });
    return undefined;
  }
  return raw;
}

// ─── LIST ────────────────────────────────────────────────────────

const listReports = async (req, res) => {
  try {
    const [snapshots, sharedIds] = await Promise.all([
      reportService.getSnapshots(req.workspace._id),
      reportService.findSharedReportIds(req.workspace._id),
    ]);

    res.json({
      reports: snapshots.map((s) => ({
        period: s.period,
        generatedAt: s.generatedAt,
        hasShare: sharedIds.has(String(s._id)),
      })),
    });
  } catch (error) {
    console.error('List reports error:', error);
    res.status(500).json({ error: 'Failed to load reports' });
  }
};

// ─── GENERATE ────────────────────────────────────────────────────

const generateReport = async (req, res) => {
  try {
    const period = req.body?.period || reportService.currentPeriod();
    const regenerate = req.body?.regenerate === true;
    let commentary = req.body?.commentary;
    if (commentary !== undefined) {
      if (typeof commentary !== 'string') {
        return res.status(400).json({ error: 'commentary must be a string' });
      }
      commentary = commentary.trim();
      if (commentary.length > reportService.COMMENTARY_MAX_LENGTH) {
        return res.status(400).json({
          error: `commentary must be at most ${reportService.COMMENTARY_MAX_LENGTH} characters`,
        });
      }
    }

    // Phase 5 fast path: a commentary edit of an EXISTING snapshot must not
    // re-aggregate — outcomes and the GSC fallback are current-state reads,
    // so regenerating a past period would rewrite its numbers under the old
    // heading. A full refresh is an explicit ask: { regenerate: true }.
    if (commentary !== undefined && !regenerate) {
      let updated;
      try {
        updated = await reportService.updateCommentary(req.workspace._id, period, commentary);
      } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        throw err;
      }
      if (updated) {
        auditService.fromReq(req, {
          action: 'report.generate',
          resourceId: updated._id,
          meta: { period, commentaryOnly: true },
        });
        return res.json({ report: _serialize(updated) });
      }
      // No snapshot for this period yet — fall through to a full generation
      // (which bakes the commentary alongside the fresh aggregate).
    }

    let snapshot;
    try {
      snapshot = await reportService.generateSnapshot(req.workspace._id, period, { commentary });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    auditService.fromReq(req, {
      action: 'report.generate',
      resourceId: snapshot._id,
      meta: { period },
    });

    res.json({ report: _serialize(snapshot) });
  } catch (error) {
    console.error('Generate report error:', error);
    res.status(500).json({ error: 'Failed to generate report' });
  }
};

// ─── GET ONE ─────────────────────────────────────────────────────

const getReport = async (req, res) => {
  try {
    const snapshot = await _findSnapshotForPeriod(req, res);
    if (!snapshot) return;
    res.json({ report: _serialize(snapshot) });
  } catch (error) {
    console.error('Get report error:', error);
    res.status(500).json({ error: 'Failed to load report' });
  }
};

// ─── SHARE ───────────────────────────────────────────────────────

const createShareLink = async (req, res) => {
  try {
    const snapshot = await _findSnapshotForPeriod(req, res);
    if (!snapshot) return;
    // Report Builder: optional JSON { designId } binds the link to a design.
    const designId = await _designIdFor(req, res, req.body?.designId);
    if (designId === undefined) return;

    // One live public link per report — re-sharing replaces the old one
    // (mirrors invite semantics), so DELETE reliably kills all access.
    const { share, rawToken } = await reportService.rotateShare(snapshot._id, {
      createdBy: req.user.userId,
      designId,
    });

    // Invariant I1: tenant-facing links use the org's custom domain
    const baseUrl = await domainService.resolveBaseUrl(req.workspace.organizationId);

    auditService.fromReq(req, {
      action: 'report.share',
      resourceId: snapshot._id,
      meta: { period: snapshot.period, expiresAt: share.expiresAt, ...(designId && { designId }) },
    });

    res.json({
      url: `${baseUrl}/r/${rawToken}`,
      expiresAt: share.expiresAt,
    });
  } catch (error) {
    console.error('Share report error:', error);
    res.status(500).json({ error: 'Failed to create share link' });
  }
};

const revokeShareLink = async (req, res) => {
  try {
    const snapshot = await _findSnapshotForPeriod(req, res);
    if (!snapshot) return;

    await reportService.revokeShares(snapshot._id);

    auditService.fromReq(req, {
      action: 'report.share_revoked',
      resourceId: snapshot._id,
      meta: { period: snapshot.period },
    });

    res.json({ success: true });
  } catch (error) {
    console.error('Revoke report share error:', error);
    res.status(500).json({ error: 'Failed to revoke share link' });
  }
};

// ─── PDF ─────────────────────────────────────────────────────────

const downloadPdf = async (req, res) => {
  try {
    const snapshot = await _findSnapshotForPeriod(req, res);
    if (!snapshot) return;
    // Report Builder: optional ?designId= prints that design (its own page
    // size) instead of the classic A4 layout.
    const designId = await _designIdFor(req, res, req.query?.designId);
    if (designId === undefined) return;

    let buffer;
    try {
      buffer = await reportPdfService.generatePdf(snapshot._id, { designId });
    } catch (err) {
      // 501 unavailable/misconfigured, 429 concurrency cap, 503 render error,
      // 504 the page did not load or get ready in time (a puppeteer timeout,
      // mapped by the service with a short message to show as is)
      if (err.status) return res.status(err.status).json({ error: err.message });
      throw err;
    }

    // Wave 1 (§4b): PDF exports left no trace anywhere (no audit, no credit
    // row, no counter) — the only artifact was the renderer's transient
    // internal share token, deleted right after render.
    const { recordObservation } = require('./observeController');
    recordObservation('report_pdf_exported', {
      workspaceNumber: req.workspace.workspaceNumber,
      period: snapshot.period,
      orgId: req.workspace.organizationId || null,
    }, req.user?.userId, req.user?.impersonatedBy);

    const filename = `report-${req.workspace.workspaceNumber}-${snapshot.period}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    console.error('Report PDF error:', error);
    res.status(500).json({ error: 'Failed to render report PDF' });
  }
};

// ─── PUBLIC (no auth) ────────────────────────────────────────────

// Seconds a client (the public page, the PDF renderer) should wait before
// retrying a 503 (BRD-11: a brand lookup failed; never show the wrong brand).
const PUBLIC_REPORT_RETRY_AFTER_S = 30;

/** 503 + Retry-After for a retryable resolver error, else 500. */
function _publicReportError(res, error, label) {
  if (error && error.status === 503) {
    res.setHeader('Retry-After', String(PUBLIC_REPORT_RETRY_AFTER_S));
    return res.status(503).json({
      error: 'This report is temporarily unavailable. Try again in a moment.',
      code: error.code || 'BRAND_UNAVAILABLE',
    });
  }
  console.error(`${label} error:`, error);
  return res.status(500).json({ error: 'Failed to load report' });
}

const INVALID_LINK = 'This report link is invalid or has expired';

const publicReport = async (req, res) => {
  // Tokenized public data — must never be cached by intermediaries
  res.setHeader('Cache-Control', 'no-store');
  try {
    const resolved = await reportService.resolvePublicReport(req.params.token);
    if (!resolved) {
      return res.status(404).json({ error: INVALID_LINK });
    }
    res.json(resolved);
  } catch (error) {
    _publicReportError(res, error, 'Public report');
  }
};

// GET /api/public/reports/:token/meta: title + display brand for link
// previews and the page head. Never records an open (preview bots and chat
// apps fetch it). 404 for unknown, revoked or expired tokens.
const publicReportMeta = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const meta = await reportService.resolvePublicReportMeta(req.params.token);
    if (!meta) {
      return res.status(404).json({ error: INVALID_LINK });
    }
    res.json(meta);
  } catch (error) {
    _publicReportError(res, error, 'Public report meta');
  }
};

module.exports = {
  listReports,
  generateReport,
  getReport,
  createShareLink,
  revokeShareLink,
  downloadPdf,
  publicReport,
  publicReportMeta,
  PUBLIC_REPORT_RETRY_AFTER_S,
};
