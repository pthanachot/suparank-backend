'use strict';

/**
 * Counts which feature an answered request belongs to (config/featureCatalog),
 * how it ended and how long it took. Mounted on /api/ in index.js.
 *
 * It only adds to counters in memory after the answer has gone out: no lookup,
 * no waiting, and a mistake in here never reaches the answer. What it needs to
 * know about a person is the id. Kill switch: USAGE_TRACKING=off.
 */
const catalog = require('../config/featureCatalog');
const counters = require('../services/insights/featureCounters');
const { trackingOn } = require('../services/insights/settings');

/** "You have reached a limit", in the words of our own answers. */
const LIMIT_CODES = new Set([
  'INSUFFICIENT_CREDITS', 'QUOTA_EXCEEDED', 'ARTICLE_LIMIT_REACHED', 'TEST_LIMIT_REACHED', 'DRAFT_FETCH_LIMIT', 'FETCH_LIMIT',
  'PLATFORM_LIMIT', 'UPGRADE_REQUIRED', 'DAILY_NOT_ON_PLAN', 'TRACKING_REQUIRES_PAID_PLAN', 'LOCKED', 'OVER_PLAN_LIMIT', 'PROMPT_LIMIT_ON_MOVE',
]);
const ERRORS = new Set([400, 408, 409, 413, 415, 422]);
/** An :orgId in an address can be anything a person typed: a wrong one is answered with 400, and a 400 counts. */
const OBJECT_ID = /^[0-9a-f]{24}$/i;

/** 'ok', 'lim', 'err', or null for an answer that says nothing about the feature. */
function resultOf(status, code) {
  if (status >= 200 && status < 400) return 'ok';
  if (status === 402 || ((status === 403 || status === 429) && LIMIT_CODES.has(code))) return 'lim';
  return status >= 500 || ERRORS.has(status) ? 'err' : null;
}

/** The action of this request, or null. */
function actionOf(req) {
  const path = req.route?.path;
  if (typeof path !== 'string') return null;
  // A handler that called next(err) leaves baseUrl empty (Express 4).
  return req.baseUrl
    ? catalog.routeAction(req.method, req.baseUrl.toLowerCase() + path)
    : catalog.routeAction(req.method, path) || catalog.routeActionByUrl(req.method, path, req.originalUrl);
}

function count(req, res, code, started) {
  // The browser stopped before we answered. A stream that had opened counts.
  if (!res.headersSent) return;
  const result = resultOf(res.statusCode, code);
  if (!result) return;
  const action = actionOf(req);
  if (!action) return;
  const user = req.user;
  // Support sessions, people on a white label address, clients of our customers.
  if (user && (user.impersonatedBy || user.tenantOrgId)) return;
  if (req.workspaceRole === 'client') return;
  const org = req.workspace?.organizationId || (OBJECT_ID.test(req.params?.orgId) ? req.params.orgId.toLowerCase() : '');
  counters.add(user?.userId ? String(user.userId) : '', org ? String(org) : '', action.f, action.a, result, Date.now() - started);
}

function featureUsage(req, res, next) {
  if (!trackingOn()) return next();
  const started = Date.now();
  let code = null;
  const json = res.json;
  res.json = function countedJson(body) {
    if (res.statusCode >= 400 && body && typeof body.code === 'string') code = body.code;
    return json.call(this, body);
  };
  res.once('close', () => {
    try { count(req, res, code, started); } catch (err) { console.error('[insights] request not counted:', err.message); }
  });
  return next();
}

module.exports = featureUsage;
module.exports.resultOf = resultOf;
module.exports.LIMIT_CODES = LIMIT_CODES;
