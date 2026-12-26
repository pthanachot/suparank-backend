'use strict';

/**
 * The user agent strings the free tools can send (`as` in the request).
 *
 * Checked on 2026-12-25 at the vendors' own pages:
 *   Google      developers.google.com/search/docs/crawling-indexing/google-common-crawlers
 *   OpenAI      developers.openai.com/api/docs/bots
 *   Perplexity  docs.perplexity.ai/docs/resources/perplexity-crawlers
 *   Bing        blogs.bing.com/webmaster/2022/4 (the bingbot user agent change)
 * Anthropic publishes only the robots.txt names (ClaudeBot, Claude-SearchBot,
 * Claude-User). The full strings are the ones knownagents.com recorded.
 *
 * Google and Bing write the Chrome version as W.X.Y.Z because it follows the
 * current browser. CHROME is our stand-in for it.
 */
const CHROME = '150.0.0.0';

const DEFAULT_BOT_UA = 'Mozilla/5.0 (compatible; SupaRankBot/1.0; +https://suparank.ai/bot)';

const AGENTS = Object.freeze({
  browser: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME} Safari/537.36`,
  googlebot: `Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME} Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)`,
  'googlebot-desktop': `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/${CHROME} Safari/537.36`,
  bingbot: `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/${CHROME} Safari/537.36`,
  gptbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot',
  'oai-searchbot': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot',
  'chatgpt-user': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
  claudebot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  'claude-searchbot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +searchbot@anthropic.com)',
  perplexitybot: 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
});

const AGENT_IDS = Object.freeze(['bot', ...Object.keys(AGENTS)]);

/** The user agent for `as`. PUBLIC_FETCH_USER_AGENT replaces our own bot's string (read per request). */
function userAgentFor(as = 'bot') {
  if (as !== 'bot' && Object.prototype.hasOwnProperty.call(AGENTS, as)) return AGENTS[as];
  const own = String(process.env.PUBLIC_FETCH_USER_AGENT || '').trim();
  // A header value with a line break or a non-ASCII character would throw on every request.
  return own && /^[\x20-\x7E]{1,300}$/.test(own) ? own : DEFAULT_BOT_UA;
}

module.exports = { AGENTS, AGENT_IDS, DEFAULT_BOT_UA, userAgentFor };
