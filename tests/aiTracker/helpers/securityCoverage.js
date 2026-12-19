/**
 * Phase 8 — single source of truth for AI-Tracker security coverage.
 *
 * parseRoutes() extracts every route from aiTrackerRoutes.js SOURCE, so the
 * completeness checks in security-rbac.test.js fail the moment someone adds
 * a route without declaring its gate expectation AND its tenancy-probe
 * status here. That is the Phase 8 exit criterion, made executable.
 */

const fs = require('fs');
const path = require('path');

const ROUTES_FILE = path.resolve(__dirname, '../../../src/routes/aiTrackerRoutes.js');

function parseRoutes() {
  const src = fs.readFileSync(ROUTES_FILE, 'utf8');
  const routes = [];
  const re = /router\.(get|post|put|delete)\(\s*'([^']+)'\s*,([^;]*?)aiTrackerController\.(\w+)/gs;
  let m;
  while ((m = re.exec(src)) !== null) {
    const [, method, routePath, middle, handler] = m;
    routes.push({
      id: `${method.toUpperCase()} ${routePath}`,
      method: method.toUpperCase(),
      path: routePath,
      handler,
      gates: {
        policy: [...middle.matchAll(/requirePermission\('([^']+)'\)/g)].map((x) => x[1]),
        legacy: [...middle.matchAll(/rp\('([^']+)',\s*'([^']+)'\)/g)].map((x) => `${x[1]}:${x[2]}`),
        quota: /rq\(/.test(middle),
        credits: /rc\(/.test(middle),
      },
    });
  }
  return routes;
}

/**
 * Expected gate per route id. `policy` = granular v4 key, `legacy` = old
 * Permission-grid pair. Every parsed route MUST have an entry.
 */
const EXPECTED_GATES = {
  'GET /:workspaceNumber/ai-tracker': { legacy: 'aiTracker:read' },
  'PUT /:workspaceNumber/ai-tracker': { policy: 'tracker.manageMonitor' },
  'POST /:workspaceNumber/ai-tracker/suggest-prompts': { policy: 'tracker.managePrompts', credits: true },
  'POST /:workspaceNumber/ai-tracker/setup': { policy: 'tracker.manageMonitor' },
  'GET /:workspaceNumber/ai-tracker/scan-details': { legacy: 'aiTracker:read' },
  'GET /:workspaceNumber/ai-tracker/changes': { legacy: 'aiTracker:read' },
  'GET /:workspaceNumber/ai-tracker/scan': { legacy: 'aiTracker:read' },
  'POST /:workspaceNumber/ai-tracker/scan': { policy: 'tracker.refreshAll', credits: true },
  'POST /:workspaceNumber/ai-tracker/prompts/:promptId/refresh': { policy: 'tracker.refreshOne', credits: true },
  'POST /:workspaceNumber/ai-tracker/prompts': { policy: 'tracker.managePrompts', quota: true },
  // AI Search audit B7: no rq() on track-keyword; the controller checks the
  // prompt quota itself, only for the prompts it creates.
  'POST /:workspaceNumber/content/:contentNumber/track-keyword': { policy: 'tracker.managePrompts' },
  'DELETE /:workspaceNumber/content/:contentNumber/track-keyword': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/prompts/bulk-delete': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/prompts/bulk-update': { policy: 'tracker.managePrompts' },
  'PUT /:workspaceNumber/ai-tracker/prompts/:promptId': { policy: 'tracker.managePrompts' },
  'DELETE /:workspaceNumber/ai-tracker/prompts/:promptId': { policy: 'tracker.managePrompts' },
  // v3 (contract 1, UX #1 "Wrong?"): answer corrections, like the prompts they belong to.
  'POST /:workspaceNumber/ai-tracker/prompts/:promptId/corrections': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/corrections': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/competitors/dismiss': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/competitors/undismiss': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/action-items': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/competitors': { policy: 'tracker.managePrompts' },
  'DELETE /:workspaceNumber/ai-tracker/competitors/:competitorId': { policy: 'tracker.managePrompts' },
  'GET /:workspaceNumber/ai-tracker/monitors': { legacy: 'aiTracker:read' },
  'POST /:workspaceNumber/ai-tracker/monitors': { policy: 'tracker.manageMonitor' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId': { legacy: 'aiTracker:read' },
  'PUT /:workspaceNumber/ai-tracker/monitors/:monitorId': { policy: 'tracker.manageMonitor' },
  'DELETE /:workspaceNumber/ai-tracker/monitors/:monitorId': { policy: 'tracker.manageMonitor' },
  // v3 (contract 2, "This is my site"): the brand's own domains, like the monitor's settings.
  'POST /:workspaceNumber/ai-tracker/own-domains': { policy: 'tracker.manageMonitor' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/own-domains': { policy: 'tracker.manageMonitor' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/scan-details': { legacy: 'aiTracker:read' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/changes': { legacy: 'aiTracker:read' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/history': { legacy: 'aiTracker:read' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/scan': { legacy: 'aiTracker:read' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/scan': { policy: 'tracker.refreshAll', credits: true },
  // v3 (M6): the FREE retry of failed checks (no credit gate by design).
  'POST /:workspaceNumber/ai-tracker/scan/retry-failed': { policy: 'tracker.refreshAll' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/scan/retry-failed': { policy: 'tracker.refreshAll' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/refresh': { policy: 'tracker.refreshOne', credits: true },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts': { policy: 'tracker.managePrompts', quota: true },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/bulk-delete': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/bulk-update': { policy: 'tracker.managePrompts' },
  'PUT /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId': { policy: 'tracker.managePrompts' },
  'DELETE /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/dismiss': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/undismiss': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/action-items': { policy: 'tracker.managePrompts' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors': { policy: 'tracker.managePrompts' },
  'DELETE /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/:competitorId': { policy: 'tracker.managePrompts' },
};

/**
 * Tenancy coverage per route id: either { probe: '<test name in
 * security-tenancy.test.js>' } or { exempt: '<why no cross-tenant ids are
 * reachable>' }. Every parsed route MUST have an entry.
 */
const TENANCY_COVERAGE = {
  'GET /:workspaceNumber/ai-tracker': { exempt: 'workspace-scoped via rwr; no foreign ids in path/body' },
  'PUT /:workspaceNumber/ai-tracker': { exempt: 'resolveTracker(workspace) — operates on own workspace tracker only' },
  'POST /:workspaceNumber/ai-tracker/suggest-prompts': { exempt: 'takes only a domain string; no ids' },
  'POST /:workspaceNumber/ai-tracker/setup': { exempt: 'creates resources in own workspace only' },
  'GET /:workspaceNumber/ai-tracker/scan-details': { exempt: 'resolveTracker(workspace); date query only' },
  'GET /:workspaceNumber/ai-tracker/changes': { probe: 'getRangeChanges legacy: foreign scan ids' },
  'GET /:workspaceNumber/ai-tracker/scan': { exempt: 'resolveTracker(workspace); no ids' },
  'POST /:workspaceNumber/ai-tracker/scan': { exempt: 'resolveTracker(workspace); no ids' },
  'POST /:workspaceNumber/ai-tracker/prompts/:promptId/refresh': { probe: 'refreshPrompt legacy: foreign promptId' },
  'POST /:workspaceNumber/ai-tracker/prompts': { exempt: 'creates under own resolveTracker(workspace) tracker' },
  'POST /:workspaceNumber/content/:contentNumber/track-keyword': { probe: 'trackContentKeyword: foreign contentNumber' },
  'DELETE /:workspaceNumber/content/:contentNumber/track-keyword': { probe: 'untrackContentKeyword: foreign contentNumber' },
  'POST /:workspaceNumber/ai-tracker/prompts/bulk-delete': { probe: 'legacy bulk-delete: foreign promptIds survive' },
  'POST /:workspaceNumber/ai-tracker/prompts/bulk-update': { probe: 'legacy bulk-update: foreign promptIds unchanged' },
  'PUT /:workspaceNumber/ai-tracker/prompts/:promptId': { probe: 'legacy updatePrompt: foreign promptId' },
  'DELETE /:workspaceNumber/ai-tracker/prompts/:promptId': { probe: 'legacy removePrompt: foreign promptId' },
  // v3 (contract 1): answer corrections.
  'POST /:workspaceNumber/ai-tracker/prompts/:promptId/corrections': { probe: 'setPromptCorrection legacy: foreign promptId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/corrections': { probe: 'setPromptCorrection: foreign monitorId, foreign promptId and foreign scanId' },
  'POST /:workspaceNumber/ai-tracker/competitors/dismiss': { exempt: 'dismiss takes a NAME (no id) and writes to the own-workspace tracker resolved by resolveTracker — verified at controller :3808-3814' },
  'POST /:workspaceNumber/ai-tracker/competitors/undismiss': { exempt: 'undismiss takes a NAME (no id) and writes only to the own-workspace tracker resolved by resolveTracker (resolveRouteTracker)' },
  'POST /:workspaceNumber/ai-tracker/action-items': { probe: 'setActionItemState legacy: foreign prompt key' },
  'POST /:workspaceNumber/ai-tracker/competitors': { exempt: 'creates under own tracker' },
  'DELETE /:workspaceNumber/ai-tracker/competitors/:competitorId': { probe: 'legacy removeCompetitor: foreign competitorId' },
  'GET /:workspaceNumber/ai-tracker/monitors': { exempt: 'lists own workspace only' },
  'POST /:workspaceNumber/ai-tracker/monitors': { exempt: 'creates in own workspace' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId': { probe: 'getMonitor: foreign monitorId' },
  'PUT /:workspaceNumber/ai-tracker/monitors/:monitorId': { probe: 'updateMonitor: foreign monitorId' },
  'DELETE /:workspaceNumber/ai-tracker/monitors/:monitorId': { probe: 'deleteMonitor: foreign monitorId' },
  // v3 (contract 2): probed in brand-profile.v3.test.js.
  'POST /:workspaceNumber/ai-tracker/own-domains': { exempt: 'resolveTracker(workspace); the body is a domain string, no ids' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/own-domains': { probe: 'updateOwnDomains: foreign monitorId' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/scan-details': { probe: 'getScanDetails: foreign monitorId' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/changes': { probe: 'getRangeChanges: foreign monitorId' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/history': { probe: 'getPromptHistory: foreign monitorId' },
  'GET /:workspaceNumber/ai-tracker/monitors/:monitorId/scan': { probe: 'getMonitorScanStatus: foreign monitorId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/scan': { probe: 'triggerMonitorScan: foreign monitorId' },
  // v3 (M6): the free retry of failed checks.
  'POST /:workspaceNumber/ai-tracker/scan/retry-failed': { exempt: 'resolveTracker(workspace); no ids' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/scan/retry-failed': { probe: 'retryFailedChecks: foreign monitorId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId/refresh': { probe: 'refreshPrompt: own monitor + foreign promptId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts': { probe: 'addMonitorPrompt: foreign monitorId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/bulk-delete': { probe: 'bulkDeleteMonitorPrompts: foreign promptIds survive' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/bulk-update': { probe: 'bulkUpdatePrompts: foreign promptIds unchanged under own monitor' },
  'PUT /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId': { probe: 'updateMonitorPrompt: foreign promptId under own monitor' },
  'DELETE /:workspaceNumber/ai-tracker/monitors/:monitorId/prompts/:promptId': { probe: 'removeMonitorPrompt: foreign promptId survives' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/dismiss': { probe: 'dismissMonitorSuggestedCompetitor: foreign monitorId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/undismiss': { probe: 'restoreSuggestedCompetitor: foreign monitorId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/action-items': { probe: 'setActionItemState: foreign monitorId' },
  'POST /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors': { probe: 'addMonitorCompetitor: foreign monitorId' },
  'DELETE /:workspaceNumber/ai-tracker/monitors/:monitorId/competitors/:competitorId': { probe: 'removeMonitorCompetitor: foreign competitorId survives' },
};

module.exports = { parseRoutes, EXPECTED_GATES, TENANCY_COVERAGE };
