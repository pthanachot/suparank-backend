'use strict';

/**
 * Small logos of public websites for reports and dashboards.
 *
 *  iconsFor(domains)            -> { [domain as given, lower case]: '/api/public/site-icons/<key>' }
 *  sitesOfBrands(names, hints)  -> { [name as given]: 'example.com' }
 *  withRowIcons(results, queries)  dashboard answers with meta.icon in their rows
 *  siteIconsOf(data)            -> the `siteIcons` map of a report
 *  readIcon(key)                -> { mime, bytes } | null, for the public address
 *
 * An answer holds only what is stored, from one question to the database, and
 * never waits for a website: what is unknown or old is fetched afterwards
 * (work.js) and is there the next time. Nothing here throws. A wrong logo is
 * worse than none: no certain website, no icon.
 *
 * SITE_ICONS=off turns all of it off: no fetch and no address.
 */

const { siteOf, labelOf, isShared, brandKey, siteInName, TWO_PART } = require('./domains');
const { knownSite } = require('./knownBrands');
const { mongoStore } = require('./store');
const { createWork } = require('./work');

const PATH = '/api/public/site-icons/';
const KEY_RE = /^[a-f0-9]{32}$/;
const ANSWER_WAIT_MS = 400; // an icon is never worth a slow page
const MAX_ASKED = 300;

const isOff = () => String(process.env.SITE_ICONS || '').trim().toLowerCase() === 'off';
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** 'example.com' and 'example.de' are one company, 'example.com' and 'example.io' may be two. */
const isCountrySite = (site) => TWO_PART.has(site.split('.').slice(1).join('.')) || (/^[a-z]{2}$/.test(site.split('.').pop()) && !/\.(io|ai|co|so|me|tv)$/.test(site));

/** The one cited website whose name is the brand's name. null: none, or more than one company. */
function citedSite(key, citedDomains, ownSite) {
  const found = [...new Set((citedDomains || []).map(siteOf))]
    .filter((site) => site && site !== ownSite && !isShared(site) && brandKey(labelOf(site)) === key);
  if (found.length < 2) return found[0] || null;
  const main = found.filter((site) => !isCountrySite(site));
  if (main.length > 1) return null;
  return main[0] || found[0];
}

function createSiteIcons({ store = mongoStore, work = createWork({ store }), waitMs = ANSWER_WAIT_MS, now = () => new Date() } = {}) {
  const usable = () => !isOff() && store.ready();

  /** `job`, or {} when it fails or takes too long. */
  async function quick(job) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({}), waitMs); timer.unref?.(); });
    try {
      return await Promise.race([job().catch((err) => {
        console.warn('[site-icons] not read:', err.message);
        return {};
      }), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  const due = (row) => !row || (row.nextAt <= now() && row.claimedUntil <= now());

  async function readIcons(domains) {
    const siteByName = new Map();
    for (const d of domains || []) {
      const site = siteOf(d);
      if (site && siteByName.size < MAX_ASKED) siteByName.set(lower(d), site);
    }
    if (siteByName.size === 0) return {};
    const sites = [...new Set(siteByName.values())];
    const rows = new Map((await store.icons(sites)).map((r) => [r.domain, r]));
    for (const site of sites) if (due(rows.get(site))) work.icon(site);
    const out = {};
    for (const [name, site] of siteByName) {
      const row = rows.get(site);
      if (row && row.status === 'ok' && row.key) out[name] = `${PATH}${row.key}`;
    }
    return out;
  }

  async function readSites(names, { citedDomains = [], ownDomain = null } = {}) {
    const out = {};
    const ownSite = siteOf(ownDomain);
    const open = new Map(); // cleaned name -> the names as given
    for (const name of [...new Set(names || [])].slice(0, MAX_ASKED)) {
      const key = brandKey(name);
      if (key.length < 2) continue;
      const site = siteInName(name) || citedSite(key, citedDomains, ownSite) || knownSite(key);
      if (site) out[name] = site;
      else open.set(key, [...(open.get(key) || []), name]);
    }
    if (open.size === 0) return out;
    const rows = new Map((await store.brands([...open.keys()])).map((r) => [r.name, r]));
    for (const [key, given] of open) {
      const row = rows.get(key);
      if (due(row)) work.brand(key, given[0]);
      if (row && row.domain && row.domain !== ownSite) for (const name of given) out[name] = row.domain;
    }
    return out;
  }

  const iconsFor = async (domains) => (usable() ? quick(() => readIcons(domains)) : {});
  const sitesOfBrands = async (names, hints) => (usable() ? quick(() => readSites(names, hints)) : {});

  /**
   * Dashboard answers with an icon in the rows that name a brand or a website.
   * `meta.site` is what the source knows for sure (the client's own website, a
   * cited one with the brand's name). It is a hint for here and leaves the
   * answer. The answers may be kept ones, so the rows are new objects.
   */
  async function withRowIcons(results, queries) {
    const lists = queries.filter((q) => (q.dimension === 'ai.brand' || q.dimension === 'ai.domain') && Array.isArray(results[q.id]?.rows));
    if (lists.length === 0) return results;
    const rowsOf = (q) => results[q.id].rows;
    const names = lists.filter((q) => q.dimension === 'ai.brand').flatMap((q) => rowsOf(q).filter((r) => !r.meta?.site && !r.meta?.own).map((r) => r.label));
    const sites = names.length > 0 ? await sitesOfBrands(names) : {};
    const siteOfRow = (q, r) => r.meta?.site || (q.dimension === 'ai.domain' ? r.label : r.meta?.own ? null : sites[r.label]) || null;
    const icons = await iconsFor(lists.flatMap((q) => rowsOf(q).map((r) => siteOfRow(q, r)).filter(Boolean)));
    const out = { ...results };
    for (const q of lists) {
      out[q.id] = {
        ...results[q.id],
        rows: rowsOf(q).map((r) => {
          const icon = icons[lower(siteOfRow(q, r))];
          if (!icon && r.meta?.site === undefined) return r;
          const { site, ...meta } = r.meta || {};
          const next = icon ? { ...meta, icon } : meta;
          const { meta: _, ...row } = r;
          return Object.keys(next).length > 0 ? { ...row, meta: next } : row;
        }),
      };
    }
    return out;
  }

  /** { [website or brand name, lower case]: address } for what the AI part of a report names. */
  async function siteIconsOf(data) {
    const tracker = isObject(data) ? data.tracker : null;
    if (!isObject(tracker) || !usable()) return {};
    const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
    const cited = list(tracker.sources?.rows).map((r) => r.domain).filter((d) => typeof d === 'string');
    const monitors = list(tracker.monitorsDetail).filter((m) => siteOf(m.domain));
    const own = new Set(monitors.map((m) => siteOf(m.domain)));
    const names = new Set([
      ...list(tracker.competitors).filter((c) => !c.isOwn).map((c) => c.name),
      ...list(tracker.highlights).map((h) => h.competitor),
      ...list(tracker.promptsDetail?.rows).map((r) => r.instead?.name),
    ].filter((n) => typeof n === 'string' && n.trim()));

    // Rivals whose website the answers of the month link to (reportService._rivalSites).
    const linked = list(tracker.rivalSites).filter((r) => names.has(r.name) && siteOf(r.site)).map((r) => [r.name, siteOf(r.site)]);
    for (const [name] of linked) names.delete(name);
    const found = Object.entries(await sitesOfBrands([...names], { citedDomains: cited.filter((d) => !own.has(siteOf(d))) }));
    const siteOfName = new Map([...linked, ...found].filter(([, site]) => !own.has(site)));
    // The client's own names. With monitors of several websites the shared row has no website of its own.
    for (const m of monitors) {
      siteOfName.set(m.domain, m.domain);
      if (typeof m.brandName === 'string') siteOfName.set(m.brandName, m.domain);
    }
    if (own.size === 1) for (const c of list(tracker.competitors)) if (c.isOwn && typeof c.name === 'string') siteOfName.set(c.name, monitors[0].domain);

    const icons = await iconsFor([...cited, ...siteOfName.values()]);
    const out = {};
    for (const domain of cited) if (icons[lower(domain)]) out[lower(domain)] = icons[lower(domain)];
    for (const [name, site] of siteOfName) if (icons[lower(site)] && lower(name)) out[lower(name)] = icons[lower(site)];
    return out;
  }

  /** `report` with its map, and without the hint of _rivalSites. The key is left out when there is nothing to show. */
  async function withSiteIcons(report) {
    const siteIcons = await siteIconsOf(report);
    const out = Object.keys(siteIcons).length > 0 ? { ...report, siteIcons } : report;
    if (!isObject(out) || !isObject(out.tracker) || !out.tracker.rivalSites) return out;
    const { rivalSites, ...tracker } = out.tracker;
    return { ...out, tracker };
  }

  async function readIcon(key) {
    if (isOff() || typeof key !== 'string' || !KEY_RE.test(key)) return null;
    const row = await store.iconByKey(key);
    if (!row || !row.bytes) return null;
    // A lean read gives the driver's Binary, not a Buffer.
    return { mime: row.mime, bytes: Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes.buffer) };
  }

  return { iconsFor, sitesOfBrands, withRowIcons, siteIconsOf, withSiteIcons, readIcon, work };
}

const live = createSiteIcons();

module.exports = { ...live, createSiteIcons, citedSite, isOff, PATH, KEY_RE };
