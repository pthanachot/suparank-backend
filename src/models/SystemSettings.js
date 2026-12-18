const mongoose = require('mongoose');

/**
 * SystemSettings — singleton document (key: 'global') holding admin-tunable
 * runtime configuration. Read through systemSettingsService's in-memory
 * cache; never query this model directly on the request path.
 */
const systemSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'global', unique: true },
    maintenanceMode: { type: Boolean, default: false },
    emailNotificationsEnabled: { type: Boolean, default: true },
    rateLimit: {
      windowMs: { type: Number, default: null }, // null → built-in default (1 min, QA R12)
      max: { type: Number, default: null }, // per-USER bucket; null → env-based default
      ipMax: { type: Number, default: null }, // per-IP (anonymous) bucket; null → env-based default
    },
    // DEPRECATED (Phase 2): admin identity is now env-only (ADMIN_EMAILS +
    // ADMIN_EMAILS_2..5). Field retained for backward compat with existing
    // docs; no longer read by the admin gate.
    adminEmails: { type: [String], default: [] },
    backup: {
      directory: { type: String, default: null }, // null → <backend>/backups
      retentionCount: { type: Number, default: 7 }, // newest N archives kept on disk
    },
    // Phase 2 (agent enforcement): slash commands the backend refuses with 403.
    // `default: undefined` is load-bearing — mongoose would otherwise default
    // the array to [], which reads as "admin enabled everything" instead of
    // "unset, use DEFAULT_DISABLED_AGENT_COMMANDS". Store null to reset.
    disabledAgentCommands: { type: [String], default: undefined },
    // Pricing launch S5: ghost-text autocomplete runtime kill switch. On by
    // default; an admin sets false to stop every editor calling it (shipped
    // to the editor in tier-info, no rebuild). Env GHOST_TEXT_ENABLED=off is
    // the deploy-level twin (systemSettingsService.isGhostTextEnabled).
    ghostTextEnabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('SystemSettings', systemSettingsSchema);
