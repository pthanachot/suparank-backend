'use strict';

// Countries a monitor's Google market can be (DataForSEO location codes and
// each country's default language). Dependency-free config, like this file.
const { COUNTRY_LOCALES, SUPPORTED_LANGUAGES } = require('./locales');

/**
 * The AI Tracker's engines: one list for the scan engine, the controller's
 * validation, the Mongoose enums and the client report. Order is the display
 * order everywhere.
 *
 * ai_overview / ai_mode are Google's AI surfaces, read through DataForSEO's
 * SERP API (there is no Google API for them). They need DATAFORSEO_LOGIN and
 * DATAFORSEO_PASSWORD (see aiTrackerScanEngine.getAvailablePlatforms), and
 * TRACKER_GOOGLE_ENGINES=off (or false / 0) turns both off.
 */
const PLATFORMS = Object.freeze([
  Object.freeze({ id: 'chatgpt', name: 'ChatGPT' }),
  Object.freeze({ id: 'gemini', name: 'Gemini' }),
  Object.freeze({ id: 'claude', name: 'Claude' }),
  Object.freeze({ id: 'perplexity', name: 'Perplexity' }),
  Object.freeze({ id: 'ai_overview', name: 'AI Overviews', fullName: 'Google AI Overviews' }),
  Object.freeze({ id: 'ai_mode', name: 'AI Mode', fullName: 'Google AI Mode' }),
]);

const PLATFORM_IDS = Object.freeze(PLATFORMS.map((p) => p.id));

/** Engines read through DataForSEO (Google's AI surfaces). */
const GOOGLE_PLATFORM_IDS = Object.freeze(['ai_overview', 'ai_mode']);

/** Display name of an engine id (the id itself when unknown). */
function platformName(id) {
  const p = PLATFORMS.find((x) => x.id === id);
  return p ? p.name : id;
}

/** Full display name (client reports): "Google AI Overviews"; else the name. */
function platformFullName(id) {
  const p = PLATFORMS.find((x) => x.id === id);
  return p ? (p.fullName || p.name) : id;
}

const GOOGLE_DEFAULT_LOCATION_CODE = 2840; // United States
const GOOGLE_DEFAULT_LANGUAGE_CODE = 'en';

/** A country code a monitor's Google market can be ('US', 'DE', ...), or ''. */
function googleCountryOf(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return code && Object.prototype.hasOwnProperty.call(COUNTRY_LOCALES, code) ? code : '';
}

/**
 * The Google market both Google surfaces are asked in, shared by the scan and
 * the dashboard (which shows "Google results for <label>").
 *  - `tracker.googleCountry` (D9, set when the monitor is created, fixed
 *    afterwards): that country, in its default language (config/locales).
 *  - otherwise the server default: the United States in English;
 *    TRACKER_GOOGLE_LOCATION_CODE and TRACKER_GOOGLE_LANGUAGE_CODE
 *    (DataForSEO codes) override it. A location that is not a positive whole
 *    number falls back to the default (DataForSEO would reject it on every
 *    prompt).
 * Pure (env and config reads), so models and controllers can use it without
 * loading the scan engine (which re-exports it). Returns
 * { locationCode, languageCode, label, country } (country null for an env
 * override that is not a known country).
 */
/** "English" for 'en'; the code itself for a language not in the list. */
function languageLabel(code) {
  const lang = SUPPORTED_LANGUAGES.find((l) => l.code === code);
  return lang ? lang.label : code;
}

function googleMarket(tracker = null) {
  const country = googleCountryOf(tracker && tracker.googleCountry);
  if (country) {
    const e = COUNTRY_LOCALES[country];
    return {
      locationCode: e.locationCode,
      languageCode: e.languageCode,
      label: `${e.countryName}, ${languageLabel(e.languageCode)}`,
      country,
    };
  }
  const loc = Number(process.env.TRACKER_GOOGLE_LOCATION_CODE);
  const locationCode = Number.isInteger(loc) && loc > 0 ? loc : GOOGLE_DEFAULT_LOCATION_CODE;
  const languageCode = String(process.env.TRACKER_GOOGLE_LANGUAGE_CODE || '').trim() || GOOGLE_DEFAULT_LANGUAGE_CODE;
  const known = Object.keys(COUNTRY_LOCALES).find((c) => COUNTRY_LOCALES[c].locationCode === locationCode) || null;
  // Review fix: an env override that is a known country reads like a
  // monitor's own market ("Germany, German", "Germany, English"). Only a
  // location code outside the country list keeps the raw codes.
  const label = locationCode === GOOGLE_DEFAULT_LOCATION_CODE && languageCode === GOOGLE_DEFAULT_LANGUAGE_CODE
    ? 'United States, English'
    : known
      ? `${COUNTRY_LOCALES[known].countryName}, ${languageLabel(languageCode)}`
      : `location ${locationCode}, ${languageCode}`;
  return { locationCode, languageCode, label, country: known };
}

/** TRACKER_GOOGLE_ENGINES=off / false / 0: the kill switch for both Google engines. */
function googleEnginesSwitchedOff() {
  return /^(off|false|0)$/i.test(String(process.env.TRACKER_GOOGLE_ENGINES || '').trim());
}

// ─── Tracker 2.0 engine sources (T4, tracker2-engines lane) ─────────────────
// ChatGPT and Gemini are read from the real apps through DataForSEO's LLM
// Scraper (label "App"); their own APIs stay as a tested fallback (label
// "API"). Claude and Perplexity are API only; the Google surfaces are
// DataForSEO SERP reads (label "App"). Pure env reads, like the rest of this file.

/** Engines the DataForSEO LLM Scraper can answer for. */
const SCRAPER_PLATFORM_IDS = Object.freeze(['chatgpt', 'gemini']);

/** Both DataForSEO credentials are set (LLM Scraper and Google surfaces). */
function dataForSeoConfigured() {
  return !!(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD);
}

/**
 * The engines asked through the LLM Scraper first: TRACKER_SCRAPER_ENGINES
 * (comma list, default "chatgpt,gemini"; "off" / "none" / "false" / "0" = none).
 * Unknown ids are ignored.
 */
function scraperEngines() {
  const raw = process.env.TRACKER_SCRAPER_ENGINES;
  if (raw == null || String(raw).trim() === '') return [...SCRAPER_PLATFORM_IDS];
  if (/^(off|none|false|0)$/i.test(String(raw).trim())) return [];
  const want = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return SCRAPER_PLATFORM_IDS.filter((id) => want.includes(id));
}

/** This engine is asked through the LLM Scraper first (listed and credentials set). */
function scraperOnFor(id) {
  return dataForSeoConfigured() && scraperEngines().includes(id);
}

/** TRACKER_API_FALLBACK (default on): a failed scraper answer may fall back to the engine's API. */
function apiFallbackOn() {
  return !/^(off|false|0|no)$/i.test(String(process.env.TRACKER_API_FALLBACK || '').trim());
}

/**
 * The market the DataForSEO engines (LLM Scraper and Google surfaces) are asked
 * in: one market for all four, the monitor's (googleCountry) else the server
 * default. Same value as googleMarket(); the plan's name for it.
 */
function trackerMarket(tracker = null) {
  return googleMarket(tracker);
}

module.exports = {
  // Tracker 2.0 engine sources (tracker2-engines lane)
  SCRAPER_PLATFORM_IDS,
  dataForSeoConfigured,
  scraperEngines,
  scraperOnFor,
  apiFallbackOn,
  trackerMarket,
  PLATFORMS,
  PLATFORM_IDS,
  GOOGLE_PLATFORM_IDS,
  platformName,
  platformFullName,
  googleMarket,
  googleCountryOf,
  googleEnginesSwitchedOff,
};
