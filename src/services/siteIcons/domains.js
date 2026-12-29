'use strict';

/**
 * Names of websites and brands, cleaned so that they can be compared.
 *
 *  siteOf('https://docs.example.co.uk/x') -> 'example.co.uk'
 *  labelOf('example.co.uk')               -> 'example'
 *  brandKey('Example Software, Inc.')     -> 'example'
 */

// Endings with two parts. A country that is missing here only costs an icon:
// the site "com.xx" has none.
const TWO_PART = new Set([
  ...['uk', 'jp', 'kr', 'nz', 'za', 'in', 'il', 'th', 'id', 'ke', 'tz', 'ug'].map((c) => `co.${c}`),
  ...['au', 'br', 'cn', 'mx', 'tw', 'tr', 'sg', 'my', 'hk', 'ph', 'vn', 'ar', 'co', 'pe', 'uy', 'ec', 'eg', 'sa', 'ng', 'gh', 'pk', 'bd', 'np', 'lk', 'ua', 'pl', 'pt', 'gr', 'cy', 'mt', 'ru', 'bo', 'py', 've', 'gt', 'pa', 'do', 'kw', 'qa', 'bh', 'om', 'lb', 'jo'].map((c) => `com.${c}`),
  'org.uk', 'gov.uk', 'ac.uk', 'nhs.uk', 'net.au', 'org.au', 'gov.au', 'edu.au', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp', 'or.kr', 'org.nz', 'govt.nz', 'ac.nz', 'org.za',
  'org.br', 'gov.br', 'net.br', 'gov.in', 'org.in', 'net.in', 'ac.in', 'or.th', 'in.th', 'go.th', 'ac.th', 'gob.mx', 'org.mx', 'gov.sg', 'org.sg', 'edu.sg', 'gob.ar', 'gob.es', 'gov.cn', 'org.cn', 'edu.cn', 'org.tr', 'gov.tr',
]);

// Many owners share these: each name under them is a website of its own.
const SHARED_HOSTS = new Set([
  'github.io', 'gitlab.io', 'wordpress.com', 'blogspot.com', 'myshopify.com', 'substack.com', 'medium.com', 'tumblr.com', 'weebly.com', 'wixsite.com', 'squarespace.com',
  'webflow.io', 'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev', 'herokuapp.com', 'web.app', 'firebaseapp.com', 'appspot.com', 'azurewebsites.net', 'cloudfront.net',
  'amazonaws.com', 'godaddysites.com', 'business.site', 'notion.site', 'framer.website', 'framer.app', 'carrd.co', 'typepad.com', 'livejournal.com', 'blogs.com', 'ghost.io',
  'hatenablog.com', 'jimdofree.com', 'jimdosite.com', 'strikingly.com', 'mystrikingly.com', 'site123.me', 'zendesk.com', 'freshdesk.com', 'readthedocs.io', 'gitbook.io',
  'canva.site', 'my.site.com', 'myfreesites.net', 'onrender.com', 'fly.dev', 'replit.app', 'lovable.app', 'eu.org', 'uk.com', 'us.com', 'co.com', 'gb.net',
]);

const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24}|xn--[a-z0-9-]{2,59})$/;

/** The host of a URL or of a bare domain, lower case and without "www."; null when it is neither. */
function hostOf(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 2048) return null;
  let host;
  try {
    host = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`).hostname;
  } catch {
    return null;
  }
  host = host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return HOST_RE.test(host) ? host : null;
}

/** The website behind a URL or host: its registrable name. null: not a public website name. */
function siteOf(value) {
  const host = hostOf(value);
  if (!host) return null;
  const parts = host.split('.');
  for (let n = Math.min(3, parts.length); n >= 2; n -= 1) {
    const ending = parts.slice(-n).join('.');
    if (!TWO_PART.has(ending) && !SHARED_HOSTS.has(ending)) continue;
    // "github.io" itself is a website, "com.au" is not.
    if (parts.length === n) return SHARED_HOSTS.has(ending) ? host : null;
    return parts.slice(-n - 1).join('.');
  }
  return parts.slice(-2).join('.');
}

/** The part of a website that can be a name: 'example' of 'example.co.uk'. */
function labelOf(site) {
  return String(site || '').split('.')[0];
}

/** Does the website belong to one of many owners on a shared host? Its name proves nothing. */
const isShared = (site) => SHARED_HOSTS.has(String(site).split('.').slice(1).join('.'));

// Said after a name, not part of it.
const TAIL = new Set(['inc', 'incorporated', 'llc', 'ltd', 'limited', 'gmbh', 'corp', 'corporation', 'plc', 'crm', 'software', 'app', 'official', 'homepage', 'home']);
const ENDING_RE = /\.(com|io|ai|co|net|org|app|dev|so)$/;

const plain = (text) => String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** The words of a name without what is only said after it: ['constant', 'contact']. */
function brandWords(name) {
  if (typeof name !== 'string') return [];
  const text = plain(name).trim().replace(/[\u2122\u00ae\u00a9]/g, '').replace(/['\u2019`]/g, '').replace(ENDING_RE, '');
  const words = text.replace(/&/g, ' and ').split(/[^\p{L}\p{N}+]+/u).filter(Boolean);
  while (words.length > 1 && TAIL.has(words[words.length - 1])) words.pop();
  return words;
}

/** One spelling per brand: 'hubspot' for "HubSpot", "Hub Spot" and "HubSpot CRM". '' when nothing is left. */
const brandKey = (name) => brandWords(name).join('').slice(0, 120);

/** "Booking.com" says its own website. null for any other name. */
function siteInName(name) {
  if (typeof name !== 'string') return null;
  const text = plain(name).trim();
  return ENDING_RE.test(text) && /^[a-z0-9-]{2,63}\.[a-z]{2,3}$/.test(text) ? siteOf(text) : null;
}

module.exports = { hostOf, siteOf, labelOf, isShared, brandWords, brandKey, siteInName, TWO_PART };
