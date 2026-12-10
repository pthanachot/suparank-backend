/**
 * AI assistants that refer visits, as GA4 sees them (SPEC decision 7).
 *
 * The ONE place that says which GA4 session sources belong to which AI
 * assistant. ga4Service builds its Data API filter from this list and groups
 * the rows it gets back with matchSource(), so the filter and the grouping
 * can never disagree.
 *
 * Sources (integrations-research.md A4/A5, checked 2026-12-10):
 *   - ChatGPT appends utm_source=chatgpt.com (OpenAI publishers FAQ).
 *   - The other hosts come from widely used third-party GA4 regexes
 *     (Seybold, Rank Math); vendors do not publish their referrer hosts.
 *   - GA4 has had a native "AI Assistant" default channel since 2026-05-13
 *     (medium "ai-assistant"). It is not retroactive and misses Perplexity,
 *     so it is used IN ADDITION to this list (an OR filter: GA4 counts each
 *     session once, so nothing is double counted). Sessions the native
 *     channel catches from a source not listed here are grouped as 'other'.
 *
 * Ids match the frontend's sites/lib/aiAssistants.ts keys.
 *
 * hosts:   exact hostnames, "www." optional.
 * domains: the domain itself or any subdomain of it.
 */
const AI_ASSISTANTS = [
  { id: 'chatgpt', label: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com'], domains: [] },
  // Any perplexity.ai host (www., m.): Perplexity owns the whole domain.
  { id: 'perplexity', label: 'Perplexity', hosts: [], domains: ['perplexity.ai'] },
  { id: 'gemini', label: 'Gemini', hosts: ['gemini.google.com', 'bard.google.com'], domains: [] },
  { id: 'copilot', label: 'Copilot', hosts: ['copilot.microsoft.com', 'edgeservices.bing.com'], domains: [] },
  { id: 'claude', label: 'Claude', hosts: ['claude.ai'], domains: [] },
  { id: 'deepseek', label: 'DeepSeek', hosts: [], domains: ['deepseek.com'] },
  { id: 'grok', label: 'Grok', hosts: ['grok.com', 'x.ai', 'grok.x.com'], domains: [] },
  { id: 'metaai', label: 'Meta AI', hosts: ['meta.ai'], domains: [] },
  { id: 'mistral', label: 'Mistral Le Chat', hosts: [], domains: ['mistral.ai'] },
  { id: 'youcom', label: 'You.com', hosts: ['you.com'], domains: [] },
  { id: 'phind', label: 'Phind', hosts: ['phind.com'], domains: [] },
];

/** Sessions GA4 puts in its own AI channel from a source not listed above. */
const OTHER_AI = { id: 'other', label: 'Other AI' };

// GA4's native channel (research A4). The channel name is the UI label; the
// medium is set to "ai-assistant" for referrer matches and accepted as-is
// when a site tags its own links with it.
const GA4_AI_CHANNEL = 'AI Assistant';
const GA4_AI_MEDIUM = 'ai-assistant';

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * GA4 session source -> bare lowercase host. Sources are usually a bare
 * domain ("chatgpt.com"), but a tagged link may carry a full URL.
 */
function normalizeSource(source) {
  if (typeof source !== 'string') return '';
  let s = source.trim().toLowerCase();
  if (!s || s.length > 500) return '';
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.split(/[/?#]/)[0];
  s = s.replace(/:\d+$/, '').replace(/\.$/, '');
  return s;
}

const HOST_INDEX = new Map();
for (const a of AI_ASSISTANTS) {
  for (const h of a.hosts) HOST_INDEX.set(h, a);
}

/** The assistant a GA4 session source belongs to, or null. */
function matchSource(source) {
  let host = normalizeSource(source);
  if (!host) return null;
  if (host.startsWith('www.')) host = host.slice(4);
  const exact = HOST_INDEX.get(host);
  if (exact) return exact;
  for (const a of AI_ASSISTANTS) {
    for (const d of a.domains) {
      if (host === d || host.endsWith(`.${d}`)) return a;
    }
  }
  return null;
}

/**
 * RE2 pattern (case-insensitive, to be anchored) that matches exactly the
 * sources matchSource() accepts (V-GA4-BE-6): the same normalisation as
 * normalizeSource, written as a regex. So besides a bare host it accepts
 * - an optional scheme ('https://chatgpt.com/'),
 * - an optional trailing dot and port,
 * - an optional path, query or fragment ('chatgpt.com/c/123'),
 * - surrounding spaces.
 * Look-alikes ('notchatgpt.com', 'chatgpt.com.evil.test') stay out because
 * the pattern is anchored at both ends.
 */
function sourceRegex() {
  const hosts = AI_ASSISTANTS.flatMap((a) => a.hosts).map(escapeRe);
  const domains = AI_ASSISTANTS.flatMap((a) => a.domains).map(escapeRe);
  const parts = [];
  if (hosts.length) parts.push(`(www\\.)?(${hosts.join('|')})`);
  if (domains.length) parts.push(`([a-z0-9-]+\\.)*(${domains.join('|')})`);
  return `\\s*([a-z][a-z0-9+.-]*://)?(${parts.join('|')})\\.?(:[0-9]+)?([/?#].*)?\\s*`;
}

/** sourceRegex() anchored, for a GA4 PARTIAL_REGEXP filter. */
function sourceFilterPattern() {
  return `^${sourceRegex()}$`;
}

function sourceFilter(fieldName) {
  return {
    filter: {
      fieldName,
      stringFilter: { matchType: 'PARTIAL_REGEXP', value: sourceFilterPattern(), caseSensitive: false },
    },
  };
}

/**
 * GA4 Data API dimensionFilter for AI assistant sessions (binding research
 * update): our source list as an anchored PARTIAL_REGEXP on sessionSource
 * and sessionManualSource (utm_source=chatgpt.com), OR GA4's own AI
 * Assistant channel, OR the ai-assistant medium. pageReferrer is not used:
 * it is an event-scoped dimension and would not count sessions.
 */
function ga4AiFilterExpression() {
  return {
    orGroup: {
      expressions: [
        sourceFilter('sessionSource'),
        sourceFilter('sessionManualSource'),
        { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: GA4_AI_CHANNEL, caseSensitive: false } } },
        { filter: { fieldName: 'sessionMedium', stringFilter: { matchType: 'EXACT', value: GA4_AI_MEDIUM, caseSensitive: false } } },
      ],
    },
  };
}

/** The assistant for a GA4 row: our list first, else 'other'. */
function assistantForSource(source) {
  return matchSource(source) || OTHER_AI;
}

function listAssistants() {
  return AI_ASSISTANTS.map((a) => ({ id: a.id, label: a.label, hosts: [...a.hosts], domains: [...a.domains] }));
}

module.exports = {
  AI_ASSISTANTS,
  OTHER_AI,
  GA4_AI_CHANNEL,
  GA4_AI_MEDIUM,
  normalizeSource,
  matchSource,
  assistantForSource,
  sourceRegex,
  sourceFilterPattern,
  ga4AiFilterExpression,
  listAssistants,
};
