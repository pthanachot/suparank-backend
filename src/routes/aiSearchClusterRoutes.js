const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const aiSearchClusterController = require('../controllers/aiSearchClusterController');
const { authenticateToken } = require('../middleware/auth');
const { resolveWorkspaceWithRole: rwr, requirePermission: rp, requireFeature: rf } = require('../middleware/permissions');
// Phase 10: granular v4 policy gate (permissions.policy) is authoritative on
// credit/sensitive actions; the CI route-scan guard matches `requirePermission('...')`.
const { requirePermission } = require('../middleware/permissions.policy');
const { requireCredits: rc } = require('../middleware/creditGate');
const { resolveCredits } = require('../config/creditRules');
const { makeHandler: rateLimitedHandler } = require('../middleware/apiRateLimit');

// Topical Map, called Search Clusters before (kc/SPEC-v3.md; job model
// kc/SPEC.md D3/D4). The paths keep the old name. Same flag,
// plan and role visibility as Keyword Research: every route sits behind
// rwr + rf('keywords').
router.use(authenticateToken);

const rwrKw = [rwr, rf('keywords')];

// A run is a flat 15 credits on every tier (not a fixed bundle, so Free pays
// from its sample pool), 20 with the live ChatGPT check (aiCheck: true). The
// controller holds exactly this price.
// v4: base by mode (15 new/drill, 10 more) plus the ticked engines; the
// controller holds the same amount (aiCheck:true alone = ['chatgpt']).
const estClusteringRun = (req, { tier }) => {
  const b = req.body || {};
  const mode = b.mode === 'more' || b.mode === 'drill' ? b.mode : 'new';
  let checkEngines = Array.isArray(b.checkEngines) ? [...new Set(b.checkEngines.filter((e) => typeof e === 'string'))] : null;
  if (!checkEngines) checkEngines = b.aiCheck === true ? ['chatgpt'] : [];
  return resolveCredits('clusteringRun', { tier, mode, checkEngines, aiCheck: checkEngines.includes('chatgpt') });
};

// 10 started runs per user per hour (copy of workspaceRoutes perUserLimiter).
// Refused requests (400, 402, 409, 503) do not count, so fixing a typo never
// spends the allowance. Placed before rwr, as workspaceRoutes does.
const RUN_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const createRunLimiter = rateLimit({
  windowMs: RUN_LIMIT_WINDOW_MS,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipFailedRequests: true,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  handler: rateLimitedHandler(RUN_LIMIT_WINDOW_MS, 'ai_search_clusters_run'),
});

// Every route on ONE line with all its gates (CI parsers: phase10Rbac A1, invariants).
router.get('/:workspaceNumber/search-clusters/meta', ...rwrKw, rp('keywords', 'read'), aiSearchClusterController.getMeta);
router.get('/:workspaceNumber/search-clusters', ...rwrKw, rp('keywords', 'read'), aiSearchClusterController.listRuns);
router.post('/:workspaceNumber/search-clusters', createRunLimiter, ...rwrKw, requirePermission('keywords.search'), rc('clusteringRun', estClusteringRun), aiSearchClusterController.createRun);
router.get('/:workspaceNumber/search-clusters/:runId', ...rwrKw, rp('keywords', 'read'), aiSearchClusterController.getRun);
router.get('/:workspaceNumber/search-clusters/:runId/map', ...rwrKw, rp('keywords', 'read'), aiSearchClusterController.getRunMap);
router.delete('/:workspaceNumber/search-clusters/:runId', ...rwrKw, requirePermission('keywords.deleteHistory'), aiSearchClusterController.deleteRun);

module.exports = router;
