'use strict';

/**
 * AI Audits: what a visitor or the agency typed, checked and cleaned
 * (aud/SPEC.md sections 3 and 4). One place, so the form, the "New audit"
 * dialog and every line of a batch follow the same rules.
 *
 * Every function either answers the clean value or throws
 * { status: 400, code: 'VALIDATION', field, message }. The message is shown
 * beside the field, also to a prospect, so it never names the platform.
 */

const { domainToASCII } = require('node:url');
const net = require('node:net');
const { COUNTRY_LOCALES } = require('../../config/locales');
const brandProfile = require('../aiTrackerBrandProfile');
const brandService = require('../brandService');
const reportEmailService = require('../reportEmailService');
const { registrableDomain } = require('../sitemapCrawlerService');
const { isBlockedHostname } = require('../ssrfGuard');
const config = require('./config');
const { isBrandedQuestion } = require('./questions');
const { plainLine } = require('./text');

const LIMITS = Object.freeze({
  serviceMin: 2,
  service: 80,
  area: 80,
  businessName: 120,
  questionMin: 8,
  question: 240, // like QUESTION_MAX in the app (ai-audits/components/SingleForm.tsx)
  contactName: 80,
  phone: 40,
  phoneDigits: 6,
  email: 254,
  consentText: 1000,
  consentPage: 500,
  attribution: 120,
  referrerHost: 253,
});

const WEBSITE_ERROR = 'Enter a website like example.com.';
// "co.uk" alone is where names are registered, not a website.
const SECOND_LEVEL_SUFFIX_RE = /^(?:co|com|net|org|gov|ac|edu|or|ne|go|in|mil|ltd|plc|sch|nic)\.[a-z]{2}$/;
const LINK_RE = /https?:|www\.|\S@\S/i;
const WORDS_RE = /\p{L}{2}/u;

function invalid(field, message) {
  return Object.assign(new Error(message), { status: 400, code: 'VALIDATION', field });
}

const chars = (s) => [...s].length;
const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
/** One clean line of at most `max` characters, or null. */
const lineOrNull = (v, max) => (typeof v === 'string' && plainLine(v, max)) || null;

// ─── The website ────────────────────────────────────────────────────────────

function isPublicSuffix(host) {
  const labels = host.split('.');
  if (labels.length !== 2 || !/^[a-z]{2}$/.test(labels[1])) return false;
  return SECOND_LEVEL_SUFFIX_RE.test(host) || registrableDomain(`x.${host}`) === `x.${host}`;
}

/** The bare host ("smith-plumbing.com") of what was typed or pasted. */
function readHost(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('website', 'Enter your website.');
  // Cut before the "user@" part of an address goes: an email is not a website.
  if (/^[^/?#]*[^/?#\s]@/.test(value.replace(/^[a-z][a-z0-9+.-]*:\/*/i, ''))) throw invalid('website', WEBSITE_ERROR);
  let host = brandProfile.normalizeDomainInput(value);
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(host)) {
    // domainToASCII would quietly cut "name.de<x>" down to a host.
    host = /^[\p{L}\p{M}\p{N}.-]+$/u.test(host) ? domainToASCII(host) : '';
  }
  if (!host || net.isIP(host) || !brandProfile.isValidHost(host) || isBlockedHostname(host)) throw invalid('website', WEBSITE_ERROR);
  if (isPublicSuffix(host)) throw invalid('website', 'Enter the full website, like example.co.uk.');
  if (brandService.platformHostnames().has(host)) throw invalid('website', 'This website cannot be checked. Enter the website of a business.');
  if (config.isDirectoryHost(host)) {
    throw invalid('website', 'This is a page on another site. Enter the website of the business itself.');
  }
  return host;
}

// ─── The business ───────────────────────────────────────────────────────────

function readService(value) {
  const service = typeof value === 'string' ? plainLine(value, 1000) : '';
  if (!service) throw invalid('service', 'Enter a service, like plumber or dental clinic.');
  if (chars(service) < LIMITS.serviceMin || chars(service) > LIMITS.service || !WORDS_RE.test(service)) {
    throw invalid('service', `Enter a service in ${LIMITS.serviceMin} to ${LIMITS.service} characters.`);
  }
  if (LINK_RE.test(service)) throw invalid('service', 'Write the service in words, like plumber or dental clinic.');
  return service;
}

function readArea(value) {
  const area = typeof value === 'string' ? plainLine(value, 1000) : '';
  if (!area) return null;
  if (chars(area) < 2 || chars(area) > LIMITS.area || !/[\p{L}\p{N}]{2}/u.test(area) || LINK_RE.test(area)) {
    throw invalid('area', `Enter a city or area in 2 to ${LIMITS.area} characters.`);
  }
  return area;
}

function readCountry(value) {
  const typed = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const code = typed === 'UK' ? 'GB' : typed;
  if (!Object.hasOwn(COUNTRY_LOCALES, code)) throw invalid('countryCode', 'Choose a country from the list.');
  return code;
}

/** The visitor's own question (max 1) or the agency's list. */
function readQuestions(raw, { source, host, businessName, service, area }) {
  const form = source === 'form';
  const field = form ? 'question' : 'questions';
  const given = form && !Array.isArray(raw.questions) ? [raw.question] : raw.questions;
  if (given == null) return [];
  if (!Array.isArray(given)) throw invalid(field, 'Send the questions as a list.');
  const out = [];
  for (const item of given) {
    if (item == null || item === '') continue;
    const text = typeof item === 'string' ? plainLine(item, 2000) : '';
    if (!text) {
      if (typeof item === 'string') continue;
      throw invalid(field, 'Each question must be text.');
    }
    if (chars(text) < LIMITS.questionMin || chars(text) > LIMITS.question || !WORDS_RE.test(text)) {
      throw invalid(field, `Write a question of ${LIMITS.questionMin} to ${LIMITS.question} characters.`);
    }
    if (LINK_RE.test(text)) throw invalid(field, 'Write the question in words, without links or email addresses.');
    // A question that names the business always "finds" it.
    if (isBrandedQuestion(text, { host, businessName, service, area })) {
      throw invalid(field, 'Leave the business name out. Ask what a new customer would ask.');
    }
    if (!out.some((q) => q.toLowerCase() === text.toLowerCase())) out.push(text);
  }
  const max = form ? 1 : config.QUESTION_COUNT;
  if (out.length > max) throw invalid(field, max === 1 ? 'Write one question.' : `Write up to ${max} questions.`);
  return out;
}

/**
 * The business to check.
 * @param {object} raw { website | host, businessName, service, area, countryCode, questions | question }
 * @param {{ source: 'form'|'agency' }} options
 * @returns {{ host, businessName, service, area, countryCode, customQuestions }}
 */
function readInput(raw, { source = 'agency' } = {}) {
  const r = plainObject(raw);
  const host = readHost(r.website == null ? r.host : r.website);
  const businessName = lineOrNull(r.businessName, LIMITS.businessName);
  const service = readService(r.service);
  const area = readArea(r.area);
  const countryCode = readCountry(r.countryCode);
  const customQuestions = readQuestions(r, { source, host, businessName, service, area });
  return { host, businessName, service, area, countryCode, customQuestions };
}

// ─── The person ─────────────────────────────────────────────────────────────

/** @returns {{ email, contactName, phone }} an email is needed on the form only */
function readContact(raw, { source = 'agency' } = {}) {
  const r = plainObject(raw);
  const form = source === 'form';
  const email = reportEmailService.normalizeEmail(r.email);
  if (!email) {
    if (form) throw invalid('email', 'Enter your email address.');
  } else if (!reportEmailService.isValidEmail(email)) {
    throw invalid('email', 'Enter a full email address, like name@example.com.');
  }

  const typedName = r.contactName == null ? r.name : r.contactName;
  const contactName = typeof typedName === 'string' ? plainLine(typedName, 1000) : '';
  // Our emails greet people by it, so it must not carry a link for a spammer.
  if (chars(contactName) > LIMITS.contactName || LINK_RE.test(contactName)) {
    throw invalid(form ? 'name' : 'contactName', `Enter a name of up to ${LIMITS.contactName} characters.`);
  }

  const phone = typeof r.phone === 'string' ? plainLine(r.phone, 1000) : '';
  if (phone && (chars(phone) > LIMITS.phone || !/^[\d\s+().,/#x-]+(?:ext\.?\s*\d+)?$/i.test(phone)
    || phone.replace(/\D/g, '').length < LIMITS.phoneDigits)) {
    throw invalid('phone', 'Enter a full phone number, or leave it empty.');
  }
  return { email: email || null, contactName: contactName || null, phone: phone || null };
}

/** What the visitor ticked and the text beside it. Never throws. */
function readConsent(raw) {
  const r = plainObject(raw);
  return {
    marketing: r.marketing === true,
    // Kept as it was shown: this is the record of what they agreed to.
    text: (typeof r.text === 'string' && r.text.trim().slice(0, LIMITS.consentText)) || null,
    page: lineOrNull(r.page, LIMITS.consentPage),
  };
}

/** Where the visit came from: short plain strings. Never throws. */
function readAttribution(raw) {
  const r = plainObject(raw);
  return {
    source: lineOrNull(r.source, LIMITS.attribution),
    medium: lineOrNull(r.medium, LIMITS.attribution),
    campaign: lineOrNull(r.campaign, LIMITS.attribution),
    referrerHost: lineOrNull(r.referrerHost, LIMITS.referrerHost),
    embedded: r.embedded === true,
  };
}

module.exports = { readInput, readContact, readConsent, readAttribution, readHost, invalid, LIMITS };
