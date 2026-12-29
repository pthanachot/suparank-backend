'use strict';

/**
 * One icon of one website: what its home page names, then /favicon.ico, then
 * the icon service of Google (it gets the name of the website, nothing else).
 *
 *  fetchIcon('example.com') -> { status: 'ok' | 'none' | 'failed', icon: { key, mime, bytes, source } | null }
 */

const crypto = require('crypto');
const { fetchUrl: safeFetch } = require('../publicFetch/fetcher');
const { readHome, MARKETS } = require('./homePage');
const { readImage, MAX_BYTES } = require('./images');

const TRIES = 3; // icons of the page
const WANTED_SIDE = 96; // sharp at 20 px on every screen and in a PDF, and still small
const IMAGE_ACCEPT = 'image/png,image/webp,image/jpeg,image/x-icon,image/*;q=0.8';

// The stand-in of a website builder is not the logo of the website.
const BUILDER_ICON = /w-logo-blue|\/i\/favicon\.ico$|pfavico\.ico|default-favicon|\/favicons?\/default|wp-content\/mu-plugins\/|static\.licdn\.com\/default/i;
// Google's grey globe for "no icon" (16 px and 64 px).
const GLOBES = new Set(['b8a0bf372c762e966cc99ede8682bc71', '3ca64f83fdcf25135d87e08af65e68c9']);

const hashOf = (text, bytes) => crypto.createHash('sha256').update(text).update('\n').update(bytes).digest('hex').slice(0, 32);
const googleUrl = (domain) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;

/** 32 to 192 first, the closest to WANTED_SIDE before the others. */
function inOrder(icons) {
  const far = ({ side }) => (side >= 32 && side <= 192 ? Math.abs(side - WANTED_SIDE) : 1000 + Math.abs(side - WANTED_SIDE));
  const seen = new Set();
  return [...icons].sort((a, b) => far(a) - far(b)).filter((i) => !seen.has(i.url) && seen.add(i.url)).slice(0, TRIES);
}

async function fetchIcon(domain, { fetchUrl = safeFetch } = {}) {
  const picture = async (url, source) => {
    const res = await fetchUrl(url, { accept: IMAGE_ACCEPT, maxBytes: MAX_BYTES + 1, timeoutMs: 8000, maxRedirects: 5 });
    if (res.error || res.status !== 200 || res.truncated || BUILDER_ICON.test(url) || BUILDER_ICON.test(res.finalUrl)) return null;
    const image = readImage(res.body);
    if (!image || GLOBES.has(crypto.createHash('md5').update(res.body).digest('hex'))) return null;
    return { key: hashOf(domain, res.body), mime: image.mime, bytes: res.body, source };
  };

  const home = await readHome(domain, { fetchUrl });
  // A name that is for sale shows the logo of who sells it.
  if (home.parked && (home.site !== domain || MARKETS.has(home.site))) return { status: 'none', icon: null };

  for (const { url } of inOrder(home.icons)) {
    const icon = await picture(url, 'page');
    if (icon) return { status: 'ok', icon };
  }
  if (home.ok) {
    const icon = await picture(new URL('/favicon.ico', home.url).href, 'favicon');
    if (icon) return { status: 'ok', icon };
  }
  const icon = await picture(googleUrl(domain), 'google');
  if (icon) return { status: 'ok', icon };
  return { status: home.ok ? 'none' : 'failed', icon: null };
}

module.exports = { fetchIcon, inOrder, hashOf, googleUrl };
