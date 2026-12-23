'use strict';

/**
 * AI Audits: the website checks in words (aud/maps/site-readiness.md 4).
 *
 * For a business owner, not a developer: one idea per sentence. We say what
 * we saw, never "you have none", because we read a few pages only. No fix is
 * a promise that AI will name the business. Pure.
 */

const { jsonForScript } = require('../exportJsonLd');
const { plainLine, inSentence } = require('./text');

const list = (names) => {
  const n = names.filter(Boolean);
  if (n.length <= 1) return n[0] || '';
  return `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
};
const one = (s, max = 120) => plainLine(s, max);

const MISSING_BASICS = { title: 'a page title', description: 'a page description', heading: 'a main heading' };
const MISSING_TRUST = { about: 'an About page', contact: 'a Contact page or email', phone: 'a phone number' };

/**
 * A schema block with facts we know and nothing else: we never fill in an
 * address, a phone number or opening hours.
 */
function schemaCode({ businessName, host }) {
  const name = one(businessName);
  if (!name || !host) return null;
  return `<script type="application/ld+json">\n${jsonForScript({ '@context': 'https://schema.org', '@type': 'LocalBusiness', name, url: `https://${host}/` })}\n</script>`;
}

/** The product behind a robots.txt name: an owner knows "ChatGPT", not "OAI-SearchBot". */
const TOOL_OF = {
  'OAI-SearchBot': 'ChatGPT', 'Claude-SearchBot': 'Claude', PerplexityBot: 'Perplexity', Googlebot: 'Google', Bingbot: 'Bing',
  'ChatGPT-User': 'ChatGPT', 'Claude-User': 'Claude', 'Perplexity-User': 'Perplexity',
};
const toolsOf = (names) => [...new Set(names.map((n) => TOOL_OF[n] || n))];
const wordCount = (n) => `${Number(n) || 'no'} ${Number(n) === 1 ? 'word' : 'words'}`;

const CLOUDFLARE_FIX = 'Change this in Cloudflare under AI Crawl Control. Editing the file will not help.';

/** "2 November 2026" from "2026-11-02". */
const dateWords = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Per check: the name, and the words for each result. `e` = evidence, `c` =
 * context. `saw` = only what we saw, for the list of fixes.
 */
const COPY = {
  search_bots: {
    title: 'Access for AI search',
    pass: () => 'Your site does not turn away the search bots of ChatGPT, Claude, Perplexity, Google and Bing.',
    bad: (e) => ({
      saw: `A small file on your site (robots.txt) tells the search ${toolsOf(e.names).length === 1 ? 'tool' : 'tools'} of ${list(toolsOf(e.names))} to stay out.`,
      detail: `A small file on your site (robots.txt) tells AI search tools if they may read it. Yours tells ${list(toolsOf(e.names))} to stay out. They have little to go on when a customer asks for a business like yours.`,
      fix: e.managed ? CLOUDFLARE_FIX : 'Ask your web person to replace the blocking rule in robots.txt with the text below, and to keep your other rules.',
      code: e.managed ? null : e.code,
    }),
  },
  live_bots: {
    title: 'Access for AI assistants',
    pass: () => 'Your site lets AI assistants open your pages while they answer a question.',
    bad: (e) => ({
      detail: e.googleOnly
        ? 'Your site asks Gemini not to use your pages for its answers. Google Search is not affected.'
        // Google-Extended is a permission, not a visitor: it never opens a page.
        : `Some assistants open a page while they answer. Your site asks ${list(toolsOf(e.names.filter((n) => n !== 'Google-Extended')))} not to.${e.names.includes('Google-Extended') ? ' It also asks Gemini not to use your pages for its answers.' : ''}`,
      fix: e.googleOnly
        ? `${e.managed ? CLOUDFLARE_FIX : 'Allow Google-Extended in robots.txt if you want Gemini to use your pages.'} This also lets Google use them to train its AI, so it is your choice.`
        : (e.managed ? CLOUDFLARE_FIX : 'Ask your web person to replace the blocking rule in robots.txt with the text below.'),
      code: e.managed ? null : e.code,
    }),
  },
  firewall: {
    title: 'Firewall',
    pass: () => 'Your site opened for a visitor that called itself an AI bot.',
    bad: () => ({
      detail: 'Your site opened for a normal visitor but refused a visitor that called itself an AI bot. Real AI bots may still be let in, because firewalls can recognise them. It is worth checking.',
      fix: 'In your firewall or Cloudflare settings, allow the verified AI search bots: OAI-SearchBot, Claude-SearchBot and PerplexityBot.',
    }),
  },
  indexable: {
    title: 'Permission to list your homepage',
    pass: () => 'Nothing on your homepage tells search tools to leave it out.',
    bad: (e) => (e.snippet
      ? {
        detail: 'Your homepage asks search tools not to show any text from it. Google then cannot use it in its AI answers.',
        fix: 'Remove the nosnippet or max-snippet:0 setting from the homepage.',
      }
      : {
        saw: 'Your homepage has a hidden noindex setting. It asks search tools not to list the page.',
        detail: 'Your homepage carries a hidden instruction that asks search tools not to list it. This is often left over from building the site.',
        fix: 'Remove the noindex setting. In WordPress, open Settings, then Reading, and untick "Discourage search engines".',
      }),
  },
  https: {
    title: 'Secure address',
    pass: () => 'Your site opens on a secure address.',
    bad: (e) => {
      if (e.problem === 'chain') return { detail: 'Your security certificate is missing a part. Most browsers accept it, but some tools stop there.', fix: 'Ask your host to install the full certificate chain.' };
      if (e.problem === 'redirect') return { detail: 'Your site sends visitors from the secure address to an unprotected one. Browsers mark it as not secure.', fix: 'Ask your host to turn on a free SSL certificate and send every visitor to the https address.' };
      return { detail: 'Your site has no working security certificate. Browsers warn visitors, and some tools stop there.', fix: 'Ask your host to turn on a free SSL certificate and to renew it automatically.' };
    },
  },
  readable_text: {
    title: 'Text that AI can read',
    pass: () => 'Your homepage has its text in the page itself.',
    bad: (e, c, status) => (status === 'fail'
      ? {
        saw: `We found ${wordCount(e.words)} on your homepage before its scripts run.`,
        detail: 'Your homepage is almost empty until scripts run. Google can run them, but most AI crawlers appear not to. They may see a blank page.',
        fix: 'Ask your developer for server side rendering or pre-rendering, so the text is in the page itself.',
      }
      : {
        detail: `We found ${Number(e.words) ? `only ${wordCount(e.words)}` : 'no text'} on your homepage. AI has little to work with.`,
        fix: 'Add a few short paragraphs: what you do, for whom, where, and what makes a customer choose you.',
      }),
  },
  service_place: {
    title: 'What you do and where',
    pass: (e, c) => (c.area ? `Your site mentions ${c.service} and ${c.area}.` : `Your site mentions ${c.service}.`),
    bad: (e, c) => {
      const missing = list(e.missing.map((k) => `"${c[k]}"`).filter((s) => s !== '""'));
      return {
        saw: `We did not see ${missing} on the pages we read.`,
        detail: `${c.area ? `This report is about ${c.service} in ${c.area}.` : `This report is about ${c.service}.`} We did not see ${missing} on the pages we read. AI finds it hard to suggest you for something your site does not say.`,
        fix: 'Add a sentence near the top of your homepage: who you help, with what, and where. Give each main service its own page.',
      };
    },
  },
  page_basics: {
    title: 'Title, description and main heading',
    pass: () => 'Your homepage has a title, a description and a main heading.',
    bad: (e, c) => ({
      saw: `Your homepage has no ${list(e.missing.map((m) => MISSING_BASICS[m].replace(/^a /, '')))} that we could find.`,
      detail: `The title and main heading tell AI what your page is about. We did not find ${list(e.missing.map((m) => MISSING_BASICS[m]))}.`,
      fix: `Write them with your service, your place and your name. For example: ${c.service.charAt(0).toUpperCase()}${c.service.slice(1)}${c.area ? ` in ${c.area}` : ''} | ${c.businessName}`,
    }),
  },
  questions: {
    title: 'Answers to customer questions',
    pass: (e) => (e.count >= 3 ? `We found ${e.count} customer questions as headings on the pages we read.` : 'Your site has a page or section with customer questions.'),
    bad: (e, c) => ({
      saw: e.count ? `We found only ${e.count} customer ${e.count === 1 ? 'question as a heading' : 'questions as headings'} on the pages we read.` : 'We found no customer questions on the pages we read.',
      detail: `People ask AI full questions: how much, how long, is it safe. We found ${e.count ? `only ${e.count} as ${e.count === 1 ? 'a heading' : 'headings'}` : 'none'} on the pages we read.`,
      fix: `Add the 5 questions customers ask you most, each with an answer of 2 or 3 sentences.${c.questions.length ? ` Start with: ${c.questions.slice(0, 2).map((q) => `"${q}"`).join(' ')}` : ''}`,
    }),
  },
  trust: {
    title: 'Who you are and how to reach you',
    pass: () => 'It is easy to see who you are and how to reach you.',
    bad: (e) => {
      const missing = list(e.missing.map((m) => MISSING_TRUST[m]));
      return {
        saw: `We did not find ${missing || 'enough contact details'} on the pages we read.`,
        detail: `AI is more careful with a business it cannot identify. We did not find ${missing || 'enough contact details'} on the pages we read.`,
        fix: 'Link your About and Contact pages from the menu. Put your phone number and address in the footer.',
      };
    },
  },
  business_schema: {
    title: 'Business details in code',
    pass: () => 'Your site states its business name in a form that machines can read.',
    bad: (e, c) => ({
      saw: e.broken ? 'The block of code with your business details has an error.' : 'We found no business details in code on the pages we read.',
      detail: e.broken
        ? 'Your site has a block of code with business details, but it has an error, so machines cannot read it.'
        : 'A small block of code can state your name, address and phone number in a form that machines read without guessing. We did not find one. It helps AI and Google identify you. It is not proven to get you recommended.',
      fix: 'Ask your web person to add the block below to your homepage, and to add your phone number, address and opening hours to it.',
      code: schemaCode(c),
    }),
  },
  freshness: {
    title: 'Signs that the site is looked after',
    pass: (e) => `The newest date we found is ${dateWords(e.date)}.`,
    bad: (e) => ({
      detail: e.date && Number(e.date.slice(0, 4)) > e.year
        ? `Your footer says ${e.year}. The newest date we found is ${dateWords(e.date)}. The site can look abandoned.`
        : `Your footer says ${e.year}, and we found no newer date. The site can look abandoned.`,
      fix: 'Update the year in the footer. Then update your main service pages and show the date you did it.',
    }),
  },
  sitemap: {
    title: 'A list of your pages',
    pass: () => 'We found your sitemap.',
    bad: () => ({
      detail: 'A sitemap lists your pages for search tools. We did not find one in the usual places.',
      fix: 'Most website builders make one for you. Turn it on and add its address to robots.txt.',
    }),
  },
  canonical: {
    title: 'The page points to its own address',
    pass: () => 'Your homepage names its own address as the real one.',
    bad: (e) => ({
      detail: e.problem === 'other' ? `Your homepage tells search tools that the real page is ${one(e.url, 200)}.`
        : e.problem === 'several' ? 'Your homepage names two different addresses as the real one.'
          : 'Your homepage does not say which address is the real one. This is a small point.',
      fix: 'Set the canonical address of the homepage to the homepage itself.',
    }),
  },
};

function infoRow(check) {
  const e = check.evidence;
  if (check.id === 'training_bots') {
    if (!Array.isArray(e.names)) return null;
    return {
      title: 'AI training',
      detail: e.names.length
        ? 'Your site asks AI companies not to train on it. That is a fair choice. It does not remove you from ChatGPT or Claude search.'
        : 'Your site lets AI companies train on it. This is separate from AI search, and it is your choice.',
    };
  }
  if (typeof e.present !== 'boolean') return null;
  return {
    title: 'llms.txt file',
    detail: e.present ? 'You have an llms.txt file.' : 'You have no llms.txt file. That is fine: there is no good evidence that AI tools use it.',
  };
}

function stateText(site, host) {
  if (site.state === 'blocked') {
    return site.reason === 'BOT_PROTECTION'
      ? 'Your site asked our checker to prove that it is human, so we could not read it. Real AI bots may be let in. Ask your web person to confirm that OAI-SearchBot, Claude-SearchBot and PerplexityBot are allowed.'
      : 'Your site refused our checker, so we could not read it. Some sites only open in certain countries or for certain visitors. Ask your web person to confirm that AI search bots are allowed.';
  }
  switch (site.reason) {
    case 'DNS': return `We could not find a website at ${host}. Check the spelling.`;
    case 'CERT': return 'Your site has a problem with its security certificate, so we could not read it. Browsers warn visitors about this too.';
    case 'NOT_HTML': return `We did not find a normal web page at ${host}, so we could not check it.`;
    case 'TOO_HEAVY': return 'Your homepage is too large or too complex for our checker, so we could not read it.';
    case 'REDIRECTS': return 'Your site kept sending our checker from one address to the next, so we could not read it.';
    default: return 'Your site did not answer when we checked it.';
  }
}

function contextOf(ctx) {
  return {
    businessName: one(ctx.businessName) || one(ctx.host) || 'your business',
    service: inSentence(one(ctx.service)) || 'your service',
    area: one(ctx.area),
    host: one(ctx.host, 253),
    questions: (ctx.questions || []).map((q) => one(q, 240)).filter(Boolean),
  };
}

/** One warned or failed check for the list of fixes: { saw, action, code }, or null. */
function describeProblem(site, id, ctx = {}, statuses = ['warn', 'fail']) {
  const check = ((site && site.checks) || []).find((c) => c.id === id && statuses.includes(c.status));
  if (!check || !COPY[id]) return null;
  const { saw, detail, fix, code } = COPY[id].bad(check.evidence, contextOf(ctx), check.status);
  return { saw: saw || detail, action: fix, code: code || null };
}

/**
 * checkReadiness' result as the report's Readiness (lib/visibilityAudit/types.ts).
 * @param {object} site
 * @param {{ businessName, service, area, host, questions?: string[] }} ctx
 */
function renderReadiness(site, ctx = {}) {
  const c = contextOf(ctx);
  if (!site || !Array.isArray(site.checks)) {
    return { state: 'unreachable', stateText: 'We could not check your site this time.', passed: 0, counted: 0, unknown: 0, checks: [] };
  }
  const checks = [];
  for (const check of site.checks) {
    const base = { id: check.id, group: check.group, status: check.status, fix: null, code: null };
    if (check.group === 'info') {
      const row = check.status === 'info' ? infoRow(check) : null;
      if (row) checks.push({ ...base, ...row });
      continue;
    }
    const copy = COPY[check.id];
    if (!copy) continue;
    if (check.status === 'pass') checks.push({ ...base, title: copy.title, detail: copy.pass(check.evidence, c) });
    else if (check.status === 'warn' || check.status === 'fail') {
      const { detail, fix, code } = copy.bad(check.evidence, c, check.status);
      checks.push({ ...base, title: copy.title, detail, fix, code: code || null });
    } else if (site.state === 'ok') {
      checks.push({ ...base, title: copy.title, detail: check.evidence.cut ? 'We could not check this, because the page was too large to read to the end.' : 'We could not check this.' });
    }
  }
  const { pass, warn, fail, unknown } = site.counts;
  return {
    state: site.state,
    stateText: site.state === 'ok' ? null : stateText(site, c.host),
    passed: pass,
    counted: pass + warn + fail,
    unknown,
    checks,
  };
}

module.exports = { renderReadiness, describeProblem, schemaCode, listWords: list };
