/**
 * Admin Publishing monitor (pub/SPEC.md D17, section 5 "Admin").
 * Mounted at /api/admin/publishing behind [authenticateToken, validateAdmin]
 * (routes/adminPublishingRoutes.js). Platform admins only.
 *
 * Mutations (run, acknowledge, verify) are written to AdminAuditLog through
 * adminAuditService, fire-and-forget. The action names below fall back to
 * local strings until adminAuditActions.js lists them.
 */

const adminAudit = require('../services/adminAuditService');
const A = require('../services/adminAuditActions');
const monitor = require('../services/publish/monitor/monitorService');

const ACTIONS = Object.freeze({
  RUN: A.PUBLISHING_MONITOR_RUN || 'admin.publishing.monitor_run',
  ACKNOWLEDGE: A.PUBLISHING_REASON_ACKNOWLEDGE || 'admin.publishing.reason_acknowledge',
  VERIFY: A.PUBLISHING_VERSION_VERIFY || 'admin.publishing.version_verify',
});

// "Run checks now" waits this long, then answers 202 and keeps running.
const RUN_WAIT_MS = 25 * 1000;
const REASON_ID = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

function sendError(res, err, label) {
  if (err instanceof monitor.MonitorError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error(`[admin-publishing] ${label} failed: ${(err && err.message) || err}`);
  return res.status(500).json({ error: 'Something went wrong on our side. Try again in a few minutes.', code: 'PUBLISH_INTERNAL' });
}

async function overview(req, res) {
  try {
    return res.json(await monitor.overview());
  } catch (err) {
    return sendError(res, err, 'overview');
  }
}

async function run(req, res) {
  try {
    // A run on any replica (its marker on the status rows): wait for that one.
    if (await monitor.isRunningAnywhere()) return res.status(202).json({ done: false, running: true });
    adminAudit.fromReq(req, { action: ACTIONS.RUN, targetType: 'publishing', targetId: 'monitor', meta: { force: true } });
    const runPromise = monitor.runAll({ force: true });
    let timer;
    const waited = await Promise.race([
      runPromise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), RUN_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    if (!waited || (waited.skipped && waited.reason === 'running')) return res.status(202).json({ done: false, running: true });
    if (waited.skipped && waited.reason === 'db') {
      return res.status(503).json({ error: 'The database is not ready. Try again in a minute.', code: 'PUBLISH_NOT_CONFIGURED' });
    }
    return res.json({ done: true, result: waited, overview: await monitor.overview() });
  } catch (err) {
    return sendError(res, err, 'run');
  }
}

async function acknowledge(req, res) {
  try {
    const reasonId = req.body && typeof req.body.reasonId === 'string' ? req.body.reasonId.trim() : '';
    if (!REASON_ID.test(reasonId)) return res.status(400).json({ error: 'Choose a reason to acknowledge.', code: 'INVALID_REASON' });
    const { provider } = req.params;
    const out = await monitor.acknowledge(provider, reasonId, req.user);
    if (!out.alreadyAcknowledged) {
      adminAudit.fromReq(req, {
        action: ACTIONS.ACKNOWLEDGE,
        targetType: 'publishing',
        targetId: provider,
        meta: { reasonId, severity: out.reason ? out.reason.severity : null },
      });
    }
    return res.json(out);
  } catch (err) {
    return sendError(res, err, 'acknowledge');
  }
}

async function verify(req, res) {
  try {
    const version = req.body && typeof req.body.version === 'string' ? req.body.version.trim() : '';
    const { provider } = req.params;
    const out = await monitor.markVerified(provider, version, req.user);
    adminAudit.fromReq(req, {
      action: ACTIONS.VERIFY,
      targetType: 'publishing',
      targetId: provider,
      ...adminAudit.withDiff({ verifiedOverride: out.before }, { verifiedOverride: out.after }),
      meta: { verified: out.verified },
    });
    return res.json(out);
  } catch (err) {
    return sendError(res, err, 'verify');
  }
}

async function signals(req, res) {
  try {
    return res.json({ provider: req.params.provider, signals: await monitor.listSignals(req.params.provider, { limit: req.query.limit }) });
  } catch (err) {
    return sendError(res, err, 'signals');
  }
}

async function failures(req, res) {
  try {
    const provider = typeof req.query.provider === 'string' && req.query.provider ? req.query.provider : null;
    if (provider && !require('../services/publish/providers').isProviderId(provider)) {
      return res.status(400).json({ error: 'This provider is not supported.', code: 'INVALID_PROVIDER' });
    }
    return res.json({ failures: await monitor.recentFailures({ provider, limit: req.query.limit }) });
  } catch (err) {
    return sendError(res, err, 'failures');
  }
}

module.exports = { overview, run, acknowledge, verify, signals, failures, ACTIONS };
