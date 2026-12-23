'use strict';

/**
 * AI Audits: reading what an agency user typed (page settings, a lead, the
 * note on a report). Every reader answers the clean value, null for "empty",
 * or throws a refusal that names the form field.
 *
 * Agency text is shown to prospects, so tags, control and direction characters
 * go and long dashes become short ones (aud/SPEC.md D17).
 */

const { plainLine } = require('./text');
const { normalizeEmail, isValidEmail } = require('../reportEmailService');
const { COUNTRY_LOCALES } = require('../../config/locales');

const URL_MAX = 2048;

/** An error the controller answers as { error, code, ...extra } with this status. */
function refusal(status, code, message, extra) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.refusal = true;
  if (extra) err.extra = extra;
  return err;
}

const invalid = (field, message) => refusal(400, 'VALIDATION', message, { field });

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function asString(value, field) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw invalid(field, 'Enter text here.');
  return value;
}

function capped(text, max, field) {
  if (text.length > max) throw invalid(field, `Use ${max.toLocaleString('en-US')} characters or fewer.`);
  return text || null;
}

/** One line of text. */
function readLine(value, max, field) {
  const raw = asString(value, field);
  return capped(plainLine(raw, raw.length), max, field);
}

/** Text with line breaks: at most one empty line between paragraphs. */
function readText(value, max, field) {
  const raw = asString(value, field).replace(/\r\n?/g, '\n');
  const text = raw.split('\n').map((line) => plainLine(line, line.length)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return capped(text, max, field);
}

/** A full https address of a public site, without a login in it. */
function readHttpsUrl(value, field) {
  const raw = asString(value, field).trim();
  if (!raw) return null;
  let url = null;
  try {
    url = new URL(raw);
  } catch {
    // Not an address: refused below.
  }
  if (!url || url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password) {
    throw invalid(field, 'Enter a full link that starts with https://.');
  }
  // The parsed form: line breaks and quotes in a pasted link are gone.
  if (raw.length > URL_MAX || url.href.length > URL_MAX) throw invalid(field, 'This link is too long.');
  return url.href;
}

function readEmail(value, field) {
  const email = normalizeEmail(asString(value, field));
  if (!email) return null;
  if (!isValidEmail(email)) throw invalid(field, 'Enter a full email address.');
  return email;
}

/** A country we can scan in, as its two letters. */
function readCountry(value, field) {
  const raw = asString(value, field).trim().toUpperCase();
  const code = raw === 'UK' ? 'GB' : raw;
  if (!Object.prototype.hasOwnProperty.call(COUNTRY_LOCALES, code)) throw invalid(field, 'Choose a country from the list.');
  return code;
}

function readBoolean(value, field) {
  if (typeof value !== 'boolean') throw invalid(field, 'Choose on or off.');
  return value;
}

function readChoice(value, choices, field) {
  if (!choices.includes(value)) throw invalid(field, 'Choose one of the options.');
  return value;
}

module.exports = {
  refusal, invalid, isPlainObject, readLine, readText, readHttpsUrl, readEmail, readCountry, readBoolean, readChoice, URL_MAX,
};
