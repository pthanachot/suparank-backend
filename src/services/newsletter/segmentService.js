/**
 * Newsletter segments: saved rule sets over subscribers, inline campaign
 * rules (audience type 'rules'), and "resend to non-openers".
 *
 * Rules shape (validated by cleanRules, stored as is):
 *   { match: 'all'|'any', conditions: [ 1 to 10 of
 *     { field: 'tag',      op: 'has'|'not_has',                 value: tag }
 *     { field: 'source',   op: 'is',                            value: 'site'|'admin'|'import'|'api' }
 *     { field: 'source',   op: 'contains',                      value: text (sourceDetail or source) }
 *     { field: 'joined',   op: 'within_days'|'before_days',     value: days }   (createdAt)
 *     { field: 'opened',   op: 'within_days'|'not_within_days', value: days }   (lastOpenedAt)
 *     { field: 'clicked',  op: 'within_days'|'not_within_days', value: days }   (lastClickedAt)
 *     { field: 'campaign', op: 'received'|'opened'|'not_opened'|'clicked'|'not_clicked', value: campaignId }
 *   ] }
 *
 * Campaign conditions resolve through NewsletterSend: "received" = a row that
 * was sent; "not_opened" = received AND never opened (same for clicks). Open
 * and click conditions need the campaign to have tracked them: refused on save
 * (assertCampaignRefs), and they match nobody if one slips through.
 * Relative dates are evaluated when the rules are used (count, preview, the
 * worker's materialize), never when they are saved.
 *
 * audienceFilter() ALWAYS ANDs `status: 'subscribed'`: a segment can narrow an
 * audience, never widen it to suppressed people.
 *
 * Errors are campaignService.NewsletterError (status, code, readable message;
 * the admin UI shows the message verbatim).
 */
const mongoose = require('mongoose');
const NewsletterSegment = require('../../models/NewsletterSegment');
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const settingsService = require('./settingsService');
const campaignService = require('./campaignService');

const { NewsletterError } = campaignService;
const { SOURCES } = NewsletterSubscriber;

const DAY = 24 * 60 * 60 * 1000;
const MAX_CONDITIONS = 10;
const MAX_DAYS = 3650;
const MAX_SEGMENTS = 100;
const MAX_SOURCE_TEXT = 100;
const SAMPLE_SIZE = 5;
const HEX24 = /^[a-f0-9]{24}$/i;

const FIELDS = Object.freeze({
  tag: ['has', 'not_has'],
  source: ['is', 'contains'],
  joined: ['within_days', 'before_days'],
  opened: ['within_days', 'not_within_days'],
  clicked: ['within_days', 'not_within_days'],
  campaign: ['received', 'opened', 'not_opened', 'clicked', 'not_clicked'],
});

// Campaign statuses whose audience is still to be resolved: a segment they
// use cannot be deleted. sending/paused count only before materialization.
const PENDING_STATUSES = ['draft', 'scheduled'];

// ─── helpers ────────────────────────────────────────────────────────────────

const iso = (d) => (d ? new Date(d).toISOString() : null);

function invalid(message) {
  return new NewsletterError(400, message, 'invalid_rules');
}

function notFound() {
  return new NewsletterError(404, 'Segment not found.', 'not_found');
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toId(id) {
  const v = id == null ? '' : String(id);
  if (!HEX24.test(v)) throw notFound();
  return new mongoose.Types.ObjectId(v);
}

function campaignTitle(c) {
  return String(c?.name || '').trim() || String(c?.subject || '').trim() || 'Untitled campaign';
}

// ─── validation ─────────────────────────────────────────────────────────────

function cleanDays(value, where) {
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) {
    throw invalid(`${where}: enter a number of days from 1 to ${MAX_DAYS.toLocaleString('en-US')}.`);
  }
  return n;
}

function cleanCondition(c, n) {
  const where = `Rule ${n}`;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw invalid(`${where} is not valid.`);
  const { field, op } = c;
  const ops = Object.prototype.hasOwnProperty.call(FIELDS, field) ? FIELDS[field] : null;
  if (!ops) throw invalid(`${where}: pick what to filter on.`);
  if (!ops.includes(op)) throw invalid(`${where}: pick a valid condition.`);

  switch (field) {
    case 'tag': {
      const tag = settingsService.normalizeTag(typeof c.value === 'string' ? c.value : '');
      if (!tag) throw invalid(`${where}: pick a tag.`);
      return { field, op, value: tag };
    }
    case 'source': {
      const text = typeof c.value === 'string' ? c.value.trim() : '';
      if (!text) throw invalid(`${where}: enter a source.`);
      if (op === 'is') {
        const src = text.toLowerCase();
        if (!SOURCES.includes(src)) throw invalid(`${where}: the source must be site, admin, import or api.`);
        return { field, op, value: src };
      }
      if (text.length > MAX_SOURCE_TEXT) {
        throw invalid(`${where}: keep the source text under ${MAX_SOURCE_TEXT} characters.`);
      }
      return { field, op, value: text };
    }
    case 'joined':
    case 'opened':
    case 'clicked':
      return { field, op, value: cleanDays(c.value, where) };
    case 'campaign': {
      const id = c.value == null ? '' : String(c.value).trim();
      if (!HEX24.test(id)) throw invalid(`${where}: pick a campaign.`);
      return { field, op, value: id.toLowerCase() };
    }
    default:
      throw invalid(`${where}: pick what to filter on.`);
  }
}

/**
 * Validate a rule set. Returns the normalized copy (match defaults to 'all').
 * Throws 400 `invalid_rules` with a readable message naming the bad rule.
 * Structural only (sync): campaign existence is checked by assertCampaignRefs.
 */
function cleanRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw invalid('Add at least one rule.');
  const match = rules.match == null || rules.match === '' ? 'all' : rules.match;
  if (match !== 'all' && match !== 'any') throw invalid('Choose whether people must match all rules or any rule.');
  const list = rules.conditions;
  if (!Array.isArray(list) || list.length === 0) throw invalid('Add at least one rule.');
  if (list.length > MAX_CONDITIONS) throw invalid(`Use ${MAX_CONDITIONS} rules or fewer.`);
  return { match, conditions: list.map((c, i) => cleanCondition(c, i + 1)) };
}

// Campaign conditions that depend on a tracking flag of the referenced campaign.
// With that flag off, openedAt (or clickedAt) is never set (a click still sets
// openedAt), so "did not open" would match everyone who got it, openers too.
const NEEDS_TRACKING = Object.freeze({
  opened: 'trackOpens',
  not_opened: 'trackOpens',
  clicked: 'trackClicks',
  not_clicked: 'trackClicks',
});

/**
 * Campaign conditions must point at a campaign that exists (unless
 * `requireExisting` is false) and must not ask about opens or clicks that
 * campaign did not track. Takes CLEANED rules. 400 `invalid_rules`.
 */
async function assertCampaignRefs(rules, { requireExisting = true } = {}) {
  const refs = rules.conditions
    .map((c, i) => ({ c, n: i + 1 }))
    .filter(({ c }) => c.field === 'campaign');
  if (!refs.length) return;
  const ids = [...new Set(refs.map(({ c }) => c.value))];
  const found = await NewsletterCampaign.find({ _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } })
    .select('_id trackOpens trackClicks')
    .lean();
  const byId = new Map(found.map((d) => [String(d._id), d]));
  for (const { c, n } of refs) {
    const camp = byId.get(c.value);
    if (!camp) {
      if (requireExisting) throw invalid(`Rule ${n}: that campaign no longer exists.`);
      continue;
    }
    const flag = NEEDS_TRACKING[c.op];
    if (flag && camp[flag] === false) {
      throw invalid(
        flag === 'trackOpens'
          ? `Rule ${n}: open tracking was off for that campaign. Pick another campaign or condition.`
          : `Rule ${n}: click tracking was off for that campaign. Pick another campaign or condition.`
      );
    }
  }
}

/**
 * Async half of campaignService.cleanInput's audience check (cleanInput is
 * sync). Takes a CLEANED campaign audience. A 'segment' must point at a saved
 * segment that still exists (400 `segment_missing`), so a stale picker or a
 * restored edit never stores a dangling pointer. Inline 'rules' must not ask
 * about opens or clicks a campaign did not track (a deleted campaign is fine
 * here: it matches nobody). 'all' and 'tags' pass.
 */
async function assertAudience(audience) {
  const a = audience || {};
  if (a.type === 'segment') {
    const id = a.segmentId ? String(a.segmentId) : '';
    if (!HEX24.test(id) || !(await NewsletterSegment.exists({ _id: id }))) {
      throw new NewsletterError(400, 'That saved segment was deleted. Pick another audience.', 'segment_missing');
    }
  } else if (a.type === 'rules' && a.rules && Array.isArray(a.rules.conditions)) {
    await assertCampaignRefs(a.rules, { requireExisting: false });
  }
}

// ─── rules -> Mongo filter ──────────────────────────────────────────────────

const SEND_FILTERS = {
  received: {},
  opened: { openedAt: { $ne: null } },
  not_opened: { openedAt: null },
  clicked: { clickedAt: { $ne: null } },
  not_clicked: { clickedAt: null },
};

// Campaign conditions are inlined as `_id: { $in: [...] }`. A Mongo command
// must stay under 16 MB (about 20 bytes per id), so one rule set may resolve
// to at most this many ids in total. Past it the rules fail with a readable
// 400 instead of a driver error. Mutable for tests only.
const LIMITS = { campaignIds: 500000 };

function tooLarge() {
  return new NewsletterError(
    400,
    `Campaign rules can cover up to ${LIMITS.campaignIds.toLocaleString('en-US')} people. Use tags or activity rules for an audience this large.`,
    'audience_too_large'
  );
}

/** Subscriber ids for one campaign condition (rows that went out = 'sent'). */
async function campaignSubscriberIds(campaignId, op) {
  const _id = new mongoose.Types.ObjectId(campaignId);
  const flag = NEEDS_TRACKING[op];
  if (flag) {
    // Safety net for rules saved before the tracking check (or sent through
    // the API): opens or clicks that were never measured match NOBODY, never
    // everybody who received it.
    const camp = await NewsletterCampaign.findById(_id).select(flag).lean();
    if (camp && camp[flag] === false) return [];
  }
  try {
    return await NewsletterSend.distinct('subscriberId', { campaignId: _id, status: 'sent', ...SEND_FILTERS[op] });
  } catch (err) {
    // "distinct too big, 16mb cap" (code 17217) on a huge campaign.
    if (err?.code === 17217 || /16\s*mb|too (big|large)/i.test(String(err?.message || ''))) throw tooLarge();
    throw err;
  }
}

async function conditionFilter(c, now, state) {
  switch (c.field) {
    case 'tag':
      return c.op === 'has' ? { tags: c.value } : { tags: { $ne: c.value } };
    case 'source': {
      if (c.op === 'is') return { source: c.value };
      const re = new RegExp(escapeRegex(c.value), 'i');
      return { $or: [{ sourceDetail: re }, { source: re }] };
    }
    case 'joined': {
      const cutoff = new Date(now.getTime() - c.value * DAY);
      return c.op === 'within_days' ? { createdAt: { $gte: cutoff } } : { createdAt: { $lt: cutoff } };
    }
    case 'opened':
    case 'clicked': {
      const f = c.field === 'opened' ? 'lastOpenedAt' : 'lastClickedAt';
      const cutoff = new Date(now.getTime() - c.value * DAY);
      if (c.op === 'within_days') return { [f]: { $gte: cutoff } };
      return { $or: [{ [f]: null }, { [f]: { $lt: cutoff } }] };
    }
    case 'campaign': {
      const key = `${c.value}:${c.op}`;
      if (!state.memo.has(key)) state.memo.set(key, campaignSubscriberIds(c.value, c.op));
      const ids = await state.memo.get(key);
      // Every $in array is inlined in the one filter document: count them all.
      state.ids += ids.length;
      if (state.ids > LIMITS.campaignIds) throw tooLarge();
      return { _id: { $in: ids } };
    }
    default:
      throw invalid('A rule is not valid.');
  }
}

/** Mongo filter (WITHOUT the status) for CLEANED rules. */
async function rulesFilter(rules, now = new Date()) {
  const state = { memo: new Map(), ids: 0 };
  const parts = [];
  for (const c of rules.conditions) parts.push(await conditionFilter(c, now, state));
  return rules.match === 'any' ? { $or: parts } : { $and: parts };
}

/**
 * Mongo filter for a campaign audience of type 'segment' or 'rules', always
 * restricted to subscribed people. 'all'/'tags' fall back to
 * campaignService.audienceQuery. Throws 400 `segment_missing` when the saved
 * segment no longer exists and 400 `invalid_rules` for a broken rule set.
 */
async function audienceFilter(audience, { now = new Date() } = {}) {
  const a = audience || {};
  let rules;
  if (a.type === 'segment') {
    const id = a.segmentId ? String(a.segmentId) : '';
    const seg = HEX24.test(id) ? await NewsletterSegment.findById(id).select('rules').lean() : null;
    if (!seg) {
      throw new NewsletterError(
        400,
        'The saved segment for this audience was deleted. Pick another audience.',
        'segment_missing'
      );
    }
    rules = seg.rules;
  } else if (a.type === 'rules') {
    rules = a.rules;
  } else {
    return campaignService.audienceQuery(a);
  }
  const clean = cleanRules(rules);
  return { status: 'subscribed', $and: [await rulesFilter(clean, now)] };
}

// ─── serializer ─────────────────────────────────────────────────────────────

function serialize(s, { count = null, inUse = 0 } = {}) {
  return {
    id: String(s._id),
    name: s.name || '',
    description: s.description || '',
    rules: s.rules,
    count,
    inUse,
    createdBy: s.createdBy || '',
    updatedBy: s.updatedBy || '',
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
  };
}

async function countFor(rules, now) {
  try {
    const filter = await audienceFilter({ type: 'rules', rules }, { now });
    return await NewsletterSubscriber.countDocuments(filter);
  } catch (err) {
    console.error('[newsletter] segment count failed:', err.message);
    return null;
  }
}

/** Map<segmentId, number of draft/scheduled campaigns using it>. */
async function usage(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await NewsletterCampaign.aggregate([
    { $match: { 'audience.type': 'segment', 'audience.segmentId': { $in: ids }, status: { $in: PENDING_STATUSES } } },
    { $group: { _id: '$audience.segmentId', n: { $sum: 1 } } },
  ]);
  for (const r of rows) out.set(String(r._id), r.n);
  return out;
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

/** Name + description. `partial`: only the keys present. */
function cleanMeta(input, { partial }) {
  const body = input && typeof input === 'object' ? input : {};
  const out = {};
  const bad = (msg) => {
    throw new NewsletterError(400, msg, 'invalid_input');
  };
  if (!partial || 'name' in body) {
    if (typeof body.name !== 'string') bad('Give the segment a name.');
    const name = body.name.replace(/\s+/g, ' ').trim();
    if (!name) bad('Give the segment a name.');
    if (name.length > 80) bad('Keep the name to 80 characters or less.');
    out.name = name;
    out.nameKey = name.toLowerCase();
  }
  if ('description' in body && body.description != null) {
    if (typeof body.description !== 'string') bad('The description must be text.');
    const d = body.description.replace(/\s+/g, ' ').trim();
    if (d.length > 300) bad('Keep the description to 300 characters or less.');
    out.description = d;
  } else if (!partial) {
    out.description = '';
  }
  return out;
}

function nameTaken() {
  return new NewsletterError(409, 'A segment with this name already exists. Pick another name.', 'name_taken');
}

const isDupKey = (err) => err?.code === 11000;

/** `counts: false` skips the live counts (count null): for labels that only need names. */
async function list({ now = new Date(), counts: withCounts = true } = {}) {
  const docs = await NewsletterSegment.find({}).sort({ nameKey: 1, _id: 1 }).limit(MAX_SEGMENTS).lean();
  const [counts, used] = await Promise.all([
    Promise.all(docs.map((d) => (withCounts ? countFor(d.rules, now) : null))),
    usage(docs.map((d) => d._id)),
  ]);
  return {
    segments: docs.map((d, i) => serialize(d, { count: counts[i], inUse: used.get(String(d._id)) || 0 })),
  };
}

async function get(id) {
  const doc = await NewsletterSegment.findById(toId(id)).lean();
  if (!doc) throw notFound();
  return doc;
}

async function create(input, { by = '', now = new Date() } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  const meta = cleanMeta(body, { partial: false });
  const rules = cleanRules(body.rules);
  await assertCampaignRefs(rules);
  if ((await NewsletterSegment.countDocuments({})) >= MAX_SEGMENTS) {
    throw new NewsletterError(400, `You can save up to ${MAX_SEGMENTS} segments. Delete one first.`, 'too_many');
  }
  let doc;
  try {
    doc = await NewsletterSegment.create({ ...meta, rules, createdBy: by, updatedBy: by });
  } catch (err) {
    if (isDupKey(err)) throw nameTaken();
    throw err;
  }
  const obj = doc.toObject();
  return serialize(obj, { count: await countFor(rules, now) });
}

async function update(id, input, { by = '', now = new Date() } = {}) {
  const _id = toId(id);
  const body = input && typeof input === 'object' ? input : {};
  const set = cleanMeta(body, { partial: true });
  if ('rules' in body) {
    set.rules = cleanRules(body.rules);
    await assertCampaignRefs(set.rules);
  }
  if (!Object.keys(set).length) throw new NewsletterError(400, 'Nothing to update.', 'invalid_input');
  let doc;
  try {
    doc = await NewsletterSegment.findOneAndUpdate({ _id }, { $set: { ...set, updatedBy: by } }, { new: true }).lean();
  } catch (err) {
    if (isDupKey(err)) throw nameTaken();
    throw err;
  }
  if (!doc) throw notFound();
  const used = await usage([doc._id]);
  return serialize(doc, { count: await countFor(doc.rules, now), inUse: used.get(String(doc._id)) || 0 });
}

/**
 * Delete a segment. Refused (409 `in_use`) while a draft or scheduled campaign
 * (or a send that has not resolved its audience yet) uses it. Every other
 * campaign that used it keeps a frozen copy of its rules (audience type
 * 'rules'), so reports and duplicates still say who it went to.
 */
async function remove(id) {
  const seg = await get(id);
  const users = await NewsletterCampaign.find({
    'audience.type': 'segment',
    'audience.segmentId': seg._id,
    $or: [{ status: { $in: PENDING_STATUSES } }, { status: { $in: ['sending', 'paused'] }, materializedAt: null }],
  })
    .select('name subject status')
    .sort({ updatedAt: -1 })
    .limit(5)
    .lean();
  if (users.length) {
    const n = users.length;
    throw new NewsletterError(
      409,
      n === 1
        ? `This segment is the audience of "${campaignTitle(users[0])}". Change that campaign's audience first.`
        : `This segment is the audience of ${n === 5 ? '5 or more' : n} campaigns that have not gone out yet. Change their audience first.`,
      'in_use',
      { campaigns: users.map((c) => ({ id: String(c._id), title: campaignTitle(c), status: c.status })) }
    );
  }
  const r = await NewsletterSegment.deleteOne({ _id: seg._id });
  if (r.deletedCount !== 1) throw notFound();
  // Freeze the rules on every campaign that still points here (sent ones,
  // and any draft that picked the segment while it was being deleted). The
  // version bump makes an open editor reload instead of saving the old pointer.
  const frozen = await NewsletterCampaign.updateMany(
    { 'audience.type': 'segment', 'audience.segmentId': seg._id },
    { $set: { 'audience.type': 'rules', 'audience.rules': seg.rules }, $inc: { version: 1 } }
  );
  return { success: true, name: seg.name, frozen: frozen.modifiedCount || 0 };
}

/**
 * Count + first emails for a rule set (`{ rules }`) or a saved segment
 * (`{ segmentId }`), exactly as a campaign would resolve it.
 */
async function preview(input, { now = new Date() } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  let filter;
  if (body.rules == null && body.segmentId != null) {
    filter = await audienceFilter({ type: 'segment', segmentId: body.segmentId }, { now });
  } else {
    const rules = cleanRules(body.rules);
    await assertCampaignRefs(rules);
    filter = { status: 'subscribed', $and: [await rulesFilter(rules, now)] };
  }
  const [count, sample] = await Promise.all([
    NewsletterSubscriber.countDocuments(filter),
    NewsletterSubscriber.find(filter).select('email').sort({ createdAt: -1, _id: -1 }).limit(SAMPLE_SIZE).lean(),
  ]);
  return { count, sample: sample.map((s) => s.email) };
}

// ─── resend to non-openers ──────────────────────────────────────────────────

function nonOpenerRules(campaignId) {
  return { match: 'all', conditions: [{ field: 'campaign', op: 'not_opened', value: String(campaignId) }] };
}

/**
 * New DRAFT with the same subject, preheader, content and tracking, going to
 * the people who received `id` and did not open it. Only for a sent campaign
 * that tracked opens (409 `not_resendable`).
 */
async function resendNonOpeners(id, { by = '' } = {}) {
  const src = await campaignService.get(id);
  if (src.kind === 'automation' || src.status !== 'sent') {
    throw new NewsletterError(409, 'Only a sent campaign can be resent to people who did not open it.', 'not_resendable');
  }
  if (src.trackOpens === false) {
    throw new NewsletterError(
      409,
      'Open tracking was off for this campaign. There is no way to tell who did not open it.',
      'not_resendable'
    );
  }
  return campaignService.create(
    {
      name: `Resend: ${campaignTitle(src)}`.slice(0, 200),
      subject: src.subject || '',
      preheader: src.preheader || '',
      content: src.content || '',
      trackOpens: src.trackOpens !== false,
      trackClicks: src.trackClicks !== false,
      audience: { type: 'rules', rules: nonOpenerRules(src._id) },
    },
    { by }
  );
}

module.exports = {
  FIELDS,
  MAX_CONDITIONS,
  cleanRules,
  assertCampaignRefs,
  assertAudience,
  LIMITS,
  rulesFilter,
  audienceFilter,
  list,
  get,
  create,
  update,
  remove,
  preview,
  resendNonOpeners,
  nonOpenerRules,
  serialize,
};
