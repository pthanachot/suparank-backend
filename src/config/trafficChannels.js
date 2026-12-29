'use strict';

/**
 * Where a visitor came from, in seven words. First match wins, in the order of
 * CHANNELS. AI comes before search, so gemini.google.com is an assistant.
 */
const CHANNELS = Object.freeze([
  { key: 'ads', label: 'Ads' },
  { key: 'newsletter', label: 'Newsletter' },
  { key: 'ai', label: 'AI assistant' },
  { key: 'search', label: 'Search' },
  { key: 'social', label: 'Social' },
  { key: 'referral', label: 'Referral' },
  { key: 'direct', label: 'Direct' },
]);

const PAID = new Set(['cpc', 'ppc', 'paid', 'paidsearch', 'paidsocial', 'display']);

// Whole hosts. They match themselves and everything below them.
const AI_HOSTS = ['chatgpt.com', 'openai.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com',
  'meta.ai', 'grok.com', 'chat.deepseek.com', 'chat.mistral.ai', 'you.com', 'phind.com'];
// Names as they appear in utm_source.
const AI_NAMES = new Set(['chatgpt', 'openai', 'perplexity', 'claude', 'gemini', 'copilot', 'meta-ai', 'grok', 'deepseek', 'mistral', 'phind']);

const SEARCH_NAMES = new Set(['google', 'bing', 'duckduckgo', 'yahoo', 'ecosia', 'brave', 'baidu', 'yandex', 'naver', 'startpage', 'qwant']);

const SOCIAL_HOSTS = ['lnkd.in', 'x.com', 't.co', 'youtu.be', 'fb.com'];
const SOCIAL_NAMES = new Set(['facebook', 'instagram', 'linkedin', 'twitter', 'reddit', 'youtube', 'tiktok', 'pinterest', 'threads']);

const below = (host, list) => list.some((h) => host === h || host.endsWith(`.${h}`));

// google.co.uk, search.yahoo.co.jp: the name stands right before the ending.
// The ending is one or two short words, so google.evil-shop.com does not match.
const ENDING = /^(.+?)((?:\.(?:com|co|net|org|ne|or))?\.[a-z]{2,6})$/;
function siteName(host) {
  const m = ENDING.exec(host);
  return m ? m[1].split('.').pop() : '';
}

const isAi = (s) => below(s, AI_HOSTS) || AI_NAMES.has(s);
const isSearch = (s) => SEARCH_NAMES.has(s) || SEARCH_NAMES.has(siteName(s));
const isSocial = (s) => s === 'x' || below(s, SOCIAL_HOSTS) || SOCIAL_NAMES.has(s) || SOCIAL_NAMES.has(siteName(s));

/**
 * @param {{ us?: string, um?: string, rh?: string, ad?: number }} first  first touch of a visitor
 * @returns {'ads'|'newsletter'|'ai'|'search'|'social'|'referral'|'direct'}
 */
function channelOf({ us = '', um = '', rh = '', ad = 0 } = {}) {
  const from = [us, rh].filter(Boolean);
  if (ad || PAID.has(um)) return 'ads';
  if (us === 'newsletter' || um === 'email') return 'newsletter';
  if (from.some(isAi)) return 'ai';
  if (um === 'organic' || from.some(isSearch)) return 'search';
  if (um === 'social' || from.some(isSocial)) return 'social';
  return from.length ? 'referral' : 'direct';
}

const labelOf = (key) => CHANNELS.find((c) => c.key === key)?.label || null;

module.exports = { CHANNELS, channelOf, labelOf };
