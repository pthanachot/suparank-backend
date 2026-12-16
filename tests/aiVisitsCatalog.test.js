/**
 * AI Visits: the bot catalog (aiv/SPEC.md section 3) and path normalisation
 * (section 4). No database, no network.
 *
 *   node --test tests/aiVisitsCatalog.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../src/services/aiVisits/catalog');
const { normalizePath, pathKind } = require('../src/services/aiVisits/paths');
const { listAssistants } = require('../src/services/aiReferrers');

const { classifyUserAgent, assistantFor, BOTS, COMPANIES, PURPOSES, IP_SOURCES } = catalog;

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

// One realistic User-Agent per catalog bot (research map "sample UAs"; token
// only where the operator publishes no full string).
const SAMPLES = {
  gptbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot',
  'oai-searchbot': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot',
  'chatgpt-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
  'chatgpt-agent': 'Mozilla/5.0 (compatible; ChatGPT Agent/1.0)',
  claudebot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  'claude-searchbot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)',
  'claude-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
  'claude-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-Agent/1.0) Chrome/154.0.0.0 Safari/537.36',
  'anthropic-ai': 'Mozilla/5.0 (compatible; anthropic-ai/1.0; +http://www.anthropic.com/bot.html)',
  'claude-web': 'Mozilla/5.0 (compatible; Claude-Web/1.0; +http://www.anthropic.com/bot.html)',
  perplexitybot: 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
  'perplexity-user': 'Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
  'google-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) Chrome/141.0.0.0 Safari/537.36',
  'google-gemininotebook': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-GeminiNotebook; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-gemininotebook) Chrome/141.0.0.0 Safari/537.36',
  'gemini-deep-research': 'Mozilla/5.0 (compatible; Gemini-Deep-Research)',
  googleother: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GoogleOther) Chrome/141.0.0.0 Safari/537.36',
  'google-cloudvertexbot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-CloudVertexBot) Chrome/141.0.0.0 Safari/537.36',
  'meta-externalagent': 'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
  'meta-externalfetcher': 'meta-externalfetcher/1.1',
  'meta-webindexer': 'meta-webindexer/1.1',
  facebookbot: 'Mozilla/5.0 (compatible; FacebookBot/1.0; +https://developers.facebook.com/docs/sharing/webmasters/facebookbot/)',
  applebot: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
  amazonbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1) Chrome/119.0.6045.214 Safari/537.36',
  'amzn-searchbot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amzn-SearchBot/0.1) Chrome/119.0.6045.214 Safari/537.36',
  'amzn-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amzn-User/0.1) Chrome/119.0.6045.214 Safari/537.36',
  novaact: 'Mozilla/5.0 (compatible; NovaAct/1.0)',
  amazonbuyforme: 'Mozilla/5.0 (compatible; AmazonBuyForMe/1.0)',
  bytespider: 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
  doubaobot: 'Mozilla/5.0 (compatible; DoubaoBot/1.0)',
  ccbot: 'CCBot/2.0 (https://commoncrawl.org/faq/)',
  duckassistbot: 'DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)',
  'mistralai-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)',
  'mistralai-index': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-Index/1.0; +https://docs.mistral.ai/robots)',
  'mistralai-training': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-Training/1.0; +https://docs.mistral.ai/robots)',
  'cohere-ai': 'Mozilla/5.0 (compatible; cohere-ai)',
  'cohere-training-data-crawler': 'cohere-training-data-crawler/1.0',
  'xai-searchbot': 'Mozilla/5.0 (compatible; xAI-SearchBot/1.0; +https://x.ai)',
  grokbot: 'Mozilla/5.0 (compatible; GrokBot/1.0)',
  deepseekbot: 'Mozilla/5.0 (compatible; DeepSeekBot/1.0; +https://www.deepseek.com/bot)',
  youbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; YouBot/1.0; +https://docs.you.com/youbot; env:prod) Chrome/131.0.0.0 Safari/537.36',
  kimibot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; KimiBot/1.0; +https://www.kimi.com/policies/kimi-crawlers',
  'kimi-searchbot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; Kimi-SearchBot/1.0; +https://www.kimi.com/policies/kimi-crawlers',
  'kimi-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; Kimi-User/1.0; +https://www.kimi.com/policies/kimi-crawlers',
  petalbot: 'Mozilla/5.0 (compatible;PetalBot;+https://webmaster.petalsearch.com/site/petalbot)',
  pangubot: 'Mozilla/5.0 (compatible; PanguBot/1.0)',
  exasearchbot: 'Mozilla/5.0 (compatible; ExaSearchBot/1.0; +https://crawler.exa.ai/)',
  exauser: 'Mozilla/5.0 (compatible; ExaUser/1.0; +https://crawler.exa.ai/)',
  shapbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ShapBot/0.1.0',
  'shap-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; Shap-User/0.1.0',
  'diffbot-user': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 (compatible; Diffbot-User/1.0; +https://www.diffbot.com)',
  diffbot: 'Mozilla/5.0 (compatible; Diffbot/0.1; +http://www.diffbot.com)',
  ai2bot: 'Mozilla/5.0 (compatible) AI2Bot (+https://www.allenai.org/crawler)',
  omgili: 'Mozilla/5.0 (compatible; omgili/0.5; +http://omgili.com)',
  timpibot: 'Mozilla/5.0 (compatible; Timpibot/1.0; +http://www.timpi.io)',
  kagibot: 'Mozilla/5.0 (compatible; Kagibot/1.0; +https://kagi.com/bot)',
  'kagi-fetcher': 'kagi-fetcher/1.0',
  andibot: 'Mozilla/5.0 (compatible; Andibot/1.0)',
  phindbot: 'Mozilla/5.0 (compatible; PhindBot/1.0)',
  firecrawlagent: 'FirecrawlAgent/1.0 (+https://www.firecrawl.dev)',
  tavilybot: 'Mozilla/5.0 (compatible; TavilyBot/1.0)',
  linkupbot: 'Mozilla/5.0 (compatible; LinkupBot/1.0)',
  qwenbot: 'Mozilla/5.0 (compatible; QwenBot/1.0)',
  yandexadditional: 'Mozilla/5.0 (compatible; YandexAdditional/3.0; +http://yandex.com/bots)',
  cloudflarebrowserrenderingcrawler: 'CloudflareBrowserRenderingCrawler/1.0',
  'manus-user': 'Mozilla/5.0 (compatible; Manus-User/1.0)',
  imagesiftbot: 'Mozilla/5.0 (compatible; ImagesiftBot; +imagesift.com)',
  img2dataset: 'Mozilla/5.0 (compatible; img2dataset; +https://github.com/rom1504/img2dataset)',
};

test('every catalog bot is matched by a realistic User-Agent, and every sample names a catalog bot', () => {
  for (const bot of BOTS) {
    assert.ok(SAMPLES[bot.id], `sample UA for ${bot.id}`);
    const r = classifyUserAgent(SAMPLES[bot.id]);
    assert.equal(r.kind, 'bot', bot.id);
    assert.equal(r.bot.id, bot.id, `${bot.id} classified as ${r.bot && r.bot.id}`);
  }
  assert.deepEqual(Object.keys(SAMPLES).sort(), BOTS.map((b) => b.id).sort());
});

test('look-alike pairs resolve to the right bot (longest token first)', () => {
  const id = (ua, sig) => {
    const r = classifyUserAgent(ua, sig);
    return r.kind === 'bot' ? r.bot.id : r.kind;
  };
  assert.equal(id(SAMPLES['diffbot-user']), 'diffbot-user', 'the UA also says diffbot.com');
  assert.equal(id(SAMPLES.diffbot), 'diffbot');
  assert.equal(id(SAMPLES.googleother), 'googleother');
  assert.equal(id(SAMPLES['google-agent']), 'google-agent');
  assert.equal(id('Mozilla/5.0 (compatible; GoogleOther-Image/1.0)'), 'googleother');
  assert.equal(id(SAMPLES['claude-user']), 'claude-user');
  assert.equal(id(SAMPLES.claudebot), 'claudebot');
  assert.equal(id(SAMPLES['claude-searchbot']), 'claude-searchbot');
  assert.equal(id(SAMPLES['kimi-user']), 'kimi-user');
  assert.equal(id(SAMPLES.kimibot), 'kimibot');
  assert.equal(id(SAMPLES['kimi-searchbot']), 'kimi-searchbot');
  assert.equal(id(SAMPLES['perplexity-user']), 'perplexity-user');
  assert.equal(id(SAMPLES.perplexitybot), 'perplexitybot');
  assert.equal(id(SAMPLES['chatgpt-user']), 'chatgpt-user');
  assert.equal(id(SAMPLES['oai-searchbot']), 'oai-searchbot', 'the Chrome prefix does not hide the token');
  assert.equal(id('Mozilla/5.0 (compatible; Google-NotebookLM; +https://developers.google.com/crawling)'), 'google-gemininotebook', 'the former token still counts');
  assert.equal(id('Mozilla/5.0 (compatible; omgilibot/0.4)'), 'omgili');
});

test('the SEO engine probe is dropped, the install check is a check, the case of a token does not matter', () => {
  assert.equal(classifyUserAgent(catalog.PROBE_UA).kind, 'probe');
  assert.equal(classifyUserAgent('GPTBot/1.0 (+https://openai.com/gptbot)').kind, 'probe');
  assert.equal(classifyUserAgent('  GPTBot/1.0 (+https://openai.com/gptbot)  ').kind, 'probe', 'trimmed');
  // Anything else that says GPTBot is the real crawler.
  const real = classifyUserAgent('GPTBot/1.1 (+https://openai.com/gptbot)');
  assert.equal(real.kind, 'bot');
  assert.equal(real.bot.id, 'gptbot');
  assert.equal(classifyUserAgent('Mozilla/5.0 (compatible; AIVisitsCheck/1.0)').kind, 'check');
  assert.equal(classifyUserAgent('Mozilla/5.0 (compatible; aivisitscheck/1.0; GPTBot)').kind, 'check', 'the check wins over a token');
  assert.equal(classifyUserAgent('MOZILLA/5.0 (COMPATIBLE; CLAUDEBOT/1.0)').bot.id, 'claudebot');
});

test('Signature-Agent https://chatgpt.com marks ChatGPT agent; a bot token in the UA still wins', () => {
  const agent = (sig) => {
    const r = classifyUserAgent(CHROME, sig);
    return r.kind === 'bot' ? r.bot.id : r.kind;
  };
  assert.equal(agent('"https://chatgpt.com"'), 'chatgpt-agent');
  assert.equal(agent('sig1="https://chatgpt.com"'), 'chatgpt-agent');
  assert.equal(agent('https://chatgpt.com'), 'chatgpt-agent');
  assert.equal(agent('"https://notchatgpt.com"'), null);
  assert.equal(agent('"https://chatgpt.com.example.net"'), null);
  assert.equal(agent('"https://crawler.exa.ai"'), null);
  assert.equal(agent(undefined), null);
  assert.equal(classifyUserAgent(SAMPLES['chatgpt-user'], '"https://chatgpt.com"').bot.id, 'chatgpt-user');
});

test('normal search crawlers, link previews, ad checks and browsers are not AI visits', () => {
  for (const ua of [
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36',
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-AdsBot/1.0; +https://openai.com/adsbot',
    'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; TikTokSpider; ttspider-feedback@tiktok.com)',
    CHROME,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    '',
  ]) {
    assert.equal(classifyUserAgent(ua).kind, null, ua);
  }
  assert.equal(classifyUserAgent(undefined).kind, null);
  assert.equal(classifyUserAgent(42).kind, null);
});

test('classification is cached (same object back) and survives far more UAs than the cache holds', () => {
  const a = classifyUserAgent(SAMPLES.gptbot);
  assert.equal(classifyUserAgent(SAMPLES.gptbot), a);
  for (let i = 0; i < 6000; i += 1) classifyUserAgent(`${CHROME} build/${i}`);
  assert.equal(classifyUserAgent(SAMPLES.gptbot).bot.id, 'gptbot');
  assert.equal(classifyUserAgent(`${'x'.repeat(5000)} ClaudeBot`).kind, null, 'only the first 1024 characters are read');
  catalog._clearCache();
});

test('catalog integrity: ids, companies, purposes, IP sources', () => {
  const companyIds = new Set(COMPANIES.map((c) => c.id));
  const purposeIds = new Set(PURPOSES.map((p) => p.id));
  const seen = new Set();
  for (const bot of BOTS) {
    assert.match(bot.id, /^[a-z0-9-]+$/, `${bot.id}: no dots, safe as a Mongo key`);
    assert.ok(!seen.has(bot.id), `duplicate ${bot.id}`);
    seen.add(bot.id);
    assert.ok(companyIds.has(bot.company), `${bot.id}: company ${bot.company} exists`);
    assert.ok(purposeIds.has(bot.purpose), `${bot.id}: purpose ${bot.purpose}`);
    assert.ok(bot.tokens.length > 0);
    for (const t of bot.tokens) assert.equal(t, t.toLowerCase());
    for (const s of bot.ipSources) assert.ok(IP_SOURCES[s], `${bot.id}: ip source ${s} exists`);
    assert.equal(typeof bot.ignoresRobots, 'boolean');
  }
  for (const c of COMPANIES) {
    assert.match(c.id, /^[a-z0-9-]+$/);
    assert.match(c.color, /^#[0-9A-F]{6}$/i);
    assert.ok(BOTS.some((b) => b.company === c.id), `${c.id} has a bot`);
  }
  const used = new Set(BOTS.flatMap((b) => b.ipSources));
  for (const [id, url] of Object.entries(IP_SOURCES)) {
    assert.ok(used.has(id), `${id} is used by a bot`);
    assert.match(url, /^https:\/\//, `${id} is https`);
  }
  for (const id of ['googlebot', 'bingbot', 'facebookexternalhit', 'oai-adsbot', 'tiktokspider', 'devin']) {
    assert.equal(catalog.botById(id), null, `${id} is excluded on purpose`);
  }
  assert.deepEqual(PURPOSES.map((p) => [p.id, p.label]), [
    ['user', 'Live answers'], ['search', 'AI search'], ['agent', 'AI agents'], ['training', 'Training'],
  ]);
  const ignores = BOTS.filter((b) => b.ignoresRobots).map((b) => b.id).sort();
  assert.deepEqual(ignores, ['amzn-user', 'chatgpt-user', 'google-agent', 'google-gemininotebook', 'kimi-user', 'meta-externalfetcher', 'mistralai-user', 'perplexity-user']);
  assert.match(catalog.CATALOG_VERSION, /^\d{4}-\d{2}-\d{2}\.\d+$/);
});

test('companies and assistants agree with services/aiReferrers', () => {
  const assistantIds = new Set(listAssistants().map((a) => a.id));
  for (const c of COMPANIES) {
    if (c.assistant) assert.ok(assistantIds.has(c.assistant), `${c.id}: assistant ${c.assistant} exists`);
  }
  for (const id of assistantIds) {
    assert.ok(Object.prototype.hasOwnProperty.call(catalog.ASSISTANT_COMPANY, id), id);
  }
  assert.equal(catalog.ASSISTANT_COMPANY.chatgpt, 'openai');
  assert.equal(catalog.ASSISTANT_COMPANY.claude, 'anthropic');
  assert.equal(catalog.ASSISTANT_COMPANY.copilot, null, 'Microsoft is not a tracked company');
  assert.equal(catalog.assistantLabel('chatgpt'), 'ChatGPT');
  assert.equal(catalog.assistantLabel('check'), 'Install check');
  assert.equal(catalog.assistantLabel('nope'), null);
  assert.equal(catalog.companyById('openai').label, 'OpenAI');
  assert.equal(catalog.companyById('nope'), null);
});

test('assistantFor: utm_source first, then the referrer host; aiv-check is the install check', () => {
  const id = (refHost, utm) => {
    const a = assistantFor({ refHost, utm });
    return a ? a.id : null;
  };
  assert.equal(id('chatgpt.com'), 'chatgpt');
  assert.equal(id('https://www.perplexity.ai/search?q=x'), 'perplexity');
  assert.equal(id('gemini.google.com'), 'gemini');
  assert.equal(id('claude.ai'), 'claude');
  assert.equal(id('chat.deepseek.com'), 'deepseek');
  assert.equal(id('copilot.microsoft.com'), 'copilot');
  assert.equal(assistantFor({ refHost: 'copilot.microsoft.com' }).company, null);
  assert.equal(assistantFor({ refHost: 'chatgpt.com' }).company, 'openai');
  for (const host of ['notchatgpt.com', 'chatgpt.com.example.net', 'www.google.com', 'bing.com', '', undefined]) {
    assert.equal(id(host), null, String(host));
  }
  assert.equal(id(undefined, 'chatgpt.com'), 'chatgpt');
  assert.equal(id(undefined, 'ChatGPT'), 'chatgpt');
  assert.equal(id(undefined, 'openai'), 'chatgpt');
  assert.equal(id(undefined, 'perplexity'), 'perplexity');
  assert.equal(id(undefined, 'gemini'), 'gemini');
  assert.equal(id(undefined, 'copilot'), 'copilot');
  assert.equal(id(undefined, 'claude'), 'claude');
  assert.equal(id(undefined, 'grok'), 'grok');
  assert.equal(id(undefined, 'deepseek'), 'deepseek');
  assert.equal(id(undefined, 'le-chat-mistral'), 'mistral');
  assert.equal(id(undefined, 'notchatgpt'), null, 'whole words only');
  assert.equal(id(undefined, 'newsletter'), null);
  assert.equal(id('claude.ai', 'newsletter'), 'claude', 'an unknown utm falls back to the referrer');
  assert.equal(id('chatgpt.com', 'perplexity'), 'perplexity', 'utm_source wins');
  assert.deepEqual(assistantFor({ utm: 'aiv-check' }).id, 'check');
  assert.deepEqual(assistantFor({ utm: ' AIV-Check ' }).id, 'check');
  assert.equal(assistantFor(), null);
});

test('trackerTokens: lower-case literals, every bot token, the check marker; referrerHosts lists the AI hosts', () => {
  const tokens = catalog.trackerTokens();
  assert.equal(new Set(tokens).size, tokens.length);
  for (const t of tokens) assert.equal(t, t.toLowerCase());
  for (const bot of BOTS) for (const t of bot.tokens) assert.ok(tokens.includes(t), t);
  assert.ok(tokens.includes('aivisitscheck'));
  assert.ok(!tokens.includes('googlebot') && !tokens.includes('bingbot'));
  const hosts = catalog.referrerHosts();
  for (const h of ['chatgpt.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com']) assert.ok(hosts.includes(h), h);
});

// The frontend contract: app/(dashboard)/workspace/[workspaceNumber]/ai-visits/lib/types.ts
const EXPECTED_KEYS = {
  Catalog: ['assistants', 'bots', 'companies', 'purposes', 'version'],
  CatalogBot: ['company', 'docs', 'id', 'name', 'purpose', 'robotsToken', 'verifiable'],
  CatalogCompany: ['assistant', 'color', 'id', 'label', 'logo'],
  CatalogAssistant: ['company', 'id', 'label'],
  Purpose: ['description', 'id', 'label'],
};

const FE_TYPES = path.join(__dirname, '..', '..', 'suparank', 'app', '(dashboard)', 'workspace', '[workspaceNumber]', 'ai-visits', 'lib', 'types.ts');

function interfaceKeys(src, name) {
  const m = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(src);
  if (!m) return null;
  return [...m[1].matchAll(/^\s+([a-zA-Z]+)\??:/gm)].map((x) => x[1]).sort();
}

test('publicCatalog has exactly the Catalog shape of the frontend', () => {
  const pub = catalog.publicCatalog();
  assert.deepEqual(Object.keys(pub).sort(), EXPECTED_KEYS.Catalog);
  assert.equal(pub.version, catalog.CATALOG_VERSION);
  assert.equal(pub.bots.length, BOTS.length);
  for (const b of pub.bots) {
    assert.deepEqual(Object.keys(b).sort(), EXPECTED_KEYS.CatalogBot);
    assert.equal(typeof b.verifiable, 'boolean');
    assert.ok(b.robotsToken === null || typeof b.robotsToken === 'string');
    assert.ok(b.docs === null || /^https:\/\//.test(b.docs), b.id);
  }
  for (const c of pub.companies) assert.deepEqual(Object.keys(c).sort(), EXPECTED_KEYS.CatalogCompany);
  for (const a of pub.assistants) assert.deepEqual(Object.keys(a).sort(), EXPECTED_KEYS.CatalogAssistant);
  for (const p of pub.purposes) assert.deepEqual(Object.keys(p).sort(), EXPECTED_KEYS.Purpose);
  assert.equal(pub.bots.find((b) => b.id === 'gptbot').verifiable, true);
  assert.equal(pub.bots.find((b) => b.id === 'meta-externalagent').verifiable, false);
  // Rendered copy: no em or en dashes anywhere a client can read it.
  assert.doesNotMatch(JSON.stringify(pub), /[–—]/);
  // Cross-check against the real frontend file when the sibling checkout is there.
  if (fs.existsSync(FE_TYPES)) {
    const src = fs.readFileSync(FE_TYPES, 'utf8');
    for (const name of ['Catalog', 'CatalogBot', 'CatalogCompany', 'CatalogAssistant']) {
      assert.deepEqual(interfaceKeys(src, name), EXPECTED_KEYS[name], `${name} matches types.ts`);
    }
  }
});

test('normalizePath: path of a URL, no query or fragment, decoded, collapsed, bounded', () => {
  assert.equal(normalizePath('/blog/post?utm_source=chatgpt.com#top'), '/blog/post');
  assert.equal(normalizePath('https://example.com/a/b?x=1'), '/a/b');
  assert.equal(normalizePath('https://example.com'), '/');
  assert.equal(normalizePath('https://example.com?x=1'), '/');
  assert.equal(normalizePath('blog/post'), '/blog/post');
  assert.equal(normalizePath('//blog///post//'), '/blog/post/');
  assert.equal(normalizePath('/caf%C3%A9'), '/café');
  assert.equal(normalizePath('/100%'), '/100%', 'invalid encoding keeps the original');
  assert.equal(normalizePath('/a%2F%2Fb'), '/a/b');
  assert.equal(normalizePath('/a\u0000b\u001fc\u007f'), '/abc');
  assert.equal(normalizePath('/x%00y'), '/xy');
  assert.equal(normalizePath(''), '/');
  assert.equal(normalizePath(undefined), '/');
  assert.equal(normalizePath('(other)'), '/(other)', 'never the overflow bucket');
  assert.equal(normalizePath(`/${'a'.repeat(1000)}`).length, 512);
  assert.equal(normalizePath(`/${'😀'.repeat(300)}`).length <= 512, true);
  assert.doesNotMatch(normalizePath(`/${'😀'.repeat(300)}`), /[\ud800-\udbff]$/, 'no half surrogate at the end');
});

test('pathKind: robots, llms, sitemaps, feeds, static files, pages', () => {
  assert.equal(pathKind('/robots.txt'), 'robots');
  assert.equal(pathKind('/llms.txt'), 'llms');
  assert.equal(pathKind('/llms-full.txt'), 'llms');
  assert.equal(pathKind('/sitemap.xml'), 'sitemap');
  assert.equal(pathKind('/sitemap_index.xml'), 'sitemap');
  assert.equal(pathKind('/post-sitemap.xml'), 'sitemap');
  assert.equal(pathKind('/wp-sitemap-posts-post-1.xml'), 'sitemap');
  assert.equal(pathKind('/sitemap.xml.gz'), 'sitemap');
  assert.equal(pathKind('/feed'), 'feed');
  assert.equal(pathKind('/feed/'), 'feed');
  assert.equal(pathKind('/category/news/feed/'), 'feed');
  assert.equal(pathKind('/rss'), 'feed');
  assert.equal(pathKind('/blog/index.rss'), 'feed');
  assert.equal(pathKind('/atom.xml'), 'feed');
  assert.equal(pathKind('/x.atom'), 'feed');
  for (const p of ['/a.css', '/b.JS', '/c.mjs', '/d.map', '/e.png', '/f.jpeg', '/g.webp', '/h.svg', '/i.ico', '/j.woff2', '/k.pdf', '/l.zip', '/m.mp4']) {
    assert.equal(pathKind(p), 'asset', p);
  }
  for (const p of ['/', '/blog/post', '/pricing.html', '/feedback', '/robots.txt.bak', '/docs/llms.txt']) {
    assert.equal(pathKind(p), 'page', p);
  }
});
