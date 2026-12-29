'use strict';

/**
 * Where icons and websites of brands are kept. The one place that talks to the
 * database, so that tests and the one-off checks can hand in a plain object
 * with the same functions.
 */

const mongoose = require('mongoose');

const DAY = 24 * 60 * 60 * 1000;
const CLAIM_MS = 3 * 60 * 1000; // longer than one icon can take
const KEEP_MS = 180 * DAY; // a row that nobody asks for

const Icon = () => require('../../models/SiteIcon');
const Brand = () => require('../../models/BrandSite');

/** One process gets the work: a second claim finds the row taken and its insert hits the unique index. */
async function claim(Model, field, value, now) {
  try {
    const row = await Model.findOneAndUpdate(
      { [field]: value, nextAt: { $lte: now }, claimedUntil: { $lte: now } },
      { $set: { claimedUntil: new Date(+now + CLAIM_MS) }, $setOnInsert: { nextAt: now, dropAt: new Date(+now + KEEP_MS) } },
      { upsert: true, new: true, projection: { [field]: 1 } }
    ).lean();
    return !!row;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

const mongoStore = {
  /** Without a connection nothing waits for one: an icon is never worth it. */
  ready: () => mongoose.connection.readyState === 1,

  icons: (domains) => Icon().find({ domain: { $in: domains } }).select('domain key status nextAt claimedUntil').lean(),
  iconByKey: (key) => Icon().findOne({ key, status: 'ok' }).select('mime bytes').lean(),
  claimIcon: (domain, now) => claim(Icon(), 'domain', domain, now),
  /** `icon` null keeps the picture that is there: a website that is down for an hour keeps its logo. */
  async saveIcon(domain, { status, icon = null, nextAt, now }) {
    const dates = { nextAt, claimedUntil: now, dropAt: new Date(+now + KEEP_MS), fetchedAt: now };
    if (icon) {
      await Icon().updateOne({ domain }, { $set: { ...dates, status: 'ok', key: icon.key, mime: icon.mime, bytes: icon.bytes, source: icon.source } }, { upsert: true });
      return;
    }
    await Icon().updateOne({ domain }, { $set: dates });
    await Icon().updateOne({ domain, status: { $ne: 'ok' } }, { $set: { status } });
  },

  brands: (names) => Brand().find({ name: { $in: names } }).select('name domain nextAt claimedUntil').lean(),
  claimBrand: (name, now) => claim(Brand(), 'name', name, now),
  async saveBrand(name, { domain, nextAt, now }) {
    await Brand().updateOne({ name }, { $set: { domain, nextAt, claimedUntil: now, dropAt: new Date(+now + KEEP_MS), fetchedAt: now } }, { upsert: true });
  },
};

module.exports = { mongoStore, DAY };
