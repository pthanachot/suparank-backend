/**
 * Whose name a prospect sees (aud/SPEC.md D11, D16), and the links on the
 * agency's own host.
 *
 * The brand always comes from the ORGANIZATION that owns the page or the
 * report, never from the host or the viewer. Three levels, by plan:
 *   platform  Free and Standard: the platform's brand. The page adds
 *             "Prepared for you by {legal name}" itself.
 *   report    Pro: the agency's name, logo and colour, with the platform's
 *             "Powered by" line.
 *   full      Agency (white label): the agency's brand only. An agency that
 *             saved no branding yet shows its organization name, never the
 *             platform's.
 *
 * Strict: a failed lookup throws a 503 (BRAND_UNAVAILABLE, retryable). A
 * prospect must never see the platform because a read failed.
 *
 * Collaborators are called through their module objects so tests can stub
 * them (repo convention).
 */

const Organization = require('../../models/Organization');
const brandService = require('../brandService');
const domainService = require('../domainService');
const { agencyContactEmail } = require('../publicReportBrand');
const { appUrl } = require('../../config/appUrl');

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
// Hosted by the app itself, so it also loads on the page of a plan without
// report branding when the platform brand has no uploaded logo.
const PLATFORM_LOGO_PATH = '/brand/suparank-mark.png';
// Only when an agency has neither a brand name nor an organization name.
const NEUTRAL_NAME = 'Your agency';

function brandUnavailable(cause) {
  const err = new Error('This page is temporarily unavailable. Try again in a moment.');
  err.status = 503;
  err.code = 'BRAND_UNAVAILABLE';
  err.retryable = true;
  if (cause) err.cause = cause;
  return err;
}

const text = (v) => (typeof v === 'string' ? v.trim() : '');

function colorOf(...values) {
  return values.map(text).find((v) => HEX_COLOR.test(v)) || brandService.HARDCODED_DEFAULTS.primaryColor;
}

const poweredByLine = (name) => (text(name) ? `Powered by ${text(name)}` : null);

/** The platform's own legal pages are paths: a prospect needs the full address. */
function platformUrl(value) {
  const v = text(value);
  if (!v) return null;
  if (v.startsWith('/') && !v.startsWith('//')) return `${appUrl()}${v}`;
  return brandService.isAbsoluteHttpsUrl(v) ? v : null;
}

async function orgNameOf(orgId) {
  const org = await Organization.findById(orgId).select('name').lean();
  return text(org && org.name) || NEUTRAL_NAME;
}

async function resolveBrand(orgId) {
  const resolved = await brandService.getBrandForOrg(orgId, { strict: true });
  const b = resolved.brand || {};

  if (b.isCustom === true) {
    return {
      name: text(b.productName) || (await orgNameOf(orgId)),
      logoUrl: text(b.logoUrl) || text(b.logoIconUrl),
      logoIconUrl: text(b.logoIconUrl),
      faviconUrl: text(b.faviconUrl) || text(b.logoIconUrl),
      primaryColor: colorOf(b.primaryColor),
      // Today's rule for every white-label page: the line carries the
      // agency's own name, and the agency can turn it off.
      poweredBy: b.hideAttribution ? null : poweredByLine(b.productName),
      isCustom: true,
      branding: 'full',
      privacyUrl: text(b.privacyUrl) || null,
      termsUrl: text(b.termsUrl) || null,
      contactEmail: agencyContactEmail(b),
    };
  }

  // Strict mode answers the platform brand (degraded) when it is certain that
  // no custom brand was SAVED. That is not enough here: a white-label agency
  // without saved branding must still not show the platform.
  if (resolved.degraded) throw new Error('a brand lookup failed');

  if (resolved.applied) {
    return {
      name: await orgNameOf(orgId),
      logoUrl: '',
      logoIconUrl: '',
      faviconUrl: '',
      primaryColor: colorOf(b.primaryColor),
      poweredBy: null,
      isCustom: true,
      branding: 'full',
      privacyUrl: null,
      termsUrl: null,
      contactEmail: null,
    };
  }

  if (await brandService.isBrandedReportsEntitled(orgId, { strict: true })) {
    const r = (await brandService.getReportBrandForOrg(orgId, { strict: true })) || {};
    return {
      name: text(r.preparedBy) || (await orgNameOf(orgId)),
      logoUrl: text(r.logoUrl) || text(r.logoIconUrl),
      logoIconUrl: text(r.logoIconUrl),
      faviconUrl: text(r.logoIconUrl),
      primaryColor: colorOf(r.primaryColor, b.primaryColor),
      poweredBy: poweredByLine(b.productName),
      isCustom: true,
      branding: 'report',
      // The agency collects the data, so the platform's own privacy page is
      // not an answer here. The audit page settings hold the agency's link.
      privacyUrl: null,
      termsUrl: null,
      contactEmail: null,
    };
  }

  return {
    name: text(b.productName) || brandService.HARDCODED_DEFAULTS.productName,
    logoUrl: text(b.logoUrl) || text(b.logoIconUrl) || PLATFORM_LOGO_PATH,
    logoIconUrl: text(b.logoIconUrl),
    faviconUrl: text(b.faviconUrl),
    primaryColor: colorOf(b.primaryColor),
    poweredBy: b.hideAttribution ? null : poweredByLine(b.productName),
    isCustom: false,
    branding: 'platform',
    privacyUrl: platformUrl(b.privacyUrl),
    termsUrl: platformUrl(b.termsUrl),
    contactEmail: null,
  };
}

/**
 * The brand of one organization's audit page and reports. Answers the
 * PublicBrand fields plus { branding, logoIconUrl, privacyUrl, termsUrl, contactEmail }.
 * `isCustom` is true when the name shown is the agency's (report or full).
 * Send only publicBrand(brand) to a browser. Throws 503 BRAND_UNAVAILABLE.
 */
async function publicBrandFor(orgId) {
  if (!orgId) throw brandUnavailable();
  try {
    return await resolveBrand(orgId);
  } catch (err) {
    console.error('[visibility-audit] brand lookup failed:', err.message);
    throw brandUnavailable(err);
  }
}

/** The PublicBrand fields of the contract, nothing else. */
function publicBrand(brand) {
  return {
    name: brand.name,
    logoUrl: brand.logoUrl,
    faviconUrl: brand.faviconUrl,
    primaryColor: brand.primaryColor,
    poweredBy: brand.poweredBy,
    isCustom: brand.isCustom,
  };
}

/** Every public address on one base (no lookup). */
function linksOn(base) {
  const root = String(base || '').replace(/\/+$/, '');
  const part = (v) => encodeURIComponent(String(v == null ? '' : v));
  return {
    base: root,
    page: (slug) => `${root}/audit/${part(slug)}`,
    embed: (slug) => `${root}/audit/embed/${part(slug)}`,
    report: (token) => `${root}/audit/r/${part(token)}`,
    stop: (token) => `${root}/audit/stop/${part(token)}`,
    // RFC 8058 one-click target: the app proxies it to /api/public.
    stopOneClick: (token) => `${root}/api/public/visibility-audits/stop/${part(token)}`,
    // The lead in the app, for people who are signed in.
    lead: (workspaceNumber, leadId) =>
      `${root}/workspace/${part(workspaceNumber)}/ai-audits?lead=${part(leadId)}`,
  };
}

/** The addresses on the agency's own domain when it has one, else the app's. */
async function linksFor(orgId) {
  return linksOn(await domainService.resolveBaseUrl(orgId));
}

module.exports = { publicBrandFor, publicBrand, linksFor, linksOn, PLATFORM_LOGO_PATH };
