'use strict';

/**
 * What the site of a dashboard may read right now: Search Console, Analytics
 * and Bing. Read once per request, always from the database and before any
 * kept number is served, so a disconnect, a lock or a removed link counts at
 * once. ctx comes from the stored dashboard, never from the browser; the site
 * must still belong to its workspace and organization.
 */

const cache = require('./cache');

const memo = new WeakMap(); // ctx -> promise

const same = (a, b) => !!a && !!b && String(a) === String(b);
/** A connection made again (another account) never sees answers of the old one. */
const stamp = (conn) => (conn?.connectedAt ? new Date(conn.connectedAt).getTime() : 0);

async function read(ctx) {
  const Site = require('../../models/Site');
  const GscConnection = require('../../models/GscConnection');
  const Ga4Connection = require('../../models/Ga4Connection');
  const Ga4SiteLink = require('../../models/Ga4SiteLink');
  const BingConnection = require('../../models/BingConnection');
  const BingSiteLink = require('../../models/BingSiteLink');
  const org = { organizationId: ctx.orgId };
  const ofSite = { siteId: ctx.siteId };
  const [found, gsc, ga4, ga4Link, bing, bingLink] = await Promise.all([
    ctx.siteId
      ? Site.findById(ctx.siteId).select('organizationId workspaceId url gscPropertyId gscPropertyType locked').lean()
      : null,
    GscConnection.findOne(org).select('refreshToken needsReconnect persistData connectedAt').lean(),
    Ga4Connection.findOne(org).select('refreshToken needsReconnect connectedAt').lean(),
    ctx.siteId ? Ga4SiteLink.findOne(ofSite).lean() : null,
    BingConnection.findOne(org).select('authType apiKey refreshToken needsReconnect connectedAt').lean(),
    ctx.siteId ? BingSiteLink.findOne(ofSite).lean() : null,
  ]);
  const site = found && same(found.organizationId, ctx.orgId) && same(found.workspaceId, ctx.workspaceId) ? found : null;
  // A link made by the site's organization before a move does not count.
  const own = (link) => (site && link && same(link.organizationId, ctx.orgId) ? link : null);

  const statusOf = (connected, conn, target) => {
    if (!connected) return 'not_connected';
    if (conn.needsReconnect) return 'needs_reconnect';
    if (!site || !target) return 'not_linked';
    return site.locked ? 'locked' : 'ok';
  };
  const ga4Target = own(ga4Link);
  const bingTarget = own(bingLink);
  return {
    site,
    // The Search Console switch "store no data" (Sites page).
    storage: gsc ? gsc.persistData !== false : true,
    gsc: {
      status: statusOf(!!gsc?.refreshToken, gsc, site?.gscPropertyId),
      property: site?.gscPropertyId || null,
      name: site?.gscPropertyId ? String(site.gscPropertyId).replace(/^sc-domain:/i, '') : null,
      stamp: stamp(gsc),
    },
    ga4: {
      status: statusOf(!!ga4?.refreshToken, ga4, ga4Target?.propertyId),
      property: ga4Target?.propertyId || null,
      name: ga4Target?.displayName || ga4Target?.propertyId || null,
      stamp: stamp(ga4),
    },
    bing: {
      status: statusOf(!!(bing?.apiKey || bing?.refreshToken), bing, bingTarget?.bingSiteUrl),
      property: bingTarget?.bingSiteUrl || null,
      name: bingTarget?.bingSiteUrl || null,
      stamp: stamp(bing),
    },
  };
}

/** The connections of one request; the same `ctx` object reads them once. */
function connections(ctx) {
  if (!memo.has(ctx)) {
    const job = read(ctx);
    memo.set(ctx, job);
    job.catch(() => memo.delete(ctx));
  }
  return memo.get(ctx);
}

/**
 * What the site may read now, in one text: part of the key of answers that join
 * several sources, so a disconnect, a lock or another property counts at once.
 * null when it could not be read: keep nothing then.
 */
async function stateStamp(ctx) {
  try {
    const conns = await connections(ctx);
    return ['gsc', 'ga4', 'bing'].map((s) => [conns[s].status, conns[s].property, conns[s].stamp].join(':')).join('|');
  } catch (err) {
    console.warn('[dashboard] connections not read:', err.message);
    return null;
  }
}

/**
 * cache options of one Google or Bing answer: identity, storage switch and
 * time. `filtered`: a view that somebody picked. From a client link those have
 * a limit (ctx.gate), and they stay in memory: nobody fills the database by
 * trying every country.
 */
function keepOptions(ctx, conns, source, fresh, { filtered = false } = {}) {
  const gate = filtered && ctx.gate ? ctx.gate : null;
  return {
    orgId: ctx.orgId,
    workspaceId: ctx.workspaceId,
    source,
    fresh: conns.storage ? fresh : Math.min(fresh, cache.NO_STORE_MS),
    keep: conns.storage ? cache.KEEP_MS : cache.NO_STORE_MS,
    store: conns.storage && !gate,
    gate,
  };
}

module.exports = { connections, stateStamp, keepOptions };
