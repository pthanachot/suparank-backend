const mongoose = require('mongoose');

/**
 * A connected client site for one-click publishing (pub/SPEC.md D3, D15,
 * section 3). Per workspace; several allowed (max 10, enforced by the
 * connection service); unique per { workspaceId, provider, siteKey } where
 * siteKey is the provider's stable site id (WordPress host + path, Webflow
 * siteId, Shopify shop domain, HubSpot portalId, Wix siteId).
 *
 * credentials holds ONE encrypted JSON blob (services/publish/credentials.js,
 * GscConnection AES-256-GCM). It is never selected by default and never
 * returned by any route. keyHint (last 4 characters) is for managers only.
 *
 * account, settings and detected accept provider specific extra keys
 * (strict: false) so adapters can keep ids such as webflowSiteId or
 * hubspotPortalId without a schema change.
 */
const { Schema } = mongoose;

const PROVIDERS = ['wordpress', 'webflow', 'shopify', 'hubspot', 'wix'];
const AUTH_METHODS = [
  'authorize_app', 'app_password', 'site_token', 'oauth', 'client_credentials', 'access_token', 'service_key', 'api_key',
];

const accountSchema = new Schema(
  {
    id: { type: String, default: null },
    label: { type: String, default: null, maxlength: 200 },
    email: { type: String, default: null, maxlength: 254 },
  },
  { _id: false, strict: false }
);

const settingsSchema = new Schema(
  {
    restRoot: { type: String, default: null },             // WordPress REST root
    collectionId: { type: String, default: null },         // Webflow
    fieldMap: { type: Schema.Types.Mixed, default: null }, // Webflow field slugs
    blogId: { type: String, default: null },               // Shopify / HubSpot
    memberId: { type: String, default: null },             // Wix author
    defaultMode: { type: String, enum: ['draft', 'publish'], default: 'draft' },
    defaultCategoryIds: { type: [String], default: [] },
    defaultTagIds: { type: [String], default: [] },
    defaultAuthorId: { type: String, default: null },
    featuredFromFirstImage: { type: Boolean, default: true },
    uploadImages: { type: Boolean, default: true },
  },
  { _id: false, strict: false }
);

const healthSchema = new Schema(
  {
    status: { type: String, enum: ['ok', 'warning', 'error', 'unknown'], default: 'unknown' },
    checkedAt: { type: Date, default: null },
    lastOkAt: { type: Date, default: null },
    consecutiveFailures: { type: Number, default: 0 },
    code: { type: String, default: null },
    message: { type: String, default: null, maxlength: 500 }, // plain, no secrets
  },
  { _id: false }
);

const detectedSchema = new Schema(
  {
    platformVersion: { type: String, default: null },
    seoPlugin: { type: String, default: null },
    seoPluginVersion: { type: String, default: null },
    apiVersion: { type: String, default: null },
    capabilities: { type: Schema.Types.Mixed, default: null },
    companionPlugin: { type: Boolean, default: false },
  },
  { _id: false, strict: false }
);

const publishConnectionSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    name: { type: String, default: '', maxlength: 120, trim: true },
    siteUrl: { type: String, default: null },  // public base URL (https)
    siteKey: { type: String, required: true },
    authMethod: { type: String, enum: AUTH_METHODS, required: true },
    // iv:tag:ciphertext of JSON. Never selected by default, never returned.
    credentials: { type: String, default: null, select: false },
    keyHint: { type: String, default: null, maxlength: 8 },
    tokenExpiresAt: { type: Date, default: null },
    scopes: { type: [String], default: [] },
    account: { type: accountSchema, default: () => ({}) },
    settings: { type: settingsSchema, default: () => ({}) },
    editorsCanPublish: { type: Boolean, default: false },
    status: { type: String, enum: ['connected', 'needs_reconnect', 'error'], default: 'connected' },
    statusReason: { type: String, default: null },
    needsReconnectAt: { type: Date, default: null },
    health: { type: healthSchema, default: () => ({}) },
    detected: { type: detectedSchema, default: () => ({}) },
    connectedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    connectedAt: { type: Date, default: null },
    lastPublishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

publishConnectionSchema.index({ workspaceId: 1, provider: 1, siteKey: 1 }, { unique: true });
publishConnectionSchema.index({ 'health.checkedAt': 1 });

module.exports = mongoose.models.PublishConnection || mongoose.model('PublishConnection', publishConnectionSchema);
module.exports.PROVIDERS = PROVIDERS;
module.exports.AUTH_METHODS = AUTH_METHODS;
