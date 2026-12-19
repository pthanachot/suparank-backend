/**
 * systemSettingsService — in-memory cache over the SystemSettings singleton.
 *
 * getSettings() is synchronous and request-path safe. loadSettings() runs once
 * at boot after the DB connects; updateSettings() persists a patch, refreshes
 * the cache, and notifies listeners (e.g. the rate-limiter rebuild in index.js).
 */
const SystemSettings = require('../models/SystemSettings');
const { DEFAULT_DISABLED_AGENT_COMMANDS } = require('../config/agentBilling');

const DEFAULTS = Object.freeze({
  maintenanceMode: false,
  emailNotificationsEnabled: true,
  // max = per-USER bucket, ipMax = per-IP (anonymous) bucket — see
  // middleware/apiRateLimit. null → env-based default.
  rateLimit: { windowMs: null, max: null, ipMax: null },
  adminEmails: [],
  backup: { directory: null, retentionCount: 7 },
  disabledAgentCommands: DEFAULT_DISABLED_AGENT_COMMANDS,
  // Pricing launch S5: ghost-text autocomplete on by default.
  ghostTextEnabled: true,
});

let cache = { ...DEFAULTS };
const listeners = [];

function toPlain(doc) {
  return {
    maintenanceMode: doc.maintenanceMode ?? DEFAULTS.maintenanceMode,
    emailNotificationsEnabled: doc.emailNotificationsEnabled ?? DEFAULTS.emailNotificationsEnabled,
    rateLimit: {
      windowMs: doc.rateLimit?.windowMs ?? null,
      max: doc.rateLimit?.max ?? null,
      ipMax: doc.rateLimit?.ipMax ?? null,
    },
    adminEmails: Array.isArray(doc.adminEmails) ? doc.adminEmails : [],
    backup: {
      directory: doc.backup?.directory ?? null,
      retentionCount: doc.backup?.retentionCount ?? DEFAULTS.backup.retentionCount,
    },
    // Absent/null → built-in default; an explicit array (even []) is an admin
    // decision and wins.
    disabledAgentCommands: Array.isArray(doc.disabledAgentCommands)
      ? doc.disabledAgentCommands
      : DEFAULTS.disabledAgentCommands,
    // Only an explicit false turns it off (a doc saved before the field
    // existed reads as on).
    ghostTextEnabled: doc.ghostTextEnabled !== false,
  };
}

/**
 * Pricing launch S5: is ghost-text autocomplete on? Both switches must be on:
 *   env GHOST_TEXT_ENABLED (deploy level, default on; off|false|0|no = off)
 *   SystemSettings.ghostTextEnabled (runtime admin switch, default on)
 * The editor reads it from tier-info and the autocomplete route answers an
 * empty completion while it is off. The frontend's build-time
 * NEXT_PUBLIC_GHOST_TEXT_ENABLED=false still turns it off on its own.
 */
function isGhostTextEnabled(env = process.env) {
  if (ghostTextEnvOff(env)) return false;
  return cache.ghostTextEnabled !== false;
}

/** The deploy-level env forces ghost text off (the admin toggle cannot turn it on). */
function ghostTextEnvOff(env = process.env) {
  const raw = String(env.GHOST_TEXT_ENABLED ?? '').trim().toLowerCase();
  return ['off', 'false', '0', 'no'].includes(raw);
}

async function loadSettings() {
  try {
    const doc = await SystemSettings.findOneAndUpdate(
      { key: 'global' },
      { $setOnInsert: { key: 'global' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    cache = toPlain(doc);
    console.log('[systemSettings] Loaded');
  } catch (err) {
    console.error('[systemSettings] Load failed, using defaults:', err.message);
  }
  return cache;
}

function getSettings() {
  return cache;
}

/**
 * @param {object} patch — flat $set patch; nested fields use dot paths
 *   (e.g. { 'rateLimit.max': 200 }).
 */
async function updateSettings(patch) {
  const doc = await SystemSettings.findOneAndUpdate(
    { key: 'global' },
    { $set: patch },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  cache = toPlain(doc);
  for (const fn of listeners) {
    try {
      fn(cache);
    } catch (err) {
      console.error('[systemSettings] listener error:', err.message);
    }
  }
  return cache;
}

function onSettingsChange(fn) {
  listeners.push(fn);
}

module.exports = { loadSettings, getSettings, updateSettings, onSettingsChange, isGhostTextEnabled, ghostTextEnvOff, DEFAULTS };
