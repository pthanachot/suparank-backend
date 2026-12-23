/**
 * The emails of AI Audits (aud/SPEC.md D10, D16). This module answers "may we
 * send it" and "what does it say"; events.js decides when.
 *
 *  - sendReportReady: to the prospect, once, when the report they asked for is
 *    ready. The agency's brand, a stop link, the agency's postal address. The
 *    only thing in it that was typed on the form is the website's host: with
 *    free text the form would be a way to mail strangers.
 *    One address gets 3 a day per agency (sentAlready). All prospects of one
 *    agency together, and of the whole platform, have a daily cap as well
 *    (takeFromCaps), whatever started the audit.
 *  - sendAgencyEmail: to the agency owner and full-access admins. A sales
 *    note: the result, the top rival, the first fix, how to reach the person
 *    and one line to say. Booking clicks use the same template with two lines.
 *
 * Stop token (no storage): payload = base64url({ o: orgId, e: email }), then
 * '.' and an HMAC with its own key label, so a token of another email type can
 * never work here. It does not expire, like the address it names.
 *
 * Collaborators are called through their module objects so tests can stub
 * them (repo convention). Addresses and websites never go to the logs.
 */

const crypto = require('crypto');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const VisibilityAuditSuppression = require('../../models/VisibilityAuditSuppression');
const Workspace = require('../../models/Workspace');
const brandService = require('../brandService');
const emailIdentityService = require('../emailIdentityService');
const publicToolsService = require('../publicToolsService');
const reportEmailService = require('../reportEmailService');
const emailPortalController = require('../../controllers/emailPortalController');
const emailService = require('../../utils/emailService');
const { htmlEscape, subjectSafe } = require('../../utils/htmlEscape');
const { FONT_STACK } = require('../../utils/emailTheme');
const brand = require('./brand');
const config = require('./config');
const { factsOf } = require('./facts');
const { inSentence } = require('./text');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
/** Emails a day to the agency about leads that wait, and about repeated checks. Not taken from its 20. */
const AGENCY_SIDE_EMAILS_PER_DAY = 5;
const { normalizeEmail, isValidEmail, maskEmail } = reportEmailService;

// ─── Stop emails ────────────────────────────────────────────────

const TOKEN_RE = /^[A-Za-z0-9_-]{1,800}\.[A-Za-z0-9_-]{43}$/;
const OBJECT_ID_RE = /^[0-9a-f]{24}$/;

function stopSignature(payload) {
  const root = process.env.REPORT_UNSUBSCRIBE_SECRET || process.env.ACCESS_TOKEN_SECRET || '';
  if (!root) throw new Error('No REPORT_UNSUBSCRIBE_SECRET or ACCESS_TOKEN_SECRET configured');
  const key = crypto.createHash('sha256').update(`visibility-audit-stop:${root}`).digest();
  return crypto.createHmac('sha256', key).update(payload).digest('base64url');
}

function signStopToken(orgId, email) {
  const payload = Buffer.from(JSON.stringify({ o: String(orgId), e: normalizeEmail(email) }), 'utf8').toString('base64url');
  return `${payload}.${stopSignature(payload)}`;
}

/** { organizationId, email } of a genuine token, else null. Never throws. */
function verifyStopToken(token) {
  try {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const [payload, signature] = token.split('.');
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(stopSignature(payload)))) return null;
    const { o, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!OBJECT_ID_RE.test(String(o)) || !isValidEmail(e) || e !== normalizeEmail(e)) return null;
    return { organizationId: o, email: e };
  } catch {
    return null;
  }
}

/** What the stop page shows, or null for a link that is not ours. */
async function stopInfo(token) {
  const t = verifyStopToken(token);
  if (!t) return null;
  const stopped = Boolean(await VisibilityAuditSuppression.exists(t));
  return { ...t, emailMasked: maskEmail(t.email), stopped };
}

/** Stop this agency's audit emails to the address. Safe to repeat. */
async function stop(token) {
  const t = verifyStopToken(token);
  if (!t) return null;
  try {
    await VisibilityAuditSuppression.updateOne(t, { $setOnInsert: t }, { upsert: true });
  } catch (err) {
    // Two clicks at once: the unique index lets one insert win.
    if (!err || err.code !== 11000) throw err;
  }
  return { ok: true };
}

// ─── Sending ────────────────────────────────────────────────────

function templateUnavailable() {
  const err = new Error('The email template could not be loaded');
  err.code = 'template_unavailable';
  return err;
}

async function render(triggerId, options, orgId) {
  await emailPortalController.applyCustomTemplate(triggerId, options, orgId);
  // applyCustomTemplate swallows most errors: never mail an empty message.
  if (!options.subject || !options.html) throw templateUnavailable();
  options.subject = subjectSafe(options.subject);
}

/** For a saved template that lost the stop link. */
function withStopFooter(html, stopUrl) {
  const footer =
    `<p style="font-family:${FONT_STACK};color:#9CA3AF;font-size:14px;line-height:1.6;text-align:center;margin:16px auto;max-width:600px;">` +
    `<a href="${htmlEscape(stopUrl)}" style="color:#6B7280;text-decoration:underline;">Stop these emails</a></p>`;
  const at = html.toLowerCase().lastIndexOf('</body>');
  return at === -1 ? `${html}${footer}` : `${html.slice(0, at)}${footer}${html.slice(at)}`;
}

/** An error for the log. A mail server likes to repeat the address. */
const logText = (err) => `${err.code || ''} ${String(err.message).replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '[address]')}`.trim();

const oneLine = (v) => String(v || '').replace(/\s+/g, ' ').trim();

/**
 * The brand values of the prospect's email. Pro and Agency always get their
 * own, given here by hand: the shared template code only knows full white
 * label, and a prospect must not get mail from a company they never met.
 */
async function brandData(b, orgId) {
  if (b.branding === 'platform') return {};
  return {
    brandName: b.name,
    primaryColor: b.primaryColor,
    // '' when there is no usable logo: the header shows the name only.
    logoUrl: await brandService.emailLogoUrlForOrg({ logoIconUrl: b.logoIconUrl, logoUrl: b.logoUrl }, orgId),
    supportEmail: b.contactEmail || '',
  };
}

async function composeReportReady({ audit, lead, org, page }) {
  const orgId = org._id;
  const token = reportEmailService.openSecret(audit.reportTokenEnc);
  if (!token) throw Object.assign(new Error('the report link cannot be opened'), { code: 'NO_LINK' });
  const [b, links] = await Promise.all([brand.publicBrandFor(orgId), brand.linksFor(orgId)]);

  const stopToken = signStopToken(orgId, lead.email);
  const stopUrl = links.stop(stopToken);
  const agencyName = oneLine((page && page.legalName) || org.name) || b.name;
  const replyTo = normalizeEmail((page && page.replyToEmail) || b.contactEmail || '');
  const canReply = isValidEmail(replyTo);
  const options = {
    to: lead.email,
    orgId,
    ...(b.branding === 'platform' ? {} : { fromName: emailIdentityService.sanitizeDisplayName(b.name) }),
    ...(canReply ? { replyTo } : {}),
    headers: {
      'List-Unsubscribe': `<${links.stopOneClick(stopToken)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    data: {
      ...(await brandData(b, orgId)),
      host: htmlEscape(lead.host),
      agencyName: htmlEscape(agencyName),
      agencyLine: htmlEscape(`Prepared for you by ${agencyName}.${canReply ? ' Questions? Reply to this email.' : ''}`),
      postalAddress: htmlEscape(oneLine(page && page.postalAddress)),
      reportUrl: links.report(token),
      stopUrl,
    },
  };
  await render('visibility_audit_ready', options, orgId);
  if (!options.html.includes(stopUrl)) options.html = withStopFooter(options.html, stopUrl);
  return options;
}

/**
 * Other emails of ours that make this one too many. One per lead. And in 24
 * hours, for one address and agency: one per website, 3 in all, so the form is
 * no way to fill somebody's inbox. When two are being sent at the same moment,
 * the one claimed first goes out.
 */
async function sentAlready({ audit, lead, orgId, claimedAt }) {
  const leads = await VisibilityAuditLead.find({ organizationId: orgId, email: lead.email }).select('host').lean();
  const hostOf = new Map(leads.map((l) => [String(l._id), l.host]));
  const others = await VisibilityAudit.find({
    _id: { $ne: audit._id },
    leadId: { $in: [lead._id, ...leads.map((l) => l._id)] },
    'prospectEmail.state': { $in: ['sending', 'sent'] },
  }).select('leadId prospectEmail').lean();
  const mine = claimedAt.getTime();
  const timeOf = (o) => new Date(o.prospectEmail.at || 0).getTime();
  const earlier = others.filter((o) => o.prospectEmail.state === 'sent' || timeOf(o) < mine
    || (timeOf(o) === mine && String(o._id) < String(audit._id)));
  if (earlier.some((o) => String(o.leadId) === String(lead._id))) return true;
  const today = earlier.filter((o) => mine - timeOf(o) < DAY_MS);
  return today.length >= config.PROSPECT_EMAILS_PER_DAY || today.some((o) => hostOf.get(String(o.leadId)) === lead.host);
}

async function skipReason({ audit, lead, orgId, claimedAt }) {
  if (!isValidEmail(lead.email || '')) return 'no address';
  if (!reportEmailService.emailsEnabled()) return 'emails are off';
  if (audit.revokedAt) return 'the link is off';
  if (lead.doNotContact) return 'do not contact';
  if (await VisibilityAuditSuppression.exists({ organizationId: orgId, email: lead.email })) return 'stopped';
  if (await sentAlready({ audit, lead, orgId, claimedAt })) return 'sent already';
  return null;
}

const REPORT_EMAIL = 'visibility-audit-report-email';
/** Twice the page's own cap: its new audits and its repeated ones. Never under 50, for leads the agency runs by hand. */
const prospectEmailsPerAgency = (page) => Math.max(50, 2 * ((page && page.publicDailyCap) || 0));
const prospectEmailsPerDay = () => Math.max(300, 2 * config.maxPublicRunsPerDay());

/**
 * Count one report email on the daily counters (UTC day, atomic): this
 * address, this agency, the platform. Answers which cap is reached, else null
 * and `giveBack` for an email that never left. The address is counted here
 * too, because sentAlready cannot see a send that starts in the same moment.
 */
async function takeFromCaps({ orgId, page, email, now }) {
  const address = crypto.createHash('sha256').update(`${orgId}:${email}`).digest('hex');
  const caps = [
    ['address', `address:${address}`, `${REPORT_EMAIL}:${new Date(now).toISOString().slice(0, 10)}`, config.PROSPECT_EMAILS_PER_DAY],
    ['agency', `org:${orgId}`, REPORT_EMAIL, prospectEmailsPerAgency(page)],
    ['platform', 'platform', REPORT_EMAIL, prospectEmailsPerDay()],
  ];
  const taken = [];
  const giveBack = () => Promise.all(taken.map(([who, what]) => publicToolsService.refundRateLimit(who, what)))
    .catch((err) => console.error('[visibility-audit] an email count was not given back:', err.message));
  for (const [reached, who, what, most] of caps) {
    if (!(await publicToolsService.consumeRateLimit(who, what, most)).allowed) {
      await giveBack();
      return { reached };
    }
    taken.push([who, what]);
  }
  return { reached: null, giveBack };
}

/**
 * Mail the finished report to the prospect who asked for it. Answers:
 *   sent
 *   skipped  must not be sent (see skipReason)
 *   capped   the agency's daily cap is reached: this one is never sent
 *   later    the platform's cap is reached: events.sweep sends it when there is room
 *   failed   tried again by events.sweep, 3 tries in all
 *   lost     failed, and there is no try left
 *   null     nothing to do: an outbound audit, or a send that was claimed before
 * Never throws.
 */
async function sendReportReady({ audit, lead, org, page = null, now = new Date() }) {
  if (!audit || !lead || !org || lead.source !== 'form') return null;
  try {
    const claimed = await VisibilityAudit.findOneAndUpdate(
      {
        _id: audit._id,
        status: 'done',
        'prospectEmail.state': { $in: ['none', 'failed'] },
        'prospectEmail.attempts': { $lt: MAX_ATTEMPTS },
      },
      { $set: { 'prospectEmail.state': 'sending', 'prospectEmail.at': now }, $inc: { 'prospectEmail.attempts': 1 } },
      { new: true }
    ).lean();
    if (!claimed) return null;

    const close = (state, extra = {}) =>
      VisibilityAudit.updateOne({ _id: audit._id, 'prospectEmail.state': 'sending' }, { $set: { 'prospectEmail.state': state, ...extra } });
    let taken = null;
    try {
      if (await skipReason({ audit: claimed, lead, orgId: org._id, claimedAt: now })) {
        await close('skipped');
        return 'skipped';
      }
      const mail = await composeReportReady({ audit: claimed, lead, org, page });
      taken = await takeFromCaps({ orgId: org._id, page, email: lead.email, now });
      if (taken.reached === 'address' || taken.reached === 'agency') {
        await close('skipped');
        return taken.reached === 'agency' ? 'capped' : 'skipped';
      }
      if (taken.reached) {
        await close('none', { 'prospectEmail.attempts': claimed.prospectEmail.attempts - 1 });
        return 'later';
      }
      await emailService.sendEmail(mail);
    } catch (err) {
      console.error('[visibility-audit] report email failed:', logText(err));
      const refused = err.code === 'INVALID_RECIPIENT' || err.code === 'NO_LINK';
      // An address that does not exist hurts the sender too: it stays counted.
      if (taken && taken.giveBack && !refused) await taken.giveBack();
      await close('failed', refused ? { 'prospectEmail.attempts': MAX_ATTEMPTS } : {});
      return refused || claimed.prospectEmail.attempts >= MAX_ATTEMPTS ? 'lost' : 'failed';
    }
    await close('sent');
    return 'sent';
  } catch (err) {
    console.error('[visibility-audit] report email state failed:', err.message);
    return 'failed';
  }
}

// ─── The agency's email ─────────────────────────────────────────

const plural = (n, one, many) => (n === 1 ? one : many);

/** The person, or the website when no name was given. */
const whoOf = (lead) => oneLine(lead.contactName) || lead.host;

const jobOf = (lead) => `${oneLine(lead.service)}${lead.area ? ` in ${oneLine(lead.area)}` : ''}`;

/**
 * One line to open the call with. True for this result, and never a promise
 * that AI will name them (D17).
 */
function talkTrackFor(lead, facts) {
  const { variant, named, measured, topRival, topRivalNamed, openQuestions } = facts;
  // "best plumber" typed on the form must not be said twice.
  const job = inSentence(jobOf(lead).replace(/^(the )?best /i, ''));
  if (named == null || measured == null || variant === 'not_enough') {
    return `We asked AI assistants for the best ${job}. Too few of them answered for a fair score, so I would like to run it again with you.`;
  }
  if (variant === 'no_business') {
    return `We asked AI assistants for the best ${job}. They named no business at all. That spot is open, and I can show you what they look for.`;
  }
  if (topRival && topRivalNamed > named) {
    return `We asked AI assistants for the best ${job}. ${topRival} was named in ${topRivalNamed} of ${measured} answers, and you in ${named}. I can show you why in 10 minutes.`;
  }
  const next = openQuestions > 0 ? 'I can show you the questions where you are missing.'
    : named < measured ? 'I can show you which answers left you out.'
      : 'I can show you what they say about you.';
  return `We asked AI assistants for the best ${job}. They named you in ${named} of ${measured} answers. ${next}`;
}

const CELL = `font-family:${FONT_STACK};padding:10px 14px;border-bottom:1px solid #E5E7EB;vertical-align:top;`;
const LINK = 'color:#111827;text-decoration:underline;';
// An email address or a website has no spaces, so without this it makes the
// table wider than a phone.
const WRAP = 'overflow-wrap:anywhere;word-break:break-word;';

function row(label, valueHtml) {
  return `<tr>
      <td width="120" style="${CELL}font-size:13px;color:#6B7280;">${label}</td>
      <td style="${CELL}${WRAP}font-size:15px;line-height:1.5;color:#111827;">${valueHtml}</td>
    </tr>`;
}

function contactHtml(lead) {
  const parts = [];
  if (lead.contactName) parts.push(`<strong>${htmlEscape(oneLine(lead.contactName))}</strong>`);
  if (lead.email) parts.push(`<a href="mailto:${htmlEscape(lead.email)}" style="${LINK}">${htmlEscape(lead.email)}</a>`);
  if (lead.phone) {
    const dial = String(lead.phone).replace(/[^\d+]/g, '');
    parts.push(`<a href="tel:${dial}" style="${LINK}">${htmlEscape(oneLine(lead.phone))}</a>`);
  }
  return parts.join('<br />');
}

function detailsHtml({ lead, facts, reportUrl }) {
  const rows = [];
  const contact = contactHtml(lead);
  if (contact) rows.push(row('Contact', contact));
  const site = `<a href="https://${htmlEscape(lead.host)}" style="${LINK}">${htmlEscape(lead.host)}</a>`;
  rows.push(row('Business', `${lead.businessName ? `${htmlEscape(oneLine(lead.businessName))}<br />` : ''}${site}<br />${htmlEscape(jobOf(lead))}`));
  if (facts.named != null && facts.measured != null) {
    const score = facts.score != null ? ` (score ${facts.score} of 100)` : '';
    rows.push(row('Result', `Named in <strong>${facts.named} of ${facts.measured}</strong> AI answers${score}`));
  }
  if (facts.topRival) {
    const n = facts.topRivalNamed;
    rows.push(row('Top rival', `${htmlEscape(facts.topRival)}${n != null ? `, named in ${n} ${plural(n, 'answer', 'answers')}` : ''}`));
  }
  if (facts.topFix) rows.push(row('First fix', htmlEscape(facts.topFix)));
  if (lead.customerValue > 0) {
    const value = `${Number(lead.customerValue).toLocaleString('en-US')} ${lead.currency || ''}`.trim();
    rows.push(row('One new customer', `Worth ${htmlEscape(value)} to them`));
  }
  if (reportUrl) rows.push(row('Report', `<a href="${htmlEscape(reportUrl)}" style="${LINK}">Open the report they see</a>`));
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border:1px solid #E5E7EB;">
    <tbody>${rows.join('\n')}</tbody>
  </table>`;
}

const talkTrackHtml = (line) =>
  `<p style="font-family:${FONT_STACK};background-color:#F3F4F6;border-radius:8px;padding:14px 16px;margin:20px 0 0 0;color:#374151;font-size:15px;line-height:1.6;${WRAP}"><strong>What to say</strong><br />&ldquo;${htmlEscape(line)}&rdquo;</p>`;

const WAITING_WHY = {
  allowance: 'Your audits for this month are used up, so nothing was checked yet.',
  daily_cap: 'Your page reached its limit for today, so nothing was checked yet.',
  budget: 'The audit could not start today, so nothing was checked yet.',
};

/**
 * Subject, text and markup of one agency email. Pure. `kind`:
 *   ready    the report is ready
 *   waiting  the lead is saved, no audit ran (allowance, daily cap)
 *   failed   the audit did not finish
 *   booking  the prospect clicked the booking button (two lines)
 */
function buildAgencyEmail({ kind, lead, audit = null, reportUrl = null }) {
  const facts = factsOf(kind === 'ready' ? audit : null);
  const { host } = lead;
  const who = whoOf(lead);
  const promised = lead.email ? ' They were told that the report comes by email.' : '';

  if (kind === 'booking') {
    const reach = [lead.phone ? `call ${oneLine(lead.phone)}` : '', lead.email ? 'reply to this email' : ''].filter(Boolean).join(' or ');
    const next = reach ? `No booking in your calendar? ${reach[0].toUpperCase()}${reach.slice(1)}.` : 'No booking in your calendar? Open the lead to see how to reach them.';
    return {
      headline: `${host} wants to book a call`,
      intro: `${htmlEscape(who)} just clicked the booking button on the report.<br />${htmlEscape(next)}`,
      preheader: `${who} just clicked the booking button on the report.`,
      details: '',
      talkTrack: '',
    };
  }
  if (kind === 'waiting') {
    return {
      headline: `New lead: ${host} is waiting for its audit`,
      intro: htmlEscape(`${who} asked for an AI visibility report. ${WAITING_WHY[lead.waitingReason] || WAITING_WHY.budget}${promised} Open the lead and select Run.`),
      preheader: 'The lead is saved. The audit has not run yet.',
      details: detailsHtml({ lead, facts }),
      talkTrack: '',
    };
  }
  if (kind === 'failed') {
    return {
      headline: `New lead: ${host}`,
      intro: htmlEscape(`${who} asked for an AI visibility report. The audit did not finish, and it does not count against your plan. Open the lead and run it again.`),
      preheader: 'The lead is saved. The audit did not finish.',
      details: detailsHtml({ lead, facts }),
      talkTrack: '',
    };
  }
  const measured = facts.named != null && facts.measured != null;
  const rival = facts.topRival && facts.topRivalNamed != null
    ? `${facts.topRival}: ${facts.topRivalNamed}. `
    : '';
  return {
    headline: measured
      ? `New lead: ${host}, named in ${facts.named} of ${facts.measured} AI answers`
      : `New lead: ${host}`,
    intro: htmlEscape(`${who} asked for an AI visibility report. The report is ready.`),
    preheader: oneLine(`${rival}${facts.topFix ? `First fix: ${facts.topFix}` : 'Open the lead to see the report.'}`),
    details: detailsHtml({ lead, facts, reportUrl }),
    talkTrack: talkTrackHtml(talkTrackFor(lead, facts)),
  };
}

/** A workspace of the org to open the AI Audits page in, or null. */
async function workspaceNumberFor(orgId) {
  const ws = await Workspace.findOne({ organizationId: orgId, locked: { $ne: true } })
    .sort({ isDefault: -1, createdAt: 1 })
    .select('workspaceNumber')
    .lean();
  return ws ? ws.workspaceNumber : null;
}

/** A report made from answers of the last 24 hours (D9): the engines were asked before this audit was made. */
const isRepeated = (audit) => Boolean(audit && audit.startedAt && audit.createdAt && new Date(audit.startedAt) < new Date(audit.createdAt));

/**
 * The daily counter of one agency email. Forms that cost nothing (a repeated
 * check, a lead that waits) have their own, so that a flood of them can never
 * hide a real lead.
 */
function agencyCap(kind, audit) {
  if (kind === 'waiting') return ['visibility-audit-waiting-email', AGENCY_SIDE_EMAILS_PER_DAY];
  if (kind === 'ready' && isRepeated(audit)) return ['visibility-audit-repeated-email', AGENCY_SIDE_EMAILS_PER_DAY];
  return ['visibility-audit-lead-email', config.AGENCY_LEAD_EMAILS_PER_DAY];
}

/**
 * Mail one lead to the agency's owner and admins (those who keep email
 * notifications on). At most 20 a day per organization for results and
 * booking clicks, and 5 each for leads that wait and for repeated checks.
 * Answers { sent, failed, capped }. Never throws.
 */
async function sendAgencyEmail({ kind, lead, audit = null, org, page = null }) {
  const result = { sent: 0, failed: 0, capped: false };
  try {
    if (!org || !lead || !reportEmailService.emailsEnabled()) return result;
    const people = await reportEmailService.resolveReviewers(org);
    if (people.length === 0) return result;
    const [counter, most] = agencyCap(kind, audit);
    const { allowed, remaining } = await publicToolsService.consumeRateLimit(`org:${org._id}`, counter, most);
    if (!allowed) return { ...result, capped: true };

    const [links, workspaceNumber] = await Promise.all([brand.linksFor(org._id), workspaceNumberFor(org._id)]);
    const token = kind === 'ready' && audit && !audit.revokedAt ? reportEmailService.openSecret(audit.reportTokenEnc) : null;
    // agency=1: our own look must not count as "the prospect opened it".
    const mail = buildAgencyEmail({ kind, lead, audit, reportUrl: token ? `${links.report(token)}?agency=1` : null });
    const leadUrl = workspaceNumber ? links.lead(workspaceNumber, lead._id) : `${links.base}/workspace`;
    const canReply = isValidEmail(lead.email || '');
    const footer = [
      canReply ? `Your reply goes to ${whoOf(lead)}.` : '',
      `You get this because you manage AI Audits for ${oneLine(org.name) || 'your organization'}.`,
      remaining === 0
        ? `This is the last ${most === AGENCY_SIDE_EMAILS_PER_DAY ? 'email of this kind' : 'lead email'} today. New leads are still saved in the app.`
        : '',
      // Nothing else tells the team that leads stopped reaching their CRM.
      page && page.webhook && page.webhook.enabled && page.webhook.pausedReason
        ? 'Your webhook is paused because its address does not answer. Check it in the AI Audits setup.'
        : '',
    ].filter(Boolean).join(' ');

    for (const person of people) {
      try {
        const options = {
          to: person.email,
          orgId: org._id,
          ...(canReply ? { replyTo: lead.email } : {}),
          data: {
            headline: htmlEscape(mail.headline),
            intro: mail.intro,
            details: mail.details,
            talkTrack: mail.talkTrack,
            preheader: htmlEscape(mail.preheader),
            leadUrl,
            footerNote: htmlEscape(footer),
          },
        };
        await render('visibility_audit_lead', options, org._id);
        await emailService.sendEmail(options);
        result.sent += 1;
      } catch (err) {
        result.failed += 1;
        console.error('[visibility-audit] agency email failed:', logText(err));
      }
    }
  } catch (err) {
    console.error('[visibility-audit] agency email failed:', err.message);
  }
  return result;
}

module.exports = {
  sendReportReady,
  sendAgencyEmail,
  buildAgencyEmail,
  talkTrackFor,
  workspaceNumberFor,
  signStopToken,
  verifyStopToken,
  stopInfo,
  stop,
  MAX_ATTEMPTS,
};
