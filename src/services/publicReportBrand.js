/**
 * The display-safe brand of a public client report, and the agency contact
 * address shown on it. Moved out of reportService so services/visibilityAudit
 * can use the same rules without loading the report engine.
 *
 * brandService is called through its module object so tests can stub it
 * (repo convention).
 */

const brandService = require('./brandService');

// crq wave 2 (UX "agency contact" button): the agency's own address is
// shown on its public report. A conservative charset only (it renders as
// text and in a mailto: link).
const CONTACT_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const CONTACT_EMAIL_MAX = 254;

/**
 * The agency contact address of a resolved brand, or null: only a CUSTOM
 * brand's own valid supportEmail, never the platform's support address
 * (nor any address at a platform domain).
 */
function agencyContactEmail(b) {
  if (!b || b.isCustom !== true || typeof b.supportEmail !== 'string') return null;
  const email = b.supportEmail.trim();
  if (!email || email.length > CONTACT_EMAIL_MAX || !CONTACT_EMAIL_RE.test(email)) return null;
  const lower = email.toLowerCase();
  const domain = lower.slice(lower.lastIndexOf('@') + 1);
  const platform = String((brandService.HARDCODED_DEFAULTS && brandService.HARDCODED_DEFAULTS.supportEmail) || '').toLowerCase();
  if (platform && (lower === platform || domain === platform.slice(platform.lastIndexOf('@') + 1))) return null;
  let hosts = [];
  try {
    hosts = [...brandService.platformHostnames()];
  } catch {
    return null;
  }
  if (hosts.some((h) => h === domain || h.endsWith(`.${domain}`))) return null;
  return email;
}

/**
 * The display-safe brand of a public report (no support email, no legal or
 * internal fields). crq wave 2: `contactEmail` only for a custom (agency)
 * brand with its own valid support address (agencyContactEmail).
 *
 * BRD-11: an org's report must never fall back to the platform brand
 * because a lookup failed. Strict resolution throws on any brand, flag or
 * entitlement read error, and this throws a 503 error (code
 * BRAND_UNAVAILABLE) so the page or the PDF renderer retries instead of
 * showing SupaRank to a client. An org-less workspace keeps the fail-soft
 * path (its brand IS the platform brand): null on error.
 */
async function publicReportBrand(orgId) {
  try {
    const resolved = await brandService.getBrandForOrg(orgId || null, { strict: Boolean(orgId) });
    const b = resolved.brand || {};
    const isCustom = Boolean(b.isCustom);
    const contactEmail = agencyContactEmail(b);
    // P7: a Pro org (custom.brandedReports, no white-label) shows its own
    // name, logo and colour as "Prepared by" while the SupaRank footer stays.
    const cfgDoc = resolved.config;
    const hasReportFields = Boolean(cfgDoc) && ['productName', 'logoUrl', 'logoIconUrl', 'primaryColor']
      .some((f) => typeof cfgDoc[f] === 'string' && cfgDoc[f].trim());
    const reportBrand = !isCustom && orgId && hasReportFields && brandService.getReportBrandForOrg
      ? await brandService.getReportBrandForOrg(orgId, { strict: true })
      : null;
    return {
      ...(reportBrand ? { reportBrand } : {}),
      // Custom brands always carry a product name (D6). The SupaRank
      // fallback is for the platform brand only.
      productName: b.productName || (isCustom ? '' : 'SupaRank'),
      logoUrl: b.logoUrl || '',
      logoIconUrl: b.logoIconUrl || '',
      faviconUrl: b.faviconUrl || '',
      primaryColor: b.primaryColor || '#2B5BE8',
      hideAttribution: Boolean(b.hideAttribution),
      isCustom,
      ...(contactEmail ? { contactEmail } : {}),
    };
  } catch (err) {
    console.error('[reports] brand lookup failed for public report:', err.message);
    if (orgId) {
      const unavailable = new Error('This report is temporarily unavailable. Try again in a moment.');
      unavailable.status = 503;
      unavailable.code = 'BRAND_UNAVAILABLE';
      unavailable.retryable = true;
      throw unavailable;
    }
    return null;
  }
}

module.exports = { publicReportBrand, agencyContactEmail };
