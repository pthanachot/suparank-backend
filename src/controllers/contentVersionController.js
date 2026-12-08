/**
 * Version snapshots as a server-owned sub-resource (QA Nov 2026: B71, B51, B62).
 *
 * Versions used to be a client-held array that every autosave PUT replaced
 * whole, so whichever tab saved last decided which versions existed: "Keep
 * mine" deleted the other tab's saved version, and a merely open tab could
 * delete versions with no click. They now work like comments:
 *
 *   GET    /content/:n/versions            → { versions }
 *   POST   /content/:n/versions            → 201 { version, versions }
 *   PATCH  /content/:n/versions/:versionId → { version, versions }   (rename)
 *   DELETE /content/:n/versions/:versionId → { versions }
 *
 * Every write is an atomic $push / $pull / positional $set on the stored
 * array. None of them touch `revision` or `lastWriter`, so a version write
 * can never make a stale tab look current. PUT /content/:n ignores a
 * `versions` field (old clients still send one).
 *
 * Numbering (B62): the server gives each snapshot a `seq` from a per-document
 * counter (Content.versionSeq) that only grows, so a number is never reused
 * after a delete. Snapshots stored before this have no `seq`; the counter
 * starts above everything they could be showing.
 *
 * Cap policy (MAX_VERSIONS = 10, the schema validator's limit). Manual and
 * automatic snapshots share the 10 slots:
 *   - room left            → the new snapshot is added.
 *   - full, an automatic snapshot exists → the OLDEST AUTOMATIC one makes room
 *     (automatic safety copies are disposable; this is reported back as
 *     `evicted` so the client can say so).
 *   - full of manual versions → 409 VERSION_LIMIT, nothing is removed. A
 *     manual version is only ever deleted by the writer.
 *   - QA R10 N3: a KEPT automatic copy (`protected: true`, see
 *     PROTECTED_LABELS) is never removed to make room or by the window, so
 *     it counts like a manual version above. At most MAX_PROTECTED (3).
 *
 * Retention window (QA R5 B124, org workspaces): storing a snapshot also drops
 * the AUTOMATIC snapshots older than the plan's window and reports them as
 * `expired` (with `retentionDays`) so the client can say so. Manual versions
 * never expire. `keepId` names the version being restored: the "Before
 * restore" copy made first never removes it (neither by the window nor to
 * make room at the cap).
 */
const Content = require('../models/Content');
const imageStorage = require('../services/imageStorage');
const tierService = require('../services/tierService');
const { pruneVersions } = require('../services/versionRetention');
const { sanitizeBlocks } = require('../utils/sanitizeBlockHtml');

const MAX_VERSIONS = 10;
const MAX_LABEL = 120;
const VERSION_LIMIT_CODE = 'VERSION_LIMIT';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Labels the editor gives its automatic safety copies. Used to classify
// snapshots stored before `kind` existed, and requests that omit it.
const AUTO_LABELS = [
  'Before AI edit', 'Before restore', 'Before revert', 'Before regenerate',
  'My edits before loading the latest', 'Their version before you kept yours',
  'Before bulk delete', 'Before large deletion',
];

const labelMatches = (label, list) => list.some((a) => label === a || label.startsWith(`${a} `));

function kindOf(v) {
  if (v && (v.kind === 'auto' || v.kind === 'manual')) return v.kind;
  const label = typeof v?.label === 'string' ? v.label : '';
  return labelMatches(label, AUTO_LABELS) ? 'auto' : 'manual';
}

// QA R10 N3: automatic copies that are KEPT (`protected: true`): never
// removed to make room at the cap, never expired by the plan's window. Each
// AI run stores one "Before AI edit" copy, so before this the 11th run pushed
// out the writer's own pre-AI text. Kept: the FIRST "Before AI edit" copy of
// an article (no earlier one is stored), the two conflict copies, and the
// bulk / large deletion copies. At most MAX_PROTECTED per article: when one
// more arrives, the oldest kept copy becomes an ordinary automatic one.
const PROTECTED_LABELS = [
  'My edits before loading the latest', 'Their version before you kept yours',
  'Before bulk delete', 'Before large deletion',
];
const BEFORE_AI_LABEL = 'Before AI edit';
const MAX_PROTECTED = 3;

/** A kept automatic copy (QA R10 N3). A manual version is never "protected":
 *  it already is never removed by anything but the writer. */
const isProtected = (v) => kindOf(v) === 'auto' && v?.protected === true;

/** Where the counter starts for a document that has none: above every number
 *  an existing row could be showing (its seq, its "Version N" label, or its
 *  position in the list). */
function initialSeq(versions) {
  let max = Array.isArray(versions) ? versions.length : 0;
  for (const v of versions || []) {
    if (Number.isInteger(v?.seq) && v.seq > max) max = v.seq;
    const m = typeof v?.label === 'string' ? v.label.match(/^Version (\d+)$/) : null;
    if (m && Number(m[1]) > max) max = Number(m[1]);
  }
  return max;
}

function cleanLabel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, MAX_LABEL);
}

const docFilterOf = (req) => ({ workspaceId: req.workspace._id, contentNumber: Number(req.params.contentNumber) });

/** Copy data: / temporary engine images inside a snapshot to permanent
 *  storage, once, when the snapshot is made (the autosave PUT used to do this
 *  on every save). A failed upload keeps the original src; it never fails the
 *  snapshot. */
async function rehostSnapshotImages(blocks, workspaceId, contentNumber) {
  if (!imageStorage.isEnabled()) return;
  const done = new Map();
  const MAX = 60;
  for (const block of blocks) {
    if (!block || block.type !== 'img' || typeof block.src !== 'string' || !block.src) continue;
    const original = block.src;
    if (done.has(original)) { if (done.get(original)) block.src = done.get(original); continue; }
    if (done.size >= MAX) continue;
    try {
      let next = null;
      if (original.startsWith('data:image/')) {
        next = await imageStorage.uploadFromDataUri(original, String(workspaceId), contentNumber);
      } else if (imageStorage.looksLikeEngineImageUrl(original)) {
        next = await imageStorage.uploadFromUrl(original, String(workspaceId), contentNumber);
      }
      done.set(original, next);
      if (next) block.src = next;
    } catch (err) {
      done.set(original, null);
      console.error(`version image rehost failed for block ${block.id} (non-fatal):`, err.message);
    }
  }
}

const versionsOf = (doc) => (Array.isArray(doc?.versions) ? doc.versions : []);

// The list a response carries: newest first by time, ties in stored order.
// Brand Voice round 4 low pass (L5): a deduped copy refreshes an older
// automatic twin's time in place, so the stored order alone would show a
// "just now" copy below older ones. Logic keeps the stored order.
const listed = (list) => list
  .map((v, i) => [v, i])
  .sort(([a, ai], [b, bi]) => ((Number(b?.timestamp) || 0) - (Number(a?.timestamp) || 0)) || (ai - bi))
  .map(([v]) => v);

/** A snapshot's content as one comparable string (keys sorted, so a stored row and a request compare equal). */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}
/**
 * Verifier fix (1): blocks as the schema stores them (defaults filled in, such
 * as a table's columnAligns: [] or a block's text: '', unknown keys dropped,
 * number strings cast), so a request and its stored twin compare equal. A
 * value the schema can't cast keeps the blocks as sent.
 */
function storedForm(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  try {
    const doc = new Content({ versions: [{ id: 'k', timestamp: 1, blocks: list }] });
    const cast = doc.toObject({ depopulate: true }).versions[0].blocks;
    return Array.isArray(cast) ? cast : list;
  } catch {
    return list;
  }
}
const contentKeyOf = (blocks) => canonical(storedForm(blocks));
const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

// ─── LIST ─────────────────────────────────────────────────────

const listVersions = async (req, res) => {
  try {
    const doc = await Content.findOne(docFilterOf(req), { versions: 1 }, { lean: true });
    if (!doc) return res.status(404).json({ error: 'Content not found' });
    res.json({ versions: listed(versionsOf(doc)) });
  } catch (err) {
    console.error('listVersions error:', err.message);
    res.status(500).json({ error: 'Failed to load versions' });
  }
};

// ─── CREATE ───────────────────────────────────────────────────

const limitBody = () => ({
  error: `You have ${MAX_VERSIONS} saved versions, which is the limit. Delete one to save another.`,
  code: VERSION_LIMIT_CODE,
  limit: MAX_VERSIONS,
});

/**
 * Store one snapshot: the single write path for POST /versions and for the
 * snapshots an old client still sends inside its document PUT
 * (mergeLegacyVersions). Answers through `res`-shaped { status, body }.
 *   input: { id?, kind?, label?, blocks, timestamp?, keepId?, protected? }
 */
async function storeSnapshot(filter, workspace, contentNumber, input) {
  const out = { statusCode: 200, body: null };
  const res = {
    status(c) { out.statusCode = c; return res; },
    json(b) { out.body = b; return out; },
  };
  const req = { workspace, params: { contentNumber } };
  const body = input;
  {
    const current = await Content.findOne(filter, { versions: 1, versionSeq: 1 }, { lean: true });
    if (!current) return res.status(404).json({ error: 'Content not found' });

    // A retried request (same client id) answers with what is already stored.
    const id = body.id || `v${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const existing = versionsOf(current).find((v) => v.id === id);
    if (existing) return res.status(200).json({ version: existing, versions: listed(versionsOf(current)) });

    const kind = kindOf({ kind: body.kind, label: body.label });
    // QA R10 N3: is this automatic copy one to keep? Asked for by the client,
    // or a label that is always kept, or the article's first "Before AI edit"
    // copy (its pre-AI original). Decided here, so older clients' copies are
    // kept too.
    const sentLabel = cleanLabel(body.label);
    const firstBeforeAi = labelMatches(sentLabel, [BEFORE_AI_LABEL])
      && !versionsOf(current).some((v) => kindOf(v) === 'auto' && labelMatches(typeof v.label === 'string' ? v.label : '', [BEFORE_AI_LABEL]));
    const keepThis = kind === 'auto' && (body.protected === true || labelMatches(sentLabel, PROTECTED_LABELS) || firstBeforeAi);

    // Stored-XSS defence for snapshot HTML (a restore puts these blocks back).
    const cleaned = sanitizeBlocks(body.blocks.map((b) => (b && typeof b === 'object' ? { ...b } : b)));
    if (cleaned.changed) console.warn(`[sanitize] stripped unsafe markup from content ${req.params.contentNumber} version`);
    const blocks = cleaned.blocks;

    // Low pass (L5): every AI run stores a "Before AI edit" copy, and runs on
    // an unchanged article stored the same text again and again, pushing
    // older automatic copies out on Free (10 slots). An AUTOMATIC copy whose
    // content equals a version the article already has is not stored again:
    // the existing version is returned (deduped: true) and nothing is removed.
    // Manual versions are always stored. QA R10 N3: a copy to keep is still
    // stored when its twin is an ordinary automatic copy (which could be
    // removed later); a kept or manual twin already keeps that text.
    if (kind === 'auto') {
      const key = contentKeyOf(blocks);
      // Verifier fix (5): every twin counts, not only the first one listed.
      const twins = versionsOf(current).filter((v) => contentKeyOf(v.blocks) === key);
      const keeper = twins.find((v) => kindOf(v) === 'manual' || isProtected(v));
      if (keeper) {
        // A manual or kept twin already keeps this text: never touched.
        return res.status(200).json({ version: keeper, versions: listed(versionsOf(current)), deduped: true });
      }
      const ordinary = twins.filter((v) => typeof v.id === 'string' && v.id);
      if (ordinary.length && !keepThis) {
        // Verifier fix (2): the newest ordinary twin becomes this copy. Its
        // time and label are refreshed, so it counts as the newest automatic
        // copy (the cap and the plan's window remove the oldest first). Only
        // an ordinary automatic copy is ever refreshed.
        const newest = ordinary.reduce((a, b) => ((Number(b.timestamp) || 0) > (Number(a.timestamp) || 0) ? b : a));
        const label = sentLabel || (typeof newest.label === 'string' ? newest.label : '');
        const updated = await Content.findOneAndUpdate(
          { ...filter, versions: { $elemMatch: { id: newest.id, protected: { $ne: true } } } },
          { $set: { 'versions.$.timestamp': Date.now(), 'versions.$.label': label } },
          { new: true, projection: { versions: 1 } },
        );
        if (updated) {
          const now = versionsOf(plain(updated));
          return res.status(200).json({ version: now.find((v) => v.id === newest.id) || newest, versions: listed(now), deduped: true });
        }
      }
    }

    // The version being restored (QA R5 B124): never removed by this copy.
    const keepId = typeof body.keepId === 'string' && body.keepId ? body.keepId : null;
    // Kept copies this write turns back into ordinary automatic ones (the
    // MAX_PROTECTED cap, filled in below once the window has run).
    const demotedIds = new Set();
    // An automatic snapshot this write may remove to make room at the cap.
    // A kept copy (QA R10 N3) never is, unless this write demoted it.
    const evictable = (v) => kindOf(v) === 'auto' && (!isProtected(v) || demotedIds.has(v.id)) && !(keepId && v.id === keepId);

    // Tier retention window (org workspaces): drop the AUTOMATIC snapshots
    // past it. A manual version never expires (QA R5 B124: it is only ever
    // deleted by the writer). This used to run on every autosave because the
    // array rode in the PUT.
    let expired = [];
    let retentionDays = null;
    if (req.workspace.organizationId && versionsOf(current).length > 1) {
      const { config } = await tierService.getOrgTierConfig(req.workspace.organizationId);
      retentionDays = config?.contentVersionHistoryDays ?? null;
      // QA R10 N3: a kept copy never expires either.
      const keep = (v) => kindOf(v) === 'manual' || isProtected(v) || (!!keepId && v.id === keepId);
      const kept = new Set(pruneVersions(versionsOf(current), retentionDays, undefined, { keep }).map((v) => v.id));
      // Only rows with a real id: a $pull on a missing id would match far
      // more than the one row meant.
      expired = versionsOf(current).filter((v) => !kept.has(v.id) && typeof v.id === 'string' && v.id);
    }
    const expiredIds = expired.map((v) => v.id);
    const live = versionsOf(current).filter((v) => !expiredIds.includes(v.id));

    // QA R10 N3: at most MAX_PROTECTED kept copies. Storing one more turns the
    // oldest kept ones into ordinary automatic copies (which may then make
    // room below). Only rows with a real id can be addressed.
    if (keepThis) {
      const kept = live.filter((v) => isProtected(v) && typeof v.id === 'string' && v.id)
        // Oldest first; the number breaks a tie (copies made in the same ms).
        .sort((a, b) => ((Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)) || ((Number(a.seq) || 0) - (Number(b.seq) || 0)));
      for (const v of kept.slice(0, Math.max(0, kept.length - (MAX_PROTECTED - 1)))) demotedIds.add(v.id);
    }

    // Decide on the cap BEFORE uploading anything or spending a number. Kept
    // copies count as not removable, like manual versions.
    if (live.length >= MAX_VERSIONS && !live.some(evictable)) {
      return res.status(409).json(limitBody());
    }

    await rehostSnapshotImages(blocks, req.workspace._id, req.params.contentNumber);

    if (expiredIds.length) {
      await Content.updateOne(filter, { $pull: { versions: { id: { $in: expiredIds } } } });
    }
    for (const demoteId of demotedIds) {
      await Content.updateOne({ ...filter, 'versions.id': demoteId }, { $set: { 'versions.$.protected': false } });
    }

    // Allocate the sequence number. The counter only grows, so a number is
    // never reused. A document without a counter gets one that starts above
    // its existing rows; the `$exists: false` filter makes that a single
    // winner when two requests race, and the loser takes the $inc path.
    let seqDoc = null;
    if (!Number.isInteger(current.versionSeq)) {
      seqDoc = await Content.findOneAndUpdate(
        { ...filter, versionSeq: { $exists: false } },
        { $set: { versionSeq: initialSeq(versionsOf(current)) + 1 } },
        { new: true, projection: { versionSeq: 1 } },
      );
    }
    if (!seqDoc) {
      seqDoc = await Content.findOneAndUpdate(filter, { $inc: { versionSeq: 1 } }, { new: true, projection: { versionSeq: 1 } });
    }
    if (!seqDoc) return res.status(404).json({ error: 'Content not found' });
    const seq = seqDoc.versionSeq;

    const label = cleanLabel(body.label) || `Version ${seq}`;
    const timestamp = Number.isFinite(body.timestamp) && body.timestamp > 0 ? body.timestamp : Date.now();
    const version = { id, seq, kind, label, timestamp, blocks, ...(keepThis ? { protected: true } : {}) };

    // Atomic push, only while there is room ("no element at index 9").
    const pushOnce = () => Content.findOneAndUpdate(
      { ...filter, 'versions.id': { $ne: id }, [`versions.${MAX_VERSIONS - 1}`]: { $exists: false } },
      { $push: { versions: { $each: [version], $position: 0 } } },
      { new: true, projection: { versions: 1 } },
    );

    let evicted = null;
    let saved = await pushOnce();
    for (let attempt = 0; !saved && attempt < 3; attempt += 1) {
      const now = await Content.findOne(filter, { versions: 1 }, { lean: true });
      if (!now) return res.status(404).json({ error: 'Content not found' });
      const dup = versionsOf(now).find((v) => v.id === id);
      if (dup) return res.status(200).json({ version: dup, versions: listed(versionsOf(now)) });
      if (versionsOf(now).length >= MAX_VERSIONS) {
        // Full: only an automatic snapshot may make room, oldest first, and
        // never the one being restored. One without an id cannot be
        // addressed, so it is never the victim.
        const autos = versionsOf(now).filter((v) => evictable(v) && typeof v.id === 'string' && v.id);
        if (!autos.length) return res.status(409).json(limitBody());
        const victim = autos.reduce((a, b) => ((Number(b.timestamp) || 0) < (Number(a.timestamp) || 0) ? b : a));
        await Content.updateOne(filter, { $pull: { versions: { id: victim.id } } });
        evicted = { id: victim.id, label: victim.label || '', seq: victim.seq };
      }
      saved = await pushOnce();
    }
    if (!saved) return res.status(503).json({ error: 'Could not save the version. Please try again.' });

    const versions = versionsOf(plain(saved));
    return res.status(201).json({
      version: versions.find((v) => v.id === id) || version,
      versions: listed(versions),
      ...(evicted ? { evicted } : {}),
      // QA R5 B124: what the plan's window removed, so the editor can say so.
      ...(expired.length ? { expired: expired.map((v) => ({ id: v.id, label: v.label || '', seq: v.seq })), retentionDays } : {}),
    });
  }
}

const createVersion = async (req, res) => {
  try {
    const body = req.body || {};
    if (!Array.isArray(body.blocks)) return res.status(400).json({ error: 'blocks must be an array' });
    if (body.id !== undefined && (typeof body.id !== 'string' || !ID_RE.test(body.id))) {
      return res.status(400).json({ error: 'id must be 1-64 url-safe characters' });
    }
    // The client's timestamp is not taken here: the server clock orders them.
    // keepId only protects a row (compared with the stored ids, never used in
    // a query), so anything but a short string is ignored, never a 400 that
    // would block the restore it belongs to.
    const keepId = typeof body.keepId === 'string' && body.keepId.length <= 200 ? body.keepId : undefined;
    const r = await storeSnapshot(docFilterOf(req), req.workspace, req.params.contentNumber, {
      id: body.id, kind: body.kind, label: body.label, blocks: body.blocks, keepId, protected: body.protected === true,
    });
    res.status(r.statusCode).json(r.body);
  } catch (err) {
    console.error('createVersion error:', err.message);
    res.status(500).json({ error: 'Failed to save version' });
  }
};

// ─── OLD CLIENTS: versions inside the document PUT ────────────

// A snapshot counts as "just made" inside this window. An old tab sends its
// new snapshot with its next autosave, seconds after making it; anything older
// that the server does not hold was deleted somewhere else and must stay gone.
const LEGACY_MERGE_WINDOW_MS = 30 * 60 * 1000;

/**
 * Frontends deployed before versions got their own endpoints send their whole
 * list in every document PUT. The list is never used to REPLACE the stored one
 * (that was B71), but a snapshot in it that the server does not know and that
 * was just made is a version the writer saved from that old tab: without this
 * it was dropped with a 200 and vanished on reload. Append-only, by id, under
 * the same cap rules as POST; never deletes, never fails the save.
 * Resolves true when something was added.
 */
async function mergeLegacyVersions(filter, workspace, contentNumber, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return false;
  try {
    const current = await Content.findOne(filter, { versions: 1 }, { lean: true });
    if (!current) return false;
    const known = new Set(versionsOf(current).map((v) => v.id));
    const now = Date.now();
    const fresh = incoming
      .slice(0, MAX_VERSIONS)
      .filter((v) => v && typeof v === 'object' && typeof v.id === 'string' && ID_RE.test(v.id) && !known.has(v.id)
        && Array.isArray(v.blocks) && v.blocks.length
        && Number.isFinite(v.timestamp) && Math.abs(now - v.timestamp) <= LEGACY_MERGE_WINDOW_MS)
      .sort((a, b) => a.timestamp - b.timestamp);
    let added = false;
    for (const v of fresh) {
      const r = await storeSnapshot(filter, workspace, contentNumber, { id: v.id, label: v.label, blocks: v.blocks, timestamp: v.timestamp });
      if (r.statusCode === 201) added = true;
      else if (r.statusCode === 409) break; // full of manual versions: nothing is evicted
    }
    return added;
  } catch (err) {
    console.error('mergeLegacyVersions error (non-fatal):', err.message);
    return false;
  }
}

// ─── RENAME ───────────────────────────────────────────────────

const renameVersion = async (req, res) => {
  try {
    const { versionId } = req.params;
    const label = cleanLabel(req.body?.label);
    if (!label) return res.status(400).json({ error: 'label is required' });

    // What a snapshot IS never changes with its name. A row stored before
    // `kind` existed is classified by its label, so renaming a saved version
    // to "Before AI edit" would have made it a disposable automatic copy (and
    // the reverse would pin a safety copy for ever). Pin the kind first.
    const before = await Content.findOne({ ...docFilterOf(req), 'versions.id': versionId }, { versions: 1 }, { lean: true });
    const target = versionsOf(before).find((v) => v.id === versionId);
    if (!before || !target) return res.status(404).json({ error: 'Content or version not found' });

    const content = await Content.findOneAndUpdate(
      { ...docFilterOf(req), 'versions.id': versionId },
      { $set: { 'versions.$.label': label, 'versions.$.kind': kindOf(target) } },
      { new: true, projection: { versions: 1 } },
    );
    if (!content) return res.status(404).json({ error: 'Content or version not found' });

    const versions = versionsOf(plain(content));
    res.json({ version: versions.find((v) => v.id === versionId), versions: listed(versions) });
  } catch (err) {
    console.error('renameVersion error:', err.message);
    res.status(500).json({ error: 'Failed to rename version' });
  }
};

// ─── DELETE ───────────────────────────────────────────────────

const deleteVersion = async (req, res) => {
  try {
    const content = await Content.findOneAndUpdate(
      docFilterOf(req),
      { $pull: { versions: { id: req.params.versionId } } },
      { new: true, projection: { versions: 1 } },
    );
    if (!content) return res.status(404).json({ error: 'Content not found' });
    res.json({ versions: listed(versionsOf(plain(content))) });
  } catch (err) {
    console.error('deleteVersion error:', err.message);
    res.status(500).json({ error: 'Failed to delete version' });
  }
};

module.exports = {
  listVersions, createVersion, renameVersion, deleteVersion, mergeLegacyVersions, storeSnapshot,
  MAX_VERSIONS, VERSION_LIMIT_CODE, AUTO_LABELS, kindOf, initialSeq,
  PROTECTED_LABELS, MAX_PROTECTED, isProtected,
};
