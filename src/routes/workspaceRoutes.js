const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const workspaceController = require('../controllers/workspaceController');
const contentController = require('../controllers/contentController');
const contentSyncController = require('../controllers/contentSyncController'); // QA R9 item 6
const contentVersionController = require('../controllers/contentVersionController');
const reviewListController = require('../controllers/reviewListController');
const analysisController = require('../controllers/analysisController');
const opportunitiesController = require('../controllers/opportunitiesController');
const aiController = require('../controllers/aiController');
const contentVoiceController = require('../controllers/contentVoiceController'); // Brand Voice round 3
const planController = require('../controllers/planController');
const contextController = require('../controllers/contextController');
const reportController = require('../controllers/reportController');
const reportDeliveryController = require('../controllers/reportDeliveryController');
const reportDesignController = require('../controllers/reportDesignController');
const reportShareController = require('../controllers/reportShareController');
const reportAssetController = require('../controllers/reportAssetController');
const orgReportTemplateController = require('../controllers/orgReportTemplateController');
const exportController = require('../controllers/exportController');
const erasureController = require('../controllers/erasureController');
const denyImpersonation = require('../middleware/denyImpersonation');
const { authenticateToken } = require('../middleware/auth');
const { resolveWorkspaceWithRole: rwr, resolveWorkspaceForExport: rwrExport, requirePermission: rp, requireFeature: rf } = require('../middleware/permissions');
// Phase 10: granular v4 policy gate is authoritative on the credit-spending AI
// actions (ai.generate / ai.audit). CI route-scan guard matches `requirePermission('...')`.
const { requirePermission } = require('../middleware/permissions.policy');
const { requireQuota: rq } = require('../middleware/tierEnforcement');
const { requireCredits: rc } = require('../middleware/creditGate');
const { resolveCredits, agentRunCredits, inlineEditCredits, replyOnlyChatCredits } = require('../config/creditRules');
const { CHAT_RESERVE_TOKENS } = require('../config/creditCosts');
const { rejectIfLocked, contentLockResolver, rejectIfDone } = require('../middleware/lockGuard');
const rateLimit = require('express-rate-limit');

// W5-b: ghost-text autocomplete fires on every typing pause, so it is EXCLUDED
// from the global per-IP apiLimiter (index.js) — which would 429 the whole app
// for an active writer — and metered here by its OWN per-user bucket instead.
// Keyed by userId (authenticateToken runs at router mount, line 58, so req.user
// is always set; IP is only a defensive fallback). Generous enough never to
// throttle real writing, tight enough to cap a runaway client loop. A throttled
// ghost-text call is a non-event: return 200 {completion:''} (identical to "no
// suggestion"), never a 429 error the editor would have to handle.
const autocompleteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  handler: (_req, res) => res.status(200).json({ completion: '' }),
});
// QA R9 item 6: every visible editor tab polls GET .../sync every 3 s, and a
// tab that takes in another tab's save then re-counts its terms. Both are
// excluded from the global per-user bucket (apiRateLimit skip), which the
// writer's own autosaves share, and metered here per user instead. 120 a
// minute is six visible tabs; a JSON 429 with Retry-After past that.
const { makeHandler: rateLimitedHandler, buildReportImportLimiter } = require('../middleware/apiRateLimit');
const perUserLimiter = (max) => rateLimit({
  windowMs: 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  handler: rateLimitedHandler(60 * 1000),
});
const syncLimiter = perUserLimiter(120);
const scoreTermsLimiter = perUserLimiter(120);
// Report Builder v2: a bulk "apply agency template" writes to up to 100
// workspaces, so its own per-user bucket of 10 a minute.
const applyTemplateLimiter = perUserLimiter(10);
// Dec 19 (N1): a report preview runs the whole month's aggregation (GA4 is
// read from Google) on every month the New report wizard shows, so its own
// per-user bucket of 30 a minute.
const reportPreviewLimiter = perUserLimiter(30);

// Phase 6 credit-cost estimators (pull the amount from creditCosts/creditRules
// so Option B (Free fixed-bundle → 0) and mode-aware costs apply consistently).
// The gate passes { tier } as the 2nd arg. Pre-flight estimates for variable
// actions are conservative (max) and reconciled to actual by the controller.
const estAudit = (_req, { tier }) => resolveCredits('contentAudit', { tier });
// reserve 2, settle down. QA B81 (R6): a replyOnly turn (/meta-description)
// writes nothing and settles 0, so it reserves its own price (0) and holds no
// credits while it streams; tier-info publishes the same number for its label.
const estChat = (req, { tier }) => (req.body?.replyOnly === true
  ? replyOnlyChatCredits({ tier })
  : resolveCredits('aiChatMessage', { tier, tokens: CHAT_RESERVE_TOKENS }));
// Agent runs are classified per-command (see agentBilling.js): slash commands
// price as their mapped action (edit passes 25/2, image per-image); Auto-write,
// unknown commands, and plan-execute writes price as articleGenerate (100,
// count-gated in aiController). Plan-execute detection needs the content's
// server-side mode/plan state — a minimal lean fetch (fail-open to the body
// classification: the controller re-classifies authoritatively anyway).
const { classifyAgentRun, IMAGE_BUDGET_PER_RUN } = require('../config/agentBilling');
const Content = require('../models/Content');
const estAgent = async (req, { tier }) => {
  let content = null;
  try {
    // W2-d: fetch the FULL document once and stash it for the controller's
    // resolveContent — previously this was a duplicate read per agent request
    // (3-field lean here + full findByNumber in aiController). Same request,
    // no writes in between, so reuse is safe. Without the version copies, as
    // resolveContent reads it too.
    content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, undefined, { versions: false });
    if (content) req._prefetchedContent = content;
  } catch { /* fall back to body-only classification */ }
  // Reserve the WORST case — the full image allowance, not the images this run
  // will turn out to need. settle() can only refund down (Math.min(actual,
  // reserved)); anything it could not top up later would be an image the
  // provider billed us for and the user never paid for. aiController settles
  // to the count the engine actually reported.
  return agentRunCredits(classifyAgentRun(req.body, content), { tier, images: IMAGE_BUDGET_PER_RUN });
};
// Phase 6 flat à-la-carte estimators (image, import, re-score, brief/outline,
// internal-links). None is a fixed-bundle-free action, so resolveCredits returns
// the flat Table-2 price for EVERY tier — Free funds it from the 200 sample pool.
// Controllers finalize with creditService.deductForRequest AFTER the op succeeds.
const estFixed = (action) => (_req, { tier }) => resolveCredits(action, { tier });
// Selection toolbar inline edit: the one flat price the handler also settles and
// tier-info publishes for the label (creditRules.inlineEditCredits = 1).
const estInlineEdit = (_req, { tier }) => inlineEditCredits({ tier });

// All workspace routes are protected
router.use(authenticateToken);

// Workspace (no RBAC — finds/creates for authenticated user)
router.get('/', workspaceController.getWorkspace);

// M5 user-facing skills endpoint — proxies the internal bridge so the
// frontend (which doesn't hold INTERNAL_API_KEY) can list skills loaded
// by the Go writing-engine. Auth is the workspaceRoutes-global token check.
router.get('/skills', aiController.listSkills);

// Content under workspace: /api/workspace/:workspaceNumber/content
router.get('/:workspaceNumber/content', rwr, rp('content', 'read'), contentController.listContents);

// Phase 18B (DARK behind `dataExport`): download all of a workspace's data as a
// tar.gz (content MD/HTML/JSON, AI-tracker history, reports, keyword history,
// brand voices) — offboarding + GDPR portability. Gated on brandVoice:read (NOT
// content:read): the bundle includes brand voices, which the external 'client'
// role is denied — content:read alone would leak that agency IP to clients. This
// permission admits owner/admin/editor/viewer and excludes 'client'.
// LIFE-3 / LIFE-11 / WSP-9: the org owner and 'all' admins may export a
// downgrade-locked or client-locked workspace (everyone else keeps the lock).
router.get('/:workspaceNumber/export', rf('dataExport'), rwrExport, rp('brandVoice', 'read'), exportController.exportWorkspace);
// Phase 18C data erasure (DARK) — hard-delete a workspace. Owner/admin + name
// confirmation are enforced in the controller (not a plain rp permission).
router.delete('/:workspaceNumber/erase', denyImpersonation, rf('dataErasure'), rwr, erasureController.eraseWorkspace);
router.post('/:workspaceNumber/content', rwr, rp('content', 'create'), rq('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType'), contentController.createContent);
router.get('/:workspaceNumber/content/:contentNumber', rwr, rp('content', 'read'), contentController.getContent);
// QA R9 item 6: what an open tab learns about other tabs' and teammates' saves
// and AI runs (controllers/contentSyncController). content:read, so viewers get it too.
router.get('/:workspaceNumber/content/:contentNumber/sync', syncLimiter, rwr, rp('content', 'read'), contentSyncController.getSyncState);
router.put('/:workspaceNumber/content/:contentNumber', rwr, rp('content', 'update'), rejectIfLocked(null, contentLockResolver), contentController.updateContent);
router.delete('/:workspaceNumber/content/:contentNumber', rwr, rp('content', 'delete'), contentController.deleteContent);

// Per-user favorite toggle (content-editors star). Gated on content:read, NOT
// content:update, so viewers/clients can star what they can see — same reasoning
// as content:comment. No rejectIfLocked: this writes per-user metadata, not the
// document's content.
router.put('/:workspaceNumber/content/:contentNumber/favorite', rwr, rp('content', 'read'), contentController.setFavorite);

// V8 review list check marks: the editor marks an item of the stored "Review
// before publishing" list checked (or resolved by an action). A document
// sub-resource like comments and versions: same permission and lock as the
// document PUT. No model call, no credit gate.
router.put('/:workspaceNumber/content/:contentNumber/review-list/items/:itemId', rwr, rp('content', 'update'), rejectIfLocked(null, contentLockResolver), reviewListController.setItemCheck);

// Comments under content. B4: add/update mutate the locked doc's comments[] —
// gate them like updateContent (rejectIfLocked). DELETE stays exempt (a member
// may still remove a comment on a locked doc, same delete-a-locked-resource rule).
// QA R5: editing a comment's text and deleting it are further limited, in the
// controller, to its author or an editor (contentController.mayManageComment).
router.post('/:workspaceNumber/content/:contentNumber/comments', rwr, rp('content', 'comment'), rejectIfLocked(null, contentLockResolver), contentController.addComment);
router.put('/:workspaceNumber/content/:contentNumber/comments/:commentId', rwr, rp('content', 'comment'), rejectIfLocked(null, contentLockResolver), contentController.updateComment);
router.delete('/:workspaceNumber/content/:contentNumber/comments/:commentId', rwr, rp('content', 'comment'), contentController.deleteComment);
// QA R5 B31: reply to a comment. Same gate as adding one.
router.post('/:workspaceNumber/content/:contentNumber/comments/:commentId/replies', rwr, rp('content', 'comment'), rejectIfLocked(null, contentLockResolver), contentController.addReply);

// Version snapshots under content (QA B71/B51/B62): a server-owned
// sub-resource like comments. Same permission and lock as the document PUT;
// these never touch the document's revision.
router.get('/:workspaceNumber/content/:contentNumber/versions', rwr, rp('content', 'read'), contentVersionController.listVersions);
router.post('/:workspaceNumber/content/:contentNumber/versions', rwr, rp('content', 'update'), rejectIfLocked(null, contentLockResolver), contentVersionController.createVersion);
router.patch('/:workspaceNumber/content/:contentNumber/versions/:versionId', rwr, rp('content', 'update'), rejectIfLocked(null, contentLockResolver), contentVersionController.renameVersion);
router.delete('/:workspaceNumber/content/:contentNumber/versions/:versionId', rwr, rp('content', 'update'), contentVersionController.deleteVersion);

// Content audit
router.post('/:workspaceNumber/content/:contentNumber/audit', rwr, rf('analysis'), requirePermission('ai.audit'), rq('auditsRun', 'maxAuditsPerMonth', 'auditLimitType'), rc('contentAudit', estAudit), contentController.runAudit);
router.post('/:workspaceNumber/content/:contentNumber/writing-quality', rwr, rf('analysis'), requirePermission('ai.audit'), rq('auditsRun', 'maxAuditsPerMonth', 'auditLimitType'), rc('writingQualityAudit', estAudit), contentController.runWritingQualityAudit);
// QA R11 C1: can both review tools run now? The panels turn Run off on load
// while the backend key is refused. No model call, no credit, no quota.
router.get('/:workspaceNumber/content/:contentNumber/review-status', rwr, rp('content', 'read'), require('../controllers/reviewStatusController').getReviewStatus);

// Analysis under content: /api/workspace/:workspaceNumber/content/:contentNumber/...
// AI Search audit A11/D1: POST /analyze is the FIRST analysis only (the
// controller answers 409 ALREADY_ANALYZED otherwise), and a first analysis is
// free from every entry point: no audit gate here, no credits.
router.post('/:workspaceNumber/content/:contentNumber/analyze', rwr, rf('analysis'), rp('analysis', 'use'), analysisController.triggerAnalysis);
router.get('/:workspaceNumber/content/:contentNumber/benchmark', rwr, rf('analysis'), rp('analysis', 'read'), analysisController.getBenchmark);

// Outcome feedback (Rec 14) — score/position/clicks history + deltas for the
// Results panel. Read-only Mongo; 'read' so viewers see results too.
router.get('/:workspaceNumber/content/:contentNumber/outcomes', rwr, rf('analysis'), rp('analysis', 'read'), analysisController.getOutcomes);

// AI crawler access audit (Rec 7) — deterministic robots.txt + CDN check,
// 7-day cached on the Site; no quota (2-4 cheap HTTP fetches, no LLM).
router.get('/:workspaceNumber/site/bot-access', rwr, rf('analysis'), rp('analysis', 'use'), analysisController.getBotAccess);

// GSC Opportunities (Rec 15) — viewing is free (read); apply/dismiss mutate (use).
// S10: the GETs return the site's Search Console queries, pages and metrics,
// so they also need sites:read (the client role is kept out, as on /sites).
router.get('/:workspaceNumber/opportunities', rwr, rf('analysis'), rp('analysis', 'read'), rp('sites', 'read'), opportunitiesController.getWorkspaceOpportunities);
router.get('/:workspaceNumber/content/:contentNumber/opportunities', rwr, rf('analysis'), rp('analysis', 'read'), rp('sites', 'read'), opportunitiesController.getContentOpportunities);
// C3: with GSC storage OFF the GETs return live ids ("live.<base64url>")
// instead of row ids, so these two routes take :opportunityId (not the
// ObjectId-only :id) and accept either shape.
router.param('opportunityId', (req, res, next, value) => (
  opportunitiesController.isOpportunityIdParam(value)
    ? next()
    : res.status(400).json({ error: 'Invalid opportunityId' })
));
router.post('/:workspaceNumber/opportunities/:opportunityId/apply', rwr, rf('analysis'), rp('analysis', 'use'), opportunitiesController.applyOpportunity);
router.post('/:workspaceNumber/opportunities/:opportunityId/dismiss', rwr, rf('analysis'), rp('analysis', 'use'), opportunitiesController.dismissOpportunity);

// Internal-link inventory (same list pushed to the writing engine as brief.availableLinks)
router.get('/:workspaceNumber/content/:contentNumber/available-links', rwr, rp('content', 'read'), contentController.getAvailableLinks);
// S10: movement returns a live Search Console position, so sites:read too
// (the editor hides the banner on any non-OK answer).
router.get('/:workspaceNumber/content/:contentNumber/movement', rwr, rp('content', 'read'), rp('sites', 'read'), contentController.getMovement);
// AI Search audit C3: the fallthrough serves a never-analysed article and an
// available free retry for free; everything else goes through the audit gate,
// the fast 402 credit pre-check, and reanalyze, which reserves the credits.
router.post('/:workspaceNumber/content/:contentNumber/reanalyze', rwr, rf('analysis'), requirePermission('ai.audit'), analysisController.reanalyzeFreeFallthrough, rq('auditsRun', 'maxAuditsPerMonth', 'auditLimitType'), rc('reScore', estFixed('reScore')), analysisController.reanalyze);
// Phase 1: free retry after a failure on our side or a degraded run (AI
// Search audit D3/D4) — deliberately NO rq/rc billing (our fault, not the
// user's). Server-gated: only while the inputs are those of that run.
router.post('/:workspaceNumber/content/:contentNumber/retry-analysis', rwr, rf('analysis'), requirePermission('ai.audit'), analysisController.retryAnalysis);
// NOTE: the /score endpoint (backend scorer) was removed — scoring is done
// entirely client-side in the editor (scoreContent.ts). Term counts still come
// from the engine via /score-terms below.
// QA R9 item 6: own per-user limiter (see scoreTermsLimiter above).
router.post('/:workspaceNumber/content/:contentNumber/score-terms', scoreTermsLimiter, rwr, rf('analysis'), rp('analysis', 'use'), analysisController.scoreTerms);
router.post('/:workspaceNumber/content/:contentNumber/import-url', rwr, requirePermission('ai.generate'), rejectIfDone(), rc('importUrl', estFixed('importUrl')), analysisController.importUrl);
router.post('/:workspaceNumber/content/:contentNumber/internal-links', rwr, requirePermission('ai.generate'), rejectIfDone(), rc('internalLinks', estFixed('internalLinks')), analysisController.internalLinks);
// QA B102: the suggestions the last paid search found, kept on the article.
// Read-only and free, like the available-links inventory above.
router.get('/:workspaceNumber/content/:contentNumber/internal-links', rwr, rp('content', 'read'), analysisController.getInternalLinks);
router.post('/:workspaceNumber/content/:contentNumber/readability-check', rwr, rf('analysis'), rp('analysis', 'use'), analysisController.readabilityCheck);
router.post('/:workspaceNumber/content/:contentNumber/regenerate-outline', rwr, rf('analysis'), requirePermission('ai.generate'), rc('briefOutline', estFixed('briefOutline')), analysisController.regenerateOutline);

// Monthly reports (Phase 14): /api/workspace/:workspaceNumber/reports
// 'analysis' read = client-visible; 'analysis' use = editors+; share
// management is owner/admin only ('members' manage).
// Reports feature-gating: only GENERATE (which consumes the analysis pipeline
// to build a NEW report) is gated by rf('analysis') — matching how sibling
// analysis routes gate the resource-consuming action. Viewing/downloading/
// sharing EXISTING reports is intentionally NOT feature-gated, for two reasons:
// (1) it mirrors the downgrade model (existing resources stay readable, not
// hidden), and (2) it keeps share-REVOKE reachable through the reports UI so a
// downgraded org can still kill a live public link. Since the report builder,
// ShareModal opens from two places: the editor's Share button and the "Manage
// link" action beside each shared month in the Client Reports page's Monthly
// data panel (both need this list; gating it would make revoke UI-unreachable).
// A never-entitled tier simply has no reports to list, since generate is
// gated. Share create/revoke stay owner/admin via members.manage.
router.get('/:workspaceNumber/reports', rwr, rp('analysis', 'read'), reportController.listReports);
router.post('/:workspaceNumber/reports/generate', rwr, rf('analysis'), rp('analysis', 'use'), reportController.generateReport);
// Dec 19 (N1): what generate would store for the month, written nowhere.
// Same gates as generate, plus its own per-user limiter. Declared before
// GET /reports/:period (one segment, so it never captures .../preview).
router.get('/:workspaceNumber/reports/:period/preview', reportPreviewLimiter, rwr, rf('analysis'), rp('analysis', 'use'), reportController.previewReport);
router.get('/:workspaceNumber/reports/:period', rwr, rp('analysis', 'read'), reportController.getReport);
router.post('/:workspaceNumber/reports/:period/share', rwr, rp('members', 'manage'), reportController.createShareLink);
router.delete('/:workspaceNumber/reports/:period/share', rwr, rp('members', 'manage'), reportController.revokeShareLink);
router.get('/:workspaceNumber/reports/:period/pdf', rwr, rp('analysis', 'read'), reportController.downloadPdf);
// UX lane 2 (#1): can this server make a PDF (and a server PNG) right now.
// Own prefix (not /reports/...) so GET /reports/:period never captures it.
router.get('/:workspaceNumber/report-pdf-status', rwr, rp('analysis', 'read'), reportController.pdfStatus);
// Client Reports v3: one page of a design as a PNG (the PDF renderer's
// pipeline, ?designId= required, ?page= 1-based).
router.get('/:workspaceNumber/reports/:period/png', rwr, rp('analysis', 'read'), reportController.downloadPng);
// crq M13: manual values for the month (leads, revenue), shared by every report in the workspace.
router.put('/:workspaceNumber/reports/:period/manual-values', rwr, rp('analysis', 'use'), reportController.saveManualValues);

// Report Builder designs: /api/workspace/:workspaceNumber/report-designs.
// A design is a canvas LAYOUT; its numbers come from the monthly snapshot,
// so no route here spends credits (no rc gate) and none is feature-gated:
// like viewing reports, designs stay usable after a downgrade. Everyone who
// reads reports can open a design read-only; editors+ create and edit.
// Own prefix (not /reports/...) so GET /reports/:period never captures it.
router.get('/:workspaceNumber/report-designs', rwr, rp('analysis', 'read'), reportDesignController.listDesigns);
router.post('/:workspaceNumber/report-designs', rwr, rp('analysis', 'use'), reportDesignController.createDesign);
router.get('/:workspaceNumber/report-designs/:designId', rwr, rp('analysis', 'read'), reportDesignController.getDesign);
router.patch('/:workspaceNumber/report-designs/:designId', rwr, rp('analysis', 'use'), reportDesignController.updateDesign);
router.delete('/:workspaceNumber/report-designs/:designId', rwr, rp('analysis', 'use'), reportDesignController.deleteDesign);
router.post('/:workspaceNumber/report-designs/:designId/duplicate', rwr, rp('analysis', 'use'), reportDesignController.duplicateDesign);
router.post('/:workspaceNumber/report-designs/:designId/update-from-template', rwr, rp('analysis', 'use'), reportDesignController.updateFromTemplate);
// Client Reports QA (crq): undo the last "Update from template".
router.post('/:workspaceNumber/report-designs/:designId/undo-template-update', rwr, rp('analysis', 'use'), reportDesignController.undoTemplateUpdate);
// crq: each report keeps its own note per month (or syncs to the shared month note).
router.put('/:workspaceNumber/report-designs/:designId/notes/:period', rwr, rp('analysis', 'use'), reportDesignController.saveNote);
// crq: publish = what clients see on the report's link (layout, month, note).
// Owners and admins, like sharing.
router.post('/:workspaceNumber/report-designs/:designId/publish', rwr, rp('members', 'manage'), reportDesignController.publishDesign);
// UX lane 1: Unpublish (the client link stops showing the report). Same roles as Publish.
router.post('/:workspaceNumber/report-designs/:designId/unpublish', rwr, rp('members', 'manage'), reportDesignController.unpublishDesign);
// UX lane 1: Discard changes (the layout goes back to the published one). Same roles as Publish.
router.post('/:workspaceNumber/report-designs/:designId/revert', rwr, rp('members', 'manage'), reportDesignController.revertDesign);
// crq: one stable client link per report (design). Owners and admins.
router.get('/:workspaceNumber/report-designs/:designId/share', rwr, rp('members', 'manage'), reportShareController.getDesignShare);
router.post('/:workspaceNumber/report-designs/:designId/share', rwr, rp('members', 'manage'), reportShareController.createDesignShare);
router.patch('/:workspaceNumber/report-designs/:designId/share', rwr, rp('members', 'manage'), reportShareController.updateDesignShare);
router.delete('/:workspaceNumber/report-designs/:designId/share', rwr, rp('members', 'manage'), reportShareController.revokeDesignShare);
router.post('/:workspaceNumber/report-designs/:designId/share/restore', rwr, rp('members', 'manage'), reportShareController.restoreDesignShare);

// Client Reports v3: report images (uploads and Figma frames) for page art
// and image blocks. Free (no rc or rf gate), like designs. Everyone who
// reads reports sees the list; editors+ add images. The upload is a raw
// image body: express.raw runs on that route only, after the gates (a
// refused request never reads the 5 MB). Public bytes: publicRoutes.
router.get('/:workspaceNumber/report-assets', rwr, rp('analysis', 'read'), reportAssetController.listAssets);
router.post('/:workspaceNumber/report-assets', rwr, rp('analysis', 'use'), reportAssetController.uploadBody, reportAssetController.uploadAsset);
router.post('/:workspaceNumber/report-assets/figma', rwr, rp('analysis', 'use'), reportAssetController.importFigma);
// Dec 20: library folders (an image moves with PATCH :assetId { folderId }).
// Registered before the :assetId routes so "folders" is never read as an id.
router.get('/:workspaceNumber/report-assets/folders', rwr, rp('analysis', 'read'), reportAssetController.listFolders);
router.post('/:workspaceNumber/report-assets/folders', rwr, rp('analysis', 'use'), reportAssetController.createFolder);
router.patch('/:workspaceNumber/report-assets/folders/:folderId', rwr, rp('analysis', 'use'), reportAssetController.renameFolder);
router.delete('/:workspaceNumber/report-assets/folders/:folderId', rwr, rp('analysis', 'use'), reportAssetController.deleteFolder);
// Wave 2: "Remove from library" hides the image (reports that use it keep it).
router.delete('/:workspaceNumber/report-assets/:assetId', rwr, rp('analysis', 'use'), reportAssetController.removeAsset);
// Dec 20 (SPEC-ASSETS): rename a library image; import a PDF (each page a
// stored image) or a Word file (blocks + images, stores nothing). The
// imports have their own per-user limiter and raw parsers on their routes
// only, after the gates.
router.patch('/:workspaceNumber/report-assets/:assetId', rwr, rp('analysis', 'use'), reportAssetController.renameAsset);
const reportImportLimiter = buildReportImportLimiter();
router.post('/:workspaceNumber/report-assets/import/pdf', reportImportLimiter, rwr, rp('analysis', 'use'), reportAssetController.pdfBody, reportAssetController.importPdf);
router.post('/:workspaceNumber/report-assets/import/docx', reportImportLimiter, rwr, rp('analysis', 'use'), reportAssetController.docxBody, reportAssetController.importDocx);

// Agency templates (Report Builder v2): org-wide layouts reached through any
// workspace of the org (the org is the live req.workspace.organizationId).
// analysis:use keeps viewers and clients out; managing (create, edit,
// delete) is further limited to the org owner or a full-access admin in the
// controller. Free like designs (no rc or rf gate).
router.get('/:workspaceNumber/report-templates', rwr, rp('analysis', 'use'), orgReportTemplateController.listTemplates);
router.post('/:workspaceNumber/report-templates', rwr, rp('analysis', 'use'), orgReportTemplateController.createTemplate);
router.get('/:workspaceNumber/report-templates/:templateId', rwr, rp('analysis', 'use'), orgReportTemplateController.getTemplate);
router.patch('/:workspaceNumber/report-templates/:templateId', rwr, rp('analysis', 'use'), orgReportTemplateController.updateTemplate);
router.delete('/:workspaceNumber/report-templates/:templateId', rwr, rp('analysis', 'use'), orgReportTemplateController.deleteTemplate);
router.post('/:workspaceNumber/report-templates/:templateId/apply', applyTemplateLimiter, rwr, rp('analysis', 'use'), orgReportTemplateController.applyTemplate);

// Monthly report email (Report Builder v2): schedule, contacts, approval.
// Everyone who can see the team (members:read) sees the status; owners and
// admins (members:manage, like share create and revoke) change settings,
// approve, pause and resend. Clients never see it. Free (no rc or rf gate).
router.get('/:workspaceNumber/report-email', rwr, rp('members', 'read'), reportDeliveryController.getReportEmail);
router.put('/:workspaceNumber/report-email', rwr, rp('members', 'manage'), reportDeliveryController.updateSettings);
router.post('/:workspaceNumber/report-email/contacts', rwr, rp('members', 'manage'), reportDeliveryController.addContact);
router.delete('/:workspaceNumber/report-email/contacts/:email', rwr, rp('members', 'manage'), reportDeliveryController.removeContact);
router.post('/:workspaceNumber/report-email/deliveries/:period/approve', rwr, rp('members', 'manage'), reportDeliveryController.approve);
router.post('/:workspaceNumber/report-email/deliveries/:period/pause', rwr, rp('members', 'manage'), reportDeliveryController.pause);
router.post('/:workspaceNumber/report-email/deliveries/:period/resume', rwr, rp('members', 'manage'), reportDeliveryController.resume);
router.post('/:workspaceNumber/report-email/deliveries/:period/recipients/resend', rwr, rp('members', 'manage'), reportDeliveryController.resend);

// AI writing under content: /api/workspace/:workspaceNumber/content/:contentNumber/ai/...
// rejectIfDone (QA gap, server half of B28): no AI work starts on an article
// marked done. Before rc, so a refused run never holds credits.
router.post('/:workspaceNumber/content/:contentNumber/ai/chat', rwr, rf('aiChat'), requirePermission('ai.generate'), rejectIfDone(), rc('aiChat', estChat), aiController.chat);
router.post('/:workspaceNumber/content/:contentNumber/ai/agent', rwr, rf('aiChat'), requirePermission('ai.generate'), rejectIfDone(), rc('aiAgent', estAgent), aiController.agent);
router.post('/:workspaceNumber/content/:contentNumber/ai/generate-image', rwr, rf('aiChat'), requirePermission('ai.generate'), rejectIfDone(), rc('imageGenerate', estFixed('imageGenerate')), aiController.generateImage);
router.post('/:workspaceNumber/content/:contentNumber/ai/inline-edit', rwr, rf('aiChat'), requirePermission('ai.generate'), rejectIfDone(), rc('aiChat', estInlineEdit), aiController.inlineEdit);
// W5-b ghost text: the FLYWEIGHT AI route. Per-user limiter FIRST (shed
// over-limit calls before the workspace query). Feature-gated + the SAME v4
// policy (ai.generate) as chat/agent/inline-edit so authorization can't drift —
// it calls a paid model into the user's doc. Both gates are CACHED (~free). NO
// credit gate (rc): it is free (COGS-ledger only). No doc push either — see
// setupSessionAutocomplete.
router.post('/:workspaceNumber/content/:contentNumber/ai/autocomplete', autocompleteLimiter, rwr, rf('aiChat'), requirePermission('ai.generate'), rejectIfDone({ quiet: true }), aiController.autocomplete);
router.post('/:workspaceNumber/content/:contentNumber/ai/upload-image', rwr, rp('content', 'update'), aiController.uploadImage);
// R18: rehost a picked image-search result to B2 (SSRF-hardened). Gated like
// upload-image (content:update, no credit gate) — it's a content mutation with
// no LLM cost, not an AI feature.
router.post('/:workspaceNumber/content/:contentNumber/ai/rehost-image', rwr, rp('content', 'update'), aiController.rehostImage);
router.post('/:workspaceNumber/content/:contentNumber/ai/clarify-answer', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), aiController.clarifyAnswer);
router.post('/:workspaceNumber/content/:contentNumber/ai/plan-confirm', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), aiController.planConfirm);
// W4-a/b/c: mid-run side-channels + run status. Gated like the confirm family
// (no rc credit gate: steering tokens ride the run's own usage tap; stop-revert
// and run-status consume nothing).
router.post('/:workspaceNumber/content/:contentNumber/ai/steer', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.steer);
router.post('/:workspaceNumber/content/:contentNumber/ai/stop-revert', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.stopRevert);
router.post('/:workspaceNumber/content/:contentNumber/ai/stop', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.stopRun);
// QA B74: the editor reports how a run ended (applied / discarded / stopped / save_failed).
router.post('/:workspaceNumber/content/:contentNumber/ai/run-outcome', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.runOutcome);
// QA R9 4: what became of a run's edits after the stream (Undo, a version restore), stored with the run.
router.post('/:workspaceNumber/content/:contentNumber/ai/run-state', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.runState);
// QA R8 N19: the tab that ran the AI keeps its document lock until it has saved.
router.post('/:workspaceNumber/content/:contentNumber/ai/run-lock', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.runLockKeepAlive);
router.get('/:workspaceNumber/content/:contentNumber/ai/run-status', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.runStatus);
router.get('/:workspaceNumber/content/:contentNumber/ai/engine-content', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.engineContent);
// V8 "Check again": the review list recomputed for the saved document by the
// engine's builders, with NO model call, so no rc credit gate (like run-status
// and engine-content). Not rejectIfDone: it changes no text.
router.post('/:workspaceNumber/content/:contentNumber/ai/review-list/recheck', rwr, rf('aiChat'), rp('aiChat', 'use'), aiController.recheckReviewList);
// Brand Voice round 3 (UX 7.2): the article's voice and writer. Reading it
// needs read access to the article; choosing needs edit access. No credits,
// and not rejectIfDone: it is not article text.
// Round 3 trace (7.2-D1): the answer lists the workspace's voices, writers
// and the voice rules, so it also needs Brand Voice read access (the client
// role can read content but not Brand Voice). The editor hides the chips on 403.
router.get('/:workspaceNumber/content/:contentNumber/ai/voice', rwr, rp('content', 'read'), rp('brandVoice', 'read'), contentVoiceController.getVoice);
router.put('/:workspaceNumber/content/:contentNumber/ai/voice', rwr, rp('content', 'update'), rp('brandVoice', 'read'), contentVoiceController.putVoice);
// Threads Phase 1: durable conversation history. Gated on the aiThreads flag
// (rf — the same flag also gates the capture writes via flagService inside
// the handlers) + the aiChat permission family like run-status. No rc.
router.get('/:workspaceNumber/content/:contentNumber/ai/thread', rwr, rf('aiThreads'), rp('aiChat', 'use'), aiController.getThread);
router.post('/:workspaceNumber/content/:contentNumber/ai/threads', rwr, rf('aiThreads'), rp('aiChat', 'use'), aiController.newThread);
// Threads Phase 4: picker list + resume-an-archived-conversation.
router.get('/:workspaceNumber/content/:contentNumber/ai/threads', rwr, rf('aiThreads'), rp('aiChat', 'use'), aiController.listThreads);
router.post('/:workspaceNumber/content/:contentNumber/ai/threads/:threadId/activate', rwr, rf('aiThreads'), rp('aiChat', 'use'), aiController.activateThread);
// Conversations Phase 2: rename. Same four-middleware shape as its siblings —
// threadCapture/threadUx assert that shape, and a route that gates differently
// is how a permission hole gets introduced by copy-paste.
router.patch('/:workspaceNumber/content/:contentNumber/ai/threads/:threadId', rwr, rf('aiThreads'), rp('aiChat', 'use'), aiController.renameThread);
// Conversations Phase 5: permanent delete. Same four-middleware shape; the
// handler carries the in-flight guard and the Phase-4 session eviction.
router.delete('/:workspaceNumber/content/:contentNumber/ai/threads/:threadId', rwr, rf('aiThreads'), rp('aiChat', 'use'), aiController.deleteThread);

// Plan mode under content (M1 — writing-engine plan mode).
// Gated like the confirm family (ai/plan-confirm): rf('aiChat') + rp('aiChat','use').
// The 'aiChat' resource only defines a 'use' action (configPermissions), and
// approve/reopen spend credits + trigger agent execution, so every route —
// including the GETs — requires 'use'; membership alone is insufficient.
// rejectIfDone on the four that start or resume AI work (enter/fast/approve/
// reopen); reading, patching and rejecting a plan stay open on a done article.
router.post('/:workspaceNumber/content/:contentNumber/plan/enter', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), planController.enter);
router.post('/:workspaceNumber/content/:contentNumber/plan/fast', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), planController.fast);
router.get('/:workspaceNumber/content/:contentNumber/plan', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.get);
router.patch('/:workspaceNumber/content/:contentNumber/plan', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.patch);
router.post('/:workspaceNumber/content/:contentNumber/plan/approve', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), planController.approve);
// QA B91: set aside an approved outline that has not been written yet (no
// credits, no AI work), the way out of an article locked by it.
router.post('/:workspaceNumber/content/:contentNumber/plan/withdraw', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), planController.withdraw);
router.get('/:workspaceNumber/content/:contentNumber/plan/approvable', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.approvable);
router.post('/:workspaceNumber/content/:contentNumber/plan/reject', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.reject);
router.post('/:workspaceNumber/content/:contentNumber/plan/reopen', rwr, rf('aiChat'), rp('aiChat', 'use'), rejectIfDone(), planController.reopen);
router.post('/:workspaceNumber/content/:contentNumber/plan/continue', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.continueResume);
router.get('/:workspaceNumber/content/:contentNumber/plan/history', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.history);
router.get('/:workspaceNumber/content/:contentNumber/plan/estimate', rwr, rf('aiChat'), rp('aiChat', 'use'), planController.estimate);

// CFS read-only endpoints for the frontend (M2 — user-facing transparency).
// Same gate: context surfaces the plan-mode working set, editor-tier only.
router.get('/:workspaceNumber/content/:contentNumber/context/list', rwr, rf('aiChat'), rp('aiChat', 'use'), contextController.userList);
router.get('/:workspaceNumber/content/:contentNumber/context/read', rwr, rf('aiChat'), rp('aiChat', 'use'), contextController.userRead);

module.exports = router;
