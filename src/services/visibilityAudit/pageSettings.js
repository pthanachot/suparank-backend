'use strict';

/**
 * AI Audits: the agency's page and the settings of the feature
 * (aud/SPEC.md section 4 `/page`, D12).
 *
 * One row per organization, made the first time somebody opens AI Audits. It
 * is not live until the agency turns it on, and that needs a plan with a page,
 * a legal name (the organization's name counts) and a privacy link (its own or
 * the one of its brand).
 *
 * Only the fields that were sent are written: two people can change different
 * settings at the same time, and the webhook worker keeps its own counters.
 */

const crypto = require('crypto');
const VisibilityAuditPage = require('../../models/VisibilityAuditPage');
const User = require('../../models/User');
const emailIdentityService = require('../emailIdentityService');
const tierService = require('../tierService');
const { normalizeEmail, isValidEmail } = require('../reportEmailService');
const brand = require('./brand');
const config = require('./config');
const webhooks = require('./webhooks');
const {
  refusal, invalid, isPlainObject, readLine, readText, readHttpsUrl, readEmail, readCountry, readBoolean, readChoice,
} = require('./agencyInput');

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MIN = 3;
const SLUG_MAX = 60;
const DAILY_CAP_MAX = 200;
/** Room for "-12ab34" behind a name that is taken. */
const SLUG_BASE_MAX = 48;

const isDuplicateOf = (err, key) => Boolean(err && err.code === 11000 && err.keyPattern && err.keyPattern[key]);

// ─── The row ────────────────────────────────────────────────────────────────

/** "Müller & Söhne GmbH" to "muller-sohne-gmbh". '' when no letter is left. */
function slugFrom(name) {
  return String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'\u2019]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_BASE_MAX)
    .replace(/-+$/, '');
}

/** Addresses to try, best first. The last ones are never taken. */
function slugCandidates(name) {
  const random = () => crypto.randomBytes(3).toString('hex');
  let base = slugFrom(name);
  if (base.length < SLUG_MIN) base = base ? `${base}-team` : '';
  if (config.RESERVED_SLUGS.includes(base)) base = `${base}-team`;
  if (!base) return [`page-${random()}`, `page-${random()}`, `page-${random()}`];
  return [base, `${base}-2`, `${base}-3`, `${base}-${random()}`, `${base}-${random()}`];
}

async function emailOf(userId) {
  const user = userId ? await User.findById(userId).select('email').lean() : null;
  const email = normalizeEmail(user && user.email);
  return isValidEmail(email) ? email : null;
}

/**
 * Early drafts got the login address of the person who opened AI Audits first,
 * and every report showed it. Nobody chose it, so a draft that was never saved
 * loses it. Only a saved address is public.
 */
async function dropUnsavedReplyTo(page) {
  if (!page.replyToEmail || page.updatedBy || page.replyToEmail !== await emailOf(page.createdBy)) return page;
  const own = { _id: page._id, updatedBy: null, replyToEmail: page.replyToEmail };
  await VisibilityAuditPage.updateOne(own, { $set: { replyToEmail: null } });
  return VisibilityAuditPage.findById(page._id).lean();
}

/**
 * A person left the organization or was erased: their address goes from its
 * reports and emails. A shared address (hello@agency.com) stays.
 */
async function forgetReplyTo({ orgId, email }) {
  const address = normalizeEmail(email);
  if (!orgId || !address) return 0;
  const r = await VisibilityAuditPage.updateOne({ organizationId: orgId, replyToEmail: address }, { $set: { replyToEmail: null } });
  return r.modifiedCount;
}

/** The organization's row, made on first use. Two first visits give one row. */
async function ensurePage(org, userId = null) {
  const found = await VisibilityAuditPage.findOne({ organizationId: org._id }).lean();
  if (found) return dropUnsavedReplyTo(found);
  for (const slug of slugCandidates(org.name)) {
    try {
      const page = await VisibilityAuditPage.create({ organizationId: org._id, slug, createdBy: userId });
      return page.toObject();
    } catch (err) {
      if (isDuplicateOf(err, 'slug')) continue;
      if (!isDuplicateOf(err, 'organizationId')) throw err;
      return VisibilityAuditPage.findOne({ organizationId: org._id }).lean();
    }
  }
  throw refusal(503, 'PAGE_NOT_READY', 'We could not set up your page. Try again.');
}

// ─── The answer ─────────────────────────────────────────────────────────────

const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * What the agency pastes on its website. The same text as buildEmbedCode in
 * the app (lib/visibilityAudit/embed.ts), where every line is explained.
 */
function embedCodeFor({ embedUrl, slug, title = 'AI visibility audit' }) {
  const id = `ai-audit-${slug.replace(/[^a-z0-9-]/gi, '')}`;
  const { origin } = new URL(embedUrl);
  return `<iframe id="${id}" src="${attr(embedUrl)}" title="${attr(title)}" loading="lazy" style="display:block;width:100%;max-width:640px;height:720px;margin:0 auto;border:0"></iframe>
<script>
(function () {
  var frame = document.getElementById("${id}");
  window.addEventListener("message", function (event) {
    if (!frame || event.source !== frame.contentWindow || !event.data || event.data.type !== "audit:height") return;
    var height = Math.ceil(Number(event.data.height));
    if (height > 0) frame.style.height = Math.min(6000, Math.max(200, height)) + "px";
    if (frame.greeted) return;
    frame.greeted = true;
    frame.contentWindow.postMessage({ type: "audit:page", search: location.search, page: location.origin + location.pathname }, "${origin}");
  });
})();
</script>`;
}

/** What still blocks going live (D12). `privacy` is the link that would be used. */
function blockersOf({ plan, legalName, privacy }) {
  return [
    ...(plan.publicPage ? [] : ['plan']),
    ...(privacy ? [] : ['privacy']),
    ...(legalName ? [] : ['legal_name']),
  ];
}

/** The brand's own privacy page. The platform's is no answer for an agency's form. */
async function brandPrivacyUrl(orgId) {
  const b = await brand.publicBrandFor(orgId);
  return b.isCustom ? b.privacyUrl || null : null;
}

const orNull = (v) => (v === undefined || v === '' ? null : v);
const iso = (d) => (d ? new Date(d).toISOString() : null);

/**
 * Full white label only: do its emails leave from its own domain? Null on
 * other plans, and when it cannot be told: a notice must not be a guess.
 */
async function senderDomainVerified(orgId, plan) {
  if (plan.branding !== 'full') return null;
  try {
    const sender = await emailIdentityService.resolveSenderIdentity(orgId, { strict: true });
    return Boolean(sender) && sender.fromEmail !== emailIdentityService.platformFromAddress();
  } catch {
    return null; // logged by emailIdentityService
  }
}

/** AuditPageSettings (types.ts). `userId`: who reads it. */
async function toSettings(page, { org, plan, userId = null }) {
  const [links, suggestedReplyTo, ownSender] = await Promise.all([
    brand.linksFor(org._id), emailOf(userId), senderDomainVerified(org._id, plan),
  ]);
  let fromBrand = null;
  let brandKnown = true;
  try {
    fromBrand = await brandPrivacyUrl(org._id);
  } catch {
    // Logged by brand.js. The leads must open even when the brand cannot be
    // read, and a page must not be called unready because of it.
    brandKnown = false;
  }
  const hook = page.webhook || {};
  const services = page.services || {};
  const offer = page.offer || {};
  const embedUrl = links.embed(page.slug);
  return {
    slug: page.slug,
    live: page.live === true,
    blockers: blockersOf({ plan, legalName: page.legalName || org.name, privacy: page.privacyUrl || fromBrand || !brandKnown }),
    headline: orNull(page.headline),
    subheadline: orNull(page.subheadline),
    buttonText: orNull(page.buttonText),
    askPhone: page.askPhone === true,
    askName: page.askName !== false,
    defaultService: orNull(page.defaultService),
    defaultArea: orNull(page.defaultArea),
    defaultCountryCode: page.defaultCountryCode || 'US',
    revealMode: page.revealMode || 'page',
    bookingUrl: orNull(page.bookingUrl),
    bookingLabel: orNull(page.bookingLabel),
    replyToEmail: orNull(page.replyToEmail),
    suggestedReplyTo,
    senderDomainVerified: ownSender,
    services: {
      access: orNull(services.access), listings: orNull(services.listings), content: orNull(services.content), trust: orNull(services.trust),
    },
    offer: { title: orNull(offer.title), body: orNull(offer.body), price: orNull(offer.price) },
    legalName: orNull(page.legalName),
    privacyUrl: orNull(page.privacyUrl),
    brandPrivacyUrl: fromBrand,
    postalAddress: orNull(page.postalAddress),
    // Null in the database means not chosen: the number follows the plan.
    publicDailyCap: page.publicDailyCap || plan.dailyCap,
    publicUrl: links.page(page.slug),
    embedUrl,
    embedCode: embedCodeFor({ embedUrl, slug: page.slug }),
    webhook: {
      url: orNull(hook.url),
      enabled: hook.enabled === true,
      hasSecret: Boolean(hook.secretEnc),
      pausedReason: hook.pausedReason || null,
      lastStatus: hook.lastStatus == null ? null : hook.lastStatus,
      lastAt: iso(hook.lastAt),
    },
  };
}

// ─── Saving ─────────────────────────────────────────────────────────────────

function readSlug(value) {
  const slug = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (slug.length < SLUG_MIN || slug.length > SLUG_MAX || !SLUG_RE.test(slug)) {
    throw invalid('slug', `Use ${SLUG_MIN} to ${SLUG_MAX} letters, numbers and single hyphens.`);
  }
  if (config.RESERVED_SLUGS.includes(slug)) throw invalid('slug', 'This address is reserved. Choose another one.');
  return slug;
}

function readDailyCap(value) {
  if (!Number.isInteger(value) || value < 1 || value > DAILY_CAP_MAX) {
    throw invalid('publicDailyCap', `Enter a whole number from 1 to ${DAILY_CAP_MAX}.`);
  }
  return value;
}

/** An address on one line, also when it was pasted as four. */
const readAddress = (value) => readLine(
  typeof value === 'string' ? value.split(/\s*[\r\n]+\s*/).filter((l) => l.trim()).join(', ') : value,
  240,
  'postalAddress'
);

const line = (max) => (value, field) => readLine(value, max, field);
const text = (max) => (value, field) => readText(value, max, field);

/** Every editable field and how it is read. Anything else in the body is ignored. */
const FIELDS = {
  slug: readSlug,
  live: readBoolean,
  headline: line(120),
  subheadline: line(240),
  buttonText: line(40),
  askPhone: readBoolean,
  askName: readBoolean,
  defaultService: line(80),
  defaultArea: line(80),
  defaultCountryCode: readCountry,
  revealMode: (value, field) => readChoice(value, ['page', 'email'], field),
  bookingUrl: readHttpsUrl,
  bookingLabel: line(40),
  replyToEmail: readEmail,
  legalName: line(120),
  privacyUrl: readHttpsUrl,
  postalAddress: readAddress,
  publicDailyCap: readDailyCap,
};
const GROUPS = {
  services: { access: line(160), listings: line(160), content: line(160), trust: line(160) },
  offer: { title: line(80), body: text(400), price: line(40) },
};

function readFields(body) {
  const set = {};
  for (const [field, read] of Object.entries(FIELDS)) {
    if (body[field] !== undefined) set[field] = read(body[field], field);
  }
  for (const [group, fields] of Object.entries(GROUPS)) {
    if (body[group] === undefined) continue;
    if (!isPlainObject(body[group])) throw invalid(group, 'Enter text here.');
    for (const [key, read] of Object.entries(fields)) {
      if (body[group][key] !== undefined) set[`${group}.${key}`] = read(body[group][key], `${group}.${key}`);
    }
  }
  return set;
}

/**
 * The webhook part. A new address, or turning it on (again), starts clean: the
 * failures and the pause belong to what was there before.
 */
async function readWebhook(value, hook, plan) {
  if (!isPlainObject(value)) throw invalid('webhook', 'Enter a webhook address.');
  const had = { url: hook.url || null, enabled: hook.enabled === true };
  if (value.url !== undefined && value.url !== null && typeof value.url !== 'string') {
    throw invalid('webhook.url', 'Enter a full address that starts with https://.');
  }
  const url = value.url === undefined ? had.url : (value.url || '').trim() || null;
  const wanted = value.enabled === undefined ? had.enabled : readBoolean(value.enabled, 'webhook.enabled');
  if (value.enabled === true && !url && !had.url) throw invalid('webhook.url', 'Add a webhook address first.');
  // Taking the address away turns the webhook off.
  const enabled = wanted && Boolean(url);

  const moved = url !== had.url;
  const turnedOn = enabled && (!had.enabled || Boolean(hook.pausedReason));
  if (url && (moved || turnedOn)) {
    if (!plan.publicPage) throw refusal(403, 'UPGRADE_REQUIRED', 'Your plan does not include webhooks.', { field: 'webhook.url' });
    const problem = await webhooks.checkUrl(url);
    if (problem) throw invalid('webhook.url', problem);
  }
  return {
    'webhook.url': url,
    'webhook.enabled': enabled,
    ...(moved || turnedOn ? { 'webhook.failures': 0, 'webhook.pausedReason': null } : {}),
    ...(moved ? { 'webhook.lastStatus': null, 'webhook.lastAt': null } : {}),
  };
}

const NOT_READY = {
  plan: { field: 'live', message: 'Your plan does not include a public audit page.' },
  privacy: { field: 'privacyUrl', message: 'Add a link to your privacy policy first. Visitors leave personal data on this page.' },
  legal_name: { field: 'legalName', message: 'Add your legal name first. Visitors must see who gets their data.' },
};

/**
 * A live page always has what D12 asks for. Everything is checked when it goes
 * live. After that only the field somebody takes away is, so the other
 * settings of a page that lost its plan can still be saved.
 */
async function assertReady({ page, set, org, plan }) {
  const live = set.live === undefined ? page.live === true : set.live;
  if (!live) return;
  const goesLive = page.live !== true;
  const asked = goesLive
    ? ['plan', 'privacy', 'legal_name']
    : [...(set.privacyUrl === null ? ['privacy'] : []), ...(set.legalName === null ? ['legal_name'] : [])];
  if (asked.length === 0) return;
  if (goesLive && (org.lifecycleStatus || 'active') !== 'active') {
    throw refusal(409, 'ORG_INACTIVE', 'This organization is being closed, so its page cannot go live.', { field: 'live' });
  }
  const own = set.privacyUrl === undefined ? page.privacyUrl : set.privacyUrl;
  const legalName = (set.legalName === undefined ? page.legalName : set.legalName) || org.name;
  const privacy = own || (asked.includes('privacy') ? await brandPrivacyUrl(org._id) : null);
  const blockers = blockersOf({ plan, legalName, privacy }).filter((b) => asked.includes(b));
  if (blockers.length === 0) return;
  const first = NOT_READY[blockers[0]];
  throw refusal(400, 'NOT_READY', first.message, { field: first.field, blockers });
}

const planFor = async (orgId) => config.planOf(await tierService.getOrgTierConfig(orgId));

/** PUT page: any subset of the editable fields. Answers AuditPageSettings. */
async function updatePage({ org, userId, body }) {
  if (!isPlainObject(body)) throw refusal(400, 'VALIDATION', 'Send the settings to change.');
  const [page, plan] = await Promise.all([ensurePage(org, userId), planFor(org._id)]);
  const set = readFields(body);
  if (body.webhook !== undefined) Object.assign(set, await readWebhook(body.webhook, page.webhook || {}, plan));
  if (Object.keys(set).length === 0) return toSettings(page, { org, plan, userId });

  await assertReady({ page, set, org, plan });
  if (set.live && !page.firstLiveAt) set.firstLiveAt = new Date();
  set.updatedBy = userId;
  let saved;
  try {
    saved = await VisibilityAuditPage.findOneAndUpdate({ _id: page._id }, { $set: set }, { new: true, runValidators: true }).lean();
  } catch (err) {
    if (isDuplicateOf(err, 'slug')) throw refusal(409, 'SLUG_TAKEN', 'This address is taken. Choose another one.', { field: 'slug' });
    throw err;
  }
  if (!saved) throw refusal(404, 'PAGE_NOT_FOUND', 'These settings do not exist any more. Reload the page.');
  return toSettings(saved, { org, plan, userId });
}

/** A new signing secret. Shown once: only the sealed copy is stored. */
async function rotateSecret({ org, userId }) {
  const [page, plan] = await Promise.all([ensurePage(org, userId), planFor(org._id)]);
  if (!plan.publicPage) throw refusal(403, 'UPGRADE_REQUIRED', 'Your plan does not include webhooks.');
  const { secret, secretEnc } = webhooks.createSecret();
  await VisibilityAuditPage.updateOne({ _id: page._id }, { $set: { 'webhook.secretEnc': secretEnc, updatedBy: userId } });
  return { secret };
}

module.exports = {
  ensurePage, forgetReplyTo, toSettings, updatePage, rotateSecret, planFor, slugFrom, slugCandidates, embedCodeFor, blockersOf,
};
