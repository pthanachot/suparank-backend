/**
 * AI Visits: the bot catalog (aiv/SPEC.md section 3).
 *
 * The ONE list of the AI crawlers, fetchers and agents AI Visits counts: who
 * runs them, what they are for, how to recognise them in a User-Agent, which
 * published IP range files prove a hit is genuine, and their robots.txt
 * token. The ingest (classifyUserAgent), the edge snippets and the WordPress
 * plugin (trackerTokens, GET /patterns), the workspace API and the frontend
 * (publicCatalog) all read it from here.
 *
 * Rules:
 *  - ids are lower case [a-z0-9-] only: they are Mongo keys in the day docs
 *    (bots.<id>.n), so never a dot or a "$".
 *  - tokens are lower-case literal substrings of the User-Agent. Matching is
 *    "longest token first" (one combined regex, alternatives sorted by length),
 *    so diffbot-user wins over diffbot on the same UA.
 *  - Googlebot, Bingbot, facebookexternalhit, OAI-AdsBot, TikTokSpider and
 *    Devin are left out on purpose (normal search crawlers, link previews, ad
 *    checks, or tokens too generic to match safely).
 *  - The SEO engine's CDN probe sends exactly PROBE_UA: it is dropped. The
 *    install check sends a UA containing "AIVisitsCheck": recorded as a check,
 *    never counted as a visit.
 *
 * Sources: research map "bots" and "sample UAs" (checked 2026-12-16).
 * Bump CATALOG_VERSION whenever a token changes, so the plugin's daily
 * GET /patterns refresh picks the new list up.
 */

const { AI_ASSISTANTS, matchSource } = require('../aiReferrers');

const CATALOG_VERSION = '2026-12-16.1';

/** The SEO engine's own CDN probe (never counted). Compared exactly, trimmed. */
const PROBE_UA = 'GPTBot/1.0 (+https://openai.com/gptbot)';
/** Lower-case marker in the install check's User-Agent. */
const CHECK_TOKEN = 'aivisitscheck';
/** utm_source the install check puts on the visitor tag test link. */
const CHECK_UTM = 'aiv-check';

const PURPOSES = Object.freeze([
  Object.freeze({ id: 'user', label: 'Live answers', description: "An AI assistant opened the page to answer a person's question." }),
  Object.freeze({ id: 'search', label: 'AI search', description: 'Builds the search index that AI answers cite.' }),
  Object.freeze({ id: 'agent', label: 'AI agents', description: 'Agents and AI browsers that act for a person.' }),
  Object.freeze({ id: 'training', label: 'Training', description: 'Collects pages to train AI models.' }),
]);

// [id, label, logo, color, assistant]
const COMPANY_ROWS = [
  ['openai', 'OpenAI', '/logos/chatgpt.svg', '#10A37F', 'chatgpt'],
  ['anthropic', 'Anthropic', '/logos/claude.svg', '#D97706', 'claude'],
  ['perplexity', 'Perplexity', '/logos/perplexity.svg', '#0891B2', 'perplexity'],
  ['google', 'Google', '/logos/gemini.svg', '#4285F4', 'gemini'],
  ['meta', 'Meta', null, '#DB2777', 'metaai'],
  ['apple', 'Apple', null, '#6B7280', null],
  ['amazon', 'Amazon', null, '#F59E0B', null],
  ['bytedance', 'ByteDance', null, '#111827', null],
  ['commoncrawl', 'Common Crawl', null, '#475569', null],
  ['duckduckgo', 'DuckDuckGo', null, '#DE5833', null],
  ['mistral', 'Mistral', null, '#EA580C', 'mistral'],
  ['cohere', 'Cohere', null, '#39594D', null],
  ['xai', 'xAI', null, '#111827', 'grok'],
  ['deepseek', 'DeepSeek', null, '#1E3A8A', 'deepseek'],
  ['youcom', 'You.com', null, '#6366F1', 'youcom'],
  ['moonshot', 'Moonshot AI', null, '#0EA5E9', null],
  ['huawei', 'Huawei', null, '#CF0A2C', null],
  ['exa', 'Exa', null, '#1F40FF', null],
  ['parallel', 'Parallel', null, '#7C3AED', null],
  ['diffbot', 'Diffbot', null, '#0F766E', null],
  ['ai2', 'Ai2', null, '#F472B6', null],
  ['webz', 'Webz.io', null, '#64748B', null],
  ['timpi', 'Timpi', null, '#22C55E', null],
  ['kagi', 'Kagi', null, '#FFB319', null],
  ['andi', 'Andi', null, '#8B5CF6', null],
  ['phind', 'Phind', null, '#0F766E', 'phind'],
  ['firecrawl', 'Firecrawl', null, '#F97316', null],
  ['tavily', 'Tavily', null, '#2563EB', null],
  ['linkup', 'Linkup', null, '#0EA5E9', null],
  ['alibaba', 'Alibaba', null, '#FF6A00', null],
  ['yandex', 'Yandex', null, '#FC3F1D', null],
  ['cloudflare', 'Cloudflare', null, '#F38020', null],
  ['manus', 'Manus', null, '#111827', null],
  ['other', 'Other', null, '#6B7280', null],
];

const COMPANIES = Object.freeze(COMPANY_ROWS.map(([id, label, logo, color, assistant]) => Object.freeze({ id, label, logo, color, assistant })));

/** Operator IP range files (id -> https URL). AiVisitIpRange._id is the id. */
const IP_SOURCES = Object.freeze({
  'openai-gptbot': 'https://openai.com/gptbot.json',
  'openai-searchbot': 'https://openai.com/searchbot.json',
  'openai-chatgpt-user': 'https://openai.com/chatgpt-user.json',
  anthropic: 'https://claude.com/crawling/bots.json',
  'perplexity-bot': 'https://www.perplexity.ai/perplexitybot.json',
  'perplexity-user': 'https://www.perplexity.ai/perplexity-user.json',
  'google-common': 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json',
  'google-user-agents': 'https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json',
  'google-user-fetchers': 'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers.json',
  'google-user-fetchers-google': 'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers-google.json',
  apple: 'https://search.developer.apple.com/applebot.json',
  'amazon-bot': 'https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json',
  'amazon-search': 'https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json',
  'amazon-user': 'https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json',
  commoncrawl: 'https://index.commoncrawl.org/ccbot.json',
  'duckduckgo-assist': 'https://duckduckgo.com/duckassistbot.json',
  'mistral-user': 'https://mistral.ai/mistralai-user-ips.json',
  'mistral-index': 'https://mistral.ai/mistralai-index-ips.json',
  'kimi-bot': 'https://www.kimi.ai/policies/kimibot.json',
  'kimi-search': 'https://www.kimi.ai/policies/kimi-searchbot.json',
  'kimi-user': 'https://www.kimi.ai/policies/kimi-user.json',
  'parallel-shapbot': 'https://docs.parallel.ai/resources/shapbot.json',
});

const DOCS = {
  openai: 'https://developers.openai.com/api/docs/bots',
  anthropic: 'https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler',
  perplexity: 'https://docs.perplexity.ai/guides/bots',
  googleCommon: 'https://developers.google.com/crawling/docs/crawlers-fetchers/google-common-crawlers',
  meta: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers',
  amazon: 'https://developer.amazon.com/amazonbot',
  mistral: 'https://docs.mistral.ai/robots',
  kimi: 'https://www.kimi.ai/policies/kimi-crawlers',
  exa: 'https://crawler.exa.ai/',
  parallel: 'https://parallel.ai/parallel-web-systems-bots',
  diffbot: 'https://www.diffbot.com/docs/crawl/faq/robots-txt',
  aiRobots: 'https://github.com/ai-robots-txt/ai.robots.txt',
  knownAgents: (slug) => `https://knownagents.com/agents/${slug}`,
};

// [id, name, company, purpose, tokens, docs, ipSources, robotsToken, ignoresRobots]
// robotsToken null: no documented robots.txt user-agent for it (header-only
// agents, or the operator says robots.txt is not how to control it).
const BOT_ROWS = [
  // OpenAI
  ['gptbot', 'GPTBot', 'openai', 'training', ['gptbot'], DOCS.openai, ['openai-gptbot'], 'GPTBot', false],
  ['oai-searchbot', 'OAI-SearchBot', 'openai', 'search', ['oai-searchbot'], DOCS.openai, ['openai-searchbot'], 'OAI-SearchBot', false],
  ['chatgpt-user', 'ChatGPT-User', 'openai', 'user', ['chatgpt-user'], DOCS.openai, ['openai-chatgpt-user'], 'ChatGPT-User', true],
  // Also matched by the Signature-Agent header (https://chatgpt.com); its UA is a plain Chrome.
  ['chatgpt-agent', 'ChatGPT agent', 'openai', 'agent', ['chatgpt agent'], 'https://developers.openai.com/commerce/agent-access', [], null, false],
  // Anthropic (one shared IP file for all three documented bots)
  ['claudebot', 'ClaudeBot', 'anthropic', 'training', ['claudebot'], DOCS.anthropic, ['anthropic'], 'ClaudeBot', false],
  ['claude-searchbot', 'Claude-SearchBot', 'anthropic', 'search', ['claude-searchbot'], DOCS.anthropic, ['anthropic'], 'Claude-SearchBot', false],
  ['claude-user', 'Claude-User', 'anthropic', 'user', ['claude-user'], DOCS.anthropic, ['anthropic'], 'Claude-User', false],
  ['claude-agent', 'Claude-Agent', 'anthropic', 'agent', ['claude-agent'], 'https://support.claude.com/en/articles/18234133', [], null, false],
  ['anthropic-ai', 'anthropic-ai', 'anthropic', 'training', ['anthropic-ai'], DOCS.aiRobots, [], 'anthropic-ai', false],
  ['claude-web', 'Claude-Web', 'anthropic', 'training', ['claude-web'], DOCS.aiRobots, [], 'Claude-Web', false],
  // Perplexity
  ['perplexitybot', 'PerplexityBot', 'perplexity', 'search', ['perplexitybot'], DOCS.perplexity, ['perplexity-bot'], 'PerplexityBot', false],
  ['perplexity-user', 'Perplexity-User', 'perplexity', 'user', ['perplexity-user'], DOCS.perplexity, ['perplexity-user'], 'Perplexity-User', true],
  // Google (Googlebot is not tracked; Google-Extended is a robots-only row in the access audit)
  ['google-agent', 'Google-Agent', 'google', 'agent', ['google-agent'], 'https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent', ['google-user-agents'], 'Google-Agent', true],
  ['google-gemininotebook', 'Gemini Notebook', 'google', 'user', ['google-gemininotebook', 'google-notebooklm'], 'https://developers.google.com/crawling/docs/crawlers-fetchers/google-user-triggered-fetchers', ['google-user-fetchers', 'google-user-fetchers-google'], 'Google-GeminiNotebook', true],
  ['gemini-deep-research', 'Gemini Deep Research', 'google', 'user', ['gemini-deep-research'], DOCS.aiRobots, [], 'Gemini-Deep-Research', false],
  ['googleother', 'GoogleOther', 'google', 'training', ['googleother'], DOCS.googleCommon, ['google-common'], 'GoogleOther', false],
  ['google-cloudvertexbot', 'Google-CloudVertexBot', 'google', 'search', ['google-cloudvertexbot'], DOCS.googleCommon, ['google-common'], 'Google-CloudVertexBot', false],
  // Meta
  ['meta-externalagent', 'Meta-ExternalAgent', 'meta', 'training', ['meta-externalagent'], DOCS.meta, [], 'meta-externalagent', false],
  ['meta-externalfetcher', 'Meta-ExternalFetcher', 'meta', 'user', ['meta-externalfetcher'], DOCS.meta, [], 'meta-externalfetcher', true],
  ['meta-webindexer', 'Meta-WebIndexer', 'meta', 'search', ['meta-webindexer'], DOCS.meta, [], 'meta-webindexer', false],
  ['facebookbot', 'FacebookBot', 'meta', 'training', ['facebookbot'], 'https://developers.cloudflare.com/ai-crawl-control/reference/bots/', [], 'FacebookBot', false],
  // Apple
  ['applebot', 'Applebot', 'apple', 'search', ['applebot'], 'https://support.apple.com/en-us/119829', ['apple'], 'Applebot', false],
  // Amazon
  ['amazonbot', 'Amazonbot', 'amazon', 'training', ['amazonbot'], DOCS.amazon, ['amazon-bot'], 'Amazonbot', false],
  ['amzn-searchbot', 'Amzn-SearchBot', 'amazon', 'search', ['amzn-searchbot'], DOCS.amazon, ['amazon-search'], 'Amzn-SearchBot', false],
  ['amzn-user', 'Amzn-User', 'amazon', 'user', ['amzn-user'], DOCS.amazon, ['amazon-user'], 'Amzn-User', true],
  ['novaact', 'NovaAct', 'amazon', 'agent', ['novaact'], DOCS.aiRobots, [], 'NovaAct', false],
  ['amazonbuyforme', 'AmazonBuyForMe', 'amazon', 'agent', ['amazonbuyforme'], DOCS.aiRobots, [], 'AmazonBuyForMe', false],
  // ByteDance
  ['bytespider', 'Bytespider', 'bytedance', 'training', ['bytespider'], DOCS.knownAgents('bytespider'), [], 'Bytespider', false],
  ['doubaobot', 'DoubaoBot', 'bytedance', 'training', ['doubaobot'], DOCS.aiRobots, [], 'DoubaoBot', false],
  // Common Crawl
  ['ccbot', 'CCBot', 'commoncrawl', 'training', ['ccbot'], 'https://commoncrawl.org/ccbot', ['commoncrawl'], 'CCBot', false],
  // DuckDuckGo
  ['duckassistbot', 'DuckAssistBot', 'duckduckgo', 'user', ['duckassistbot'], 'https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot', ['duckduckgo-assist'], 'DuckAssistBot', false],
  // Mistral
  ['mistralai-user', 'MistralAI-User', 'mistral', 'user', ['mistralai-user'], DOCS.mistral, ['mistral-user'], 'MistralAI-User', true],
  ['mistralai-index', 'MistralAI-Index', 'mistral', 'search', ['mistralai-index'], DOCS.mistral, ['mistral-index'], 'MistralAI-Index', false],
  ['mistralai-training', 'MistralAI-Training', 'mistral', 'training', ['mistralai-training'], DOCS.mistral, [], 'MistralAI-Training', false],
  // Cohere
  ['cohere-ai', 'cohere-ai', 'cohere', 'user', ['cohere-ai'], 'https://docs.cohere.com/docs/cohere-web-crawlers', [], 'cohere-ai', false],
  ['cohere-training-data-crawler', 'cohere-training-data-crawler', 'cohere', 'training', ['cohere-training-data-crawler'], DOCS.aiRobots, [], 'cohere-training-data-crawler', false],
  // xAI
  ['xai-searchbot', 'xAI-SearchBot', 'xai', 'search', ['xai-searchbot'], DOCS.knownAgents('xai-searchbot'), [], 'xAI-SearchBot', false],
  ['grokbot', 'GrokBot', 'xai', 'training', ['grokbot'], DOCS.aiRobots, [], 'GrokBot', false],
  // DeepSeek
  ['deepseekbot', 'DeepSeekBot', 'deepseek', 'training', ['deepseekbot'], DOCS.knownAgents('deepseekbot'), [], 'DeepSeekBot', false],
  // You.com
  ['youbot', 'YouBot', 'youcom', 'search', ['youbot'], 'https://you.com/docs/youbot', [], 'YouBot', false],
  // Moonshot AI (Kimi)
  ['kimibot', 'KimiBot', 'moonshot', 'training', ['kimibot'], DOCS.kimi, ['kimi-bot'], 'KimiBot', false],
  ['kimi-searchbot', 'Kimi-SearchBot', 'moonshot', 'search', ['kimi-searchbot'], DOCS.kimi, ['kimi-search'], 'Kimi-SearchBot', false],
  ['kimi-user', 'Kimi-User', 'moonshot', 'user', ['kimi-user'], DOCS.kimi, ['kimi-user'], 'Kimi-User', true],
  // Huawei
  ['petalbot', 'PetalBot', 'huawei', 'search', ['petalbot'], DOCS.knownAgents('petalbot'), [], 'PetalBot', false],
  ['pangubot', 'PanguBot', 'huawei', 'training', ['pangubot'], DOCS.knownAgents('pangubot'), [], 'PanguBot', false],
  // Exa
  ['exasearchbot', 'ExaSearchBot', 'exa', 'search', ['exasearchbot'], DOCS.exa, [], 'ExaSearchBot', false],
  ['exauser', 'ExaUser', 'exa', 'user', ['exauser'], DOCS.exa, [], 'ExaUser', false],
  // Parallel
  ['shapbot', 'ShapBot', 'parallel', 'search', ['shapbot'], DOCS.parallel, ['parallel-shapbot'], 'ShapBot', false],
  ['shap-user', 'Shap-User', 'parallel', 'user', ['shap-user'], DOCS.parallel, [], null, false],
  // Diffbot
  ['diffbot-user', 'Diffbot-User', 'diffbot', 'user', ['diffbot-user'], DOCS.diffbot, [], 'Diffbot-User', false],
  ['diffbot', 'Diffbot', 'diffbot', 'search', ['diffbot'], DOCS.diffbot, [], 'Diffbot', false],
  // Ai2, Webz.io, Timpi
  ['ai2bot', 'AI2Bot', 'ai2', 'training', ['ai2bot'], 'https://allenai.org/crawler', [], 'AI2Bot', false],
  ['omgili', 'omgili', 'webz', 'training', ['omgili'], DOCS.knownAgents('omgili'), [], 'omgili', false],
  ['timpibot', 'Timpibot', 'timpi', 'training', ['timpibot'], DOCS.knownAgents('timpibot'), [], 'Timpibot', false],
  // Kagi, Andi, Phind
  ['kagibot', 'Kagibot', 'kagi', 'search', ['kagibot'], 'https://kagi.com/bot', [], 'Kagibot', false],
  ['kagi-fetcher', 'kagi-fetcher', 'kagi', 'user', ['kagi-fetcher'], DOCS.knownAgents('kagi-fetcher'), [], 'kagi-fetcher', false],
  ['andibot', 'Andibot', 'andi', 'user', ['andibot'], DOCS.aiRobots, [], 'Andibot', false],
  ['phindbot', 'PhindBot', 'phind', 'user', ['phindbot'], DOCS.aiRobots, [], 'PhindBot', false],
  // Agent and search APIs
  ['firecrawlagent', 'FirecrawlAgent', 'firecrawl', 'agent', ['firecrawlagent'], DOCS.knownAgents('firecrawlagent'), [], 'FirecrawlAgent', false],
  ['tavilybot', 'TavilyBot', 'tavily', 'search', ['tavilybot'], DOCS.aiRobots, [], 'TavilyBot', false],
  ['linkupbot', 'LinkupBot', 'linkup', 'search', ['linkupbot'], DOCS.aiRobots, [], 'LinkupBot', false],
  // Alibaba, Yandex
  ['qwenbot', 'QwenBot', 'alibaba', 'training', ['qwenbot'], DOCS.aiRobots, [], 'QwenBot', false],
  ['yandexadditional', 'YandexAdditional', 'yandex', 'training', ['yandexadditional'], DOCS.aiRobots, [], 'YandexAdditional', false],
  // Cloudflare Browser Rendering, Manus
  ['cloudflarebrowserrenderingcrawler', 'Cloudflare Browser Rendering', 'cloudflare', 'agent', ['cloudflarebrowserrenderingcrawler'], 'https://developers.cloudflare.com/browser-run/reference/robots-txt/', [], 'CloudflareBrowserRenderingCrawler', false],
  ['manus-user', 'Manus-User', 'manus', 'agent', ['manus-user'], DOCS.aiRobots, [], 'Manus-User', false],
  // Others
  ['imagesiftbot', 'ImagesiftBot', 'other', 'training', ['imagesiftbot'], DOCS.knownAgents('imagesiftbot'), [], 'ImagesiftBot', false],
  ['img2dataset', 'img2dataset', 'other', 'training', ['img2dataset'], 'https://github.com/rom1504/img2dataset', [], null, false],
];

const BOTS = Object.freeze(BOT_ROWS.map(([id, name, company, purpose, tokens, docs, ipSources, robotsToken, ignoresRobots]) => Object.freeze({
  id,
  name,
  company,
  purpose,
  tokens: Object.freeze(tokens.map((t) => t.toLowerCase())),
  docs: docs || null,
  ipSources: Object.freeze([...ipSources]),
  robotsToken: robotsToken || null,
  ignoresRobots: !!ignoresRobots,
})));

const BOT_INDEX = new Map(BOTS.map((b) => [b.id, b]));
const COMPANY_INDEX = new Map(COMPANIES.map((c) => [c.id, c]));

/** Assistant id -> company id (null for an assistant whose company we do not track, e.g. Copilot). */
const ASSISTANT_COMPANY = Object.freeze(Object.fromEntries(AI_ASSISTANTS.map((a) => {
  const company = COMPANIES.find((c) => c.assistant === a.id);
  return [a.id, company ? company.id : null];
})));

// ─── User-Agent classification ────────────────────────────────────────────

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TOKEN_TO_BOT = new Map();
for (const bot of BOTS) {
  for (const t of bot.tokens) TOKEN_TO_BOT.set(t, bot);
}
// Longest first: at any position the regex tries the longer tokens before
// their prefixes (diffbot-user before diffbot).
const SORTED_TOKENS = [...TOKEN_TO_BOT.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
const TOKEN_RE = new RegExp(SORTED_TOKENS.map(escapeRe).join('|'));

// The Signature-Agent header of ChatGPT agent (RFC 9421 Web Bot Auth), either
// the bare string form or a dictionary member: "https://chatgpt.com".
const CHATGPT_SIGNATURE_RE = /(?:^|[\s"'=,;(<])(?:https?:\/\/)?(?:[a-z0-9-]+\.)*chatgpt\.com(?=$|[\s"'/,;:)>])/i;

const MAX_UA_CHARS = 1024;
const UA_CACHE_MAX = 5000;

const NONE = Object.freeze({ kind: null });
const PROBE = Object.freeze({ kind: 'probe' });
const CHECK = Object.freeze({ kind: 'check' });
const BOT_RESULTS = new Map(BOTS.map((b) => [b.id, Object.freeze({ kind: 'bot', bot: b })]));

// ua -> result, least recently used evicted first (Map keeps insertion order).
const uaCache = new Map();

function classifyUncached(lower) {
  if (lower.includes(CHECK_TOKEN)) return CHECK;
  const m = TOKEN_RE.exec(lower);
  if (!m) return NONE;
  return BOT_RESULTS.get(TOKEN_TO_BOT.get(m[0]).id);
}

function isChatgptSignature(signatureAgent) {
  return typeof signatureAgent === 'string' && signatureAgent.length <= 512 && CHATGPT_SIGNATURE_RE.test(signatureAgent);
}

/**
 * What a request's User-Agent (and Signature-Agent header) is.
 * @param {string} ua
 * @param {string} [signatureAgent] the raw Signature-Agent header value
 * @returns {{ kind: 'bot'|'check'|'probe'|null, bot?: object }} shared, frozen objects
 */
function classifyUserAgent(ua, signatureAgent) {
  const trimmed = typeof ua === 'string' ? ua.trim() : '';
  if (trimmed === PROBE_UA) return PROBE;
  const key = trimmed.length > MAX_UA_CHARS ? trimmed.slice(0, MAX_UA_CHARS) : trimmed;
  let result = NONE;
  if (key) {
    result = uaCache.get(key);
    if (result !== undefined) {
      uaCache.delete(key);
      uaCache.set(key, result);
    } else {
      result = classifyUncached(key.toLowerCase());
      uaCache.set(key, result);
      if (uaCache.size > UA_CACHE_MAX) uaCache.delete(uaCache.keys().next().value);
    }
  }
  if (result.kind === null && isChatgptSignature(signatureAgent)) return BOT_RESULTS.get('chatgpt-agent');
  return result;
}

/**
 * Lower-case literal tokens the edge snippets and the WordPress plugin match
 * in the User-Agent (longest first), plus the install check marker. Anything
 * they forward is classified again here, so a broad token only costs a POST.
 */
function trackerTokens() {
  return [...SORTED_TOKENS, CHECK_TOKEN];
}

// ─── AI assistants (referred visits) ──────────────────────────────────────

const ASSISTANTS = new Map(AI_ASSISTANTS.map((a) => [a.id, Object.freeze({ id: a.id, label: a.label, company: ASSISTANT_COMPANY[a.id] || null })]));
const CHECK_ASSISTANT = Object.freeze({ id: 'check', label: 'Install check', company: null });

// utm_source words that name an assistant (read case-insensitively, as whole
// words: "chatgpt.com", "chatgpt", "openai", "le-chat-mistral").
const UTM_KEYWORDS = Object.freeze({
  chatgpt: 'chatgpt',
  openai: 'chatgpt',
  perplexity: 'perplexity',
  gemini: 'gemini',
  copilot: 'copilot',
  claude: 'claude',
  grok: 'grok',
  deepseek: 'deepseek',
  mistral: 'mistral',
});

/**
 * The AI assistant that referred a visit, from utm_source first, then the
 * referrer host (services/aiReferrers is the host list). utm_source
 * "aiv-check" is the install check: { id: 'check' }.
 * @returns {{ id: string, label: string, company: string|null }|null}
 */
function assistantFor({ refHost, utm } = {}) {
  const u = typeof utm === 'string' ? utm.trim().toLowerCase().slice(0, 200) : '';
  if (u) {
    if (u === CHECK_UTM) return CHECK_ASSISTANT;
    const byHost = matchSource(u);
    if (byHost) return ASSISTANTS.get(byHost.id) || null;
    for (const word of u.split(/[^a-z0-9]+/)) {
      const id = UTM_KEYWORDS[word];
      if (id && ASSISTANTS.has(id)) return ASSISTANTS.get(id);
    }
  }
  if (typeof refHost === 'string' && refHost.trim()) {
    const a = matchSource(refHost);
    if (a) return ASSISTANTS.get(a.id) || null;
  }
  return null;
}

/** Referrer hosts and domains of the AI assistants (lower case, deduped). */
function referrerHosts() {
  const out = new Set();
  for (const a of AI_ASSISTANTS) {
    for (const h of a.hosts) out.add(h.toLowerCase());
    for (const d of a.domains) out.add(d.toLowerCase());
  }
  return [...out];
}

// ─── lookups ──────────────────────────────────────────────────────────────

function botById(id) {
  return BOT_INDEX.get(id) || null;
}

function companyById(id) {
  return COMPANY_INDEX.get(id) || null;
}

function assistantLabel(id) {
  if (id === 'check') return CHECK_ASSISTANT.label;
  const a = ASSISTANTS.get(id);
  return a ? a.label : null;
}

/** The Catalog shape of the frontend (ai-visits/lib/types.ts). */
function publicCatalog() {
  return {
    version: CATALOG_VERSION,
    bots: BOTS.map((b) => ({
      id: b.id,
      name: b.name,
      company: b.company,
      purpose: b.purpose,
      docs: b.docs,
      verifiable: b.ipSources.length > 0,
      robotsToken: b.robotsToken,
    })),
    companies: COMPANIES.map((c) => ({ id: c.id, label: c.label, logo: c.logo, color: c.color, assistant: c.assistant })),
    assistants: [...ASSISTANTS.values()].map((a) => ({ id: a.id, label: a.label, company: a.company })),
    purposes: PURPOSES.map((p) => ({ id: p.id, label: p.label, description: p.description })),
  };
}

/** Test seam: forget cached classifications. */
function _clearCache() {
  uaCache.clear();
}

module.exports = {
  CATALOG_VERSION,
  PROBE_UA,
  CHECK_TOKEN,
  CHECK_UTM,
  PURPOSES,
  COMPANIES,
  BOTS,
  IP_SOURCES,
  ASSISTANT_COMPANY,
  classifyUserAgent,
  assistantFor,
  trackerTokens,
  referrerHosts,
  publicCatalog,
  botById,
  companyById,
  assistantLabel,
  _clearCache,
};
