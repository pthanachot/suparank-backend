const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTracker = require('../models/AiTracker');
const aiTrackerController = require('../controllers/aiTrackerController');
const { authenticateToken } = require('../middleware/auth');
const { resolveWorkspaceWithRole: rwr, requirePermission: rp, requireFeature: rf } = require('../middleware/permissions');
// Phase 8: the GRANULAR (v4 Table-3) policy gate — imported under its real name
// so the CI un-gated-credit-route guard's source scan matches `requirePermission('...')`.
const { requirePermission } = require('../middleware/permissions.policy');
const { requireQuota: rq } = require('../middleware/tierEnforcement');
// px/SPEC.md T1 (promptcap D10): a paid plan cannot spend Free lifetime slots
// on tracker prompts (quotaSource 'free' skipped the monthly churn guard).
const { ignoreFreeQuotaSourceOnPaid: noFreeSlotsOnPaid } = require('../services/trackerPromptCapacity');
const { requireCredits: rc } = require('../middleware/creditGate');
const { resolveCredits } = require('../config/creditRules');
// v3 lane G: read views run with the monitor's brand profile in scope (own
// domains count as cited, as on the dashboard).
const { scopeMiddleware: brandScope } = require('../services/aiTrackerBrandProfile');

// F4-14: live estimator for the scan credit gate. Was a literal `5` —
// allowed users with very low balances to pass the gate, then hit
// insufficient credits inside executeScan B6 which silently sets scanError
// (user clicks "Scan", nothing happens). The live estimate counts the active
// prompts that will actually run.
//
// Phase 6: on-demand refresh-all costs 15 × active prompts (P15), matching
// executeScan's fixed per-prompt deduction (was prompts × platforms × 4).
// Falls back to a small constant on lookup error (rather than 0) so a
// transient Mongo issue doesn't accidentally let a free scan through.
async function estimateScanCredits(req) {
  // px/SPEC.md P15: the fallback is one prompt's refresh price (15).
  const onePrompt = () => resolveCredits('trackerRefreshAll', { activePrompts: 1 });
  try {
    const wsNum = Number(req.params.workspaceNumber);
    if (!wsNum) return onePrompt();
    // Resolve tracker: legacy single-monitor by workspace, multi-monitor by id
    let tracker;
    if (req.params.monitorId && /^[0-9a-fA-F]{24}$/.test(req.params.monitorId)) {
      tracker = await AiTracker.findById(req.params.monitorId).select('_id workspaceId defaultModels lastScanAt').lean();
    } else {
      // Without monitorId, find the tracker via workspace. We don't have
      // req.workspace here (middleware chain order — actually we DO since
      // rwr ran before us, but lean and minimal).
      const ws = req.workspace;
      if (!ws) return onePrompt();
      tracker = await AiTracker.findOne({ workspaceId: ws._id }).select('_id workspaceId defaultModels lastScanAt').lean();
    }
    if (!tracker) return onePrompt();
    // A monitor whose first scan never finished re-runs that free first scan
    // (the controller bills it 0), so the gate must not ask for credits.
    if (!tracker.lastScanAt) return 0;
    const promptCount = await AiTrackerPrompt.countDocuments({
      trackerId: tracker._id,
      active: { $ne: false },
      locked: { $ne: true },
    });
    return Math.max(1, resolveCredits('trackerRefreshAll', { activePrompts: promptCount }));
  } catch (e) {
    console.warn('[ai-tracker] estimateScanCredits fallback to one prompt:', e.message);
    return onePrompt();
  }
}

// All AI tracker routes require authentication
router.use(authenticateToken);

// Shared middleware: resolve workspace + check feature flag
const rwrAiTracker = [rwr, rf('aiTracker')];

// ═══════════════════════════════════════════════════════════════════════════
// Legacy single-monitor routes (backward compatible)
// ═══════════════════════════════════════════════════════════════════════════

// Tracker dashboard
router.get('/:workspaceNumber/ai-tracker', ...rwrAiTracker, rp('aiTracker', 'read'), aiTrackerController.getTracker);
router.put('/:workspaceNumber/ai-tracker', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.updateTracker);

// Prompt suggestions (LLM-generated, domain-scoped — shared by all monitors).
// Phase 6: flat prompt-research charge (10; Free draws from the 200 sample pool).
// Controller finalizes with deductForRequest only when the LLM actually ran.
const estPromptResearch = (_req, { tier }) => resolveCredits('promptResearch', { tier });
// Phase 8: single on-demand refresh is a flat 5 (one prompt, all engines).
const estRefreshSingle = () => resolveCredits('trackerRefreshSingle');
router.post('/:workspaceNumber/ai-tracker/suggest-prompts', ...rwrAiTracker, requirePermission('tracker.managePrompts'), rc('promptResearch', estPromptResearch), aiTrackerController.suggestPrompts);

// Setup (onboarding) — creates the tracker/monitor → manageMonitor (Admin+)
router.post('/:workspaceNumber/ai-tracker/setup', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.setup);

// Historical scan details (shared handler — resolves legacy vs multi-monitor via req.params.monitorId)
router.get('/:workspaceNumber/ai-tracker/scan-details', ...rwrAiTracker, rp('aiTracker', 'read'), brandScope, aiTrackerController.getScanDetails);
// UX audit H2: per-answer changes between two full scans (the range picker).
router.get('/:workspaceNumber/ai-tracker/changes', ...rwrAiTracker, rp('aiTracker', 'read'), brandScope, aiTrackerController.getRangeChanges);

// Scan status & trigger
router.get('/:workspaceNumber/ai-tracker/scan', ...rwrAiTracker, rp('aiTracker', 'read'), aiTrackerController.getScanStatus);
// Refresh-all (5×n) → Admin+ (tracker.refreshAll)
router.post('/:workspaceNumber/ai-tracker/scan', ...rwrAiTracker, requirePermission('tracker.refreshAll'), rc('aiTrackerScan', estimateScanCredits), aiTrackerController.triggerScan);
// v3 (M6): FREE retry of the latest full scan's failed checks (no credit gate).
router.post('/:workspaceNumber/ai-tracker/scan/retry-failed', ...rwrAiTracker, requirePermission('tracker.refreshAll'), aiTrackerController.retryFailedChecks);

// Single on-demand refresh (5, one prompt) → Editor+ (tracker.refreshOne)
router.post('/:workspaceNumber/ai-tracker/prompts/:promptId/refresh', ...rwrAiTracker, requirePermission('tracker.refreshOne'), rc('trackerRefreshSingle', estRefreshSingle), aiTrackerController.refreshPrompt);

// Prompt CRUD → Editor+ (tracker.managePrompts)
router.post('/:workspaceNumber/ai-tracker/prompts', ...rwrAiTracker, requirePermission('tracker.managePrompts'), noFreeSlotsOnPaid, rq('aiTrackerPromptsCreated', 'maxAiTrackerPromptsPerMonth', 'aiTrackerPromptLimitType'), aiTrackerController.addPrompt);
// Rec 11: "Track this keyword" from the editor — adds the content's keyword
// (+ up to 2 fanout queries) as ordinary tracker prompts.
// AI Search audit B10 / D7: the weekly scheduled scans of these prompts are
// free (zero-credit cron path); nothing here bills credits.
// AI Search audit B7: no rq() on this route. The controller checks the monthly
// prompt quota itself, only when it will create prompts, for the exact batch
// size and the Phase 17 workspace ceiling (rq() 429'd calls that create nothing).
router.post('/:workspaceNumber/content/:contentNumber/track-keyword', ...rwrAiTracker, requirePermission('tracker.managePrompts'), noFreeSlotsOnPaid, aiTrackerController.trackContentKeyword);
// AI Search audit B2 / C5: unlink the article (its prompts stay on the AI
// Tracker page). Same gates as POST, no quota.
router.delete('/:workspaceNumber/content/:contentNumber/track-keyword', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.untrackContentKeyword);
router.post('/:workspaceNumber/ai-tracker/prompts/bulk-delete', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.bulkDeletePrompts);
// Bulk pause / resume ({ ids, active }) in one write.
router.post('/:workspaceNumber/ai-tracker/prompts/bulk-update', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.bulkUpdatePrompts);
router.put('/:workspaceNumber/ai-tracker/prompts/:promptId', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.updatePrompt);
router.delete('/:workspaceNumber/ai-tracker/prompts/:promptId', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.removePrompt);
// Test report v3 (UX #1, contract 1): answer corrections → Editor+ (tracker.managePrompts)
router.post('/:workspaceNumber/ai-tracker/prompts/:promptId/corrections', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.setPromptCorrection);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/corrections', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.setPromptCorrection);

// Competitor CRUD → Editor+ (tracker.managePrompts covers prompts/competitors)
router.post('/:workspaceNumber/ai-tracker/competitors/dismiss', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.dismissSuggestedCompetitor);
// Show a hidden (dismissed) competitor again.
router.post('/:workspaceNumber/ai-tracker/competitors/undismiss', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.restoreSuggestedCompetitor);
// UX audit H7: mark an action item done, dismiss it, record its draft, or
// reopen it (status null). Same role gate as the other tracker writes.
router.post('/:workspaceNumber/ai-tracker/action-items', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.setActionItemState);
router.post('/:workspaceNumber/ai-tracker/competitors', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.addCompetitor);
router.delete('/:workspaceNumber/ai-tracker/competitors/:competitorId', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.removeCompetitor);

// ═══════════════════════════════════════════════════════════════════════════
// Multi-monitor routes
// ═══════════════════════════════════════════════════════════════════════════

// Monitor list & create → create is manageMonitor (Admin+)
router.get('/:workspaceNumber/ai-tracker/monitors', ...rwrAiTracker, rp('aiTracker', 'read'), aiTrackerController.listMonitors);
router.post('/:workspaceNumber/ai-tracker/monitors', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.createMonitor);

// Single monitor CRUD → update/delete are manageMonitor (Admin+)
router.get('/:workspaceNumber/ai-tracker/monitors/:monitorId', ...rwrAiTracker, rp('aiTracker', 'read'), aiTrackerController.getMonitor);
router.put('/:workspaceNumber/ai-tracker/monitors/:monitorId', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.updateMonitor);
router.delete('/:workspaceNumber/ai-tracker/monitors/:monitorId', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.deleteMonitor);

// Test report v3 (UX #1 "This is my site", UX #2, contract 2): add or remove
// one of the brand's own domains → manageMonitor (Admin+), like the monitor's settings.
router.post('/:workspaceNumber/ai-tracker/own-domains', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.updateOwnDomains);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/own-domains', ...rwrAiTracker, requirePermission('tracker.manageMonitor'), aiTrackerController.updateOwnDomains);

// Monitor-scoped historical scan details
router.get('/:workspaceNumber/ai-tracker/monitors/:monitorId/scan-details', ...rwrAiTracker, rp('aiTracker', 'read'), brandScope, aiTrackerController.getScanDetails);
router.get('/:workspaceNumber/ai-tracker/monitors/:monitorId/changes', ...rwrAiTracker, rp('aiTracker', 'read'), brandScope, aiTrackerController.getRangeChanges);
// QA S6: a prompt's earlier answers, one entry per scan, newest first.
router.get('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/history', ...rwrAiTracker, rp('aiTracker', 'read'), brandScope, aiTrackerController.getPromptHistory);

// Monitor-scoped scan → refresh-all (Admin+)
router.get('/:workspaceNumber/ai-tracker/monitors/:monitorId/scan', ...rwrAiTracker, rp('aiTracker', 'read'), aiTrackerController.getMonitorScanStatus);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/scan', ...rwrAiTracker, requirePermission('tracker.refreshAll'), rc('aiTrackerScan', estimateScanCredits), aiTrackerController.triggerMonitorScan);
// v3 (M6): FREE retry of the monitor's latest full scan's failed checks (no credit gate).
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/scan/retry-failed', ...rwrAiTracker, requirePermission('tracker.refreshAll'), aiTrackerController.retryFailedChecks);

// Monitor-scoped single on-demand refresh (Editor+)
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/refresh', ...rwrAiTracker, requirePermission('tracker.refreshOne'), rc('trackerRefreshSingle', estRefreshSingle), aiTrackerController.refreshPrompt);

// Monitor-scoped prompts → Editor+ (tracker.managePrompts)
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts', ...rwrAiTracker, requirePermission('tracker.managePrompts'), noFreeSlotsOnPaid, rq('aiTrackerPromptsCreated', 'maxAiTrackerPromptsPerMonth', 'aiTrackerPromptLimitType'), aiTrackerController.addMonitorPrompt);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/bulk-delete', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.bulkDeleteMonitorPrompts);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/bulk-update', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.bulkUpdatePrompts);
router.put('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.updateMonitorPrompt);
router.delete('/:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.removeMonitorPrompt);

// Monitor-scoped competitors → Editor+ (tracker.managePrompts)
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/dismiss', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.dismissMonitorSuggestedCompetitor);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/undismiss', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.restoreSuggestedCompetitor);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/action-items', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.setActionItemState);
router.post('/:workspaceNumber/ai-tracker/monitors/:monitorId/competitors', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.addMonitorCompetitor);
router.delete('/:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/:competitorId', ...rwrAiTracker, requirePermission('tracker.managePrompts'), aiTrackerController.removeMonitorCompetitor);

module.exports = router;

// Exported for test coverage (plan Phase 2) — not part of the runtime API.
module.exports.__test = { estimateScanCredits };
