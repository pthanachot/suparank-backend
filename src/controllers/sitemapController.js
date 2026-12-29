const mongoose = require('mongoose');
const { domainToUnicode } = require('url');
const Sitemap = require('../models/Sitemap');
const CrawlPage = require('../models/CrawlPage');
const tierService = require('../services/tierService');
const { isPrivateIp, isBlockedHostname } = require('../services/ssrfGuard');
const { withLock, LockBusyError } = require('../services/orgLock');
const {
  startOrQueueCrawl,
  drainOrgQueue,
  compareRuns,
  deleteRunSnapshots,
  generateSitemapXml,
  generateCsv,
  isExportablePage,
  friendlyFetchError,
  assertCrawlableUrl,
  resolveFinalUrl,
  isSitemapFilePath,
  stripWww,
  SCHEDULE_MS,
  scheduledAfter,
  nextSchedulerRun,
} = require('../services/sitemapCrawlerService');

// ─── Shared helpers ──────────────────────────────────────────────────────────

function ensureValidObjectId(res, id, label) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: `Invalid ${label}` });
    return false;
  }
  return true;
}

// S11: never show database validation text. Map each failing field to a
// sentence; anything unexpected gets a generic one.
function handleMongooseError(res, err) {
  if (err instanceof mongoose.Error.ValidationError) {
    const fields = Object.keys(err.errors || {});
    let error = 'Some details are not valid. Check them and try again.';
    let code = 'VALIDATION_ERROR';
    if (fields.includes('label')) { error = 'Label must be 100 characters or fewer.'; code = 'LABEL_TOO_LONG'; }
    else if (fields.includes('url')) { error = 'The URL must be 2,048 characters or fewer.'; code = 'INVALID_URL'; }
    else if (fields.includes('schedule')) { error = 'Choose daily, weekly, monthly or manual crawls.'; }
    res.status(400).json({ error, code });
    return true;
  }
  if (err instanceof mongoose.Error.CastError) {
    res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    return true;
  }
  return false;
}

/** Escape regex metacharacters so a user string is matched literally. */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scopeFilter(req, id) {
  return { _id: id, organizationId: req.workspace.organizationId, workspaceId: req.workspace._id };
}

// ─── URL rules (S9, S10, S11) ────────────────────────────────────────────────

class InputError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * Validate and normalize what the user typed. Accepts a bare domain
 * ("example.com"), a site URL or a sitemap file URL. Only http(s) on a public
 * domain name or public IP. The stored form has a lowercase scheme and host,
 * no fragment, no default port and no trailing slash.
 */
function parseSitemapInput(raw) {
  const input = String(raw == null ? '' : raw).trim();
  if (!input) throw new InputError('Enter a website or sitemap URL.', 'INVALID_URL');
  if (/\s/.test(input)) throw new InputError('A web address cannot contain spaces.', 'INVALID_URL');

  let withScheme = input;
  const scheme = input.match(/^([a-z][a-z0-9+.-]*):/i);
  if (scheme) {
    const after = input.slice(scheme[0].length);
    const isHostPort = /^\d+([/?#]|$)/.test(after); // "example.com:8080/x"
    if (!isHostPort && !/^https?$/i.test(scheme[1])) {
      throw new InputError('Only http and https addresses can be crawled.', 'UNSUPPORTED_SCHEME');
    }
    if (isHostPort) withScheme = `https://${input}`;
    else if (!/^https?:\/\//i.test(input)) throw new InputError('This is not a valid web address.', 'INVALID_URL');
  } else {
    withScheme = `https://${input.replace(/^\/\//, '')}`;
  }

  let u;
  try { u = new URL(withScheme); } catch { throw new InputError('This is not a valid web address.', 'INVALID_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new InputError('Only http and https addresses can be crawled.', 'UNSUPPORTED_SCHEME');
  if (u.username || u.password) throw new InputError('Remove the user name and password from the address.', 'INVALID_URL');

  const host = u.hostname;
  if (!host) throw new InputError('This is not a valid web address.', 'INVALID_URL');
  const bare = host.startsWith('[') ? host.slice(1, -1) : host;
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) || bare.includes(':');
  if (isIp) {
    if (isPrivateIp(bare)) {
      throw new InputError('This address points to a private network, so it cannot be crawled.', 'PRIVATE_ADDRESS');
    }
  } else {
    if (isBlockedHostname(host)) throw new InputError('This address points to a private network, so it cannot be crawled.', 'PRIVATE_ADDRESS');
    const labels = host.split('.');
    const tld = labels[labels.length - 1];
    if (labels.length < 2 || !(/^[a-z]{2,63}$/.test(tld) || /^xn--[a-z0-9-]{2,59}$/.test(tld))) {
      throw new InputError('Enter a full domain name, such as example.com.', 'INVALID_URL');
    }
  }

  u.hash = '';
  let pathname = u.pathname;
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/';
  u.pathname = pathname;
  let url = u.href;
  if (url.endsWith('/') && u.pathname === '/' && !u.search) url = url.slice(0, -1);
  if (url.length > 2048) throw new InputError('The URL must be 2,048 characters or fewer.', 'INVALID_URL');
  return { url, host };
}

/** Scheme- and www-agnostic identity: "backlinko.com", "backlinko.com/page-sitemap.xml". */
function siteKeyOf(url) {
  try {
    const u = new URL(url);
    let path = u.pathname.length > 1 ? (u.pathname.replace(/\/+$/, '') || '/') : '';
    if (path === '/') path = '';
    return `${stripWww(u.host)}${path}${u.search}`;
  } catch {
    return null;
  }
}

/** The SSRF / DNS check at add time, with plain messages (S9, S11). */
async function assertPublicAndReachable(url, host) {
  try {
    await assertCrawlableUrl(url);
  } catch (err) {
    const msg = String(err && err.message || '');
    if (/^SSRF: (private IP|host resolves to private IP|host not allowed)/.test(msg)) throw new InputError('This address points to a private network, so it cannot be crawled.', 'PRIVATE_ADDRESS');
    if (/^SSRF: (DNS resolution failed|no DNS records)/.test(msg)) throw new InputError(`We could not find ${host}. Check the address.`, 'DOMAIN_NOT_FOUND');
    throw new InputError(friendlyFetchError(err, host), 'INVALID_URL');
  }
}

function defaultLabel(host) {
  try { return domainToUnicode(host) || host; } catch { return host; }
}

function cleanLabel(label) {
  if (label == null) return null;
  const t = String(label).replace(/\s+/g, ' ').trim();
  if (!t) return null; // S25: whitespace only = no label
  if (t.length > 100) throw new InputError('Label must be 100 characters or fewer.', 'LABEL_TOO_LONG');
  return t;
}

/** A tracked sitemap in this workspace that is the same site (S10), or null. */
async function findDuplicate(workspaceId, keys, exceptId = null) {
  const wanted = new Set(keys.filter(Boolean));
  if (!wanted.size) return null;
  const docs = await Sitemap.find({ workspaceId }).select('url siteKey resolvedUrl label').lean();
  for (const d of docs) {
    if (exceptId && String(d._id) === String(exceptId)) continue;
    const theirs = [d.siteKey, siteKeyOf(d.url), d.resolvedUrl ? siteKeyOf(d.resolvedUrl) : null];
    if (theirs.some((k) => k && wanted.has(k))) return d;
  }
  return null;
}

// The scheduler runs daily at 03:00 (src/index.js): the next crawl is the
// 03:00 run nearest to "last crawl + interval", never in the past.
function nextCrawlFor(schedule, lastCrawlAt = null) {
  const interval = SCHEDULE_MS[schedule || 'weekly'];
  if (!interval) return null;
  const base = lastCrawlAt ? new Date(lastCrawlAt).getTime() : Date.now();
  const at = scheduledAfter(base, interval);
  return at.getTime() >= Date.now() ? at : nextSchedulerRun(Date.now());
}

// ─── Rows and messages stored before this release ───────────────────────────

// Error text saved by the old crawler ("Cannot reach ftp: SSRF: DNS resolution
// failed: ftp") stays in the DB until the next crawl. Show it in plain words.
function presentCrawlError(msg) {
  if (!msg || typeof msg !== 'string') return msg || null;
  const m = msg.match(/^Cannot reach ([^:]+): ([\s\S]*)$/);
  if (m) {
    const host = m[1];
    const rest = m[2];
    if (/timed out/i.test(rest)) return `We could not reach ${host}. The connection timed out.`;
    if (/SSRF: (DNS resolution failed|no DNS records)/.test(rest)) return `We could not find ${host}. Check the address.`;
    if (/SSRF: (private IP|host resolves to private IP|host not allowed)/.test(rest)) return 'This address points to a private network, so it cannot be crawled.';
    if (/HTTP 200 with no HTML content/.test(rest)) return `${host} did not return a web page. If this is a sitemap file, crawl it again.`;
    const code = rest.match(/HTTP (\d{3})/);
    if (code) return `We could not crawl ${host}. The server answered with HTTP ${code[1]}.`;
    return `We could not reach ${host}.`;
  }
  if (/SSRF:|validation failed|Path `|Cast to|E11000|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|TypeError|Invalid URL|Cannot read propert|fetch failed|is not a function|socket hang up|UND_ERR|buffering timed out|^Operation `/.test(msg)) {
    return 'The last crawl stopped because of a problem. Crawl again to retry.';
  }
  if (msg === 'Crawl timed out (recovered by cron)') return 'The crawl took too long and was stopped. Crawl again to retry.';
  if (msg === 'Crawl interrupted by server restart') return 'The crawl was interrupted by a server update. Crawl again to finish it.';
  return msg;
}

// S33: labels saved before this release by the old code are the punycode
// host (xn--r8jz45g.jp); show the Unicode name the user typed.
function presentLabel(label) {
  if (typeof label !== 'string' || !/(^|\.)xn--/i.test(label) || /\s/.test(label)) return label;
  try { return domainToUnicode(label) || label; } catch { return label; }
}

function presentSitemap(doc) {
  if (!doc) return doc;
  // queuedFrom / queuedPriority are the queue's own bookkeeping.
  const { queuedFrom: _from, queuedPriority: _priority, ...rest } = doc;
  return { ...rest, label: presentLabel(doc.label), crawlError: presentCrawlError(doc.crawlError) };
}

// Rows saved by the old crawler carry invented metadata (the crawl date,
// "weekly", 0.5): never show or export it (S2).
function presentPage(p) {
  if (p && p.fetchStatus == null) {
    return { ...p, lastmod: null, changefreq: null, priority: null };
  }
  return p;
}

function sendInputError(res, err) {
  if (err instanceof InputError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra || {}) });
    return true;
  }
  if (err instanceof LockBusyError) {
    res.status(409).json({ error: 'Another change to your sitemaps is in progress. Try again in a moment.', code: 'BUSY' });
    return true;
  }
  return false;
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

const createSitemap = async (req, res) => {
  try {
    const { url, host } = parseSitemapInput(req.body.url);
    const label = cleanLabel(req.body.label) || defaultLabel(host);
    const schedule = req.body.schedule || 'weekly';
    await assertPublicAndReachable(url, host);
    // S10: where the URL lands, so "www." and "http://" variants of a tracked
    // site are caught. Unreachable now = compare on the typed URL only.
    const finalUrl = await resolveFinalUrl(url);
    const keys = [siteKeyOf(url), finalUrl ? siteKeyOf(finalUrl) : null];

    const orgId = req.workspace.organizationId;
    const { config } = await tierService.getOrgTierConfig(orgId);
    const maxSitemaps = config.maxSitemaps ?? 3;

    // S7: count, duplicate check and create run one request at a time per
    // org, so parallel adds can't pass the limit together.
    const sitemap = await withLock(`sitemap-create:${orgId}`, async () => {
      const count = await Sitemap.countDocuments({ organizationId: orgId });
      if (count >= maxSitemaps) {
        throw new InputError(`Sitemap limit reached (${maxSitemaps}). Upgrade your plan to add more.`, 'QUOTA_EXCEEDED', 429);
      }
      // Scoped to THIS workspace (sitemaps belong to a workspace). Org-wide
      // dedup would block a sibling client workspace from tracking the same
      // public URL and leak its existence.
      const dup = await findDuplicate(req.workspace._id, keys);
      if (dup) {
        const e = new InputError(`This site is already tracked as "${dup.label || dup.url}".`, 'DUPLICATE', 409);
        e.extra = { existingId: String(dup._id) };
        throw e;
      }
      return Sitemap.create({
        organizationId: orgId,
        workspaceId: req.workspace._id,
        url,
        label,
        schedule,
        siteKey: keys[0],
        // S10: keep the redirect target now, so a later add of the site it
        // redirects to is caught even before (or if never) a crawl succeeds.
        resolvedUrl: finalUrl && keys[1] && keys[1] !== keys[0] ? finalUrl : null,
        sourceType: isSitemapFilePath(url) ? 'sitemap' : 'site',
        nextCrawlAt: nextCrawlFor(schedule),
        // S6 retest: a new sitemap is born waiting for its first crawl, so it
        // never shows "Never crawled" / Idle, even for a moment, while other
        // adds of the org are being processed.
        crawlStatus: 'queued',
        queuedAt: new Date(),
        queuedTrigger: 'initial',
        queuedPriority: 0, // a person asked for it: ahead of the 03:00 batch
      });
    });

    // Start the first crawl now (oldest queued first), or leave it queued
    // behind the org's running crawl, which starts it when it ends.
    await drainOrgQueue(orgId);
    const fresh = await Sitemap.findById(sitemap._id).lean();
    res.status(201).json({ sitemap: presentSitemap(fresh || (sitemap.toObject ? sitemap.toObject() : sitemap)) });
  } catch (err) {
    if (sendInputError(res, err)) return;
    // Unique {workspaceId, url} index: a create that races past the dedup
    // above lands here: the same 409 as the non-racing path, not a 500.
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'This site is already tracked in this workspace.', code: 'DUPLICATE' });
    }
    if (handleMongooseError(res, err)) return;
    console.error('createSitemap error:', err.message);
    res.status(500).json({ error: 'Failed to create sitemap' });
  }
};

// S20: rename, change the URL, change the crawl frequency.
const updateSitemap = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const filter = scopeFilter(req, req.params.sitemapId);
    const current = await Sitemap.findOne(filter).lean();
    if (!current) return res.status(404).json({ error: 'Sitemap not found' });

    const set = {};
    let urlChanged = false;
    let dupKeys = null;
    let oldHost = null;
    try { oldHost = new URL(current.url).hostname; } catch { /* legacy row */ }
    let host = oldHost;

    if (req.body.url !== undefined) {
      const parsed = parseSitemapInput(req.body.url);
      if (parsed.url !== current.url) {
        if (current.crawlStatus === 'crawling' || current.crawlStatus === 'queued') {
          return res.status(409).json({ error: 'Wait for the current crawl to finish before changing the URL.', code: 'CRAWL_RUNNING' });
        }
        await assertPublicAndReachable(parsed.url, parsed.host);
        const finalUrl = await resolveFinalUrl(parsed.url);
        const keys = [siteKeyOf(parsed.url), finalUrl ? siteKeyOf(finalUrl) : null];
        dupKeys = keys;
        urlChanged = true;
        host = parsed.host;
        Object.assign(set, {
          url: parsed.url,
          siteKey: keys[0],
          sourceType: isSitemapFilePath(parsed.url) ? 'sitemap' : 'site',
          resolvedUrl: finalUrl && keys[1] && keys[1] !== keys[0] ? finalUrl : null,
          crawlStats: {},
          crawlHistory: [],
          crawlError: null,
          blockedBy: null,
          crawlFailCount: 0,
          lastCrawlAt: null,
          crawlCompletedAt: null,
          approvedAt: null,
          crawlProgress: 0,
        });
      }
    }

    // A label that was just the old domain follows the URL to the new domain.
    const isDefaultLabel = (label, h) => !label || label === h || label === defaultLabel(h || '');
    const wasDefault = isDefaultLabel(current.label, oldHost);
    if (req.body.label !== undefined) {
      const wanted = cleanLabel(req.body.label);
      const unchanged = wanted === null || wanted === current.label;
      set.label = urlChanged && wasDefault && unchanged ? defaultLabel(host || '') : (wanted || defaultLabel(host || ''));
    } else if (urlChanged && wasDefault) {
      set.label = defaultLabel(host || '');
    }

    if (req.body.schedule !== undefined && req.body.schedule !== current.schedule) {
      set.schedule = req.body.schedule;
      set.nextCrawlAt = nextCrawlFor(req.body.schedule, current.lastCrawlAt);
    }

    if (Object.keys(set).length === 0) {
      return res.json({ sitemap: presentSitemap(current) });
    }

    const write = () => Sitemap.findOneAndUpdate(
      urlChanged ? { ...filter, crawlStatus: { $nin: ['crawling', 'queued'] } } : filter,
      { $set: set },
      { new: true, runValidators: true },
    ).lean();
    // A URL change checks for duplicates AND writes under the same org lock as
    // create, so a parallel add of the www / bare twin can't slip in between.
    const updated = urlChanged
      ? await withLock(`sitemap-create:${req.workspace.organizationId}`, async () => {
        const dup = await findDuplicate(req.workspace._id, dupKeys, current._id);
        if (dup) {
          const e = new InputError(`This site is already tracked as "${dup.label || dup.url}".`, 'DUPLICATE', 409);
          e.extra = { existingId: String(dup._id) };
          throw e;
        }
        return write();
      })
      : await write();
    if (!updated) return res.status(409).json({ error: 'Wait for the current crawl to finish before changing the URL.', code: 'CRAWL_RUNNING' });

    if (urlChanged) {
      await CrawlPage.deleteMany({ sitemapId: updated._id });
      await deleteRunSnapshots(updated._id); // the history they belong to was cleared
      const { config } = await tierService.getOrgTierConfig(req.workspace.organizationId);
      await startOrQueueCrawl({ _id: updated._id }, { maxPages: config.maxCrawlPages ?? 500, trigger: 'initial' });
      try { require('../services/benchmarkToContentBrief').invalidateLinksCache(req.workspace._id); } catch { /* best effort */ }
    }
    const fresh = await Sitemap.findById(updated._id).lean();
    res.json({ sitemap: presentSitemap(fresh || updated) });
  } catch (err) {
    if (sendInputError(res, err)) return;
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'This site is already tracked in this workspace.', code: 'DUPLICATE' });
    }
    if (handleMongooseError(res, err)) return;
    console.error('updateSitemap error:', err.message);
    res.status(500).json({ error: 'Failed to update sitemap' });
  }
};

const listSitemaps = async (req, res) => {
  try {
    const sitemaps = await Sitemap.find({
      organizationId: req.workspace.organizationId,
      workspaceId: req.workspace._id,
    })
      .sort({ createdAt: -1 })
      .lean();

    res.json({ sitemaps: sitemaps.map(presentSitemap) });
  } catch (err) {
    console.error('listSitemaps error:', err.message);
    res.status(500).json({ error: 'Failed to list sitemaps' });
  }
};

const getSitemap = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const sitemap = await Sitemap.findOne(scopeFilter(req, req.params.sitemapId)).lean();

    if (!sitemap) return res.status(404).json({ error: 'Sitemap not found' });

    res.json({ sitemap: presentSitemap(sitemap) });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('getSitemap error:', err.message);
    res.status(500).json({ error: 'Failed to get sitemap' });
  }
};

const deleteSitemap = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const result = await Sitemap.findOneAndDelete(scopeFilter(req, req.params.sitemapId));

    if (!result) return res.status(404).json({ error: 'Sitemap not found' });

    // Also delete all crawl pages and run snapshots for this sitemap
    await CrawlPage.deleteMany({ sitemapId: result._id });
    await deleteRunSnapshots(result._id);
    try { require('../services/benchmarkToContentBrief').invalidateLinksCache(req.workspace._id); } catch { /* best effort */ }

    res.json({ message: 'Sitemap deleted' });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('deleteSitemap error:', err.message);
    res.status(500).json({ error: 'Failed to delete sitemap' });
  }
};

// ─── Pages (paginated) ───────────────────────────────────────────────────────

const ISSUE_STATUSES = ['redirect', 'error', 'blocked'];
// S4 / S12: the Errors and Noindex filters.
const PAGE_FILTERS = {
  all: {},
  new: { diffStatus: 'new' },
  unchanged: { diffStatus: 'unchanged' },
  removed: { diffStatus: 'removed' },
  errors: { fetchStatus: { $in: ISSUE_STATUSES } },
  noindex: { noindex: true, diffStatus: { $ne: 'removed' } },
};
// S13 / S19: in the sitemap vs found by following links.
const SOURCE_FILTERS = {
  all: {},
  sitemap: { inSitemap: true },
  links: { inSitemap: false },
};
// S19: sortable columns.
const SORT_FIELDS = new Set(['url', 'statusCode', 'depth', 'responseTimeMs', 'lastmod', 'title', 'diffStatus', 'fetchStatus']);

async function pageCounts(sitemapId) {
  const [c] = await CrawlPage.aggregate([
    { $match: { sitemapId } },
    {
      $group: {
        _id: null,
        all: { $sum: 1 },
        new: { $sum: { $cond: [{ $eq: ['$diffStatus', 'new'] }, 1, 0] } },
        unchanged: { $sum: { $cond: [{ $eq: ['$diffStatus', 'unchanged'] }, 1, 0] } },
        removed: { $sum: { $cond: [{ $eq: ['$diffStatus', 'removed'] }, 1, 0] } },
        errors: { $sum: { $cond: [{ $in: [{ $ifNull: ['$fetchStatus', null] }, ISSUE_STATUSES] }, 1, 0] } },
        noindex: { $sum: { $cond: [{ $and: [{ $eq: ['$noindex', true] }, { $ne: ['$diffStatus', 'removed'] }] }, 1, 0] } },
        sitemap: { $sum: { $cond: [{ $eq: ['$inSitemap', true] }, 1, 0] } },
        links: { $sum: { $cond: [{ $eq: ['$inSitemap', false] }, 1, 0] } },
      },
    },
  ]);
  const { _id, ...counts } = c || {}; // eslint-disable-line no-unused-vars
  return { all: 0, new: 0, unchanged: 0, removed: 0, errors: 0, noindex: 0, sitemap: 0, links: 0, ...counts };
}

const getSitemapPages = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const sitemap = await Sitemap.findOne(scopeFilter(req, req.params.sitemapId));

    if (!sitemap) return res.status(404).json({ error: 'Sitemap not found' });

    // Parse query params
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));
    const filter = PAGE_FILTERS[req.query.filter] ? req.query.filter : 'all';
    const source = SOURCE_FILTERS[req.query.source] ? req.query.source : 'all';
    // A repeated or bracketed ?search= arrives as an array or object: ignore it.
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const mode = req.query.mode || 'paginated'; // 'paginated' or 'all' (for tree view)
    const sortField = SORT_FIELDS.has(req.query.sort) ? req.query.sort : null;
    const dir = req.query.dir === 'desc' ? -1 : 1;

    // Build query
    const clauses = [{ sitemapId: sitemap._id }, PAGE_FILTERS[filter], SOURCE_FILTERS[source]];
    if (search) {
      // Escape metacharacters (match literally) and cap length. An unescaped,
      // unbounded term is both a regex-injection and a ReDoS vector against Mongo.
      const safe = escapeRegExp(search.slice(0, 200));
      clauses.push({ $or: [
        { url: { $regex: safe, $options: 'i' } },
        { title: { $regex: safe, $options: 'i' } },
      ] });
    }
    const query = { $and: clauses.filter((c) => Object.keys(c).length > 0) };

    // If mode=all, return all pages (for tree view) but cap at 5000
    if (mode === 'all') {
      const pages = await CrawlPage.find(query)
        .sort({ depth: 1, url: 1 })
        .limit(5000)
        .lean();
      const total = await CrawlPage.countDocuments(query);
      return res.json({ pages: pages.map(presentPage), total, capped: total > 5000 });
    }

    // Paginated mode
    // S19: url is the tiebreak, so sorting BY url must use the chosen direction.
    const sort = sortField === 'url' ? { url: dir } : sortField ? { [sortField]: dir, url: 1 } : { diffStatus: 1, url: 1 };
    const [total, counts] = await Promise.all([CrawlPage.countDocuments(query), pageCounts(sitemap._id)]);
    const totalPages = Math.ceil(total / limit);
    // A page past the end (a pasted link, a re-crawl that shrank the list)
    // shows the last page instead of a false "no URLs".
    const effectivePage = totalPages > 0 ? Math.min(page, totalPages) : 1;
    const pages = await CrawlPage.find(query)
      .sort(sort)
      .skip((effectivePage - 1) * limit)
      .limit(limit)
      .lean();

    res.json({
      pages: pages.map(presentPage),
      total,
      page: effectivePage,
      limit,
      totalPages,
      counts,
    });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('getSitemapPages error:', err.message);
    res.status(500).json({ error: 'Failed to get pages' });
  }
};

// ─── Crawl actions ────────────────────────────────────────────────────────────

const triggerCrawl = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const { config } = await tierService.getOrgTierConfig(req.workspace.organizationId);
    const maxPages = config.maxCrawlPages ?? 500;

    // Claim atomically BEFORE responding, then start it or queue it behind
    // the org's running crawl (S6): never "started" for a crawl that won't run.
    const { status } = await startOrQueueCrawl(scopeFilter(req, req.params.sitemapId), { maxPages, trigger: 'manual' });

    if (!status) {
      const existing = await Sitemap.findOne(scopeFilter(req, req.params.sitemapId)).select('crawlStatus').lean();
      if (!existing) return res.status(404).json({ error: 'Sitemap not found' });
      return res.status(409).json(existing.crawlStatus === 'queued'
        ? { error: 'This crawl is already queued. It starts when the current crawl finishes.', code: 'ALREADY_QUEUED' }
        : { error: 'Crawl already in progress', code: 'ALREADY_CRAWLING' });
    }
    if (status === 'queued') {
      return res.status(202).json({ message: 'Crawl queued', status: 'queued' });
    }
    res.json({ message: 'Crawl started', status: 'crawling' });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('triggerCrawl error:', err.message);
    res.status(500).json({ error: 'Failed to trigger crawl' });
  }
};

// S29: compare two runs of the crawl history.
//   GET /sitemaps/:id/compare?from=<crawledAt>&to=<crawledAt>[&limit=200]
const compareSitemapRuns = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const sitemap = await Sitemap.findOne(scopeFilter(req, req.params.sitemapId)).select('crawlHistory').lean();
    if (!sitemap) return res.status(404).json({ error: 'Sitemap not found' });

    const at = (v) => (typeof v === 'string' && v.length <= 64 ? new Date(v) : null);
    const a = at(req.query.from);
    const b = at(req.query.to);
    if (!a || !b || Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || a.getTime() === b.getTime()) {
      return res.status(400).json({ error: 'Choose two different crawls to compare.', code: 'BAD_RANGE' });
    }
    const [olderAt, newerAt] = a < b ? [a, b] : [b, a];
    const runOf = (d) => (sitemap.crawlHistory || []).find((h) => h && h.crawledAt && new Date(h.crawledAt).getTime() === d.getTime());
    const older = runOf(olderAt);
    const newer = runOf(newerAt);
    if (!older || !newer) {
      return res.status(400).json({ error: "Choose two crawls from this sitemap's history.", code: 'BAD_RANGE' });
    }
    const noSnapshot = { error: "This crawl ran before run comparison was added, so it can't be compared.", code: 'NO_SNAPSHOT' };
    if (!older.hasSnapshot || !newer.hasSnapshot) return res.status(409).json(noSnapshot);

    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const diff = await compareRuns(sitemap._id, olderAt, newerAt, { limit });
    if (!diff) return res.status(409).json(noSnapshot);
    res.json({ from: olderAt.toISOString(), to: newerAt.toISOString(), limit, ...diff });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('compareSitemapRuns error:', err.message);
    res.status(500).json({ error: 'Failed to compare the crawls' });
  }
};

// S2 / S3 / S12 / S13: XML of live, indexable, self-canonical pages with the
// sitemap's own metadata only; CSV of every row and column. scope=sitemap
// keeps only URLs listed in a sitemap file.
const exportXml = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.sitemapId, 'sitemap id')) return;
    const sitemap = await Sitemap.findOne(scopeFilter(req, req.params.sitemapId)).lean();

    if (!sitemap) return res.status(404).json({ error: 'Sitemap not found' });

    const format = req.query.format === 'csv' ? 'csv' : 'xml';
    const scope = req.query.scope === 'sitemap' ? 'sitemap' : 'all';

    const all = (await CrawlPage.find({ sitemapId: sitemap._id }).sort({ url: 1 }).lean()).map(presentPage);
    if (all.length === 0) {
      return res.status(400).json({ error: 'No pages to export. Run a crawl first.' });
    }
    const inScope = scope === 'sitemap' ? all.filter((p) => p.inSitemap === true) : all;
    let hostname = 'sitemap';
    try { hostname = new URL(sitemap.url).hostname; } catch { /* keep default */ }
    const stats = sitemap.crawlStats || {};
    // Partial: the plan cap stopped the crawl, or bot protection did.
    const partial = stats.truncated === true || sitemap.crawlStatus === 'blocked';

    if (format === 'csv') {
      const csv = generateCsv(inScope);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${hostname}-urls.csv"`);
      res.set('X-Export-Count', String(inScope.length));
      res.set('X-Export-Excluded', '0');
      res.set('X-Export-Partial', partial ? '1' : '0');
      return res.send(csv);
    }

    const live = inScope.filter((p) => p.diffStatus !== 'removed');
    const pages = live.filter(isExportablePage).map((p) => (
      // Rows stored before the fix carry invented metadata (crawl date,
      // weekly, 0.5): never export those values.
      p.fetchStatus == null ? { url: p.url } : p
    ));
    if (pages.length === 0) {
      return res.status(400).json({ error: 'No indexable pages to export. Redirects, errors, noindex and canonicalized pages are left out.' });
    }
    let note = null;
    if (sitemap.crawlStatus === 'blocked') {
      note = 'Partial sitemap: bot protection blocked part of this crawl.';
    } else if (partial && stats.checked && stats.totalDiscovered && stats.maxPages) {
      note = `Partial sitemap: the crawl checked ${stats.checked} of ${stats.totalDiscoveredIsExact === false ? 'at least ' : ''}${stats.totalDiscovered} URLs (plan limit of ${stats.maxPages} per crawl).`;
    } else if (partial) {
      note = 'Partial sitemap: the crawl stopped at the plan limit.';
    }
    const xml = generateSitemapXml(pages, { note });

    res.set('Content-Type', 'application/xml');
    res.set('Content-Disposition', `attachment; filename="${hostname}-sitemap.xml"`);
    res.set('X-Export-Count', String(pages.length));
    res.set('X-Export-Excluded', String(live.length - pages.length));
    res.set('X-Export-Partial', partial ? '1' : '0');
    res.send(xml);
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('exportXml error:', err.message);
    res.status(500).json({ error: 'Failed to export sitemap' });
  }
};

module.exports = {
  createSitemap,
  updateSitemap,
  listSitemaps,
  getSitemap,
  deleteSitemap,
  getSitemapPages,
  triggerCrawl,
  exportXml,
  compareSitemapRuns,
  // The page counts of a sitemap (Client Dashboard: services/dashboardData).
  pageCounts,
  // Exposed for unit tests.
  _internals: { parseSitemapInput, siteKeyOf, findDuplicate, cleanLabel, nextCrawlFor, InputError, presentCrawlError, presentPage, presentSitemap, presentLabel },
};
