/*
 * AI Visits visitor tag: readable source (aiv/SPEC.md section 5, decision D5).
 *
 * Counts people that an AI assistant sent to the site. It sends one small
 * beacon when the visitor came from an AI assistant (the referrer host is on
 * the list) or the link was tagged with an AI utm_source. Every other visit
 * sends nothing. Bots are counted by the server trackers, never here.
 * A reload, or a Back or Forward visit to the page, is the same visit again
 * and sends nothing (the referrer is still the AI assistant then). The
 * install check (utm_source=aiv-check) is always sent.
 *
 * Install: <script async src="https://INGEST_BASE/t.js" data-key="aiv_pk_..."></script>
 * The beacon goes to the same base: the trailing /t.js of the script URL
 * becomes /b (the query string is ignored).
 *
 * Privacy: no cookies, no storage, no identifiers. The beacon carries the
 * public site key, the page path (no query string), the referrer host, the
 * utm_source value and the page host.
 *
 * services/aiVisits/tagScript.js serves this file compact. It replaces the
 * AIV_REF placeholder regex with one built from services/aiReferrers.js
 * (hosts: exact, "www." optional; domains: the domain or any subdomain), then
 * removes the comments and the indentation. Rules for this file: keep every
 * comment on its own line, end every statement with a semicolon, write ES5
 * so old browsers skip the tag quietly. The served tag must stay under 1600
 * bytes, so variables are declared together.
 */
(function (w, d) {
  try {
    // Run once per page, even when the tag is on the page twice.
    if (w.__aivTag) return;
    w.__aivTag = 1;
    // aiRef: referrer hosts of AI assistants. aiUtm: utm_source values that name one (any case).
    var aiRef = /AIV_REF/,
      aiUtm = /chatgpt|openai|perplexity|gemini|copilot|claude|grok|deepseek|mistral/,
      tag = d.currentScript || d.querySelector('script[data-key][src*="/t.js"]'),
      src = String(tag && tag.src || '').split(/[?#]/)[0],
      url = src.replace(/\/t\.js$/, '/b'),
      key = tag && tag.getAttribute('data-key'),
      loc = w.location,
      host = String(loc.hostname || '').toLowerCase(),
      ref = '',
      utm = '',
      a, b, m;
    if (!key || url === src) return;
    try {
      // The URL parser gives the host name in lower case.
      ref = new URL(d.referrer).hostname;
    } catch (e) {}
    // A click from another page of the same site (or a subdomain) is not a new visit.
    a = ref.replace(/^www\./, '');
    b = host.replace(/^www\./, '');
    if (a && (a === b || a.slice(-b.length - 1) === '.' + b || b.slice(-a.length - 1) === '.' + a)) return;
    m = /[?&]utm_source=([^&#]*)/i.exec(loc.search || '');
    if (m) {
      try {
        utm = decodeURIComponent(m[1].replace(/\+/g, ' '));
      } catch (e) {
        utm = m[1];
      }
    }
    utm = utm.toLowerCase().slice(0, 100);
    if (!(utm === 'aiv-check' || aiUtm.test(utm) || aiRef.test(ref))) return;
    // A reload or a Back or Forward visit is the same visit again. Of the navigation types
    // (navigate, reload, back_forward, prerender) only those two start with r or b.
    // Browsers without navigation timing throw here, and the visit counts.
    try {
      if (utm !== 'aiv-check' && /^[rb]/.test(w.performance.getEntriesByType('navigation')[0].type)) return;
    } catch (e) {}
    var body = JSON.stringify({ k: key, p: String(loc.pathname || '/').slice(0, 512), r: ref, u: utm, h: host }),
      nav = w.navigator;
    if (nav && nav.sendBeacon && nav.sendBeacon(url, new Blob([body], { type: 'text/plain' }))) return;
    if (w.fetch) w.fetch(url, { method: 'POST', body: body, keepalive: true, mode: 'no-cors', credentials: 'omit' }).catch(function () {});
  } catch (e) {}
})(window, document);
