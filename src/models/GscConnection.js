const mongoose = require('mongoose');
const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

const DEV_DEFAULT_KEY = '053d74ffb9ab132bd47b062d2ef8cda040aedd73c9f824b21be4f499e1663fa4';
// aes-256 needs a 32-byte key: 64 hex characters.
const KEY_FORMAT = /^[0-9a-f]{64}$/i;

/**
 * S7: what is wrong with GSC_TOKEN_ENCRYPTION_KEY, or null when it is usable.
 * 'missing' | 'invalid' (set, but not 64 hex characters).
 * Connect routes answer 503 GSC_NOT_CONFIGURED while this is not null, so
 * Google never issues tokens that encrypt() would then fail to store.
 * A missing key is fine in development and test: getEncryptionKey() falls
 * back to the dev key there (R4-3), so local connect keeps working.
 */
function encryptionKeyProblem() {
  const key = process.env.GSC_TOKEN_ENCRYPTION_KEY;
  if (!key) {
    const env = process.env.NODE_ENV;
    return env === 'development' || env === 'test' ? null : 'missing';
  }
  if (!KEY_FORMAT.test(key)) return 'invalid';
  return null;
}

function getEncryptionKey() {
  const key = process.env.GSC_TOKEN_ENCRYPTION_KEY;
  if (!key) {
    // The fixed fallback key exists for local development and tests only.
    const env = process.env.NODE_ENV;
    if (env !== 'development' && env !== 'test') {
      throw new Error('GSC_TOKEN_ENCRYPTION_KEY env var is required');
    }
    console.warn('[gsc] GSC_TOKEN_ENCRYPTION_KEY not set: using the dev default (not safe for production)');
    return Buffer.from(DEV_DEFAULT_KEY, 'hex');
  }
  if (!KEY_FORMAT.test(key)) {
    throw new Error('GSC_TOKEN_ENCRYPTION_KEY must be 64 hex characters');
  }
  return Buffer.from(key, 'hex');
}

// Boot-time check (S7): a key that is set but malformed is reported once at
// startup, and the connect routes stay disabled (503) until it is fixed.
if (encryptionKeyProblem() === 'invalid') {
  console.error('[gsc] GSC_TOKEN_ENCRYPTION_KEY must be 64 hex characters. Google Search Console connect is disabled.');
}

function encrypt(text) {
  if (!text) return null;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag();
  // Store as iv:tag:ciphertext
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
}

function decrypt(data) {
  if (!data) return null;
  const key = getEncryptionKey();
  const parts = data.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted data format');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[1], 'hex');
  const encrypted = parts[2];
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/**
 * One row per organization. "Connected" means the row exists AND has a
 * refreshToken (SPEC decision 4): disconnect unsets the token fields but keeps
 * the row, so the storage preference (persistData) survives a reconnect.
 */
const gscConnectionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
    },
    googleEmail: { type: String, default: null },
    // Google account id (id_token 'sub'). Used to tell whether two orgs share
    // one Google account before revoking a grant (SPEC decision 7).
    googleSub: { type: String, default: null },
    accessToken: { type: String, default: null },
    refreshToken: { type: String, default: null },
    tokenExpiresAt: { type: Date, default: null },
    scopes: { type: [String], default: [] },
    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    connectedAt: { type: Date, default: null },
    lastRefreshedAt: { type: Date, default: null },
    persistData: { type: Boolean, default: true },
    // L4: Google refused the grant (invalid_grant / 401). Set by gscService,
    // cleared by a successful OAuth callback. Shown as a Reconnect banner.
    needsReconnect: { type: Boolean, default: false },
    needsReconnectAt: { type: Date, default: null },
    needsReconnectReason: { type: String, default: null },
  },
  { timestamps: true }
);

// organizationId is unique via the field option above (one row per org).
gscConnectionSchema.index({ googleSub: 1 });

module.exports = mongoose.model('GscConnection', gscConnectionSchema);
module.exports.encrypt = encrypt;
module.exports.decrypt = decrypt;
module.exports.encryptionKeyProblem = encryptionKeyProblem;
