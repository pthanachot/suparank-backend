'use strict';

/**
 * POST /api/track: what a browser of a person who accepted analytics cookies
 * tells us. Our own website route has checked consent and turned the names of
 * buttons into our fixed labels. This is the second check.
 *
 * The answer is 204 before anything else happens. Fields are copied one by
 * one, so nothing that is not on this list can get into the database. No
 * address and no user agent is stored or logged.
 */
const { optionalAuth } = require('../middleware/auth');
const { isBot } = require('../utils/botUserAgent');
const { trackingOn } = require('../services/insights/settings');
const { KINDS } = require('../models/UsageEvent');
const buffer = require('../services/insights/usageBuffer');
const addressLimit = require('../services/insights/addressLimit');

const MAX_EVENTS = 40;
const VISITOR = /^[A-Za-z0-9_-]{16}$/;
const VISIT = /^[A-Za-z0-9_-]{12}$/;
const DEVICE = /^[dmt]$/;
const PAGE = /^\/(\(other\)|[a-z0-9\-/[\]]{0,119})$/;
const UTM = /^[a-z0-9._-]{1,60}$/;
const HOST = /^[a-z0-9.-]{3,100}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const EVENTS = new Set(['signup_click', 'signup_start', 'tool_run']);
// A name is label|area|role, label|area|form or label|label (a wrong field). Our
// website sends labels of our own code. This address is open to the world, so
// the form is checked again: nobody can put whole sentences into the admin area.
const LABEL = /^[^|]{1,61}$/; // 60 and the @ of a name set by hand
const AREA = /^[a-z0-9-]{1,40}$/;
const ROLE = /^(button|link|tab|menuitem|switch|checkbox|option|radio|submit|select|summary)$/;
const FORM = /^form$/;
const NAMES = { ck: [LABEL, AREA, ROLE], rg: [LABEL, AREA, ROLE], fs: [LABEL, AREA, FORM], fo: [LABEL, AREA, FORM], fx: [LABEL, AREA, FORM], fd: [LABEL, LABEL] };

const matches = (re, v) => typeof v === 'string' && re.test(v);
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** First touch: only fields we know, only in their fixed form. */
function cleanOrigin(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  for (const key of ['us', 'um', 'uc']) if (matches(UTM, o[key])) out[key] = o[key];
  if (matches(HOST, o.rh)) out.rh = o.rh;
  if (matches(PAGE, o.lp)) out.lp = o.lp;
  if (o.ad === 1) out.ad = 1;
  return out;
}

function nameOk(k, n) {
  if (k === 'pv' || k === 'pe') return true;
  if (k === 'ev') return EVENTS.has(n);
  if (typeof n !== 'string' || n.length > 130 || CONTROL.test(n)) return false;
  const parts = n.split('|');
  return parts.length === NAMES[k].length && parts.every((part, i) => NAMES[k][i].test(part));
}

/** One event, or null when a field that has to be there is wrong. `now` is our clock. */
function cleanEvent(e, now) {
  if (!e || typeof e !== 'object' || !KINDS.includes(e.k)) return null;
  if (!whole(e.g, 0, 120000) || !whole(e.i, 1, 2147483647) || !matches(PAGE, e.p) || !nameOk(e.k, e.n)) return null;
  const out = { k: e.k, t: now - e.g, p: e.p, i: e.i };
  if (e.k !== 'pv' && e.k !== 'pe') out.n = e.n;
  if (e.k === 'pe') {
    if (!whole(e.at, 0, 3600) || !whole(e.sc, 0, 100)) return null;
    out.x = e.at;
    out.y = e.sc;
  }
  if (e.k === 'ck' && (e.q === 1 || e.q === 2)) out.q = e.q;
  return out;
}

/** The checked batch, or null. */
function cleanBatch(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || body.v !== 1) return null;
  if (!matches(VISITOR, body.vid) || !matches(VISIT, body.sid) || !matches(DEVICE, body.w)) return null;
  if (!Array.isArray(body.e) || !body.e.length || body.e.length > MAX_EVENTS) return null;
  const e = body.e.map((one) => cleanEvent(one, now)).filter(Boolean);
  if (!e.length) return null;
  return { v: body.vid, s: body.sid, w: body.w, o: body.o === undefined ? null : cleanOrigin(body.o), e, u: null, at: now };
}

function track(req, res) {
  res.status(204).end();
  try {
    if (!trackingOn() || isBot(req.headers['user-agent'])) return;
    const batch = cleanBatch(req.body);
    if (!batch || !addressLimit.take(req.ip, batch.v, batch.e.length)) return;
    // optionalAuth reads the user and never writes an answer. No token or an
    // old one: the events count without an account.
    optionalAuth(req, res, () => {
      const user = req.user;
      if (user && (user.impersonatedBy || user.tenantOrgId)) return;
      if (user) batch.u = String(user.userId);
      buffer.push(batch);
    });
  } catch (err) {
    console.error('[insights] tracking batch not taken:', err.message);
  }
}

module.exports = { track, cleanBatch };
