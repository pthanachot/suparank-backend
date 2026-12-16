/**
 * AI Visits: the install check (aiv/SPEC.md section 6).
 *
 * POST /:siteId/check sets a fresh check (nonce, requestedAt, receivedAt
 * cleared), then our server opens https://<host>/?aiv_check=<nonce> with the
 * user agent "Mozilla/5.0 (compatible; AIVisitsCheck/1.0)" through the SSRF
 * guard (access.fetchPublic). A working server tracker reports that visit as
 * a check event (never counted, D9); the ingest then sets check.receivedAt
 * and the frontend, which polls the site list, shows "Receiving data".
 *
 * One check per site every 15 seconds: the claim is an atomic update of
 * check.requestedAt, so parallel clicks run one check. The fetch result
 * (status or a plain error) is stored for the Setup tab.
 *
 * A paused site and a site past the plan limit (review V6-3: the ingest
 * refuses its trackers, so the check could never pass) are refused with 409
 * before anything is claimed or fetched.
 */

const crypto = require('crypto');
const AiVisitSite = require('../../models/AiVisitSite');
const sites = require('./sites');
const access = require('./access');

const { AivError } = sites;

const CHECK_UA = 'Mozilla/5.0 (compatible; AIVisitsCheck/1.0)';
const CHECK_INTERVAL_MS = 15 * 1000;
const CHECK_TIMEOUT_MS = 10 * 1000;
const CHECK_MAX_BYTES = 16 * 1024;

/**
 * True when the site is past its org's plan limit (sites.overLimitSiteIds, the
 * rule keys.contextFor applies to the ingest). Best effort: a failed plan read
 * lets the check run, as the ingest does.
 */
async function overPlanLimit(site) {
  try {
    let orgId = site.organizationId;
    if (!orgId) {
      const row = await AiVisitSite.findOne({ _id: site._id, workspaceId: site.workspaceId }).select('organizationId').lean();
      orgId = row && row.organizationId;
    }
    if (!orgId) return false;
    const { maxSites } = await sites.planLimits(orgId);
    return (await sites.overLimitSiteIds(orgId, maxSites)).has(String(site._id));
  } catch (err) {
    console.error('[aiVisits] plan limit check before the install check failed:', err.message);
    return false;
  }
}

/**
 * @returns {Promise<{ requestedAt: string, fetchStatus: number|null, fetchError: string|null }>}
 */
async function runCheck(site, { now = new Date() } = {}) {
  if (site.enabled === false) {
    throw new AivError(409, 'AIV_PAUSED', 'Tracking is paused for this website. Resume it, then check again.');
  }
  if (await overPlanLimit(site)) {
    throw new AivError(
      409,
      'AIV_OVER_LIMIT',
      'This website is over the plan limit, so its data is ignored. Upgrade or delete another website first.',
    );
  }
  const nonce = crypto.randomBytes(12).toString('hex');
  const cutoff = new Date(now.getTime() - CHECK_INTERVAL_MS);
  const claimed = await AiVisitSite.findOneAndUpdate(
    {
      _id: site._id,
      workspaceId: site.workspaceId,
      $or: [{ 'check.requestedAt': null }, { 'check.requestedAt': { $lte: cutoff } }],
    },
    {
      $set: {
        'check.nonce': nonce,
        'check.requestedAt': now,
        'check.receivedAt': null,
        'check.source': null,
        'check.fetchStatus': null,
        'check.fetchError': null,
      },
    },
    { new: true },
  ).select('_id host').lean();
  if (!claimed) {
    const current = await AiVisitSite.findOne({ _id: site._id, workspaceId: site.workspaceId }).select('check').lean();
    if (!current) throw new AivError(404, 'AIV_NOT_FOUND', 'This website is not tracked in this workspace.');
    const last = current.check && current.check.requestedAt ? new Date(current.check.requestedAt).getTime() : now.getTime();
    const retryAfter = Math.max(1, Math.ceil((last + CHECK_INTERVAL_MS - now.getTime()) / 1000));
    throw new AivError(429, 'AIV_RATE_LIMITED', `Wait ${retryAfter} seconds, then check again.`, { retryAfter });
  }

  let fetchStatus = null;
  let fetchError = null;
  try {
    const res = await access.fetchPublic(`https://${claimed.host}/?aiv_check=${nonce}`, {
      timeoutMs: CHECK_TIMEOUT_MS,
      maxBytes: CHECK_MAX_BYTES,
      userAgent: CHECK_UA,
      accept: 'text/html,*/*;q=0.8',
    });
    fetchStatus = typeof res.status === 'number' ? res.status : null;
  } catch (err) {
    fetchError = err instanceof access.FetchError ? String(err.message).slice(0, 300) : 'We could not reach the website.';
  }
  await AiVisitSite.updateOne(
    { _id: site._id, 'check.nonce': nonce },
    { $set: { 'check.fetchStatus': fetchStatus, 'check.fetchError': fetchError } },
  );
  return { requestedAt: now.toISOString(), fetchStatus, fetchError };
}

module.exports = { runCheck, CHECK_UA, CHECK_INTERVAL_MS };
