const mongoose = require('mongoose');

/**
 * AiThreadMessage — one append-only conversation event (Phase 1 of
 * CONVERSATION-THREADS-PLAN.md).
 *
 * D3: `text` is the FULL text (the engineered goal the model actually saw for
 * user turns; the accumulated assistant reply for assistant turns) — it is the
 * Phase-2 replay source. `displayText` is what the FE bubble shows (e.g.
 * "/auto-optimize" while `text` holds the ~150-word engineered goal) — never
 * replayed, purely presentational. '' → render `text`.
 *
 * kind 'compaction' (Phase 3) holds an LLM summary of all messages with
 * seq ≤ its thread's lastCompactionSeq.
 *
 * meta.channel distinguishes how a user message arrived: 'chat' | 'agent' |
 * 'steer' | 'clarify' | 'plan-confirm'. Side-channel messages (steer/clarify/
 * plan-confirm) are user inputs delivered MID-run — persisting them is what
 * keeps a replayed conversation coherent (the assistant visibly reacts to
 * them). meta.applied (steers only): false at queue time, flipped true when
 * the run's SSE tap sees steering_applied — a queued-but-never-applied steer
 * stays false so replay/history can label it honestly.
 */
const aiThreadMessageSchema = new mongoose.Schema(
  {
    threadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiThread',
      required: true,
    },
    seq: { type: Number, required: true },
    kind: {
      type: String,
      enum: ['user', 'assistant', 'compaction'],
      required: true,
    },
    // 32KB cap — a full engineered goal or accumulated reply fits comfortably;
    // anything bigger is truncated by threadService before write.
    text: { type: String, required: true, maxlength: 32768 },
    displayText: { type: String, default: '', maxlength: 200 },
    meta: {
      // Backend-minted crypto.randomUUID() per run — CORRELATION id tying a
      // run's user/assistant/side-channel rows together (no engine-side run
      // identifier exists). Not a dedup key — appends fire once per request.
      runId: { type: String, default: '' },
      // Engine session that served this turn. Phase 2 uses it as the
      // Mongo-backed tenancy fallback for post-restart catch-up reads.
      sessionId: { type: String, default: '' },
      userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      channel: { type: String, default: '' },
      commandName: { type: String, default: '' },
      model: { type: String, default: '' },
      tokensIn: { type: Number, default: 0 },
      tokensOut: { type: Number, default: 0 },
      docWrites: { type: Number, default: 0 },
      stopReason: { type: String, default: '' },
      turns: { type: Number, default: 0 },
      applied: { type: Boolean, default: undefined },
      // Command assistant rows only (QA B125): the rule of the run's last
      // refused edit, a stable engine category ("not_cited", "size", ...) the
      // history words like the live chat. Declared because the strict schema
      // drops undeclared meta keys.
      refusalRule: { type: String, default: undefined },
      // Agent assistant rows (p9 review S3): the run was stopped and its
      // changes reverted or discarded. Such a run may have been charged the
      // small edit fee, so the history never words it as a free refusal.
      reverted: { type: Boolean, default: undefined },
      // Agent assistant rows (p9 verify V5): the engine's net verdict. False
      // when the run's edits cancelled out (docWrites stays above 0), so the
      // history does not claim "edits applied" under "Nothing was changed".
      documentChanged: { type: Boolean, default: undefined },
      // Agent assistant rows (Brand Voice round 4, M9): the engine put the
      // article back because the run's new text still broke the voice. The
      // history shows the row's line alone, never a refusal chip.
      voiceReverted: { type: Boolean, default: undefined },
      // Agent and chat assistant rows (p9 follow-up, integration N4): the
      // credits the run was settled at when the row was written. Absent while
      // a held run waits for its outcome, and on older rows: the history then
      // never says "you were not charged".
      charged: { type: Number, default: undefined },
      // Agent and chat assistant rows (p9 last round, Y1): the run counted one
      // of the writer's articles ('free' = the Free plan's lifetime articles,
      // 'monthly'). The history then never says "not charged" alone.
      articleUsed: { type: String, enum: ['free', 'monthly'], default: undefined },
      // Agent assistant rows (p9 last round, Y5): the writer stopped this typed
      // run. Its text is reported speech for the model; the history builds the
      // writer's line from this ('kept' | 'plan' | 'nothing') and the keys above.
      stopped: { type: String, enum: ['kept', 'plan', 'nothing'], default: undefined },
      // Agent assistant rows of a typed run (QA R12, C2): the run ended with
      // the engine's own closing line (an article run), which is the row's
      // text. The history then shows no command sentence under it.
      closing: { type: Boolean, default: undefined },
      // User rows (QA B43): where the row came from (threadService
      // USER_ORIGINS). Written since B43 but dropped by this strict schema
      // until it was declared, so stored rows always took the legacy rule.
      origin: { type: String, default: undefined },
      // Command user rows (QA R9 5, N26): the words the writer typed with the
      // command, and the part of the article it ran on, so the bubble shows
      // "/humanize · Pricing" with the instruction under it after a reload.
      // Absent on older rows (the history then derives the instruction from
      // the stored goal, and shows no scope). scopeBlockId (a picked section's
      // heading block) is never returned to the client.
      instruction: { type: String, maxlength: 2000, default: undefined },
      scopeKind: { type: String, enum: ['whole', 'section', 'selection'], default: undefined },
      scopeLabel: { type: String, maxlength: 160, default: undefined },
      scopeBlockId: { type: String, maxlength: 200, default: undefined },
      // Command assistant rows of a runEndAck editor (QA R9 4): the run's last
      // message as the chat showed it (the row's text is the same message
      // joined), in parts, so a later change (outcome report, held charge
      // settled) rebuilds it. state: done | partial | failed | stopped |
      // not_applied (services/runEnd.js RUN_END_STATES).
      runEnd: {
        type: new mongoose.Schema({
          state: { type: String, enum: ['done', 'partial', 'failed', 'stopped', 'not_applied'] },
          asked: { type: String, maxlength: 200, default: '' },
          result: { type: String, maxlength: 4000, default: '' },
          reason: { type: String, maxlength: 600, default: '' },
          charge: { type: String, maxlength: 600, default: '' },
          next: { type: String, maxlength: 300, default: '' },
          stopReason: { type: String, maxlength: 40, default: '' },
        }, { _id: false }),
        default: undefined,
      },
      // Assistant rows (QA R9 4): what became of the run's edits in the
      // article, kept up to date after the stream (outcome report, Undo,
      // version restore), so a reload shows the state the chat showed.
      runState: { type: String, enum: ['pending', 'applied', 'undone', 'partly_undone', 'not_applied'], default: undefined },
      // kind:'compaction' rows only (P3): the max seq this summary covers —
      // THE replay-window contract (getReplayPayload fetches seq > this).
      coversThroughSeq: { type: Number, default: undefined },
    },
  },
  { timestamps: true }
);

// The one structural invariant: seq is unique per thread. The atomic $inc
// allocator makes collisions impossible in normal operation; this index is
// the safety net that turns any future allocator bug into a loud E11000
// instead of a silently-forked conversation.
aiThreadMessageSchema.index({ threadId: 1, seq: 1 }, { unique: true });

module.exports = mongoose.model('AiThreadMessage', aiThreadMessageSchema);
