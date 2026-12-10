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

/** The address mail actually goes out from (fromEmail or the EMAIL_FROM address). */
function resolveFromEmail(settings) {
  if (settings && settings.fromEmail) return settings.fromEmail;
  const def = process.env.EMAIL_FROM || 'SupaRank <no-reply@suparank.ai>';
  return def.match(/<(.+)>/)?.[1] || def.trim() || 'no-reply@suparank.ai';
}

/** Test hook. */
function _resetCache() {
  cache = null;
  cacheAt = 0;
}

module.exports = { getSettings, updateSettings, resolveFromEmail, normalizeTag, cleanTags, _resetCache };
