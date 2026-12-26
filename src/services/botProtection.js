/**
 * Is this answer a bot challenge or a block page, and whose is it?
 * Pure: it only looks at a status, headers and text. Used by the sitemap
 * crawler and by the free page checks (services/publicFetch). It requires
 * nothing, so the free tools do not reach the rest of the app through it.
 */

/**
 * Name the bot-protection service behind a blocked response, or null. Only
 * 403 / 429 / 503 answers qualify (a challenge page), and header checks use
 * the vendors' specific values, so an ordinary 200 page on a Cloudflare site
 * (which also loads /cdn-cgi/challenge-platform scripts) is never "blocked".
 */
function headerOf(headers, name) {
  try {
    const v = headers && typeof headers.get === 'function' ? headers.get(name) : null;
    return v ? String(v).toLowerCase().trim() : '';
  } catch { return ''; }
}

/**
 * A challenge that vendors mark with an explicit header, whatever the status:
 * AWS WAF answers a Challenge or CAPTCHA action with 202 / 405 and
 * "x-amzn-waf-action: challenge|captcha"; Cloudflare marks its challenge
 * pages "cf-mitigated: challenge". Ordinary pages never carry these.
 */
function detectChallengeHeaders(headers) {
  const waf = headerOf(headers, 'x-amzn-waf-action');
  if (waf === 'challenge' || waf === 'captcha') return 'AWS WAF';
  if (headerOf(headers, 'cf-mitigated') === 'challenge') return 'Cloudflare';
  return null;
}

/**
 * The text of the first complete <title> in lower-case HTML, or ''. Three
 * plain searches instead of a regular expression, which starts again at every
 * "<title" and needs 0.2 s for a text of 30,000 characters built for it.
 */
function titleOf(text) {
  const open = text.indexOf('<title');
  const start = open < 0 ? -1 : text.indexOf('>', open);
  const end = start < 0 ? -1 : text.indexOf('</title>', start);
  return end < 0 ? '' : text.slice(start + 1, end).trim();
}

function detectBotProtection(status, headers, body) {
  const marked = detectChallengeHeaders(headers);
  if (marked) return marked;
  // Challenge pages served with a 200: Imperva's, and Sucuri's JavaScript
  // check ("You are being redirected...", a script that sets a cookie and
  // reloads). Ordinary pages behind Sucuri never carry its script variable.
  if (status >= 200 && status < 300) {
    const head = String(body || '').slice(0, 30000).toLowerCase();
    if (head.includes('request unsuccessful. incapsula incident id')) return 'Imperva';
    if (head.includes('sucuri_cloudproxy_js')) return 'Sucuri';
    return null;
  }
  if (!(status === 403 || status === 429 || status === 503)) return null;
  const h = (name) => {
    try {
      const v = headers && typeof headers.get === 'function' ? headers.get(name) : null;
      return v ? String(v).toLowerCase() : '';
    } catch { return ''; }
  };
  const text = String(body || '').slice(0, 30000).toLowerCase();
  const title = titleOf(text);
  if (h('cf-mitigated') === 'challenge' || title.startsWith('just a moment') || title.includes('attention required')
    || text.includes('/cdn-cgi/challenge-platform/') || text.includes('cf-browser-verification') || text.includes('cf_chl_')) {
    return 'Cloudflare';
  }
  if (h('x-datadome') === 'protected' || text.includes('captcha-delivery.com') || text.includes('datadome')) return 'DataDome';
  if (h('server').includes('akamaighost') || (title === 'access denied' && text.includes('edgesuite'))) return 'Akamai';
  if (text.includes('px-captcha') || text.includes('perimeterx') || text.includes('_pxappid')) return 'PerimeterX';
  if (/^\d+-\d+/.test(h('x-iinfo')) || text.includes('incapsula') || text.includes('imperva')) return 'Imperva';
  if (/^\d+$/.test(h('x-sucuri-id')) || text.includes('sucuri website firewall')) return 'Sucuri';
  if (status === 429) return 'rate limiting';
  return null;
}

module.exports = { headerOf, detectChallengeHeaders, detectBotProtection };
