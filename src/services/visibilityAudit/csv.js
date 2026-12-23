'use strict';

/**
 * AI Audits: the leads as a CSV file. Visitors typed most of it, and the file
 * is opened in Excel, so a cell that a spreadsheet would run as a formula gets
 * an apostrophe in front.
 */

// After spaces too: Excel trims them before it looks for a formula.
const FORMULA_START = /^\s*[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
/** So Excel reads the file as UTF-8. */
const BOM = '\uFEFF';

/** One RFC 4180 field that no spreadsheet runs. */
function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  return /[",\n\r;]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const csvLine = (cells) => `${cells.map(csvCell).join(',')}\r\n`;

const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : '');
const yesNo = (value) => (value ? 'yes' : 'no');

/** Header and value of each column. `x` is { reportUrl, outreach } for a lead whose report opens. */
const COLUMNS = [
  ['Added', (l) => day(l.createdAt)],
  ['Business', (l) => l.businessName],
  ['Website', (l) => l.host],
  ['Service', (l) => l.service],
  ['City or area', (l) => l.area],
  ['Country', (l) => l.countryCode],
  ['Contact name', (l) => l.contactName],
  ['Email', (l) => l.email],
  ['Phone', (l) => l.phone],
  ['Came from', (l) => (l.source === 'form' ? 'your page' : 'your team')],
  ['Status', (l) => l.status],
  ['Client', (l) => yesNo(l.convertedWorkspaceId)],
  ['Audit', (l) => (l.waiting ? 'waiting' : l.latest && l.latest.state)],
  ['Score', (l) => l.latest && l.latest.score],
  ['Named in answers', (l) => l.latest && l.latest.named],
  ['Answers counted', (l) => l.latest && l.latest.measured],
  ['Named most', (l) => l.latest && l.latest.topRival],
  ['Named most in answers', (l) => l.latest && l.latest.topRivalNamed],
  ['Audit date', (l) => day(l.latest && l.latest.finishedAt)],
  ['Report link', (l, x) => x.reportUrl],
  // For a mail tool: the same text as "Message to send" on the lead.
  ['Subject', (l, x) => x.outreach && x.outreach.subject],
  ['Message', (l, x) => x.outreach && x.outreach.body],
  ['Report opened', (l) => l.reportViews || 0],
  ['Last opened', (l) => day(l.lastViewedAt)],
  ['Booking clicked', (l) => day(l.bookingClickedAt)],
  ['Marketing consent', (l) => yesNo(l.consent && l.consent.marketing)],
  ['Consent date', (l) => day(l.consent && l.consent.at)],
  ['Do not contact', (l) => yesNo(l.doNotContact)],
  ['One customer is worth', (l) => l.customerValue],
  ['Currency', (l) => l.currency],
  ['UTM source', (l) => l.attribution && l.attribution.source],
  ['UTM medium', (l) => l.attribution && l.attribution.medium],
  ['UTM campaign', (l) => l.attribution && l.attribution.campaign],
  ['Referrer', (l) => l.attribution && l.attribution.referrerHost],
  ['Notes', (l) => l.notes],
];

const headerLine = () => BOM + csvLine(COLUMNS.map(([title]) => title));
const leadLine = (lead, extra = {}) => csvLine(COLUMNS.map(([, read]) => read(lead, extra)));

module.exports = { csvCell, csvLine, headerLine, leadLine, COLUMNS };
