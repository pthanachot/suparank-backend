const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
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

/**
 * Send an email.
 *
 * `orgId` (optional) makes the FROM identity tenant-aware (Phase 11):
 * a white-label org with a verified sender domain sends as
 * "Their Name <no-reply@their-domain>"; a custom from-name without a
 * verified domain sends as "Their Name <platform address>". Resolution is
 * fail-open — identity problems fall back to the platform default and the
 * email still goes out.
 */
const SUPPORT_ADDRESS = 'support@suparank.ai';

/**
 * The bare address of a single `to` ("a@b.co" or "Name <a@b.co>"),
 * lowercased; '' for anything else (arrays, lists).
 */
function bareAddress(to) {
  if (typeof to !== 'string') return '';
  const v = to.trim();
  const m = /<([^<>]*)>\s*$/.exec(v);
  return (m ? m[1] : v).trim().toLowerCase();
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
  // `fromEmail` (newsletter settings, else NEWSLETTER_EMAIL_FROM) overrides the
  // address. It must be a verified Brevo sender or the relay rejects the
  // message.
  //
  // ONE RELAY, on purpose. The newsletter sending on its own domain
  // (newsletter.suparank.ai) needs no second transport: Brevo signs each
  // message with the DKIM key of the verified sender domain in the From
  // header, so the same SMTP relay carries both domains and keeps their
  // reputations apart. The only second transport here is the privateemail one,
  // which exists for an SPF quirk on mail TO support@suparank.ai.
  const address = fromEmail || defaultFrom.match(/<(.+)>/)?.[1] || 'no-reply@suparank.ai';
  const name = fromName || defaultFrom.replace(/\s*<.+>\s*$/, '').trim() || 'SupaRank';
  return { name: String(name).replace(/[\r\n]+/g, ' ').trim(), address: String(address).trim() };
}

const sendEmail = async ({ to, subject, html, text, fromName, fromEmail, replyTo, orgId, headers, messageId }) => {
  let from = buildFrom(fromName, fromEmail);

  if (orgId) {
    // Lazy require: emailService is a util loaded at boot by many modules;
    // the identity service pulls in brand/tier services.
    const { resolveSenderIdentity } = require('../services/emailIdentityService');
    const identity = await resolveSenderIdentity(orgId);
    if (identity) from = `${identity.fromName} <${identity.fromEmail}>`;
  }

  // Use privateemail SMTP when sending to support@suparank.ai (SPF workaround).
  // Exact address match: a substring test let a public signup such as
  // "support@suparank.ai.example.com" route newsletter mail through it.
  const useSupportTransport = Boolean(supportTransporter) && bareAddress(to) === SUPPORT_ADDRESS;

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

  const mailOptions = {
    from: useSupportTransport ? `SupaRank <${process.env.SUPPORT_SMTP_USER}>` : from,
    to,
    subject,
    html,
    ...(textBody && { text: textBody }),
    // One header line, always (newsletter settings validation already refuses
    // line breaks and the characters that would add a second address).
    ...(replyTo && { replyTo: typeof replyTo === 'string' ? replyTo.replace(/[\r\n]+/g, ' ').trim() : replyTo }),
    // Brevo adds an open-tracking pixel and rewrites every link through
    // sendibt3.com unless told otherwise. On password resets and verification
    // codes that trades trust for analytics nobody reads: an unfamiliar
    // redirect domain inside security mail, two alt-less images, and ~1.3
    // SpamAssassin points (measured on mail-tester, 2026-08-11). Brevo-specific
    // header, so it is left off the privateemail support transport.
    //
    // Caller `headers` (the newsletter's List-Unsubscribe pair) are merged
    // in, but cannot turn Brevo tracking back on: the newsletter does its own
    // open/click tracking through signed SupaRank URLs.
    ...((headers || !useSupportTransport) && {
      headers: {
        ...(headers || {}),
        ...(!useSupportTransport && { 'X-Mailin-track': '0' }),
      },
    }),
    ...(messageId && { messageId }),
  };

  try {
    const transport = useSupportTransport ? supportTransporter : transporter;
    const info = await transport.sendMail(mailOptions);
    console.log(`Email sent to ${to}: ${info.messageId}`);
    return info;
  } catch (error) {
    console.error(`Failed to send email to ${to}:`, error.message);
    throw error;
  }
};

/**
 * Send verification code email
 */
const sendVerificationCodeEmail = async (email, code) => {
  return sendEmail({
    to: email,
    subject: 'Your SupaRank verification code',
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
 * Send password reset code email
 */
const sendPasswordResetCodeEmail = async (email, code) => {
  return sendEmail({
    to: email,
    subject: 'Reset your SupaRank password',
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

module.exports = { sendEmail, sendVerificationCodeEmail, sendPasswordResetCodeEmail, buildFrom, bareAddress };
