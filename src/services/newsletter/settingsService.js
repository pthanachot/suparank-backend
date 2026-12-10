/**
 * Newsletter settings: read/update the single NewsletterSettings document.
 *
 * getSettings() always returns a plain object with every default filled in
 * (creating the document on first read). Cached for 30 s; updateSettings()
 * refreshes the cache. Callers must treat the result as read-only.
 */
const NewsletterSettings = require('../../models/NewsletterSettings');

const CACHE_MS = 30 * 1000;
let cache = null;
let cacheAt = 0;

// One bare address: exactly one @, no whitespace, and none of the characters
// that change meaning in an address header (`,` `;` add a recipient, `<>"`
// start a display name or a route).
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function toPlain(doc) {
  const o = doc.toObject ? doc.toObject() : { ...doc };
  delete o.__v;
  return o;
}

async function getSettings({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cacheAt < CACHE_MS) return cache;
  let doc = await NewsletterSettings.findOne({ key: 'global' });
  if (!doc) {
    try {
      doc = await NewsletterSettings.create({ key: 'global' });
    } catch (err) {
      // Lost a create race with another request: read the winner.
      if (err && err.code === 11000) doc = await NewsletterSettings.findOne({ key: 'global' });
      else throw err;
    }
  }
  cache = toPlain(doc);
  cacheAt = Date.now();
  return cache;
}

function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const t of tags) {
    const v = normalizeTag(t);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 20);
}

/** Tags are lowercase slugs: letters, digits, dash, underscore; max 40 chars. */
function normalizeTag(t) {
  return String(t || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40);
}

/**
 * Validate + apply a partial update. Unknown keys are ignored. Returns
 * { settings } or throws an Error with .status = 400 and a readable message.
 */
async function updateSettings(input, { by = '' } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  const set = {};
  const bad = (msg) => {
    const e = new Error(msg);
    e.status = 400;
    throw e;
  };
  const str = (key, max, { email = false, required = false } = {}) => {
    if (!(key in body)) return;
    const v = String(body[key] ?? '').trim();
    if (required && !v) bad(`${key} cannot be empty`);
    if (v.length > max) bad(`${key} must be ${max} characters or less`);
    if (email && v && !EMAIL_RE.test(v)) bad(`${key} must be a valid email address`);
    if (/[\r\n]/.test(v) && key !== 'postalAddress' && key !== 'description') bad(`${key} cannot contain line breaks`);
    set[key] = v;
  };
  str('name', 120, { required: true });
  str('description', 500);
  str('fromName', 120, { required: true });
  str('fromEmail', 254, { email: true });
  str('replyTo', 254, { email: true });
  str('postalAddress', 300);
  if ('accentColor' in body) {
    const v = String(body.accentColor || '').trim();
    if (!HEX_RE.test(v)) bad('accentColor must be a hex color like #2B5BE8');
    set.accentColor = v;
  }
  for (const k of ['doubleOptIn', 'defaultTrackOpens', 'defaultTrackClicks']) {
    if (k in body) set[k] = Boolean(body[k]);
  }
  if ('signupTags' in body) set.signupTags = cleanTags(body.signupTags);
  if ('sendRatePerMinute' in body) {
    const n = Number(body.sendRatePerMinute);
    if (!Number.isInteger(n) || n < 1 || n > 1000) bad('sendRatePerMinute must be a whole number from 1 to 1000');
    set.sendRatePerMinute = n;
  }
  if (body.welcome && typeof body.welcome === 'object') {
    const w = body.welcome;
    if ('enabled' in w) set['welcome.enabled'] = Boolean(w.enabled);
    if ('subject' in w) {
      const v = String(w.subject ?? '').trim();
      if (!v) bad('welcome.subject cannot be empty');
      if (v.length > 200 || /[\r\n]/.test(v)) bad('welcome.subject must be one line of 200 characters or less');
      set['welcome.subject'] = v;
    }
    if ('content' in w) {
      const v = String(w.content ?? '');
      if (v.length > 20000) bad('welcome.content must be 20000 characters or less');
      set['welcome.content'] = v;
    }
  }
  if (body.promo && typeof body.promo === 'object') {
    const pr = body.promo;
    for (const k of ['popupEnabled', 'inlineEnabled']) if (k in pr) set[`promo.${k}`] = Boolean(pr[k]);
    if ('popupStyle' in pr) {
      if (!['slide', 'modal'].includes(pr.popupStyle)) bad('promo.popupStyle must be slide or modal');
      set['promo.popupStyle'] = pr.popupStyle;
    }
    const int = (k, min, max) => {
      if (!(k in pr)) return;
      const n = Number(pr[k]);
      if (!Number.isInteger(n) || n < min || n > max) bad(`promo.${k} must be a whole number from ${min} to ${max}`);
      set[`promo.${k}`] = n;
    };
    int('popupDelaySeconds', 0, 600);
    int('popupScrollPercent', 0, 100);
    int('popupFrequencyDays', 1, 365);
    const line = (k, max, required) => {
      if (!(k in pr)) return;
      const v = String(pr[k] ?? '').trim();
      if (required && !v) bad(`promo.${k} cannot be empty`);
      if (v.length > max || /[\r\n]/.test(v)) bad(`promo.${k} must be one line of ${max} characters or less`);
      set[`promo.${k}`] = v;
    };
    line('popupTitle', 80, true);
    line('popupBody', 200, false);
    line('popupButton', 30, true);
    if ('popupPaths' in pr) {
      if (!Array.isArray(pr.popupPaths)) bad('promo.popupPaths must be a list of paths');
      const paths = [];
      for (const raw of pr.popupPaths) {
        const v = String(raw || '').trim();
        if (!v) continue;
        if (!/^\/[A-Za-z0-9/_-]*$/.test(v) || v.length > 100) bad(`promo.popupPaths: "${v.slice(0, 40)}" is not a site path like /pricing`);
        if (!paths.includes(v)) paths.push(v);
      }
      if (paths.length > 20) bad('promo.popupPaths can list at most 20 paths');
      set['promo.popupPaths'] = paths;
    }
  }
  if (body.archive && typeof body.archive === 'object' && 'enabled' in body.archive) {
    set['archive.enabled'] = Boolean(body.archive.enabled);
  }
  set.updatedBy = by;
  await getSettings({ fresh: true }); // ensure the document exists
  await NewsletterSettings.updateOne({ key: 'global' }, { $set: set });
  const settings = await getSettings({ fresh: true });
  return { settings };
}

const PLATFORM_FROM = 'SupaRank <no-reply@suparank.ai>';

/** The bare address of 'a@b.co' or 'Name <a@b.co>', trimmed. */
function bareAddress(value) {
  const v = String(value || '').trim();
  return (v.match(/<([^<>]+)>\s*$/)?.[1] || v).trim();
}

/** The domain of an address or 'Name <address>', lowercased; '' when there is none. */
function domainOf(value) {
  const addr = bareAddress(value);
  const at = addr.lastIndexOf('@');
  return at > 0 ? addr.slice(at + 1).toLowerCase() : '';
}

/** Exactly one `Name <address>`: one bracket pair, nothing after it. */
const ONE_ANGLE_ADDRESS_RE = /^[^<>]*<([^<>]+)>$/;

let warnedBadEnvFrom = false;

/**
 * `NEWSLETTER_EMAIL_FROM` as a bare address, '' when it is unset or unusable.
 *
 * Accepts `a@b.co` and `SupaRank <hello@newsletter.suparank.ai>`, so the owner
 * can paste either form from the setup steps; only the address is used,
 * because the display name comes from the `fromName` setting. Anything else is
 * refused and logged once. This value ends up in a From header, so a comma, a
 * line break or a second bracketed address must never be read as an address:
 * `Name <a@b.co> <c@d.co>` is a mistake, and picking one of the two silently
 * would be worse than ignoring the var.
 *
 * UNSET IS THE PRODUCTION STATE TODAY. While it is unset resolveFromEmail
 * returns exactly what it returned before this existed.
 */
function newsletterEnvFromEmail() {
  const raw = String(process.env.NEWSLETTER_EMAIL_FROM || '').trim();
  if (!raw) return '';
  const addr = (ONE_ANGLE_ADDRESS_RE.exec(raw)?.[1] || raw).trim();
  if (EMAIL_RE.test(addr)) return addr;
  if (!warnedBadEnvFrom) {
    warnedBadEnvFrom = true;
    console.warn(
      `[newsletter] NEWSLETTER_EMAIL_FROM is not one email address (got "${raw}"); ` +
        'the newsletter keeps sending from the platform address.'
    );
  }
  return '';
}

/**
 * The address mail actually goes out from: the `fromEmail` setting, else
 * `NEWSLETTER_EMAIL_FROM`, else the `EMAIL_FROM` address (the platform one,
 * shared with password resets and receipts).
 */
function resolveFromEmail(settings) {
  if (settings && settings.fromEmail) return settings.fromEmail;
  const own = newsletterEnvFromEmail();
  if (own) return own;
  const def = process.env.EMAIL_FROM || PLATFORM_FROM;
  return def.match(/<(.+)>/)?.[1] || def.trim() || 'no-reply@suparank.ai';
}

/**
 * Where the newsletter's sending identity stands, for the admin setup panel
 * (controllers/newsletterAdminController.js `setup.sendingDomain`).
 *
 * `separate` is the one that matters. While it is false the newsletter sends
 * from the same domain as account email, so a spam complaint on an issue is a
 * complaint against the domain that carries password resets and verification
 * codes, and people who cannot receive a reset cannot sign in. Nothing here
 * ever blocks a send: the owner has to be able to publish while the domain
 * move is pending.
 *
 * A subdomain counts as separate on purpose. Brevo authenticates
 * `newsletter.suparank.ai` with its own DKIM, and mailbox providers score its
 * reputation on its own, which is the whole point of the move.
 */
function resolveSendingDomain(settings) {
  const fromEmail = resolveFromEmail(settings);
  const domain = domainOf(fromEmail);
  const transactionalDomain = domainOf(process.env.EMAIL_FROM || PLATFORM_FROM);
  const envFromEmail = newsletterEnvFromEmail();
  return {
    fromEmail,
    domain,
    transactionalDomain,
    separate: Boolean(domain && transactionalDomain && domain !== transactionalDomain),
    // An address was chosen for the newsletter, rather than falling through to
    // the platform one.
    configured: Boolean((settings && settings.fromEmail) || envFromEmail),
    // Whether that choice came from the env var (the setup panel ticks it off).
    envFromEmailSet: Boolean(envFromEmail),
  };
}

/** Test hook. */
function _resetCache() {
  cache = null;
  cacheAt = 0;
}

module.exports = {
  getSettings,
  updateSettings,
  resolveFromEmail,
  resolveSendingDomain,
  normalizeTag,
  cleanTags,
  _resetCache,
};
