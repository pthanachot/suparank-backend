'use strict';

/**
 * AI Audits: every number, list and switch of the feature in one place
 * (aud/SPEC.md sections 2, 3 and 5).
 *
 * Constants are decisions of the spec. Env readers are read per call, so an
 * owner switch works after a restart without a code change, and tests can set
 * them. Junk in an env value means the default, never "no limit".
 */

const OFF_VALUES = new Set(['off', 'false', '0', 'no']);
const ON_VALUES = new Set(['on', 'true', '1', 'yes']);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// ─── Names used outside this folder ─────────────────────────────────────────
/** Feature flag key, credit action and credit ledger feature. */
const FEATURE_KEY = 'visibilityAudit';
/** AiCostLedger action of every vendor call of an audit (ctx.ledgerAction). */
const LEDGER_ACTION = 'visibility_audit';
/** Counter on UsageTracker / UserUsageTracker and its TierConfig fields. */
const COUNTER_KEY = 'visibilityAuditsRun';
const LIMIT_KEY = 'maxVisibilityAuditsPerMonth';
const LIMIT_TYPE_KEY = 'visibilityAuditLimitType';

// ─── The scan (D3, D5, D6) ──────────────────────────────────────────────────
/**
 * Engines in job and display order. `from`: 'app' = what a person sees in the
 * app or on Google, 'api' = the vendor's own API. `questions`: how many of the
 * 8 questions this engine is asked (Claude costs three times the others).
 */
const ENGINES = Object.freeze([
  Object.freeze({ id: 'chatgpt', label: 'ChatGPT', from: 'app', questions: 8 }),
  Object.freeze({ id: 'gemini', label: 'Gemini', from: 'app', questions: 8 }),
  Object.freeze({ id: 'ai_overview', label: 'Google AI Overviews', from: 'app', questions: 8 }),
  Object.freeze({ id: 'perplexity', label: 'Perplexity', from: 'api', questions: 8 }),
  Object.freeze({ id: 'claude', label: 'Claude', from: 'api', questions: 4 }),
]);
const ENGINE_IDS = Object.freeze(ENGINES.map((e) => e.id));

const QUESTION_COUNT = 8;
/** Below these two there is a report but no score (variant not_enough). */
const MIN_MEASURED = 24;
const MIN_ENGINES = 3;
/** Below these two there is no report at all (TOO_FEW_ANSWERS). A report without a score is free. */
const MIN_REPORT_MEASURED = 8;
const MIN_REPORT_ENGINES = 2;

/** What a report promises before it starts, in minutes. */
const PROMISED_MINUTES = 3;

/** One finished business + service + area is reused for this long (D9). */
const REUSE_WINDOW_MS = 24 * HOUR;

// ─── Money (D1) ─────────────────────────────────────────────────────────────
/** Credits for one audit over the plan's allowance: the price table's number. */
const CREDITS_PER_AUDIT = require('../../config/creditCosts').CREDIT_COSTS.visibilityAudit.credits;
const BATCH_MAX = 25;

// ─── Public page protection (D7) and email caps (D10) ───────────────────────
const PUBLIC_LIMITS = Object.freeze({
  startsPerIpPerOrgPerDay: 5,
  startsPerIpPerDay: 15,
  startsPerEmailPerOrgPerDay: 3,
  challengeTtlMs: 10 * MINUTE,
  /** Least time between the challenge and the submit. */
  minFillMs: 2 * SECOND,
  /** The same form again this soon from the same address is the same person. */
  sameSenderMs: MINUTE,
  /** New leads without an audit the agency is told about per day. More are saved, without a notice. */
  waitingNoticesPerOrgPerDay: 20,
});
/**
 * Audits a signed-in person may start per UTC day, counted per Free owner or per
 * paid organization. A paid plan gets twice its month, and never less than
 * `paidLeast` (one full list of 25 and a few more).
 */
const OWN_STARTS_PER_DAY = Object.freeze({ free: 3, paidLeast: 30, noLimit: 300 });
/** What one audit costs us, for the budget check before it has cost anything. */
const EST_AUDIT_USD = 0.25;
/** One agency may use this share of a daily platform cap. */
const ORG_SHARE = 0.1;
const AGENCY_LEAD_EMAILS_PER_DAY = 20;
/** Reports mailed to one address for one agency in 24 hours, each for another website. */
const PROSPECT_EMAILS_PER_DAY = 3;

// ─── Retention (D14) ────────────────────────────────────────────────────────
const LEAD_RETENTION_MONTHS = 24;
const ANSWER_RETENTION_MONTHS = 12;

/** Page addresses nobody can take: our own paths and names that mislead. */
const RESERVED_SLUGS = Object.freeze(['r', 'embed', 'stop', 'new', 'api', 'admin', 'app', 'audit', 'audits', 'www']);

// ─── Directories ────────────────────────────────────────────────────────────
/**
 * Sites that LIST businesses. AI answers name them all the time ("check Yelp
 * and Angi"), so they are never a rival: `names` goes into the tracker's
 * ignoreNames and isExcluded, `hosts` marks a source row as a directory.
 * Names are compared without case, spaces and punctuation, as whole names.
 */
const LOCAL_DIRECTORIES = Object.freeze({
  names: Object.freeze([
    // General, maps and social
    'Yelp', 'Google', 'Google Maps', 'Google Business Profile', 'Google My Business', 'Google Reviews', 'Google Search',
    'Bing', 'Bing Places', 'Bing Maps', 'Apple Maps', 'Facebook', 'Facebook Marketplace', 'Instagram', 'LinkedIn', 'TikTok', 'X', 'Twitter',
    'YouTube', 'Pinterest', 'Reddit', 'Quora', 'Wikipedia', 'Nextdoor', 'Foursquare', 'Craigslist',
    'Yellow Pages', 'The Yellow Pages', 'YellowPages', 'YP', 'YP.com', 'Superpages', 'Manta', 'MapQuest', 'Citysearch', 'Hotfrog', 'Cylex', 'Brownbook', 'Local.com', 'Chamber of Commerce',
    'BBB', 'Better Business Bureau', 'Trustpilot', 'Sitejabber', 'Consumer Reports', 'Consumer Affairs', 'ConsumerAffairs',
    'Expertise', 'Expertise.com', 'ThreeBestRated', 'Three Best Rated', 'Birdeye', 'Angi Leads',
    // Home services
    'Angi', "Angie's List", 'HomeAdvisor', 'Home Advisor', 'Thumbtack', 'Houzz', 'Porch', 'Networx', 'BuildZoom', 'HomeGuide', 'Fixr', 'TaskRabbit', 'Bark', 'Bark.com', 'CraftJack', 'Modernize', 'EnergySage', 'SolarReviews',
    'Checkatrade', 'TrustATrader', 'Trust a Trader', 'Rated People', 'MyBuilder', 'Yell', 'Yell.com', 'Which? Trusted Traders', 'Which Trusted Traders', 'TrustMark', 'FreeIndex', 'Thomson Local', 'Scoot',
    'hipages', 'Oneflare', 'ServiceSeeking', 'True Local', 'TrueLocal', 'Word of Mouth', 'Airtasker', 'ProductReview', 'ProductReview.com.au',
    'HomeStars', 'TrustedPros', 'Jiffy on Demand', 'RenoAssistance', 'YellowPages.ca',
    'MyHammer', 'Check24', 'Das Telefonbuch', 'Gelbe Seiten', 'Das Oertliche', '11880', 'ProvenExpert',
    'Pages Jaunes', 'PagesJaunes', 'Paginas Amarillas', 'PagineGialle', 'Pagine Gialle', 'Werkspot', 'Habitissimo',
    'Justdial', 'Sulekha', 'IndiaMART', 'Urban Company', 'UrbanClap', 'Wongnai', 'Carousell', 'Gumtree',
    // Health
    'Healthgrades', 'Zocdoc', 'WebMD', 'Vitals', 'Vitals.com', 'RateMDs', 'CareDash', 'Psychology Today', 'GoodTherapy', 'Doctolib', 'Doctoralia', 'Jameda', 'Practo', 'WhatClinic', 'Opencare', 'RealSelf', 'Castle Connolly', 'Top Doctors', 'Doctify', 'HealthEngine', 'HotDoc', 'Care.com', 'Caring.com', 'A Place for Mom',
    // Law and money
    'Avvo', 'FindLaw', 'Justia', 'Martindale', 'Martindale-Hubbard', 'Martindale Hubbard', 'Lawyers.com', 'Super Lawyers', 'SuperLawyers', 'Best Lawyers', 'Chambers and Partners', 'Legal 500', 'The Legal 500', 'LawInfo', 'Nolo', 'LegalMatch', 'UpCounsel', 'ReviewSolicitors', 'The Law Society', 'Unbiased', 'VouchedFor', 'SmartAsset', 'NerdWallet', 'Bankrate', 'WalletHub',
    // Food, travel, events
    'TripAdvisor', 'Trip Advisor', 'OpenTable', 'Resy', 'TheFork', 'The Fork', 'Zomato', 'The Infatuation', 'Eater', 'Time Out', 'Michelin Guide', 'The Michelin Guide', 'DoorDash', 'Uber Eats', 'Grubhub', 'Deliveroo', 'Just Eat', 'Menulog',
    'Booking.com', 'Expedia', 'Hotels.com', 'Kayak', 'Airbnb', 'Vrbo', 'Agoda', 'GetYourGuide', 'Viator', 'Klook',
    'WeddingWire', 'The Knot', 'Hitched', 'Zola', 'Eventbrite', 'Peerspace', 'GigSalad', 'The Bash',
    // Beauty, fitness, pets
    'Booksy', 'Fresha', 'StyleSeat', 'Vagaro', 'Treatwell', 'Mindbody', 'ClassPass', 'Groupon', 'Rover', 'Wag',
    // Property and cars
    'Zillow', 'Realtor.com', 'Redfin', 'Trulia', 'Homes.com', 'Apartments.com', 'HomeLight', 'Rightmove', 'Zoopla', 'OnTheMarket', 'realestate.com.au', 'Domain.com.au', 'RateMyAgent', 'Realtor.ca',
    'Cars.com', 'CarGurus', 'Autotrader', 'Auto Trader', 'Edmunds', 'Kelley Blue Book', 'KBB', 'RepairPal', 'CarTalk', 'WhoCanFixMyCar', 'CARFAX', 'DealerRater',
    // Agencies and software
    'Clutch', 'Clutch.co', 'UpCity', 'DesignRush', 'GoodFirms', 'Sortlist', 'The Manifest', 'Agency Spotter', 'G2', 'Capterra', 'GetApp', 'Software Advice', 'TrustRadius', 'Product Hunt', 'Upwork', 'Fiverr', 'Glassdoor', 'Indeed', 'Crunchbase',
  ]),
  hosts: Object.freeze([
    'yelp.com', 'yelp.co.uk', 'yelp.ca', 'yelp.com.au', 'google.com', 'maps.google.com', 'business.google.com', 'maps.apple.com', 'bing.com',
    'facebook.com', 'instagram.com', 'linkedin.com', 'tiktok.com', 'x.com', 'twitter.com', 'youtube.com', 'pinterest.com', 'reddit.com', 'quora.com', 'wikipedia.org',
    'nextdoor.com', 'nextdoor.co.uk', 'foursquare.com', 'craigslist.org', 'yellowpages.com', 'yellowpages.ca', 'yellowpages.com.au', 'yp.com', 'superpages.com', 'manta.com', 'mapquest.com', 'citysearch.com', 'hotfrog.com', 'cylex.us.com', 'brownbook.net', 'local.com', 'chamberofcommerce.com',
    'bbb.org', 'trustpilot.com', 'sitejabber.com', 'consumerreports.org', 'consumeraffairs.com', 'expertise.com', 'threebestrated.com', 'threebestrated.co.uk', 'threebestrated.ca', 'threebestrated.com.au', 'birdeye.com',
    'angi.com', 'angieslist.com', 'homeadvisor.com', 'thumbtack.com', 'houzz.com', 'houzz.co.uk', 'porch.com', 'networx.com', 'buildzoom.com', 'homeguide.com', 'fixr.com', 'taskrabbit.com', 'bark.com', 'craftjack.com', 'modernize.com', 'energysage.com', 'solarreviews.com',
    'checkatrade.com', 'trustatrader.com', 'ratedpeople.com', 'mybuilder.com', 'yell.com', 'trustedtraders.which.co.uk', 'trustmark.org.uk', 'freeindex.co.uk', 'thomsonlocal.com', 'scoot.co.uk',
    'hipages.com.au', 'oneflare.com.au', 'serviceseeking.com.au', 'truelocal.com.au', 'wordofmouth.com.au', 'airtasker.com', 'productreview.com.au',
    'homestars.com', 'trustedpros.ca', 'jiffyondemand.com', 'renoassistance.ca',
    'my-hammer.de', 'check24.de', 'dastelefonbuch.de', 'gelbeseiten.de', 'dasoertliche.de', '11880.com', 'provenexpert.com',
    'pagesjaunes.fr', 'paginasamarillas.es', 'paginegialle.it', 'werkspot.nl', 'habitissimo.es',
    'justdial.com', 'sulekha.com', 'indiamart.com', 'urbancompany.com', 'wongnai.com', 'carousell.sg', 'gumtree.com', 'gumtree.com.au',
    'healthgrades.com', 'zocdoc.com', 'webmd.com', 'vitals.com', 'ratemds.com', 'psychologytoday.com', 'goodtherapy.org', 'doctolib.fr', 'doctolib.de', 'doctoralia.es', 'jameda.de', 'practo.com', 'whatclinic.com', 'opencare.com', 'realself.com', 'castleconnolly.com', 'topdoctors.co.uk', 'doctify.com', 'healthengine.com.au', 'hotdoc.com.au', 'care.com', 'caring.com', 'aplaceformom.com',
    'avvo.com', 'findlaw.com', 'justia.com', 'martindale.com', 'lawyers.com', 'superlawyers.com', 'bestlawyers.com', 'chambers.com', 'legal500.com', 'lawinfo.com', 'nolo.com', 'legalmatch.com', 'upcounsel.com', 'reviewsolicitors.co.uk', 'lawsociety.org.uk', 'unbiased.co.uk', 'vouchedfor.co.uk', 'smartasset.com', 'nerdwallet.com', 'bankrate.com', 'wallethub.com',
    'tripadvisor.com', 'tripadvisor.co.uk', 'tripadvisor.ca', 'tripadvisor.com.au', 'opentable.com', 'opentable.co.uk', 'resy.com', 'thefork.com', 'zomato.com', 'theinfatuation.com', 'eater.com', 'timeout.com', 'guide.michelin.com', 'doordash.com', 'ubereats.com', 'grubhub.com', 'deliveroo.co.uk', 'just-eat.co.uk', 'menulog.com.au',
    'booking.com', 'expedia.com', 'hotels.com', 'kayak.com', 'airbnb.com', 'vrbo.com', 'agoda.com', 'getyourguide.com', 'viator.com', 'klook.com',
    'weddingwire.com', 'theknot.com', 'hitched.co.uk', 'zola.com', 'eventbrite.com', 'peerspace.com', 'gigsalad.com', 'thebash.com',
    'booksy.com', 'fresha.com', 'styleseat.com', 'vagaro.com', 'treatwell.co.uk', 'mindbodyonline.com', 'classpass.com', 'groupon.com', 'rover.com', 'wagwalking.com',
    'zillow.com', 'realtor.com', 'redfin.com', 'trulia.com', 'homes.com', 'apartments.com', 'homelight.com', 'rightmove.co.uk', 'zoopla.co.uk', 'onthemarket.com', 'realestate.com.au', 'domain.com.au', 'ratemyagent.com.au', 'ratemyagent.com', 'realtor.ca',
    'cars.com', 'cargurus.com', 'autotrader.com', 'autotrader.co.uk', 'edmunds.com', 'kbb.com', 'repairpal.com', 'cartalk.com', 'whocanfixmycar.com', 'carfax.com', 'dealerrater.com',
    'clutch.co', 'upcity.com', 'designrush.com', 'goodfirms.co', 'sortlist.com', 'themanifest.com', 'agencyspotter.com', 'g2.com', 'capterra.com', 'getapp.com', 'softwareadvice.com', 'trustradius.com', 'producthunt.com', 'upwork.com', 'fiverr.com', 'glassdoor.com', 'indeed.com', 'crunchbase.com',
  ]),
});

const nameKey = (v) => String(v || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const DIRECTORY_NAME_KEYS = new Set(LOCAL_DIRECTORIES.names.map(nameKey));
const DIRECTORY_HOSTS = new Set(LOCAL_DIRECTORIES.hosts);

/** Is this business name really a directory? Whole name, any case or spacing. */
function isDirectoryName(name) {
  const key = nameKey(name);
  return key !== '' && DIRECTORY_NAME_KEYS.has(key);
}

/** Is this host (or a parent of it) a directory? "m.yelp.com" is. */
function isDirectoryHost(host) {
  let h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  while (h.includes('.')) {
    if (DIRECTORY_HOSTS.has(h)) return true;
    h = h.slice(h.indexOf('.') + 1);
  }
  return false;
}

// ─── Env readers ────────────────────────────────────────────────────────────
function envSwitch(name, defaultOn) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (OFF_VALUES.has(raw)) return false;
  if (ON_VALUES.has(raw)) return true;
  return defaultOn;
}

/** A number of at least `min` from env, else the default (junk and negatives too). */
function envNumber(name, fallback, { min = 0, max = Infinity, integer = true } = {}) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, integer ? Math.floor(n) : n);
}

/** Owner switch. Off: nothing starts, waiting and queued audits stay. */
const enabled = () => envSwitch('VISIBILITY_AUDIT_ENABLED', true);
/** Audits started by visitors, whole platform, per UTC day. 0 stops them. */
const maxPublicRunsPerDay = () => envNumber('VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY', 300);
/** Vendor cost of LEDGER_ACTION per UTC day over which visitors' audits wait. */
const dailyBudgetUsd = () => envNumber('VISIBILITY_AUDIT_DAILY_BUDGET_USD', 60, { integer: false });
/** Ask the paid API when an app engine returned nothing at all (D6). */
const apiFallback = () => envSwitch('VISIBILITY_AUDIT_API_FALLBACK', false);

/** Audits running at once in this process. */
const concurrentAudits = () => envNumber('VISIBILITY_AUDIT_CONCURRENCY', 3, { min: 1, max: 20 });
/** Audits of one organization running at once, so a batch never blocks others. */
const auditsPerOrg = () => envNumber('VISIBILITY_AUDIT_PER_ORG', 2, { min: 1, max: 20 });
/** Vendor calls in flight at once inside one audit. */
const callSlots = () => envNumber('VISIBILITY_AUDIT_CALL_SLOTS', 12, { min: 1, max: 40 });
/** Longest wait for one answer. */
const callTimeoutMs = () => envNumber('VISIBILITY_AUDIT_CALL_TIMEOUT_MS', 100 * SECOND, { min: 5 * SECOND, max: 5 * MINUTE });
/** The whole ask stage: past it no new call starts. */
const askBudgetMs = () => envNumber('VISIBILITY_AUDIT_ASK_BUDGET_MS', 4 * MINUTE, { min: 30 * SECOND, max: 8 * MINUTE });

/** Job timings (maps/job-model.md 9.7). Not switches: they fit together. */
const JOB = Object.freeze({
  heartbeatMs: 15 * SECOND,
  staleMs: 2 * MINUTE,
  maxRunMs: 10 * MINUTE,
  maxAttempts: 3,
  /** Older than this since it was first due: failed, never tried again. */
  maxAgeMs: 60 * MINUTE,
});

// ─── Derived from plan and server ───────────────────────────────────────────
/**
 * What a plan may do with the feature (D1, D11). `config` is the effective
 * tier config of tierService.getOrgTierConfig.
 * @returns {{ tier: string, name: string, publicPage: boolean, branding: 'platform'|'report'|'full', dailyCap: number }}
 *   dailyCap: what counts while the agency has not chosen a number itself
 */
function planOf({ tier, config } = {}) {
  const custom = (config && config.custom) || {};
  const full = custom.whiteLabel === true;
  const report = full || custom.brandedReports === true;
  return {
    tier: tier || 'free',
    name: (config && config.displayName) || 'Free',
    publicPage: report,
    branding: full ? 'full' : (report ? 'report' : 'platform'),
    dailyCap: defaultDailyCap({ config }),
  };
}

/** ENGINES this server can ask now (keys and switches), in order. Never throws. */
function availableEngines() {
  const { engineAvailable } = require('../aiSearchClusters/evidence');
  return ENGINES.filter((e) => engineAvailable(e.id));
}

/** False when the owner switch is off or the engines that can answer are too few for a score. */
function available() {
  if (!enabled()) return false;
  const engines = availableEngines();
  return engines.length >= MIN_ENGINES && engines.reduce((n, e) => n + e.questions, 0) >= MIN_MEASURED;
}

/**
 * Visitors' audits per day while the agency has not chosen a number: about a
 * tenth of its month, at least 3 (Pro 3, Agency 10, a trial 3).
 * @param {{ config?: object }} plan the answer of tierService.getOrgTierConfig
 */
function defaultDailyCap({ config } = {}) {
  const limit = config ? config[LIMIT_KEY] : 0;
  if (limit === null) return 10;
  return Math.min(200, Math.max(3, Math.ceil((Number(limit) || 0) / 10)));
}

/** The daily cap that counts: the agency's own number, but never more than its share of the platform. */
function dailyCapOf(page, plan) {
  const own = (page && page.publicDailyCap) || defaultDailyCap(plan);
  return Math.min(own, Math.max(1, Math.floor(maxPublicRunsPerDay() * ORG_SHARE)));
}

module.exports = {
  FEATURE_KEY,
  LEDGER_ACTION,
  COUNTER_KEY,
  LIMIT_KEY,
  LIMIT_TYPE_KEY,
  ENGINES,
  ENGINE_IDS,
  QUESTION_COUNT,
  MIN_MEASURED,
  MIN_ENGINES,
  MIN_REPORT_MEASURED,
  MIN_REPORT_ENGINES,
  PROMISED_MINUTES,
  REUSE_WINDOW_MS,
  CREDITS_PER_AUDIT,
  BATCH_MAX,
  PUBLIC_LIMITS,
  OWN_STARTS_PER_DAY,
  EST_AUDIT_USD,
  AGENCY_LEAD_EMAILS_PER_DAY,
  PROSPECT_EMAILS_PER_DAY,
  LEAD_RETENTION_MONTHS,
  ANSWER_RETENTION_MONTHS,
  RESERVED_SLUGS,
  LOCAL_DIRECTORIES,
  isDirectoryName,
  isDirectoryHost,
  enabled,
  maxPublicRunsPerDay,
  dailyBudgetUsd,
  apiFallback,
  concurrentAudits,
  auditsPerOrg,
  callSlots,
  callTimeoutMs,
  askBudgetMs,
  JOB,
  planOf,
  availableEngines,
  available,
  defaultDailyCap,
  dailyCapOf,
};
