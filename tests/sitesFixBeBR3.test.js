/**
 * Sites / GSC fix pass, group BE-B, round 3 (gscService).
 *
 *  - D12: no "previous period" comparison when that window is past GSC's
 *    ~16-month retention (Last 12 months).
 *  - Snapshot: when GSC has not returned the last day(s) yet, the 28-day
 *    window ends at the last returned day, so a flat site stays flat.
 *  - Top Pages: no per-page 25k-row requests; capped counts are flagged.
 *  - S13: exchangeCode (no DB write) + storeExchangedGrant split.
 *
 * googleapis is faked (no network); Mongo is in-memory.
 *
 *   node --test tests/sitesFixBeBR3.test.js
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY
  || 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';

// ─── Fake googleapis ───────────────────────────────────────────────────────

const { google } = require('googleapis');

const fake = {};
function resetFake() {
  fake.handler = () => ({ rows: [] });
  fake.calls = [];
  fake.revoked = [];
  fake.tokens = null;
  fake.tokenError = null;
  fake.tokenCalls = 0;
  fake.idPayload = null;
}
resetFake();

class FakeOAuth2 extends EventEmitter {
  setCredentials(c) { this.credentials = c; }
  generateAuthUrl(opts) { return `https://accounts.google.test/o/oauth2/auth?state=${encodeURIComponent(opts.state)}`; }
  async getToken() {
    fake.tokenCalls++;
    if (fake.tokenError) throw fake.tokenError;
    return { tokens: fake.tokens };
  }
  async verifyIdToken() { return { getPayload: () => fake.idPayload }; }
  async revokeToken(t) { fake.revoked.push(t); }
}

google.auth.OAuth2 = FakeOAuth2;
google.searchconsole = () => ({
  sites: { list: async () => ({ data: { siteEntry: [] } }) },
  searchanalytics: {
    query: async ({ siteUrl, requestBody }) => {
      fake.calls.push({ siteUrl, requestBody });
      return { data: fake.handler({ siteUrl, requestBody }) };
    },
  },
});

const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const GscConnection = require('../src/models/GscConnection');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Organization = require('../src/models/Organization');
const gsc = require('../src/services/gscService');

const { ObjectId } = mongoose.Types;
const DAY = 86400000;
const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';

function daysBetween(start, end) {
  const out = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += DAY) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function shift(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/** Aggregating fake of searchanalytics.query over dataset(page, date). */
function makeHandler(dataset, pages = ['/'], keywordOf = (p) => `kw${p}`) {
  return ({ requestBody }) => {
    const { startDate, endDate } = requestBody;
    const dims = requestBody.dimensions || [];
    const agg = new Map();
    for (const day of daysBetween(startDate, endDate)) {
      for (const p of pages) {
        const v = dataset(p, day);
        if (!v || !v.impressions) continue;
        let keys;
        if (dims.length === 0) keys = [];
        else if (dims[0] === 'date') keys = [day];
        else if (dims[0] === 'page' && dims[1] === 'query') keys = [p, keywordOf(p)];
        else if (dims[0] === 'page') keys = [p];
        else if (dims[0] === 'query') keys = [keywordOf(p)];
        else continue;
        const k = JSON.stringify(keys);
        const a = agg.get(k) || { keys, clicks: 0, impressions: 0, posW: 0 };
        a.clicks += v.clicks;
        a.impressions += v.impressions;
        a.posW += v.position * v.impressions;
        agg.set(k, a);
      }
    }
    const rows = [...agg.values()].map((a) => ({
      keys: a.keys,
      clicks: a.clicks,
      impressions: a.impressions,
      ctr: a.impressions ? a.clicks / a.impressions : 0,
      position: a.impressions ? a.posW / a.impressions : 0,
    }));
    if (dims[0] === 'date') rows.sort((x, y) => (x.keys[0] < y.keys[0] ? -1 : 1));
    else rows.sort((x, y) => y.clicks - x.clicks);
    return { rows: rows.slice(0, requestBody.rowLimit || 1000) };
  };
}

const NOW = new Date('2026-08-07T12:00:00Z'); // Pacific Aug 7 -> latest final day Aug 4
const END = '2026-08-04';

async function connectOrg(orgId, extra = {}) {
  return GscConnection.create({
    organizationId: orgId,
    accessToken: GscConnection.encrypt('access-1'),
    refreshToken: GscConnection.encrypt(extra.rawRefresh || 'refresh-1'),
    googleEmail: extra.googleEmail || 'owner@example.com',
    googleSub: extra.googleSub || 'sub-1',
  });
}

let propN = 0;
async function makeSite(orgId) {
  propN++;
  await Organization.updateOne(
    { _id: orgId },
    { $setOnInsert: { name: 'Test org', slug: `test-${orgId}`, ownerId: new ObjectId() } },
    { upsert: true }
  );
  return Site.create({
    organizationId: orgId,
    workspaceId: new ObjectId(),
    url: `https://r3s${propN}.test/`,
    gscPropertyId: `sc-domain:r3s${propN}.test`,
    gscPropertyType: 'DOMAIN',
    verified: true,
  });
}

before(async () => {
  await connect();
}, { timeout: 180000 });

after(async () => {
  await disconnect();
});

beforeEach(async () => {
  resetFake();
  await clear();
});

// ─── D12: previous window and GSC retention ───────────────────────────────

describe('D12 previous period inside GSC retention', () => {
  // Fake GSC with ~16 months of retention: nothing older than 486 days.
  const oldestKept = shift(END, -486);
  const flatWithRetention = (p, d) => (d >= oldestKept ? { clicks: 10, impressions: 100, position: 5 } : null);

  test('Last 12 months: no previous totals or range, and no query for them', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(flatWithRetention);
    const ov = await gsc.getOverviewData(orgId, 'sc-domain:ret.test', '12m', { now: NOW });
    assert.equal(ov.totals.clicks, 3650);
    assert.equal(ov.previousTotals, null, 'a 4-month remnant must not be compared with a full year');
    assert.equal(ov.previousRange, null);
    assert.deepEqual(ov.range, { startDate: shift(END, -364), endDate: END });
    assert.ok(fake.calls.every((c) => c.requestBody.startDate >= ov.range.startDate), 'no query before the current window');
    assert.equal(fake.calls.length, 2);
  });

  test('ranges whose previous window GSC still keeps get a like-for-like comparison', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(flatWithRetention);
    for (const [range, days] of [['7d', 7], ['28d', 28], ['3m', 90], ['6m', 180]]) {
      const ov = await gsc.getOverviewData(orgId, 'sc-domain:ret.test', range, { now: NOW, fresh: true });
      assert.equal(ov.totals.clicks, days * 10, range);
      assert.equal(ov.previousTotals.clicks, days * 10, `${range}: flat site compares equal`);
      assert.deepEqual(ov.previousRange, { startDate: shift(END, -(2 * days - 1)), endDate: shift(END, -days) }, range);
    }
  });

  test('the retention cut-off is about 16 months (480 days) before the latest final day', () => {
    assert.equal(gsc.GSC_RETENTION_DAYS, 480);
    // 6m previous window starts 359 days back: kept. 12m starts 729 back: dropped.
    assert.ok(2 * 180 - 1 <= gsc.GSC_RETENTION_DAYS);
    assert.ok(2 * 365 - 1 > gsc.GSC_RETENTION_DAYS);
  });
});

// ─── Snapshot window ends at the last day GSC returned ────────────────────

describe('snapshot when GSC has not returned the end day', () => {
  async function snapshot(dataset) {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(dataset);
    const site = await makeSite(orgId);
    const result = await gsc.refreshSiteStats(site._id, { now: NOW });
    const doc = await Site.findById(site._id).lean();
    return { result, s: doc.snapshotStats, site };
  }
  const flat = { clicks: 10, impressions: 100, position: 5 };

  test('a flat site missing the end day stays flat over 28 returned days', async () => {
    const { result, s } = await snapshot((p, d) => (d === END ? null : flat));
    assert.deepEqual(result, { status: 'refreshed' });
    assert.equal(s.trendDirection, 'flat', 'was "down" when the missing day counted as zero');
    assert.deepEqual(s.clicksTrend, [40, 40, 40, 40, 40, 40, 40]);
    assert.deepEqual(s.range, { startDate: shift(END, -28), endDate: shift(END, -1) });
    assert.equal(s.clicks, 280);
    assert.equal(s.prev.clicks, 280);
    assert.equal(s.daysWithData, 28);
  });

  test('two and three late days are absorbed too', async () => {
    for (const late of [2, 3]) {
      const lastReturned = shift(END, -late);
      const { s } = await snapshot((p, d) => (d > lastReturned ? null : flat));
      assert.equal(s.trendDirection, 'flat', `${late} late days`);
      assert.deepEqual(s.range, { startDate: shift(lastReturned, -27), endDate: lastReturned });
      assert.equal(s.clicks, 280);
    }
  });

  test('complete data keeps the normal 28 days ending at the latest final day', async () => {
    const { s } = await snapshot(() => flat);
    assert.deepEqual(s.range, { startDate: shift(END, -27), endDate: END });
    assert.equal(s.trendDirection, 'flat');
  });

  test('gaps between returned days stay zeros', async () => {
    const hole = shift(END, -10);
    const { s } = await snapshot((p, d) => (d === END || d === hole ? null : flat));
    assert.deepEqual(s.range, { startDate: shift(END, -28), endDate: shift(END, -1) });
    assert.equal(s.clicks, 270, 'the mid-window gap is a zero day');
    assert.equal(s.daysWithData, 27);
  });

  test('a site that really stopped getting traffic still reads Declining', async () => {
    // No rows for the last 5 days: longer than any GSC delay we absorb.
    const { s } = await snapshot((p, d) => (d > shift(END, -5) ? null : flat));
    assert.deepEqual(s.range, { startDate: shift(END, -27), endDate: END });
    assert.equal(s.trendDirection, 'down');
  });

  test('a sparse site keeps its empty last day as a zero', async () => {
    // Rows on 1 day in 3 only: an empty last day is a normal gap there.
    const { s } = await snapshot((p, d) => (Math.round(Date.parse(`${d}T00:00:00Z`) / DAY) % 3 === 0 && d !== END ? flat : null));
    assert.equal(s.range.endDate, END);
  });

  test('the current month row ends at the last returned day, with no fake zero', async () => {
    const { site } = await snapshot((p, d) => (d === END ? null : flat));
    const aug = await GscPeriodStat.findOne({ siteId: site._id, period: '2026-08' }).lean();
    assert.equal(aug.rangeEnd, shift(END, -1));
    assert.deepEqual(aug.daily.map((d) => d.clicks), [10, 10, 10]);
    assert.equal(aug.clicks, 30);
    const july = await GscPeriodStat.findOne({ siteId: site._id, period: '2026-07' }).lean();
    assert.equal(july.rangeEnd, '2026-07-31');
  });

  test('snapshotEndDay rules (pure)', () => {
    const rows = (days) => days.map((d) => ({ keys: [d], clicks: 1, impressions: 1 }));
    const all = daysBetween(shift(END, -30), END);
    assert.equal(gsc.snapshotEndDay(rows(all), END), END);
    assert.equal(gsc.snapshotEndDay([], END), END, 'no data at all: nothing to shift to');
    assert.equal(gsc.snapshotEndDay(rows(all.slice(0, -1)), END), shift(END, -1));
    assert.equal(gsc.snapshotEndDay(rows(all.slice(0, -3)), END), shift(END, -3));
    assert.equal(gsc.snapshotEndDay(rows(all.slice(0, -4)), END), END, 'beyond the 3-day slack');
    // Young site with data on its last 3 returned days only: no gaps, so shift
    assert.equal(gsc.snapshotEndDay(rows([shift(END, -3), shift(END, -2), shift(END, -1)]), END), shift(END, -1));
    // Rows after `end` are ignored
    assert.equal(gsc.snapshotEndDay(rows([...all.slice(0, -1), shift(END, 2)]), END), shift(END, -1));
  });
});

// ─── Top Pages keyword counts ─────────────────────────────────────────────

describe('Top Pages keyword counts without per-page requests', () => {
  test('an uncapped site-wide request gives exact counts and two requests', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(() => ({ clicks: 3, impressions: 30, position: 4 }), ['/a', '/b']);
    const r = await gsc.getTopPages(orgId, 'sc-domain:tp.test', '28d', { now: NOW });
    assert.equal(r.keywordCountsPartial, false);
    assert.deepEqual(r.pages.map((p) => [p.page, p.keywordsCount, p.keywordsCountCapped]).sort(),
      [['/a', 1, false], ['/b', 1, false]]);
    assert.equal(fake.calls.length, 2);
  });

  test('a capped site-wide request flags every count as "at least" with no extra requests', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const pages = Array.from({ length: 50 }, (_, i) => `/p${i}`);
    fake.handler = ({ requestBody }) => {
      const dims = requestBody.dimensions;
      if (dims.length === 1 && dims[0] === 'page') {
        return { rows: pages.map((p, i) => ({ keys: [p], clicks: 1000 - i, impressions: 10000, ctr: 0.1, position: 3 })) };
      }
      assert.equal(requestBody.dimensionFilterGroups, undefined, 'no page-filtered request');
      return { rows: Array.from({ length: requestBody.rowLimit }, (_, i) => ({ keys: [pages[i % 50], `q${i}`], clicks: 1, impressions: 1, ctr: 1, position: 1 })) };
    };
    const r = await gsc.getTopPages(orgId, 'sc-domain:big.test', '12m', { now: NOW });
    assert.equal(r.keywordCountsPartial, true);
    assert.equal(r.pages.length, 50);
    assert.ok(r.pages.every((p) => p.keywordsCountCapped === true && p.keywordsCount === 500));
    assert.equal(fake.calls.length, 2, 'was 52 with per-page counting');
  });
});

// ─── S13: exchange split ──────────────────────────────────────────────────

describe('S13 exchangeCode / storeExchangedGrant', () => {
  const userId = String(new ObjectId());
  function grant(refresh, sub, email, scope = `${GSC_SCOPE} openid email`) {
    fake.tokens = { access_token: `acc-${refresh}`, refresh_token: refresh, scope, expiry_date: Date.now() + 3600e3, id_token: 'idt' };
    fake.idPayload = { sub, email };
  }

  test('exchangeCode returns tokens and identity and writes nothing', async () => {
    grant('R1', 'sub-1', 'a@x.test');
    const ex = await gsc.exchangeCode('code');
    assert.equal(ex.googleSub, 'sub-1');
    assert.equal(ex.googleEmail, 'a@x.test');
    assert.equal(ex.tokens.refresh_token, 'R1');
    assert.equal(ex.tokens.access_token, 'acc-R1');
    assert.equal(ex.tokens.scope, `${GSC_SCOPE} openid email`);
    assert.equal(typeof ex.tokens.expiry_date, 'number');
    assert.equal(ex.tokens.id_token, undefined, 'nothing more than needed is handed out for parking');
    assert.equal(await GscConnection.countDocuments({}), 0);
  });

  test('exchangeCode throws SCOPE_DENIED or GSC_EXCHANGE_FAILED', async () => {
    grant('R1', 'sub-1', 'a@x.test', 'openid email');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, ['acc-R1'], 'the partial grant is dropped');

    fake.tokenError = Object.assign(new Error('invalid_grant: code already used'), { response: { status: 400 } });
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'GSC_EXCHANGE_FAILED' && !/invalid_grant/.test(err.message));

    fake.tokenError = null;
    fake.tokens = { access_token: 'a', scope: GSC_SCOPE };
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'GSC_EXCHANGE_FAILED');
    assert.equal(await GscConnection.countDocuments({}), 0);
  });

  test('a parked grant (JSON round trip) is stored like the normal callback', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId, { rawRefresh: 'OLD', googleSub: 'sub-0', googleEmail: 'old@x.test' });
    await GscConnection.updateOne({ organizationId: orgId }, {
      $set: { persistData: false, needsReconnect: true, needsReconnectAt: new Date(), needsReconnectReason: 'revoked' },
    });
    grant('R2', 'sub-2', 'b@x.test');
    const exchanged = JSON.parse(JSON.stringify(await gsc.exchangeCode('code')));
    const payload = { orgId: String(orgId), workspaceNumber: '3', userId };

    const res = await gsc.storeExchangedGrant(payload, exchanged, userId);
    assert.deepEqual(res, {
      orgId: String(orgId),
      workspaceNumber: '3',
      googleEmail: 'b@x.test',
      googleSub: 'sub-2',
      previous: { refreshToken: 'OLD', googleSub: 'sub-0', googleEmail: 'old@x.test' },
    });
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(GscConnection.decrypt(conn.refreshToken), 'R2');
    assert.equal(GscConnection.decrypt(conn.accessToken), 'acc-R2');
    assert.equal(conn.persistData, false, 'storage preference kept');
    assert.equal(conn.needsReconnect, false);
    assert.equal(conn.needsReconnectReason ?? null, null);
    assert.ok(conn.scopes.includes(GSC_SCOPE));
    assert.equal(String(conn.connectedBy), userId);
    assert.deepEqual(await gsc.revokePreviousGrant(orgId, res.previous, res), { revoked: true });
    assert.deepEqual(fake.revoked, ['OLD']);
  });

  test('storeExchangedGrant refuses another user, an unverified state and an incomplete grant', async () => {
    const orgId = new ObjectId();
    grant('R3', 'sub-3', 'c@x.test');
    const exchanged = await gsc.exchangeCode('code');
    const payload = { orgId: String(orgId), userId };
    await assert.rejects(gsc.storeExchangedGrant(payload, exchanged, String(new ObjectId())), (err) => err.code === 'GSC_BAD_STATE');
    await assert.rejects(gsc.storeExchangedGrant('raw-state', exchanged, userId), (err) => err.code === 'GSC_BAD_STATE');
    await assert.rejects(gsc.storeExchangedGrant(payload, { tokens: { ...exchanged.tokens, scope: 'openid' } }, userId),
      (err) => err.code === 'GSC_EXCHANGE_FAILED');
    await assert.rejects(gsc.storeExchangedGrant(payload, { tokens: { ...exchanged.tokens, refresh_token: null } }, userId),
      (err) => err.code === 'GSC_EXCHANGE_FAILED');
    await assert.rejects(gsc.storeExchangedGrant(payload, null, userId), (err) => err.code === 'GSC_EXCHANGE_FAILED');
    assert.equal(await GscConnection.countDocuments({}), 0);
  });

  test('exchangeCodeAndStore composes both and checks the state before calling Google', async () => {
    const orgId = new ObjectId();
    grant('R4', 'sub-4', 'd@x.test');
    await assert.rejects(gsc.exchangeCodeAndStore('code', { orgId: String(orgId), userId }, String(new ObjectId())),
      (err) => err.code === 'GSC_BAD_STATE');
    assert.equal(fake.tokenCalls, 0, 'a code is not spent on a refused state');

    const res = await gsc.exchangeCodeAndStore('code', { orgId: String(orgId), workspaceNumber: '1', userId }, userId);
    assert.deepEqual(res, { orgId: String(orgId), workspaceNumber: '1', googleEmail: 'd@x.test', googleSub: 'sub-4', previous: null });
    assert.equal(GscConnection.decrypt((await GscConnection.findOne({ organizationId: orgId }).lean()).refreshToken), 'R4');
  });

  test('discardExchangedGrant revokes only an account no org uses', async () => {
    grant('R5', 'sub-5', 'e@x.test');
    const lonely = await gsc.exchangeCode('code');
    assert.deepEqual(await gsc.discardExchangedGrant(lonely), { revoked: true });
    assert.deepEqual(fake.revoked, ['R5']);

    // Same Google account already connected to some org (even the target):
    // revoking would kill that connection too.
    await connectOrg(new ObjectId(), { rawRefresh: 'LIVE', googleSub: 'sub-6', googleEmail: 'f@x.test' });
    grant('R6', 'sub-6', 'f@x.test');
    assert.deepEqual(await gsc.discardExchangedGrant(await gsc.exchangeCode('code')), { revoked: false, reason: 'shared' });

    assert.deepEqual(await gsc.discardExchangedGrant({ tokens: { refresh_token: 'R7' } }), { revoked: false, reason: 'unknown_account' });
    assert.deepEqual(await gsc.discardExchangedGrant(null), { revoked: false, reason: 'no_token' });
    assert.deepEqual(fake.revoked, ['R5']);
  });
});
