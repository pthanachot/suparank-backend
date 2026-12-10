/**
 * Newsletter segments (services/newsletter/segmentService.js, the BLOCK C
 * admin routes, campaignService's segment/rules audiences) against a real
 * in-memory MongoDB and the REAL send worker.
 *
 * Only the mailer and the system-settings cache are faked (require.cache).
 * The BLOCK C routes are taken from the real admin router and re-mounted
 * without the auth gate (adminAuthzCoverage.test.js proves the gate).
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';
process.env.EMAIL_HOST = 'smtp.test';
process.env.EMAIL_USER = 'user';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', '..', 'src');

const outbox = [];
const mailPath = require.resolve(path.join(SRC, 'utils/emailService.js'));
require.cache[mailPath] = {
  id: mailPath,
  filename: mailPath,
  loaded: true,
  exports: {
    sendEmail: async (opts) => {
      outbox.push(opts);
    },
    sendVerificationCodeEmail: async () => {},
    sendPasswordResetCodeEmail: async () => {},
  },
};
const systemState = { emailNotificationsEnabled: true, maintenanceMode: false };
const sysPath = require.resolve(path.join(SRC, 'services/systemSettingsService.js'));
require.cache[sysPath] = {
  id: sysPath,
  filename: sysPath,
  loaded: true,
  exports: {
    getSettings: () => systemState,
    loadSettings: async () => systemState,
    updateSettings: async () => systemState,
    onSettingsChange: () => {},
    DEFAULTS: {},
  },
};

const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const NewsletterCampaign = require(path.join(SRC, 'models/NewsletterCampaign'));
const NewsletterSend = require(path.join(SRC, 'models/NewsletterSend'));
const NewsletterSubscriber = require(path.join(SRC, 'models/NewsletterSubscriber'));
const NewsletterSegment = require(path.join(SRC, 'models/NewsletterSegment'));
const AdminAuditLog = require(path.join(SRC, 'models/AdminAuditLog'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const campaignService = require(path.join(SRC, 'services/newsletter/campaignService'));
const segmentService = require(path.join(SRC, 'services/newsletter/segmentService'));
const sender = require(path.join(SRC, 'services/newsletter/sender'));
const tokens = require(path.join(SRC, 'services/newsletter/tokens'));
const adminRouter = require(path.join(SRC, 'routes/adminRoutes'));
const controller = require(path.join(SRC, 'controllers/newsletterSegmentController'));
const AUDIT = require(path.join(SRC, 'services/adminAuditActions'));

const DAY = 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BLOCK_C_HANDLERS = new Set(Object.values(controller).filter((fn) => typeof fn === 'function'));

let server;
let base;
let seq = 0;

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    req.user = { userId: '507f191e810c19729de860ea', email: 'admin@x.co' };
    next();
  });
  const r = express.Router();
  require(path.join(SRC, 'middleware/validateIdParams'))(r);
  let mounted = 0;
  for (const layer of adminRouter.stack) {
    if (!layer.route) continue;
    const handles = layer.route.stack.map((s) => s.handle);
    const handler = handles[handles.length - 1];
    if (!BLOCK_C_HANDLERS.has(handler)) continue;
    for (const m of Object.keys(layer.route.methods)) {
      r[m](layer.route.path, handler);
      mounted += 1;
    }
  }
  app.use('/api/admin', r);
  return { app, mounted };
}

async function call(method, url, body) {
  const res = await fetch(`${base}/api/admin${url}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}

async function sub(over = {}) {
  seq += 1;
  return NewsletterSubscriber.create({
    email: `p${seq}@example.com`,
    name: `Pat${seq}`,
    status: 'subscribed',
    subscribedAt: new Date(),
    unsubToken: tokens.randomToken(),
    ...over,
  });
}

/** Emails matched by an audience, sorted. */
async function emailsFor(audience, now) {
  const filter = await segmentService.audienceFilter(audience, { now });
  const rows = await NewsletterSubscriber.find(filter).select('email').lean();
  return rows.map((r) => r.email).sort();
}

const rules = (conditions, match = 'all') => ({ type: 'rules', rules: { match, conditions } });

async function rejectsWith(promise, status, code) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.status, status, `status ${e.status} (${e.message})`);
    if (code) assert.equal(e.code, code);
    assert.ok(!/—/.test(e.message), 'no em dash in messages');
    return true;
  });
}

/** A sent campaign with one send row per entry: { s: subscriber, opened, clicked, status }. */
async function sentCampaign(rows, over = {}) {
  const c = await NewsletterCampaign.create({
    name: 'Issue 1',
    subject: 'Hello {{name|there}}',
    preheader: 'Pre',
    content: 'Body text.',
    status: 'sent',
    startedAt: new Date(Date.now() - DAY),
    completedAt: new Date(),
    materializedAt: new Date(),
    ...over,
  });
  await NewsletterSend.insertMany(
    rows.map(({ s, opened, clicked, status = 'sent' }) => ({
      campaignId: c._id,
      subscriberId: s._id,
      email: s.email,
      status,
      sentAt: status === 'sent' ? new Date() : null,
      openedAt: opened || clicked ? new Date() : null,
      clickedAt: clicked ? new Date() : null,
    }))
  );
  return c;
}

before(async () => {
  await connect();
  await Promise.all([
    NewsletterSend.init(),
    NewsletterSubscriber.init(),
    NewsletterCampaign.init(),
    NewsletterSegment.init(),
  ]);
  const { app, mounted } = buildApp();
  assert.equal(mounted, 6, 'every BLOCK C route is mounted from the real admin router');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await disconnect();
});
beforeEach(async () => {
  await clear();
  settingsService._resetCache();
  outbox.length = 0;
  systemState.emailNotificationsEnabled = true;
});

// ─── cleanRules ─────────────────────────────────────────────────────────────

describe('cleanRules', () => {
  const bad = (r, re) => {
    assert.throws(
      () => segmentService.cleanRules(r),
      (e) => {
        assert.equal(e.status, 400);
        assert.equal(e.code, 'invalid_rules');
        assert.ok(!/—/.test(e.message), 'no em dash');
        if (re) assert.match(e.message, re);
        return true;
      }
    );
  };

  it('normalizes a valid rule set', () => {
    const out = segmentService.cleanRules({
      conditions: [
        { field: 'tag', op: 'has', value: ' Early Bird ' },
        { field: 'source', op: 'is', value: 'Import' },
        { field: 'source', op: 'contains', value: ' popup ' },
        { field: 'joined', op: 'within_days', value: '30' },
        { field: 'opened', op: 'not_within_days', value: 90 },
        { field: 'clicked', op: 'within_days', value: 7 },
        { field: 'campaign', op: 'not_opened', value: '507F191E810C19729DE860EA' },
      ],
      extra: 'dropped',
    });
    assert.deepEqual(out, {
      match: 'all',
      conditions: [
        { field: 'tag', op: 'has', value: 'early-bird' },
        { field: 'source', op: 'is', value: 'import' },
        { field: 'source', op: 'contains', value: 'popup' },
        { field: 'joined', op: 'within_days', value: 30 },
        { field: 'opened', op: 'not_within_days', value: 90 },
        { field: 'clicked', op: 'within_days', value: 7 },
        { field: 'campaign', op: 'not_opened', value: '507f191e810c19729de860ea' },
      ],
    });
  });

  it('rejects bad shapes with a readable message naming the rule', () => {
    bad(null, /at least one rule/);
    bad([], /at least one rule/);
    bad({ conditions: [] }, /at least one rule/);
    bad({ match: 'some', conditions: [{ field: 'tag', op: 'has', value: 'a' }] }, /all rules or any rule/);
    bad({ conditions: Array.from({ length: 11 }, () => ({ field: 'tag', op: 'has', value: 'a' })) }, /10 rules or fewer/);
    bad({ conditions: [{ field: 'tag', op: 'has', value: 'a' }, { field: 'nope', op: 'has', value: 'a' }] }, /^Rule 2: pick what/);
    bad({ conditions: [{ field: '__proto__', op: 'has', value: 'a' }] }, /pick what/);
    bad({ conditions: [{ field: 'tag', op: 'is', value: 'a' }] }, /valid condition/);
    bad({ conditions: [{ field: 'tag', op: 'has', value: '!!!' }] }, /pick a tag/);
    bad({ conditions: [{ field: 'source', op: 'is', value: 'twitter' }] }, /site, admin, import or api/);
    bad({ conditions: [{ field: 'source', op: 'contains', value: '  ' }] }, /enter a source/);
    bad({ conditions: [{ field: 'source', op: 'contains', value: 'x'.repeat(101) }] }, /under 100/);
    bad({ conditions: [{ field: 'joined', op: 'within_days', value: 0 }] }, /1 to 3,650/);
    bad({ conditions: [{ field: 'opened', op: 'within_days', value: 1.5 }] }, /number of days/);
    bad({ conditions: [{ field: 'clicked', op: 'within_days', value: 4000 }] }, /number of days/);
    bad({ conditions: [{ field: 'campaign', op: 'opened', value: 'abc' }] }, /pick a campaign/);
    bad({ conditions: [{ field: 'campaign', op: 'opened', value: 'aaaaaaaaaaaa' }] }, /pick a campaign/);
  });
});

// ─── audienceFilter ─────────────────────────────────────────────────────────

describe('audienceFilter', () => {
  it('tag, source, joined, opened and clicked conditions; always subscribed only', async () => {
    const now = new Date();
    const a = await sub({ tags: ['vip'], source: 'site', sourceDetail: 'popup:/pricing', lastOpenedAt: new Date(now - 2 * DAY) });
    const b = await sub({ tags: ['vip', 'beta'], source: 'import', sourceDetail: 'csv', lastClickedAt: new Date(now - 40 * DAY) });
    const c = await sub({ tags: [], source: 'admin', createdAt: new Date(now - 100 * DAY) });
    await sub({ tags: ['vip'], status: 'unsubscribed', lastOpenedAt: now });
    await sub({ tags: ['vip'], status: 'pending' });

    assert.deepEqual(await emailsFor(rules([{ field: 'tag', op: 'has', value: 'vip' }]), now), [a.email, b.email].sort());
    assert.deepEqual(await emailsFor(rules([{ field: 'tag', op: 'not_has', value: 'vip' }]), now), [c.email]);
    assert.deepEqual(await emailsFor(rules([{ field: 'source', op: 'is', value: 'import' }]), now), [b.email]);
    assert.deepEqual(await emailsFor(rules([{ field: 'source', op: 'contains', value: 'POPUP' }]), now), [a.email]);
    // "contains" also matches the source itself, and regex characters are literal.
    assert.deepEqual(await emailsFor(rules([{ field: 'source', op: 'contains', value: 'admi' }]), now), [c.email]);
    assert.deepEqual(await emailsFor(rules([{ field: 'source', op: 'contains', value: '.*' }]), now), []);
    assert.deepEqual(await emailsFor(rules([{ field: 'joined', op: 'before_days', value: 30 }]), now), [c.email]);
    assert.deepEqual(
      await emailsFor(rules([{ field: 'joined', op: 'within_days', value: 30 }]), now),
      [a.email, b.email].sort()
    );
    assert.deepEqual(await emailsFor(rules([{ field: 'opened', op: 'within_days', value: 7 }]), now), [a.email]);
    // never opened counts as "not opened within N days"
    assert.deepEqual(
      await emailsFor(rules([{ field: 'opened', op: 'not_within_days', value: 7 }]), now),
      [b.email, c.email].sort()
    );
    assert.deepEqual(await emailsFor(rules([{ field: 'clicked', op: 'within_days', value: 30 }]), now), []);
    assert.deepEqual(
      await emailsFor(rules([{ field: 'clicked', op: 'not_within_days', value: 30 }]), now),
      [a.email, b.email, c.email].sort()
    );
  });

  it('match all ANDs, match any ORs (still subscribed only)', async () => {
    const now = new Date();
    const a = await sub({ tags: ['vip'], source: 'site' });
    const b = await sub({ tags: ['beta'], source: 'import' });
    await sub({ tags: ['vip'], source: 'import', status: 'bounced' });
    const conds = [
      { field: 'tag', op: 'has', value: 'vip' },
      { field: 'source', op: 'is', value: 'import' },
    ];
    assert.deepEqual(await emailsFor(rules(conds, 'all'), now), []);
    assert.deepEqual(await emailsFor(rules(conds, 'any'), now), [a.email, b.email].sort());
    const f = await segmentService.audienceFilter(rules(conds, 'any'), { now });
    assert.equal(f.status, 'subscribed');
  });

  it('campaign conditions resolve through the sends (not_opened = received and not opened)', async () => {
    const now = new Date();
    const opener = await sub();
    const clicker = await sub();
    const silent = await sub();
    const failed = await sub();
    const gone = await sub({ status: 'unsubscribed' });
    const outsider = await sub();
    const c = await sentCampaign([
      { s: opener, opened: true },
      { s: clicker, clicked: true },
      { s: silent },
      { s: failed, status: 'failed' },
      { s: gone },
    ]);
    const cond = (op) => rules([{ field: 'campaign', op, value: String(c._id) }]);
    assert.deepEqual(await emailsFor(cond('received'), now), [opener.email, clicker.email, silent.email].sort());
    assert.deepEqual(await emailsFor(cond('opened'), now), [opener.email, clicker.email].sort());
    assert.deepEqual(await emailsFor(cond('not_opened'), now), [silent.email]);
    assert.deepEqual(await emailsFor(cond('clicked'), now), [clicker.email]);
    assert.deepEqual(await emailsFor(cond('not_clicked'), now), [opener.email, silent.email].sort());
    assert.ok(!(await emailsFor(cond('received'), now)).includes(outsider.email));
    // A campaign that does not exist matches nobody (never everybody).
    assert.deepEqual(
      await emailsFor(rules([{ field: 'campaign', op: 'not_opened', value: '507f191e810c19729de860ea' }]), now),
      []
    );
  });

  it('segment audiences load the saved rules; a deleted segment is segment_missing', async () => {
    const a = await sub({ tags: ['vip'] });
    await sub();
    const seg = await segmentService.create({ name: 'VIPs', rules: { conditions: [{ field: 'tag', op: 'has', value: 'vip' }] } });
    assert.deepEqual(await emailsFor({ type: 'segment', segmentId: seg.id }), [a.email]);
    await NewsletterSegment.deleteOne({ _id: seg.id });
    await rejectsWith(segmentService.audienceFilter({ type: 'segment', segmentId: seg.id }), 400, 'segment_missing');
    await rejectsWith(segmentService.audienceFilter({ type: 'segment', segmentId: null }), 400, 'segment_missing');
    await rejectsWith(segmentService.audienceFilter({ type: 'rules', rules: null }), 400, 'invalid_rules');
  });

  it('campaignService.resolveAudience / audienceCount / checkSendable use it', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' });
    await sub({ tags: ['vip'] });
    await sub({ tags: ['vip'] });
    await sub();
    const audience = rules([{ field: 'tag', op: 'has', value: 'vip' }]);
    assert.equal(await campaignService.audienceCount(audience), 2);
    const empty = rules([{ field: 'tag', op: 'has', value: 'nobody' }]);
    const problem = await campaignService.checkSendable({ subject: 'S', content: 'C', audience: empty });
    assert.equal(problem.code, 'empty_audience');
    assert.equal(await campaignService.checkSendable({ subject: 'S', content: 'C', audience }), null);
  });
});

// ─── campaignService.cleanInput (audience branch) ───────────────────────────

describe('campaign audience input', () => {
  it('accepts segment and rules audiences, validates them, and clears stale fields', async () => {
    const seg = await segmentService.create({ name: 'Tagged', rules: { conditions: [{ field: 'tag', op: 'has', value: 'a' }] } });
    const c = await campaignService.create({ subject: 'S', audience: { type: 'segment', segmentId: seg.id, tags: ['x'] } });
    assert.equal(c.audience.type, 'segment');
    assert.equal(String(c.audience.segmentId), seg.id);
    assert.deepEqual([...c.audience.tags], []);

    const { campaign } = await campaignService.update(c._id, {
      audience: { type: 'rules', rules: { match: 'any', conditions: [{ field: 'joined', op: 'within_days', value: '7' }] } },
    });
    assert.equal(campaign.audience.type, 'rules');
    assert.equal(campaign.audience.segmentId, null);
    assert.deepEqual(campaign.audience.rules, { match: 'any', conditions: [{ field: 'joined', op: 'within_days', value: 7 }] });
    const ser = campaignService.serialize(campaign);
    assert.equal(ser.audience.type, 'rules');
    assert.equal(ser.audience.rules.conditions.length, 1);

    const back = await campaignService.update(c._id, { audience: { type: 'all' } });
    assert.equal(back.campaign.audience.rules, null);

    await rejectsWith(campaignService.update(c._id, { audience: { type: 'segment', segmentId: 'nope' } }), 400, 'invalid_input');
    await rejectsWith(campaignService.update(c._id, { audience: { type: 'rules', rules: { conditions: [] } } }), 400, 'invalid_rules');
    await rejectsWith(campaignService.update(c._id, { audience: { type: 'everyone' } }), 400, 'invalid_input');
  });

  it('an unchanged rules audience is not reported as changed', async () => {
    const audience = rules([{ field: 'tag', op: 'has', value: 'a' }]);
    const c = await campaignService.create({ subject: 'S', audience });
    const r = await campaignService.update(c._id, { audience, subject: 'S2' });
    assert.deepEqual(r.changed, ['subject']);
  });

  it('assertAudience refuses a dangling segment pointer and untracked open or click rules', async () => {
    const seg = await segmentService.create({ name: 'Live', rules: { conditions: [{ field: 'tag', op: 'has', value: 'a' }] } });
    await segmentService.assertAudience({ type: 'segment', segmentId: seg.id });
    await segmentService.assertAudience({ type: 'all', tags: [] });
    await segmentService.assertAudience({ type: 'tags', tags: ['a'] });
    await segmentService.assertAudience(null);

    await NewsletterSegment.deleteOne({ _id: seg.id });
    await rejectsWith(segmentService.assertAudience({ type: 'segment', segmentId: seg.id }), 400, 'segment_missing');
    await rejectsWith(segmentService.assertAudience({ type: 'segment', segmentId: null }), 400, 'segment_missing');

    // A rule on a deleted campaign is allowed here (it matches nobody) ...
    await segmentService.assertAudience(rules([{ field: 'campaign', op: 'not_opened', value: '507f191e810c19729de860ea' }]));
    // ... but asking who did not open a campaign that never tracked opens is not.
    const blind = await sentCampaign([], { trackOpens: false });
    await rejectsWith(
      segmentService.assertAudience(rules([{ field: 'campaign', op: 'not_opened', value: String(blind._id) }])),
      400,
      'invalid_rules'
    );
  });

  // campaignService.create()/update() run segmentService.assertAudience after cleanInput.
  it('update refuses a segment that was deleted while the editor was open', async () => {
    const seg = await segmentService.create({ name: 'Gone soon', rules: { conditions: [{ field: 'tag', op: 'has', value: 'a' }] } });
    const c = await campaignService.create({ subject: 'S' });
    await segmentService.remove(seg.id);
    await rejectsWith(
      campaignService.update(c._id, { audience: { type: 'segment', segmentId: seg.id } }),
      400,
      'segment_missing'
    );
    const stored = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(stored.audience.type, 'all');
  });

  it('create refuses a deleted segment too', async () => {
    const seg = await segmentService.create({ name: 'Gone', rules: { conditions: [{ field: 'tag', op: 'has', value: 'a' }] } });
    await segmentService.remove(seg.id);
    await rejectsWith(
      campaignService.create({ subject: 'S', audience: { type: 'segment', segmentId: seg.id } }),
      400,
      'segment_missing'
    );
    assert.equal(await NewsletterCampaign.countDocuments({}), 0);
  });

  // duplicate() copies segmentId and rules too.
  it('duplicate keeps segment and rules audiences', async () => {
    const a = await sub({ tags: ['vip'] });
    const seg = await segmentService.create({ name: 'VIP', rules: { conditions: [{ field: 'tag', op: 'has', value: 'vip' }] } });
    const bySeg = await campaignService.create({ subject: 'S', content: 'C', audience: { type: 'segment', segmentId: seg.id } });
    const copy1 = await campaignService.duplicate(bySeg._id);
    assert.equal(copy1.audience.type, 'segment');
    assert.equal(String(copy1.audience.segmentId), seg.id);
    assert.equal(await campaignService.audienceCount(copy1.audience), 1);

    const src = await sentCampaign([{ s: a }], { subject: 'Big news' });
    const resend = await segmentService.resendNonOpeners(src._id);
    const copy2 = await campaignService.duplicate(resend._id);
    assert.equal(copy2.audience.type, 'rules');
    assert.deepEqual(copy2.audience.rules, segmentService.nonOpenerRules(src._id));
    assert.equal(await campaignService.audienceCount(copy2.audience), 1);
  });
});

// ─── campaign conditions and tracking ───────────────────────────────────────

describe('campaign conditions need the tracking they ask about', () => {
  it('saving or previewing open or click rules on an untracked campaign is refused', async () => {
    const s1 = await sub();
    const s2 = await sub();
    const noOpens = await sentCampaign([{ s: s1 }, { s: s2 }], { name: 'Blind', trackOpens: false });
    const noClicks = await sentCampaign([{ s: s1 }, { s: s2 }], { name: 'No clicks', trackClicks: false });
    const cond = (op, c) => ({ conditions: [{ field: 'campaign', op, value: String(c._id) }] });

    for (const op of ['opened', 'not_opened']) {
      const r = await call('POST', '/newsletter/segments', { name: `Seg ${op}`, rules: cond(op, noOpens) });
      assert.equal(r.status, 400, op);
      assert.equal(r.body.code, 'invalid_rules');
      assert.match(r.body.error, /^Rule 1: open tracking was off/);
    }
    for (const op of ['clicked', 'not_clicked']) {
      const r = await call('POST', '/newsletter/segments/preview', { rules: cond(op, noClicks) });
      assert.equal(r.status, 400, op);
      assert.match(r.body.error, /^Rule 1: click tracking was off/);
    }
    // Tracking that WAS on, and "received", stay allowed.
    const ok = await call('POST', '/newsletter/segments', { name: 'Got it', rules: cond('received', noOpens) });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.segment.count, 2);
    const clicksOk = await call('POST', '/newsletter/segments/preview', { rules: cond('not_opened', noClicks) });
    assert.equal(clicksOk.status, 200);
    assert.equal(clicksOk.body.count, 2);

    // Editing a saved segment runs the same check.
    const edit = await call('PATCH', `/newsletter/segments/${ok.body.segment.id}`, { rules: cond('not_opened', noOpens) });
    assert.equal(edit.status, 400);
    assert.equal(edit.body.code, 'invalid_rules');
  });

  it('an untracked open or click rule that slips through matches nobody, never everybody', async () => {
    const now = new Date();
    const clicker = await sub();
    const opener = await sub();
    const silent = await sub();
    // Opens off, clicks on: a click still stamps openedAt, so "not opened"
    // would mean "did not click" and include people who opened.
    const c = await sentCampaign([{ s: clicker, clicked: true }, { s: opener }, { s: silent }], { trackOpens: false });
    const d = await sentCampaign([{ s: clicker }, { s: opener }, { s: silent }], { trackClicks: false });
    const cond = (op, camp) => rules([{ field: 'campaign', op, value: String(camp._id) }]);
    assert.deepEqual(await emailsFor(cond('not_opened', c), now), []);
    assert.deepEqual(await emailsFor(cond('opened', c), now), []);
    assert.deepEqual(await emailsFor(cond('not_clicked', d), now), []);
    assert.deepEqual(await emailsFor(cond('received', c), now), [clicker.email, opener.email, silent.email].sort());
    assert.equal(await campaignService.audienceCount(cond('not_clicked', d)), 0);
  });

  it('campaign rules past the id limit fail with a readable 400, not a driver error', async () => {
    const s = [await sub(), await sub(), await sub()];
    const c = await sentCampaign(s.map((x) => ({ s: x })));
    const before = segmentService.LIMITS.campaignIds;
    segmentService.LIMITS.campaignIds = 4;
    try {
      const one = rules([{ field: 'campaign', op: 'received', value: String(c._id) }]);
      assert.equal(await campaignService.audienceCount(one), 3);
      // Two conditions inline 6 ids in one filter: over the limit of 4.
      const two = rules(
        [
          { field: 'campaign', op: 'received', value: String(c._id) },
          { field: 'campaign', op: 'not_clicked', value: String(c._id) },
        ],
        'any'
      );
      await rejectsWith(segmentService.audienceFilter(two), 400, 'audience_too_large');
      const r = await call('POST', '/newsletter/segments/preview', { rules: two.rules });
      assert.equal(r.status, 400);
      assert.equal(r.body.code, 'audience_too_large');
      assert.match(r.body.error, /up to 4 people/);
    } finally {
      segmentService.LIMITS.campaignIds = before;
    }
  });
});

// ─── the send worker with an audience that cannot resolve ───────────────────

describe('send worker and broken audiences', () => {
  // checkSendable turns a 4xx NewsletterError from audienceCount into
  // { code, error }, and sender.runTick isolates each campaign.
  it(
    'a due campaign whose segment was deleted goes back to draft and the queue keeps sending',
    async () => {
      await settingsService.updateSettings({ postalAddress: '1 Main St' });
      const p = await sub();
      const past = new Date(Date.now() - 60 * 1000);
      const broken = await NewsletterCampaign.create({
        subject: 'Broken',
        content: 'C',
        status: 'scheduled',
        scheduledAt: new Date(past.getTime() - 1000),
        audience: { type: 'segment', segmentId: '507f191e810c19729de860ea' },
      });
      const healthy = await NewsletterCampaign.create({
        subject: 'Healthy',
        content: 'C',
        status: 'scheduled',
        scheduledAt: past,
        audience: { type: 'all', tags: [] },
      });
      await sender.tick();
      await sender.tick();
      const b = await NewsletterCampaign.findById(broken._id).lean();
      assert.equal(b.status, 'draft');
      assert.equal(b.pauseReason, 'segment_missing');
      const h = await NewsletterCampaign.findById(healthy._id).lean();
      assert.ok(['sending', 'sent'].includes(h.status));
      assert.deepEqual(outbox.map((m) => m.to), [p.email]);
    }
  );

  it('checkSendable reports an audience that cannot resolve instead of throwing', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' });
    await sub();
    const base = { subject: 'S', content: 'C' };
    const missing = await campaignService.checkSendable({ ...base, audience: { type: 'segment', segmentId: '507f191e810c19729de860ea' } });
    assert.equal(missing.code, 'segment_missing');
    assert.match(missing.error, /deleted/);
    const broken = await campaignService.checkSendable({ ...base, audience: { type: 'rules', rules: { conditions: [] } } });
    assert.equal(broken.code, 'invalid_rules');
    // sendNow answers with the same readable 400.
    const c = await NewsletterCampaign.create({ ...base, audience: { type: 'segment', segmentId: '507f191e810c19729de860ea' } });
    await rejectsWith(campaignService.sendNow(c._id, { kick: false }), 400, 'segment_missing');
    assert.equal((await NewsletterCampaign.findById(c._id).lean()).status, 'draft');
  });

  it('a sending campaign whose audience cannot resolve goes back to draft with the reason; the others still send', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' });
    const p = await sub();
    const broken = await NewsletterCampaign.create({
      subject: 'Broken',
      content: 'C',
      status: 'sending',
      startedAt: new Date(Date.now() - 2000),
      audience: { type: 'segment', segmentId: '507f191e810c19729de860ea' },
    });
    const healthy = await NewsletterCampaign.create({
      subject: 'Healthy',
      content: 'C',
      status: 'sending',
      startedAt: new Date(Date.now() - 1000),
      audience: { type: 'all', tags: [] },
    });
    await sender.tick();
    const b = await NewsletterCampaign.findById(broken._id).lean();
    // Nothing went out, so it returns to draft: a paused campaign could not
    // be edited to pick another audience.
    assert.equal(b.status, 'draft');
    assert.equal(b.startedAt, null);
    assert.equal(b.pauseReason, 'segment_missing');
    assert.equal(b.materializedAt, null);
    assert.equal(await NewsletterSend.countDocuments({ campaignId: broken._id }), 0);
    const h = await NewsletterCampaign.findById(healthy._id).lean();
    assert.equal(h.status, 'sent');
    assert.deepEqual(outbox.map((m) => m.subject), ['Healthy']);
    assert.deepEqual(outbox.map((m) => m.to), [p.email]);
  });

  it('an unexpected error on one campaign is logged and the tick goes on with the others', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' });
    await sub();
    const flaky = await NewsletterCampaign.create({
      subject: 'Flaky',
      content: 'C',
      status: 'sending',
      startedAt: new Date(Date.now() - 2000),
      audience: { type: 'tags', tags: ['flaky'] },
    });
    const healthy = await NewsletterCampaign.create({
      subject: 'Healthy',
      content: 'C',
      status: 'sending',
      startedAt: new Date(Date.now() - 1000),
      audience: { type: 'all', tags: [] },
    });
    const real = campaignService.resolveAudience;
    const errors = [];
    const realError = console.error;
    campaignService.resolveAudience = async (a) => {
      if (a && a.type === 'tags') throw new Error('connection reset');
      return real(a);
    };
    console.error = (...args) => errors.push(args.join(' '));
    try {
      await sender.tick();
    } finally {
      campaignService.resolveAudience = real;
      console.error = realError;
    }
    // An outage is not the campaign's fault: it stays sending and is retried next tick.
    const f = await NewsletterCampaign.findById(flaky._id).lean();
    assert.equal(f.status, 'sending');
    assert.equal(f.pauseReason, '');
    assert.ok(errors.some((e) => e.includes(String(flaky._id)) && e.includes('connection reset')));
    assert.equal((await NewsletterCampaign.findById(healthy._id).lean()).status, 'sent');
    assert.deepEqual(outbox.map((m) => m.subject), ['Healthy']);
  });
});

// ─── admin HTTP API (BLOCK C) ───────────────────────────────────────────────

describe('segments API', () => {
  it('create, list with live counts, update, duplicate names, audit', async () => {
    await sub({ tags: ['vip'] });
    await sub({ tags: ['vip'] });
    await sub({ tags: ['vip'], status: 'unsubscribed' });

    const created = await call('POST', '/newsletter/segments', {
      name: '  Very   important ',
      description: 'People we love',
      rules: { match: 'all', conditions: [{ field: 'tag', op: 'has', value: 'vip' }] },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.segment.name, 'Very important');
    assert.equal(created.body.segment.count, 2);
    assert.equal(created.body.segment.createdBy, 'admin@x.co');

    const dup = await call('POST', '/newsletter/segments', {
      name: 'very IMPORTANT',
      rules: { conditions: [{ field: 'tag', op: 'has', value: 'x' }] },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'name_taken');

    const badRules = await call('POST', '/newsletter/segments', { name: 'Bad', rules: { conditions: [{ field: 'x' }] } });
    assert.equal(badRules.status, 400);
    assert.equal(badRules.body.code, 'invalid_rules');
    assert.match(badRules.body.error, /^Rule 1/);

    const noName = await call('POST', '/newsletter/segments', { name: ' ', rules: { conditions: [{ field: 'tag', op: 'has', value: 'x' }] } });
    assert.equal(noName.status, 400);

    const missingCampaign = await call('POST', '/newsletter/segments', {
      name: 'Ghost',
      rules: { conditions: [{ field: 'campaign', op: 'opened', value: '507f191e810c19729de860ea' }] },
    });
    assert.equal(missingCampaign.status, 400);
    assert.match(missingCampaign.body.error, /no longer exists/);

    const list = await call('GET', '/newsletter/segments');
    assert.equal(list.status, 200);
    assert.equal(list.body.segments.length, 1);
    const s = list.body.segments[0];
    assert.deepEqual(
      Object.keys(s).sort(),
      ['count', 'createdAt', 'createdBy', 'description', 'id', 'inUse', 'name', 'rules', 'updatedAt', 'updatedBy']
    );
    assert.equal(s.count, 2);
    assert.equal(s.inUse, 0);
    // Names only (for labels): no counts are run.
    const names = await call('GET', '/newsletter/segments?counts=0');
    assert.equal(names.status, 200);
    assert.equal(names.body.segments[0].name, 'Very important');
    assert.equal(names.body.segments[0].count, null);

    const patched = await call('PATCH', `/newsletter/segments/${s.id}`, {
      rules: { match: 'any', conditions: [{ field: 'tag', op: 'not_has', value: 'vip' }] },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.segment.count, 0);
    assert.equal(patched.body.segment.name, 'Very important');

    const empty = await call('PATCH', `/newsletter/segments/${s.id}`, {});
    assert.equal(empty.status, 400);
    const missing = await call('PATCH', '/newsletter/segments/507f191e810c19729de860ea', { name: 'X' });
    assert.equal(missing.status, 404);
    const badId = await call('PATCH', '/newsletter/segments/nope', { name: 'X' });
    assert.equal(badId.status, 400);

    const logs = await waitFor(async () => {
      const rows = await AdminAuditLog.find({ action: AUDIT.NEWSLETTER_SEGMENT_SAVE }).lean();
      return rows.length >= 2 ? rows : null;
    });
    assert.equal(logs[0].targetType, 'newsletter');
    for (const body of [created.body, dup.body, badRules.body, list.body, patched.body]) {
      assert.ok(!JSON.stringify(body).includes('—'), 'no em dash');
    }
  });

  it('preview returns the count and the first emails, for rules or a saved segment', async () => {
    const a = await sub({ tags: ['vip'] });
    const b = await sub({ tags: ['vip'] });
    await sub({ tags: ['vip'], status: 'pending' });
    await sub();
    const p = await call('POST', '/newsletter/segments/preview', {
      rules: { conditions: [{ field: 'tag', op: 'has', value: 'vip' }] },
    });
    assert.equal(p.status, 200);
    assert.equal(p.body.count, 2);
    assert.deepEqual([...p.body.sample].sort(), [a.email, b.email].sort());

    const seg = await segmentService.create({ name: 'VIP', rules: { conditions: [{ field: 'tag', op: 'has', value: 'vip' }] } });
    const ps = await call('POST', '/newsletter/segments/preview', { segmentId: seg.id });
    assert.equal(ps.body.count, 2);

    const gone = await call('POST', '/newsletter/segments/preview', { segmentId: '507f191e810c19729de860ea' });
    assert.equal(gone.status, 400);
    assert.equal(gone.body.code, 'segment_missing');

    const bad = await call('POST', '/newsletter/segments/preview', { rules: { conditions: [] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_rules');

    // sample is capped at 5
    for (let i = 0; i < 6; i += 1) await sub({ tags: ['many'] });
    const many = await call('POST', '/newsletter/segments/preview', {
      rules: { conditions: [{ field: 'tag', op: 'has', value: 'many' }] },
    });
    assert.equal(many.body.count, 6);
    assert.equal(many.body.sample.length, 5);
  });

  it('delete is refused while a draft or scheduled campaign uses it; others keep a frozen copy', async () => {
    const seg = await segmentService.create({ name: 'VIP', rules: { conditions: [{ field: 'tag', op: 'has', value: 'vip' }] } });
    const draft = await campaignService.create({ name: 'Draft one', subject: 'S', audience: { type: 'segment', segmentId: seg.id } });
    const sent = await NewsletterCampaign.create({
      subject: 'Old',
      status: 'sent',
      audience: { type: 'segment', segmentId: seg.id },
      materializedAt: new Date(),
    });

    const list = await call('GET', '/newsletter/segments');
    assert.equal(list.body.segments[0].inUse, 1);

    const refused = await call('DELETE', `/newsletter/segments/${seg.id}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'in_use');
    assert.match(refused.body.error, /Draft one/);
    assert.deepEqual(refused.body.campaigns.map((c) => c.id), [String(draft._id)]);

    // A send that has not resolved its audience yet also blocks the delete.
    await NewsletterCampaign.updateOne({ _id: draft._id }, { $set: { status: 'sending', materializedAt: null } });
    assert.equal((await call('DELETE', `/newsletter/segments/${seg.id}`)).status, 409);

    await NewsletterCampaign.updateOne({ _id: draft._id }, { $set: { audience: { type: 'all', tags: [] } } });
    const ok = await call('DELETE', `/newsletter/segments/${seg.id}`);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { success: true });
    assert.equal(await NewsletterSegment.countDocuments({}), 0);

    const frozen = await NewsletterCampaign.findById(sent._id).lean();
    assert.equal(frozen.audience.type, 'rules');
    assert.deepEqual(frozen.audience.rules, { match: 'all', conditions: [{ field: 'tag', op: 'has', value: 'vip' }] });
    assert.equal(frozen.version, 2);
    // Reading the old campaign still works (no segment_missing).
    assert.equal(await campaignService.audienceCount(frozen.audience), 0);

    const again = await call('DELETE', `/newsletter/segments/${seg.id}`);
    assert.equal(again.status, 404);
    await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_SEGMENT_DELETE }).lean());
  });
});

// ─── resend to non-openers ──────────────────────────────────────────────────

describe('resend to non-openers', () => {
  it('creates a draft for non-openers that the real worker sends only to them', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' });
    const opener = await sub();
    const silent = await sub();
    const silentGone = await sub();
    const latecomer = await sub();
    const src = await sentCampaign([{ s: opener, opened: true }, { s: silent }, { s: silentGone }], {
      name: '',
      subject: 'Big news',
      trackClicks: false,
    });
    await NewsletterSubscriber.updateOne({ _id: silentGone._id }, { $set: { status: 'unsubscribed' } });

    const r = await call('POST', `/newsletter/campaigns/${src._id}/resend-non-openers`);
    assert.equal(r.status, 201);
    const c = r.body.campaign;
    assert.equal(c.status, 'draft');
    assert.equal(c.kind, 'campaign');
    assert.equal(c.name, 'Resend: Big news');
    assert.equal(c.subject, 'Big news');
    assert.equal(c.preheader, 'Pre');
    assert.equal(c.content, 'Body text.');
    assert.equal(c.trackOpens, true);
    assert.equal(c.trackClicks, false);
    assert.deepEqual(c.audience, {
      type: 'rules',
      tags: [],
      segmentId: null,
      rules: { match: 'all', conditions: [{ field: 'campaign', op: 'not_opened', value: String(src._id) }] },
    });
    assert.equal(await campaignService.audienceCount(c.audience), 1);
    await waitFor(() =>
      AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_CAMPAIGN_CREATE, 'meta.resendNonOpenersOf': String(src._id) }).lean()
    );

    await campaignService.sendNow(c.id, { kick: false });
    await sender.tick();
    await sender.tick();
    const to = outbox.map((m) => m.to);
    assert.deepEqual(to, [silent.email]);
    assert.ok(!to.includes(latecomer.email));
    const done = await NewsletterCampaign.findById(c.id).lean();
    assert.equal(done.recipientCount, 1);
  });

  it('is refused for unsent campaigns, campaigns without open tracking and automation steps', async () => {
    const draft = await campaignService.create({ subject: 'S' });
    const noOpens = await sentCampaign([], { trackOpens: false });
    const step = await sentCampaign([], { kind: 'automation' });
    for (const id of [draft._id, noOpens._id, step._id]) {
      const r = await call('POST', `/newsletter/campaigns/${id}/resend-non-openers`);
      assert.equal(r.status, 409, `campaign ${id}`);
      assert.equal(r.body.code, 'not_resendable');
      assert.ok(!r.body.error.includes('—'));
    }
    const noOpensMsg = await call('POST', `/newsletter/campaigns/${noOpens._id}/resend-non-openers`);
    assert.match(noOpensMsg.body.error, /Open tracking was off/);
    const missing = await call('POST', '/newsletter/campaigns/507f191e810c19729de860ea/resend-non-openers');
    assert.equal(missing.status, 404);
    assert.equal(await NewsletterCampaign.countDocuments({ status: 'draft' }), 1);
  });
});
