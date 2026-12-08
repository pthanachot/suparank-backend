/**
 * threadService — durable conversation threads (Phase 1 of
 * CONVERSATION-THREADS-PLAN.md).
 *
 * All WRITE entry points are gated on flagService.isFlagLive('aiThreads')
 * (route middleware rf() cannot gate writes that live inside the existing
 * chat/agent handlers) and NEVER THROW into their callers — capture is a
 * side-effect of the AI hot paths; a Mongo hiccup must not fail a run the
 * user paid for. Failures log and return null.
 *
 * Seq allocation: atomic $inc of AiThread.messageCount via findOneAndUpdate;
 * the returned value-1 is this message's seq. Concurrent appends (chat +
 * agent, two tabs) each get a distinct seq; the unique (threadId, seq) index
 * is the safety net, never the mechanism.
 */

const AiThread = require('../models/AiThread');
const AiThreadMessage = require('../models/AiThreadMessage');
const { isFlagLive } = require('./flagService');
const writingEngine = require('./writingEngine');
const costLedger = require('./costLedgerService');
const { commandRunReply, withoutEngineVocabulary, runSummaryLine, ENGINE_COMMAND_LINE_RE } = require('./commandRunReply');
const { legacyInstruction } = require('./commandScope'); // QA R9 5

const MAX_TEXT = 32768;
const MAX_DISPLAY = 200;
/** Must match AiThread's `title` maxlength. Mongoose does not run validators on
 *  update operators, so every WRITE path clamps with this rather than trusting
 *  the schema — the auto-titler and the rename route both go through it. */
const MAX_TITLE = 120;

/** ceil(chars/4) — the cheap token estimate Phase 3's compaction triggers on. */
function estimateTokens(text) {
  return Math.ceil((text || '').length / 4);
}

/**
 * Resolve (or create) the single ACTIVE shared thread for a content (D1).
 * Race-safety comes from the unique partial index one_active_thread_per_owner
 * (AiThread.js) — the upsert idiom alone is NOT atomic (two concurrent misses
 * can both insert without a unique index; review BUG-1). A loser's E11000 is
 * retried as a plain read of the winner's row. Returns the lean thread doc,
 * or null (flag off / error).
 */
async function getOrCreateActiveThread(content, userId) {
  if (!(await isFlagLive('aiThreads'))) return null;
  try {
    return await AiThread.findOneAndUpdate(
      { contentId: content._id, status: 'active', ownerUserId: null },
      {
        $setOnInsert: {
          workspaceId: content.workspaceId,
          contentId: content._id,
          ownerUserId: null,
          title: '',
        },
      },
      // sort: belt-and-braces determinism if duplicates ever exist (pre-index
      // rows): always operate on the newest active.
      { new: true, upsert: true, lean: true, sort: { createdAt: -1 } },
    );
  } catch (err) {
    if (err && (err.code === 11000 || err.codeName === 'DuplicateKey')) {
      // Lost the insert race — the winner's row is the shared thread.
      try {
        return await AiThread.findOne(
          { contentId: content._id, status: 'active', ownerUserId: null },
          null,
          { lean: true, sort: { createdAt: -1 } },
        );
      } catch { /* fall through to the log below */ }
    }
    console.error('[threads] getOrCreateActiveThread failed:', err.message);
    return null;
  }
}

/** Trim a sliced string's trailing unpaired high surrogate (a .slice() cut
 *  through an emoji leaves a lone surrogate that serializes as U+FFFD). */
function safeSlice(s, max) {
  let out = String(s || '').slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/**
 * Append one message. `thread` is the doc from getOrCreateActiveThread (pass
 * null to no-op — lets callers do `appendMessage(maybeThread, …)` without
 * re-checking the flag). Returns { seq } or null. Never throws.
 *
 * Review BUG-2 (defense-in-depth): the $inc filters on status:'active'. A
 * thread captured pre-run can be ARCHIVED mid-run ("New conversation" from a
 * second tab / another user while this run is in flight — the FE disable is
 * per-tab state). Filing the run's reply on the archived thread would make it
 * invisible in history and excluded from Phase-2 replay; instead, when
 * `content` is provided we re-resolve the CURRENT active thread once and file
 * there. (Primary guard — P4 corrected: newThread/activateThread 409 while
 * the per-content threadWriteLock is held, which covers CHAT runs and the
 * agent registry's early-delete tail; this re-resolve remains defense-in-
 * depth for multi-instance deployments where the in-process lock is blind.)
 */
async function appendMessage(thread, { kind, text, displayText, meta }, content) {
  if (!thread) return null;
  try {
    const fullText = safeSlice(text, MAX_TEXT);
    // trim() guard (P3 lifecycle review BUG-2): a whitespace-only row would
    // 400 the engine's TrimSpace validation on EVERY future compact AND seed
    // — one blank chat prompt permanently wedging both. Never persist one.
    if (!fullText || !fullText.trim()) return null;
    const display = safeSlice(displayText, MAX_DISPLAY);

    // Phase 7: fold this run's engine turns into the conversation's cumulative
    // budget. Counted on the ASSISTANT append only — `meta.turns` is the run's
    // own turn count, written once at the convergence point, so counting user
    // rows (or steer/clarify side-channel rows, which carry no turns) would
    // either double-count or add zero.
    //
    // A COMPACTION row must not touch it either: compaction appends a row and
    // bumps messageCount, but it is bookkeeping, not model work the user asked
    // for. It passes no `turns`, so the guard below excludes it naturally.
    const runTurns = kind === 'assistant' && Number.isFinite(Number(meta?.turns))
      ? Math.max(0, Math.floor(Number(meta.turns)))
      : 0;
    const inc = { messageCount: 1, tokenEstimate: estimateTokens(fullText) };
    if (runTurns > 0) inc.turnsUsed = runTurns;

    let updated = await AiThread.findOneAndUpdate(
      { _id: thread._id, status: 'active' },
      { $inc: inc, $set: { lastMessageAt: new Date() } },
      { new: true, lean: true },
    );
    if (!updated && content) {
      const current = await getOrCreateActiveThread(content, meta?.userId);
      if (current) {
        updated = await AiThread.findOneAndUpdate(
          { _id: current._id, status: 'active' },
          { $inc: inc, $set: { lastMessageAt: new Date() } },
          { new: true, lean: true },
        );
      }
    }
    if (!updated) return null; // thread archived/deleted and no re-resolve
    const seq = updated.messageCount - 1;

    // First CONVERSATION message names the thread (picker label, Phase 4).
    // Channel-gated: a steer/clarify must never become the title (reachable
    // when a side-channel append creates/wins the fresh thread).
    const channel = meta?.channel || '';
    if (kind === 'user' && !updated.title && (channel === 'chat' || channel === 'agent')) {
      // Best-effort, guarded so a concurrent first-append can't overwrite.
      AiThread.updateOne(
        { _id: updated._id, title: '' },
        { $set: { title: safeSlice(display || fullText, MAX_TITLE) } },
      ).catch(() => {});
    }

    await AiThreadMessage.create({
      threadId: updated._id,
      seq,
      kind,
      text: fullText,
      displayText: display,
      meta: meta || {},
    });
    // threadId returned so the seeding invariant's post-run bump can verify
    // the row landed on the thread its marker tracks (a BUG-2 re-resolve may
    // have filed it elsewhere — then the marker must NOT advance).
    return { seq, threadId: String(updated._id) };
  } catch (err) {
    console.error('[threads] appendMessage failed:', err.message);
    return null;
  }
}

/**
 * Flip queued steers to applied (the run's SSE tap saw steering_applied).
 * Marks the still-unapplied steers queued SINCE this run started — the engine
 * drains its whole queue at once so per-message matching would be guesswork,
 * but the time bound (review BUG-3) stops a PREVIOUS run's provably-dropped
 * steer (engine logs "dropping N undelivered…" at run end) from being
 * retroactively flipped by a later run's application — the exact dishonesty
 * the `applied` flag exists to prevent.
 */
async function markSteersApplied(threadId, sinceMs) {
  if (!threadId) return;
  try {
    const filter = { threadId, kind: 'user', 'meta.channel': 'steer', 'meta.applied': false };
    if (sinceMs) filter.createdAt = { $gte: new Date(sinceMs) };
    await AiThreadMessage.updateMany(filter, { $set: { 'meta.applied': true } });
  } catch (err) {
    console.error('[threads] markSteersApplied failed:', err.message);
  }
}

/**
 * QA R8 N19: the editor could not save this run's edits (run outcome
 * "save_failed"), after the run's assistant row was already stored as a run
 * that wrote. The row becomes `text` (what happened and what it cost), with
 * no document writes and the `reverted` mark, so the history shows neither
 * "edits applied" nor a result chip for it and later runs are not told the
 * edit is in the article. Best effort, never throws.
 */
async function markRunUnsaved(contentId, runId, { text, charged } = {}) {
  if (!contentId || !runId || !text) return;
  try {
    const threads = await AiThread.find({ contentId }).select('_id').lean();
    if (!threads.length) return;
    await AiThreadMessage.updateOne(
      { threadId: { $in: threads.map((t) => t._id) }, kind: 'assistant', 'meta.runId': String(runId) },
      {
        $set: {
          text: safeSlice(text, 32768), 'meta.docWrites': 0, 'meta.reverted': true,
          ...(typeof charged === 'number' && Number.isFinite(charged) ? { 'meta.charged': charged } : {}),
        },
        $unset: { 'meta.documentChanged': 1 },
      },
    );
  } catch (err) {
    console.error('[threads] markRunUnsaved failed:', err.message);
  }
}

/**
 * QA R9 4: rebuild the stored last message of a command run (meta.runEnd)
 * after the run's stream ended: the editor's outcome report, a held charge
 * that settled on its timer or on recovery. `change(prevRunEnd, commandName)`
 * returns {runEnd?, runState?, charged?, docWrites?, reverted?}. Only a row
 * that carries a message is changed (a runEndAck editor's command run); the
 * row's text becomes the new message, so a reload shows what the chat shows.
 * Best effort, never throws. Returns the new runEnd, or null.
 */
async function updateRunEnd(contentId, runId, change) {
  if (!contentId || !runId || typeof change !== 'function') return null;
  try {
    const threads = await AiThread.find({ contentId }).select('_id').lean();
    if (!threads.length) return null;
    const filter = { threadId: { $in: threads.map((t) => t._id) }, kind: 'assistant', 'meta.runId': String(runId), 'meta.runEnd.state': { $exists: true } };
    const row = await AiThreadMessage.findOne(filter).lean();
    if (!row) return null;
    const meta = row.meta || {};
    // QA R9 final review regB-clean-run-discarded: the row meta too, so a
    // caller can tell a run that wrote nothing (runState 'not_applied').
    const next = change(meta.runEnd, meta.commandName || '', meta) || {};
    const set = {};
    const { storedRunEnd, composeText } = require('./runEnd');
    if (next.runEnd) {
      const stored = storedRunEnd(next.runEnd);
      if (stored) {
        set['meta.runEnd'] = stored;
        set.text = safeSlice(next.runEnd.text || composeText(stored), 32768);
      }
    }
    // QA R9 4 (review): "applied" here comes from the server (the outcome
    // report sent after the save, a hold timer). The writer can Undo before the
    // save lands, and that Undo (POST /ai/run-state) is stored first: it is not
    // put back to "applied".
    const undone = meta.runState === 'undone' || meta.runState === 'partly_undone';
    if (next.runState && !(next.runState === 'applied' && undone)) set['meta.runState'] = next.runState;
    if (typeof next.charged === 'number' && Number.isFinite(next.charged)) set['meta.charged'] = next.charged;
    if (typeof next.docWrites === 'number') set['meta.docWrites'] = next.docWrites;
    if (next.reverted === true) set['meta.reverted'] = true;
    // The row's message, changed or not: a caller then knows the row has one.
    if (!Object.keys(set).length || (set.text !== undefined && !set.text.trim())) return meta.runEnd || null;
    await AiThreadMessage.updateOne({ _id: row._id }, { $set: set }, { runValidators: true });
    return set['meta.runEnd'] || meta.runEnd || null;
  } catch (err) {
    console.error('[threads] updateRunEnd failed:', err.message);
    return null;
  }
}

/**
 * QA R9 4: what became of a run's edits in the article (meta.runState), from
 * the editor (POST /ai/run-state): Undo of the whole change, of part of it,
 * or applied again. Any assistant row of the run (typed runs too: the history
 * then stops saying "edits applied" for an undone run). Only the run's own
 * author may change it: the run's user row carries who started it.
 * @returns {'ok'|'not_found'|'not_owner'|'error'}
 */
async function setRunState(contentId, runId, state, { userId } = {}) {
  if (!contentId || !runId) return 'not_found';
  try {
    const threads = await AiThread.find({ contentId }).select('_id').lean();
    if (!threads.length) return 'not_found';
    const ids = threads.map((t) => t._id);
    const user = await AiThreadMessage.findOne({ threadId: { $in: ids }, kind: 'user', 'meta.runId': String(runId) }).select('meta.userId').lean();
    if (!user) return 'not_found';
    if (!user.meta || !user.meta.userId || String(user.meta.userId) !== String(userId || '')) return 'not_owner';
    const r = await AiThreadMessage.updateOne(
      { threadId: { $in: ids }, kind: 'assistant', 'meta.runId': String(runId) },
      { $set: { 'meta.runState': state } },
      { runValidators: true },
    );
    return r && r.matchedCount === 0 ? 'not_found' : 'ok';
  } catch (err) {
    console.error('[threads] setRunState failed:', err.message);
    return 'error';
  }
}

/**
 * QA R9 4: a version restore put the article back to how it was at `since`,
 * so every AI run applied after that is undone. Marks the assistant rows of
 * this article's threads written after `since` whose edits were applied (or
 * were on their way) as undone. Best effort. Returns the run ids marked.
 */
async function markRunsUndoneSince(contentId, since) {
  const at = since instanceof Date ? since : new Date(since);
  if (!contentId || Number.isNaN(at.getTime())) return [];
  try {
    const threads = await AiThread.find({ contentId }).select('_id').lean();
    if (!threads.length) return [];
    const filter = {
      threadId: { $in: threads.map((t) => t._id) }, kind: 'assistant', createdAt: { $gt: at },
      'meta.docWrites': { $gt: 0 }, 'meta.reverted': { $ne: true },
      'meta.runState': { $nin: ['undone', 'not_applied'] },
    };
    const rows = await AiThreadMessage.find(filter).select('meta.runId').limit(200).lean();
    if (!rows.length) return [];
    await AiThreadMessage.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { 'meta.runState': 'undone' } });
    return rows.map((r) => (r.meta && r.meta.runId) || '').filter(Boolean);
  } catch (err) {
    console.error('[threads] markRunsUndoneSince failed:', err.message);
    return [];
  }
}

/**
 * QA R9 5: the scope the engine read from a command's instruction, stored on
 * that run's user row ({scopeKind, scopeLabel}). Best effort, never throws.
 */
async function setUserRowScope(thread, runId, scope) {
  if (!thread || !runId || !scope || !scope.scopeKind || !scope.scopeLabel) return;
  try {
    await AiThreadMessage.updateOne(
      { threadId: thread._id, kind: 'user', 'meta.runId': String(runId) },
      { $set: { 'meta.scopeKind': scope.scopeKind, 'meta.scopeLabel': safeSlice(scope.scopeLabel, 160) } },
      { runValidators: true },
    );
  } catch (err) {
    console.error('[threads] setUserRowScope failed:', err.message);
  }
}

/**
 * QA Nov 2026 (B43, N3): the CLIENT shape of one thread message.
 *
 * Threads are shared per document by design (CONVERSATION-THREADS-PLAN D1:
 * "One shared thread per content", and the agent's warm engine session — the
 * conversation memory — is per document too, so a per-user split would not be
 * private anyway). What must not be shared is what the API used to return
 * verbatim: the raw ENGINEERED prompt (a slash command's full instruction
 * block, not what the user saw), the model id, token counts and the author's
 * userId. Replay/continuation reads the full row server-side
 * (getReplayPayload), never this.
 *
 *   user rows       text = displayText = what the bubble showed (the label for
 *                   a slash command, else the typed prompt)
 *   assistant rows  text = the reply (it was shown in full)
 *   compaction      text = '' (the summary is model-facing; the UI draws a
 *                   divider)
 *   meta            allowlist only: channel, docWrites, stopReason, turns,
 *                   runId, sessionId, applied, commandName, refusalRule,
 *                   reverted, documentChanged, charged, articleUsed, stopped
 *   mine            true when the viewer authored the row (no userId leaves)
 */
// QA R9 5 (N26): a command user row's instruction, scopeKind and scopeLabel
// (scopeBlockId stays on the server).
// QA R9 4: a command run's last message as parts (runEnd) and what became of
// its edits (runState), so the history shows the live message and state.
// QA R12 (C2): closing, a typed run that ended with the engine's closing line.
const CLIENT_META_KEYS = ['channel', 'docWrites', 'stopReason', 'turns', 'runId', 'sessionId', 'applied', 'commandName', 'refusalRule', 'reverted', 'documentChanged', 'voiceReverted', 'charged', 'articleUsed', 'stopped', 'closing', 'instruction', 'scopeKind', 'scopeLabel', 'runEnd', 'runState'];

/**
 * QA B43 residue: where a USER row came from, stored on the row at append
 * time (meta.origin). The history API returns the row's text only for
 * `typed`; every other origin gets a short label, so a run started by a
 * button or a command can never show its internal goal.
 *
 *   typed          the writer typed it (chat, agent prompt, steer, clarify)
 *   command        a slash command            label "/facts"
 *   button         Continue, plan approve     label "Continue", "Approved the plan"
 *   inline_action  a selection quick action   label "Inline edit"
 *   system         written by us              label "System message"
 */
const USER_ORIGINS = ['typed', 'command', 'button', 'inline_action', 'system'];
// What a client may claim. `system` rows are only ever written by the server.
const CLIENT_ORIGINS = ['typed', 'command', 'button', 'inline_action'];
const MAX_ORIGIN_LABEL = 80;
const ORIGIN_FALLBACK_LABEL = {
  command: 'Command',
  button: 'Continue',
  inline_action: 'Inline edit',
  system: 'System message',
};

/**
 * The origin to store for a chat/agent user row.
 * A server-known command always wins. A valid client value is kept. With
 * nothing sent (an old frontend) the row is `typed` when the bubble showed
 * the text itself, and gets NO origin when a label stood in for the text:
 * that row keeps the legacy display rule.
 */
function resolveUserOrigin({ clientOrigin, commandName, hasLabel } = {}) {
  if (typeof commandName === 'string' && commandName.trim()) return 'command';
  if (typeof clientOrigin === 'string' && CLIENT_ORIGINS.includes(clientOrigin)) return clientOrigin;
  return hasLabel ? undefined : 'typed';
}

/** A stored displayText counts as a label only when it is short. */
function shortLabel(s) {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t && t.length <= MAX_ORIGIN_LABEL ? t : '';
}

function planDecisionLabel(text) {
  const m = /^\[Plan decision\]\s*([a-z-]+)/i.exec(text || '');
  const action = m ? m[1].toLowerCase() : '';
  if (action === 'approve') return 'Approved the plan';
  if (action === 'reject') return 'Rejected the plan';
  return 'Plan decision';
}

function clientUserText(m, src) {
  const origin = USER_ORIGINS.includes(src.origin) ? src.origin : '';
  const cmd = typeof src.commandName === 'string' ? src.commandName.trim() : '';
  const cmdLabel = cmd ? `/${cmd.replace(/^\//, '')}` : '';
  const raw = m.text || '';
  // Plan decisions are stored as "[Plan decision] approve (steps: …)". That
  // is model-facing wording; the writer clicked a button.
  if (src.channel === 'plan-confirm' || (origin && origin !== 'typed' && raw.startsWith('[Plan decision]'))) {
    return planDecisionLabel(raw);
  }
  if (origin === 'typed') return m.displayText || raw;
  if (origin === 'command') return cmdLabel || shortLabel(m.displayText) || ORIGIN_FALLBACK_LABEL.command;
  if (origin) return shortLabel(m.displayText) || ORIGIN_FALLBACK_LABEL[origin];
  // Legacy rows (no origin). A slash command stores its engineered goal in
  // `text`. Rows written without a displayText (older clients, or a client
  // that omitted the label) must still not leak it: show the command name.
  return m.displayText || cmdLabel || raw;
}

function toClientThreadMessage(m, viewerUserId = null) {
  const meta = {};
  const src = (m && m.meta) || {};
  for (const k of CLIENT_META_KEYS) {
    if (src[k] !== undefined && src[k] !== null) meta[k] = src[k];
  }
  if (m.kind === 'user' && USER_ORIGINS.includes(src.origin)) meta.origin = src.origin;
  // QA R9 5: an older command row has no stored instruction; it is read from
  // the goal it stored (no data migration). Its scope stays unknown.
  if (m.kind === 'user' && meta.instruction === undefined && (src.origin === 'command' || src.commandName)) {
    const derived = legacyInstruction(m.text);
    if (derived) meta.instruction = derived;
  }
  let text = '';
  if (m.kind === 'user') text = clientUserText(m, src);
  else if (m.kind === 'assistant') text = m.text || '';
  const author = src.userId != null ? String(src.userId) : null;
  return {
    seq: m.seq,
    kind: m.kind,
    text,
    displayText: m.kind === 'user' ? text : '',
    meta,
    mine: !!(viewerUserId && author && author === String(viewerUserId)),
    createdAt: m.createdAt,
  };
}

// ─── QA B108/B09 (R5): stored rows as the writer and the model read them ──

/**
 * The pre-round-4 inline-edit fallback posted its engineered prompt to
 * /ai/chat with no label (frontend 9db113e4^ SupaEditor.tsx:3534-3548), one of
 * exactly five shapes, then the selection. Inline edits no longer write to the
 * thread at all, but old threads still hold these prompts and the bare
 * rewrites they got back. p9 review S4: matched only as the whole template at
 * the start of the row, and only on rows written before the cutoff, so a
 * writer's own message that quotes the phrase is never taken for one.
 * [template, action in plain words (null: the writer's own instruction)].
 */
const LEGACY_INLINE_TEMPLATES = [
  [/^Rewrite the following text while preserving its meaning\. Return ONLY the rewritten text, no explanation:\n\n/, 'rewrite'],
  [/^Expand the following text with more detail and depth\. Return ONLY the expanded text, no explanation:\n\n/, 'expand'],
  [/^Make the following text shorter and more concise while keeping key information\. Return ONLY the shortened text, no explanation:\n\n/, 'shorten'],
  [/^Rewrite the following text for better readability at a grade 8 level\. Use simpler words and shorter sentences\. Return ONLY the rewritten text, no explanation:\n\n/, 'improve readability'],
  [/^Apply this instruction to the following text: ([\s\S]{1,2000}?)\n\nReturn ONLY the edited text, no explanation:\n\n/, null],
];
// 9db113e4 reached production on 24 Nov 2026 (about 16:00 UTC). A tab still
// on the old bundle could post the old fallback for a while after, hence the
// margin. Rows with no createdAt are never taken for legacy prompts.
const LEGACY_INLINE_CUTOFF_MS = Date.parse('2026-11-25T00:00:00Z');

/** A legacy inline-edit prompt row: its action and the selection, or null. */
function legacyInlinePrompt(m) {
  if (!m || m.kind !== 'user' || ((m.meta && m.meta.channel) || 'chat') !== 'chat' || shortLabel(m.displayText)) return null;
  const at = m.createdAt ? new Date(m.createdAt).getTime() : NaN;
  if (!Number.isFinite(at) || at >= LEGACY_INLINE_CUTOFF_MS) return null;
  const text = m.text || '';
  for (const [re, action] of LEGACY_INLINE_TEMPLATES) {
    const hit = re.exec(text);
    if (hit) return { action: action || hit[1].trim(), selection: text.slice(hit[0].length) };
  }
  return null;
}

const REVERTED_MARK_RE = /\s*\(this run was stopped and its changes were reverted\)\s*$/;
const INTERRUPTED_MARK_RE = /\s*\(response interrupted before completion\)\s*$/;

/** A command reply stored before replies were factual: the line built from its own facts. */
function legacyCommandReply(m, command) {
  const meta = m.meta || {};
  const raw = m.text || '';
  const reverted = REVERTED_MARK_RE.test(raw);
  const body = raw.replace(REVERTED_MARK_RE, '').replace(INTERRUPTED_MARK_RE, '');
  return commandRunReply({
    docWrites: meta.docWrites,
    stopReason: meta.stopReason,
    refusalRule: meta.refusalRule,
    interrupted: INTERRUPTED_MARK_RE.test(raw.replace(REVERTED_MARK_RE, '')),
    reverted,
    // p9 review M3: the block-lock /humanize closing line main's engine wrote
    // ("Rewrote 12 of 15 passages… Run the command again…") is engine facts.
    // Only for /humanize (p9 verify V3): another command's "Nothing was
    // changed. I fixed two commas…" is the model's narration.
    closingSummary: command === 'humanize' && ENGINE_COMMAND_LINE_RE.test(body.trim()) ? body : '',
  }, body);
}

/**
 * Thread rows as they are SHOWN (history, data export) and REPLAYED (engine
 * seed, compaction input). Rows written today are already right; this is for
 * the rows older code wrote:
 *  - a slash command's reply stored as the model's narration ("I was unable
 *    to add the last question because old_string and new_string were too
 *    similar.") over edits that landed, told a reload and the next run that
 *    the edit failed. Such a reply (no meta.commandName on it, its prompt row
 *    names the command) gets the factual line the run would store today;
 *  - any other agent-run reply shows the engine's tool names in plain words
 *    ("I can now call the plan proposal.");
 *  - a reply whose run was stopped and reverted is marked meta.reverted, so
 *    the history never words it as a free refusal;
 *  - a legacy inline-edit prompt and the reply it got are left out, or, with
 *    keepLegacyInline (the data export: every stored row stays), shown as
 *    "Inline edit (action): <the writer's selection>".
 * Chat replies are untouched: the writer read them as they streamed. Pure;
 * the rows passed in are never mutated.
 */
function presentThreadRows(rows, { keepLegacyInline = false } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const commandOfRun = new Map();
  const hiddenRuns = new Set();
  for (const m of list) {
    const meta = (m && m.meta) || {};
    if (!m || m.kind !== 'user' || !meta.runId) continue;
    if (meta.channel === 'agent' && typeof meta.commandName === 'string' && meta.commandName.trim()) {
      commandOfRun.set(meta.runId, meta.commandName.trim());
    }
    if (!keepLegacyInline && legacyInlinePrompt(m)) hiddenRuns.add(meta.runId);
  }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m) continue;
    const meta = m.meta || {};
    const inline = m.kind === 'user' ? legacyInlinePrompt(m) : null;
    if (inline && keepLegacyInline) {
      out.push({ ...m, text: `Inline edit (${inline.action}): ${inline.selection}` });
      continue;
    }
    if (inline) {
      // Its reply goes with it: by run id, or the next row for rows that
      // predate run ids.
      const next = list[i + 1];
      if (!meta.runId && next && next.kind === 'assistant' && !(next.meta && next.meta.runId)) i++;
      continue;
    }
    if (m.kind !== 'assistant') { out.push(m); continue; }
    if (meta.runId && hiddenRuns.has(meta.runId)) continue;
    if (meta.channel !== 'agent') { out.push(m); continue; }
    const ownCommand = typeof meta.commandName === 'string' && meta.commandName.trim();
    const text = !ownCommand && meta.runId && commandOfRun.has(meta.runId)
      ? legacyCommandReply(m, commandOfRun.get(meta.runId).replace(/^\//, ''))
      : (withoutEngineVocabulary(m.text || '') || runSummaryLine(meta.docWrites, meta.stopReason));
    const reverted = !meta.reverted && REVERTED_MARK_RE.test(m.text || '');
    if (text === m.text && !reverted) { out.push(m); continue; }
    out.push({ ...m, text, ...(reverted ? { meta: { ...meta, reverted: true } } : {}) });
  }
  return out;
}

/**
 * Read a page of the active thread's messages for the history view.
 * Newest-first pagination (page 0 = most recent), each page returned in
 * ascending seq order ready to render. READ path — throws propagate to the
 * route handler (it has its own error envelope).
 */
async function getThreadHistory(contentId, { page = 0, pageSize = 50, viewerUserId = null } = {}) {
  const thread = await AiThread.findOne(
    { contentId, status: 'active', ownerUserId: null },
    null,
    // Deterministic under any legacy duplicate actives: newest wins (matches
    // getOrCreateActiveThread's sort).
    { lean: true, sort: { createdAt: -1 } },
  );
  if (!thread) return { thread: null, messages: [], hasMore: false };

  const size = Math.min(Math.max(1, pageSize), 100);
  const messages = await AiThreadMessage.find({ threadId: thread._id })
    .sort({ seq: -1 })
    .skip(page * size)
    .limit(size + 1)
    .lean();
  const hasMore = messages.length > size;
  if (hasMore) messages.pop();
  messages.reverse(); // ascending for the renderer

  const turnsUsed = Math.max(0, Number(thread.turnsUsed) || 0);
  return {
    thread: {
      id: thread._id,
      title: thread.title,
      messageCount: thread.messageCount,
      lastMessageAt: thread.lastMessageAt,
      // Phase 7: the conversation's turn budget, so a Continue affordance can
      // name the cost BEFORE the click rather than after the spend.
      turnsUsed,
      turnBudget: THREAD_TURN_BUDGET,
      turnsRemaining: Math.max(0, THREAD_TURN_BUDGET - turnsUsed),
    },
    // Client DTO only — never the stored row (see toClientThreadMessage),
    // and rows as presentThreadRows reads them (B108).
    messages: presentThreadRows(messages).map((m) => toClientThreadMessage(m, viewerUserId)),
    hasMore,
  };
}

/**
 * Archive the active thread and start a fresh one ("New conversation").
 * Fixes the resurrect bug: the FE's New-chat previously cleared component
 * state only, so history reloaded on refresh.
 *
 * Returns the new thread, `{ disabled: true }` when the flag is off (the
 * controller maps it to a clean 409 "not enabled"), or null on a real error
 * (controller 500s). A create that loses to a concurrent getOrCreate insert
 * (unique active index) adopts the winner's fresh thread — same end state.
 */
async function startNewThread(content, userId) {
  if (!(await isFlagLive('aiThreads'))) return { disabled: true };
  try {
    // P4 review: an EMPTY active thread already IS a new conversation —
    // no-op idempotently instead of minting an archived empty row per click
    // (button mashing / client retries were unbounded picker spam until the
    // Phase-5 prune).
    const current = await AiThread.findOne(
      { contentId: content._id, status: 'active', ownerUserId: null },
      null,
      { lean: true, sort: { createdAt: -1 } },
    );
    if (current && current.messageCount === 0) return current;

    await AiThread.updateMany(
      { contentId: content._id, status: 'active', ownerUserId: null },
      { $set: { status: 'archived', archivedAt: new Date() } },
    );
    try {
      return await AiThread.create({
        workspaceId: content.workspaceId,
        contentId: content._id,
        ownerUserId: null,
      });
    } catch (err) {
      if (err && (err.code === 11000 || err.codeName === 'DuplicateKey')) {
        // A concurrent run's getOrCreate won the fresh-thread insert between
        // our archive and create — its empty thread IS the new conversation.
        return await AiThread.findOne(
          { contentId: content._id, status: 'active', ownerUserId: null },
          null,
          { lean: true, sort: { createdAt: -1 } },
        );
      }
      throw err;
    }
  } catch (err) {
    console.error('[threads] startNewThread failed:', err.message);
    return null;
  }
}

// ─── Phase 2: replay shaping ─────────────────────────────────────────────

// Compaction trigger — env-tunable so the live smoke can force a compaction
// without generating 24k real tokens. Declared HERE rather than with the rest
// of the Phase-3 constants because the replay budget below derives from it, and
// a `const` cannot be read above its declaration.
const COMPACT_TRIGGER_TOKENS = parseInt(process.env.THREAD_COMPACT_TRIGGER_TOKENS, 10) || 24000;

// Replay budget: the shaped history sent to the engine stays under this many
// estimated tokens (walked backward from the newest message). Compaction
// (Phase 3) keeps real threads well below it; this is the hard stop.
//
// DERIVED from the compaction trigger, not a second copy of the same number.
// The two are coupled: compaction is what keeps a thread's unsummarized tail
// under the trigger, and the replay budget is what carries that tail to the
// engine. Both were literal 24000s — but only ONE was env-tunable, so raising
// THREAD_COMPACT_TRIGGER_TOKENS would let threads grow past a replay budget
// that stayed put, and the shaper would silently drop the oldest turns it
// walked past. Silent history loss, from tuning one knob.
//
// Kept as `>=` rather than `===`: the trigger is a threshold that compaction
// crosses before acting, so the tail can briefly exceed it.
const REPLAY_TOKEN_BUDGET = COMPACT_TRIGGER_TOKENS;
// How many raw rows we even consider (pre-compaction threads could be huge;
// the token budget re-caps inside this window anyway).
const REPLAY_MAX_ROWS = 200;

// QA R6 N7: what the replayed summary is (see shapeThreadForReplay). Added at
// replay, so it covers every stored summary. QA R8 N7: one written before the
// R6 summary prompt lists "unresolved questions", hence the middle clause.
const SUMMARY_BACKGROUND_NOTE = '[This summary is background. The requests and questions in it were already handled, '
  + 'also where it calls one unresolved, open or pending, and what it says '
  + 'about the article or the plan describes them at that time, not now. Reply to the newest message.]';

// The editor appends the words the writer typed with a command to the command's
// goal after this marker (suparank commands/commandGoal.ts buildCommandGoal;
// the engine reads the same marker).
const INSTRUCTION_MARK = '\n\nUser instruction: ';

/** The writer's own words typed with a command, or ''. */
function commandInstruction(text) {
  const s = typeof text === 'string' ? text : '';
  const at = s.lastIndexOf(INSTRUCTION_MARK);
  return at < 0 ? '' : s.slice(at + INSTRUCTION_MARK.length).trim();
}

/**
 * What a stored row says when it is replayed to the model as history (the
 * engine seed and the compaction input).
 *
 * QA R8 N7: a row the writer typed is replayed as typed. A run started by a
 * slash command or a button stores its engineered goal in `text` (the whole
 * /facts or /meta-description prompt), and replaying that put the prompt back
 * in front of the model as a fresh instruction from the writer on every later
 * run: in a 40-row thread, 13 of the 20 user turns and 34 KB of their 37 KB
 * were old command prompts, next to a 54-byte question. Such a row is replayed
 * as what the writer did: the label the history shows (clientUserText) and the
 * words they typed with it, never the prompt.
 */
// Brand Voice round 3 (C1): an assistant row whose change the writer undid
// (meta.runState, POST /ai/run-state or a version restore) is replayed as a
// note, never as its text: a fresh session that read the undone rewrite or
// section copied it back word for word ("Reused") or planned around it
// ("Blocked"). A partly undone change keeps its text after the note: some of
// it is still in the article. Parenthetical reported speech (CAVEAT-1).
const UNDONE_REPLY_NOTE = '(the writer undid this change: it is not in the article now. Its text is left out on purpose. '
  + 'Do not make this change again, and do not reuse its wording, unless the writer asks for it again.)';
const PARTLY_UNDONE_REPLY_NOTE = '(the writer undid part of this change: the article as it is now shows what was kept. '
  + 'Do not redo the undone part unless the writer asks for it again.)';
const NOT_APPLIED_REPLY_NOTE = '(this change never reached the article: the edits were not applied.)';
// A run the writer stopped and reverted, or whose edits never reached the
// editor (meta.reverted): not in the article, so not replayed as written.
const REVERTED_REPLY_NOTE = '(this run was stopped and its changes were reverted, or never reached the article: they are not in the article now. '
  + 'Its text is left out on purpose. Do not make these changes again unless the writer asks for them again.)';

function replayText(m) {
  const meta = m.meta || {};
  const channel = meta.channel || '';
  if (m.kind === 'assistant') {
    if (meta.runState === 'undone') return UNDONE_REPLY_NOTE;
    if (meta.runState === 'partly_undone') return `${PARTLY_UNDONE_REPLY_NOTE}\n\n${m.text}`;
    if (meta.reverted === true && meta.runState !== 'applied') return REVERTED_REPLY_NOTE;
    // Round 2 trace: a stopped-and-reverted run whose change came back (the
    // editor reported it applied) replays without its "reverted" marker.
    if (meta.reverted === true && meta.runState === 'applied') return (m.text || '').replace(REVERTED_MARK_RE, '');
    // A run that wrote edits the article never received (a save that
    // failed) must not read as a change that landed.
    if (meta.runState === 'not_applied' && Number(meta.docWrites) > 0) return `${NOT_APPLIED_REPLY_NOTE}\n\n${m.text}`;
  }
  if (channel === 'steer') {
    // Review fidelity CAVEAT-2: a steer the engine provably DROPPED must not
    // replay as if it was followed — the model would claim compliance with an
    // instruction that never reached it. Label it honestly; never exclude it
    // (it is real user input the history panel shows).
    return meta.applied === false
      ? `[Mid-run steering note — the run ended before this was applied] ${m.text}`
      : `[Mid-run steering note] ${m.text}`;
  }
  if (channel === 'clarify') return `[Answer to the AI's question] ${m.text}`;
  // plan-confirm rows already start "[Plan decision]"
  if (m.kind !== 'user' || channel === 'plan-confirm' || meta.origin === 'typed') return m.text;
  const shown = clientUserText(m, meta);
  if (shown === m.text) return m.text; // a row from before origins that the writer typed
  const label = shown.startsWith('/') ? `[Ran the ${shown} command]` : `[${shown}]`;
  const said = commandInstruction(m.text);
  return said ? `${label} ${said}` : label;
}

/**
 * Shape durable thread rows into a wire-safe [{role, content}] history for
 * the engine seed (Phase 2, plan §5 — ALL SEVEN RULES ARE LOAD-BEARING).
 * Pure function; unit-test target #1.
 *
 * `messages`: ascending rows { seq, kind, text, meta }. `compaction`: the
 * latest kind:'compaction' row or null. Rows AFTER the compaction only.
 *
 * Rules: (2) each row as replayText words it: the writer's own words in full
 * (never the capped displayText), a command or button run as what was asked,
 * never its prompt; (3) compaction renders as a
 * leading user/assistant pair; (4) consecutive same-role rows coalesce with
 * \n\n (Anthropic-routed models 400 on consecutive same-role — the engine
 * itself guards this, query.go:1146); (5) must start with user; (6) must end
 * with assistant — a dangling trailing user (crashed/failed run, D6) is
 * sealed with a synthetic assistant note; (7) token budget walked backward.
 */
function shapeThreadForReplay(messages, { compaction = null, forceTruncatedNote = false } = {}) {
  // Rule 7: budget walk, newest-first, reserving room for the compaction pair.
  let budget = REPLAY_TOKEN_BUDGET;
  if (compaction) budget -= estimateTokens(compaction.text) + 16;
  const tail = [];
  let truncated = forceTruncatedNote; // caller saw the DB window itself clip
  const source = (messages || []).slice(-REPLAY_MAX_ROWS);
  for (let i = source.length - 1; i >= 0; i--) {
    const m = source[i];
    if (!m || (m.kind !== 'user' && m.kind !== 'assistant') || !m.text || !String(m.text).trim()) continue;
    // Rule 2. The budget counts what is replayed, not the stored prompt.
    const content = replayText(m);
    const cost = estimateTokens(content);
    if (budget - cost < 0 && tail.length > 0) {
      truncated = true;
      console.warn(`[threads] replay truncated at ${tail.length} rows (token budget)`);
      break;
    }
    budget -= cost;
    tail.unshift({ role: m.kind === 'user' ? 'user' : 'assistant', content });
  }

  // Rule 4: coalesce same-role runs.
  const out = [];
  for (const { role, content } of tail) {
    if (out.length && out[out.length - 1].role === role) {
      out[out.length - 1].content += `\n\n${content}`;
    } else {
      out.push({ role, content });
    }
  }

  // Rule 5: must start with user. Integration review BUG-1(b): with a
  // compaction leading, a leading assistant row is a KEEP-BOUNDARY artifact
  // (the boundary landed mid-pair) — a real reply the panel shows. Dropping
  // it deleted it from memory; instead it merges into the compaction pair's
  // assistant message below. Without a compaction, a leading assistant can
  // only be a budget-cut artifact — dropped as before.
  let leadingAssistant = null;
  if (compaction && out.length && out[0].role === 'assistant') {
    leadingAssistant = out.shift();
  }
  while (out.length && out[0].role !== 'user') out.shift();

  // Rule 6: must end with assistant. A dangling trailing user message is a
  // crashed/failed run (D6 appends no assistant row on errors) — seal it so
  // the next prompt's user message doesn't create consecutive-user roles.
  if (out.length && out[out.length - 1].role === 'user') {
    // Parenthetical reported speech (CAVEAT-1) — assistant-role synthetics
    // must not model an imitable register.
    out.push({ role: 'assistant', content: '(that request was interrupted before completion)' });
  }

  // Review fidelity CAVEAT-3 + integration BUG-2: a cut must be VISIBLE to
  // the model — the user sees the full history in the panel; a model that
  // confidently denies a turn happened is the worst memory bug. Post-P3 the
  // hole can sit BETWEEN the summarized portion and the tail (budget/window
  // cut of kept rows the summary does NOT cover), so the note fires with or
  // without a compaction — wording covers both. Alternation-safe (prepended
  // into the first user message, BEFORE the pair leads).
  const NOTE = '[Note: some earlier messages in this conversation are not shown here.]';
  let noteCarried = false;
  if (truncated && out.length && out[0].role === 'user') {
    out[0].content = `${NOTE}\n\n${out[0].content}`;
    noteCarried = true;
  }

  // Rule 3: compaction leads as a user/assistant pair (keeps alternation).
  // A rescued keep-boundary assistant reply (BUG-1(b)) rides in the pair's
  // assistant slot so it stays in memory without breaking alternation. A
  // truncation note that found no user tail message to ride (assistant-only
  // tail — mock-test review B4c) rides the pair's user slot instead.
  if (compaction) {
    const ack = leadingAssistant
      ? `Understood — continuing from that context.\n\n${leadingAssistant.content}`
      : 'Understood — continuing from that context.';
    // QA R6 N7: the summary leads the replay as a user turn, so a request it
    // records read as one still waiting ("/plan" carried out a Round 5
    // instruction) and a fact about the article read as its current state
    // ("This article has 5 H2 headings" when it had 8). It is background.
    const summaryContent = truncated && !noteCarried
      ? `[Summary of the earlier conversation]\n${compaction.text}\n\n${SUMMARY_BACKGROUND_NOTE}\n\n${NOTE}`
      : `[Summary of the earlier conversation]\n${compaction.text}\n\n${SUMMARY_BACKGROUND_NOTE}`;
    out.unshift(
      { role: 'user', content: summaryContent },
      { role: 'assistant', content: ack },
    );
  }

  return out;
}

/**
 * Build the seed payload for a content's active thread: shaped messages plus
 * the identity the seeding invariant tracks ({threadId, lastSeq}).
 *
 * Returns null when there is nothing to seed (flag off, no thread, empty
 * thread) — callers skip the engine call entirely. READ path: throws
 * propagate to setupSession, whose seed task decides fatality.
 *
 * In-flight-turn exclusion is BY ORDERING: both run handlers append the
 * current turn's user message AFTER setupSession completes, so a read here
 * never contains it. (A concurrent OTHER run's just-appended user row can
 * appear — the shaper's rule-6 seal keeps the history valid; rare + benign.)
 */
async function getReplayPayload(contentId) {
  if (!(await isFlagLive('aiThreads'))) return null;
  const thread = await AiThread.findOne(
    { contentId, status: 'active', ownerUserId: null },
    null,
    { lean: true, sort: { createdAt: -1 } },
  );
  if (!thread || thread.messageCount === 0) return null;

  // Review BUG-3 fetch contract (P3-corrected): the summary is the newest
  // kind:'compaction' ROW; the verbatim window is everything the summary does
  // NOT cover — seq > meta.coversThroughSeq. NOT seq > compaction.seq: the
  // keep-last-8 verbatim rows are appended BEFORE the compaction row (their
  // seqs sit between coversThroughSeq and the row's own seq) and a row-seq
  // window would silently drop them from replay. The shaper's kind filter
  // discards the compaction row itself (and any older ones) from the window.
  // thread.lastCompactionSeq remains TRIGGER bookkeeping only.
  const compaction = await AiThreadMessage.findOne(
    { threadId: thread._id, kind: 'compaction' },
    null,
    { lean: true, sort: { seq: -1 } },
  );
  const coveredThrough = compaction
    ? (Number.isFinite(compaction.meta?.coversThroughSeq) ? compaction.meta.coversThroughSeq : compaction.seq)
    : -1;

  const rows = await AiThreadMessage.find({
    threadId: thread._id,
    seq: { $gt: coveredThrough },
  })
    .sort({ seq: -1 })
    .limit(REPLAY_MAX_ROWS)
    .lean();
  rows.reverse();

  // Lifecycle review CAVEAT-2: a full DB window means rows older than the
  // window were clipped with NO budget signal — surface the note anyway.
  // B108: replayed as presentThreadRows reads them, so an old command reply
  // never tells the next run that edits which landed had failed.
  const shaped = shapeThreadForReplay(presentThreadRows(rows), { compaction, forceTruncatedNote: rows.length === REPLAY_MAX_ROWS });
  if (!shaped.length) return null;

  // lastSeq = the max row seq this payload ACTUALLY covers (review BUG-2's
  // marker source — never a counter high-water mark).
  const lastSeq = rows.length ? rows[rows.length - 1].seq : (compaction ? compaction.seq : -1);
  return { threadId: thread._id.toString(), lastSeq, messages: shaped };
}

/**
 * Cheap identity read for the seeding invariant: the active thread's id and
 * its seq high-water mark (messageCount - 1).
 *
 * Returns null ONLY when there is genuinely nothing to seed (flag off, no
 * active thread, empty thread). A Mongo READ FAILURE THROWS — the seed task
 * is fatal by contract, and a swallowed stamp error would let the run proceed
 * as a silent amnesiac (the worst failure mode this phase exists to prevent;
 * P2 review). Flag-service failures fail-closed to "off" inside isFlagLive,
 * which is consistent: with the flag layer down, capture is off too, so the
 * thread isn't advancing either.
 */
async function getActiveThreadStamp(contentId) {
  if (!(await isFlagLive('aiThreads'))) return null;
  const thread = await AiThread.findOne(
    { contentId, status: 'active', ownerUserId: null },
    { messageCount: 1 },
    { lean: true, sort: { createdAt: -1 } },
  );
  if (!thread || !thread.messageCount) return null;
  return { threadId: thread._id.toString(), lastSeq: thread.messageCount - 1 };
}

/**
 * Phase 2 tenancy fallback (design review GAP-6): has `sessionId` served this
 * content recently, per the DURABLE record? The in-memory contentSessionMap
 * dies with the process, which used to make post-restart catch-up reads
 * (engine-content) 409 even though the session lives on in engine SQLite.
 * Bounded to 24h — stale sessions are engine-evicted long before that.
 * Fail-closed (false) on any error.
 */
async function sessionSeenForContent(contentId, sessionId) {
  if (!sessionId) return false;
  try {
    const threads = await AiThread.find({ contentId }).select('_id').lean();
    if (!threads.length) return false;
    const hit = await AiThreadMessage.exists({
      threadId: { $in: threads.map((t) => t._id) },
      'meta.sessionId': sessionId,
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });
    return !!hit;
  } catch (err) {
    console.error('[threads] sessionSeenForContent failed:', err.message);
    return false;
  }
}

// ─── Phase 3: compaction ─────────────────────────────────────────────────

// COMPACT_TRIGGER_TOKENS is declared with the replay budget above — the two are
// coupled and must not drift (see the note there).
const COMPACT_TRIGGER_MSGS = parseInt(process.env.THREAD_COMPACT_TRIGGER_MSGS, 10) || 60;
const COMPACT_KEEP_LAST = parseInt(process.env.THREAD_COMPACT_KEEP_LAST, 10) || 8;
// Below this many compactable rows a summary buys nothing.
const COMPACT_MIN_ROWS = 4;
// P3 review BUG-2: the span sent to the summarizer is TOKEN-BUDGETED. Without
// this, a thread that grew far past the trigger (engine down for days,
// repeated rejections) ships an ever-growing span that eventually exceeds the
// engine's byte cap → 400 → retried IDENTICALLY forever = compaction
// permanently wedged. Budgeted passes compact the OLDEST slice first; the
// previousSummary chain makes multi-pass catch-up natural (each pass's
// coversThroughSeq advances the window).
const COMPACT_SPAN_MAX_TOKENS = parseInt(process.env.THREAD_COMPACT_SPAN_MAX_TOKENS, 10) || 20000;

// One compaction per thread at a time (a detached trigger racing the next
// run's trigger would double-summarize the same span).
const compactionInFlight = new Set();

/** COGS for a compact call — SUCCESS OR REJECTED (a rejected length-truncated
 *  call still burned ~24k real input tokens; P3 review caveat). */
function recordCompactCogs(thread, result, rows, failed) {
  if (!result?.usage?.model) return;
  costLedger.recordForWorkspace({
    action: 'threadCompact',
    model: result.usage.model,
    tokensIn: result.usage.input_tokens || 0,
    tokensOut: result.usage.output_tokens || 0,
    workspaceId: thread.workspaceId,
    metadata: { threadId: thread._id.toString(), rows, ...(failed ? { failed: true } : {}) },
  });
}

/**
 * Compact the content's active thread when it has grown past the trigger:
 * summarize everything after the previous compaction EXCEPT the newest
 * COMPACT_KEEP_LAST rows (kept verbatim), append the summary as a
 * kind:'compaction' row carrying meta.coversThroughSeq (THE replay-window
 * contract — P2 review BUG-3), and update the thread's trigger bookkeeping.
 *
 * FIRE-AND-FORGET by contract: called detached after run convergence, never
 * throws, and any failure (engine down, truncated summary rejected) simply
 * retries after a later run. COGS-only ('threadCompact') — maintenance is
 * never billed to the user.
 */
async function maybeCompactThread(content) {
  let threadIdStr = null;
  try {
    if (!(await isFlagLive('aiThreads'))) return null;
    const thread = await AiThread.findOne(
      { contentId: content._id, status: 'active', ownerUserId: null },
      null,
      { lean: true, sort: { createdAt: -1 } },
    );
    if (!thread) return null;

    const tokensSince = (thread.tokenEstimate || 0) - (thread.tokenEstimateAtCompaction || 0);
    const msgsSince = thread.messageCount - 1 - (thread.lastCompactionSeq >= 0 ? thread.lastCompactionSeq : -1);
    if (tokensSince <= COMPACT_TRIGGER_TOKENS && msgsSince <= COMPACT_TRIGGER_MSGS) return null;

    threadIdStr = thread._id.toString();
    if (compactionInFlight.has(threadIdStr)) return null;
    compactionInFlight.add(threadIdStr);

    const prev = await AiThreadMessage.findOne(
      { threadId: thread._id, kind: 'compaction' },
      null,
      { lean: true, sort: { seq: -1 } },
    );
    const coveredThrough = prev
      ? (Number.isFinite(prev.meta?.coversThroughSeq) ? prev.meta.coversThroughSeq : prev.seq)
      : -1;

    // B108: summarized as presentThreadRows reads them, like the replay.
    const candidates = presentThreadRows(await AiThreadMessage.find({
      threadId: thread._id,
      seq: { $gt: coveredThrough },
      kind: { $in: ['user', 'assistant'] },
    })
      .sort({ seq: 1 })
      .limit(400)
      .lean());

    // Keep the newest rows verbatim — recency deserves fidelity, and the
    // replay window (seq > coversThroughSeq) keeps serving them unsummarized.
    const base = candidates.slice(0, Math.max(0, candidates.length - COMPACT_KEEP_LAST));
    if (base.length < COMPACT_MIN_ROWS) return null;

    // BUG-2: budget the span — oldest-first walk until the token budget,
    // always taking at least COMPACT_MIN_ROWS (rows cap at 32KB ≈ 8k tokens,
    // so the floor is bounded). The remainder waits for the next pass.
    const toCompact = [];
    let spanTokens = 0;
    for (const m of base) {
      if (spanTokens >= COMPACT_SPAN_MAX_TOKENS && toCompact.length >= COMPACT_MIN_ROWS) break;
      toCompact.push(m);
      spanTokens += estimateTokens(m.text);
    }
    // Integration review BUG-1(a): the coverage boundary must not split a
    // user→assistant pair — a kept window that STARTS with an assistant row
    // makes that reply a replay orphan (the shaper can't lead with assistant).
    // Extend the span forward until the next kept row is a user row.
    while (toCompact.length < candidates.length && candidates[toCompact.length].kind === 'assistant') {
      const m = candidates[toCompact.length];
      toCompact.push(m);
      spanTokens += estimateTokens(m.text);
    }
    if (toCompact.length < base.length) {
      console.log(`[threads] compact span budgeted: ${toCompact.length}/${base.length} rows this pass (~${spanTokens} tokens)`);
    }

    // Mock-test review CONFIRMED-BUG: rows persisted BEFORE the trim guard
    // can be whitespace-only; unfiltered they 400 the engine's per-message
    // validation and the byte-identical doomed span retries forever —
    // compaction wedged for that thread. Filter here; coversThroughSeq still
    // advances past the blanks (they carry nothing to summarize).
    const compactRows = toCompact.filter((m) => m.text && String(m.text).trim());
    if (!compactRows.length) {
      // All-blank span (pathological legacy data): nothing to summarize and
      // nothing worth a compaction row — leave it; the shaper filters blanks
      // from replay anyway.
      return null;
    }
    const compactArgs = {
      messages: compactRows.map((m) => ({
        role: m.kind === 'user' ? 'user' : 'assistant',
        content: replayText(m),
      })),
      previousSummary: prev?.text || '',
    };
    let result = await writingEngine.compact(compactArgs);
    // BUG-3: a fact-dense span can overflow the default 1200-token summary
    // budget → honest rejection. Escalate ONCE to the engine's 2000 cap
    // within this pass instead of retrying the same doomed call next run.
    if (result && result.error && /truncated/i.test(result.error)) {
      console.warn('[threads] compact truncated at default budget — escalating maxTokens to 2000');
      recordCompactCogs(thread, result, toCompact.length, true);
      result = await writingEngine.compact({ ...compactArgs, maxTokens: 2000 });
    }
    if (!result || result.error || !result.summary) {
      // Rejected calls still burned real tokens — ledger them (review caveat).
      recordCompactCogs(thread, result, toCompact.length, true);
      console.warn('[threads] compact rejected/failed (will retry after a later run):', result?.error || 'no summary');
      return null;
    }

    const coversThroughSeq = toCompact[toCompact.length - 1].seq;
    const appended = await appendMessage(thread, {
      kind: 'compaction',
      text: result.summary,
      meta: {
        channel: 'compaction',
        coversThroughSeq,
        model: result.usage?.model || '',
        tokensIn: result.usage?.input_tokens || 0,
        tokensOut: result.usage?.output_tokens || 0,
      },
    });
    if (!appended) {
      // Archived mid-flight: summary cleanly dropped — but its tokens were
      // real; ledger them (P4 review, mirrors the rejection-path discipline).
      recordCompactCogs(thread, result, toCompact.length, true);
      return null;
    }

    // Trigger bookkeeping. FULL pass: baseline resets to the thread's CURRENT
    // cumulative estimate (fresh read — includes the summary row and racing
    // appends) so tokensSince ≈ 0. PARTIAL (budgeted) pass: keep the OLD
    // baseline — the residual span must keep the token trigger hot so the
    // backlog drains one bite per run; resetting to full would stall the next
    // pass until another 24k FRESH tokens accumulate (lifecycle review,
    // BUG-1 companion).
    const partial = toCompact.length < base.length;
    const bookkeeping = { lastCompactionSeq: appended.seq };
    if (!partial) {
      const fresh = await AiThread.findById(thread._id).select('tokenEstimate').lean();
      bookkeeping.tokenEstimateAtCompaction = fresh?.tokenEstimate || 0;
    }
    await AiThread.updateOne({ _id: thread._id }, { $set: bookkeeping });

    recordCompactCogs(thread, result, toCompact.length, false);
    console.log(`[threads] compacted thread ${threadIdStr}: ${toCompact.length} rows → summary (coversThroughSeq=${coversThroughSeq})`);
    return { coversThroughSeq, rows: toCompact.length };
  } catch (err) {
    console.error('[threads] maybeCompactThread failed (non-fatal):', err.message);
    return null;
  } finally {
    if (threadIdStr) compactionInFlight.delete(threadIdStr);
  }
}

// ─── Phase 4: thread UX ──────────────────────────────────────────────────

/**
 * List a content's conversations for the picker — active first, then
 * archived newest-first. READ path: throws propagate to the route handler.
 */
async function listThreads(contentId, { limit = 20 } = {}) {
  const threads = await AiThread.find(
    // Empty ARCHIVED threads are legacy New-conversation artifacts — noise
    // in the picker (the active one shows even when empty: it's "current").
    { contentId, ownerUserId: null, $or: [{ status: 'active' }, { messageCount: { $gt: 0 } }] },
    { title: 1, status: 1, messageCount: 1, lastMessageAt: 1, createdAt: 1 },
  )
    .sort({ status: 1, lastMessageAt: -1 }) // 'active' < 'archived' lexically ✓
    .limit(Math.min(Math.max(1, limit), 50))
    .lean();
  return threads.map((t) => ({
    id: t._id.toString(),
    title: t.title || '',
    status: t.status,
    messageCount: t.messageCount,
    lastMessageAt: t.lastMessageAt,
    createdAt: t.createdAt,
  }));
}

/**
 * Resume an archived conversation: archive the current active thread and
 * re-activate the target ("Claude Code --resume"). Content-scoped — a
 * threadId from another content 404s (returns null). NO session surgery
 * needed: the P2 seeding invariant re-seeds the next run automatically
 * because the marker's threadId no longer matches the active thread.
 *
 * Returns the activated thread, { disabled: true } (flag off), or null
 * (not found / error). The unique active index makes archive→activate safe:
 * after the archive updateMany there is no active row to collide with; a
 * concurrent getOrCreate's fresh insert could win the slot first — the
 * E11000 on our activate updateOne is caught and surfaced as a retryable
 * failure rather than a half-state.
 */
async function activateThread(content, threadId) {
  if (!(await isFlagLive('aiThreads'))) return { disabled: true };
  let prevActiveId = null;
  try {
    const target = await AiThread.findOne(
      { _id: threadId, contentId: content._id, ownerUserId: null },
      null,
      { lean: true },
    );
    if (!target) return null; // genuine miss (foreign/unknown id) → 404
    if (target.status === 'active') return target; // already the active one

    // P4 review BUG-1: archive→activate is NOT atomic — in the zero-active
    // window a concurrent getOrCreateActiveThread (chat run start, a
    // convergence re-resolve, side-channels) can upsert a fresh active row,
    // and our activate then E11000s against the unique active index. The old
    // code's blanket catch returned null → a lying 404 with the user's thread
    // STRANDED archived and an empty upstart active. Now: bounded retry that
    // re-archives the upstart each round (its own append re-resolves onto the
    // target once active), and on terminal failure the ORIGINAL active is
    // best-effort restored so the user is never stranded.
    const prevActive = await AiThread.findOne(
      { contentId: content._id, status: 'active', ownerUserId: null },
      { _id: 1 },
      { lean: true, sort: { createdAt: -1 } },
    );
    prevActiveId = prevActive ? prevActive._id : null;

    for (let attempt = 0; attempt < 3; attempt++) {
      await AiThread.updateMany(
        { contentId: content._id, status: 'active', ownerUserId: null },
        { $set: { status: 'archived', archivedAt: new Date() } },
      );
      try {
        return await AiThread.findOneAndUpdate(
          { _id: target._id },
          { $set: { status: 'active', archivedAt: null } },
          { new: true, lean: true },
        );
      } catch (err) {
        if (!(err && (err.code === 11000 || err.codeName === 'DuplicateKey'))) throw err;
        // Upstart active appeared in the window — loop re-archives it.
      }
    }
    // Terminal (pathological contention): restore the original conversation.
    if (prevActiveId) {
      try {
        await AiThread.updateMany(
          { contentId: content._id, status: 'active', ownerUserId: null },
          { $set: { status: 'archived', archivedAt: new Date() } },
        );
        await AiThread.updateOne({ _id: prevActiveId }, { $set: { status: 'active', archivedAt: null } });
      } catch { /* best effort */ }
    }
    return { error: true }; // P4 review BUG-3: failures are NOT 404s
  } catch (err) {
    console.error('[threads] activateThread failed:', err.message);
    return { error: true };
  }
}

/**
 * Rename a conversation. Returns the updated lean doc, `null` for a genuine
 * miss (foreign/unknown id), or `{ disabled: true }` when the flag is off.
 *
 * SAFE BY CONSTRUCTION with respect to the seeding invariant: the marker is
 * `{ threadId, seq }`, and `title` appears nowhere in `getActiveThreadStamp`,
 * `getReplayPayload`, the replay payload, or `maybeBumpSeededMarker`. The title
 * is never sent to the engine at all, so a rename cannot desync a warm session.
 * `threadReplay.test.js` pins this so it stays true.
 *
 * Two things this deliberately does NOT rely on:
 *
 *  1. **Schema validation.** `title`'s `maxlength: 120` is enforced by
 *     `AiThread.create` only — Mongoose does not run validators on update
 *     operators. Passing `runValidators` would work but silently changes
 *     failure from "clamped" to "thrown"; clamping here matches what the
 *     auto-title path already does (`safeSlice(..., 120)` at the title gate).
 *  2. **The caller trimming.** An all-whitespace title is rejected rather than
 *     stored, because a stored empty title re-arms the auto-titler (its gate is
 *     `!updated.title`) and the next user message would silently rename the
 *     conversation again — a rename that undoes itself one turn later.
 */
async function renameThread(content, threadId, rawTitle) {
  if (!(await isFlagLive('aiThreads'))) return { disabled: true };
  const title = safeSlice(String(rawTitle ?? '').trim(), MAX_TITLE);
  if (!title) return { invalid: true };
  try {
    // Scoped by contentId like activateThread — a threadId alone must never be
    // enough to touch another document's conversation.
    return await AiThread.findOneAndUpdate(
      { _id: threadId, contentId: content._id, ownerUserId: null },
      { $set: { title } },
      { new: true, lean: true },
    );
  } catch (err) {
    console.error('[threads] renameThread failed:', err.message);
    return { error: true };
  }
}

/**
 * Charge turns to a conversation WITHOUT filing a message.
 *
 * `appendMessage` folds a run's turns in as a side effect of persisting its
 * reply, which covers the normal case — but a run can spend turns and persist
 * nothing. The reply is only written `if (finalText)`, and finalText is empty
 * when the model narrated nothing, or when the Phase-6 suppression drops a
 * truncated run's mid-work narration. The run-summary fallback that would
 * otherwise fill the gap requires `streamCompleted`, so it does not fire on an
 * explicit stop.
 *
 * Net effect without this: a stopped run contributes ZERO to the budget no
 * matter how much work it did — and run-then-stop-then-repeat is precisely the
 * loop the ceiling exists to bound. A spend ceiling that under-counts the spend
 * is worse than none, because it reads as protection.
 *
 * Returns the number charged, or null when there was nothing to charge.
 */
async function recordTurns(thread, turns) {
  if (!thread) return null; // flag off / no conversation — nothing to charge
  const n = Number.isFinite(Number(turns)) ? Math.max(0, Math.floor(Number(turns))) : 0;
  if (n <= 0) return null;
  try {
    await AiThread.updateOne({ _id: thread._id, status: 'active' }, { $inc: { turnsUsed: n } });
    return n;
  } catch (err) {
    // Budget accounting must never break a run that already happened.
    console.error('[threads] recordTurns failed:', err.message);
    return null;
  }
}

/**
 * Conversations Phase 7: the per-conversation turn ceiling.
 *
 * Deliberately generous — roughly three full plan-mode runs (50 turns each).
 * This is not a usage cap on conversations; a user can always start a new one.
 * It exists to bound REPEATED CONTINUATION of a single run, which is the only
 * place in the product where one click can spend without limit.
 *
 * Env-tunable like the compaction thresholds, so it can be raised without a
 * deploy if real conversations turn out to run longer.
 */
const THREAD_TURN_BUDGET = envPositiveInt('THREAD_TURN_BUDGET', 150);

/**
 * How much of a conversation's turn budget is left.
 *
 * Reads the ACTIVE thread — the budget belongs to the conversation the user is
 * in. Returns null when threads are off or there is no conversation yet, which
 * callers must treat as "no ceiling known", never as "exhausted": failing closed
 * here would block runs on a flag-off deployment.
 */
async function getConversationBudget(contentId) {
  if (!(await isFlagLive('aiThreads'))) return null;
  try {
    const thread = await AiThread.findOne(
      { contentId, status: 'active', ownerUserId: null },
      { turnsUsed: 1 },
      { lean: true, sort: { createdAt: -1 } },
    );
    if (!thread) return null;
    const used = Math.max(0, Number(thread.turnsUsed) || 0);
    return {
      used,
      limit: THREAD_TURN_BUDGET,
      remaining: Math.max(0, THREAD_TURN_BUDGET - used),
      exhausted: used >= THREAD_TURN_BUDGET,
    };
  } catch (err) {
    // Same reasoning as the null cases: a Mongo hiccup must not become a wall.
    console.error('[threads] getConversationBudget failed:', err.message);
    return null;
  }
}

/**
 * Conversations Phase 5: delete a conversation for good.
 *
 * HARD delete, not a soft status (§4 #2). A `status: 'deleted'` would have needed
 * four separate edits to behave: `listThreads`' `$or` filter would still show the
 * row, `pruneArchivedThreads` only reaps `'archived'` so deleted rows would live
 * forever, `exportService` dumps every thread regardless of status, and the enum
 * itself. Hard delete matches the four existing bulk-delete sites instead.
 *
 * CHILDREN FIRST, and the ordering is not stylistic. `AiThreadMessage` is keyed
 * only by `threadId` — it carries no workspace or content field — so a parent
 * deleted before its children orphans them permanently and unreachably, with no
 * query that can ever find them again. If the message delete fails we abort and
 * leave the thread intact: a thread with its messages is recoverable, messages
 * without their thread are not.
 *
 * Returns the deleted counts, `null` for a genuine miss (foreign/unknown id),
 * `{ disabled: true }` when the flag is off, or `{ error: true }` on failure.
 *
 * DOES NOT decide what becomes active. Deleting the active conversation
 * deliberately leaves ZERO actives; `getOrCreateActiveThread` mints a fresh
 * empty one on the next run (§4 #3). That is also why the caller MUST evict the
 * engine session — an empty thread means `taskSeed` skips its replacing seed, so
 * eviction is the only thing that makes the AI forget (see forgetSession).
 */
async function deleteThread(content, threadId) {
  if (!(await isFlagLive('aiThreads'))) return { disabled: true };
  try {
    // Scoped by contentId like activateThread/renameThread — a threadId alone
    // must never reach another document's conversation.
    const target = await AiThread.findOne(
      { _id: threadId, contentId: content._id, ownerUserId: null },
      { _id: 1, status: 1 },
      { lean: true },
    );
    if (!target) return null;
    const dm = await AiThreadMessage.deleteMany({ threadId: target._id });
    const dt = await AiThread.deleteOne({ _id: target._id });
    return { messages: dm.deletedCount, threads: dt.deletedCount, wasActive: target.status === 'active' };
  } catch (err) {
    console.error('[threads] deleteThread failed:', err.message);
    return { error: true };
  }
}

// ─── Phase 5: retention ──────────────────────────────────────────────────

// P5 review: clamp to >= 1. `0 || 90` silently meant 90 (fine), but a
// NEGATIVE retention put the cutoff in the future — next run would delete
// every archived thread regardless of age — and a negative cap flowed into
// .limit() as "no limit".
function envPositiveInt(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}
const THREAD_ARCHIVE_RETENTION_DAYS = envPositiveInt('THREAD_ARCHIVE_RETENTION_DAYS', 90);
// Per-run cap so a huge backlog drains over nights instead of one giant pass
// (mirrors the Phase-18C purge discipline).
const THREAD_PRUNE_MAX_PER_RUN = envPositiveInt('THREAD_PRUNE_MAX_PER_RUN', 500);

/**
 * Nightly prune of ARCHIVED threads past retention (D4). Children-first —
 * deliberately NOT a TTL index (a TTL delete on the thread cannot cascade to
 * its messages; Phase-1 review). Self-gates on the aiThreads flag like the
 * Phase-18C purge gates on dataErasure. Returns counts for the cron log.
 */
async function pruneArchivedThreads() {
  if (!(await isFlagLive('aiThreads'))) return { due: 0, threads: 0, messages: 0 };
  const cutoff = new Date(Date.now() - THREAD_ARCHIVE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  // P5 review: oldest-first so a sustained backlog drains FIFO under the cap
  // — natural order let arbitrary rows outlive retention indefinitely.
  // Served by the { status, archivedAt } index on AiThread.
  const due = await AiThread.find(
    { status: 'archived', archivedAt: { $ne: null, $lt: cutoff } },
    { _id: 1 },
  )
    .sort({ archivedAt: 1 })
    .limit(THREAD_PRUNE_MAX_PER_RUN)
    .lean();
  if (!due.length) return { due: 0, threads: 0, messages: 0 };
  const ids = due.map((t) => t._id);
  const dm = await AiThreadMessage.deleteMany({ threadId: { $in: ids } });
  const dt = await AiThread.deleteMany({ _id: { $in: ids } });
  return { due: due.length, threads: dt.deletedCount, messages: dm.deletedCount };
}

module.exports = {
  // For tests: how one stored row is replayed to the AI.
  _replayText: replayText,
  getOrCreateActiveThread,
  appendMessage,
  markSteersApplied,
  markRunUnsaved,
  updateRunEnd,
  setRunState,
  markRunsUndoneSince,
  setUserRowScope,
  getThreadHistory,
  toClientThreadMessage,
  presentThreadRows,
  resolveUserOrigin,
  USER_ORIGINS,
  startNewThread,
  estimateTokens,
  shapeThreadForReplay,
  getReplayPayload,
  getActiveThreadStamp,
  sessionSeenForContent,
  maybeCompactThread,
  listThreads,
  activateThread,
  renameThread,
  deleteThread,
  getConversationBudget,
  recordTurns,
  pruneArchivedThreads,
};
