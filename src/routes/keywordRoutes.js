const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const keywordController = require('../controllers/keywordController');
const { authenticateToken } = require('../middleware/auth');
const { resolveWorkspaceWithRole: rwr, requirePermission: rp, requireFeature: rf } = require('../middleware/permissions');
// Phase 10: granular v4 policy gate (permissions.policy) is authoritative on
// credit/sensitive actions; the CI route-scan guard matches `requirePermission('...')`.
const { requirePermission } = require('../middleware/permissions.policy');
const { requireQuota: rq } = require('../middleware/tierEnforcement');
const { requireCredits: rc } = require('../middleware/creditGate');
const { resolveCredits } = require('../config/creditRules');

// All keyword routes require authentication
router.use(authenticateToken);

// Shared middleware: resolve workspace + check feature flag
const rwrKw = [rwr, rf('keywords')];

// Phase 6: keyword lookup bills 1 credit/row DELIVERED, capped at 50 (Free =
// fixed bundle → 0, count-gated by keywordSearches). The gate can't know the
// delivered row count pre-flight, so it reserves the conservative cap (50 for
// paid); searchKeywords settles to the actual row count via deductForRequest.
const estKeyword = (_req, { tier }) => resolveCredits('keywordLookup', { tier, rows: 50 });

// Search keywords (DataForSEO)
// serveInFlightDuplicate answers a duplicate of a search already running in
// this workspace BEFORE the quota gate, so it shares that search's outcome
// instead of reading the lookup the first request just reserved (KR trust fix).
// Destructured like serveCachedDetail below, so the route→gate source parser
// (tests/keywords/helpers/securityCoverage.js) still sees every gate.
const { serveInFlightDuplicate } = keywordController;
router.post('/:workspaceNumber/keywords/search', ...rwrKw, requirePermission('keywords.search'), serveInFlightDuplicate, rq('keywordSearches', 'maxKeywordLookupsPerMonth', 'keywordLimitType'), rc('keywordLookup', estKeyword), keywordController.searchKeywords);

// Get SERP detail for a single keyword (Serper). NOT credit-billed: the SERP
// fetch maps to serpDeepDive, which is INACTIVE in creditCosts (a distinct
// metered action isn't built) — it stays entitlement-gated (keywordSearches) only.
// serveCachedDetail answers cache hits (free) BEFORE the quota gate for
// keywords from this workspace's own searches (?from=<seed>), so a user at
// their limit can still reopen details of research they paid for. Everything
// else reaches rq() as before.
const { serveCachedDetail } = keywordController;
router.get('/:workspaceNumber/keywords/detail', ...rwrKw, requirePermission('keywords.search'), serveCachedDetail, rq('keywordSearches', 'maxKeywordLookupsPerMonth', 'keywordLimitType'), keywordController.getKeywordDetail);

// Research history
router.get('/:workspaceNumber/keywords/history', ...rwrKw, rp('keywords', 'read'), keywordController.getSearchHistory);
router.delete('/:workspaceNumber/keywords/history/:historyId', ...rwrKw, requirePermission('keywords.deleteHistory'), keywordController.deleteSearchHistory);

// Get cached results (read-only, no DataForSEO call — for viewers loading history)
router.get('/:workspaceNumber/keywords/cached', ...rwrKw, rp('keywords', 'read'), keywordController.getCachedResults);

// Get supported countries list
router.get('/:workspaceNumber/keywords/countries', ...rwrKw, rp('keywords', 'read'), keywordController.getCountries);

module.exports = router;
