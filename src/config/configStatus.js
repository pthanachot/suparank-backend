/**
 * Credential / configuration presence for GET /health (QA Nov 2026: N5, B34).
 *
 * BOOLEANS ONLY: /health is public, so it says whether a credential is
 * configured, never its value, length, prefix or host. The point is that a
 * misconfigured deploy (no OpenRouter key on the backend, no CFS key, the CFS
 * base URL silently falling back to localhost) is visible in one request
 * instead of only as degraded AI runs.
 */

const present = (name) => typeof process.env[name] === 'string' && process.env[name].trim() !== '';

// QA R9 item 2: the SMTP relay utils/emailService sends through (every
// transactional mail and the ops alert email).
function smtpConfigured() {
  return present('EMAIL_HOST') && present('EMAIL_USER') && present('EMAIL_PASSWORD');
}

function stripeCatalogFlags() {
  try {
    const catalog = require('../services/billing/priceCatalog');
    const st = catalog.status();
    const packs = ['credits-1k', 'credits-3k', 'credits-10k'];
    return {
      stripePricesReady: st.ready,
      stripePricesResolved: st.allResolved,
      creditPackPricesConfigured: packs.every((k) => Boolean(catalog.priceIdFor(k))),
    };
  } catch {
    return { stripePricesReady: false, stripePricesResolved: false, creditPackPricesConfigured: false };
  }
}

function configStatus() {
  const cfsBaseUrlConfigured = present('EXPRESS_INTERNAL_BASE_URL') || present('PUBLIC_BASE_URL');
  return {
    // The backend's own LLM key (Content Audit, Writing Quality, AI Tracker).
    openRouterKeyConfigured: present('OPENROUTER_API_KEY'),
    // Context file system: the writing engine calls back into /api/internal/cfs
    // with this key at this base URL. Without both, plan mode cannot run and
    // chat/agent lose their context tools.
    internalApiKeyConfigured: present('INTERNAL_API_KEY'),
    cfsBaseUrlConfigured,
    // true = the engine will be told to call http://localhost:4001, which is
    // only right in local development. The writing engine's API_URL must equal
    // this base URL byte for byte or every CFS call 403s.
    cfsBaseUrlIsDefault: !cfsBaseUrlConfigured,
    engineInternalKeyConfigured: present('ENGINE_INTERNAL_KEY'),
    writingEngineUrlConfigured: present('WRITING_ENGINE_URL'),
    analysisEngineUrlConfigured: present('ENGINE_URL'),
    stripeConfigured: present('STRIPE_SECRET_KEY'),
    imageStorageConfigured: present('B2_BUCKET') && present('B2_KEY_ID') && present('B2_APP_KEY'),
    // The Brevo sender-domain API key (white-label sender domains), NOT mail
    // delivery: mail goes out over SMTP (smtpConfigured below).
    brevoApiConfigured: present('BREVO_API_KEY'),
    // Deprecated alias of brevoApiConfigured, kept for one release in case an
    // outside monitor reads it.
    emailConfigured: present('BREVO_API_KEY'),
    // wl-fix D30 / LIFE-18: white-label launch prerequisites (presence only).
    // Custom domains: Cloudflare for SaaS + the neutral CNAME target.
    cloudflareConfigured: present('CLOUDFLARE_API_TOKEN') && present('CLOUDFLARE_ZONE_ID'),
    cfFallbackOriginConfigured: present('CF_FALLBACK_ORIGIN'),
    // Webhook signing secrets: without them every event is refused (400).
    stripeWebhookSecretConfigured: present('STRIPE_WEBHOOK_SECRET'),
    connectWebhookSecretConfigured: present('STRIPE_CONNECT_WEBHOOK_SECRET'),
    // v2 price catalog (px/SPEC.md P4): prices resolve at boot by lookup key.
    // stripePricesResolved is true when every manifest price resolved;
    // creditPackPricesConfigured when the three packs did.
    ...stripeCatalogFlags(),
    // Links in emails (tenant hosts fall back to it).
    appUrlConfigured: present('APP_URL') || present('FRONTEND_URL'),
    // QA R9 item 2: mail delivery, and whether an ops alert email has a
    // recipient (OPS_ALERT_EMAILS, or the ADMIN_EMAILS fallback).
    smtpConfigured: smtpConfigured(),
    opsAlertRecipientsConfigured: require('../services/opsAlert').configuredRecipients().length > 0,
    chatgptSearchKeyConfigured: present('CHATGPT_API_KEY'),
    serperKeyConfigured: present('SERPER_API_KEY'),
    // Publish (pub/SPEC.md D6): the OAuth / app sign-in methods appear only
    // when both the client id and the secret are set. Paste methods need none.
    publishHubspotOAuth: present('HUBSPOT_CLIENT_ID') && present('HUBSPOT_CLIENT_SECRET'),
    publishWebflowOAuth: present('WEBFLOW_CLIENT_ID') && present('WEBFLOW_CLIENT_SECRET'),
    publishShopifyOAuth: present('SHOPIFY_CLIENT_ID') && present('SHOPIFY_CLIENT_SECRET'),
    publishWixApp: present('WIX_APP_ID') && present('WIX_APP_SECRET'),
    // AI Visits (aiv/SPEC.md D18): false while the kill switch
    // AI_VISITS_INGEST=off makes the public ingest answer 503.
    aiVisitsIngestEnabled: String(process.env.AI_VISITS_INGEST || '').trim().toLowerCase() !== 'off',
    // AI Tracker Google surfaces (Google AI Overviews, Google AI Mode) read
    // through DataForSEO: both credentials are needed, else the two engines are
    // dropped from every scan (aiTrackerScanEngine.getAvailablePlatforms).
    dataforseoConfigured: present('DATAFORSEO_LOGIN') && present('DATAFORSEO_PASSWORD'),
    // The Google engines actually run: credentials set and the kill switch
    // TRACKER_GOOGLE_ENGINES not off / false / 0.
    trackerGoogleEnginesOn: present('DATAFORSEO_LOGIN') && present('DATAFORSEO_PASSWORD')
      && !/^(off|false|0)$/i.test(String(process.env.TRACKER_GOOGLE_ENGINES || '').trim()),
    // P17 (K8): the Turnstile bot check. Unset in production = signup runs
    // without it and the three paid free tools answer 503 (paused).
    turnstileConfigured: require('../middleware/turnstile').isTurnstileConfigured(),
    // Security review: a Cloudflare TEST secret in production counts as not
    // configured; this says why.
    turnstileTestSecretInProduction: require('../middleware/turnstile').testSecretInProduction(),
    // P17 review fix: true when, in the last hour, a signup page built
    // without NEXT_PUBLIC_TURNSTILE_SITE_KEY sent a signup while the secret
    // is set (every self-serve signup is refused then). Client-reported hint.
    turnstileFrontendMismatch: require('../middleware/turnstile').turnstileFrontendMismatchSeen(),
  };
}

module.exports = { configStatus, smtpConfigured };
