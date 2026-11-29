/**
 * AI run lock on the content document (QA Nov 2026: B86).
 *
 * The editor that starts an AI run locks ITSELF while the run is going, but
 * that lock was React state in one tab. Another tab (or a teammate) could
 * keep typing and autosaving; the AI tab's own save after the run then hit a
 * revision conflict, the AI edits never reached the server, and the run was
 * still charged.
 *
 * Contract:
 *   - /ai/agent called with a `writerId` (the same editor-session id the tab
 *     sends as writer.id on its saves) records
 *       content.aiRun = { runId, writerId, userId, startedAt, expiresAt, ended }
 *   - while the lock is active, PUT /content refuses a BODY-CHANGING save from
 *     any other writer with 409 { code: 'AI_RUN_ACTIVE' }. Saves that do not
 *     change title/slug/description/blocks (score, word count) still pass, and
 *     so does every save from the owning writer.
 *   - the lock outlives the stream: the owner applies and saves AFTER the run
 *     ends, so the run end only shortens the expiry to a grace period and marks
 *     it ended. It is released by the owner's first body save after that, by
 *     the run outcome, or by expiry (crash safety, heartbeat-extended while the
 *     stream is alive).
 *   - QA R8 N19: after the stream the OWNER keeps it alive (keepAlive, POST
 *     /ai/run-lock) for as long as it still has the run's edits to save: a
 *     question it is answering, a save it is retrying, a background tab whose
 *     timers the browser slowed down. A fixed grace alone let the lock lapse
 *     before that save, and the other tab's save then won.
 *   - QA R8 N19: a run starts only on the revision its editor has (staleBase).
 *     A save from another tab that landed BEFORE the lock was taken is the one
 *     write the lock cannot refuse; the run used to start anyway, on a
 *     document its own tab did not have, and its save was then a certain 409.
 *   - an old frontend sends no writerId: no lock is taken and nothing changes.
 *
 * The revision + writer {id, seq} scheme (services/contentRevision) is
 * untouched: during the lock only the owner can change the body, so its
 * post-run save finds the revision it expects.
 */

const WRITER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// Expiry while the stream is alive. The run handler extends it on a heartbeat,
// so a crashed process releases the lock within this window.
const LIVE_TTL_MS = 90 * 1000;
const HEARTBEAT_MS = 30 * 1000;
// After the stream ends: time for the owning tab to apply and autosave, and
// the reach of one keepAlive. QA R8 N19: 90 s, not 30. A browser runs a
// background tab's timers as rarely as once a minute, and the owner's save
// (a 1.5 s timer) and its keepAlive both wait for one.
const GRACE_MS = 90 * 1000;
// Same, when the owner may be sitting on a confirm dialog before applying (an
// older editor sends no keepAlive, so its dialog still gets this long).
const REVIEW_GRACE_MS = 2 * 60 * 1000;
// A keepAlive never holds a lock past this age: a tab that keeps asking for
// ever (a bug, or a client that is not the editor) cannot pin the article.
const MAX_HOLD_MS = 60 * 60 * 1000;

// QA R5 B86: says what happens. The typing is held here, not saved. QA R8: it
// is merged in when the run changed other paragraphs (the editor's
// mergeConcurrentEdits); only the same paragraph asks Load latest / Keep mine.
const MESSAGE = 'The AI is editing this article in another tab. Your typing here is not saved yet. It is saved when the AI finishes. If the AI changed the same paragraph, you will choose which version to keep.';
// What a run refused by staleBase tells an editor that cannot resolve it.
const STALE_MESSAGE = 'This article was changed in another tab or by a teammate, so the AI did not run. Load the latest version, then try again.';

function parseWriterId(value) {
  return typeof value === 'string' && WRITER_ID_RE.test(value) ? value : null;
}

/** Is this lock in force right now? Pure. */
function isActive(aiRun, now = Date.now()) {
  if (!aiRun || !aiRun.runId || !aiRun.writerId) return false;
  const exp = aiRun.expiresAt ? new Date(aiRun.expiresAt).getTime() : 0;
  return exp > now;
}

/** Does the lock stand in the way of this writer? Pure. */
function blocksWriter(aiRun, writer, now = Date.now()) {
  if (!isActive(aiRun, now)) return false;
  return !(writer && writer.id && writer.id === aiRun.writerId);
}

function lockBody(aiRun) {
  return {
    error: 'ai_run_active',
    code: 'AI_RUN_ACTIVE',
    message: MESSAGE,
    runId: aiRun.runId,
    expiresAt: new Date(aiRun.expiresAt).toISOString(),
  };
}

/**
 * The updateContent guard. Returns the 409 body when the save must be refused,
 * null when it may proceed.
 * `changes(current)` is the caller's "would this save change the body?" test
 * (doneLock.changesContent), so a score-only autosave is never refused.
 */
async function refuseSave(Content, docFilter, writer, changes, now = Date.now()) {
  const row = await Content.findOne(docFilter, { aiRun: 1 }, { lean: true });
  const aiRun = row && row.aiRun;
  if (!blocksWriter(aiRun, writer, now)) return null;
  const current = await Content.findOne(docFilter, { title: 1, slug: 1, description: 1, blocks: 1 }, { lean: true });
  if (!current || !changes(current)) return null;
  return lockBody(aiRun);
}

/**
 * Review: the same decision with the cases the controller needs told apart.
 *   free     no lock stands in this writer's way
 *   refused  a blocked writer would change the body      -> 409 `body`
 *   neutral  a blocked writer sent the body unchanged    -> the caller must
 *            drop the content fields: writing them would bump the revision
 *            and the owner's post-run save would then hit a revision conflict
 *            (the very loss this lock exists to prevent)
 *   owner    the owning writer, after the stream ended; `changed` says whether
 *            this save changes the stored body (the AI edits arriving)
 * QA R9 item 6: both of the owner's answers also carry `ownLock: true`, so the
 * save can be labelled an AI edit for the other tabs (content.lastBodyEdit).
 * Additive: no caller branches on it for the lock itself.
 */
async function checkSave(Content, docFilter, writer, changes, now = Date.now()) {
  const row = await Content.findOne(docFilter, { aiRun: 1 }, { lean: true });
  const aiRun = row && row.aiRun;
  if (!isActive(aiRun, now)) return { status: 'free' };
  const readBody = () => Content.findOne(docFilter, { title: 1, slug: 1, description: 1, blocks: 1 }, { lean: true });
  if (!blocksWriter(aiRun, writer, now)) {
    if (!aiRun.ended) return { status: 'free', ownLock: true };
    const current = await readBody();
    return { status: 'owner', ownLock: true, runId: aiRun.runId, changed: !!(current && changes(current)) };
  }
  const current = await readBody();
  if (!current) return { status: 'free' };
  return changes(current) ? { status: 'refused', body: lockBody(aiRun) } : { status: 'neutral' };
}

/**
 * Review: the guard as part of the conditional write, so a lock taken between
 * the check above and the write still stops it (no read-then-write race).
 * Matches a document with no lock, an expired lock, or this writer's own lock.
 */
function writeFilter(writer, now = Date.now()) {
  const mine = writer && writer.id ? String(writer.id) : '';
  return { $nor: [{ 'aiRun.expiresAt': { $gt: new Date(now) }, 'aiRun.writerId': { $exists: true, $ne: mine } }] };
}

// What a refused second run is told (aiController answers 409, code "busy",
// the same shape as its in-process "live run" rule).
const RUN_BUSY_MESSAGE = 'Another AI run is editing this article. Wait for it to finish, then try again.';

/**
 * Review (leftover 1): take the lock for an /ai/agent run, atomically and only
 * when it is free. One conditional update, so two runs that start at the same
 * moment (two tabs, two teammates, two server processes) cannot both win.
 *
 * Free means: no lock, an expired lock, THIS writer's own ended lock (the
 * grace of its previous run), or an ended lock of the SAME USER under another
 * writer id (the same person after a page reload, which gives the tab a new
 * writer id). A lock whose run is still streaming is never taken over by
 * anyone, and a different user waits out the grace. Body saves are not
 * affected: during the grace only the owning writer id passes (checkSave).
 *
 * Returns { status }:
 *   acquired  the lock is now this run's
 *   busy      another run holds the document: the caller must refuse the run.
 *   none      no lock taken (no writer id: an old frontend, which makes no
 *             database call here at all; or the database call failed): the
 *             run continues unlocked, as before.
 */
async function tryAcquire(Content, contentId, { runId, writerId, userId }, now = Date.now()) {
  const id = parseWriterId(writerId);
  if (!id || !runId) return { status: 'none' };
  // Never matches on an empty user id (a lock stored without one).
  const uid = userId ? String(userId) : '';
  try {
    const r = await Content.updateOne(
      {
        _id: contentId,
        $or: [
          { 'aiRun.expiresAt': { $not: { $gt: new Date(now) } } },
          { 'aiRun.writerId': { $exists: false } },
          { 'aiRun.runId': { $exists: false } },
          { 'aiRun.writerId': id, 'aiRun.ended': true },
          ...(uid ? [{ 'aiRun.userId': uid, 'aiRun.ended': true }] : []),
        ],
      },
      {
        $set: {
          aiRun: {
            runId, writerId: id, userId: userId ? String(userId) : '',
            startedAt: new Date(now), expiresAt: new Date(now + LIVE_TTL_MS), ended: false,
          },
        },
      },
    );
    if (r && r.matchedCount > 0) return { status: 'acquired' };
    // Not matched: the document is gone, or a lock is in force. Tell them apart.
    const row = await Content.findOne({ _id: contentId }, { aiRun: 1 }, { lean: true });
    if (row && isActive(row.aiRun, now)) return { status: 'busy', runId: row.aiRun.runId };
    // The lock lapsed or was released between the two calls: one more try.
    if (row) {
      const again = await Content.updateOne(
        { _id: contentId, 'aiRun.expiresAt': { $not: { $gt: new Date(now) } } },
        { $set: { aiRun: { runId, writerId: id, userId: userId ? String(userId) : '', startedAt: new Date(now), expiresAt: new Date(now + LIVE_TTL_MS), ended: false } } },
      );
      if (again && again.matchedCount > 0) return { status: 'acquired' };
    }
    return { status: 'none' };
  } catch (e) {
    console.warn('[ai-lock] acquire failed (run continues unlocked):', e.message);
    return { status: 'none' };
  }
}

/** Boolean form of tryAcquire: true only when this run now holds the lock. */
async function acquire(Content, contentId, who, now = Date.now()) {
  return (await tryAcquire(Content, contentId, who, now)).status === 'acquired';
}

/** Heartbeat while the stream is alive. Identity-checked on runId. */
function extend(Content, contentId, runId, now = Date.now()) {
  return Promise.resolve(Content.updateOne(
    { _id: contentId, 'aiRun.runId': runId },
    { $set: { 'aiRun.expiresAt': new Date(now + LIVE_TTL_MS) } },
  )).catch(() => {});
}

/** The stream ended: keep the lock for the owner's apply + save, then let it lapse. */
function markEnded(Content, contentId, runId, { review = false } = {}, now = Date.now()) {
  return Promise.resolve(Content.updateOne(
    { _id: contentId, 'aiRun.runId': runId },
    { $set: { 'aiRun.ended': true, 'aiRun.expiresAt': new Date(now + (review ? REVIEW_GRACE_MS : GRACE_MS)) } },
  )).catch(() => {});
}

/**
 * QA R8 N19: the owning tab says it still has this run's edits to save. Only
 * an ENDED lock in force that is this writer's (a streaming one has the run
 * handler's heartbeat; an expired or released one is never brought back), and
 * never past MAX_HOLD_MS. $max: a keepAlive never shortens the expiry.
 * @returns {Promise<boolean>} whether a lock was kept
 */
async function keepAlive(Content, contentId, { writerId, userId }, now = Date.now()) {
  const id = parseWriterId(writerId);
  if (!id) return false;
  try {
    const r = await Content.updateOne(
      {
        _id: contentId,
        'aiRun.writerId': id,
        'aiRun.userId': userId ? String(userId) : '',
        'aiRun.ended': true,
        'aiRun.expiresAt': { $gt: new Date(now) },
        'aiRun.startedAt': { $gt: new Date(now - MAX_HOLD_MS) },
      },
      { $max: { 'aiRun.expiresAt': new Date(now + GRACE_MS) } },
    );
    return !!(r && r.matchedCount > 0);
  } catch (e) {
    console.warn('[ai-lock] keep-alive failed:', e.message);
    return false;
  }
}

/**
 * QA R8 N19: is the editor that asks for this run behind the stored article?
 * Read AFTER the lock is taken, so no other writer can save between this
 * answer and the run. `baseRevision` is the revision the editor's tab holds
 * (the one its saves carry). The stored copy being this writer's own last
 * write (a tab-hide flush whose answer it never read) is not "behind".
 * An editor that sends no baseRevision (an older one) is never refused.
 * @returns {Promise<object|null>} the stored document when the run must be
 *   refused (the caller answers 409 with it), else null
 */
async function staleBase(Content, contentId, { baseRevision, writerId }) {
  if (!Number.isInteger(baseRevision) || baseRevision < 0) return null;
  try {
    const row = await Content.findOne({ _id: contentId }, { revision: 1, lastWriter: 1 }, { lean: true });
    if (!row || (Number(row.revision) || 0) === baseRevision) return null;
    if (row.lastWriter && row.lastWriter.id && row.lastWriter.id === parseWriterId(writerId)) return null;
    return await Content.findOne({ _id: contentId });
  } catch (e) {
    console.warn('[ai-lock] base revision check failed (run continues):', e.message);
    return null;
  }
}

/** Drop the lock. Identity-checked so a newer run's lock is never removed. */
function release(Content, contentId, runId) {
  return Promise.resolve(Content.updateOne(
    { _id: contentId, 'aiRun.runId': runId },
    { $unset: { aiRun: 1 } },
  )).catch(() => {});
}

/**
 * After a successful save: the owner's first body save once the run has ended
 * is what the lock was waiting for.
 */
function releaseAfterOwnerSave(Content, saved, writer, wasBodySave) {
  const aiRun = saved && saved.aiRun;
  if (!wasBodySave || !aiRun || !aiRun.ended || !aiRun.runId) return null;
  if (!writer || writer.id !== aiRun.writerId) return null;
  return release(Content, saved._id, aiRun.runId);
}

/**
 * Chat turns (/ai/chat) edit the document live from the tab that sent them, so
 * they take the same lock for the length of the stream.
 *
 * Like acquire(), this never replaces a lock that is in force: an agent run
 * (this tab's detached run or another tab's) keeps its own lock and the chat
 * turn simply runs without one. The one lock it may replace is this writer's
 * own ENDED lock (the grace period of its previous turn).
 *
 * Returns null when no lock was taken, else a handle:
 *   end({ wrote })  stream over. wrote=true keeps the lock for the short grace
 *                   (released by the owner's first body save, or by expiry);
 *                   wrote=false releases it at once, there is nothing to save.
 *   release()       drop it (the turn never started streaming).
 * Both are idempotent and stop the heartbeat.
 */
async function holdForStream(Content, contentId, { runId, writerId, userId }, now = Date.now()) {
  const id = parseWriterId(writerId);
  if (!id || !runId) return null;
  try {
    const r = await Content.updateOne(
      {
        _id: contentId,
        $or: [
          { 'aiRun.expiresAt': { $not: { $gt: new Date(now) } } },
          { 'aiRun.writerId': id, 'aiRun.ended': true },
        ],
      },
      {
        $set: {
          aiRun: {
            runId, writerId: id, userId: userId ? String(userId) : '',
            startedAt: new Date(now), expiresAt: new Date(now + LIVE_TTL_MS), ended: false,
          },
        },
      },
    );
    if (!r || !(r.modifiedCount > 0 || r.matchedCount > 0)) return null;
  } catch (e) {
    console.warn('[ai-lock] chat acquire failed (turn continues unlocked):', e.message);
    return null;
  }
  let done = false;
  const beat = setInterval(() => { extend(Content, contentId, runId); }, HEARTBEAT_MS);
  if (typeof beat.unref === 'function') beat.unref();
  const stop = () => { if (done) return false; done = true; clearInterval(beat); return true; };
  return {
    runId,
    get done() { return done; },
    end({ wrote = true } = {}) {
      if (!stop()) return Promise.resolve();
      return wrote ? markEnded(Content, contentId, runId) : release(Content, contentId, runId);
    },
    release() {
      if (!stop()) return Promise.resolve();
      return release(Content, contentId, runId);
    },
  };
}

module.exports = {
  holdForStream,
  LIVE_TTL_MS, HEARTBEAT_MS, GRACE_MS, REVIEW_GRACE_MS, MAX_HOLD_MS, MESSAGE, STALE_MESSAGE, RUN_BUSY_MESSAGE, tryAcquire,
  parseWriterId, isActive, blocksWriter, lockBody,
  refuseSave, checkSave, writeFilter, acquire, extend, markEnded, keepAlive, staleBase, release, releaseAfterOwnerSave,
};
