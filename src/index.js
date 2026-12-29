// Suparank Express backend — single source of truth for all data persistence
const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

dotenv.config();

// QA B32: Server-Timing (app + Mongo time and query count) on /api responses.
// The Mongoose plugin must be registered before ANY model is compiled, so
// this stays above every require that can load a model.
const requestTiming = require('./services/requestTiming');
requestTiming.installMongoosePlugin();

// Fail-fast on missing env vars so config issues surface at deploy time
// instead of as opaque 500s on the first request. Names match what the
// codebase actually reads (middleware/auth.js uses ACCESS_TOKEN_SECRET,
// not the generic JWT_SECRET).
require('./utils/requireEnv')({
  required: [
    'MONGODB_URI',
    'ACCESS_TOKEN_SECRET',
    'REFRESH_TOKEN_SECRET',
  ],
  optional: [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GSC_TOKEN_ENCRYPTION_KEY',
    'B2_BUCKET',
    'B2_KEY_ID',
    'B2_APP_KEY',
    'CHATGPT_API_KEY',
    'EXPECTED_DB_HOST',
    // Publish (pub/SPEC.md D6): OAuth / app sign-in is offered only when both
    // values are set; pasted keys and application passwords need none.
    'HUBSPOT_CLIENT_ID',
    'HUBSPOT_CLIENT_SECRET',
    'WEBFLOW_CLIENT_ID',
    'WEBFLOW_CLIENT_SECRET',
    'SHOPIFY_CLIENT_ID',
    'SHOPIFY_CLIENT_SECRET',
    'WIX_APP_ID',
    'WIX_APP_SECRET',
  ],
});

// Phase 13: catch a half-configured Stripe test→live cutover at boot. A live key
// with stale/missing price env vars would otherwise fail silently at checkout
// (the webhook drops the subscription). Fatal in production, warn-only in dev.
require('./config/validateStripeConfig').assertStripeConfigAtBoot();

// Catch a mis-configured engine deploy at boot: unset ENGINE_URL /
// WRITING_ENGINE_URL in production would silently point live engine traffic at
// localhost; identical hosts risk cross-wiring the two separate engines.
require('./config/validateEngineConfig').assertEngineConfigAtBoot();

const { connectDB, checkConnectionHealth } = require('./config/database');
const { syncConfig } = require('./scripts/configSync');
const systemSettingsService = require('./services/systemSettingsService');

const app = express();

// Trust the proxy hops in front of us so req.ip is the BROWSER's address
// (QA N2). Browser traffic arrives via the Next.js server, which appends the
// client address as the last X-Forwarded-For entry; with one trusted hop
// Express takes exactly that entry. Set TRUST_PROXY_HOPS when another proxy
// (a load balancer) also sits in front of this server.
const TRUST_PROXY_HOPS = (() => {
  const n = parseInt(process.env.TRUST_PROXY_HOPS, 10);
  return Number.isFinite(n) && n >= 0 ? n : 1;
})();
app.set('trust proxy', TRUST_PROXY_HOPS);

// Connect to MongoDB, recover dead scans, then sync config from seed files
connectDB()
  .then(async () => {
    // On startup, any scan stuck in 'scanning'/'pending' is dead (server was restarted).
    // Run BEFORE cron fires to prevent race condition.
    const AiTrackerStartup = require('./models/AiTracker');
    const recovered = await AiTrackerStartup.updateMany(
      { scanStatus: { $in: ['scanning', 'pending'] } },
      { $set: { scanStatus: 'failed', scanError: 'Scan interrupted by server restart' } }
    );
    if (recovered.modifiedCount > 0) {
      console.log(`[startup] recovered ${recovered.modifiedCount} interrupted scan(s)`);
    }

    // Logos of websites are fetched in the background from now on, never by a
    // script or a test that only loads the service.
    require('./services/siteIcons').work.start();

    // Recover sitemap crawls that stopped. Only crawls whose run stopped
    // beating are recovered: during a deploy overlap the old instance may
    // still be finishing a crawl, which must not be marked failed. Crawls
    // claimed by the previous code (no heartbeat) are dead now. The per-minute
    // sweep below recovers the rest once they go quiet, and every sweep
    // advances stalled per-org queues (S6).
    require('./services/sitemapCrawlerService').sweepStaleCrawls({ legacyDead: true }).then((n) => {
      if (n > 0) console.log(`[startup] recovered ${n} interrupted sitemap crawl(s)`);
    });

    // IndexNow: URLs queued during a 429 pause (or held at the daily cap)
    // live in the DB; set their send timers again after a restart. Never throws.
    require('./services/indexNowService').resumePendingFlushes().then((n) => {
      if (n > 0) console.log(`[startup] rescheduled queued IndexNow addresses for ${n} site(s)`);
    });

    // AI Visits (aiv/SPEC.md section 5): load the last good copy of the AI
    // operators' IP ranges, refresh them when that copy is older than 24 h
    // (AI_VISITS_IP_REFRESH=off skips the network), then start the 15 s
    // aggregator flush. Never blocks or fails the boot.
    try {
      const aiVisitIpRanges = require('./services/aiVisits/ipRanges');
      aiVisitIpRanges.loadFromDb()
        .then((info) => {
          if (process.env.AI_VISITS_IP_REFRESH === 'off' || !aiVisitIpRanges.isStale(info)) return null;
          return aiVisitIpRanges.refreshAll();
        })
        .then((r) => {
          if (r && r.failed > 0) console.log(`[startup] AI Visits IP ranges: ${r.ok}/${r.total} refreshed, kept the last good copy of ${r.failed}`);
        })
        .catch((e) => console.error('[startup] AI Visits IP ranges failed to load:', e.message));
      require('./services/aiVisits/aggregator').start();
    } catch (e) {
      console.error('[startup] AI Visits start failed:', e.message);
    }

    // Our own usage statistics: write the counters every 15 s, and 90 s from
    // now make the rows of accounts that have none. Kill switch: USAGE_TRACKING=off.
    try {
      require('./services/insights/jobs').start();
    } catch (e) {
      console.error('[startup] usage statistics start failed:', e.message);
    }

    // Publish jobs (pub/SPEC.md D14): a run whose heartbeat stopped is
    // requeued when it had not written to the site yet, else failed as
    // interrupted (never sent twice); then due jobs start. Heartbeat-aware, so
    // a live run on another instance during a deploy overlap is left alone.
    // Kill switch: PUBLISH_JOBS_ENABLED=false.
    if (process.env.PUBLISH_JOBS_ENABLED !== 'false') {
      try {
        require('./services/publish/jobQueue').recoverOnBoot().then((r) => {
          if (r && (r.requeued > 0 || r.failed > 0)) {
            console.log(`[startup] publish jobs: ${r.requeued} requeued, ${r.failed} interrupted`);
          }
        }).catch((e) => console.error('[startup] publish job recovery failed:', e.message));
      } catch (e) {
        console.error('[startup] publish job recovery failed:', e.message);
      }
    }

    // Recover analyses stranded mid-run by a restart. A content doc sits at
    // 'analyzing' for the minutes the engine pipeline takes, and every re-run
    // route 409s while it reads that way — so without this sweep an interrupted
    // article is permanently un-analyzable. AI Search audit A5/A16: the boot
    // sweep is the stranded-run sweep (stale heartbeat only, so another
    // instance's live runs are left alone; refunds and notifies); the cron
    // below repeats it every minute. See analysisController.sweepStrandedAnalyses.
    // Wrapped: a failed recovery sweep must not stop the API from booting.
    try {
      const { recoverInterruptedAnalyses } = require('./controllers/analysisController');
      const recoveredAnalyses = await recoverInterruptedAnalyses();
      if (recoveredAnalyses > 0) {
        console.log(`[startup] recovered ${recoveredAnalyses} interrupted analysis/analyses`);
      }
    } catch (e) {
      console.error('[startup] analysis recovery sweep failed:', e.message);
    }

    // AI Search Clusters (kc/SPEC.md D3): a run whose heartbeat stopped (its
    // process died mid-run) is failed as INTERRUPTED and its hold refunded.
    // Stale heartbeats only, so another instance's live runs are left alone;
    // the cron below repeats it every minute. Wrapped like the sweep above.
    try {
      const { sweepStaleAiSearchClusterRuns } = require('./services/aiSearchClusters/runner');
      const n = await sweepStaleAiSearchClusterRuns();
      if (n > 0) console.log(`[startup] failed ${n} interrupted AI Search cluster run(s)`);
    } catch (e) {
      console.error('[startup] AI Search clusters sweep failed:', e.message);
    }

    // AI Audits (aud/SPEC.md): audits whose process died go back in the queue
    // with the answers they have. Not awaited: an audit runs for minutes. The
    // credit orphan sweep below leaves the hold of a waiting or running audit
    // alone, so the order does not matter. Never throws.
    require('./services/visibilityAudit/jobs').boot();

    // QA R9 item 2: copy the done-time AI Search snapshot of done articles into
    // citabilityAtDone before any editor sends live snapshots (idempotent: only
    // rows that have never had the field).
    try {
      const n = await require('./services/citabilityAtDone').migrateCitabilityAtDone();
      if (n > 0) console.log(`[startup] citabilityAtDone backfilled on ${n} done article(s)`);
    } catch (e) {
      console.error('[startup] citabilityAtDone backfill failed:', e.message);
    }

    // D2: the {email,type} index on VerificationCode became unique (it makes
    // the resend throttle atomic). Dedupe old rows and rebuild it.
    try {
      const removed = await require('./models/VerificationCode').ensureUniqueIndex();
      if (removed > 0) console.log(`[startup] removed ${removed} duplicate verification code row(s)`);
    } catch (e) {
      console.error('[startup] VerificationCode index sync failed:', e.message);
    }
    // V-BA-3: the daily code budget relies on its unique {email,type} index.
    try {
      await require('./models/CodeAttemptBudget').syncIndexes();
    } catch (e) {
      console.error('[startup] CodeAttemptBudget index sync failed:', e.message);
    }

    // F4-13: refund orphaned pending CreditTransactions. When a scan crashes
    // between preDeduct and settle (process kill, OOM, server restart), the
    // pre-deducted credits stay locked in `pending` state forever. The sweep
    // itself lives in creditService (single-sourced + tested, Phase 3).
    // Held AI-run reservations whose timer died with the last process are
    // settled from their durable row FIRST (services/aiRunLedger.recoverHolds),
    // so the orphan sweep below does not refund a run whose edits were saved.
    try {
      await require('./services/aiRunLedger').recoverHolds();
    } catch (e) {
      console.error('[startup] AI run hold recovery failed:', e.message);
    }
    try {
      const creditServiceStartup = require('./services/creditService');
      await creditServiceStartup.sweepOrphanedPendingCredits({ logPrefix: '[startup]' });
    } catch (e) {
      console.error('[startup] orphan credit sweep failed:', e.message);
    }
  })
  .then(() => syncConfig())
  .then(() => {
    // px/SPEC.md P4: resolve the v2 Stripe price catalog (env override, lookup
    // key, test-mode auto-create). Not awaited: it retries in the background and
    // the webhook answers 503 until it is ready.
    require('./services/billing/priceCatalog').start().catch((e) =>
      console.error('[price-catalog] start failed:', e.message));
  })
  .then(() => systemSettingsService.loadSettings())
  .then(() => console.log('Database ready'))
  .catch((error) => {
    console.error('Failed to connect to database:', error.message);
    process.exit(1);
  });

// Security
app.use(helmet({ crossOriginEmbedderPolicy: false, crossOriginResourcePolicy: false }));
app.use(cookieParser());

// CORS — the canonical app origin, plus FRONTEND_URL while it still names a
// different host (survivable domain cutover without a third env var). See
// src/config/appUrl.js.
const { allowedOrigins, warnOnAmbiguousConfig } = require('./config/appUrl');
warnOnAmbiguousConfig();

const corsOptions = {
  origin: allowedOrigins(),
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
  maxAge: 600,
};
app.use(cors(corsOptions));

// Stripe webhook (needs raw body — must be before JSON parsing)
const { handleWebhook } = require('./controllers/webhookController');
app.post('/api/billing/webhooks', express.raw({ type: 'application/json' }), handleWebhook);

// Stripe CONNECT webhook (Phase 16) — separate endpoint + secret for
// connected-account events. Also needs the raw body before JSON parsing and
// bypasses the maintenance gate. Idempotent + signature-verified internally.
const { handleConnectWebhook } = require('./controllers/connectWebhookController');
app.post('/api/billing/connect-webhooks', express.raw({ type: 'application/json' }), handleConnectWebhook);
// A missing secret makes EVERY connect event fail signature verification (400)
// — a silent money-core outage. Warn loudly at boot so it's caught in ops, not
// by a client complaint. (Dark feature, so not fatal.)
if (!process.env.STRIPE_CONNECT_WEBHOOK_SECRET) {
  console.warn('[boot] STRIPE_CONNECT_WEBHOOK_SECRET is not set — Connect (SaaS mode) webhooks will reject all events until it is configured.');
}

// Maintenance mode gate — see middleware/maintenanceGate. Exempts /api/auth,
// /api/admin, /api/internal, /health so admins can always log in and toggle it
// off. Stripe webhooks are mounted above this middleware and bypass it entirely.
app.use(require('./middleware/maintenanceGate'));

// Body parsing. D10: small limits on prefixes that never need big bodies,
// mounted first; body-parser skips a body that is already parsed (req._body),
// so the global 10mb parser below does not re-read them.
app.use(['/api/auth', '/api/invites'], express.json({ limit: '32kb' }));
app.use(['/api/auth', '/api/invites'], express.urlencoded({ extended: true, limit: '32kb' }));
// /api/users carries avatar data URLs (D11 caps new ones at 300 KB decoded).
app.use('/api/users', express.json({ limit: '3mb' }));
// AI Visits ingest (aiv/SPEC.md section 5): the visitor tag's sendBeacon
// posts text/plain and server trackers post JSON. Both arrive as one string
// of at most 64 KB that the controller parses and validates itself.
app.use('/api/public/ai-visits', express.text({ type: ['text/plain', 'application/json'], limit: '64kb' }));
// The beacon answers 204 even when its body cannot be read (too large, bad charset).
app.use('/api/public/ai-visits/b', (err, req, res, _next) => res.status(204).end());
// AI Audits, the prospect's side (aud/SPEC.md section 4): a short form. The
// form encoding is for the one-click stop request of a mail provider.
app.use('/api/public/visibility-audits', express.json({ limit: '16kb' }), express.urlencoded({ extended: false, limit: '16kb' }));
// Free tools: their per-minute limit, JSON only, 128 KB.
app.use('/api/public/tools', require('./routes/publicToolsRoutes').readBody);
// Our own usage statistics: their per-minute limit, 16 KB, always 204.
app.use('/api/track', require('./routes/trackRoutes').readBody);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Strip MongoDB operator-injection keys ($ne/$gt/$where/...) from all parsed
// input before any route handler builds a query. (Phase 20 hardening.)
app.use(require('./middleware/mongoSanitize'));

// W0 (writing-moment UX plan): request-timing instrumentation. Logs any
// request slower than REQUEST_TIMING_MIN_MS (default 250ms). SSE routes log
// their full stream duration on finish — long lines there are expected; the
// interesting numbers are the [timing] lines from aiController (setup pushes,
// time-to-first-engine-byte) that break the total down.
const REQUEST_TIMING_MIN_MS = parseInt(process.env.REQUEST_TIMING_MIN_MS || '250', 10);
// QA B32: Server-Timing header + per-request Mongo time/query count. Mounted
// AFTER body parsing on purpose: raw-body's stream callbacks would drop the
// AsyncLocalStorage context it runs requests in.
app.use('/api/', requestTiming.middleware);
// Counts which feature a request belongs to, in memory, after the answer.
app.use('/api/', require('./middleware/featureUsage'));
// Path only, long segments masked (crq wave 2: public report links carry
// the raw share token in the path); never the query string.
app.use(require('./middleware/slowRequestLog').slowRequestLog({ minMs: REQUEST_TIMING_MIN_MS }));

// Rate limiting — see middleware/apiRateLimit (QA N2/B36): keyed per USER
// when a valid access token is present, per IP otherwise, with a JSON 429
// { error: 'rate_limited', message, retryAfter } + Retry-After. Internal
// engine traffic, the notification bell, telemetry and autocomplete are
// skipped (each has its own limiter or is server-to-server).
// QA R12: one-minute window; saves and the session calls (auth verify,
// organizations, tier info) count in their own per-user buckets, and the
// credential routes keep their old per-IP ceiling. All inside this one
// middleware (apiRateLimit.bucketFor).
const { buildApiLimiter: buildApiLimiterFrom } = require('./middleware/apiRateLimit');
const buildApiLimiter = () => buildApiLimiterFrom(() => systemSettingsService.getSettings());
let apiLimiter = buildApiLimiter();
// Rebuild only when windowMs actually changes — `max` is already read
// per-request, and every rebuild resets the in-memory hit counters, so
// unrelated settings saves (email toggle, backup config) must not trigger it.
let limiterWindowMs = systemSettingsService.getSettings().rateLimit?.windowMs ?? null;
systemSettingsService.onSettingsChange((settings) => {
  const nextWindowMs = settings.rateLimit?.windowMs ?? null;
  if (nextWindowMs === limiterWindowMs) return;
  limiterWindowMs = nextWindowMs;
  apiLimiter = buildApiLimiter();
});
app.use('/api/', (req, res, next) => apiLimiter(req, res, next));

// Routes
// Note: ObjectId param validation is installed inside each individual route
// module via `installIdValidators(router)` — Express 4.x param callbacks
// are router-local and don't propagate from app to sub-routers.
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const billingRoutes = require('./routes/billingRoutes');
const workspaceRoutes = require('./routes/workspaceRoutes');
const workspaceCrudRoutes = require('./routes/workspaceCrudRoutes');
const aiTrackerRoutes = require('./routes/aiTrackerRoutes');
const keywordRoutes = require('./routes/keywordRoutes');
const aiSearchClusterRoutes = require('./routes/aiSearchClusterRoutes');
const imageRoutes = require('./routes/imageRoutes');
const brandVoiceRoutes = require('./routes/brandVoiceRoutes');
const sitesRoutes = require('./routes/sitesRoutes');
const sitemapRoutes = require('./routes/sitemapRoutes');
const orgRoutes = require('./routes/orgRoutes');
const organizationRoutes = require('./routes/organizationRoutes');
const adminRoutes = require('./routes/adminRoutes');
const feedbackRoutes = require('./routes/feedbackRoutes');
const contactRoutes = require('./routes/contactRoutes');
const internalCfsRoutes = require('./routes/internalCfsRoutes');
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/billing', billingRoutes);
// Own generous per-IP limiter: the global one skips this prefix (apiRateLimit).
app.use('/api/b2-image', require('./middleware/apiRateLimit').buildImageLimiter(), imageRoutes);
app.use('/api/workspace', aiTrackerRoutes);
app.use('/api/workspace', keywordRoutes);
// Search Clusters (kc/SPEC-v3.md): /:workspaceNumber/search-clusters...
app.use('/api/workspace', aiSearchClusterRoutes);
app.use('/api/workspace', brandVoiceRoutes);
app.use('/api/workspace', sitesRoutes);
// GA4, Bing Webmaster Tools and IndexNow (Sites integrations, see ints/SPEC.md)
app.use('/api/workspace', require('./routes/ga4Routes'));
app.use('/api/workspace', require('./routes/bingRoutes'));
app.use('/api/workspace', require('./routes/indexNowRoutes'));
app.use('/api/workspace', sitemapRoutes);
// Publish (pub/SPEC.md section 5): /:ws/publish/... Per-route auth, so it
// never touches other /api/workspace requests. Must stay before workspaceRoutes.
app.use('/api/workspace', require('./routes/publishRoutes'));
// AI Visits workspace API (aiv/SPEC.md section 6): /:ws/ai-visits/... with
// per-route auth like ga4Routes. Loaded defensively: a missing or broken file
// must never stop the API from booting.
try {
  app.use('/api/workspace', require('./routes/aiVisitsRoutes'));
} catch (e) {
  console.error('[boot] AI Visits routes failed to load:', e && e.message);
}
// Client Dashboard: /:ws/client-dashboards/... with per-route auth. Must stay
// before workspaceRoutes. The client link is mounted at /api/public/dashboards.
try {
  app.use('/api/workspace', require('./routes/clientDashboardRoutes'));
} catch (e) {
  console.error('[boot] Client Dashboard routes failed to load:', e && e.message);
}
// Static GSC OAuth callback (Google redirects here — workspace number is in the state param).
// The org comes from the signed state; the controller checks the state's
// signature, expiry, X-GSC-Nonce, user, and that the caller is still an
// org-wide manager of that org (SPEC decision 6).
const { authenticateToken: authForGsc } = require('./middleware/auth');
const sitesController = require('./controllers/sitesController');
app.get('/api/gsc/callback', authForGsc, sitesController.handleGscCallback);
// Bing Webmaster Tools OAuth callback (Microsoft redirects to the Next route
// /api/bing/callback, which forwards here with the session and X-Bing-Nonce).
// Same checks as GSC: signed state (product 'bing'), nonce, same user, still
// an org-wide manager of the state's org.
app.get('/api/bing/callback', authForGsc, require('./controllers/bingController').handleOAuthCallback);
// Publish sign-in callbacks (the Next routes /api/publish/oauth/callback and
// /api/publish/wordpress/callback POST here with the session and
// X-Publish-Nonce). authenticateToken only: the workspace comes from the
// signed state, and the controller re-checks the caller may still manage it.
app.use('/api/publish', require('./routes/publishCallbackRoutes'));
// S13: unauthenticated on purpose (the browser may have no platform session
// yet). Verifies the state's HMAC and returns only { returnOrigin, workspaceNumber }.
app.get('/api/gsc/state-origin', sitesController.getStateOrigin);
// S13: also unauthenticated (called by the platform callback route). Exchanges
// the code on the platform host and returns a single-use ticket, so only the
// ticket, never the code, goes to the tenant host. The tenant callback claims
// it through GET /api/gsc/callback?ticket= with the session and nonce.
// OFF by default (decision 23 revised): 404 unless GSC_WHITELABEL_TICKET_HOP=1.
app.post('/api/gsc/hop', sitesController.gscHop);
app.use('/api/workspace', workspaceRoutes);
app.use('/api/workspaces', workspaceCrudRoutes);
// AI Audits, the agency's side (aud/SPEC.md section 4). Before orgRoutes: its
// gates are on its own path only, so no other /api/org request meets them.
app.use('/api/org', require('./routes/visibilityAuditRoutes'));
app.use('/api/org', orgRoutes);
app.use('/api/organizations', organizationRoutes);
app.use('/api/invites', require('./routes/inviteRoutes'));
app.use('/api/tenant', require('./routes/tenantRoutes'));
// Publish provider monitor for platform admins (pub/SPEC.md D17). The route
// file gates every route like adminRoutes. Loaded defensively: a missing or
// broken file must never stop the API from booting.
try {
  app.use('/api/admin/publishing', require('./routes/adminPublishingRoutes'));
} catch (e) {
  // Quiet only when the file itself is absent; a broken dependency is logged.
  if (!(e && e.code === 'MODULE_NOT_FOUND' && /Cannot find module '\.\/routes\/adminPublishingRoutes'/.test(e.message || ''))) {
    console.error('[boot] admin publishing routes failed to load:', e && e.message);
  }
}
// Funnel, features, buttons and sources for the admin area. Same gate, loaded
// the same careful way.
try {
  app.use('/api/admin/insights', require('./routes/adminInsightsRoutes'));
} catch (e) {
  console.error('[boot] admin insights routes failed to load:', e && e.message);
}
app.use('/api/admin', adminRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/notifications', require('./routes/notificationRoutes'));
app.use('/api/contact', contactRoutes);
app.use('/api/observe', require('./routes/observeRoutes')); // Phase 7.3 product metrics
app.use('/api/track', require('./routes/trackRoutes')); // page views and clicks, with consent only

// Public, unauthenticated endpoints (token-gated shared reports)
app.use('/api/public', require('./routes/publicRoutes'));

// Free marketing tools (unauthenticated, guarded per route by publicFetchGuard:
// honeypot, daily units per visitor and for everybody). They call no paid service.
app.use('/api/public/tools', require('./routes/publicToolsRoutes'));

// Public contact form (unauthenticated: honeypot, per-IP daily cap, HTML-
// escaped notification email). Mounted after /api/public because publicRoutes
// only handles /reports/:token and cannot swallow this path.
// The authenticated twin at /api/contact above is unchanged.
app.use('/api/public/contact', require('./routes/publicContactRoutes'));

// Newsletter (public side): signup, double opt-in confirm, unsubscribe
// (incl. RFC 8058 one-click), open pixel, signed click redirects and the Brevo
// event webhook. Reached through the frontend rewrite /api/public-newsletter.
// Exempt from maintenance mode (unsubscribe must always work) and, except
// signup, from the global per-IP limiter (see the two middlewares).
app.use('/api/public/newsletter', require('./routes/publicNewsletterRoutes'));

// AI Visits ingest (aiv/SPEC.md section 5): server trackers (Bearer server
// key), the visitor tag's beacon (public key, page host checked), the tag
// script and the plugin's pattern list. Reached through the frontend rewrite
// /api/public-ai-visits. The global per-IP limiter skips this prefix; the
// controller limits per key. Not exempt from maintenance mode.
app.use('/api/public/ai-visits', require('./routes/aiVisitsPublicRoutes'));

// AI Audits, the prospect's side (aud/SPEC.md section 4): the agency's page,
// the form, the progress, the report and the stop links. Own limiters for the
// status poll, the PDF and the stop links; the global one covers the rest.
app.use('/api/public/visibility-audits', require('./routes/visibilityAuditPublicRoutes'));

// The client link of a dashboard (GET only, by token). Own limiters per
// visitor and per link; the global per-IP limiter skips this prefix.
try {
  app.use('/api/public/dashboards', require('./routes/dashboardPublicRoutes'));
} catch (e) {
  console.error('[boot] Client Dashboard public routes failed to load:', e && e.message);
}

// Internal API for the Go writing-engine (CFS reads, plan writes, skills
// bridge). Gated by internalAuth middleware — NOT user-facing.
app.use('/api/internal/cfs', internalCfsRoutes);
app.use('/api/internal/skills', require('./routes/internalSkillsRoutes'));

// Dev-only routes (never in production, file may not exist)
if (process.env.NODE_ENV !== 'production') {
  try { app.use(require('./routes/devRoutes')); } catch { /* dev routes are optional */ }
}

// Scheduled scan: check daily at 3:00 AM for trackers due for scan.
// NOTE: the schedule is daily in both dev and prod. _devTimeScale (see
// aiTrackerController.js) only accelerates per-prompt frequency math —
// it does NOT change how often this cron fires. To test the scan loop
// in dev, manually invoke executeScan or change cronSchedule below.
const cron = require('node-cron');
const AiTracker = require('./models/AiTracker');
const { executeScan } = require('./controllers/aiTrackerController');
const { resumeQueuedCrawls: resumeQueuedSitemapCrawls, sweepStaleCrawls: sweepStaleSitemapCrawls, runScheduledCrawls: runScheduledSitemapCrawls } = require('./services/sitemapCrawlerService');
const tierServiceForCron = require('./services/tierService'); // monthly credit grants below

const cronSchedule = '0 3 * * *'; // Daily at 3 AM
console.log(`[cron] scheduled tasks: daily at 3 AM`);

// F4-26: separate "DB unreachable" from "handler bug". The prior single
// counter incremented on ANY thrown error and muted logs after 4 — masking
// real handler bugs for days. Now:
//  - cronDbFailures: only DB-query failures (drives circuit-breaker)
//  - handler errors are surfaced unconditionally (loud, not muted)
let cronDbFailures = 0;
let cronNextRetryAt = 0; // ms timestamp; deterministic backoff, not Math.random

cron.schedule(cronSchedule, async () => {
  // Circuit breaker: skip ticks deterministically when DB has been failing.
  // Backoff: 2^N minutes, capped at 30. Reset on first successful query.
  if (cronDbFailures > 0 && Date.now() < cronNextRetryAt) {
    return; // not time to retry yet
  }

  try {
    // Recover scans stuck in 'scanning' for 30+ min (e.g. after internet drop)
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
    const recovered = await AiTracker.updateMany(
      { scanStatus: { $in: ['scanning', 'pending'] }, updatedAt: { $lt: thirtyMinAgo } },
      { $set: { scanStatus: 'failed', scanError: 'Scan timed out (recovered by cron)' } }
    );
    if (recovered.modifiedCount > 0) {
      console.log(`[cron] recovered ${recovered.modifiedCount} stuck scan(s)`);
    }

    // F4-13: refund orphan pending CreditTransactions (>30 min old). Catches
    // crashes that the startup sweep missed (e.g., scan completed but settle
    // never marked the tx). Wrapped in its own try so cred-system issues
    // don't break the tracker scheduler. Sweep lives in creditService
    // (single-sourced + tested, Phase 3).
    try {
      await require('./services/aiRunLedger').recoverHolds();
    } catch (e) {
      console.error('[cron] AI run hold recovery failed:', e.message);
    }
    try {
      const creditServiceCron = require('./services/creditService');
      await creditServiceCron.sweepOrphanedPendingCredits({ logPrefix: '[cron]' });
    } catch (e) {
      console.error('[cron] orphan credit sweep failed:', e.message);
    }
    // Pricing launch (T5): the AI Tracker cost guard reads the last days of
    // scheduled refresh costs once a day, before this tick's scans start.
    // Idempotent on every replica; evaluate() never throws.
    try {
      await require('./services/trackerCostGuard').evaluate();
    } catch (e) {
      console.error('[cron] tracker cost guard failed:', e.message);
    }

    // The due-tracker query is the DB-health signal. Failures here drive the
    // circuit breaker. Everything else (handler errors) is logged unconditionally.
    let dueTrackers;
    try {
      dueTrackers = await AiTracker.find({
        scanStatus: { $in: ['ready', 'failed'] },
        nextScanAt: { $lte: new Date() },
      });

      // DB query succeeded — reset circuit breaker
      if (cronDbFailures > 0) {
        console.log(`[cron] DB connection recovered after ${cronDbFailures} failure(s)`);
        cronDbFailures = 0;
        cronNextRetryAt = 0;
      }
    } catch (dbErr) {
      cronDbFailures++;
      // Deterministic exponential backoff: next retry in 2^(N-1) minutes,
      // capped at 30 min. (Was: Math.random() skip with no log after 4.)
      const backoffMin = Math.min(Math.pow(2, cronDbFailures - 1), 30);
      cronNextRetryAt = Date.now() + backoffMin * 60 * 1000;
      // Log every DB failure but throttle the visible severity. Operators
      // who care can grep '[cron] DB' for the full picture.
      if (cronDbFailures <= 3) {
        console.error(`[cron] DB query failed (${cronDbFailures}):`, dbErr.message);
      } else if (cronDbFailures === 4) {
        console.error(`[cron] DB sustained failure (${cronDbFailures}); next retry in ${backoffMin}min`);
      } else if (cronDbFailures % 10 === 0) {
        // Periodic reminder for prolonged outages
        console.error(`[cron] DB still failing (${cronDbFailures}); next retry in ${backoffMin}min`);
      }
      return;
    }

    console.log(`[cron] tick — ${dueTrackers.length} tracker(s) due`);
    if (dueTrackers.length === 0) return;
    console.log(`[cron] Found ${dueTrackers.length} tracker(s) due for scan`);

    // px/SPEC.md T1 safety net: clamp each due org's active-prompt pool once
    // before its scans (missed webhook, admin edit, restore). Never throws.
    await require('./services/trackerPromptCapacity').reconcileForTrackers(dueTrackers, { reason: 'cron' });
    // Tracker review: the reconcile above may resume plan-paused prompts or
    // restore Daily cadences on monitors that were not due yet, and kicks
    // them (nextScanAt = now). Pick those up in this tick instead of the next
    // day's.
    try {
      const kickedNow = await AiTracker.find({
        _id: { $nin: dueTrackers.map((t) => t._id) },
        scanStatus: { $in: ['ready', 'failed'] },
        nextScanAt: { $lte: new Date() },
      });
      if (kickedNow.length) {
        console.log(`[cron] ${kickedNow.length} tracker(s) became due in the reconcile`);
        dueTrackers = dueTrackers.concat(kickedNow);
      }
    } catch (e) {
      console.error('[cron] re-query after the reconcile failed:', e.message);
    }

    await Promise.allSettled(dueTrackers.map(async (tracker) => {
      try {
        // Wave 1 (§4c-1): explicit trigger. D1: Workspace.userId is only the
        // creator, never an authority, so a scheduled scan has no user
        // (null). executeScan resolves the org from the workspace for credits
        // and picks recipients through workspaceRecipients.
        await executeScan(tracker._id, null, { trigger: 'cron' });
      } catch (err) {
        // Per-tracker handler errors are NEVER muted — that's the F4-26 fix.
        // A handler bug would have hidden for days under the old shared
        // counter; now it's loud every tick.
        console.error(`[cron] scan failed for tracker ${tracker._id}:`, err.message, err.stack);
      }
    }));
  } catch (err) {
    // Anything that escapes the inner try (e.g., a programmer bug in this
    // file). Never mute these — operator needs to see them.
    console.error('[cron] unexpected handler error:', err.message, err.stack);
  }
// 03:00 UTC, pinned like the other daily jobs. Without a timezone node-cron
// fires at 03:00 in the server's local zone, so the scan hour moved with
// the host's TZ setting.
}, { timezone: 'Etc/UTC' });

// ─── Stranded analysis sweep (every minute) ────────────────────────────────
// AI Search audit A5/A16: a live analysis run writes a heartbeat every 30 s.
// A pending/analyzing row whose heartbeat is older than 3 minutes belongs to
// a run that died with its process (a deploy that overlapped the old
// instance, a crash, a failed final write): it is failed with a free retry,
// its credit reservation refunded, and the writer notified. Without this a
// stranded row 409'd every start route until the next boot.
let analysisSweepRunning = false;
cron.schedule('* * * * *', async () => {
  if (analysisSweepRunning || require('mongoose').connection.readyState !== 1) return;
  analysisSweepRunning = true;
  try {
    const { sweepStrandedAnalyses } = require('./controllers/analysisController');
    const n = await sweepStrandedAnalyses();
    if (n > 0) console.log(`[cron] recovered ${n} stranded analysis/analyses`);
  } catch (e) {
    console.error('[cron] stranded analysis sweep failed:', e.message);
  } finally {
    analysisSweepRunning = false;
  }
});

// AI Search Clusters (kc/SPEC.md D3): a live run beats a heartbeat every 15 s.
// A queued/running run silent for 2 minutes died with its process: it is
// failed as INTERRUPTED and its credit hold refunded (once), so the workspace
// can start the next run. Same reentrancy flag as the analysis sweep.
let aiSearchClusterSweepRunning = false;
cron.schedule('* * * * *', async () => {
  if (aiSearchClusterSweepRunning || require('mongoose').connection.readyState !== 1) return;
  aiSearchClusterSweepRunning = true;
  try {
    const { sweepStaleAiSearchClusterRuns } = require('./services/aiSearchClusters/runner');
    const n = await sweepStaleAiSearchClusterRuns();
    if (n > 0) console.log(`[cron] failed ${n} interrupted AI Search cluster run(s)`);
  } catch (e) {
    console.error('[cron] AI Search clusters sweep failed:', e.message);
  } finally {
    aiSearchClusterSweepRunning = false;
  }
});

// ─── AI Audits (aud/SPEC.md): queue, funding, side effects (every minute) ───
// Each step is guarded and isolated in services/visibilityAudit/jobs. Never
// throws. VISIBILITY_AUDIT_ENABLED=off stops new claims; waiting audits wait.
cron.schedule('* * * * *', () => require('./services/visibilityAudit/jobs').minute());
// Retention (D14), daily at 04:35 UTC, after the other privacy cleanups.
cron.schedule('35 4 * * *', () => require('./services/visibilityAudit/jobs').daily(), { timezone: 'Etc/UTC' });

// ─── Pricing launch A3: keyword-volume cache sync (every 2 minutes) ─────────
// Keeps the SEO engine's DataForSEO volume cache in Mongo (KeywordVolume) and
// pushes it back after an engine restart, so a deploy no longer re-bills every
// keyword. Kill switch: VOLUME_CACHE_SYNC=off. See services/volumeCacheSync.
cron.schedule('*/2 * * * *', async () => {
  if (require('mongoose').connection.readyState !== 1) return;
  await require('./services/volumeCacheSync').syncOnce(); // never throws
});

// ─── Newsletter send worker (every minute) ───────────────────────────────────
// Starts due scheduled campaigns and sends the next batch of queued
// recipients, throttled by NewsletterSettings.sendRatePerMinute. "Send now"
// also kicks a tick in-process so the first batch does not wait for the minute.
let newsletterTickRunning = false;
cron.schedule('* * * * *', async () => {
  if (newsletterTickRunning || require('mongoose').connection.readyState !== 1) return;
  newsletterTickRunning = true;
  try {
    // Automations first: they queue rows on their step campaigns, which the
    // sender then delivers within the same throttle budget.
    try {
      const a = await require('./services/newsletter/automationService').tick();
      if (a && a.queued > 0) console.log(`[cron] newsletter automations: queued ${a.queued}`);
    } catch (e) {
      console.error('[cron] newsletter automation tick failed:', e.message);
    }
    const r = await require('./services/newsletter/sender').tick();
    if (r && r.sent > 0) console.log(`[cron] newsletter: sent ${r.sent}, failed ${r.failed || 0}`);
  } catch (e) {
    console.error('[cron] newsletter tick failed:', e.message);
  } finally {
    newsletterTickRunning = false;
  }
});

// ─── Sitemap crawls: stopped-crawl sweep + queue safety net (every minute) ──
// A crawl that stops beating for 5 minutes (crashed or redeployed instance,
// or past its 2 h run limit) becomes 'error' with backoff, and an org queue
// stalled behind it starts its next crawl.
let sitemapSweepRunning = false;
cron.schedule('* * * * *', async () => {
  if (sitemapSweepRunning || require('mongoose').connection.readyState !== 1) return;
  sitemapSweepRunning = true;
  try {
    await sweepStaleSitemapCrawls();
  } catch (e) {
    console.error('[cron] sitemap crawl sweep failed:', e.message);
  } finally {
    sitemapSweepRunning = false;
  }
});

// ─── Sitemap crawl scheduler (daily at 03:00; nextCrawlAt snaps to it) ──────
cron.schedule(cronSchedule, async () => {
  try {
    // S6 safety net: an org whose queue stalled (e.g. its running crawl was
    // recovered above) starts its oldest queued crawl.
    await resumeQueuedSitemapCrawls();
    // Every due sitemap joins its org's queue (stored in MongoDB, so a deploy
    // mid-run loses nothing: the boot sweep resumes it), one crawl per org at
    // a time, orgs side by side. The queue re-checks schedule and due time.
    await runScheduledSitemapCrawls();
  } catch (err) {
    console.error('[cron] sitemap scheduler error:', err.message);
  }
});

// ─── GSC site-stats sweep (daily, drives period-scoped report rows) ─────────
// Phase 2 (client reports): pre-sweep, gscService.refreshSiteStats ran ONLY
// on user-triggered Sites-page visits — a workspace nobody opened all month
// reached the monthly report cron with stale snapshotStats and no
// GscPeriodStat row for the closing month. Due-ness uses the site's sync
// frequency capped by the org's CURRENT plan (SPEC decisions 11 and 17);
// locked, over-limit, disconnected, needs-reconnect and storage-off sites are
// skipped, at most 4 run at once, and failures are counted separately.
const gscServiceForCron = require('./services/gscService');
cron.schedule(cronSchedule, async () => {
  try {
    const result = (await gscServiceForCron.sweepDueSiteStats()) || {};
    if (result.due > 0 || result.failed > 0) {
      console.log(
        `[cron] gsc stats sweep: refreshed ${result.refreshed || 0}/${result.due || 0} due site(s), ` +
        `failed ${result.failed || 0}, skipped ${result.skipped || 0}`
      );
    }
  } catch (err) {
    console.error('[cron] gsc stats sweep error:', err.message);
  }
});

// S13 (decision 23 revised): white-label tickets nobody claimed within 10
// minutes are discarded every 10 minutes, revoking the grant only when no
// org's connection uses the same Google account. Cheap when the hop is off
// (no rows).
cron.schedule('*/10 * * * *', async () => {
  try {
    const n = await sitesController.discardExpiredPendingGrants();
    if (n > 0) console.log(`[cron] gsc: discarded ${n} unclaimed white-label grant(s)`);
  } catch (err) {
    console.error('[cron] gsc pending grant cleanup error:', err.message);
  }
});

// ─── SERP drift sweep (Rec 10) — weekly, Monday 04:00 ───────────────────────
// Near-$0 dynamism: one Serper /api/discover query per eligible content (paid
// orgs, analyzed >21d ago, active <90d, not already flagged; capped batch).
// Flags drifted SERPs for USER-triggered (quota-gated, Rec 5) re-analysis —
// this cron NEVER runs the LLM pipeline. Cost ≈ batchSize × (1 Serper query
// PER targetKeyword, up to 5) — volume enrichment is skipped (skip_volumes).
// Kill-switch: DRIFT_SWEEP_ENABLED=false. Offset to 04:00 Monday to stay
// clear of the 03:00 dailies. Per-doc failures are counted inside the sweep;
// this wrapper only catches programmer errors (loud, never muted).
const { runDriftSweep } = require('./services/driftService');
if (process.env.DRIFT_SWEEP_ENABLED !== 'false') {
  cron.schedule('0 4 * * 1', async () => {
    try {
      await runDriftSweep({ batchSize: 50 });
    } catch (err) {
      console.error('[drift] sweep failed:', err.message, err.stack);
    }
  });
  console.log('[cron] drift sweep scheduled: Mondays 04:00');
} else {
  console.log('[cron] drift sweep disabled (DRIFT_SWEEP_ENABLED=false)');
}

// ─── Outcome snapshots (Rec 14) — weekly, Monday 04:30 ──────────────────────
// Records score/GSC-position/clicks/AI-visibility per analyzed content so the
// editor's Results panel and monthly reports can show before/after deltas.
// $0 external cost: GSC API is free (cached), rest is Mongo. Offset 30min
// after the drift sweep. Kill-switch: OUTCOME_SWEEP_ENABLED=false.
const { runOutcomeSweep } = require('./services/outcomeService');
if (process.env.OUTCOME_SWEEP_ENABLED !== 'false') {
  cron.schedule('30 4 * * 1', async () => {
    try {
      await runOutcomeSweep({ batchSize: 100 });
    } catch (err) {
      console.error('[outcome] sweep failed:', err.message, err.stack);
    }
  });
  console.log('[cron] outcome sweep scheduled: Mondays 04:30');
} else {
  console.log('[cron] outcome sweep disabled (OUTCOME_SWEEP_ENABLED=false)');
}

// ─── Tenant domain + sender domain re-check (daily, 03:00 UTC) ──────────────
// domainService.recheckDomains (D23/D24/DOM-7): purges pending claims older
// than 14 days, retries failed Cloudflare deletes, advances pending_ssl,
// demotes a live domain only after 3 consecutive failed daily checks,
// recovers failed domains, and emails the org owner on demotion/recovery.
// emailIdentityService.recheckEmailDomains (C4): re-checks verified sender
// domains. Both are compare-and-set safe when instances overlap during a
// deploy. Each runs in its own try so one cannot starve the other
// (services/tenantDailyJobs.js).
const tenantDailyJobs = require('./services/tenantDailyJobs');
let domainRecheckRunning = false;
cron.schedule(cronSchedule, async () => {
  if (domainRecheckRunning || require('mongoose').connection.readyState !== 1) return;
  domainRecheckRunning = true;
  try {
    await tenantDailyJobs.runDomainRechecks();
  } finally {
    domainRecheckRunning = false;
  }
}, { timezone: 'Etc/UTC' });

// ─── Monthly report email (Report Builder v2) — hourly tick ─────────────────
// Replaces the 1st-of-month 03:30 job. Every hour at :20 UTC (after the
// 03:00 sweeps), monthlyReportService.tick() prepares each paid workspace's
// report the day before its send day (default the 4th at 13:00 UTC, so the
// Search Console month is complete), emails the agency a review digest,
// then sends on the day. Hourly gives catch-up after downtime. Every step is
// a compare-and-set on ReportDelivery, so two instances overlapping during a
// deploy never send twice; the flag below only stops one instance from
// stacking its own ticks.
// timezone MUST be UTC: the period and send-time math is UTC.
const monthlyReportServiceForCron = require('./services/monthlyReportService');
let reportEmailTickRunning = false;
cron.schedule('20 * * * *', async () => {
  if (reportEmailTickRunning || require('mongoose').connection.readyState !== 1) return;
  reportEmailTickRunning = true;
  try {
    const r = await monthlyReportServiceForCron.tick({ now: new Date() });
    const busy = r.created + r.legacy + r.prepared + r.digests + r.emailed + r.emailFailures + r.expired + r.failures;
    if (busy > 0) {
      console.log(
        `[cron] report email (${r.period}): ${r.created} created, ${r.legacy} already sent, ` +
          `${r.prepared} prepared (${r.readyForReview} to review), ${r.digests} digest(s), ` +
          `${r.emailed} email(s) sent, ${r.emailFailures} failed, ${r.uncertain} uncertain, ` +
          `${r.blocked} held for approval, ${r.expired} expired, ${r.failures} failure(s)`
      );
    }
  } catch (err) {
    console.error('[cron] report email tick error:', err.message);
  } finally {
    reportEmailTickRunning = false;
  }
}, { timezone: 'Etc/UTC' });

// ─── Client Dashboard e-mails: hourly tick ──────────────────────────────────
// At :25, after the report e-mails. Two servers at once never send twice
// (services/dashboards/mail/tick.js). The flag only keeps one server from
// starting a second run while the first one is still at work.
const dashboardMailForCron = require('./services/dashboards/mail/tick');
let dashboardMailRunning = false;
cron.schedule('25 * * * *', async () => {
  if (dashboardMailRunning || require('mongoose').connection.readyState !== 1) return;
  dashboardMailRunning = true;
  try {
    const r = await dashboardMailForCron.tick({ now: new Date() });
    if (Object.values(r).some((n) => n > 0)) console.log('[cron] dashboard e-mails:', JSON.stringify(r));
  } catch (err) {
    console.error('[cron] dashboard e-mail tick error:', err.message);
  } finally {
    dashboardMailRunning = false;
  }
}, { timezone: 'Etc/UTC' });

// ─── Phase 7: monthly subscription credit grant (daily, idempotent) ─────────
// Grants each active paid org its monthly allocation with one-month rollover.
// grantMonthlyCreditsIfDue keys on the calendar month (UTC), so running DAILY is
// safe — it's a no-op once the month is granted and self-heals a missed day.
// This is what makes a YEARLY plan still receive credits every month: Stripe
// fires an invoice only once a year, so the renewal webhook alone would starve
// months 2–12. Monthly plans are granted by whichever fires first (webhook or
// this cron); the other no-ops. Daily at 04:00 UTC.
const SubscriptionForCredits = require('./models/Subscription');
const creditServiceForGrants = require('./services/creditService');
cron.schedule('0 4 * * *', async () => {
  try {
    const subs = await SubscriptionForCredits.find({
      status: { $in: ['active', 'trialing'] },
      planId: { $ne: 'free' },
      organizationId: { $ne: null },
    }).select('organizationId').lean();
    if (subs.length === 0) return;

    let granted = 0;
    for (const s of subs) {
      try {
        const { config } = await tierServiceForCron.getOrgTierConfig(s.organizationId);
        if (!config?.creditsPerMonth) continue;
        // Re-verify the sub is STILL active immediately before granting: the list
        // above is a snapshot, and a cancellation mid-loop resets creditPeriodKey
        // (for same-month resubscribe), which would otherwise let a stale entry
        // re-grant a just-canceled org. Fresh indexed read → the window shrinks to
        // ~nothing.
        const stillActive = await SubscriptionForCredits.exists({
          organizationId: s.organizationId,
          status: { $in: ['active', 'trialing'] },
          planId: { $ne: 'free' },
        });
        if (!stillActive) continue;
        const r = await creditServiceForGrants.grantMonthlyCreditsIfDue(s.organizationId, config.creditsPerMonth);
        if (r.granted) granted++;
      } catch (err) {
        console.error(`[cron] monthly credit grant failed org=${s.organizationId}:`, err.message);
      }
    }
    if (granted > 0) console.log(`[cron] monthly credits: granted ${granted}/${subs.length} paid org(s)`);
  } catch (err) {
    console.error('[cron] monthly credit grant scheduler error:', err.message);
  }
}, { timezone: 'Etc/UTC' });

// ─── Phase 18 (DARK): tenant lifecycle, daily at 03:15 UTC ──────────────────
// 1. reconcileMismatched (LIFE-5): re-run reconcile for orgs whose lifecycle
//    may disagree with their entitlement (a lost reconcile, an admin plan
//    change). Runs BEFORE the suspension sweep on purpose.
// 2. runDueSuspensions: suspend agency orgs whose 30-day grace has elapsed.
// 3. runPrePurgeNotices (LIFE-12): warn owners before the retention purge.
// Each step self-gates on saasMode (notices also on dataErasure), so this is
// a silent no-op until Phase 18 launches. Each runs in its own try.
let lifecycleDailyRunning = false;
cron.schedule('15 3 * * *', async () => {
  if (lifecycleDailyRunning) return;
  lifecycleDailyRunning = true;
  try {
    await tenantDailyJobs.runLifecycleDaily();
  } finally {
    lifecycleDailyRunning = false;
  }
}, { timezone: 'Etc/UTC' });

// ─── Phase 18C (DARK): retention purge — permanently erase the client workspaces
// of suspended agency orgs whose 90-day retention (purgeAt) has elapsed.
// runDuePurges() self-gates on the dataErasure flag, so this is a silent no-op
// until Phase 18C launches. Daily at 03:45 UTC (after the suspension sweep).
const deletionServiceForCron = require('./services/deletionService');
cron.schedule('45 3 * * *', async () => {
  try {
    const result = await deletionServiceForCron.runDuePurges();
    if (result.due > 0) {
      console.log(`[cron] retention purge: purged ${result.purged}/${result.due} suspended org(s) past retention`);
    }
  } catch (err) {
    console.error('[cron] retention purge scheduler error:', err.message);
  }
}, { timezone: 'Etc/UTC' });

// ─── Threads P5: nightly prune of archived conversations past retention
// (default 90d, THREAD_ARCHIVE_RETENTION_DAYS). Children-first — a TTL index
// on the thread could not cascade to its messages. Self-gates on the
// aiThreads flag. 04:10 UTC, after the retention purge.
const threadServiceForCron = require('./services/threadService');
cron.schedule('10 4 * * *', async () => {
  try {
    const r = await threadServiceForCron.pruneArchivedThreads();
    if (r.due > 0) {
      console.log(`[cron] thread prune: ${r.threads} thread(s) + ${r.messages} message(s) past retention removed`);
    }
  } catch (err) {
    console.error('[cron] thread prune scheduler error:', err.message);
  }
}, { timezone: 'Etc/UTC' });

// ─── Privacy retention: repeat-signup signals on deleted accounts ───────────
// The Privacy page promises that a deleted account's email HMAC and signup
// device id (P17, services/freeBundle.js) are kept 12 months, then removed.
// One idempotent updateMany (accountDeletion.purgeExpiredDeletedAccountSignals),
// so every replica may run it. 04:25 UTC, after the thread prune.
cron.schedule('25 4 * * *', async () => {
  if (require('mongoose').connection.readyState !== 1) return;
  try {
    const r = await require('./services/accountDeletion').purgeExpiredDeletedAccountSignals();
    if (r.purged > 0) {
      console.log(`[cron] deleted-account signals: removed from ${r.purged} account(s) deleted on or before ${r.cutoff.toISOString()}`);
    }
  } catch (err) {
    console.error('[cron] deleted-account signal cleanup failed:', err.message);
  }
}, { timezone: 'Etc/UTC' });

// ─── Wave 0 (§3.6): nightly observation rollups ────────────────────────────
// ObservationEvent TTLs at 90d and AuditLog at 180d; per-day aggregates
// (event × org × workspace) are folded into the no-TTL ObservationDailyRollup
// BEFORE the raw rows expire — retention/cohort history is unrecoverable once
// they do. Re-rolls the last 3 complete UTC days each run (idempotent upserts)
// so late-arriving unload beacons are absorbed without double counting.
// 03:40 UTC: inside the existing overnight cron band, colliding with nothing.
const observationRollupForCron = require('./services/observationRollupService');
cron.schedule('40 3 * * *', async () => {
  try {
    const r = await observationRollupForCron.runDailyRollup({ days: 3 });
    console.log(
      `[cron] observe rollup COMPLETE: ${r.rows} row(s) across ${r.days} day(s)` +
      ` · user activity: ${r.userRows} row(s) across ${r.userDays} day(s)`
    );
  } catch (err) {
    console.error('[cron] observe rollup error:', err.message);
  }
}, { timezone: 'Etc/UTC' });

// ─── Phase 18D (DARK): hourly restore sweeps —
//  (1) resumeStuckRestores: finish restores stranded in 'restoring' by a crash
//      (not flag-gated: none can exist unless saasMode was live, and darking the
//      flag must not strand them);
//  (2) restoreEntitledSuspended: restore suspended orgs that re-subscribed while
//      mid-'suspending'/'purging' (reconcile has no transient-state branch, so
//      that wakeup would otherwise be lost until the next billing webhook).
// Both are no-ops while saasMode has never been live. Hourly at :20.
const restoreServiceForCron = require('./services/restoreService');
cron.schedule('20 * * * *', async () => {
  try {
    const result = await restoreServiceForCron.resumeStuckRestores();
    if (result.stuck > 0) {
      console.log(`[cron] restore resume: resumed ${result.resumed}/${result.stuck} stranded 'restoring' org(s)`);
    }
    const swept = await restoreServiceForCron.restoreEntitledSuspended();
    if (swept.restored > 0) {
      console.log(`[cron] restore sweep: restored ${swept.restored}/${swept.checked} re-entitled suspended org(s)`);
    }
  } catch (err) {
    console.error('[cron] restore resume scheduler error:', err.message);
  }
}, { timezone: 'Etc/UTC' });

// ─── AI Visits: IP ranges and the orphan sweep (daily, 02:10 UTC) ──────────
// Re-fetches every file in catalog.IP_SOURCES (https only, 10 s, 2 MB); a
// file that fails keeps its last good copy (aiv/SPEC.md D8). Every replica
// refreshes its own in-memory copy; the stored rows are idempotent upserts.
// AI_VISITS_IP_REFRESH=off makes it a no-op (refreshAll checks it).
let aiVisitsIpRefreshRunning = false;
cron.schedule('10 2 * * *', async () => {
  if (aiVisitsIpRefreshRunning || require('mongoose').connection.readyState !== 1) return;
  aiVisitsIpRefreshRunning = true;
  try {
    const r = await require('./services/aiVisits/ipRanges').refreshAll();
    if (r && r.failed > 0) {
      console.log(`[cron] AI Visits IP ranges: ${r.ok}/${r.total} refreshed, kept the last good copy of ${r.failures.map((f) => f.id).join(', ')}`);
    }
  } catch (e) {
    console.error('[cron] AI Visits IP range refresh failed:', e.message);
  }
  // Tracked sites whose workspace is gone (a failed purge): delete them and their rows.
  try {
    const s = await require('./services/aiVisits/sites').sweepOrphanSites();
    if (s.sites > 0) console.log(`[cron] AI Visits: removed ${s.sites} site(s) of deleted workspaces (${s.days} day rows, ${s.pages} page rows)`);
  } catch (e) {
    console.error('[cron] AI Visits orphan sweep failed:', e.message);
  } finally {
    aiVisitsIpRefreshRunning = false;
  }
}, { timezone: 'Etc/UTC' });

// ─── Our own usage statistics, UTC ─────────────────────────────────────────
// Every write is $min, $max or $set of a value that was just counted, so every
// replica may run these. They check the database, the kill switch and whether
// a job still runs, and never throw (services/insights/jobs).
cron.schedule('50 * * * *', () => require('./services/insights/jobs').hourly(), { timezone: 'Etc/UTC' });
cron.schedule('55 3 * * *', () => require('./services/insights/jobs').nightly(), { timezone: 'Etc/UTC' });

// QA R9 item 2: every 15 minutes, the backend and SEO engine AI key checks
// feed the ops alerts (services/opsAlertChecks), so a broken key alerts the
// team without anyone reading /health.
require('./services/opsAlertChecks').scheduleOpsChecks(cron);

// ─── Publish (pub/SPEC.md D14 to D17), all UTC ───────────────────────────────
// Every replica runs these; safety comes from the database (fenced job
// claims, one running job per site, one health check per connection and
// round, compare-and-set sync writes, atomic health flips). Kill switches:
// PUBLISH_JOBS_ENABLED=false stops the background work that calls customer
// sites: the queue (sends, scheduled go-lives, retries wait), the connection
// health checks and the remote status sync. Connect, Test connection,
// destination lists and Refresh still call sites, and new sends still queue.
// PUBLISH_MONITOR_ENABLED=false stops the provider monitor crons ("Run checks
// now" still works).
if (process.env.PUBLISH_JOBS_ENABLED !== 'false') {
  // Queue tick every minute: stale runs swept, due jobs (scheduled go-lives,
  // retries after back-off) run. jobQueue.tick runs one pass at a time.
  cron.schedule('* * * * *', async () => {
    if (require('mongoose').connection.readyState !== 1) return;
    try {
      await require('./services/publish/jobQueue').tick();
    } catch (e) {
      console.error('[cron] publish queue tick failed:', e.message);
    }
  }, { timezone: 'Etc/UTC' });

  // Connection health every 6 hours (D15).
  let publishHealthRunning = false;
  cron.schedule('17 */6 * * *', async () => {
    if (publishHealthRunning || require('mongoose').connection.readyState !== 1) return;
    publishHealthRunning = true;
    try {
      const r = await require('./services/publish/healthService').runHealthChecks({ limit: 500 });
      if (r.checked > 0) console.log(`[cron] publish health: ${r.checked} checked, ${r.failed} failing`);
    } catch (e) {
      console.error('[cron] publish health checks failed:', e.message);
    } finally {
      publishHealthRunning = false;
    }
  }, { timezone: 'Etc/UTC' });

  // Remote status sync daily (D16): drafts a client published in their CMS
  // get their live URL recorded.
  let publishSyncRunning = false;
  cron.schedule('50 4 * * *', async () => {
    if (publishSyncRunning || require('mongoose').connection.readyState !== 1) return;
    publishSyncRunning = true;
    try {
      const r = await require('./services/publish/healthService').syncRemoteStatuses({ limit: 1000 });
      if (r.checked > 0) console.log(`[cron] publish sync: ${r.checked} checked, ${r.live} now live, ${r.missing} missing`);
    } catch (e) {
      console.error('[cron] publish remote status sync failed:', e.message);
    } finally {
      publishSyncRunning = false;
    }
  }, { timezone: 'Etc/UTC' });
} else {
  console.log('[cron] publish queue, health checks and remote sync disabled (PUBLISH_JOBS_ENABLED=false)');
}

if (process.env.PUBLISH_MONITOR_ENABLED !== 'false') {
  // The monitor's error as a short line without secrets (never throws).
  const publishMonitorError = (e) => {
    try {
      return require('./services/publish/errors').scrubSecrets(String((e && e.message) || e)).slice(0, 300);
    } catch {
      return 'unknown error';
    }
  };
  // Provider monitor daily at 05:10 (D17). Loaded per run, so a missing or
  // broken monitor module only logs.
  cron.schedule('10 5 * * *', async () => {
    if (require('mongoose').connection.readyState !== 1) return;
    try {
      await require('./services/publish/monitor/monitorService').runAll();
    } catch (e) {
      console.error('[cron] publish provider monitor failed:', publishMonitorError(e));
    }
  }, { timezone: 'Etc/UTC' });
  // Status pages and connections that broke together, every 10 minutes
  // (monitorService QUICK_SCHEDULE, runQuickChecks): the customer incident
  // banner shows and clears within minutes. Replica safe (a provider checked
  // by another replica in the last 5 minutes is skipped). Loaded per run too.
  cron.schedule('*/10 * * * *', async () => {
    if (require('mongoose').connection.readyState !== 1) return;
    try {
      await require('./services/publish/monitor/monitorService').runQuickChecks();
    } catch (e) {
      console.error('[cron] publish provider quick checks failed:', publishMonitorError(e));
    }
  }, { timezone: 'Etc/UTC' });
} else {
  console.log('[cron] publish provider monitor disabled (PUBLISH_MONITOR_ENABLED=false)');
}

// Health check. DB drives the status code (liveness). E8: the writing-engine is
// probed too, but NON-FATALLY — its reachability is reported for observability
// and never flips the backend's own health (the engine has its own liveness).
app.get('/health', async (req, res) => {
  const db = checkConnectionHealth();
  const engine = await require('./services/writingEngine').checkEngineHealth();
  res.status(db.isConnected ? 200 : 503).json({
    status: db.isConnected ? 'ok' : 'error',
    database: db.state,
    // Boolean only — /health is public and must not leak the cluster host;
    // the host itself is in the boot log line "MongoDB connected: …".
    expectedHostMatch: db.expectedHostMatch,
    engine,
    // QA N5/B34: credential/config PRESENCE, booleans only (never values).
    config: require('./config/configStatus').configStatus(),
    // QA B35: credential VALIDITY, reported separately from presence. A
    // cached verdict (ok | invalid | limit_reached | unreachable | unchecked |
    // missing) from a free background probe; reading it never calls the
    // provider inline.
    credentials: require('./services/credentialProbe').credentialStatus(),
    uptime: Math.floor(process.uptime()),
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ status: 'error', message: 'Route not found' });
});

// A body that cannot be read (broken JSON, over its limit): its message quotes
// the body, so it must not reach the log below.
app.use(require('./middleware/bodyErrors'));

// Error handler
// Express recognises an error handler by its four parameters, so _next stays.
app.use((err, req, res, _next) => {
  // Mongoose error normalization — convert framework errors that escape
  // per-controller try/catch into clean 4xx responses with stable codes.
  // Eliminates the "leaky generic 500" pattern across all controllers.
  const mongoose = require('mongoose');

  if (err instanceof mongoose.Error.ValidationError) {
    return res.status(400).json({
      status: 'error',
      code: 'VALIDATION_ERROR',
      message: err.message,
    });
  }
  if (err instanceof mongoose.Error.CastError) {
    return res.status(400).json({
      status: 'error',
      code: 'INVALID_ID',
      message: `Invalid ${err.path || 'id'} format`,
    });
  }
  // MongoServerError 11000 = duplicate key (unique index violation)
  if (err && err.code === 11000) {
    return res.status(409).json({
      status: 'error',
      code: 'DUPLICATE_KEY',
      message: 'Resource already exists',
    });
  }

  console.error('Error:', err.message);
  res.status(err.status || 500).json({
    status: 'error',
    message: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
  });
});

// Start server
const PORT = process.env.PORT || 4001;
const server = app.listen(PORT, () => {
  console.log(`SupaRank server running on port ${PORT}`);
});
// The website asks again within seconds. Node closes a quiet connection after 5
// seconds, and each new one costs extra trips. headersTimeout has to be longer.
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 66 * 1000;

// Graceful shutdown
const cleanup = async () => {
  console.log('Shutting down...');
  server.close();
  require('./services/siteIcons').work.stop();
  // Usage statistics: the first write starts now, not awaited. The host may end
  // us before the steps below are done. The second one is below.
  require('./services/insights/jobs').stop({ timeoutMs: 5000 });
  // AI Audits first: nothing more is claimed here, and the audits running in
  // this process go back in the queue with their saved answers (at most 5 s,
  // never throws). Awaited below, before the database closes.
  const auditsReleased = require('./services/visibilityAudit/jobs').shutdown({ timeoutMs: 5000 });
  // Publish provider signals are buffered in memory (written once a minute):
  // write what is left while the database is still open. Never throws.
  try {
    await require('./services/publish/signals').flush({ force: true });
  } catch (e) {
    console.error('[shutdown] publish signals flush failed:', e && e.message);
  }
  // AI Search Clusters runs in flight here would freeze until another
  // instance's sweep: fail them now as INTERRUPTED and refund them (at most
  // 5 s, never throws).
  try {
    await require('./services/aiSearchClusters/runner').abortInFlight({ timeoutMs: 5000 });
  } catch (e) {
    console.error('[shutdown] AI Search Clusters abort failed:', e && e.message);
  }
  // AI Visits counts are buffered in memory (flushed every 15 s): write what
  // is left (best effort, at most 5 s). stop() never rejects.
  try {
    await require('./services/aiVisits/aggregator').stop({ timeoutMs: 5000 });
  } catch (e) {
    console.error('[shutdown] AI Visits flush failed:', e && e.message);
  }
  // Usage statistics: what came in since the first write above, at most 5 s.
  // stop() never rejects.
  try {
    await require('./services/insights/jobs').stop({ timeoutMs: 5000 });
  } catch (e) {
    console.error('[shutdown] usage statistics flush failed:', e && e.message);
  }
  await auditsReleased;
  const mongoose = require('mongoose');
  await mongoose.connection.close();
  process.exit(0);
};

process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);

module.exports = app;
