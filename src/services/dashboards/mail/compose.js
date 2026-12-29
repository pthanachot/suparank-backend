/**
 * From a dashboard to an e-mail for one person: may it go out, what is in it,
 * and the call that sends it. Used by the hourly run (tick.js), the test and
 * the preview (settings.js).
 *
 * The agency's client must not read our name when the agency has its own
 * brand: a brand that cannot be read is an error to try again later, never a
 * reason to send with ours.
 */

const Organization = require('../../../models/Organization');
const Workspace = require('../../../models/Workspace');
const DashboardShare = require('../../../models/DashboardShare');
const brandService = require('../../brandService');
const domainService = require('../../domainService');
const flagService = require('../../flagService');
const reportEmailService = require('../../reportEmailService');
const { sanitizeDisplayName } = require('../../emailIdentityService');
const { appUrl } = require('../../../config/appUrl');
const { presets: PRESETS } = require('../../../config/dashboardCatalog.json');
// Called through the module objects, so tests can put their own in place.
const emailService = require('../../../utils/emailService');
const plan = require('../../../middleware/requirePaidPlan');
const docs = require('../doc');
const links = require('../share');
const view = require('../publicView');
const timing = require('./timing');
const { mainNumbers } = require('./numbers');
const { buildMail } = require('./build');

/** Why an e-mail does not go out, for the people of the agency. */
const REASONS = Object.freeze({
  deleted: 'The dashboard was deleted.',
  suspended: 'This organization is paused.',
  locked: 'This workspace is locked.',
  not_paid: 'This comes with every paid plan.',
  not_published: 'The dashboard is not published.',
  link_off: 'The client link is off.',
  link_ended: 'The client link has ended.',
  mail_off: 'Emails are switched off for everybody right now.',
  off: 'The email was turned off.',
  changed: 'How often this email goes out was changed before it was sent.',
  day_limit: 'Your organization reached the limit of dashboard emails for one day.',
  no_people: 'Nobody is on the list.',
  all_unsubscribed: 'Everybody on the list unsubscribed.',
  no_data: 'There were no numbers for these dates.',
  too_late: 'We could not send it in time.',
  failed: 'The email could not be sent.',
});

/** Everything around a dashboard that decides if its e-mail may go out. */
async function surroundings(dashboard) {
  const [workspace, link] = await Promise.all([
    Workspace.findById(dashboard.workspaceId).select('workspaceNumber name organizationId locked clientLocked').lean(),
    links.currentLink(dashboard._id),
  ]);
  const orgId = workspace && workspace.organizationId;
  const [organization, live] = await Promise.all([
    orgId ? Organization.findById(orgId).select('name lifecycleStatus').lean() : null,
    // Without it the client link answers "not found".
    flagService.isFlagLive('clientDashboards'),
  ]);
  return { dashboard, workspace, organization, link, live, paid: Boolean(organization) && await plan.isPaidOrg(orgId) };
}

/** Codes of REASONS that stop every e-mail of this dashboard now. The first one is the first to repair. */
function blockers({ dashboard, workspace, organization, link, live, paid }) {
  if (dashboard.deletedAt || !workspace || !organization) return ['deleted'];
  const state = link ? DashboardShare.linkState(link) : 'revoked';
  return [
    view.STOPPED.has(organization.lifecycleStatus) && 'suspended',
    (workspace.locked || workspace.clientLocked) && 'locked',
    !paid && 'not_paid',
    !dashboard.published && 'not_published',
    state === 'revoked' && 'link_off',
    state === 'expired' && 'link_ended',
    !(live && reportEmailService.emailsEnabled()) && 'mail_off',
  ].filter(Boolean);
}

/** 'the last 28 days' when the owner locked the dates and the page opens with others than the e-mail, else ''. */
function otherDates(doc, every, period) {
  const same = every === 'week' ? '7d' : 'last_month';
  if (doc.viewer.dates || doc.defaults.range === same) return '';
  const { label } = PRESETS[doc.defaults.range];
  return /^Last \d/.test(label) ? `the ${label.toLowerCase()}` : label.toLowerCase();
}

/** The live link with the dates of the e-mail. What the owner locked is not in the address. */
function addressOf(link, baseUrl, doc, { every, period, compare }) {
  const info = links.linkInfo(link, { baseUrl, address: true });
  if (!info || !info.url) return null;
  const query = new URLSearchParams();
  const range = timing.rangeParam(every, period);
  if (doc.viewer.dates && range !== doc.defaults.range) query.set('range', range);
  if (doc.viewer.compare && compare !== doc.defaults.compare) query.set('compare', compare);
  const text = query.toString();
  return text ? `${info.url}?${text}` : info.url;
}

async function brandFor(orgId) {
  const brand = await view.brandOf(orgId);
  const [iconUrl, logoUrl] = await Promise.all([
    brandService.emailLogoUrlForOrg({ logoIconUrl: brand.logoIconUrl }, orgId),
    brandService.emailLogoUrlForOrg({ logoUrl: brand.logoUrl }, orgId),
  ]);
  // Without a brand of its own the e-mail has our name and mark, as the report e-mail does.
  const ours = !brand.isCustom && brand.name === brandService.HARDCODED_DEFAULTS.productName;
  return {
    name: brand.name,
    ours,
    iconUrl: iconUrl || (ours ? `${appUrl()}/brand/suparank-mark.png` : ''),
    logoUrl,
    primaryColor: brand.primaryColor,
    replyTo: brand.supportEmail || null,
  };
}

/**
 * The content of one period. `letter(options)` makes { subject, html, text }
 * for one person. count 0: no number has an answer. incomplete: a source had
 * none now and may have one later. url null: no link that works.
 */
async function compose({ dashboard, workspace, organization, link }, { every, period }) {
  const orgId = workspace.organizationId;
  const doc = docs.publicDoc(dashboard.published);
  const meta = dashboard.publishedMeta || {};
  const client = (meta.clientName === undefined ? dashboard.clientName : meta.clientName) || '';
  const [brand, baseUrl] = await Promise.all([brandFor(orgId), domainService.resolveBaseUrl(orgId)]);
  const found = await mainNumbers({
    workspace, dashboard, range: timing.rangeOf(every, period), brandName: client || 'your brand',
  });
  const url = addressOf(link, baseUrl, doc, { every, period, compare: found.compare });
  const base = {
    brand,
    // Who put this person on the list. Without a brand of its own that is still the agency, not us.
    addedBy: (brand.ours && organization && organization.name) || brand.name,
    accents: [doc.theme.accent, brand.primaryColor],
    client: client || meta.name || dashboard.name,
    every,
    period,
    dates: found.dates,
    comparedWith: found.comparedWith,
    numbers: found.numbers,
    sentences: found.sentences,
    until: found.until,
    url,
    pageDates: otherDates(doc, every, period),
    hasPassword: Boolean(link && link.passwordHash),
    replyTo: brand.replyTo,
  };
  return {
    count: found.numbers.length,
    incomplete: found.incomplete,
    url,
    baseUrl,
    brand,
    letter: (options = {}) => buildMail({ ...base, ...options }),
  };
}

/** Sends one e-mail to one person. `test`: to the person who asked, without the unsubscribe link. */
function deliver({ content, workspace, to, test = false }) {
  const token = test ? null : reportEmailService.signUnsubscribeToken(workspace._id, to);
  const { subject, html, text } = content.letter(test ? { test } : { unsubscribeUrl: reportEmailService.unsubscribePageUrl(content.baseUrl, token) });
  return emailService.sendEmail({
    to,
    subject,
    html,
    text,
    // The sender of an agency with its own domain or name wins over this one.
    fromName: sanitizeDisplayName(content.brand.name) || undefined,
    ...(content.brand.replyTo ? { replyTo: content.brand.replyTo } : {}),
    orgId: workspace.organizationId,
    brandStrict: true,
    ...(token ? {
      headers: {
        'List-Unsubscribe': `<${reportEmailService.unsubscribeOneClickUrl(content.baseUrl, token)}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    } : {}),
  });
}

module.exports = { REASONS, surroundings, blockers, compose, deliver };
