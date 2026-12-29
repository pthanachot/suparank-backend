const nodemailer = require('nodemailer');

// Pooled connections with bounded timeouts. nodemailer's defaults (no pool,
// 2 min connect, 10 min socket) let one slow relay hold a request for minutes.
const SMTP_TIMEOUTS = {
  pool: true,
  maxConnections: 3,
  // A server that closes every connection before it greets: give up instead of trying for ever.
  maxRequeues: 3,
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 20000,
};

const transporter = nodemailer.createTransport({
  ...SMTP_TIMEOUTS,
  host: process.env.EMAIL_HOST,
  port: parseInt(process.env.EMAIL_PORT) || 587,
  secure: false,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASSWORD,
  },
});

// Secondary transporter for sending to support@suparank.ai via privateemail SMTP
// (Brevo emails to privateemail get dropped due to SPF mismatch)
const supportTransporter =
  process.env.SUPPORT_SMTP_HOST
    ? nodemailer.createTransport({
        ...SMTP_TIMEOUTS,
        host: process.env.SUPPORT_SMTP_HOST,
        port: parseInt(process.env.SUPPORT_SMTP_PORT) || 587,
        secure: false,
        auth: {
          user: process.env.SUPPORT_SMTP_USER,
          pass: process.env.SUPPORT_SMTP_PASS,
        },
      })
    : null;

// Verify SMTP connection at startup so misconfiguration is caught early
transporter.verify().then(() => {
  console.log('[email] SMTP connection verified');
}).catch((err) => {
  console.error('[email] SMTP connection failed:', err.message);
});

const SUPPORT_ADDRESS = 'support@suparank.ai';

// One recipient only (D14). nodemailer splits comma/semicolon lists and parses
// display names, groups and comments, so any of those characters in a
// user-supplied address would fan one send out to many inboxes.
function isSingleRecipient(to) {
  if (typeof to !== 'string') return false;
  if (to.length === 0 || to.length > 320) return false;
  if (/[\s,;:<>()"\\[\]]/.test(to)) return false;
  const at = to.indexOf('@');
  return at > 0 && at === to.lastIndexOf('@') && at < to.length - 1;
}

// a***@example.com: enough to correlate a log line, not a mailing list.
function maskEmail(to) {
  const s = String(to || '');
  const at = s.lastIndexOf('@');
  if (at < 1) return '***';
  return `${s[0]}***${s.slice(at)}`;
}

/**
 * The From header. With no fromName/fromEmail: EMAIL_FROM as is (unchanged
 * for every existing caller). With either: a nodemailer address object
 * { name, address }, so nodemailer quotes/encodes the display name. String
 * concatenation broke on a name like "SupaRank, Inc." (the comma split it into
 * two addresses) and on quotes or angle brackets.
 */
function buildFrom(fromName, fromEmail) {
  const defaultFrom = process.env.EMAIL_FROM || 'SupaRank <no-reply@suparank.ai>';
  if (!fromName && !fromEmail) return defaultFrom;
  // `fromEmail` (newsletter settings) overrides the address. It must be a
  // verified Brevo sender or the relay rejects the message.
  const address = fromEmail || defaultFrom.match(/<(.+)>/)?.[1] || 'no-reply@suparank.ai';
  const name = fromName || defaultFrom.replace(/\s*<.+>\s*$/, '').trim() || 'SupaRank';
  return { name: String(name).replace(/[\r\n]+/g, ' ').trim(), address: String(address).trim() };
}

/**
 * Send an email.
 *
 * `orgId` (optional) makes the FROM identity tenant-aware (Phase 11):
 * a white-label org with a verified sender domain sends as
 * "Their Name <no-reply@their-domain>"; a custom from-name without a
 * verified domain sends as "Their Name <platform address>". Resolution is
 * fail-open — identity problems fall back to the platform default and the
 * email still goes out. The tenant From is an address object (EML-1/BRD-7):
 * a name like 'Smith, Jones & Co' or 'X <a@b.c> (' can never become the
 * sender address. When the relay refuses the tenant sender at MAIL FROM
 * (SMTP 5xx), the email is sent once more from the platform address with the
 * tenant's display name kept (EML-6, R4-6).
 *
 * `orgId` also adds Reply-To = the org's brand support email when the org's
 * custom brand applies and `replyTo` is not given (D15).
 *
 * `brandStrict` (set by applyCustomTemplate on client-facing triggers sent
 * for an org): the org lookup is strict. When it fails, nothing is sent and
 * a BrandLookupError (code BRAND_LOOKUP_FAILED, retryable) is thrown, so the
 * caller retries instead of mailing an agency's client From SupaRank.
 *
 * `headers` (optional) adds extra mail headers, e.g. List-Unsubscribe and
 * List-Unsubscribe-Post for the monthly report email (RFC 8058). String
 * values only, CR/LF stripped (no header injection); they never replace
 * X-Mailin-track.
 *
 * `fromEmail` (optional, the newsletter's sender) overrides the address;
 * `messageId` (optional) sets the Message-ID so Brevo webhook events can be
 * matched back to the newsletter send.
 */
const sendEmail = async ({ to, subject, html, text, fromName, fromEmail, replyTo, orgId, headers, messageId, brandStrict }) => {
  if (!isSingleRecipient(to)) {
    const err = new Error('Refusing to send: recipient must be a single email address');
    err.code = 'INVALID_RECIPIENT';
    console.error('[email] refused a send with an invalid recipient');
    throw err;
  }
  const platformFrom = buildFrom(fromName, fromEmail);
  let from = platformFrom;
  let tenantSender = false;
  // EML-6 / R4-6: the From for a retry after the relay refuses the tenant
  // sender. The tenant's name on the platform's verified address (rung 2 of
  // the identity ladder): deliverable without their DNS, and never
  // "SupaRank" on mail to an agency's client (D6).
  let retryFrom = platformFrom;
  let effectiveReplyTo = replyTo;

  if (orgId) {
    // Lazy require: emailService is a util loaded at boot by many modules;
    // the identity service pulls in brand/tier services.
    const identityService = require('../services/emailIdentityService');
    let ctx = { identity: null, replyTo: null };
    if (brandStrict === true) {
      // Throws a BrandLookupError on a failed lookup: no send.
      ctx = await identityService.resolveOrgEmailContext(orgId, { strict: true });
    } else {
      try {
        ctx = await identityService.resolveOrgEmailContext(orgId);
      } catch (err) {
        console.error('[email] org context failed, using the platform sender:', err.message);
      }
    }
    if (ctx.identity && ctx.identity.fromEmail) {
      const name = identityService.sanitizeDisplayName(ctx.identity.fromName) || 'Notifications';
      from = buildFrom(name, ctx.identity.fromEmail);
      retryFrom = buildFrom(name, identityService.platformFromAddress());
      tenantSender = true;
    }
    if (!effectiveReplyTo && ctx.replyTo) effectiveReplyTo = ctx.replyTo;
  }

  // Use privateemail SMTP when sending to support@suparank.ai (SPF workaround).
  // Exact match only: a substring test let any address containing it switch
  // the sending identity.
  const useSupportTransport = !!supportTransporter && to.trim().toLowerCase() === SUPPORT_ADDRESS;

  // Derive the text/plain alternative unless the caller supplied one. Every
  // email here was HTML-only before this, which is a spam-score penalty on a
  // domain that also carries password resets and receipts. Never let this
  // break a send: a missing text part is a deliverability problem, a thrown
  // exception is a lost email.
  let textBody = text;
  if (!textBody && html) {
    try {
      textBody = require('./htmlToText').htmlToText(html);
    } catch (err) {
      console.error('[email] text/plain derivation failed:', err.message);
    }
  }

  const extraHeaders = {};
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== 'string' || !/^[A-Za-z0-9-]+$/.test(name)) continue;
      if (name.toLowerCase() === 'x-mailin-track') continue;
      extraHeaders[name] = value.replace(/[\r\n]+/g, ' ').trim();
    }
  }
  const allHeaders = {
    ...extraHeaders,
    // Brevo adds an open-tracking pixel and rewrites every link through
    // sendibt3.com unless told otherwise (see below).
    ...(!useSupportTransport && { 'X-Mailin-track': '0' }),
  };

  const mailOptions = {
    from: useSupportTransport ? `SupaRank <${process.env.SUPPORT_SMTP_USER}>` : from,
    to,
    subject,
    html,
    ...(textBody && { text: textBody }),
    // One header line, always (newsletter settings validation already refuses
    // line breaks and the characters that would add a second address).
    ...(effectiveReplyTo && {
      replyTo:
        typeof effectiveReplyTo === 'string' ? effectiveReplyTo.replace(/[\r\n]+/g, ' ').trim() : effectiveReplyTo,
    }),
    // Brevo adds an open-tracking pixel and rewrites every link through
    // sendibt3.com unless told otherwise. On password resets and verification
    // codes that trades trust for analytics nobody reads: an unfamiliar
    // redirect domain inside security mail, two alt-less images, and ~1.3
    // SpamAssassin points (measured on mail-tester, 2026-08-11). Brevo-specific
    // header, so it is left off the privateemail support transport.
    ...(Object.keys(allHeaders).length > 0 && { headers: allHeaders }),
    ...(messageId && { messageId }),
  };

  const transport = useSupportTransport ? supportTransporter : transporter;
  try {
    const info = await transport.sendMail(mailOptions);
    console.log(`Email sent to ${maskEmail(to)}: ${info.messageId}`);
    return info;
  } catch (error) {
    if (tenantSender && !useSupportTransport) {
      const identityService = require('../services/emailIdentityService');
      if (identityService.isSenderRejection(error)) {
        // EML-6: the relay refused the tenant sender (de-authenticated
        // domain, unregistered sender). Nothing was accepted, so one retry
        // from the platform address cannot duplicate the email. The tenant
        // display name stays (retryFrom).
        console.error(`[email] tenant sender refused (${error.responseCode}); retrying from the platform address`);
        try {
          const info = await transport.sendMail({ ...mailOptions, from: retryFrom });
          console.log(`Email sent to ${maskEmail(to)} from the platform sender: ${info.messageId}`);
          return info;
        } catch (retryError) {
          console.error(`Failed to send email to ${maskEmail(to)}:`, retryError.message);
          throw retryError;
        }
      }
    }
    console.error(`Failed to send email to ${maskEmail(to)}:`, error.message);
    throw error;
  }
};

/**
 * The product name for the hardcoded code-email fallbacks below: the org's
 * brand when an org is given (account brand, D14), else the platform brand.
 * Never throws: a lookup failure uses the platform name.
 */
async function _codeEmailBrandName(orgId) {
  try {
    const brandService = require('../services/brandService');
    const brand = orgId
      ? (await brandService.getBrandForOrg(orgId)).brand
      : await brandService.getPlatformBrand();
    const name = String(brand?.productName || '').replace(/[\r\n]+/g, ' ').trim();
    if (name) return name;
  } catch (err) {
    console.error('[email] brand lookup for code email failed:', err.message);
  }
  return 'SupaRank';
}

/**
 * Send verification code email.
 * CONTRACT C1: opts = { orgId, baseUrl } (both optional). orgId brands the
 * subject and sends through the org's sender identity. baseUrl is accepted
 * for symmetry with the link emails: a code email carries no link.
 */
const sendVerificationCodeEmail = async (email, code, opts = {}) => {
  const orgId = (opts && opts.orgId) || null;
  const brandName = await _codeEmailBrandName(orgId);
  return sendEmail({
    to: email,
    ...(orgId && { orgId }),
    subject: `Your ${brandName} verification code`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #111; margin-bottom: 16px;">Verify your email</h2>
        <p style="color: #555; margin-bottom: 24px;">Enter this code to verify your email address:</p>
        <div style="background: #f5f5f5; border-radius: 8px; padding: 20px; text-align: center; margin-bottom: 24px;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #111;">${code}</span>
        </div>
        <p style="color: #888; font-size: 14px;">This code expires in 15 minutes.</p>
        <p style="color: #888; font-size: 14px;">If you didn't request this, you can safely ignore this email.</p>
      </div>
    `,
  });
};

/**
 * Send password reset code email.
 * CONTRACT C1: opts = { orgId, baseUrl } (both optional), as above.
 */
const sendPasswordResetCodeEmail = async (email, code, opts = {}) => {
  const orgId = (opts && opts.orgId) || null;
  const brandName = await _codeEmailBrandName(orgId);
  return sendEmail({
    to: email,
    ...(orgId && { orgId }),
    subject: `Reset your ${brandName} password`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #111; margin-bottom: 16px;">Reset your password</h2>
        <p style="color: #555; margin-bottom: 24px;">Enter this code to reset your password:</p>
        <div style="background: #f5f5f5; border-radius: 8px; padding: 20px; text-align: center; margin-bottom: 24px;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #111;">${code}</span>
        </div>
        <p style="color: #888; font-size: 14px;">This code expires in 15 minutes.</p>
        <p style="color: #888; font-size: 14px;">If you didn't request this, you can safely ignore this email.</p>
      </div>
    `,
  });
};

module.exports = {
  sendEmail,
  sendVerificationCodeEmail,
  sendPasswordResetCodeEmail,
  isSingleRecipient,
  maskEmail,
  buildFrom,
  _transporter: transporter,
};
