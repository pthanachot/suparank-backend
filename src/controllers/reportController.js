/**
 * Monthly workspace reports (Phase 14).
 *
 * Workspace-scoped (after resolveWorkspaceWithRole + requirePermission):
 *   GET    /:workspaceNumber/reports                    analysis:read
 *   POST   /:workspaceNumber/reports/generate           analysis:use
 *   GET    /:workspaceNumber/reports/:period/preview    analysis:use
 *          what generate would store for the month, written nowhere (Dec 19)
 *   GET    /:workspaceNumber/reports/:period            analysis:read
 *   POST   /:workspaceNumber/reports/:period/share      members:manage
 *          optional JSON { designId } (Report Builder layout)
 *   DELETE /:workspaceNumber/reports/:period/share      members:manage
 *   GET    /:workspaceNumber/reports/:period/pdf        analysis:read
 *          optional ?designId= (Report Builder layout)
 *   GET    /:workspaceNumber/reports/:period/png        analysis:read
 *          ?designId= (required) &page= (1-based, default 1): one design
 *          page as a 2x PNG (Client Reports v3)
 *
 * Public (no auth, mounted under /api/public):
 *   GET /reports/:token        (header x-report-password for password links)
 *   GET /reports/:token/meta   (link previews; never records an open)
 *   GET /reports/:token/pdf    (crq: the PDF of what the link shows)
 *
 * Design links (one per Report Builder design) live in reportShareController.
 */

const ReportSnapshot = require('../models/ReportSnapshot');
const reportService = require('../services/reportService');
const reportPdfService = require('../services/reportPdfService');
const reportDesignService = require('../services/reportDesignService');
const siteIcons = require('../services/siteIcons');
const domainService = require('../services/domainService');
const auditService = require('../services/auditService');

/**
 * Report payload shape shared by generate/get and the public resolver.
 * QA retest 3 (T11): through presentReportData, so a snapshot generated
 * before a fix shows the same cover title and What's Next as the public
 * link (never "My Workspace", never the old content-editor tips).
 */
function _serialize(snapshot) {
  // siteIcons: the logos of the brands and websites it names, read now.
  return siteIcons.withSiteIcons({
    period: snapshot.period,
    generatedAt: snapshot.generatedAt,
    ...(reportService.presentReportData(snapshot.data || {}) || {}),
  });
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
    // crq C2: a month that has not started has no data yet (YYYY-MM strings
    // compare in calendar order; a malformed period is refused below).
    if (reportService.isValidPeriod(period) && period > reportService.currentPeriod()) {
      return res.status(400).json({ error: 'That month has not started yet.' });
    }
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
        return res.json({ report: await _serialize(updated) });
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

    res.json({ report: await _serialize(snapshot) });
  } catch (error) {
    console.error('Generate report error:', error);
    res.status(500).json({ error: 'Failed to generate report' });
  }
};

// ─── PREVIEW (Dec 19, N1) ────────────────────────────────────────

// GET /:workspaceNumber/reports/:period/preview  analysis:use, the same gates
// as generate. The month's data exactly as POST reports/generate would store
// it now, written nowhere: no snapshot is created or changed and no audit row
// is recorded (nothing was generated). The New report wizard shows it for the
// chosen month. 200 { report: { period, generatedAt: null, preview: true,
// ...data } } (GET /reports/:period's shape); 400 { error, code:
// 'invalid_period' } for a malformed month or one that has not started.
const previewReport = async (req, res) => {
  try {
    const { period } = req.params;
    if (!reportService.isValidPeriod(period)) {
      return res.status(400).json({ error: 'That is not a valid month.', code: 'invalid_period' });
    }
    // Like generate (crq C2): a month that has not started has no data yet.
    if (period > reportService.currentPeriod()) {
      return res.status(400).json({ error: 'That month has not started yet.', code: 'invalid_period' });
    }
    let data;
    try {
      data = await reportService.previewSnapshotData(req.workspace._id, period);
    } catch (err) {
      if (err.status) {
        // 429 preview_busy (the workspace's preview gate) says when to ask again.
        if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
        return res.status(err.status).json({
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
          ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}),
        });
      }
      throw err;
    }
    res.json({ report: { ...(await _serialize({ period, generatedAt: null, data })), preview: true } });
  } catch (error) {
    console.error('Preview report error:', error);
    res.status(500).json({ error: 'Could not load the preview.' });
  }
};

// ─── GET ONE ─────────────────────────────────────────────────────

const getReport = async (req, res) => {
  try {
    const snapshot = await _findSnapshotForPeriod(req, res);
    if (!snapshot) return;
    res.json({ report: await _serialize(snapshot) });
  } catch (error) {
    console.error('Get report error:', error);
    res.status(500).json({ error: 'Failed to load report' });
  }
};

// ─── MANUAL VALUES (crq M13) ─────────────────────────────────────

// PUT /:workspaceNumber/reports/:period/manual-values  analysis:use
// Body { leads?, revenue?, currency? }: a number 0..1e12 or null to clear;
// currency one of reportService.MANUAL_CURRENCIES. Never re-aggregates.
// 200 { report } (same shape as GET /reports/:period); 400 { error, code:
// 'invalid_manual_value' | 'invalid_period' }; 404 { error, code:
// 'report_not_found' }.
const saveManualValues = async (req, res) => {
  try {
    let snapshot;
    try {
      snapshot = await reportService.saveManualValues(req.workspace._id, req.params.period, req.body);
    } catch (err) {
      if (err.status === 400 || err.status === 404) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      throw err;
    }
    auditService.fromReq(req, {
      action: 'report.manual_values',
      resourceId: snapshot._id,
      meta: { period: snapshot.period, fields: Object.keys(reportService.parseManualValues(req.body)) },
    });
    res.json({ report: await _serialize(snapshot) });
  } catch (error) {
    console.error('Save report manual values error:', error);
    res.status(500).json({ error: 'Could not save the values.' });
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

/**
 * GET /:workspaceNumber/report-pdf-status  analysis:read (UX lane 2, #1)
 * { available, checking, reason }: can this server render a PDF (and the
 * server PNG, same renderer) right now. Cheap: the Chrome launch probe runs
 * once per process and this waits at most 1.5 s for it. `reason` is
 * 'not_configured' | 'no_browser' | 'launch_failed' | 'error' | null.
 */
const pdfStatus = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const status = await reportPdfService.pdfStatus();
  res.json({ available: status.available, checking: status.checking, reason: status.reason });
};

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

    // Client Reports v3: a design with its own client name (params.client)
    // names the file after it, like the public PDF.
    const info = designId ? await reportDesignService.getDesignExportInfo(designId, req.workspace._id) : null;
    const filename = info && info.client
      ? publicPdfFilename(info.client, snapshot.period)
      : `report-${req.workspace.workspaceNumber}-${snapshot.period}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    console.error('Report PDF error:', error);
    res.status(500).json({ error: 'Failed to render report PDF' });
  }
};

// ─── PNG (Client Reports v3) ─────────────────────────────────────

const PNG_DESIGN_REQUIRED = 'Choose a report design to export a page.';

/**
 * GET /:workspaceNumber/reports/:period/png?designId=&page=  analysis:read
 * One page of a design (its saved draft, like the signed-in PDF) as a PNG
 * at 2x, through the PDF renderer (same internal token, ready marker and
 * concurrency slot). `page` (1-based, default 1) is the page's position
 * among the PRINTED pages (the print leaves out pages with no data this
 * month; the editor's Export menu counts the same way). 400 { code:
 * 'design_required' | 'invalid_page' }, 404 for another workspace's design
 * or a page past the last printed one ({ code: 'page_not_found' }), 429
 * { code: 'busy' }, 501 unavailable, 503 / 504 render errors.
 */
const downloadPng = async (req, res) => {
  try {
    const snapshot = await _findSnapshotForPeriod(req, res);
    if (!snapshot) return;
    const raw = req.query?.designId;
    if (raw === undefined || raw === null || raw === '') {
      return res.status(400).json({ error: PNG_DESIGN_REQUIRED, code: 'design_required' });
    }
    const designId = await _designIdFor(req, res, raw);
    if (designId === undefined) return;
    const info = await reportDesignService.getDesignExportInfo(designId, req.workspace._id);
    if (!info) return res.status(404).json({ error: 'Design not found' });

    const rawPage = req.query?.page;
    const pageNumber = rawPage === undefined || rawPage === '' ? 1 : Number(rawPage);
    if (typeof rawPage === 'object' || !/^\d*$/.test(String(rawPage ?? '')) || !Number.isInteger(pageNumber) || pageNumber < 1) {
      return res.status(400).json({ error: 'Pick a page number of 1 or more.', code: 'invalid_page' });
    }
    // More pages than the design has can never be printed.
    if (pageNumber > info.pageIds.length) {
      const err = reportPdfService.pageNotFoundError();
      return res.status(404).json({ error: err.message, code: err.code });
    }

    let buffer;
    try {
      buffer = await reportPdfService.generatePng(snapshot._id, { designId, pageNumber });
    } catch (err) {
      if (err.status === 429) {
        // The renderer's slot message says PDF: this is an image export.
        res.setHeader('Retry-After', String(PUBLIC_REPORT_RETRY_AFTER_S));
        return res.status(429).json({ error: 'Exports are busy. Try again in a minute.', code: 'busy' });
      }
      if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code && { code: err.code }) });
      throw err;
    }

    const data = reportService.presentReportData(snapshot.data || {}) || {};
    const client = info.client || String(data.reportTitle || '').trim() || String(data.workspaceName || '').trim();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${pngFilename(client, snapshot.period, pageNumber)}"`);
    res.send(buffer);
  } catch (error) {
    console.error('Report PNG error:', error);
    res.status(500).json({ error: 'Could not make the image.' });
  }
};

// ─── PUBLIC (no auth) ────────────────────────────────────────────

// Seconds a client (the public page, the PDF renderer) should wait before
// retrying a 503 (BRD-11: a brand lookup failed; never show the wrong brand).
const PUBLIC_REPORT_RETRY_AFTER_S = 30;

// Seconds a client should wait after 429 too_many_attempts (the password
// window of reportService is 15 minutes).
const PASSWORD_RETRY_AFTER_S = 15 * 60;

/**
 * crq: a branded refusal (resolver publicRefusal errors): 401
 * password_required / password_invalid, 410 link_revoked / link_expired /
 * report_deleted, 429 too_many_attempts. Body { error, code, brand }.
 * 503 + Retry-After for a retryable resolver error, else 500.
 */
function _publicReportError(res, error, label) {
  if (error && error.publicRefusal && [401, 410, 429].includes(error.status)) {
    if (error.status === 429) res.setHeader('Retry-After', String(PASSWORD_RETRY_AFTER_S));
    return res.status(error.status).json({ error: error.message, code: error.code, brand: error.brand || null });
  }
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

/**
 * The x-report-password header (crq M16), or undefined. Passed as sent:
 * raw text or `b64.<base64url of the UTF-8 password>` (crq wave 2: a header
 * cannot carry non-Latin-1 text); reportService decodes it.
 */
function _linkPassword(req) {
  const raw = req.headers ? req.headers['x-report-password'] : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : undefined;
}

const publicReport = async (req, res) => {
  // Tokenized public data — must never be cached by intermediaries
  res.setHeader('Cache-Control', 'no-store');
  try {
    const resolved = await reportService.resolvePublicReport(req.params.token, { password: _linkPassword(req) });
    if (!resolved) {
      return res.status(404).json({ error: INVALID_LINK });
    }
    // UX lane 2 (#1): the page hides Download PDF when no PDF can be made.
    // Never waits for the launch probe (the page load must stay fast).
    const pdf = await reportPdfService.pdfStatus({ waitMs: 0 });
    res.json({ ...resolved, pdfAvailable: pdf.available });
  } catch (error) {
    _publicReportError(res, error, 'Public report');
  }
};

// GET /api/public/reports/:token/meta: title, description + display brand
// for link previews and the page head. Never records an open (preview bots
// and chat apps fetch it). 404 for unknown, revoked or expired tokens and
// every refused state (no leak).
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

/** A client name as a file name part: only safe characters, at most 80. */
function _fileSafe(clientName) {
  return String(clientName || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
    .replace(/[-.]+$/g, '');
}

/** "<client>-<YYYY-MM>.pdf" with only safe characters. */
function publicPdfFilename(clientName, period) {
  const month = reportService.isValidPeriod(period) ? period : 'report';
  return `${_fileSafe(clientName) || 'report'}-${month}.pdf`;
}

/** v3: "<client>-<YYYY-MM>-page-<n>.png" with only safe characters. */
function pngFilename(clientName, period, pageNumber) {
  const month = reportService.isValidPeriod(period) ? period : 'report';
  return `${_fileSafe(clientName) || 'report'}-${month}-page-${pageNumber}.png`;
}

// crq wave 2: the public PDF never shows a renderer's own message (Chrome
// and puppeteer errors carry server paths and URLs). Fixed text per status;
// the real error goes to the server log only.
const PUBLIC_PDF_ERRORS = {
  unavailable: { status: 501, code: 'pdf_unavailable', error: 'PDF download is not available right now.' },
  busy: { code: 'pdf_busy', error: 'The PDF is busy. Try again in a minute.' },
  failed: { status: 500, code: 'pdf_failed', error: 'Could not make the PDF.' },
};
const PUBLIC_PDF_BUSY_STATUSES = new Set([429, 503, 504]);

/** Answer a failed public PDF render with a fixed, display-safe body. */
function _publicPdfError(res, err) {
  const status = err && err.status;
  if (status === 501) {
    console.warn('[reports] public PDF unavailable:', err.message);
    const { error, code } = PUBLIC_PDF_ERRORS.unavailable;
    return res.status(501).json({ error, code });
  }
  if (PUBLIC_PDF_BUSY_STATUSES.has(status)) {
    console.warn(`[reports] public PDF ${status}:`, err.message);
    res.setHeader('Retry-After', String(PUBLIC_REPORT_RETRY_AFTER_S));
    const { error, code } = PUBLIC_PDF_ERRORS.busy;
    return res.status(status).json({ error, code });
  }
  console.error('Public report PDF error:', err);
  const { error, code } = PUBLIC_PDF_ERRORS.failed;
  return res.status(500).json({ error, code });
}

// GET /api/public/reports/:token/pdf (crq M17): the PDF of what the link
// shows. x-report-password is honored like the page; the same refusals.
// Render errors answer fixed texts (_publicPdfError). A monthly email's
// link prints the state it froze (crq wave 2), never later edits.
const publicReportPdf = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let target;
  try {
    target = await reportService.resolvePublicPdf(req.params.token, { password: _linkPassword(req) });
    if (!target) {
      return res.status(404).json({ error: INVALID_LINK });
    }
  } catch (error) {
    return _publicReportError(res, error, 'Public report PDF');
  }

  try {
    let buffer;
    try {
      buffer =
        target.kind === 'design'
          ? await reportPdfService.generateDesignLinkPdf(target.share)
          : await reportPdfService.generatePdf(target.reportId, {
              designId: target.designId || null,
              ...(target.frozen ? { frozen: target.frozen } : {}),
            });
    } catch (err) {
      // 501 unavailable, 429 concurrency cap, 503 render error, 504 timeout,
      // anything else 500: fixed texts only.
      return _publicPdfError(res, err);
    }

    const { recordObservation } = require('./observeController');
    recordObservation('report_pdf_exported', {
      public: true,
      period: target.period,
      orgId: target.orgId || null,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${publicPdfFilename(target.clientName, target.period)}"`);
    res.send(buffer);
  } catch (error) {
    _publicPdfError(res, error);
  }
};

module.exports = {
  listReports,
  generateReport,
  previewReport,
  getReport,
  saveManualValues,
  createShareLink,
  revokeShareLink,
  pdfStatus,
  downloadPdf,
  downloadPng,
  publicReport,
  publicReportMeta,
  publicReportPdf,
  publicPdfFilename,
  pngFilename,
  PUBLIC_REPORT_RETRY_AFTER_S,
  PUBLIC_PDF_ERRORS,
};
