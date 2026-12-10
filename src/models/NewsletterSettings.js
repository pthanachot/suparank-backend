const mongoose = require('mongoose');

/**
 * Newsletter settings: one document (key 'global'). Read through
 * services/newsletter/settingsService.js, never directly.
 */
const newsletterSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'global', unique: true },

    // Public identity of the newsletter (landing page, signup form, emails).
    name: { type: String, default: 'The SupaRank Newsletter', maxlength: 120 },
    description: {
      type: String,
      default: 'Practical SEO and AI search tips from the SupaRank team. Unsubscribe anytime.',
      maxlength: 500,
    },

    // Sender. fromEmail empty = the platform address in EMAIL_FROM. A custom
    // address must be a verified sender in Brevo, or the relay rejects it.
    fromName: { type: String, default: 'SupaRank', maxlength: 120 },
    fromEmail: { type: String, default: '', maxlength: 254 },
    replyTo: { type: String, default: '', maxlength: 254 },

    // Physical mailing address printed in every footer (CAN-SPAM). Sending is
    // blocked while it is empty.
    postalAddress: { type: String, default: '', maxlength: 300 },

    // Brand accent for buttons and links in the email (hex).
    accentColor: { type: String, default: '#2B5BE8', maxlength: 7 },

    doubleOptIn: { type: Boolean, default: true },
    // Tags added to everyone who signs up through the site form.
    signupTags: { type: [String], default: [] },

    welcome: {
      enabled: { type: Boolean, default: false },
      subject: { type: String, default: 'Welcome to the SupaRank newsletter', maxlength: 200 },
      content: {
        type: String,
        default:
          'Hi {{first_name|there}},\n\nThanks for subscribing. You will get practical SEO and AI search tips from our team.\n\nSee you in your inbox.',
        maxlength: 20000,
      },
    },

    // Throttle for the send worker (emails per minute). Keep under the SMTP
    // plan's limit.
    sendRatePerMinute: { type: Number, default: 60, min: 1, max: 1000 },

    defaultTrackOpens: { type: Boolean, default: true },
    defaultTrackClicks: { type: Boolean, default: true },

    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('NewsletterSettings', newsletterSettingsSchema);
