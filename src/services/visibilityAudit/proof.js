'use strict';

/**
 * AI Audits: proof of work for the public form (aud/SPEC.md D7).
 *
 * The browser gets a salt and the hash of salt + n, and has to find n. That
 * costs a person nothing and a script real time per try. The challenge is
 * signed, so nothing is stored when one is handed out; only a used one is
 * written, which makes it work once.
 *
 *   signature = HMAC-SHA256(key, slug | salt | challenge | expiresAt)
 *   key       = sha256('visibility-audit-proof:' + server secret)
 *
 * A database error while a proof is marked as used throws: when we cannot
 * tell, nothing starts.
 */

const crypto = require('node:crypto');
const PublicToolUsage = require('../../models/PublicToolUsage');
const { PUBLIC_LIMITS } = require('./config');

/** About a third of a second of work on a laptop, one or two on a phone. */
const MAX_NUMBER = 100000;
const USED_KEEP_MS = 60 * 60 * 1000;
const SALT_RE = /^[0-9a-f]{32}$/;
const SIGNATURE_RE = /^[0-9a-f]{64}$/;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** HMAC-SHA256 as hex, with a key of its own per `label`. */
function sign(label, text) {
  // The same server secret as the report and unsubscribe links.
  const secret = process.env.REPORT_UNSUBSCRIBE_SECRET || process.env.ACCESS_TOKEN_SECRET;
  if (!secret) throw new Error('No REPORT_UNSUBSCRIBE_SECRET or ACCESS_TOKEN_SECRET configured');
  const key = crypto.createHash('sha256').update(`${label}:${secret}`).digest();
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

const signatureOf = (slug, salt, challenge, expiresAt) =>
  sign('visibility-audit-proof', [slug, salt, challenge, expiresAt].join('|'));

/** A new Challenge (types.ts) for one page. */
function issueChallenge(slug, { now = Date.now(), max = MAX_NUMBER } = {}) {
  const salt = crypto.randomBytes(16).toString('hex');
  const challenge = sha256(`${salt}${crypto.randomInt(max + 1)}`);
  const expiresAt = new Date(now + PUBLIC_LIMITS.challengeTtlMs).toISOString();
  return { salt, challenge, max, expiresAt, signature: signatureOf(slug, salt, challenge, expiresAt) };
}

const refuse = (code) => ({ ok: false, code });

/**
 * Check one proof and use it up.
 * @param {string} slug the page it was handed out for
 * @param {{ salt, n, expiresAt, signature }} proof
 * @returns {Promise<{ ok: true } | { ok: false, code: 'PROOF_INVALID'|'PROOF_EXPIRED'|'PROOF_TOO_FAST'|'PROOF_USED' }>}
 */
async function verifyProof(slug, proof, { now = Date.now() } = {}) {
  const { salt, n, expiresAt, signature } = proof && typeof proof === 'object' ? proof : {};
  if (typeof salt !== 'string' || !SALT_RE.test(salt) || typeof signature !== 'string' || !SIGNATURE_RE.test(signature)
    || !Number.isInteger(n) || n < 0 || n > MAX_NUMBER || typeof expiresAt !== 'string' || expiresAt.length > 40) {
    return refuse('PROOF_INVALID');
  }
  const expected = signatureOf(slug, salt, sha256(`${salt}${n}`), expiresAt);
  if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) return refuse('PROOF_INVALID');

  // Signed by us, so the date is one we wrote.
  const end = Date.parse(expiresAt);
  if (now >= end) return refuse('PROOF_EXPIRED');
  if (now < end - PUBLIC_LIMITS.challengeTtlMs + PUBLIC_LIMITS.minFillMs) return refuse('PROOF_TOO_FAST');

  try {
    // Unique key: of two requests with the same proof only one gets in.
    await PublicToolUsage.create({ key: `visibility-audit-proof:${salt}`, count: 1, expiresAt: new Date(end + USED_KEEP_MS) });
  } catch (err) {
    if (err && err.code === 11000) return refuse('PROOF_USED');
    throw err;
  }
  return { ok: true };
}

module.exports = { issueChallenge, verifyProof, sign, MAX_NUMBER };
