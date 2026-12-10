/**
 * Invite lifecycle: create (+ email), resend, validate, accept.
 *
 * D17 (wl-fix SPEC): every invite needs consent. Inviting any address, with
 * or without an account, creates a pending Invite the person must accept; an
 * existing account is never added directly. Invite emails are throttled per
 * org and per address (InviteEmailLog). The row is written and then the email
 * sent; a failed send keeps the row marked `sendFailed` (no seat held, Resend
 * offered) instead of failing the request.
 *
 * Acceptance is shared by three callers:
 *   - POST /api/invites/accept (logged-in user, with the emailed token)
 *   - POST /api/invites/mine/:inviteId/accept (logged-in, verified user whose
 *     login email the invite was sent to, from an in-app banner)
 *   - signup (email + Google) with an inviteToken — which SKIPS
 *     bootstrapNewUser so invited users don't get a stray personal org.
 */

const crypto = require('crypto');
const Invite = require('../models/Invite');
const InviteEmailLog = require('../models/InviteEmailLog');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Workspace = require('../models/Workspace');
const User = require('../models/User');
const { applyCustomTemplate } = require('../controllers/emailPortalController');
const { sendEmail } = require('../utils/emailService');
const { htmlEscape, subjectSafe } = require('../utils/htmlEscape');
const auditService = require('./auditService');
const domainService = require('./domainService');

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DAY_MS = 24 * 60 * 60 * 1000;
// D17 throttles (rolling 24 h).
const INVITE_EMAILS_PER_ORG_PER_DAY = 100;
const MAX_RESENDS_PER_DAY = 3; // per address, on top of the first send

// One address, no display names or lists. Same rule as signup and login
// (validators/authValidators isSingleEmailAddress, R2-2): an address that can
// hold an account can always be invited, apostrophes included (o'neil@corp).
// Every value that reaches an email body or href is htmlEscape'd, so the
// apostrophe is safe there.
const { isSingleEmailAddress } = require('../validators/authValidators');

class InviteError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

function isValidInviteEmail(email) {
  return isSingleEmailAddress(email);
}

/**
 * Reserve one invite email against the D17 limits. Insert first, then count,
 * so two concurrent requests can never both pass the last free slot. A
 * refused reservation removes its own row again.
 */
async function reserveInviteEmail(orgId, email) {
  const row = await InviteEmailLog.create({ organizationId: orgId, email });
  const since = new Date(Date.now() - DAY_MS);
  const [orgCount, addressCount] = await Promise.all([
    InviteEmailLog.countDocuments({ organizationId: orgId, createdAt: { $gt: since } }),
    InviteEmailLog.countDocuments({ organizationId: orgId, email, createdAt: { $gt: since } }),
  ]);
  let err = null;
  if (orgCount > INVITE_EMAILS_PER_ORG_PER_DAY) {
    err = new InviteError(
      429,
      'INVITE_RATE_LIMITED',
      `Your organization can send ${INVITE_EMAILS_PER_ORG_PER_DAY} invite emails a day. Try again tomorrow.`,
      { limit: INVITE_EMAILS_PER_ORG_PER_DAY }
    );
  } else if (addressCount > 1 + MAX_RESENDS_PER_DAY) {
    err = new InviteError(
      429,
      'INVITE_RESEND_LIMITED',
      'This invite was sent too many times today. Try again tomorrow.',
      { limit: MAX_RESENDS_PER_DAY }
    );
  }
  if (err) {
    await InviteEmailLog.deleteOne({ _id: row?._id }).catch(() => {});
    throw err;
  }
}

/**
 * Build and send the invite email. Resolves true when the email went out,
 * false when it could not be sent (template or transport failure). Never throws.
 */
async function deliverInviteEmail({ org, email, role, rawToken, inviterName }) {
  try {
    // Invariant I1: tenant-facing links use the org's custom domain when active
    const baseUrl = await domainService.resolveBaseUrl(org._id);
    const acceptUrl = `${baseUrl}/accept-invite?token=${rawToken}`;

    /**
     * ESCAPE BEFORE THE TEMPLATE. This is the highest-value escaping on the
     * platform, because unlike the contact and feedback emails (which we send to
     * ourselves) this one goes to an address the SENDER chooses.
     *
     * `inviterName` is the sender's own profile name and `orgName` is their own
     * org name, both free text. applyCustomTemplate substitutes with a raw
     * String(value) replace. Without escaping, anyone on the free plan could put
     * markup in their profile name, invite a stranger, and have our
     * infrastructure deliver it: attacker-authored HTML in an email carrying our
     * branding and passing SPF/DKIM as genuine. That is a phishing relay built on
     * our domain reputation, and at volume it gets the sending domain blacklisted,
     * which would take password resets and receipts down with it.
     *
     * `acceptUrl` is escaped too. It is built from domainService.resolveBaseUrl,
     * which can return an org-controlled custom domain, and it lands inside an
     * href. Escaping cannot corrupt a URL there: `&amp;` is the correct spelling
     * of `&` in an HTML attribute and every client decodes it, while a stray
     * quote can no longer break out of the attribute.
     */
    const emailOptions = {
      to: email,
      orgId: org._id, // Phase 11 sender identity
      data: {
        inviterName: htmlEscape(inviterName || 'A team member'),
        orgName: htmlEscape(org.name),
        role: htmlEscape(role),
        acceptUrl: htmlEscape(acceptUrl),
      },
    };
    await applyCustomTemplate('member_invite', emailOptions, org._id);

    // The default subject is "You've been invited to join {{orgName}}", so the
    // escaped org name reaches the subject line as entities. Decode it back: a
    // Subject is plain text and must read naturally. See utils/htmlEscape.
    if (emailOptions.subject) emailOptions.subject = subjectSafe(emailOptions.subject);
    // Never dispatch a subject-less shell: count it as a failed send instead.
    if (!emailOptions.subject) {
      console.error('[invite] template resolution returned no subject; invite marked sendFailed');
      return false;
    }
    await sendEmail(emailOptions);
    return true;
  } catch (err) {
    console.error('[invite] invite email failed:', err.message);
    return false;
  }
}

function toResult(row, overrides = {}) {
  const out = {
    _id: row._id,
    email: row.email,
    organizationId: row.organizationId,
    role: row.role,
    accessScope: row.accessScope,
    workspaceIds: row.workspaceIds || [],
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    sendFailed: Boolean(row.sendFailed),
    lastSentAt: row.lastSentAt || null,
    ...overrides,
  };
  out.emailSent = overrides.emailSent ?? !out.sendFailed;
  return out;
}

/**
 * Create (or refresh) a pending invite and email the accept link.
 *
 * Re-inviting an address that already has a row for this org refreshes that
 * row (new token, new expiry, new role/workspaces). The email goes out FIRST
 * with the new token and the row is only switched over once it was sent, so
 * a failed resend never kills a link that was already delivered (MEM-12).
 *
 * `mergeWorkspaces` (auto-provisioning, MEM-6): when the existing pending
 * invite has the same role and scope, add the new workspaces to it instead of
 * replacing its list.
 *
 * Throws InviteError (status + code) for an invalid address or a throttle hit.
 * Resolves to a plain invite object with `sendFailed` and `emailSent`, plus
 * `unchanged: true` when the send failed and the earlier, still working
 * invite was kept exactly as it was (the new details were not saved).
 */
async function createInvite({
  org,
  email,
  role,
  accessScope,
  workspaceIds = [],
  invitedBy,
  inviterName,
  mergeWorkspaces = false,
}) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidInviteEmail(normalizedEmail)) {
    throw new InviteError(400, 'INVALID_EMAIL', 'Enter a single valid email address.');
  }

  await reserveInviteEmail(org._id, normalizedEmail);

  const existing = await Invite.findOne({ organizationId: org._id, email: normalizedEmail });

  let finalWorkspaceIds = workspaceIds || [];
  if (
    existing &&
    mergeWorkspaces &&
    existing.role === role &&
    existing.accessScope === accessScope &&
    existing.expiresAt > new Date()
  ) {
    const seen = new Set();
    finalWorkspaceIds = [...(existing.workspaceIds || []), ...finalWorkspaceIds].filter((id) => {
      const key = String(id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = Invite.hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
  const fields = { role, accessScope, workspaceIds: finalWorkspaceIds, invitedBy };

  if (!existing) {
    const invite = await Invite.create({
      email: normalizedEmail,
      organizationId: org._id,
      ...fields,
      tokenHash,
      expiresAt,
      sendFailed: false,
      lastSentAt: null,
      sendCount: 0,
    });
    const sent = await deliverInviteEmail({ org, email: normalizedEmail, role, rawToken, inviterName });
    const update = sent
      ? { $set: { sendFailed: false, lastSentAt: now }, $inc: { sendCount: 1 } }
      : { $set: { sendFailed: true } };
    if (invite?._id) await Invite.updateOne({ _id: invite._id }, update);
    return toResult(invite, { sendFailed: !sent, lastSentAt: sent ? now : null, emailSent: sent, replaced: false });
  }

  // Existing row: send first, switch the token only after a successful send.
  const linkStillLive = !existing.sendFailed && existing.expiresAt > now;
  const sent = await deliverInviteEmail({ org, email: normalizedEmail, role, rawToken, inviterName });
  if (sent) {
    await Invite.updateOne(
      { _id: existing._id },
      {
        $set: { ...fields, tokenHash, expiresAt, sendFailed: false, lastSentAt: now },
        $inc: { sendCount: 1 },
      }
    );
    return toResult(
      { ...(existing.toObject ? existing.toObject() : existing), ...fields, expiresAt },
      { sendFailed: false, lastSentAt: now, emailSent: true, replaced: true }
    );
  }
  if (!linkStillLive) {
    // No working link exists anyway: keep the new details, flagged for Resend.
    await Invite.updateOne(
      { _id: existing._id },
      { $set: { ...fields, tokenHash, expiresAt, sendFailed: true } }
    );
    return toResult(
      { ...(existing.toObject ? existing.toObject() : existing), ...fields, expiresAt },
      { sendFailed: true, emailSent: false, replaced: true }
    );
  }
  // The earlier email's link still works: leave that invite exactly as it was.
  // R2-6: `unchanged` tells the caller that nothing was saved (the requested
  // role and workspaces were NOT applied), so it must not say "saved".
  return toResult(existing.toObject ? existing.toObject() : existing, {
    sendFailed: false,
    emailSent: false,
    replaced: true,
    unchanged: true,
  });
}

/**
 * Resend an existing invite (rotates the token, D17 / MEM-12). Same throttles
 * and the same "never kill a delivered link on failure" rule as createInvite.
 */
async function resendInvite(invite, { org, invitedBy, inviterName }) {
  return createInvite({
    org,
    email: invite.email,
    role: invite.role,
    accessScope: invite.accessScope,
    workspaceIds: invite.workspaceIds || [],
    invitedBy: invitedBy || invite.invitedBy,
    inviterName,
  });
}

function findValidInvite(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  return Invite.findValidByToken(rawToken);
}

/**
 * Pending invites addressed to this user's login email (in-app accept banner).
 * Only delivered, unexpired invites. On a verified tenant host only the
 * tenant org's invites (D11).
 */
async function listPendingInvitesForUser(user, { tenantOrgId = null } = {}) {
  if (!user?.email) return [];
  const filter = { email: user.email, expiresAt: { $gt: new Date() }, sendFailed: { $ne: true } };
  if (tenantOrgId) filter.organizationId = tenantOrgId;
  const invites = await Invite.find(filter)
    .select('organizationId role accessScope workspaceIds expiresAt createdAt')
    .sort({ createdAt: 1 })
    .lean();
  if (invites.length === 0) return [];
  const orgs = await Organization.find({ _id: { $in: invites.map((i) => i.organizationId) } })
    .select('name')
    .lean();
  const names = new Map(orgs.map((o) => [String(o._id), o.name]));
  return invites
    .filter((i) => names.has(String(i.organizationId)))
    .map((i) => ({
      _id: i._id,
      organizationId: i.organizationId,
      orgName: names.get(String(i.organizationId)),
      role: i.role,
      accessScope: i.accessScope,
      workspaceCount: (i.workspaceIds || []).length,
      expiresAt: i.expiresAt,
    }));
}

/** A delivered, unexpired invite by id that was sent to `email` (or null). */
function findPendingInviteForEmail(inviteId, email) {
  return Invite.findOne({
    _id: inviteId,
    email,
    expiresAt: { $gt: new Date() },
    sendFailed: { $ne: true },
  });
}

/**
 * R2-7: a sendFailed invite holds no seat or viewer slot (seatService skips
 * it), but its link can still arrive: a transport error after the provider
 * accepted the message is recorded as a failure. Before such an invite turns
 * into a membership, check that its class still fits the plan. A person who is
 * already a member and does not move into the seat class takes nothing new.
 * Throws an Error with code INVITE_NO_CAPACITY when the org is full.
 */
async function assertCapacityForUndeliveredInvite(invite, org, user) {
  if (!invite.sendFailed) return;
  const seatService = require('./seatService');
  const member = await OrgMember.findOne({ organizationId: org._id, userId: user._id }).select('role').lean();
  if (member && (!seatService.roleConsumesSeat(invite.role) || seatService.roleConsumesSeat(member.role))) return;
  // Lazy: the controller requires this service at load time.
  const { checkCapacityForRole } = require('../controllers/orgMemberController');
  const capacity = await checkCapacityForRole(org._id, invite.role, { excludeInviteId: invite._id });
  if (!capacity) return;
  const err = new Error('This organization is full right now. Ask the person who invited you to free a place and send the invite again.');
  err.code = 'INVITE_NO_CAPACITY';
  throw err;
}

/**
 * Convert an invite into a membership for `user`.
 * Caller must have verified that invite.email matches the user's email.
 *
 * An existing member who accepts an 'assigned' invite still gets the invite's
 * workspaces (MEM-6 / WSP-7), as long as their membership is itself
 * workspace-scoped. Existing grants are never changed ($setOnInsert only).
 *
 * Returns { org, alreadyMember, workspace } — `workspace` is the workspace
 * set as the user's active one (null when unchanged).
 */
async function acceptInvite(invite, user) {
  const org = await Organization.findById(invite.organizationId).lean();
  if (!org) {
    await Invite.deleteOne({ _id: invite._id });
    const err = new Error('The organization for this invite no longer exists');
    err.code = 'INVITE_ORG_GONE';
    throw err;
  }

  // Owner accepting their own org's invite — nothing to create
  if (org.ownerId.equals(user._id)) {
    await Invite.deleteOne({ _id: invite._id });
    return { org, alreadyMember: true, workspace: null };
  }

  await assertCapacityForUndeliveredInvite(invite, org, user);

  let alreadyMember = false;
  try {
    await OrgMember.create({
      organizationId: org._id,
      ownerId: org.ownerId,
      userId: user._id,
      email: user.email,
      role: invite.accessScope === 'assigned' && invite.role === 'client' ? 'viewer' : invite.role,
      accessScope: invite.accessScope,
      status: 'active',
      invitedAt: invite.createdAt,
    });
  } catch (err) {
    if (err.code !== 11000) throw err;
    alreadyMember = true; // keep their existing membership (role, scope) untouched
  }

  // Per-workspace grants (validate the workspaces still belong to the org —
  // they may have been deleted or moved since the invite was sent)
  let grantedWorkspaces = [];
  const wantsGrants = invite.accessScope === 'assigned' && (invite.workspaceIds || []).length > 0;
  let existingMember = null;
  if (wantsGrants && alreadyMember) {
    existingMember = await OrgMember.findOne({ organizationId: org._id, userId: user._id })
      .select('_id role accessScope')
      .lean();
  }
  const grantable =
    wantsGrants && (!alreadyMember || (existingMember && (existingMember.accessScope || 'all') === 'assigned'));

  if (grantable) {
    grantedWorkspaces = await Workspace.find({
      _id: { $in: invite.workspaceIds },
      organizationId: org._id,
    })
      .select('_id')
      .lean();
    if (grantedWorkspaces.length > 0 && !alreadyMember) {
      await WorkspaceMember.insertMany(
        grantedWorkspaces.map((ws) => ({
          workspaceId: ws._id,
          organizationId: org._id,
          userId: user._id,
          email: user.email,
          role: invite.role,
          status: 'active',
          invitedBy: invite.invitedBy,
        })),
        { ordered: false }
      ).catch((err) => {
        if (err.code !== 11000) throw err; // ignore duplicate grants
      });
    } else if (grantedWorkspaces.length > 0) {
      for (const ws of grantedWorkspaces) {
        await WorkspaceMember.updateOne(
          { workspaceId: ws._id, userId: user._id },
          {
            $setOnInsert: {
              organizationId: org._id,
              email: user.email,
              role: invite.role,
              status: 'active',
              invitedBy: invite.invitedBy,
            },
          },
          { upsert: true }
        );
      }
      // Seat-class sync (same rule as setMemberWorkspaces): an edit grant makes
      // an assigned member an editor seat. The pending invite already held
      // that seat, so no cap check here.
      const seatService = require('./seatService');
      if (seatService.roleConsumesSeat(invite.role) && !seatService.roleConsumesSeat(existingMember.role)) {
        await OrgMember.updateOne({ _id: existingMember._id }, { $set: { role: 'editor' } });
      }
    }
  }

  // Point the user at a workspace they can actually open
  let activeWorkspace = null;
  if (invite.accessScope === 'assigned') {
    activeWorkspace = grantedWorkspaces[0] || null;
  } else if (!user.activeWorkspaceId) {
    activeWorkspace =
      (await Workspace.findOne({ organizationId: org._id, isDefault: true }).select('_id').lean()) ||
      (await Workspace.findOne({ organizationId: org._id }).select('_id').lean());
  }
  if (activeWorkspace) {
    await User.updateOne({ _id: user._id }, { $set: { activeWorkspaceId: activeWorkspace._id } });
  }

  await Invite.deleteOne({ _id: invite._id });

  if (!alreadyMember || grantedWorkspaces.length > 0) {
    auditService.record({
      organizationId: org._id,
      userId: user._id,
      actorEmail: user.email,
      action: alreadyMember ? 'member.grant_workspaces' : 'member.join',
      resource: 'member',
      resourceId: user._id,
      meta: {
        email: user.email,
        role: invite.role,
        accessScope: invite.accessScope,
        via: 'invite',
        ...(alreadyMember && { workspaceCount: grantedWorkspaces.length }),
      },
    });
  }

  return { org, alreadyMember, workspace: activeWorkspace };
}

module.exports = {
  createInvite,
  resendInvite,
  findValidInvite,
  findPendingInviteForEmail,
  listPendingInvitesForUser,
  acceptInvite,
  reserveInviteEmail,
  isValidInviteEmail,
  normalizeEmail,
  InviteError,
  INVITE_TTL_MS,
  INVITE_EMAILS_PER_ORG_PER_DAY,
  MAX_RESENDS_PER_DAY,
};
