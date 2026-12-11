/**
 * Connection credentials (pub/SPEC.md D19).
 *
 * One encrypted JSON blob per connection, sealed with the AES-256-GCM helpers
 * of the Google Search Console tokens (GscConnection.encrypt / decrypt).
 * Nothing here logs or returns a secret: errors carry a code and a reason
 * only.
 */

const { encrypt, decrypt, encryptionKeyProblem } = require('../../models/GscConnection');
const { PublishError, CODES } = require('./errors');

function notConfigured(cause) {
  return new PublishError(CODES.NOT_CONFIGURED, undefined, { detail: { reason: 'encryption_key' }, cause });
}

/** The stored blob could not be read back: the customer must reconnect. */
function unreadable() {
  const err = new PublishError(CODES.AUTH_FAILED, 'The saved sign-in for this site can no longer be read. Connect the site again.', {
    detail: { reason: 'unreadable' },
  });
  err.reason = 'unreadable';
  return err;
}

/** obj -> encrypted string. Throws PublishError NOT_CONFIGURED on a key problem. */
function seal(obj) {
  if (!obj || typeof obj !== 'object') throw new TypeError('seal: credentials must be an object');
  if (encryptionKeyProblem()) throw notConfigured();
  try {
    return encrypt(JSON.stringify(obj));
  } catch (err) {
    // getEncryptionKey throws only for key problems; the message holds no secret.
    throw notConfigured(err);
  }
}

/**
 * Encrypted string -> obj. Throws NOT_CONFIGURED on a key problem and
 * AUTH_FAILED (reason 'unreadable') when the blob is empty, tampered with or
 * sealed with another key.
 */
function open(sealed) {
  if (encryptionKeyProblem()) throw notConfigured();
  if (typeof sealed !== 'string' || !sealed) throw unreadable();
  let obj;
  try {
    obj = JSON.parse(decrypt(sealed));
  } catch {
    throw unreadable();
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw unreadable();
  return obj;
}

/**
 * The last 4 characters of a secret, so a manager can tell which key is
 * saved. Short values (under 8 characters) give no hint: 4 of them would be
 * half the secret.
 */
function hint(secret) {
  const s = typeof secret === 'string' ? secret.trim() : '';
  if (s.length < 8) return null;
  return s.slice(-4);
}

module.exports = {
  seal,
  open,
  hint,
  // Names used in the SPEC layout (section 2).
  sealCredentials: seal,
  openCredentials: open,
  keyHint: hint,
};
