/**
 * CRT-3 (lead decision): when a member leaves an org (removed, leaves, or
 * deletes their account) and they are the person who connected the org's
 * Search Console, GA4 or Bing account, nothing is disconnected automatically.
 * Instead we record an audit event and tell the org owner (in-app notice and
 * email) to reconnect with an account they control.
 *
 * Best effort by contract: noticeConnectorDeparture NEVER throws. Callers may
 * fire and forget it.
 */

const GscConnection = require('../models/GscConnection');
const Ga4Connection = require('../models/Ga4Connection');
const BingConnection = require('../models/BingConnection');
const Organization = require('../models/Organization');
const User = require('../models/User');
const auditService = require('./auditService');
const notificationService = require('./notificationService');
const { htmlEscape } = require('../utils/htmlEscape');

// In-app notification type (listed in models/Notification NOTIFICATION_TYPES).
const NOTIFICATION_TYPE = 'integration.reconnect';

const LABELS = { gsc: 'Google Search Console', ga4: 'Google Analytics', bing: 'Bing Webmaster Tools' };

/** Which of the org's connections were made by `userId`. */
async function findConnectionsBy(organizationId, userId) {
  const q = { organizationId, connectedBy: userId };
  const [gsc, ga4, bing] = await Promise.all([
    GscConnection.findOne(q).select('_id').lean(),
    Ga4Connection.findOne(q).select('_id').lean(),
    BingConnection.findOne(q).select('_id').lean(),
  ]);
  const out = [];
  if (gsc) out.push('gsc');
  if (ga4) out.push('ga4');
  if (bing) out.push('bing');
  return out;
}

function listLabels(keys) {
  const names = keys.map((k) => LABELS[k]);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * @param {object} p
 * @param {*} p.organizationId
 * @param {*} p.userId      the departing user
 * @param {string} [p.email] the departing user's email (for the copy)
 * @param {'removed'|'left'|'account_deleted'} p.reason
 * @param {*} [p.actorId]   who caused it (null for system)
 * @returns {Promise<{ notified: boolean, connectors: string[] }>}
 */
async function noticeConnectorDeparture({ organizationId, userId, email = '', reason, actorId = null }) {
  // AI Audits: the address of somebody who left must not stay on public
  // reports. It runs beside the notice, so neither waits for the other.
  const cleared = organizationId
    ? require('./visibilityAudit/pageSettings').forgetReplyTo({ orgId: organizationId, email })
      .catch((err) => console.error('[visibility-audit] could not clear a reply address:', err.name))
    : null;
  try {
    if (!organizationId || !userId) return { notified: false, connectors: [] };
    const connectors = await findConnectionsBy(organizationId, userId);
    if (connectors.length === 0) return { notified: false, connectors };

    const org = await Organization.findById(organizationId).select('ownerId name').lean();
    if (!org) return { notified: false, connectors };

    auditService.record({
      organizationId,
      userId: actorId || null,
      actorEmail: actorId ? '' : 'system',
      action: 'integration.connector_departed',
      resourceId: userId,
      meta: { connectors, reason, email },
    });

    // The owner leaving their own org cannot happen (they must transfer first).
    if (!org.ownerId || String(org.ownerId) === String(userId)) return { notified: false, connectors };

    const who = email || 'A former member';
    const what = listLabels(connectors);
    const title = 'Reconnect your data sources';
    const body = `${who} is no longer in ${org.name}. Data from ${what} still comes through their account. Reconnect it with an account you control.`;

    await notificationService.emit({
      userId: org.ownerId,
      type: NOTIFICATION_TYPE,
      title,
      body,
      link: '/settings/integrations',
    });

    const owner = await User.findById(org.ownerId).select('email').lean();
    if (owner?.email) {
      try {
        const baseUrl = await require('./domainService').resolveBaseUrl(organizationId);
        const url = `${baseUrl}/settings/integrations`;
        const { sendEmail } = require('../utils/emailService');
        await sendEmail({
          to: owner.email,
          orgId: organizationId,
          subject: 'Reconnect your data sources',
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
              <h2 style="color: #111; margin-bottom: 16px;">Reconnect your data sources</h2>
              <p style="color: #555;">${htmlEscape(who)} is no longer in ${htmlEscape(org.name)}.</p>
              <p style="color: #555; margin-top: 16px;">They connected ${htmlEscape(what)} for your organization. Data still comes through their account.</p>
              <p style="color: #555; margin-top: 16px;">Reconnect it with an account you control.</p>
              <a href="${htmlEscape(url)}" style="display: inline-block; margin-top: 16px; padding: 14px 32px; background-color: #111; color: white; text-decoration: none; border-radius: 12px; font-weight: bold; font-size: 14px;">Open integrations</a>
            </div>
          `,
        });
      } catch (err) {
        console.error('[connectorDeparture] owner email failed:', err.message);
      }
    }
    return { notified: true, connectors };
  } catch (err) {
    console.error('[connectorDeparture] notice failed (non-fatal):', err.message);
    return { notified: false, connectors: [] };
  } finally {
    await cleared;
  }
}

module.exports = { noticeConnectorDeparture, findConnectionsBy, NOTIFICATION_TYPE };
