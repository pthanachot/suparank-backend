// One way to add a workspace to an organization: count against the plan and
// create under one per-org lock (WSP-12: count-then-insert race). Used by
// POST /api/workspaces and by an audit lead that becomes a client
// (visibilityAudit/convert). The caller has already checked who may do this.
const Workspace = require('../models/Workspace');
// Module objects (not destructured) so tests can stub them.
const tierService = require('./tierService');
const orgLock = require('./orgLock');

const NAME_MAX = 50;
const DEFAULT_COLOR = '#6366F1';
/** Tries for a free name before giving up ("Acme (2)" up to "Acme (20)"). */
const MAX_NAME_TRIES = 20;

/** Names are unique per creator. A driver that names no key means the name. */
function isNameError(error) {
  return error?.code === 11000 && (!error.keyPattern || Boolean(error.keyPattern.name));
}

/** "Acme", then "Acme (2)". The base is cut (never through an emoji), the number stays. */
function nameForTry(name, n) {
  if (n <= 1) return name;
  const suffix = ` (${n})`;
  const base = name.slice(0, NAME_MAX - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return `${base}${suffix}`;
}

/**
 * The plan's room for one more workspace: null when there is room, else
 * { quota, displayName, addOn } for the 429 (see quotaMessage).
 */
async function workspaceQuota(orgId) {
  const { config, tier } = await tierService.getOrgTierConfig(orgId);
  const maxWs = config?.maxWorkspaces;
  if (maxWs == null) return null;
  const wsCount = await Workspace.countDocuments({ organizationId: orgId, locked: { $ne: true } });
  if (wsCount < maxWs) return null;
  // px/SPEC.md P6: on Agency, offer an extra client workspace ($19/mo)
  // while extras remain (not during a trial: no add-ons then).
  const extras = config.effective?.extraClients || 0;
  const maxExtra = Number(config.maxExtraClients) || 0;
  const addOn = tier === 'agency' && maxExtra > 0 && !config.effective?.trial
    ? { kind: 'extra-client', price: Number(config.extraClientPrice) || 0, remaining: Math.max(0, maxExtra - extras) }
    : null;
  return { quota: { limit: maxWs, used: wsCount, tier, limitKey: 'maxWorkspaces' }, displayName: config.displayName || tier, addOn };
}

/** What to tell the person when workspaceQuota or createWorkspaceForOrg found no room. */
function quotaMessage({ quota, displayName, addOn }) {
  const n = quota.limit;
  if (addOn && addOn.remaining > 0) return `Your ${displayName} plan has ${n} workspaces. Add a client workspace for $${addOn.price} a month.`;
  if (addOn) return `Your ${displayName} plan has ${n} workspaces. Talk to sales for more clients.`;
  return `Your ${displayName} plan allows ${n} workspace${n === 1 ? '' : 's'}. Upgrade for more.`;
}

/**
 * @param {object} p
 * @param {*} p.orgId
 * @param {*} p.creatorId history only (wl-fix D1), never an authority
 * @param {string} p.name
 * @param {string} [p.color]
 * @param {'fail'|'suffix'} [p.onNameClash] 'fail' throws the duplicate key error; 'suffix' takes "Name (2)"
 * @returns {Promise<{workspace: object} | {quota: object, displayName: string, addOn: object|null}>}
 * @throws {orgLock.LockBusyError} when another create holds the org for too long
 */
async function createWorkspaceForOrg({ orgId, creatorId, name, color, onNameClash = 'fail' }) {
  const wanted = name.trim();
  return orgLock.withLock(`workspace-create:${orgId}`, async () => {
    const full = await workspaceQuota(orgId);
    if (full) return full;
    let numberTries = 0;
    let nameTry = 1;
    for (;;) {
      const workspaceNumber = await Workspace.getNextNumber();
      try {
        const workspace = await Workspace.create({
          workspaceNumber,
          name: nameForTry(wanted, nameTry),
          userId: creatorId,
          organizationId: orgId,
          color: color || DEFAULT_COLOR,
        });
        return { workspace };
      } catch (err) {
        // A workspaceNumber collision is retried; a name clash is the caller's choice.
        if (err?.code === 11000 && err.keyPattern?.workspaceNumber && numberTries < 2) {
          numberTries += 1;
          continue;
        }
        if (onNameClash === 'suffix' && isNameError(err) && nameTry < MAX_NAME_TRIES) {
          nameTry += 1;
          continue;
        }
        throw err;
      }
    }
  });
}

module.exports = { createWorkspaceForOrg, workspaceQuota, quotaMessage, isNameError, nameForTry };
