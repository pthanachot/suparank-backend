/**
 * Newsletter engagement + deliverability events.
 *
 *   recordOpen(sendId)          open pixel hit (signature already verified)
 *   recordClick(sendId, url)    signed click redirect (signature already verified)
 *   handleBrevoEvents(payload)  Brevo transactional webhook: bounces,
 *                               complaints, unsubscribes -> suppression
 *
 * None of these throw: tracking must never break the pixel, the redirect or
 * the 200 that Brevo needs (a non-200 makes Brevo retry, then disable the hook).
 */
const mongoose = require('mongoose');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const NewsletterLinkClick = require('../../models/NewsletterLinkClick');

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const ACTIVE = ['pending', 'subscribed'];
const SOFT_BOUNCE_LIMIT = 3;
const SOFT_BOUNCE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_EVENTS = 1000;
// Write caps per send (a link scanner or a forwarded email can hit the same
// signed URL thousands of times): the counters stop at COUNTER_CAP, and only
// the first LINK_ROWS_PER_SEND clicks get a NewsletterLinkClick row.
const COUNTER_CAP = 1000;
const LINK_ROWS_PER_SEND = 50;

const isId = (v) => typeof v === 'string' && OBJECT_ID_RE.test(v) && mongoose.isValidObjectId(v);

/** -> true when a send row was found and counted. */
async function recordOpen(sendId) {
  try {
    if (!isId(sendId)) return false;
    const now = new Date();
    const prev = await NewsletterSend.findOneAndUpdate(
      { _id: sendId, openCount: { $lt: COUNTER_CAP } },
      { $inc: { openCount: 1 } },
      { new: false }
    )
      .select('_id subscriberId openedAt')
      .lean();
    if (!prev) return false; // unknown send, or already at the cap
    if (!prev.openedAt) await NewsletterSend.updateOne({ _id: prev._id, openedAt: null }, { $set: { openedAt: now } });
    await NewsletterSubscriber.updateOne({ _id: prev.subscriberId }, { $set: { lastOpenedAt: now } });
    return true;
  } catch (err) {
    console.error('[newsletter] recordOpen failed:', err.message);
    return false;
  }
}

/** -> true when a send row was found and counted. A click implies an open. */
async function recordClick(sendId, url) {
  try {
    if (!isId(sendId)) return false;
    const now = new Date();
    const prev = await NewsletterSend.findOneAndUpdate(
      { _id: sendId, clickCount: { $lt: COUNTER_CAP } },
      { $inc: { clickCount: 1 } },
      { new: false }
    )
      .select('_id subscriberId campaignId clickedAt openedAt clickCount')
      .lean();
    if (!prev) return false; // unknown send, or already at the cap
    if (!prev.clickedAt) await NewsletterSend.updateOne({ _id: prev._id, clickedAt: null }, { $set: { clickedAt: now } });
    if (!prev.openedAt) {
      // Images blocked but the link was clicked: count the open too.
      await NewsletterSend.updateOne({ _id: prev._id, openedAt: null }, { $set: { openedAt: now }, $max: { openCount: 1 } });
    }
    if ((prev.clickCount || 0) < LINK_ROWS_PER_SEND) {
      await NewsletterLinkClick.create({
        campaignId: prev.campaignId,
        sendId: prev._id,
        url: String(url || '').slice(0, 2000),
        at: now,
      });
    }
    await NewsletterSubscriber.updateOne({ _id: prev.subscriberId }, { $set: { lastClickedAt: now, lastOpenedAt: now } });
    return true;
  } catch (err) {
    console.error('[newsletter] recordClick failed:', err.message);
    return false;
  }
}

// ─── Brevo webhook ───────────────────────────────────────────

/**
 * Brevo event names vary by product and version ("hard_bounce",
 * "hardBounce", "spam", "complaint"...). Normalize to letters only.
 */
const EVENT_KIND = {
  hardbounce: 'hard',
  invalidemail: 'invalid',
  invalid: 'invalid',
  blocked: 'blocked',
  softbounce: 'soft',
  spam: 'complaint',
  complaint: 'complaint',
  unsubscribed: 'unsubscribe',
  unsubscribe: 'unsubscribe',
  delivered: 'delivered',
};

function normalizeEvent(name) {
  return EVENT_KIND[String(name || '').toLowerCase().replace(/[^a-z]/g, '')] || null;
}

/**
 * The send an event is about: by Message-ID (with or without angle brackets),
 * else the subscriber's most recent send from the last 3 days.
 *
 * The webhook also receives events for every other transactional email on the
 * Brevo account (password resets, receipts). When the Message-ID matches no
 * newsletter send (one of those, or the relay rewrote the ID, or there is
 * none), the fallback only takes a send from the last 3 days (bounces and
 * complaints arrive fast), so an old campaign is never blamed. The address is
 * suppressed either way.
 *
 * The fallback goes through the subscriber (unique email index), then their
 * sends by subscriberId (indexed): NewsletterSend has no email index.
 */
const RECENT_MS = 3 * 24 * 60 * 60 * 1000;
async function findSendByMessageId(messageId) {
  const raw = typeof messageId === 'string' ? messageId.trim() : '';
  if (!raw) return null;
  const bare = raw.replace(/^<|>$/g, '');
  return NewsletterSend.findOne({ messageId: { $in: [bare, `<${bare}>`] } }).lean();
}

async function recentSendOf(subscriberId) {
  return NewsletterSend.findOne({ subscriberId, sentAt: { $gte: new Date(Date.now() - RECENT_MS) } })
    .sort({ sentAt: -1 })
    .lean();
}

async function handleOne(ev) {
  if (!ev || typeof ev !== 'object') return 'ignored';
  const kind = normalizeEvent(ev.event);
  if (!kind) return 'ignored';
  const email = String(ev.email || '').trim().toLowerCase().slice(0, 254);
  const now = new Date();

  if (kind === 'delivered') {
    // "3 soft bounces IN A ROW": a delivery resets the streak.
    if (!email) return 'ignored';
    await NewsletterSubscriber.updateOne(
      { email, softBounceCount: { $gt: 0 } },
      { $set: { softBounceCount: 0, softBounceAt: null } }
    );
    return 'processed';
  }

  const send = await findSendByMessageId(ev['message-id'] || ev.messageId || ev['Message-Id']);
  let sub = null;
  if (send) sub = await NewsletterSubscriber.findById(send.subscriberId).lean();
  if (!sub && email) sub = await NewsletterSubscriber.findOne({ email }).lean();
  if (!sub) return 'ignored';
  // A send only counts when it is this person's (never attribute across people).
  const ownSend = send && String(send.subscriberId) === String(sub._id) ? send : await recentSendOf(sub._id);

  if (kind === 'hard' || kind === 'invalid' || kind === 'blocked') {
    await NewsletterSubscriber.updateOne(
      { _id: sub._id, status: { $in: ACTIVE } },
      { $set: { status: 'bounced', bouncedAt: now } }
    );
    if (ownSend) {
      await NewsletterSend.updateOne({ _id: ownSend._id, bouncedAt: null }, { $set: { bouncedAt: now, bounceType: kind } });
    }
    return 'processed';
  }

  if (kind === 'soft') {
    // Counted inside a 30-day window that starts at the first soft bounce:
    // a mailbox that was full once a year never adds up to a suppression.
    let after = await NewsletterSubscriber.findOneAndUpdate(
      { _id: sub._id, softBounceAt: { $gte: new Date(now.getTime() - SOFT_BOUNCE_WINDOW_MS) } },
      { $inc: { softBounceCount: 1 }, $set: { lastSoftBounceAt: now } },
      { new: true }
    ).lean();
    if (!after) {
      // No window open (first soft bounce, or the last window passed): start one.
      after = await NewsletterSubscriber.findOneAndUpdate(
        { _id: sub._id },
        { $set: { softBounceCount: 1, softBounceAt: now, lastSoftBounceAt: now } },
        { new: true }
      ).lean();
    }
    const limitHit = after && after.softBounceCount >= SOFT_BOUNCE_LIMIT;
    if (limitHit) {
      await NewsletterSubscriber.updateOne(
        { _id: sub._id, status: { $in: ACTIVE } },
        { $set: { status: 'bounced', bouncedAt: now } }
      );
    }
    if (ownSend) {
      // A soft bounce is usually retried and delivered by the relay: it only
      // counts as a bounce on the send once it suppresses the address.
      await NewsletterSend.updateOne(
        { _id: ownSend._id, bouncedAt: null },
        { $set: { bounceType: 'soft', ...(limitHit ? { bouncedAt: now } : {}) } }
      );
    }
    return 'processed';
  }

  if (kind === 'complaint') {
    // The strongest signal: overrides pending/subscribed/unsubscribed.
    await NewsletterSubscriber.updateOne(
      { _id: sub._id, status: { $in: ['pending', 'subscribed', 'unsubscribed'] } },
      { $set: { status: 'complained', complainedAt: now } }
    );
    if (ownSend) await NewsletterSend.updateOne({ _id: ownSend._id, complainedAt: null }, { $set: { complainedAt: now } });
    return 'processed';
  }

  if (kind === 'unsubscribe') {
    const moved = await NewsletterSubscriber.updateOne(
      { _id: sub._id, status: { $in: ACTIVE } },
      {
        $set: {
          status: 'unsubscribed',
          unsubscribedAt: now,
          unsubscribeReason: 'Unsubscribed through the email provider',
          ...(ownSend ? { unsubscribeCampaignId: ownSend.campaignId } : {}),
        },
      }
    );
    if (ownSend && moved.modifiedCount) {
      await NewsletterSend.updateOne({ _id: ownSend._id, unsubscribedAt: null }, { $set: { unsubscribedAt: now } });
    }
    return 'processed';
  }
  return 'ignored';
}

/** Accepts one event or an array. Never throws. -> { processed, ignored, failed } */
async function handleBrevoEvents(payload) {
  const events = (Array.isArray(payload) ? payload : [payload]).slice(0, MAX_EVENTS);
  const out = { processed: 0, ignored: 0, failed: 0 };
  for (const ev of events) {
    try {
      const r = await handleOne(ev);
      out[r]++;
    } catch (err) {
      out.failed++;
      console.error('[newsletter] brevo event failed:', err.message);
    }
  }
  return out;
}

module.exports = {
  recordOpen,
  recordClick,
  handleBrevoEvents,
  normalizeEvent,
  COUNTER_CAP,
  LINK_ROWS_PER_SEND,
  SOFT_BOUNCE_WINDOW_MS,
};
