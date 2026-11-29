const mongoose = require('mongoose');

/**
 * AiRun: the durable record of one /ai/agent run (QA Nov 2026: B74, B86).
 *
 * The in-process registry (aiController.activeAgentRuns) dies with the process
 * and is invisible to other instances, and AgentUsageLog is written only at
 * stream end. This row exists from run start, so:
 *   - a Stop that cannot reach the live registry entry is stored here and the
 *     run's handler honours it (stopRequestedAt, polled while streaming);
 *   - the editor can say how the run ended (outcome) and the charge follows it
 *     (holdState / holdTxId: the reservation is kept pending until the outcome
 *     arrives or the hold times out);
 *   - the "AI finished a run while you were away" banner can skip a run that
 *     was stopped, discarded or already applied.
 *
 * Written through services/aiRunLedger only.
 */
const aiRunSchema = new mongoose.Schema(
  {
    runId: { type: String, required: true, unique: true },
    contentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Content', required: true, index: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },
    userId: { type: String, default: '' },
    sessionId: { type: String, default: '' },
    mode: { type: String, default: '' },
    billingClass: { type: String, default: '' },
    // True when the editor holds this run's edits until the stream ends
    // (slash commands) AND declared it will report the outcome.
    reviewRun: { type: Boolean, default: false },
    status: { type: String, enum: ['running', 'ended'], default: 'running' },
    endedAt: { type: Date, default: null },
    aborted: { type: Boolean, default: false },
    // Durable stop request (any instance may write it; the run's handler reads it).
    stopRequestedAt: { type: Date, default: null },
    stopDiscard: { type: Boolean, default: false },
    userStopped: { type: Boolean, default: false },
    // Credit hold. 'held' = the reservation is still pending and waits for the
    // outcome; 'closed' = it was settled (by an outcome or by the timeout).
    holdState: { type: String, enum: ['', 'held', 'closed'], default: '' },
    holdTxId: { type: String, default: '' },
    holdFull: { type: Number, default: 0 },
    holdFee: { type: Number, default: 0 },
    // QA R9 4 (G2): a run whose editor reads the run's last message from the
    // server (runEndAck) is held with fee 0. Past the daily cap on reduced
    // settlements, or once its edits were saved, it costs this small fee
    // (inlineAction) instead of the full class price. null for other holds.
    holdCapFee: { type: Number, default: null },
    holdUntil: { type: Date, default: null },
    settledCredits: { type: Number, default: null },
    settledBy: { type: String, default: '' },
    // How the run ended for the writer. '' until the editor reports it.
    outcome: { type: String, enum: ['', 'applied', 'discarded', 'stopped', 'save_failed'], default: '' },
    outcomeAt: { type: Date, default: null },
    // Review: this run settled below its class price because the writer did not
    // receive the edits. Counted per user per rolling day (aiRunLedger cap).
    reduced: { type: Boolean, default: false },
    reducedAt: { type: Date, default: null },
    // The owner's save of a changed body landed after the run ended: the edits
    // arrived, so a later 'discarded' cannot reduce the charge.
    ownerSavedAt: { type: Date, default: null },
    // Why a not-delivered run still settled in full: 'daily_limit' | 'save_landed'
    // (or 'recovery_refund' for a hold refunded after a restart). QA R9 4:
    // 'daily_limit_fee' | 'save_landed_fee' when it settled at holdCapFee.
    settleNote: { type: String, default: '' },
  },
  { timestamps: true }
);

aiRunSchema.index({ contentId: 1, sessionId: 1, createdAt: -1 });
aiRunSchema.index({ userId: 1, reduced: 1, reducedAt: -1 });
aiRunSchema.index({ holdState: 1, holdUntil: 1 });
// Run records are short-lived bookkeeping; AgentUsageLog keeps the analytics.
aiRunSchema.index({ createdAt: 1 }, { expireAfterSeconds: 14 * 24 * 60 * 60, name: 'createdAt_ttl_14d' });

module.exports = mongoose.model('AiRun', aiRunSchema);
