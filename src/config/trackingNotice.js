'use strict';

/**
 * Accounts from before our own usage tracking get 14 days of notice, as our
 * privacy page promises for material changes. Until the notice is over, what
 * their browsers send is not kept and no visitor is linked to them. What our
 * server counts itself (steps, use of features) is not part of this.
 *
 * If the release moves to another day, move both dates.
 */
const trackingNotice = {
  RELEASED_AT: new Date('2026-12-30T00:00:00.000Z'),
  NOTICE_ENDS_AT: new Date('2027-01-14T00:00:00.000Z'),

  /**
   * @param {Date|undefined} createdAt  when the account was made. Not known counts as old.
   * @param {number|Date} at  when the browser told us something
   */
  mustWait(createdAt, at) {
    return !(createdAt >= trackingNotice.RELEASED_AT) && at < trackingNotice.NOTICE_ENDS_AT;
  },
};

module.exports = trackingNotice;
