/**
 * Provider registry (pub/SPEC.md D2, D7, section 4).
 *
 * Adapters live next to this file as <id>.js and are loaded lazily on first
 * use, then cached. A missing adapter file is not an error: getAdapter
 * returns null, so the rest of the module (and its tests) works while the
 * adapters are still being written. Tests can swap an adapter in with
 * __setTestAdapter.
 */

const fs = require('fs');
const path = require('path');
const { PROVIDER_NAMES } = require('../errors');

const PROVIDER_IDS = Object.freeze(['wordpress', 'webflow', 'shopify', 'hubspot', 'wix']);

// Pinned API versions (D7). The adapter's meta.apiVersion wins; these are the
// fallback while an adapter is missing and the value the monitor compares to.
const PINNED_VERSIONS = Object.freeze({
  wordpress: 'wp/v2',
  webflow: 'v2',
  shopify: '2026-10',
  hubspot: '2026-09',
  wix: 'v3',
});

const cache = new Map();
const testAdapters = new Map();
const loadFailuresLogged = new Set();

function isProviderId(id) {
  return typeof id === 'string' && PROVIDER_IDS.includes(id);
}

/** The adapter object for `id`, or null (unknown id, file missing, or failed to load). */
function getAdapter(id) {
  if (!isProviderId(id)) return null;
  if (testAdapters.has(id)) return testAdapters.get(id);
  if (cache.has(id)) return cache.get(id);
  const file = path.join(__dirname, `${id}.js`);
  if (!fs.existsSync(file)) return null;
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const adapter = require(file);
    cache.set(id, adapter);
    return adapter;
  } catch (err) {
    // A broken adapter must not take the whole registry down. Log once.
    if (!loadFailuresLogged.has(id)) {
      loadFailuresLogged.add(id);
      console.error(`[publish] the ${id} adapter failed to load: ${(err && err.message) || err}`);
    }
    return null;
  }
}

/** Every adapter that loads, in PROVIDER_IDS order. */
function listAdapters() {
  return PROVIDER_IDS.map(getAdapter).filter(Boolean);
}

/** 'hubspot' -> 'HubSpot'. Unknown ids come back unchanged. */
function providerName(id) {
  return PROVIDER_NAMES[id] || (id ? String(id) : '');
}

/** The API version we pin for `id` (adapter meta first, then the constant). */
function pinnedVersion(id) {
  const adapter = getAdapter(id);
  const fromMeta = adapter && adapter.meta && adapter.meta.apiVersion;
  return fromMeta || PINNED_VERSIONS[id] || null;
}

/** Tests: use `adapter` for `id`; null or undefined removes the override. */
function __setTestAdapter(id, adapter) {
  if (adapter == null) testAdapters.delete(id);
  else testAdapters.set(id, adapter);
}

function __resetTestAdapters() {
  testAdapters.clear();
}

module.exports = {
  PROVIDER_IDS,
  PINNED_VERSIONS,
  isProviderId,
  getAdapter,
  listAdapters,
  providerName,
  pinnedVersion,
  __setTestAdapter,
  __resetTestAdapters,
};
