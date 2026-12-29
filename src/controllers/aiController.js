const crypto = require('crypto');
const Content = require('../models/Content');
const Workspace = require('../models/Workspace');
const Avatar = require('../models/Avatar');
const CreditTransaction = require('../models/CreditTransaction');
const Plan = require('../models/Plan');
const { isDraftComplete, countWords: countArticleWords } = require('../services/conformance');
const AgentUsageLog = require('../models/AgentUsageLog');
const GenerationSnapshot = require('../models/GenerationSnapshot');
const { blocksToMarkdown } = require('../services/blocksToMarkdown');
const { benchmarkToContentBrief, buildAvailableLinks, buildAllowlistUrls } = require('../services/benchmarkToContentBrief');
const { buildResearchOutlineMd, buildSeoTargetsMd, buildContentAuditMd } = require('../services/contextFileGenerators');
const { mapEditsToPatches } = require('../services/mapEditsToPatches');
const writingEngine = require('../services/writingEngine');
const { toGoPlan } = require('../services/planSerializer');
const imageStorage = require('../services/imageStorage');
const creditService = require('../services/creditService');
const { resolveCredits, INLINE_EDIT_PRICE_KEY, inlineEditCredits } = require('../config/creditRules');
const { inlineReplyProblem, repeatsOnlySurroundings, REPEAT_ONLY_ERROR } = require('../services/inlineEditValidation');
const { classifyAgentRun, isPlanArticleWrite, resolveAgentRun, commandDeliverable, commandWordsChanged, engineAgentParams, isDraftRun, engineSessionMode, TYPED_ARTICLE_KINDS, typedRunNeedsKind, TYPED_STUB_WORDS, typedStubNeedsGate } = require('../config/agentBilling');
// Brand Voice QA (Dec 2026): the voice every editor AI path is given (C1/C2)
// and the brief-vs-voice conflict check (C7).
const sessionVoice = require('../services/sessionVoice');
// Brand Voice round 3 (UX 7.2): the voice and writer the ARTICLE chose, else
// the workspace's voice in use (activeBrandVoice: a voice steers the editor's
// AI only once someone chose it; an untouched, auto-created "Default" reads as
// off).
const contentVoice = require('../services/contentVoice');
// QA R9 8: plans only for new articles (services/planClosure.js).
const planClosure = require('../services/planClosure');
const { hasArticleBody } = require('../services/articleBody');
const commandScope = require('../services/commandScope'); // QA R9 5
const { computeSettlement, deliveredInFullOf } = require('../services/billing/computeSettlement');
const aiRunLedger = require('../services/aiRunLedger');
const aiRunLock = require('../services/aiRunLock');
const { conflictBody } = require('../services/contentRevision');
const { onClientGone } = require('../utils/clientGone');
const { claimArticleSlot, checkPendingRoom } = require('../services/articleQuotaService');
const { resolveOrgId } = require('../middleware/creditGate');
const systemSettings = require('../services/systemSettingsService');
const UsageTracker = require('../models/UsageTracker');
const UserUsageTracker = require('../models/UserUsageTracker');
const costLedger = require('../services/costLedgerService');
const tierService = require('../services/tierService');
const freeBundle = require('../services/freeBundle');
const threadService = require('../services/threadService');
const { storedCommandReply, withoutEngineVocabulary, runSummaryLine, stoppedRunSummary, unsavedRunLine, TRUNCATED_STOPS, KEPT_EDITS_STOPS } = require('../services/commandRunReply');
const clientPresenter = require('../services/clientPresenter');
const runEndService = require('../services/runEnd'); // QA R9 4: a command run's one last message
const { sanitizeReviewList, storedReviewList, carryReviewChecks, reviewListStoreUpdate, sanitizeDocHash, sanitizeVoiceSignature } = require('../services/reviewList');
const { tierToPreset } = require('../config/modelPreset');

/**
 * Resolve the tier model preset for a request (Phase 4). Free → "budget"
 * (writing-engine drops to flash-lite via the X-Model-Preset header); paid → ""
 * (base models). Best-effort — any failure yields "" (base), never blocks the call.
 */
async function resolvePreset(req) {
  const orgId = req?.creditContext?.orgId || null;
  if (!orgId) return '';
  try {
    const tier = (await tierService.getOrgTierConfig(orgId))?.tier || '';
    return tierToPreset(tier);
  } catch { return ''; }
}

// Default writing-engine models per SSE source, used only when the engine's
// usage event does not tag the serving model. Chat uses the `writer` role,
// agent uses the `agent` role — both default to gemini-3.5-flash-lite in
// models.json since 2026-12 (gemini-2.5-flash was retired by OpenRouter).
// Phase 4 (tier-aware presets) will make the engine always tag the real model.
const WRITING_ENGINE_DEFAULT_MODEL = 'google/gemini-3.5-flash-lite';
// Only used when the engine's image_usage event reports images but no model
// name (older engine build). The engine normally reports the model it resolved
// from models.json, so the ledger prices what actually ran instead of drifting
// from a hardcoded id here.
const IMAGE_MODEL_FALLBACK = 'google/gemini-2.5-flash-image';
// The engine tools that can mint an image and therefore need somewhere durable
// to put it. Mirrors the engine's own whitelistHasImageTool.
const IMAGE_TOOLS = ['ImageGenTool', 'ImageSearchTool'];

// ─── Session reuse map ───────────────────────────────────────
// Maps contentId → { sessionId, lastUsed } for conversation memory.
// When reuseSession is true, we reuse the engine session so the AI
// keeps its conversation history (like Claude Code).
const contentSessionMap = new Map();
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

// Max lifetime for an in-flight agent-run registry entry (W4-b/c). A run that
// never reaches its handler's deletion (a hang inside the awaited settle/
// commit, or a stream that never terminates) would otherwise leak the entry
// forever — making run-status lie "active" and stop-revert a silent no-op.
// Generous vs the engine's ~58-turn / token-budget ceilings so it never
// evicts a genuinely-live run.
const AGENT_RUN_TTL_MS = 30 * 60 * 1000;

// Concurrent AGENT runs ONE USER may hold across all their documents. The
// shadow guard is per document, so without this a single user could hold an
// unbounded number of simultaneous runs — each an engine session, an image
// budget and a credit hold. Three is comfortably above real use (a person
// works on one document at a time, occasionally two).
//
// Scope, precisely: this counts activeAgentRuns, and CHAT runs never register
// there, so concurrent chat turns are bounded only by the per-IP limiter and
// the credit pre-deduct. Per-process too — with N backend replicas the real
// ceiling is 3N; a shared store is the multi-instance-safe version.
// AGENT_MAX_RUNS_PER_USER overrides it; values below 1 fall back to the
// default rather than blocking every run.
const MAX_RUNS_PER_USER = (() => {
  const n = parseInt(process.env.AGENT_MAX_RUNS_PER_USER, 10);
  return Number.isFinite(n) && n >= 1 ? n : 3;
})();

// Clean up stale sessions every 10 minutes. unref() so this housekeeping
// timer never holds the process open (tests, graceful shutdown).
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of contentSessionMap) {
    if (now - entry.lastUsed > SESSION_TTL_MS) {
      contentSessionMap.delete(key);
    }
  }
  // W4-b/c: evict stale in-flight run entries (see AGENT_RUN_TTL_MS).
  for (const [key, entry] of activeAgentRuns) {
    if (now - entry.startedAt > AGENT_RUN_TTL_MS) {
      // W4-c-2 review: a detached run that never completes would otherwise pin
      // its engine reader + response forever (run-status also lies "active").
      // ABORT it at the TTL, not just forget it — this is the hard server-side
      // ceiling. The abort unwinds the handler, which deletes its own entry;
      // delete here too in case the run already errored past its abort.
      try { entry.abort?.(); } catch { /* best effort */ }
      activeAgentRuns.delete(key);
    }
  }
}, 10 * 60 * 1000).unref();

// Record that `sessionId` is a live engine session for `contentId`. Keeps a
// BOUNDED SET of recent sessionIds per content (not just the latest) alongside
// the primary `sessionId` (used for reuse/resync) and `lastUsed` (used by the
// sweep). The set lets the resume tenancy check accept a still-paused session
// even after a concurrent setupSession (a second tab, image-gen, or a
// non-reusing chat/agent run) mints a newer session for the SAME content —
// otherwise answering the paused session would spuriously 409.
function rememberSession(contentId, sessionId) {
  const existing = contentSessionMap.get(contentId);
  const sessionIds = existing?.sessionIds || new Set();
  sessionIds.add(sessionId);
  // Bound growth defensively; the whole entry is evicted by the TTL sweep.
  while (sessionIds.size > 32) {
    sessionIds.delete(sessionIds.values().next().value);
  }
  contentSessionMap.set(contentId, { sessionId, lastUsed: Date.now(), sessionIds });
}

// Threads Phase 2: register a ONE-SHOT session (chat turns) in the tenancy
// set WITHOUT replacing the primary. Pre-fix, every chat turn's fresh session
// became the primary via rememberSession — silently truncating the freeform
// agent's warm-session memory chain (Phase-1 review finding). With no
// existing entry there is nothing to protect, so the session becomes the
// primary normally.
function rememberSessionSecondary(contentId, sessionId) {
  const existing = contentSessionMap.get(contentId);
  if (!existing || !(existing.sessionIds instanceof Set)) {
    rememberSession(contentId, sessionId);
    return;
  }
  existing.sessionIds.add(sessionId);
  while (existing.sessionIds.size > 32) {
    existing.sessionIds.delete(existing.sessionIds.values().next().value);
  }
  existing.lastUsed = Date.now();
}

/**
 * Conversations Phase 4 — MAKE FORGETTING REAL.
 *
 * Drop this content's warm engine session so the next run mints a fresh one.
 *
 * THE PROBLEM. The engine has no `deleteSession`; the only way to displace a
 * session's conversation is a REPLACING seed (`POST /session/{id}/messages`,
 * which is a full `DELETE FROM messages` + re-insert). But `taskSeed` skips
 * seeding entirely when the active thread is empty or gone —
 * `getActiveThreadStamp` returns null and it returns early. So removing a
 * conversation from Mongo does NOT remove it from the warm engine session: the
 * next freeform run reuses that session and answers from a conversation the
 * user just deleted.
 *
 * THE FIX, and why eviction is enough. Deleting the map entry means
 * `setupSession` finds nothing to reuse, calls `createSession`, and
 * `rememberSession` installs a REPLACEMENT entry with no `pushHashes`. The skip
 * guard reads hashes only when `entry.sessionId === sessionId`, so a fresh
 * session can never inherit the old one's hashes — document, brief, context
 * files, brand voice and mode are all re-pushed. The orphaned engine session
 * holds the old conversation but is now unreachable, and ages out on the
 * engine's own 1-hour idle TTL.
 *
 * Costs one full setup (~6-8 engine round trips) on the next run. That is the
 * price of the guarantee, and it is paid once per destructive thread action.
 *
 * WHAT THIS DOES NOT DO. The engine's SQLite retains `messages` for
 * ENGINE_DB_RETENTION_DAYS (default 14) regardless. A Mongo delete is not a
 * full erasure, and any UI that implies otherwise is overclaiming.
 *
 * Also drops the `sessionIds` tenancy set, so a catch-up for a detached run on
 * the OLD session will fail its tenancy check. Both callers 409 while a run is
 * in flight, so that window requires a run that finished, went un-caught-up,
 * and was then followed by a destructive action.
 */
function forgetSession(contentId) {
  contentSessionMap.delete(contentId);
}

/**
 * Brand Voice round 3 (C1): "The AI doesn't know about Undo: undone changes
 * come back, or block later requests." The warm engine session keeps its own
 * history WITH the edit calls (the full new text of every edit), and an Undo
 * in the editor never reached it: the next run re-inserted an undone section
 * word for word, reused an undone rewrite, and refused an add as a duplicate
 * of what it remembered.
 *
 * An Undo reported by the editor (POST /ai/run-state undone | partly_undone,
 * or a version restore that undid runs) now marks this article's warm session
 * as stale. The next freeform run does not reuse it: it starts a fresh session
 * planned from the current document and seeded from the durable thread, where
 * the undone run's reply is replayed as a note that its change was undone,
 * without its text (threadService.replayText). The entry itself stays, so a
 * detached run still streaming on the old session keeps its tenancy
 * (sessionIds); rememberSession replaces the stale entry with the fresh one.
 */
function forgetUndoneRuns(content, why) {
  const contentId = content && content._id ? content._id.toString() : '';
  const entry = contentId ? contentSessionMap.get(contentId) : null;
  if (!entry) return false;
  entry.memoryStale = true;
  console.log(`[threads] ${why}: the next run on content ${content.contentNumber} starts a fresh AI session from the conversation`);
  return true;
}

// Resume tenancy: is `sessionId` one of the recent sessions bound to THIS
// content? Rejects an arbitrary / other-content engine sessionId while
// tolerating concurrent same-content session creation.
function sessionBoundToContent(contentId, sessionId) {
  const bound = contentSessionMap.get(contentId);
  return !!bound && bound.sessionIds instanceof Set && bound.sessionIds.has(sessionId);
}

/**
 * Build a lightweight tap that scans SSE bytes for `usage` events and
 * accumulates input/output token counts across the stream. Go emits one
 * usage event per agent turn with per-turn counts (see query.go:497-503),
 * so we sum them. The tap is *read-only* — the raw bytes still go to
 * `res.write` unchanged; we just observe them in flight.
 */
// TRUNCATED_STOPS (the stop reasons of a run cut off by a ceiling) lives in
// services/commandRunReply.js with its rationale: the stored-row rules there
// read it too.

const EMPTY_CHUNK = Buffer.alloc(0);
// Review: bound on the bytes of one unterminated line the tap will hold. The
// largest real event is a full-document document_diff (hundreds of KB). A line
// past this bound is forwarded as it stands and not parsed (see addChunk).
const TAP_HELD_LINE_MAX = 8 * 1024 * 1024;

// opts.articleMode: the article's own mode. A chat turn on an article in
// execute mode runs with the engine in chat mode (QA R6 N1: engineSessionMode),
// and the engine announces that mode in its `mode_transition` event; the
// editor reads that event as the article's mode, so it is re-worded to it.
// opts.holdsEdits: the run holds its edits until the end (QA R6 F, undelivered held edits).
// opts.absorbErrors (QA R9 4): a command run whose editor reads the run's last
// message from the server (runEndAck). The engine's error events (other than a
// truncation, whose chip carries Continue, and busy) are counted but not
// forwarded: the run_end event says what happened, so the editor never stops
// reading the run at an error and drops what it did.
function makeUsageTap({ articleMode, holdsEdits = false, absorbErrors = false } = {}) {
  // Wave 0 (§4c-3): the tap is created at request entry, so this is the run's
  // start time — persisted on AgentUsageLog, whose row is otherwise created at
  // stream end (createdAt ≈ completedAt, duration lost).
  const startedAt = new Date();
  // Bytes of a trailing line that has not ended yet. Held (not forwarded) until
  // its newline arrives, so an engine `error` event can be re-worded before any
  // of it reaches the browser. Kept as bytes: a chunk may end inside a
  // multi-byte character, and a newline byte never does.
  // Review: a list of chunks (joined once, when the newline arrives) so a large
  // event that arrives in many small chunks is not re-copied on every chunk.
  let heldParts = [];
  let heldBytes = 0;
  // True while the rest of an over-long line (TAP_HELD_LINE_MAX) is passing
  // through unparsed, up to its newline.
  let passingLongLine = false;
  let inputTokens = 0;
  let outputTokens = 0;
  // SPEC M7: OpenRouter's own charge per turn (usage.cost on the engine's
  // usage event). Booked only when EVERY turn of the run reported one, so a
  // run is never half list-price, half real cost.
  let usageEvents = 0;
  let usageCostEvents = 0;
  let usageCostUsd = 0;
  // QA B04: the LARGEST single-turn input, alongside the sum. Each loop turn
  // re-sends the prompt, tools and document, so the sum grows with the turn
  // count rather than with the message — pricing chat on it pushed almost
  // every reply past the 8K line. The sum stays for analytics/COGS.
  let maxTurnInputTokens = 0;
  let model = '';
  let docWrites = 0;
  // QA R6 (set F item 2): the stream carried an error the editor stops at.
  let editorStopsAtError = false;
  // Brand Voice round 4 (M9): the engine put the article back as it was
  // before the run (its new text still broke the voice after the repair).
  let voiceReverted = false;
  // Brand Voice round 4 (M6): what the model said after its last tool call
  // (turns joined by a blank line), and whether it called a tool at all.
  let textAfterTool = '';
  let sawToolStart = false;
  let closingPruned = false;
  // W4-c prerequisite: capture the run's terminal metadata from the complete
  // event so the run record (AgentUsageLog) can persist stopReason — the
  // future catch-up UI needs to tell a finished run from a died one.
  let stopReason = '';
  // Threads Phase 1: accumulate the run's ASSISTANT TEXT across the whole
  // stream. `complete.fullText` is last-turn-only (the engine's accumulator
  // resets per turn), and the engine's message list is unusable as a capture
  // source (compacted mid-run, no run markers, wiped by sequential runs) —
  // the tap is the canonical capture point. Chat streams `text_delta`;
  // freeform-agent text turns stream `agent_commentary` (same textDelta
  // payload field). tool_start marks a turn boundary → new segment.
  let segments = [];
  let currentSegment = '';
  let lastFullText = '';
  let turns = 0;
  let steeringApplied = false;
  // UX-2 Phase 2 (reload consistency): the engine's completion carries the
  // model's closing message (finalText). For COMMENTARY-mode runs (agent/
  // sequential — no text_delta ever streams) the live FE renders exactly that
  // as the reply bubble, so the thread must record the same text or a reload
  // would swap the bubble for the joined working narration. Chat runs stream
  // text_delta into the transcript live, so THEIR record stays the joined
  // deltas — sawTextDelta picks the branch.
  let completionFinalText = '';
  let completionFinalTextAny = '';
  // V8: the engine's closing message on article runs (completion.closingSummary),
  // built from facts for every stop reason; the editor shows it whatever the stop.
  let completionClosingSummary = '';
  let sawTextDelta = false;
  // Phase 3 (image COGS): images are billed PER IMAGE by the provider, so they
  // contribute no tokens and were invisible to this tap — the most expensive
  // operation the engine performs recorded $0.00. The engine emits one
  // terminal `image_usage` event per run carrying the RUN total (the
  // completion payload's count predates the post-agent pass and would
  // undercount). Read only this event, so nothing can double-count.
  let images = 0;
  let imageModel = '';
  // Pricing launch (T5): the engine's `research_usage` events (one per
  // ResearchTool call: Sonar through OpenRouter, with OpenRouter's reported
  // cost). Kept apart from `usage` so they never re-price the run's tokens;
  // persistUsage books each as its own 'research' ledger row. Capped.
  const research = [];
  // QA B81/B54 (billing precision): the engine's NET verdict for the run
  // (completion.documentChanged compares the final text with the run-start
  // text) and the last full document it streamed. docWrites counts edit
  // EVENTS, so an edit the model later undid still counted as a write. null =
  // the engine did not say (old engine, or the run ended without `complete`).
  let documentChanged = null;
  let lastDocumentContent = null;
  // Edits of a command run that the command's rules refused (the engine's
  // completion.refusedEdits). Read when the assistant row is stored.
  let refusedEdits = 0;
  let refusedReason = '';
  // QA B125: the rule of the last refused edit (completion.refusalRule), a
  // stable category the stored row words in plain language.
  let refusalRule = '';
  // QA R10 M3: link words a typed run kept unlinked (completion.unlinked).
  let unlinked = [];
  // "Review before publishing": the engine's review_list event (article runs
  // only), or the same object on complete.completion.reviewList. The event is
  // forwarded untouched like every other non-error event; this only keeps a
  // stored copy for the content item (services/reviewList). Last one wins, and
  // the dedicated event wins over the completion copy. null = the run sent none.
  let reviewListFromEvent = null;
  let reviewListFromCompletion = null;
  // QA R9 5: the scope the engine read for a scoped command (run_scope event).
  let runScopeEvent = null;
  // QA R9 4: the command run's outcome (completion.outcome), checked.
  let runOutcomeData = null;
  // Pricing launch A5: what a typed run's message asked for, as the engine
  // read it (completion.request: whole | rewrite | narrow | chat_only |
  // continue | other), or null (an older engine, or not a typed run).
  let runRequestKind = null;
  // QA R9 4 (review): the engine said how the run ended (a `complete` event).
  let completeSeen = false;
  const absorbed =(ev) => absorbErrors && ev && ev.type === 'error' && !TRUNCATED_STOPS.has(typeof ev.code === 'string' ? ev.code : '') && ev.code !== 'busy';
  // QA R9 3: a runEndAck editor applies the held edits at a kept-edits code,
  // so it is never told "nothing was applied" there (addChunk and flush alike).
  const holdsFor = (ev) => holdsEdits && !(absorbErrors && KEPT_EDITS_STOPS.has(typeof ev?.code === 'string' ? ev.code : ''));
  return {
    /**
     * Observe a chunk of engine SSE bytes and return the bytes to forward to
     * the browser. Complete lines are forwarded as the ORIGINAL bytes (deltas
     * are never re-serialised); only an engine `error` event (or a `complete`
     * carrying an error string) is replaced with clientPresenter copy. All
     * counters below read the engine's original event.
     */
    addChunk(buf) {
      const nl = buf.lastIndexOf(0x0a);
      if (nl === -1) {
        if (passingLongLine) return buf;
        heldParts.push(Buffer.from(buf));
        heldBytes += buf.length;
        if (heldBytes > TAP_HELD_LINE_MAX) {
          // Memory bound: give up on parsing this one line and let it through.
          console.warn(`[ai-stream] line over ${TAP_HELD_LINE_MAX} bytes forwarded unparsed`);
          const out = Buffer.concat(heldParts);
          heldParts = [];
          heldBytes = 0;
          passingLongLine = true;
          return out;
        }
        return EMPTY_CHUNK;
      }
      const endsOnLine = nl === buf.length - 1;
      let head = endsOnLine ? buf : buf.subarray(0, nl + 1);
      let unparsedPrefix = null;
      if (passingLongLine) {
        // The end of the over-long line: out as it is, parsing resumes after it.
        const first = head.indexOf(0x0a);
        unparsedPrefix = head.subarray(0, first + 1);
        head = head.subarray(first + 1);
        passingLongLine = false;
      }
      const whole = heldParts.length ? Buffer.concat([...heldParts, head]) : head;
      heldParts = [];
      heldBytes = 0;
      if (!endsOnLine) {
        const rest = Buffer.from(buf.subarray(nl + 1));
        heldParts.push(rest);
        heldBytes = rest.length;
      }
      const lines = whole.toString('utf8').split('\n');
      lines.pop(); // the text after the last newline: always empty here
      let rewritten = null;
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (!data || data === '[DONE]' || data[0] !== '{') continue;
        try {
          const ev = JSON.parse(data);
          if (ev && (ev.type === 'error' || (ev.type === 'complete' && typeof ev.error === 'string' && ev.error))) {
            const shown = clientPresenter.presentEngineEvent(ev, { scope: 'ai.stream', holdsEdits: holdsFor(ev) }); // QA R9 3
            if (shown !== ev) {
              if (!rewritten) rewritten = lines.slice();
              // Keep the line's own ending (CRLF streams end in \r here).
              rewritten[li] = `data: ${JSON.stringify(shown)}${line.endsWith('\r') ? '\r' : ''}`;
            }
          }
          if (absorbed(ev)) {
            if (!rewritten) rewritten = lines.slice();
            rewritten[li] = ''; // QA R9 4: counted below, said by run_end
          }
          if (ev && ev.type === 'complete' && ev.completion && ev.completion.outcome) {
            runOutcomeData = runEndService.sanitizeOutcome(ev.completion.outcome) || runOutcomeData;
          }
          if (ev && ev.type === 'complete' && ev.completion && typeof ev.completion.request === 'string') {
            runRequestKind = ev.completion.request.slice(0, 20); // A5
          }
          if (ev && ev.type === 'complete') completeSeen = true;
          if (ev && ev.type === 'mode_transition' && articleMode && ev.mode !== articleMode) {
            if (!rewritten) rewritten = lines.slice();
            rewritten[li] = `data: ${JSON.stringify({ ...ev, mode: articleMode })}${line.endsWith('\r') ? '\r' : ''}`;
          }
          if (ev && (ev.type === 'text_delta' || ev.type === 'agent_commentary') && typeof ev.textDelta === 'string') {
            currentSegment += ev.textDelta;
            textAfterTool += ev.textDelta;
            if (ev.type === 'text_delta') sawTextDelta = true;
          } else if (ev && ev.type === 'tool_start') {
            textAfterTool = '';
            sawToolStart = true;
          } else if (ev && ev.type === 'steering_applied') {
            steeringApplied = true;
          }
          if (ev && ev.type === 'complete') {
            if (typeof ev.fullText === 'string' && ev.fullText) lastFullText = ev.fullText;
            if (ev.completion && ev.completion.reviewList) {
              const fromCompletion = sanitizeReviewList(ev.completion.reviewList);
              if (fromCompletion) reviewListFromCompletion = fromCompletion;
            }
          }
          if (ev && ev.type === 'review_list') {
            const fromEvent = sanitizeReviewList(ev.reviewList);
            if (fromEvent) reviewListFromEvent = fromEvent;
          }
          if (ev && ev.type === 'run_scope') runScopeEvent = commandScope.rowScopeOf(ev.scope); // QA R9 5
          if (ev && ev.type === 'complete' && ev.completion && typeof ev.completion.documentChanged === 'boolean') {
            // Review: the engine compares against the start of ITS turn loop.
            // If one stream carries more than one `complete`, a later "no
            // change" must not erase an earlier "changed": true is sticky.
            if (documentChanged !== true) documentChanged = ev.completion.documentChanged;
          }
          if (ev && ev.type === 'document_diff') {
            // A write AFTER the completion verdict (the post-run image pass)
            // makes that verdict stale: the document did change.
            if (documentChanged === false && !voiceReverted) documentChanged = true;
            if (typeof ev.documentContent === 'string') lastDocumentContent = ev.documentContent;
          }
          if (ev && ev.type === 'complete' && ev.completion && typeof ev.completion.stopReason === 'string') {
            stopReason = ev.completion.stopReason;
            const refused = Number(ev.completion.refusedEdits);
            if (Number.isFinite(refused) && refused > refusedEdits) refusedEdits = refused;
            if (ev.completion.refusedReason === 'size') refusedReason = 'size';
            // A category name only: it is stored on the row and echoed to the
            // client, so nothing else gets through.
            if (typeof ev.completion.refusalRule === 'string' && /^[a-z_]{1,40}$/.test(ev.completion.refusalRule)) {
              refusalRule = ev.completion.refusalRule;
            }
            // QA R10 M3: plain names only, capped, for the stored reply line.
            if (Array.isArray(ev.completion.unlinked)) {
              unlinked = ev.completion.unlinked
                .filter((n) => typeof n === 'string' && n.trim() && n.length <= 120)
                .slice(0, 50)
                .map((n) => n.trim());
            }
            // UX-2: capture the closing message only from clean "done" stops —
            // mirrors the FE's display gate (on truncation/stale exits the
            // engine's finalText may be mid-work narration).
            if (ev.completion.stopReason === 'done'
                && typeof ev.completion.finalText === 'string' && ev.completion.finalText.trim()) {
              completionFinalText = ev.completion.finalText.trim();
            }
            // Brand Voice round 4 (M6): the engine's closing text on ANY stop.
            // For a typed run that changed the article it is checked: dropped
            // when the article changed after it, and pruned of work still to
            // do (finalAssistantText's typed-run rule prefers it).
            if (typeof ev.completion.finalText === 'string' && ev.completion.finalText.trim()) {
              completionFinalTextAny = ev.completion.finalText.trim();
            }
            if (typeof ev.completion.closingSummary === 'string' && ev.completion.closingSummary.trim()) {
              completionClosingSummary = ev.completion.closingSummary.trim().slice(0, 4000);
            }
          }
          // Review (capture BUG-1/BUG-4): the engine emits exactly ONE usage
          // event per successful turn, AFTER that turn's text — the only true
          // turn boundary on the wire. Sealing here (not on tool_start, which
          // fires per tool CALL and misses text→text turns around nudges/
          // steers) keeps consecutive text turns from fusing char-to-char,
          // and `turns` counts real turns, not tool invocations.
          if (ev && ev.type === 'usage' && ev.usage) {
            if (currentSegment.trim()) segments.push(currentSegment.trim());
            currentSegment = '';
            turns++;
            if (textAfterTool.trim() && !textAfterTool.endsWith('\n\n')) textAfterTool = `${textAfterTool.trim()}\n\n`;
          }
          // W4-c (review V5): the token-budget / output-limit caps emit an
          // `error` event (with a code) and break WITHOUT a `complete` event,
          // so the run record would otherwise store stopReason=''. Threads
          // P1 review (CAVEAT-5): capture ANY coded error, not just the two
          // W4 knew about — an api_error run's partial text was otherwise
          // indistinguishable from a clean reply in the thread record.
          if (ev && ev.type === 'error' && typeof ev.code === 'string' && ev.code) {
            stopReason = ev.code;
          }
          // Brand Voice round 4 (M9): the engine's error says it put the
          // article back (the document_diff before it carries the old text).
          // The run changed nothing: documentChanged false (charged 0, QA
          // B81), whatever a later `complete` says.
          if (ev && ev.type === 'error' && ev.voiceReverted === true) {
            voiceReverted = true;
            documentChanged = false;
          }
          // Round 4 trace: a run that could not finish without an error
          // (edits_failed, edits_refused) says it on its `complete`.
          if (ev && ev.type === 'complete' && ev.completion && ev.completion.voiceReverted === true) voiceReverted = true;
          if (voiceReverted && ev && ev.type === 'complete') documentChanged = false;
          // Round 4 (M6): the engine dropped every sentence of the closing
          // text (a to-do list older than the run's end): no reply is stored.
          if (ev && ev.type === 'complete' && ev.completion && ev.completion.closingPruned === true) closingPruned = true;
          // Low pass (O1): an error ending whose voice step rewrote the
          // article after the model's last words says it on the error.
          if (ev && ev.type === 'error' && ev.closingPruned === true) closingPruned = true;
          // QA R6 (set F item 2): the editor stops reading a run at an `error`
          // event that is not a truncation (EditorChatBar: isTruncationCode),
          // so a slash command's held edits are never applied after one.
          // QA R9 3: an editor without runEndAck does not know the kept-edits
          // codes either, and stops at them too.
          const errCode = ev && ev.type === 'error' && typeof ev.code === 'string' ? ev.code : '';
          if (ev && ev.type === 'error' && (!TRUNCATED_STOPS.has(errCode) || (!absorbErrors && KEPT_EDITS_STOPS.has(errCode)))) {
            editorStopsAtError = true;
          }
          // Terminal image-spend report. fullText carries the JSON payload,
          // matching how the engine ships other structured events
          // (agent_progress). Last one wins — there is exactly one per run.
          if (ev && ev.type === 'image_usage' && typeof ev.fullText === 'string') {
            try {
              const usage = JSON.parse(ev.fullText);
              // Clamped, not just coerced. `Number(x) || 0` still admits
              // Infinity (JSON.parse turns 1e999 into it) and negatives, and
              // this value is multiplied into a currency figure: one Infinity
              // row makes every $sum over that window Infinity forever, and a
              // negative would credit the org. The engine is trusted, but
              // IMAGE_BUDGET_PER_RUN is operator-settable and the clamp is free.
              const n = Number(usage.images);
              images = Number.isFinite(n) ? Math.max(0, Math.min(500, Math.round(n))) : 0;
              if (typeof usage.model === 'string') imageModel = usage.model;
            } catch { /* malformed payload — leave the count at 0 */ }
          }
          if (ev && ev.type === 'research_usage' && typeof ev.fullText === 'string' && research.length < 50) {
            try {
              const r = JSON.parse(ev.fullText);
              if (r && typeof r === 'object') research.push(r);
            } catch { /* malformed payload: no row */ }
          }
          if (ev && ev.type === 'usage' && ev.usage) {
            // Go emits snake_case (input_tokens/output_tokens) — see
            // writing-engine api.Usage json tags. Accept camelCase too for
            // resilience. (Pre-fix this read only camelCase and silently
            // captured 0 for every turn.)
            const turnIn = Number(ev.usage.input_tokens ?? ev.usage.inputTokens) || 0;
            inputTokens += turnIn;
            if (turnIn > maxTurnInputTokens) maxTurnInputTokens = turnIn;
            outputTokens += Number(ev.usage.output_tokens ?? ev.usage.outputTokens) || 0;
            usageEvents++;
            const turnCost = Number(ev.usage.cost);
            // Clamped like the token counts: it is summed into a currency figure.
            if (Number.isFinite(turnCost) && turnCost > 0 && turnCost < 100) {
              usageCostEvents++;
              usageCostUsd += turnCost;
            }
            // The engine tags the serving model on the usage event; keep the last.
            if (ev.model) model = ev.model;
          } else if (ev && ev.type === 'document_diff') {
            // Phase 6 article gate: server-observed document writes. ONLY
            // document_diff proves an APPLIED change (streaming_executor emits
            // it on successful mutations; engine.go on the image pass).
            // document_update means the doc-mutating tool ran but changed
            // NOTHING (failed EditTool old_string, step-by-step SKIP/REJECT
            // revert) — counting it charged 100 + an article slot for a
            // byte-identical doc (review MAJOR-3). 'draft' is a frontend-legacy
            // type the Go engine never emits.
            docWrites++;
          }
        } catch { /* malformed event — skip */ }
      }
      const out = rewritten ? Buffer.from(rewritten.join('\n') + '\n', 'utf8') : whole;
      return unparsedPrefix && unparsedPrefix.length ? Buffer.concat([unparsedPrefix, out]) : out;
    },
    /**
     * Stream end: the bytes of an unterminated last line, if any.
     * Review: the same egress rule as addChunk applies to this line. A whole
     * `error` event that only lacks its newline is re-worded; a cut-off event
     * that may carry engine error text cannot be re-worded, and no client can
     * parse it, so it is dropped. Anything else goes out as it is. Nothing is
     * counted from this line (unchanged: it never was).
     */
    flush() {
      if (!heldParts.length) return EMPTY_CHUNK;
      const rest = heldParts.length === 1 ? heldParts[0] : Buffer.concat(heldParts);
      heldParts = [];
      heldBytes = 0;
      const text = rest.toString('utf8');
      if (!text.startsWith('data: ')) return rest;
      const data = text.slice(6).trim();
      if (data[0] !== '{') return rest;
      let ev;
      try { ev = JSON.parse(data); } catch { ev = undefined; }
      if (ev === undefined) {
        if (!/"error"/.test(data)) return rest;
        console.warn('[ai-stream] cut-off event with error text dropped at stream end');
        return EMPTY_CHUNK;
      }
      if (absorbed(ev)) return EMPTY_CHUNK; // QA R9 4: run_end says it
      const shown = clientPresenter.presentEngineEvent(ev, { scope: 'ai.stream', holdsEdits: holdsFor(ev) }); // QA R9 3: as in addChunk
      return shown === ev ? rest : Buffer.from(`data: ${JSON.stringify(shown)}`, 'utf8');
    },
    snapshot() {
      return { inputTokens, outputTokens, maxTurnInputTokens, model, usageCostUsd: usageEvents > 0 && usageCostEvents === usageEvents ? usageCostUsd : undefined, docWrites, stopReason, images, imageModel, research: research.slice(), documentChanged, refusedEdits, refusedReason, refusalRule, unlinked, editorStopsAtError, voiceReverted };
    },
    // QA B54: the last full document the engine streamed (null when it sent none).
    lastDocumentContent() {
      return lastDocumentContent;
    },
    // QA R9 5: {scopeKind, scopeLabel} the engine reported, or null.
    runScope() {
      return runScopeEvent;
    },
    // QA R9 4: the engine's outcome of a command run, or null (older engine).
    outcome() {
      return runOutcomeData;
    },
    // Pricing launch A5: the typed run's request kind, or null.
    requestKind() {
      return runRequestKind;
    },
    // QA R9 4 (review): did the engine send a `complete` event?
    sawComplete() {
      return completeSeen;
    },
    // The run's review list in its stored shape, or null when the run sent none
    // (chat replies, commands, an old engine, a run stopped before its end).
    reviewList() {
      return reviewListFromEvent || reviewListFromCompletion;
    },
    // Threads Phase 1: the run's full assistant text (all text turns joined),
    // with the last complete.fullText as fallback ("Cancelled" is deliberately
    // NOT text the model wrote — never fall back to it when segments exist).
    // P2 fidelity review (BUG-1 defense-in-depth): consecutive IDENTICAL
    // segments collapse to one — a nudged model re-stating its answer verbatim
    // must not persist the duplicate into the thread it will be re-seeded from.
    finalAssistantText() {
      // V8: an article run's engine-built closing message is what the editor
      // shows for every stop reason (EditorChatBar completionReplyOf), so the
      // thread records the same text and a reload shows it too. Chat runs
      // (sawTextDelta) keep their full joined deltas, as below.
      if (completionClosingSummary && !sawTextDelta) return completionClosingSummary;
      // QA B09: commentary-mode text (agent and plan runs) is narration written
      // against prompts full of tool names ("I can now call ExitPlanMode."). The
      // live chat shows those names in plain words (frontend
      // withoutEngineVocabulary), so the record does too. Chat runs keep their
      // deltas untouched: the writer read every word as it streamed.
      const shown = (t) => (sawTextDelta ? t : withoutEngineVocabulary(t));
      // UX-2 Phase 2: commentary-mode runs record the closing message the
      // live bubble showed — not the joined narration (which the FE keeps
      // session-only behind the "Working" toggle). Chat runs (sawTextDelta)
      // keep the full joined deltas: their live transcript showed all of it.
      if (completionFinalText && !sawTextDelta) return shown(completionFinalText);
      // A TRUNCATED commentary run has no closing message (completionFinalText
      // is captured only on stopReason === 'done') and its trailing segments are
      // a PROMISE, not a summary: the ceiling landed mid-work, so the last thing
      // the model said is "First, I will update the Overview section", wrapped
      // in internal tool names and retry chatter. Persisting that made a reload
      // replay a wall of first-person commentary over a run that delivered
      // nothing — the live UI showed only "⚠ Turn limit reached".
      //
      // Scoped to TRUNCATED_STOPS on purpose. An earlier version of this guard
      // keyed on `stopReason !== 'done'`, which swept in nudges_exhausted and
      // stale — 42 of 48 measured runs, all of which had applied edits — and
      // replaced their genuine wrap-up text with a robotic run summary. Whether
      // the run was cut off is the question; "did it end on the happy path"
      // is not.
      //
      // Chat runs are excluded: their deltas streamed into the transcript live,
      // so the record must match what the user already read.
      if (!sawTextDelta && TRUNCATED_STOPS.has(stopReason)) return '';
      // Brand Voice round 4 (M6): a commentary run that changed the article
      // records only what the model said after its last tool call. Earlier
      // narration (run #13's to-do list "fix you/your, crucial, 10%", written
      // before the edit that fixed them) is not its reply, and the next run
      // replays this row to the model as its own words. With nothing said
      // after the last tool, the row is the run summary line (caller).
      if (!sawTextDelta && sawToolStart && docWrites > 0) {
        if (closingPruned) return '';
        if (completionFinalTextAny) return shown(completionFinalTextAny);
        const tail = textAfterTool.trim();
        return tail ? shown(tail) : '';
      }
      const all = [...segments];
      if (currentSegment.trim()) all.push(currentSegment.trim());
      const deduped = all.filter((seg, i) => i === 0 || seg !== all[i - 1]);
      const joined = deduped.join('\n\n').trim();
      if (joined) return shown(joined);
      return lastFullText === 'Cancelled' ? '' : shown(lastFullText.trim());
    },
    // p9 review M3: the engine's own closing line (completion.closingSummary),
    // '' when the run sent none. A command row prefers it to an edit count.
    closingSummary() {
      return completionClosingSummary;
    },
    steeringWasApplied() {
      return steeringApplied;
    },
    turnCount() {
      return turns;
    },
    // Wave 0 (§4c-3): exposed for persistUsage — see startedAt above.
    startedAt,
  };
}

/**
 * Store a run's review list on its content item (Content.reviewList), replacing
 * the previous one. `list` is the tap's sanitized copy; null (the run sent no
 * list) writes nothing. Best-effort: a failed write is logged, never thrown,
 * because the list already reached the open editor through the stream.
 */
async function persistReviewList(contentId, list, runId) {
  return !!(await storeReviewList(contentId, list, runId));
}

// V8: the stored copy keeps the editor's checks (Content.reviewList.checks) of
// the item ids the new list still has. One atomic write (the checks are read
// inside it), so a check saved while the run ends is kept. Returns what was
// stored, or null.
async function storeReviewList(contentId, list, runId, docHash = '', voiceSignature = '') {
  if (!contentId || !list) return null;
  try {
    const doc = await Content.findOneAndUpdate(
      { _id: contentId },
      reviewListStoreUpdate(list, { runId: runId || '', at: new Date(), docHash, voiceSignature }),
      { returnDocument: 'after', projection: { reviewList: 1 }, lean: true },
    );
    return doc ? storedReviewList(doc.reviewList) : null;
  } catch (e) {
    console.warn('[review-list] store failed (non-fatal):', e.message);
    return null;
  }
}

/**
 * QA R12: the article's plan for a Check again on a session that has none
 * (the same lookup as setupSession: proposed, then draft, then the approved
 * one). Best effort: without it the length items fall back to the brief's
 * target, as before.
 */
async function pushRecheckPlan(sessionId, content) {
  try {
    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan && content.activePlanId) plan = await Plan.findById(content.activePlanId);
    if (!plan) return;
    await writingEngine.pushPlan(sessionId, toGoPlan(plan, { articleTitle: content.title }));
  } catch (err) {
    console.warn('[review-list] plan push for check again failed (non-fatal):', err.message);
  }
}

/**
 * V8 "Check again": the review list recomputed for the saved document, with
 * no model call and no credits. The engine uses the same builders as the end
 * of an article run, and the run's research notes while its session still has
 * them. The new list replaces the stored one and keeps the checks of the ids
 * it still has. Body: optional { markdown } (the editor's current document);
 * without it the engine checks the saved blocks, pushed as inline edit does.
 */
const recheckReviewList = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    if (activeAgentRuns.has(content._id.toString())) {
      return res.status(409).json({ error: 'An AI run is in progress on this document. Check again when it ends.' });
    }
    const prev = storedReviewList(content.reviewList);
    const md = req.body && typeof req.body.markdown === 'string' && req.body.markdown.trim()
      ? req.body.markdown.slice(0, 400000) : '';
    // QA R12: the editor's hash of the document this check is for, kept with
    // the list so the editor can tell when the article has changed since.
    const docHash = sanitizeDocHash(req.body && req.body.docHash);
    // Brand Voice round 3 (M3): the voice this check runs with, as the editor
    // read it (GET /ai/voice resolved.signature), kept with the list.
    const voiceSignature = sanitizeVoiceSignature(req.body && req.body.voiceSignature);
    let raw;
    try {
      // QA R12 review: an emptied article has nothing to review. The lite
      // setup pushes no empty document, so a reused session would be checked
      // against the text it held before (and the old items kept, stamped as
      // checked against the empty article). No engine call is needed.
      if (!md && !blocksToMarkdown(content.blocks || []).trim()) {
        const emptied = await storeReviewList(content._id, { total: 0, items: [] }, prev ? prev.runId : '', docHash, voiceSignature);
        return res.json({ reviewList: emptied || { total: 0, items: [], checks: {} } });
      }
      // Brand Voice QA (Dec 2026): the review list checks the voice's words
      // too, so the session gets the voice: the writer the editor names
      // (avatarId, null for none), else the one the last run on this
      // session used.
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const avatarId = Object.prototype.hasOwnProperty.call(body, 'avatarId')
        ? body.avatarId
        : contentSessionMap.get(content._id.toString())?.voiceAvatarId;
      const { sessionId, fresh } = await setupSessionLite(content, { voice: { avatarId } });
      // QA R12 (stale review list): the lite setup pushes only the document.
      // A session made after a deploy had no brief and no plan, so the engine
      // kept every SEO item as it was ("no FAQ section" never cleared). The
      // brief now rides on the request (the engine uses it only when the
      // session has none, so a session a run set up keeps its full brief),
      // and a fresh session is given the article's plan, which the length
      // items are measured against.
      if (fresh) await pushRecheckPlan(sessionId, content);
      let brief = null;
      // briefPushed only when the brief was really built: a failure here must
      // not read as "the article has no analysis" (the engine would drop the
      // SEO items for good).
      let briefBuilt = true;
      try { brief = benchmarkToContentBrief(content); } catch (e) { briefBuilt = false; console.warn('[review-list] brief for check again failed:', e.message); }
      raw = await writingEngine.recheckReviewList(sessionId, {
        content: md, previous: prev ? prev.items : [], brief, briefPushed: briefBuilt,
      });
    } catch (err) {
      console.error('[review-list] check again failed:', err.message);
      return res.status(503).json({ error: 'Could not check the article again. Try again.', code: 'upstream_unavailable' });
    }
    const list = sanitizeReviewList(raw && raw.reviewList);
    if (!list) return res.status(503).json({ error: 'Could not check the article again. Try again.', code: 'upstream_unavailable' });
    const stored = await storeReviewList(content._id, list, prev ? prev.runId : '', docHash, voiceSignature);
    return res.json({ reviewList: stored || { ...list, checks: carryReviewChecks(prev, list) } });
  } catch (err) {
    console.error('[review-list] check again error:', err.message);
    return res.status(500).json({ error: 'Could not check the article again' });
  }
};

/**
 * Persist the accumulated usage at stream end. Best-effort: a failed write
 * must NOT block the response that already went to the user.
 */
async function persistUsage(req, content, tap, source, runMeta = {}) {
  const totals = tap.snapshot();
  // `|| images` : image calls bill per image and carry no tokens, so a run
  // whose only measurable spend was images would otherwise return here and
  // record nothing at all — the exact blind spot this phase closes.
  // Wave 0 (§4c-3): `|| aborted` — a run stopped/died before ANY tokens
  // streamed previously vanished entirely, hiding instant failures and early
  // user-stops from run-health metrics. Aborted zero-output runs now leave a
  // row (aborted=true, zeros); truly empty non-aborted snapshots still skip.
  if (totals.inputTokens === 0 && totals.outputTokens === 0 && !totals.images && !runMeta.aborted) return;

  // Wave 1 (§4c-4): persona attribution — the only way to measure whether
  // brand voices/avatars are actually used in content. avatarId is the
  // client's per-run selection; voiceId is the workspace's active voice at
  // stream end (same voice pushed at setup seconds earlier). Best-effort.
  let voiceId = null;
  try {
    // Brand Voice round 3: the voice the run used (the article's choice first).
    const { brandVoice: v } = await contentVoice.resolveBrandVoice(content);
    voiceId = v ? String(v._id) : null;
  } catch { /* attribution must never block the usage write */ }

  AgentUsageLog.create({
    workspaceId: content.workspaceId,
    contentId: content._id,
    contentType: content.contentType || '',
    mode: content.mode || 'chat',
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    source,
    // W4-c prerequisite run-record fields: what the future catch-up UI reads.
    // stopReason '' + aborted=true ⇒ the stream died/was stopped mid-run.
    sessionId: runMeta.sessionId || '',
    runId: runMeta.runId || '', // P4: unambiguous run identity (sessions are reused)
    stopReason: totals.stopReason || '',
    docWrites: totals.docWrites || 0,
    images: totals.images || 0,
    aborted: !!runMeta.aborted,
    startedAt: tap.startedAt || null, // Wave 0 (§4c-3): run duration = completedAt − startedAt
    // Wave 0 review (F5): run-health metrics read this collection — tag
    // impersonation-session runs the same way ObservationEvent rows are tagged
    // so admin "browse as" activity can be excluded from tenant metrics.
    impersonatedBy: req?.user?.impersonatedBy ? String(req.user.impersonatedBy) : null,
    voiceId, // Wave 1 (§4c-4)
    avatarId: req?.body?.avatarId ? String(req.body.avatarId) : null,
    completedAt: new Date(),
  }).catch((err) => {
    // Never throw past the SSE response — observability hygiene only.
    console.warn('[usage-tap] persist failed', err.message);
  });

  // Wave 5 Phase 7 (§9): the durable half. AgentUsageLog above TTLs at 90 days
  // and stays deliberately narrow, so the SETTINGS that produced this run —
  // which were previously handed to the engine and dropped — are written here
  // instead, with no expiry. Raw values only: whether a value equals today's
  // default is a read-time judgement, not something to freeze into the row.
  GenerationSnapshot.create({
    contentId: content._id,
    workspaceId: content.workspaceId,
    // NOT content.organizationId — the Content schema declares no such path, so
    // mongoose returns undefined for it (and strips it on write), which made
    // every snapshot's org null. Both call sites run resolveWorkspaceWithRole,
    // so the workspace is already hydrated in memory; creditContext is
    // preferred because it adds the personal-org fallback, but it is absent
    // whenever credits are disabled for the feature. Neither costs a query.
    organizationId: req?.creditContext?.orgId || req?.workspace?.organizationId || null,
    userId: req?.user?.userId || null,
    impersonatedBy: req?.user?.impersonatedBy ? String(req.user.impersonatedBy) : null,
    voiceId,
    avatarId: req?.body?.avatarId ? String(req.body.avatarId) : null,
    // Absent stays null: "didn't send one" is different from "sent the default",
    // and only the second says a human looked at the control.
    targetScore: Number.isFinite(req?.body?.targetScore) ? req.body.targetScore : null,
    maxIterations: Number.isFinite(req?.body?.maxIterations) ? req.body.maxIterations : null,
    commandName: req?.body?.commandName ? String(req.body.commandName).slice(0, 80) : null,
    runMode: req?.body?.mode ? String(req.body.mode).slice(0, 40) : null,
    source,
    runId: runMeta.runId || '',
  }).catch((err) => {
    console.warn('[generation-snapshot] persist failed', err.message);
  });

  // Wave 0 review (F3): the aborted-zero rows admitted above must NOT reach
  // the COGS ledger — a $0 'chat'/'agent' row inflates cogsBy().calls and
  // drags per-call averages. Skipping when nothing measurable was spent
  // restores the exact pre-Wave-0 ledger behavior.
  if (totals.inputTokens === 0 && totals.outputTokens === 0 && !totals.images && !(totals.research || []).length) return;

  // AI cost ledger (Phase 1): our real COGS for this chat/agent turn.
  try {
    const orgId = req?.creditContext?.orgId || null;
    let tier = '';
    if (orgId) {
      try { tier = (await tierService.getOrgTierConfig(orgId))?.tier || ''; } catch { /* best-effort */ }
    }
    if (totals.inputTokens > 0 || totals.outputTokens > 0 || totals.images > 0) costLedger.record({
      action: source, // 'chat' | 'agent'
      model: totals.model || WRITING_ENGINE_DEFAULT_MODEL,
      tokensIn: totals.inputTokens,
      tokensOut: totals.outputTokens,
      // SPEC M7: OpenRouter's billed cost when every turn reported it
      // (undefined → registry list price, as before).
      costUsdOverride: totals.usageCostUsd,
      organizationId: orgId,
      workspaceId: content.workspaceId,
      userId: req?.user?.userId || null,
      tier,
      metadata: { contentId: content._id?.toString(), source },
    });

    // Images get their OWN row, never folded into the one above. That row's
    // model is the TEXT model: passing `images` alongside it would price the
    // images at the text model's flat rate (usually absent ⇒ $0) and, for a
    // flat-priced model, would REPLACE the token cost entirely. Mirrors the
    // per-image row the standalone /ai/generate-image route already writes.
    if (totals.images > 0) {
      costLedger.record({
        action: 'image',
        model: totals.imageModel || IMAGE_MODEL_FALLBACK,
        images: totals.images,
        organizationId: orgId,
        workspaceId: content.workspaceId,
        userId: req?.user?.userId || null,
        tier,
        // Phase 6: the count now has a real `images` column on the ledger, so
        // it aggregates (imageSpendByOrg) instead of being recoverable only as
        // costUsd/unit-price — which broke the moment the price changed. The
        // metadata copy stays: it predates the column, so it is the only count
        // on rows written before it existed, and re-deriving those from cost is
        // exactly the fragile step the column removes.
        //
        // The mismatch this row still carries: one-shot /ai/generate-image
        // writes ONE row per image, while this writes one row for a whole run —
        // so `rows` is not an image count on either path, and the column is.
        // runId keeps this joinable to AgentUsageLog, which is pruned at 90 days.
        metadata: {
          contentId: content._id?.toString(),
          source,
          images: totals.images,
          runId: runMeta.runId || '',
        },
      });
    }

    // Pricing launch (T5): each research call of the run is its own row
    // (action 'research'), never folded into the chat/agent row above.
    for (const r of totals.research || []) {
      require('../services/vendorCostLedger').recordResearchUsage(
        { organizationId: orgId, workspaceId: content.workspaceId, userId: req?.user?.userId || null, tier },
        r,
        { metadata: { contentId: content._id?.toString(), source, runId: runMeta.runId || '' } },
      );
    }
  } catch (e) {
    console.warn('[costLedger] chat/agent skipped:', e.message);
  }
}

/**
 * Close a run's credit reservation at the amount computeSettlement decided.
 * 0 goes through refund() (the group ends 'refunded', the clearest ledger
 * state for "this run cost nothing"); anything else through settle(), which
 * refunds the difference. Both atomically claim the pending group, so a
 * repeat call (or the orphan sweep) can never refund twice. Fire-and-forget,
 * like the call sites it replaces: the response has already streamed.
 */
function closeReservation(txId, credits, label) {
  if (!txId) return;
  const op = credits > 0
    ? creditService.settle(txId, credits)
    : creditService.refund(txId);
  Promise.resolve(op).catch((e) =>
    console.error(`[credit] ${label} ${credits > 0 ? 'settle' : 'refund'} failed:`, e.message)
  );
}

// ─── Article count-gate (Phase 6, money#1) ───────────────────
// "Regeneration consumes a slot on all tiers" (product decision). The FIRST
// successful generation on a doc is covered by the article's own slot (counted
// once, when the article is first put to work — articleQuotaService, QA B24);
// every RE-generation decrements the article allowance (Free: 3 lifetime,
// paid: monthly). Failed/aborted runs never count — the counter moves on
// COMPLETION, alongside the credit settle.
//
// The 429 body copy below is user-facing: EditorChatBar renders `error`
// verbatim in the chat, so this text and the UI block message agree by
// construction. Keep it in sync with the pre-run warning copy in
// EditorChatBar.tsx (Free auto-write confirm).

// ─── QA B39: a generation that was cut short stays covered ───
// A draft run that wrote part of the article and was then ended by a SYSTEM
// limit or an error (turn limit, edit limit, output budget, engine error) has
// not delivered the article the slot paid for. The stamp stays where it is (so
// Continue under the same plan is still an ordinary cheap run and the price
// class of every run is unchanged), and the article is marked
// articleGenIncomplete. While that mark is set, the next slot-gated run on the
// article (a re-approved plan after /reopen, or Regenerate) is a COVERED
// generation: no limit check and no slot increment, exactly like a first
// generation.
//
// Bounds, so it cannot be farmed:
//   - only a system cut sets the mark; a run the writer stopped, or one that
//     ended on its own terms, never does;
//   - a run that finishes the draft clears it (also a Continue run, which is
//     not slot-gated: see clearIncompleteGeneration);
//   - at most MAX_COVERED_REGENERATIONS covered generations per article, ever.
//     The mark is never set once the cap is reached, so the mark alone is the
//     whole answer for the gate and for the editor's confirm dialog.
// Articles stamped before this change have no mark: absent means complete.
const MAX_COVERED_REGENERATIONS = 2;
const NOT_A_SYSTEM_CUT = new Set([
  '', 'done', 'all_steps_done', 'writing_complete', 'nudges_exhausted', 'stale',
  'cancelled', 'user_stopped', 'plan_proposed', 'plan_needs_review', 'no_plan', 'no_answer', 'busy',
  // QA B112: the writer did not answer the AI's question; not a system limit.
  'clarify_timeout',
  // QA R5 review (S4): the writer did not confirm the AI's plan (engine
  // StopPlanTimeout). The run stops unconfirmed; not a system limit either.
  'plan_timeout',
  // QA R9 (G3, item 5): failed edits in a row, and a scope that is not in the
  // article or is in it twice. A command's own ending, not a system limit.
  'edits_failed', 'scope_not_found', 'scope_ambiguous',
  'scope_lost', // QA R9 5: a picked part that no longer fits, a free stop
]);
const GENERATION_COMPLETE_STOPS = new Set(['done', 'all_steps_done', 'writing_complete']);
// Endings of a draft run that are not a system cut, where the backend's
// conformance check decides whether the draft is fully written.
const DRAFT_SOFT_STOPS = new Set(['done', 'all_steps_done', 'nudges_exhausted', 'stale']);

/** 'cut' (system limit or error), 'complete', or 'other' (writer stop, stall). */
function generationOutcome({ stopReason = '', userStopped = false } = {}) {
  if (userStopped) return 'other';
  const stop = typeof stopReason === 'string' ? stopReason : '';
  if (GENERATION_COMPLETE_STOPS.has(stop)) return 'complete';
  if (TRUNCATED_STOPS.has(stop) || !NOT_A_SYSTEM_CUT.has(stop)) return 'cut';
  return 'other';
}

function isCoveredRetry(content) {
  return !!content && !!content.articleGeneratedAt && content.articleGenIncomplete === true
    && (Number(content.articleGenCoveredCount) || 0) < MAX_COVERED_REGENERATIONS;
}

/**
 * A run that was NOT slot-gated (Continue under the stamped plan) and finished
 * the draft: the generation is delivered, so the next regeneration is an
 * ordinary one again.
 */
async function clearIncompleteGeneration(content, outcome) {
  if (!content || content.articleGenIncomplete !== true) return;
  if (generationOutcome(outcome) !== 'complete') return;
  try {
    await Content.findByIdAndUpdate(content._id, { $set: { articleGenIncomplete: false } });
  } catch (e) {
    console.error('[article-gate] clearing the incomplete mark failed (non-fatal):', e.message);
  }
}

/**
 * Pricing launch A5: what a typed freeform message asks for, read by the
 * writing engine's classifier (POST /api/request-kind). Returns null when the
 * run is not a typed edit (a command, Auto-write, a plan draft, the kill
 * switch), else { kind, stub, failed }: kind null when the engine did not
 * answer in time. Never throws.
 *
 * Review (A5 medium): the classifier reads the article the run will start on,
 * the markdown setupSession pushes from the SERVER's blocks. The client's
 * `wordCount` (a field PUT may set) is never read. It also reads the session
 * the run will reuse (setupSession's rule: a warm, not memory-stale entry), so
 * a Continue is read as the run reads it; with none, the run starts a new
 * session and so does the reading.
 */
async function typedRequestKind(body, runGate, content, draftRun) {
  if (!typedRunNeedsKind(body, runGate, draftRun)) return null;
  const article = blocksToMarkdown((content && content.blocks) || []);
  // Fallback size when the engine does not say (a failed call).
  const localWords = countArticleWords(article);
  const warm = content && content._id ? contentSessionMap.get(content._id.toString()) : null;
  const sessionId = warm && !warm.memoryStale ? warm.sessionId : '';
  try {
    const r = await writingEngine.requestKind({ goal: body.goal, article, articleWords: localWords, sessionId });
    return { kind: r.kind, stub: typeof r.stub === 'boolean' ? r.stub : localWords < TYPED_STUB_WORDS, failed: false };
  } catch (e) {
    console.warn(`[agent] request-kind unavailable (run keeps its edit price; a stub is checked against the article limit): ${e && e.message}`);
    return { kind: null, stub: localWords < TYPED_STUB_WORDS, failed: true };
  }
}

async function checkArticleAllowance(req, content) {
  const isFirstGen = !content.articleGeneratedAt;
  const coveredRetry = isCoveredRetry(content);
  // QA B24: the first generation is covered by the article's slot — but the
  // slot is now counted when the article is first put to work, not at create.
  // A document still 'pending' (never analyzed: e.g. a blank doc going
  // straight to Auto-write) has NOT been counted, so this first generation
  // IS its count and must pass the limit check like a regeneration does.
  const slotPending = content.articleQuotaState === 'pending';
  const coveredFirstGen = isFirstGen && !slotPending;
  // QA R5 review (S2): the org is resolved the way creditGate and
  // requireQuota resolve it (the owner's personal org when the workspace has
  // no organizationId). POST /plan/approve has no creditGate, so reading only
  // creditContext and workspace.organizationId skipped this gate there.
  const orgId = req.creditContext?.orgId
    || (req.workspace ? await resolveOrgId(req.workspace) : null)
    || null;
  if (!orgId) return { isFirstGen, slotPending, coveredRetry, blocked: false, quotaCtx: null };

  const { tier, config: orgConfig } = await tierService.getOrgTierConfig(orgId);
  // P17: a withheld Free bundle has a Free article allowance of 0.
  const config = tier === 'free' ? await freeBundle.applyToFreeConfig(orgConfig, { req }) : orgConfig;
  const limit = config?.maxArticlesPerMonth;
  const limitType = config?.articleLimitType || 'monthly';
  // Money review: a paid org's monthly article count follows its billing cycle.
  const period = await tierService.getArticlePeriod(orgId, limitType);
  const isUserLevel = !!(limitType === 'lifetime' && req.user?.userId);
  const quotaCtx = { orgId, userId: req.user?.userId, counterKey: 'articlesCreated', period, isUserLevel };

  // First generation on an already-counted doc: covered by its slot — no
  // check, no decrement (the completion handler stamps articleGeneratedAt).
  // QA B39: so is the generation after one that a system limit cut short.
  if (coveredFirstGen || coveredRetry || limit == null) return { isFirstGen, slotPending, coveredRetry, blocked: false, quotaCtx };

  const used = isUserLevel
    ? await UserUsageTracker.getCount(req.user.userId, 'articlesCreated')
    : await tierService.getArticleCount(orgId, period);

  if (used >= limit) {
    const isFree = tier === 'free';
    // QA B91: say what would have used the article. Every run under an
    // unwritten approved outline is that outline's article write (a typed
    // question or /grammar too), which "regenerating an article" did not
    // explain. A never-counted draft's first write needs no extra sentence:
    // it would be its first article, not "another one" (QA R5 follow-up E5:
    // the outline case was tested first, so a never-analysed draft on an
    // approved outline was told it would use another one). A blocked first
    // generation is always such a draft: a counted one is covered above.
    let why = '';
    if (!isFirstGen) {
      why = isPlanArticleWrite(content)
        ? ' Writing the article from its new outline would use another one.'
        // Pricing launch A5: a typed request for the whole article, or a
        // typed message on an almost empty article (review: it may write one).
        : req.typedArticleRequest === 'stub'
          ? ' This article is almost empty, so this message could write the whole article. That uses another one.'
          : req.typedArticleRequest
            ? ' Writing or rewriting the whole article uses another one.'
            : ' Regenerating an article uses another one.';
    }
    // P17: a withheld Free bundle says why the allowance is 0.
    const withheld = freeBundle.isWithheldLimit(config, 'maxArticlesPerMonth');
    return {
      isFirstGen,
      slotPending,
      blocked: true,
      // A5 review: the post-run backstop counts a whole-article run that
      // slipped past the pre-run check even past the limit.
      quotaCtx,
      payload: {
        error: withheld
          ? freeBundle.WITHHELD_ERROR
          : isFree
            ? `You've used all ${limit} articles included in the free plan.${why} Upgrade to keep writing. ${require('../services/articleQuotaService').paidPlansStartAt()}`
            : `You've reached your plan's monthly article limit (${used} of ${limit} used).${why} Your allowance resets next billing cycle, or upgrade for a higher limit.`,
        code: 'ARTICLE_LIMIT_REACHED',
        quota: { used, limit, tier, limitKey: 'maxArticlesPerMonth', limitType, ...(withheld ? { freeBundleWithheld: true } : {}) },
        upgradeUrl: '/pricing',
      },
    };
  }
  return { isFirstGen, slotPending, blocked: false, quotaCtx };
}

/**
 * p9 last round (Y1): the kind of article a count used, for the run's line:
 * 'free' for the Free plan's lifetime articles, else 'monthly'. `ctx` is a
 * draft's stored articleQuotaCtx (`lifetime`) or a gate's quotaCtx (`period`).
 * null when the claim counted against no plan allowance: no stored context
 * (claimArticleSlot then increments nothing), or a draft created under an
 * unlimited org quota (orgCounted false). The line then claims nothing.
 */
function articleKindOf(ctx) {
  if (!ctx || ctx.orgCounted === false) return null;
  return ctx.lifetime || ctx.quotaSource === 'free' || ctx.period === 'lifetime' ? 'free' : 'monthly';
}

/**
 * On successful completion of a run that ACTUALLY wrote the document: stamp
 * the generation (articleGeneratedAt + which plan produced it — each approved
 * plan buys exactly one generation), and count the re-generation against the
 * article allowance. First-gen stamps without counting (creation counted it).
 * Returns the kind of article this counted ('free' | 'monthly'), or null.
 */
async function commitArticleGeneration(content, gate, outcome = {}) {
  let used = null;
  try {
    // QA B39: a covered retry uses up one of the article's covered
    // generations; a run a system limit cut short leaves the next one covered
    // while any remain.
    const coveredAfter = (Number(content.articleGenCoveredCount) || 0) + (gate.coveredRetry ? 1 : 0);
    const stillIncomplete = generationOutcome(outcome) === 'cut' && coveredAfter < MAX_COVERED_REGENERATIONS;
    // Re-read the CURRENT plan state — the doc was loaded at request start and
    // the run takes minutes; a plan approved/reopened mid-run would otherwise
    // stamp a stale (or null) plan id, leaving the new plan's one-generation
    // credit unconsumed and re-billable (review MINOR-8).
    let cur = content;
    try {
      const fresh = await Content.findById(content._id).select('mode activePlanId').lean();
      if (fresh) cur = fresh;
    } catch { /* fall back to the request-time snapshot */ }
    await Content.findByIdAndUpdate(content._id, {
      $set: {
        articleGeneratedAt: new Date(),
        articleGeneratedPlanId: cur.mode === 'execute' ? (cur.activePlanId || null) : null,
        articleGenIncomplete: stillIncomplete,
        articleGenCoveredCount: coveredAfter,
      },
    });
    // QA B24: a not-yet-counted article is counted HERE, once (atomic claim;
    // a no-op if its analysis already counted it, and for pre-change docs).
    // The limit was checked before the run, so no re-check.
    const slot = await claimArticleSlot(content, { enforce: false });
    if (slot.counted) used = articleKindOf(content.articleQuotaCtx);
    if (!slot.counted && !gate.isFirstGen && !gate.coveredRetry && gate.quotaCtx) {
      await tierService.incrementQuota(gate.quotaCtx);
      used = articleKindOf(gate.quotaCtx);
    }
  } catch (e) {
    console.error('[article-gate] commit failed (non-fatal):', e.message);
  }
  return used;
}

// Per-mode default tool allowlist for setupSession's pushMode call. Go's
// FilterByMode is the authoritative source — these mirror it but let
// Express tighten further in the future (e.g. trial-tier feature gating).
// Empty array means "let Go default from the mode."
const MODE_ALLOWED_TOOLS = {
  chat: [],
  plan: [],
  execute: [],
};

// Workspace resolved by permissions middleware (req.workspace).
// This helper finds the content within that workspace.
async function resolveContent(req, res) {
  const { contentNumber } = req.params;
  // W2-d: the agent route's credit estimator (estAgent) already fetched this
  // exact document — reuse it instead of a second identical indexed read.
  const pre = req._prefetchedContent;
  const content = (pre && String(pre.contentNumber) === String(contentNumber))
    ? pre
    : await Content.findByNumber(req.workspace._id, contentNumber, undefined, { versions: false });
  if (!content) {
    res.status(404).json({ error: 'Content not found' });
    return null;
  }
  // B4: locked content must not accept AI ops (chat/agent/image/inline-edit) or
  // leak its data to the engine/LLM. Same gate as contentController.getContent,
  // applied here BEFORE any session/credit work so a blocked run costs nothing.
  if (content.locked) {
    res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    return null;
  }
  return content;
}

/**
 * Set up a Writing Engine session with document + brief + brand voice.
 * Returns { sessionId, markdown } or throws.
 *
 * @param {Object} content - Content document from MongoDB
 * @param {Object} [opts]
 * @param {string} [opts.avatarId] - Selected avatar ID (optional)
 * @param {boolean} [opts.reuseSession] - Reuse existing session for conversation memory
 */
/**
 * W0 timing helper: run fn(), recording its duration under `label` in the
 * timings map. Failures propagate unchanged — timing must never alter
 * control flow.
 */
async function timed(timings, label, fn) {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    timings[label] = (timings[label] || 0) + (Date.now() - t0);
  }
}

/** W2-b: content hash for push-skip decisions (safe subset only). */
function pushHash(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/**
 * Brand Voice QA (Dec 2026): the workspace's active brand voice and the
 * selected writer avatar, as every editor AI path reads them. The voice is the
 * one in use (activeBrandVoice.findActiveVoice): an untouched, auto-created
 * "Default" nobody chose is not, and is switched off. The avatar must
 * be active and in the content's workspace; an id that names none is ignored,
 * as before. An id that is not an ObjectId is ignored too: it used to throw a
 * CastError that dropped the whole brand voice push. Throws on a database
 * failure, and the caller then pushes nothing: it cannot tell "no voice" from
 * "lookup failed", and a clear would wipe a voice that exists.
 *
 * Brand Voice round 3 (UX 7.2): the ARTICLE's choice comes first
 * (services/contentVoice): its own voice or "no voice", and once it chose a
 * writer, that writer instead of the run's avatarId (a stale tab's chooser no
 * longer decides). Without a choice, as before.
 */
async function loadSessionVoice(content, avatarId, timings = {}) {
  const workspaceId = content.workspaceId || content.workspace;
  const runAvatar = contentVoice.effectiveAvatarId(content, avatarId);
  const avatarKey = sessionVoice.validAvatarId(runAvatar);
  if (runAvatar && !avatarKey) console.warn(`[voice] avatar id ignored (not an id) content=${content.contentNumber}`);
  // Brand Voice round 4 (on/off like voices): the writer the ARTICLE chose is
  // used even when it is switched off (an article that picked a switched-off
  // voice keeps it too); a writer a run sends without an article choice must
  // be switched on. A locked writer (a downgraded plan) is never used.
  const choice = contentVoice.choiceOf(content);
  const articleWriter = !!(avatarKey && choice.avatarChosen && choice.avatarId && String(choice.avatarId) === String(avatarKey));
  const avatarQuery = articleWriter
    ? { _id: avatarKey, workspace: workspaceId, locked: { $ne: true } }
    : { _id: avatarKey, workspace: workspaceId, active: true, locked: { $ne: true } };
  const [resolved, avatar] = await Promise.all([
    timed(timings, 'brandVoiceLookup', () => contentVoice.resolveBrandVoice(content)),
    avatarKey
      ? timed(timings, 'avatarLookup', () => Avatar.findOne(avatarQuery).lean())
      : Promise.resolve(null),
  ]);
  return { brandVoice: (resolved && resolved.brandVoice) || null, avatar: avatar || null };
}

/**
 * Brand Voice QA (Dec 2026): push the session's voice (contract C1), the guide
 * and the rules (services/sessionVoice). Hash-skipped per session like the
 * other safe pushes (W2-b); the hash covers the guide AND the rules. No voice
 * and no avatar pushes the empty voice, which clears the old voice of a reused
 * session, once. A session this request created holds no voice, so it needs no
 * push. An engine from before C1 refuses the empty voice with 400: logged and
 * non-fatal (that session keeps its old voice, as before), retried next run.
 * Returns the payload now on the session.
 */
async function pushSessionVoice({ sessionId, sources, hashes, reused, skipped = [], timings = {}, signal, tag = '[setup]' }) {
  const payload = sessionVoice.sessionVoicePayload(sources.brandVoice, sources.avatar);
  const h = pushHash(JSON.stringify(payload));
  if (hashes.brandVoice === h) {
    skipped.push('brandVoice');
    return payload;
  }
  if (!payload.content && !reused) {
    hashes.brandVoice = h;
    return payload;
  }
  try {
    await timed(timings, 'pushBrandVoice', () => writingEngine.pushBrandVoice(sessionId, payload.content, payload.rules, signal));
  } catch (err) {
    if (!payload.content && err.status === 400) {
      console.warn(`${tag} engine refused the empty brand voice for ${sessionId} (older engine); the session keeps its last voice`);
      return payload;
    }
    throw err;
  }
  hashes.brandVoice = h;
  return payload;
}

/**
 * The avatar last pushed to this content's PRIMARY session, so Check again
 * (which is sent no avatar) checks the article with the voice the last run
 * on that session had. A chat turn's one-shot session never sets it.
 */
function rememberVoiceAvatar(contentId, sessionId, avatar) {
  const entry = contentSessionMap.get(contentId);
  if (entry && entry.sessionId === sessionId) entry.voiceAvatarId = avatar && avatar._id ? String(avatar._id) : '';
}

/**
 * W2-b: record how many engine-side document writes the last run made for
 * this content. The document push may be skipped ONLY when the FE markdown
 * is unchanged AND this is 0 — after any engine write the engine's copy is
 * ahead of what we last pushed, and re-pushing is how FE stays authoritative.
 */
// ─── W4-b/c: in-flight agent-run registry ────────────────────────────────
// One entry per streaming agent run: powers the stop-&-revert intent flag
// (billing honors an EXPLICIT revert — refund + no article slot — while plain
// disconnects keep the docWrites anti-abuse guard) and the run-status
// endpoint. markdownBefore is the pre-run document, used to restore the
// ENGINE's copy on revert so the revert is real server-side, not just a
// client-side setBlocks.
const activeAgentRuns = new Map(); // contentId → { sessionId, markdownBefore, startedAt, revertIntent }
// QA B74: how often a running agent handler checks its durable run record for
// a stop request written by another instance (or one that raced the registry).
const RUN_WATCH_MS = 2000;
// p9 follow-up (E7): how long POST /ai/stop waits for the stopped run to be
// settled before it answers without the charge.
const STOP_SETTLE_WAIT_MS = 5000;

// P4 review BUG-2: per-content THREAD-WRITE lock. activeAgentRuns only covers
// agent runs (registered late, deleted early at the W4-b V3 point — before
// the convergence append), and CHAT runs never register at all. An
// archive/activate landing between a run's user append and its assistant
// append splits the pair across threads: the reply re-resolves onto the
// newly active thread as a contextless foreign row. Both run handlers hold
// this from just before their user append until after the convergence
// append (finally); newThread/activateThread 409 while held.
const threadWriteLocks = new Map(); // contentId → count
function lockThreadWrites(contentId) {
  threadWriteLocks.set(contentId, (threadWriteLocks.get(contentId) || 0) + 1);
}
function unlockThreadWrites(contentId) {
  const n = (threadWriteLocks.get(contentId) || 1) - 1;
  if (n <= 0) threadWriteLocks.delete(contentId);
  else threadWriteLocks.set(contentId, n);
}

function recordRunDocWrites(contentId, sessionId, docWrites) {
  const entry = contentSessionMap.get(contentId);
  // Review fix (W2-1b): guard on the run's OWN session. A concurrent setup on
  // the same content may have REPLACED the map entry with a newer session —
  // an orphaned older run must lose its record (safe: next setup re-pushes)
  // rather than clobber the live session's marker back to 0 and re-arm a
  // document-push skip while that session's engine copy is ahead.
  if (entry && entry.sessionId === sessionId) entry.lastRunDocWrites = docWrites;
}

/**
 * May setupSession skip the document push for a reused session?
 *
 * The hash alone says only what the BACKEND last pushed. The engine's copy
 * equals that push only while no run has written to it since, so the skip
 * also needs the marker of the last run to be exactly 0. Anything else
 * re-pushes the editor's document:
 *   - > 0: the last run wrote engine-side. This includes a typed request
 *     whose removal the writer declined in the dialog: the engine keeps the
 *     shrunken document, the editor keeps the original, and the hash of the
 *     editor's document still matches the last push;
 *   - -1: a run is in flight, was reverted, or ended on an error path;
 *   - undefined: a fresh session, or no run recorded yet.
 */
function shouldSkipDocumentPush({ lastPushedHash, hash, lastRunDocWrites } = {}) {
  return typeof hash === 'string' && hash !== '' && lastPushedHash === hash && lastRunDocWrites === 0;
}

/**
 * P2 (review BUG-2): advance the seeding marker past a freeform run's own
 * thread rows — ONLY when the interval it would cover is exactly this run's
 * user+assistant pair, CONTIGUOUS from the current marker. Any interleaved
 * foreign row (a second tab's chat turn, another user on the shared thread)
 * or this run's own side-channel rows (steer/clarify — separate requests we
 * don't track here) leaves the marker stale, which re-seeds next run (3ms).
 * An over-eager bump would instead hide the interleaved rows from the warm
 * session INDEFINITELY (each later run's own bump keeps stamp == marker) —
 * always err toward re-seeding. Exported for tests.
 */
function maybeBumpSeededMarker(contentId, sessionId, userAppended, assistantAppended) {
  if (!userAppended || !assistantAppended) return false;
  const entry = contentSessionMap.get(contentId);
  if (!entry || entry.sessionId !== sessionId || !entry.seeded) return false;
  if (entry.seeded.threadId !== assistantAppended.threadId) return false;
  if (userAppended.threadId !== assistantAppended.threadId) return false;
  // Contiguity: marker → user → assistant with nothing in between.
  if (userAppended.seq !== entry.seeded.seq + 1) return false;
  if (assistantAppended.seq !== userAppended.seq + 1) return false;
  entry.seeded.seq = assistantAppended.seq;
  return true;
}

/**
 * QA B43 residue: `meta.origin` for a chat/agent user row (typed, command,
 * button, inline_action). Empty when an old frontend sent a label and no
 * origin: that row keeps the legacy display rule (threadService).
 */
function userOriginMeta(clientOrigin, commandName, displayLabel) {
  const origin = threadService.resolveUserOrigin({
    clientOrigin,
    commandName,
    hasLabel: typeof displayLabel === 'string' && displayLabel.trim() !== '',
  });
  return origin ? { origin } : {};
}

// ── B73/B36: transient setup failures ────────────────────────────────────
const SETUP_TASK_NAMES = ['document', 'brief', 'contextFiles', 'brandVoice', 'planMode', 'seed'];

/** Pause before the single same-session retry. Seconds, per the QA review. */
function setupRetryDelayMs() {
  const raw = process.env.SETUP_RETRY_DELAY_MS;
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : 1500;
}

/** A 5xx from the engine or a dropped connection: the session still exists. */
function isTransientSetupFailure(err) {
  if (!err) return false;
  if (typeof err.status === 'number') return err.status >= 500;
  return clientPresenter.isNetworkError(err);
}

/** The timing line used to be printed only on success; failures left nothing. */
function logSetupFailure(content, sessionId, task, err, tSetup, timings) {
  console.error(
    `[timing] setupSession FAILED content=${content.contentNumber} session=${sessionId} task=${task} ` +
    `status=${err?.status ?? 'n/a'} total=${Date.now() - tSetup}ms cause=${err?.message} ` +
    `${err?.engineBody ? `engineBody=${err.engineBody} ` : ''}${JSON.stringify(timings)}`,
  );
}

/**
 * What the handler (and so the writer) gets when setup still fails after the
 * retry: a neutral, retryable error instead of "Writing Engine: push brief
 * failed (500)". Errors that already carry writer copy (context_unavailable,
 * the seed 409 busy message, 4xx) pass through unchanged.
 */
function toSetupClientError(err) {
  if (!isTransientSetupFailure(err) || err.code === 'context_unavailable') return err;
  return clientPresenter.codedError('ai_start_failed', err);
}

/**
 * QA D2: answer a failed credit reservation (creditService.preDeduct). Pre-fix
 * every error here became "402 INSUFFICIENT_CREDITS", so a database write
 * conflict told a writer holding ~50,000 credits they had run out.
 *  - genuine shortfall → 402 INSUFFICIENT_CREDITS with the credit service text
 *    (unchanged; the only case that may ever say "insufficient");
 *  - CREDITS_BUSY (conflicts outlasted the retries, nothing committed) → 503
 *    credits_busy with the presenter's copy;
 *  - anything else → the presenter, exactly as other handler errors are
 *    (CREDITS_UNCONFIRMED included: 500 + reference, never "Nothing was charged").
 * Every non-402 answer is logged as ONE line with the run id and the reference
 * (ids and codes only: describeReserveError never prints the error object or a
 * database message, which for a duplicate key quotes the document's values).
 */
function answerCreditReserveFailure(res, creditErr, { scope, runId, ids = '' }) {
  if (creditService.isInsufficientCreditsError(creditErr)) {
    return res.status(402).json({ error: creditErr.message, code: 'INSUFFICIENT_CREDITS' });
  }
  // D2 review: `quiet` does not cover the presenter's reference path, which
  // logged the whole error object as a second line; the line below carries the
  // reference instead.
  const p = clientPresenter.presentError(creditErr, { scope, quiet: true, log: () => {} });
  console.error(
    `[credit] reservation failed scope=${scope} run=${runId || 'n/a'}${ids ? ` ${ids}` : ''} answer=${p.status}/${p.code}` +
    `${p.ref ? ` ref=${p.ref}` : ''} cause=${creditService.describeReserveError(creditErr)}`,
  );
  return res.status(p.status).json(clientPresenter.errorBody(p));
}

// opts.draftRun: this run drafts the article's outline (isDraftRun). Only then
// does an article in execute mode reach the engine in execute mode.
async function setupSession(content, { avatarId, reuseSession, secondary, memoryRun = true, draftRun = false } = {}) {
  const contentId = content._id.toString();
  let sessionId;
  // W0: per-push timing map, logged as one [timing] line at the end so a
  // slow setup is diagnosable to the specific engine hop / Mongo fetch.
  const timings = {};
  const tSetup = Date.now();
  let reused = false;

  // Reuse existing session if available (conversation memory). Brand Voice
  // round 3 (C1): not after an Undo (forgetUndoneRuns): that session's history
  // still holds the undone edits.
  if (reuseSession) {
    const existing = contentSessionMap.get(contentId);
    if (existing && !existing.memoryStale) {
      existing.lastUsed = Date.now();
      sessionId = existing.sessionId;
      reused = true;
    }
  }

  // Create new session if needed. Threads P2: `secondary` (chat turns) joins
  // the tenancy set without dethroning the warm primary — a chat turn must
  // not truncate the agent's memory chain.
  if (!sessionId) {
    sessionId = await timed(timings, 'createSession', () => writingEngine.createSession());
    if (secondary) rememberSessionSecondary(contentId, sessionId);
    else rememberSession(contentId, sessionId);
  }

  // W2-b: per-session push hashes. rememberSession REPLACES the map entry on
  // session creation, so a fresh session always starts with empty hashes
  // (never skips). Skips are restricted to the review-verified SAFE subset —
  // document (guarded), brandVoice, imageStyle, mode, plan — all of which the
  // engine rehydrates from its DB after a restart. brief / context files /
  // CFS config are NOT skippable: the engine does NOT rehydrate them on the
  // run path, and a restarted engine returns 200 (not 404), so a hash-skip
  // there would silently run the agent with an empty brief.
  const entry = contentSessionMap.get(contentId);
  let hashes = entry && entry.sessionId === sessionId ? (entry.pushHashes ||= {}) : {};
  const skipped = [];
  // Brand Voice QA (C7): the brief-vs-voice setup warning of this run, set by
  // taskBrandVoice (a retried fan-out sets it again, so it is sent once).
  let voiceConflict = null;
  // Brand Voice round 4: the checkable rules the session holds for this run
  // (null: no voice and no writer). Undefined when the lookup or the push
  // failed: then the run's voice is not known here.
  let runVoiceRules;

  const markdown = blocksToMarkdown(content.blocks || []);

  // ── W2-a: parallel fan-out ────────────────────────────────────────────
  // The pushes and their Mongo prefetches are independent (engine session
  // fields are individually mutex-guarded; the run is only submitted after
  // ALL of these settle, so cross-push ordering doesn't matter — the old
  // "mode before plan" comment was disproven in review). createSession is
  // the only hard prerequisite and completed above.
  //
  // Wrapped in runFanout() so a REUSED session the engine has since evicted
  // (redeploy with a fresh store, or the engine's own session TTL — more
  // reachable now that W5-b autocomplete seeds bare sessions for content the
  // user is merely typing in) can be recreated and the WHOLE fan-out retried
  // once. The pushes run in parallel against `sessionId`, so recovering only
  // the document push would leave the siblings pointed at the dead session —
  // hence a fan-out-level retry, not a per-push one. Mirrors setupSessionLite.
  // B73/B36: `only` (a Set of task indexes) re-runs just those tasks on the
  // SAME session; the others report a fulfilled no-op.
  const runFanout = (only) => {
    // 2. Document push (FATAL on failure, as before).
    const taskDocument = async () => {
      // QA R11 (stale AI plan): an emptied document is pushed too. Skipping
      // it left a REUSED session holding the previous article, so a plan for
      // "write the full article from scratch" was built from sections that no
      // longer existed, and Retry Plan planned from the same copy. A fresh
      // session starts empty, so it needs no push.
      if (!markdown && !reused) return;
      const h = pushHash(markdown);
      if (shouldSkipDocumentPush({ lastPushedHash: hashes.document, hash: h, lastRunDocWrites: entry?.lastRunDocWrites })) {
        skipped.push('document');
        return;
      }
      try {
        await timed(timings, 'pushDocument', () => writingEngine.pushDocument(sessionId, markdown));
      } catch (err) {
        // A writing engine older than R11 refuses "" with 400. Run as before
        // rather than fail every run on an empty article during a deploy.
        if (markdown || err.status !== 400) throw err;
        console.warn(`[setup] engine refused the empty document for ${sessionId} (older engine); it keeps its copy`);
        return;
      }
      hashes.document = h;
    };

    // 3. Brief assembly + push (FATAL on failure, as before). Context files
    // need the ASSEMBLED brief, so hand it over via a promise that resolves
    // even when this task throws (else allSettled would hang on taskContext).
    let briefResolve;
    const briefReady = new Promise((resolve) => { briefResolve = resolve; });
    const taskBrief = async () => {
      try {
        const brief = benchmarkToContentBrief(content);

        // 3b. Style-reference article → authorContext (STYLE ONLY header).
        // B4: never feed a LOCKED reference's text to the LLM.
        if (content.styleReferenceContentNumber) {
          const ref = await timed(timings, 'styleRefLookup', () => Content.findByNumber(
            content.workspaceId,
            content.styleReferenceContentNumber,
            undefined,
            { versions: false },
          ));
          if (ref && !ref.locked && Array.isArray(ref.blocks) && ref.blocks.length > 0) {
            const refMd = blocksToMarkdown(ref.blocks);
            if (refMd.trim()) {
              const styleBlock =
                `\n\n---\n## Writing style reference (STYLE ONLY — do NOT copy topics or facts)\n` +
                `Match the tone, voice, sentence rhythm, paragraph pacing, and formality of ` +
                `the following reference article written by the same author. The reference is ` +
                `about a DIFFERENT topic — do NOT reuse any of its facts, examples, structure, ` +
                `headings, or subject matter. Only emulate HOW it's written.\n\n` +
                `### Reference: "${ref.title || 'Untitled'}"\n\n` +
                refMd;
              brief.authorContext = (brief.authorContext || '') + styleBlock;
            }
          }
        }

        // 3c. Internal-link inventory (non-fatal — engine skips the signal).
        try {
          const workspaceId = content.workspaceId || content.workspace;
          brief.availableLinks = await timed(timings, 'buildLinks', () => buildAvailableLinks(
            workspaceId,
            brief.targetKeyword,
            brief.secondaryKeywords,
          ));
          // R3: full crawled-URL allowlist for hallucination classification.
          brief.allowlistUrls = await timed(timings, 'buildLinks', () => buildAllowlistUrls(workspaceId));
        } catch (err) {
          console.error('availableLinks build failed (non-fatal):', err.message);
        }

        briefResolve(brief);
        await timed(timings, 'pushBrief', () => writingEngine.pushBrief(sessionId, brief));
      } catch (err) {
        briefResolve(null); // unblock taskContextFiles; brief failure stays fatal
        throw err;
      }
    };

    // 4. Context files (non-fatal, needs the assembled brief).
    const taskContextFiles = async () => {
      const brief = await briefReady;
      if (!brief) return; // brief assembly failed — its error is already fatal
      try {
        const contextFiles = {};
        if (content.recommendedOutline || content.competitorPages?.length || content.peopleAlsoAsk?.length) {
          contextFiles['research-outline.md'] = buildResearchOutlineMd(content);
        }
        if (brief.nlpTerms?.length || brief.secondaryKeywords?.length || brief.targetKeyword) {
          contextFiles['seo-targets.md'] = buildSeoTargetsMd(brief);
        }
        const latestAudit = content.audits?.[content.audits.length - 1];
        if (latestAudit) {
          const auditMd = buildContentAuditMd(latestAudit);
          if (auditMd) contextFiles['content-audit.md'] = auditMd;
        }
        if (Object.keys(contextFiles).length > 0) {
          await timed(timings, 'pushContextFiles', () => writingEngine.pushContextFiles(sessionId, contextFiles));
        }
      } catch (err) {
        console.error('Context files push failed (non-fatal):', err.message);
      }
    };

    // 5. Brand voice + image style (non-fatal; both W2-b skippable).
    // Brand Voice QA (Dec 2026): the voice is the active brand voice merged
    // with the selected avatar, sent as a guide regenerated from their current
    // settings plus the checkable rules (C1/C2). No voice clears the old voice
    // of a reused session (it used to keep it). The brief's author
    // instructions are checked against the voice here too (C7).
    const taskBrandVoice = async () => {
      // A fan-out retried on a recreated session decides the warning again:
      // one computed against the dead session must not outlive a failed push
      // to the new one.
      voiceConflict = null;
      runVoiceRules = undefined;
      let sources;
      try {
        sources = await loadSessionVoice(content, avatarId, timings);
      } catch (err) {
        console.error('Brand voice lookup failed (non-fatal):', err.message);
        return;
      }
      try {
        const payload = await pushSessionVoice({ sessionId, sources, hashes, reused, skipped, timings });
        runVoiceRules = payload.rules || null;
        rememberVoiceAvatar(contentId, sessionId, sources.avatar);
        // Only once the session holds the voice: the warning says the AI
        // follows it.
        voiceConflict = sessionVoice.briefVoiceConflict(content.contentContext, payload.rules, {
          formalityFromAvatar: sessionVoice.avatarSetsFormality(sources.avatar),
        });
      } catch (err) {
        console.error('Brand voice push failed (non-fatal):', err.message);
      }

      // Image style: pushed (even empty) so a reused session is CLEARED when
      // the user removes the style — skipped only when unchanged for this
      // exact session.
      try {
        const style = sources.brandVoice?.imageStyle || '';
        const sh = pushHash(style);
        if (hashes.imageStyle === sh) {
          skipped.push('imageStyle');
        } else {
          await timed(timings, 'pushImageStyle', () => writingEngine.pushImageStyle(sessionId, style));
          hashes.imageStyle = sh;
        }
      } catch (err) {
        console.error('Image style push failed (non-fatal):', err.message);
      }
    };

    // 6. Plan-mode orchestration: mode + plan + CFS. Aggregated and non-fatal,
    //    EXCEPT a failed non-chat mode push, which aborts setup (see below).
    const taskPlanMode = () =>
      timed(timings, 'planModeContext', () => pushPlanModeContext(sessionId, content, timings, hashes, skipped, draftRun));

    // 7. Threads Phase 2: seed the session's conversation from the durable
    // thread (THE SEEDING INVARIANT). A session's history is valid only when
    // its `seeded` marker matches the active thread's identity AND covers its
    // newest durable message; otherwise re-seed. One rule covers: fresh
    // sessions, backend restarts (marker gone), thread switch / New
    // conversation (threadId mismatch), chat turns advancing the thread on a
    // separate session (seq stale), and sequential-run history wipes (their
    // sessions are never marked seeded). FATAL like document/brief — memory
    // is a contract now, not best-effort. The in-flight turn's user message
    // is excluded BY ORDERING (handlers append it after setupSession).
    const taskSeed = async () => {
      // P2 review BUG-1: sequential/parallel runs are OUTSIDE the memory
      // contract (D5) — the engine runs them on a nil baseline and full-
      // rewrites their session history afterward, DESTROYING any seed. The
      // old code seeded + marked them anyway; the wipe then hid behind a
      // current-looking marker and the NEXT freeform run skipped its re-seed
      // over gutted history (silent wrong memory, triggered by every slash
      // command). Non-memory runs skip seeding entirely (the engine would
      // never read it) and never set a marker — their fresh primary entry
      // stays unmarked, so the next freeform run re-seeds. Capture of these
      // runs into the thread is unaffected.
      if (!memoryRun) return;
      const stamp = await threadService.getActiveThreadStamp(contentId);
      if (!stamp) return; // flag off / no thread / empty — nothing to seed
      const e = contentSessionMap.get(contentId);
      const marker = e && e.sessionId === sessionId ? e.seeded : null;
      if (reused && marker && marker.threadId === stamp.threadId && marker.seq >= stamp.lastSeq) {
        skipped.push('seed');
        return;
      }
      const payload = await threadService.getReplayPayload(content._id);
      if (!payload || !payload.messages.length) return;
      try {
        await timed(timings, 'seedMessages', () => writingEngine.seedMessages(sessionId, payload.messages));
      } catch (err) {
        // Engine 409 = a run (typically a detached one still draining) holds
        // this warm session's single-flight lock. Pre-P2 the same collision
        // surfaced as the engine's friendly busy bounce at run start; keep
        // that UX — rewrite the message and let the handler map err.status.
        if (err.status === 409) {
          err.message = 'Another AI run is still working on this document. Wait for it to finish (or stop it), then try again.';
        }
        throw err;
      }
      // Review BUG-2: the marker records what was ACTUALLY REPLAYED
      // (payload.lastSeq = max fetched row seq), NOT the stamp. A concurrent
      // append can allocate its seq (bumping the stamp's counter) before its
      // row lands — a stamp-based marker would then claim coverage of a row
      // the seed never contained, and the skip check would hide that turn
      // from the warm session FOREVER. A lagging marker merely re-seeds next
      // run (3ms) — always err on the side of re-seeding.
      const eNow = contentSessionMap.get(contentId);
      if (eNow && eNow.sessionId === sessionId) {
        eNow.seeded = { threadId: payload.threadId, seq: payload.lastSeq };
      }
    };

    const tasks = [taskDocument, taskBrief, taskContextFiles, taskBrandVoice, taskPlanMode, taskSeed];
    return Promise.allSettled(tasks.map((task, i) => (!only || only.has(i) ? task() : undefined)));
  };

  let results = await runFanout();

  // A REUSED session the engine no longer holds → its (unskipped) pushes 404.
  // Recreate a fresh session and retry the fan-out ONCE. A fresh session starts
  // with EMPTY hashes so nothing is skipped (the doc/brief WILL be pushed and so
  // WILL surface a real 404, not silently skip) — and `reused=false` here means
  // the retry itself can never recurse. Only fires on the fatal (document/brief)
  // pushes; a genuine non-404 error still aborts.
  // Threads P2: the seed task (index 5) joins BOTH positional lists — a 404
  // from a reused-but-evicted session must trigger the recreate-retry, and a
  // seed failure is FATAL (running without contracted memory silently answers
  // as an amnesiac; the run would look fine and be wrong).
  const isGone = (r) => r.status === 'rejected' && r.reason?.status === 404;
  // results[4] (planMode) joins the list now that a non-chat pushMode is fatal.
  // It is the ONLY fatal push that is not hash-skippable when the mode changes,
  // so on a reused-but-evicted session with an unchanged document and no brief
  // keyword it can be the only 404 anyone sees — without it here, entering plan
  // mode on an evicted session would hard-fail instead of recreating.
  if (reused && (isGone(results[0]) || isGone(results[1]) || isGone(results[4]) || isGone(results[5]))) {
    console.warn(`[setup] engine session ${sessionId} gone (404) — recreating and retrying setup once`);
    contentSessionMap.delete(contentId);
    sessionId = await timed(timings, 'createSession', () => writingEngine.createSession());
    rememberSession(contentId, sessionId);
    hashes = (contentSessionMap.get(contentId).pushHashes ||= {}); // persist retry's hashes on the new entry
    skipped.length = 0;
    reused = false;
    results = await runFanout();
  }

  // B73/B36: a 5xx (or a dropped connection) on a FATAL push means the engine
  // session is alive but one write failed. Retry ONLY the failed fatal tasks,
  // ONCE, on the SAME session after a short pause. Not the 404 path above:
  // recreating would drop the warm session, reset every push hash and start
  // with another database write. Document push is last-writer-wins, brief is
  // an upsert, mode and seed are replace-style, so each is safe to repeat.
  const isFatalRejection = (r, i) =>
    r.status === 'rejected' && (i !== 4 || Boolean(r.reason?.fatalStep));
  const retryIdx = [0, 1, 4, 5].filter(
    (i) => isFatalRejection(results[i], i) && isTransientSetupFailure(results[i].reason),
  );
  if (retryIdx.length > 0) {
    console.warn(
      `[setup] transient failure on fatal push(es) [${retryIdx.map((i) => SETUP_TASK_NAMES[i]).join(',')}] ` +
      `for session ${sessionId}: ${retryIdx.map((i) => results[i].reason?.message).join(' | ')}. Retrying once on the same session`,
    );
    await new Promise((resolve) => setTimeout(resolve, setupRetryDelayMs()));
    const again = await runFanout(new Set(retryIdx));
    for (const i of retryIdx) results[i] = again[i];
  }

  // Preserve the old sequential fatality: document + brief failures abort
  // setup (thrown to the handler); everything else is internally non-fatal.
  // P2: + seed (results[5]) — see above.
  for (const i of [0, 1, 5]) {
    const r = results[i];
    if (r.status === 'rejected') {
      logSetupFailure(content, sessionId, SETUP_TASK_NAMES[i], r.reason, tSetup, timings);
      throw toSetupClientError(r.reason);
    }
  }
  // taskPlanMode (results[4]) is fatal only for a DELIBERATELY MARKED step —
  // today a non-chat mode that failed to reach the engine (modeTask), or a CFS
  // failure in plan mode, where every plan-building tool depends on it. Keying
  // on the marker rather than the index keeps unmarked rejections non-fatal, so
  // a crash added inside pushPlanModeContext later cannot silently become a
  // hard failure.
  if (results[4].status === 'rejected' && results[4].reason?.fatalStep) {
    logSetupFailure(content, sessionId, SETUP_TASK_NAMES[4], results[4].reason, tSetup, timings);
    throw toSetupClientError(results[4].reason);
  }

  console.log(
    `[timing] setupSession content=${content.contentNumber} reused=${reused} ` +
    `total=${Date.now() - tSetup}ms skipped=[${skipped.join(',')}] ${JSON.stringify(timings)}`
  );

  // QA N5/B34: non-fatal degradations the client should hear about. Today
  // only the context file system (CFS): outside plan mode the run proceeds
  // without the context tools, and that used to be visible only in our logs.
  const warnings = [];
  if (results[4].status === 'fulfilled' && results[4].value?.cfsUnavailable) {
    warnings.push(CONTEXT_UNAVAILABLE_WARNING);
  }
  // Brand Voice QA (C7): the brief asks for another perspective or the other
  // end of formality than the voice. {type:'warning', code:'voice_conflict'}.
  if (voiceConflict) warnings.push(voiceConflict);
  return { sessionId, markdown, warnings, ...(runVoiceRules !== undefined ? { voiceRules: runVoiceRules } : {}) };
}

// Brand Voice round 4 (M9): the stored line of a run the engine put back.
// The lead sentence of the editor's live line (EditorChatBar). Round 4
// verify (N7): no charge sentence, as for every typed-run row (p9 Y5): the
// next run replays this row as the model's own words.
const VOICE_REVERTED_LINE = "The AI's draft broke the voice rules, so the article was left as it was.";

// SSE event shapes for a context-file-system (CFS) failure (QA N5/B34).
// chat / agent (degraded run continues):
const CONTEXT_UNAVAILABLE_WARNING = Object.freeze({
  type: 'warning',
  code: 'context_unavailable',
  message: 'Some background context for this document could not be loaded, so the AI is working without your research notes and outline for this request.',
});
// plan mode (cannot run at all; the stream ends right after this event):
const CONTEXT_UNAVAILABLE_PLAN_ERROR = Object.freeze({
  type: 'error',
  code: 'context_unavailable',
  error: 'Plan mode is unavailable right now because the document context could not be loaded. Nothing was charged. Please try again in a few minutes.',
});

/** Write setup warnings as SSE events (after the 200 + headers went out). */
function writeSetupWarnings(res, warnings) {
  for (const w of warnings || []) {
    try { res.write(`data: ${JSON.stringify(w)}\n\n`); } catch { /* client gone */ }
  }
}

/**
 * A setup failure the client should see as a clean SSE error rather than a
 * raw 500 (QA N5/B34: plan-mode CFS failure). Returns true when handled.
 */
function answerSetupFailureAsSse(err, res) {
  if (err?.code !== 'context_unavailable' || res.headersSent) return false;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(`data: ${JSON.stringify(CONTEXT_UNAVAILABLE_PLAN_ERROR)}\n\n`);
  res.end();
  return true;
}

/**
 * Minimal session setup for the fast inline-edit path (R15 finding #2).
 *
 * The engine's InlineEdit only reads the pushed DOCUMENT to locate the selected
 * text — it never uses the brief / brand-voice / context-files / plan-mode that
 * full setupSession pushes (and ApplyInlineEdit persists to the engine's OWN
 * store, not via CFS, so no CFS push is needed either). Doing the full setup per
 * quick-action cost ~6-8 engine round-trips + 2-3 Mongo queries for nothing.
 *
 * Uses the SAME contentSessionMap as setupSession, so the session is shared with
 * chat/agent: a prior full setup's brief/brand-voice persist in the session, and
 * a fresh session simply doesn't need them for an inline edit. A later chat call
 * reuses this session and runs the full setup itself.
 *
 * Brand Voice QA (Dec 2026): `voice` ({ avatarId }) also pushes the session's
 * voice (pushLiteVoice). The inline edit's prompt reads it now, so it may no
 * longer rely on what a prior full setup left behind (a fresh session had no
 * voice at all, and an inline Rewrite kept the voice's never-use "you").
 */
async function setupSessionLite(content, { ownSession = false, voice = null } = {}) {
  const contentId = content._id.toString();
  let sessionId;

  // QA R9 3: ownSession = a one-shot session that never becomes the primary
  // (inlineEdit while an agent run holds the primary session).
  const existing = ownSession ? null : contentSessionMap.get(contentId);
  let reused = false;
  if (existing) {
    existing.lastUsed = Date.now();
    sessionId = existing.sessionId;
    reused = true;
  } else {
    // Signal: session creation is sub-second; without it a hung engine holds
    // the request on undici's ~300s default (first edit per content).
    sessionId = await writingEngine.createSession(AbortSignal.timeout(10000));
    if (ownSession) rememberSessionSecondary(contentId, sessionId);
    else rememberSession(contentId, sessionId);
  }

  // Push the current document so the engine can locate selectedText verbatim.
  // Signal: same rationale — every hop in this fast path is now bounded.
  const markdown = blocksToMarkdown(content.blocks || []);
  if (markdown) {
    try {
      await writingEngine.pushDocument(sessionId, markdown, AbortSignal.timeout(15000));
    } catch (err) {
      // 13b: mirror generate-image's stale-session recovery. A REUSED session
      // the engine no longer has (redeploy with a fresh store) 404s here;
      // without a retry the poisoned map entry is re-pinned via lastUsed and
      // every inline edit fails (falling back to chat) until reload. Drop the
      // entry, recreate, and re-push ONCE. Non-404s (and first-session
      // failures) propagate — the inline-edit handler 502s to the chat path.
      if (!reused || err.status !== 404) throw err;
      console.warn(`[inline-edit] engine session ${sessionId} gone (404) — recreating and retrying once`);
      contentSessionMap.delete(contentId);
      sessionId = await writingEngine.createSession(AbortSignal.timeout(10000));
      rememberSession(contentId, sessionId);
      await writingEngine.pushDocument(sessionId, markdown, AbortSignal.timeout(15000));
      reused = false;
    }
  }
  if (voice) await pushLiteVoice(content, sessionId, voice.avatarId, reused);
  // QA R12: fresh = this call made the session, so it holds nothing but the
  // document (Check again gives such a session the plan it needs).
  return { sessionId, markdown, fresh: !reused };
}

/**
 * Brand Voice QA (Dec 2026): the lite setup's voice push. The same voice as a
 * chat or agent run (the active brand voice, the selected avatar, the rules),
 * hash-skipped on the shared session, so a repeat edit costs the two lookups
 * and no engine call. Bounded like every hop of this path. Non-fatal: on a
 * failure the session keeps the voice it had, and the edit still runs.
 */
async function pushLiteVoice(content, sessionId, avatarId, reused) {
  const contentId = content._id.toString();
  try {
    const sources = await loadSessionVoice(content, avatarId);
    const entry = contentSessionMap.get(contentId);
    const hashes = entry && entry.sessionId === sessionId ? (entry.pushHashes ||= {}) : {};
    await pushSessionVoice({ sessionId, sources, hashes, reused, signal: AbortSignal.timeout(15000), tag: '[inline-edit]' });
    rememberVoiceAvatar(contentId, sessionId, sources.avatar);
  } catch (err) {
    console.warn(`[inline-edit] brand voice push failed (non-fatal): ${err.message}`);
  }
}

/**
 * Image-only session setup (R2b). The engine's direct /generate-image route
 * reads ONLY the session's image style — never the document, brief, brand
 * voice, plan, or CFS config that full setupSession pushes (8+ engine
 * round-trips + several Mongo queries per generation, all wasted).
 *
 * Same contentSessionMap as setupSession/setupSessionLite, so chat and image
 * generation share one engine session. Style is always pushed (even empty)
 * for the same reason as setupSession: a reused session should be CLEARED
 * when the user removes the workspace style. Best-effort: on a transient
 * push failure the engine keeps its previously persisted style for this
 * generation (self-corrects on the next successful push).
 */
async function setupSessionImage(content) {
  const contentId = content._id.toString();
  let sessionId;

  const existing = contentSessionMap.get(contentId);
  if (existing) {
    existing.lastUsed = Date.now();
    sessionId = existing.sessionId;
  } else {
    // 11d: bound session creation (sub-second) so a hung engine can't hold the
    // image path on undici's ~300s default — same rationale as setupSessionLite.
    sessionId = await writingEngine.createSession(AbortSignal.timeout(10000));
    rememberSession(contentId, sessionId);
  }

  try {
    // Brand Voice round 3: the article's own voice (or none) decides the style.
    const { brandVoice } = await contentVoice.resolveBrandVoice(content);
    // 11d: bound the style push too. Still best-effort (see the catch) — a
    // transient/timed-out push leaves the engine's previously persisted style.
    await writingEngine.pushImageStyle(sessionId, brandVoice?.imageStyle || '', AbortSignal.timeout(15000));
  } catch (err) {
    console.error('Image style push failed (non-fatal):', err.message);
  }

  return { sessionId };
}

/**
 * W5-b: ghost-text autocomplete session setup — the LIGHTEST of all the setup
 * variants. The engine's /complete reads NO document (only the optional
 * SEO-brief keyword already persisted in the session), so unlike
 * setupSessionLite this pushes NOTHING: it reuses the shared contentSessionMap
 * session if one exists (getting the keyword hint for free), else mints a BARE
 * session purely to satisfy the engine's requireSession gate. A later
 * chat/agent/inline-edit reuses this same session and runs the real setup — so
 * seeding a bare session here is harmless (rememberSession resets its push
 * hashes; the first real setup pushes everything).
 *
 * Returns the sessionId. Callers must handle a 404 from the engine (an evicted
 * reused session) by recreating a bare session and retrying once.
 */
async function setupSessionAutocomplete(content) {
  const contentId = content._id.toString();
  const existing = contentSessionMap.get(contentId);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing.sessionId;
  }
  const sessionId = await writingEngine.createSession(AbortSignal.timeout(10000));
  rememberSession(contentId, sessionId);
  return sessionId;
}

/**
 * Push mode + plan + CFS config to the Go session. M5 orchestration glue.
 *
 * Mode comes from Content.mode (persistent — Plan transition statics
 * update it via reconcile hooks). Plan comes from the proposed > draft >
 * approved fallback; null when no editable plan exists.
 *
 * The CFS push is gated on INTERNAL_API_KEY being set; without it, the
 * Go tools can't authenticate against /api/internal/cfs/* and would
 * fail mid-call. Better to fail loudly here than silently in the loop.
 */
async function pushPlanModeContext(sessionId, content, timings = {}, hashes = {}, skipped = [], draftRun = false) {
  // Bug #H fix: aggregate failures into one structured log line at the
  // end so a misconfigured session is visible in a single grep, not
  // spread across three separate errors. Includes sessionId + content
  // identifiers so the line is correlatable in multi-tenant logs.
  const failures = [];
  // Function-scoped: the aggregate failure log at the bottom reads `mode`.
  // It used to be declared inside modeTask, so that log threw a ReferenceError
  // on every failure path instead of printing — and because setupSession
  // swallowed this function's rejection entirely, the throw was invisible too.
  // Net effect: the CFS-misconfiguration error line this code exists to emit
  // has never once been logged.
  // QA R6 (N1): execute mode only for a draft run; any other run on an
  // article in execute mode is given chat mode (engineSessionMode).
  const mode = engineSessionMode(content, draftRun);

  // W2-a: the three pushes are independent engine session fields (mutex-
  // guarded per field; the run starts only after all pushes settle), so run
  // them concurrently. Each sub-task catches into failures[] as before.
  const modeTask = async () => {
    const allowed = MODE_ALLOWED_TOOLS[mode] || [];
    // W2-b: mode is engine-DB-hydrated — safe to skip when unchanged.
    const h = pushHash(JSON.stringify({ mode, allowed }));
    if (hashes.mode === h) {
      skipped.push('mode');
      return;
    }
    try {
      await timed(timings, 'pushMode', () => writingEngine.pushMode(sessionId, mode, allowed));
      hashes.mode = h;
    } catch (err) {
      // A failed mode push used to be a warning, which was harmless only while
      // the engine ignored session mode on the agent path. It does not any
      // more: RunFreeformAgent now picks its strategy FROM the mode, so a lost
      // push leaves the engine on its default (chat) while Mongo says plan or
      // execute — and the run proceeds under the WRONG contract. In plan mode
      // that means the document is writable when the user was promised it is
      // read-only, and UpdatePlan/ExitPlanMode are denied so no plan can ever
      // be produced. Silent, and indistinguishable from the feature simply not
      // working.
      //
      // Fatal only when the mode being pushed is NOT chat. The engine's own
      // default IS chat (state.NewSession), so a lost chat push leaves the
      // session in exactly the state we wanted — failing the run there would
      // block the common path for no gain.
      // QA R6 (N1): also fatal for the chat mode given to a non-draft run on
      // an article in execute mode. Its reused session may still be in
      // execute mode from a draft run, and would draft the outline.
      // QA R9 8: also fatal when the article is still in plan mode (chat is
      // pushed for one with content, engineSessionMode), or this session was
      // last pushed a mode other than chat (hashes.mode is set only after a
      // successful push, so a set one here is plan or execute): such a reused
      // session would plan an article whose plan was just closed.
      if (mode !== 'chat' || content.mode === 'execute' || content.mode === 'plan' || !!hashes.mode) {
        err.fatalStep = 'pushMode';
        throw err;
      }
      failures.push({ step: 'pushMode', error: err.message });
    }
  };

  const planTask = async () => {
    // Plan resolution mirrors planController.get: proposed > draft > approved.
    let plan = null;
    try {
      plan = await Plan.findProposed(content._id);
      if (!plan) plan = await Plan.findDraft(content._id);
      if (!plan && content.activePlanId) {
        plan = await Plan.findById(content.activePlanId);
      }
    } catch (err) {
      failures.push({ step: 'planLookup', error: err.message });
    }

    // QA B98: the article's title rides along, for the H1 of a plan draft.
    const goPlan = plan ? toGoPlan(plan, { articleTitle: content.title }) : null;
    // W2-b: plan is engine-DB-hydrated — safe to skip when unchanged. The
    // lookup above still runs every turn (the plan can change server-side);
    // only the engine round-trip is elided.
    const h = pushHash(JSON.stringify(goPlan));
    if (hashes.plan === h) {
      skipped.push('plan');
      return;
    }
    try {
      await timed(timings, 'pushPlan', () => writingEngine.pushPlan(sessionId, goPlan));
      hashes.plan = h;
    } catch (err) {
      failures.push({ step: 'pushPlan', error: err.message });
    }
  };

  // A CFS failure is FATAL in plan mode and only in plan mode.
  //
  // Plan mode's entire tool allowlist is CFS-dependent (registry.go modeRules):
  // ListContext/ReadContext/GrepContext are CFS by definition, and UpdatePlan,
  // AddSource and ExitPlanMode all refuse outright without a config. What is
  // left is web search and AskUserTool — nothing that can produce a plan. So a
  // plan run without CFS cannot succeed; it can only spend the user's turn
  // budget discovering that, one tool rejection at a time.
  //
  // Measured: three consecutive runs, 5-9 turns each, every turn erroring with
  // "the session has no CFS configuration", zero sections produced, and nothing
  // said to the user beyond a generic no-proposal. Failing setup costs one
  // clear error instead.
  //
  // NOT fatal for chat or execute: both keep their write/edit tools when CFS is
  // down (chat denies only the plan-edit tools, execute only the plan tools), so
  // they degrade rather than break. Failing them would take the common paths
  // down over context that merely enriches them.
  const throwIfPlanMode = (step, cause) => {
    if (mode !== 'plan') return;
    const message = cause instanceof Error ? cause.message : String(cause);
    const err = new Error(
      `Plan mode requires the context file system, and it is unavailable (${step}: ${message}). ` +
      'Every plan-building tool depends on it, so the run cannot proceed.'
    );
    err.fatalStep = step;
    // Carry the HTTP status THROUGH the wrapper. setupSession's recreate-retry
    // keys off reason.status === 404, and a fresh Error() drops it — so without
    // this, wrapping an evicted-session 404 in a friendlier message is exactly
    // what stops it being recognised as an evicted session. CFS is never
    // hash-skipped, so it 404s on every evicted reuse and is the likeliest push
    // to hit this.
    if (cause instanceof Error && cause.status) err.status = cause.status;
    // QA N5/B34: a stable code so the run handlers can answer the client with
    // a clean SSE error (friendly copy) instead of a raw 500 the UI stalls on.
    err.code = 'context_unavailable';
    throw err;
  };
  // Outside plan mode a CFS failure degrades the run instead of failing it;
  // reported back to setupSession so the handler can warn the client.
  let cfsUnavailable = false;

  const cfsTask = async () => {
    // CFS config — required for Go's context tools. NEVER hash-skipped: the
    // engine does not rehydrate it after a restart (memory-only), so a skip
    // could silently disable the context tools for the whole run.
    const apiKey = process.env.INTERNAL_API_KEY;
    const expressBaseUrl = process.env.EXPRESS_INTERNAL_BASE_URL ||
      process.env.PUBLIC_BASE_URL ||
      'http://localhost:4001';
    if (!apiKey) {
      failures.push({ step: 'cfsConfig', error: 'INTERNAL_API_KEY not set — context tools will be unavailable' });
      cfsUnavailable = true;
      throwIfPlanMode('cfsConfig', 'INTERNAL_API_KEY is not set');
      return;
    }
    // Workspace number is denormalized only on Workspace, not Content —
    // do one targeted lookup to resolve it.
    let workspaceNumber = 0;
    try {
      const ws = await Workspace.findById(content.workspaceId).select('workspaceNumber');
      if (ws) workspaceNumber = ws.workspaceNumber;
    } catch (err) {
      failures.push({ step: 'workspaceLookup', error: err.message });
    }

    try {
      await timed(timings, 'pushCFSConfig', () => writingEngine.pushCFSConfig(sessionId, {
        baseUrl: expressBaseUrl,
        apiKey,
        workspaceNumber,
        contentNumber: content.contentNumber || 0,
      }));
    } catch (err) {
      failures.push({ step: 'pushCFSConfig', error: err.message });
      cfsUnavailable = true;
      throwIfPlanMode('cfsConfig', err);
    }
  };

  // allSettled, not all: modeTask now THROWS for a non-chat mode, and a
  // Promise.all would short-circuit past the aggregate log below — losing the
  // plan/CFS diagnostics for exactly the run that failed hardest. Collect
  // everything, log once, then rethrow the fatal one.
  const settled = await Promise.allSettled([modeTask(), planTask(), cfsTask()]);
  const rejected = settled.filter((r) => r.status === 'rejected');
  // Prefer the MARKED error rather than the first rejection. modeTask happens
  // to be first in the array today, so `find` would pick it — but only by
  // accident of ordering. If a sibling ever rejects too (planTask's toGoPlan
  // is outside its try, for one) and the array is reordered, the unmarked
  // error would shadow the marked one, setupSession's fatalStep check would
  // not match, and a lost plan-mode push would go back to being silent — the
  // exact bug this change exists to kill.
  const fatal = rejected.find((r) => r.reason?.fatalStep) || rejected[0];

  if (failures.length > 0 || fatal) {
    // CFS/config failures silently disable the plan-mode context tools (the
    // engine's ListContext/ReadContext/etc. go unavailable), so surface those
    // at error level — a misconfigured deployment must be greppable, not
    // buried among warnings. Other push failures stay at warn.
    const hasCfsFailure = failures.some(
      (f) => f.step === 'cfsConfig' || f.step === 'pushCFSConfig',
    );
    const logFn = hasCfsFailure || fatal ? console.error : console.warn;
    logFn('[setupSession] plan-mode push had failures', {
      sessionId,
      contentId: content._id,
      contentNumber: content.contentNumber,
      mode,
      failures,
      ...(fatal && { fatal: fatal.reason?.message }),
    });
  }

  // Rethrow so the caller can see it at all. Whether it ABORTS setup is
  // setupSession's call, and it aborts only for fatalStep === 'pushMode' —
  // an unmarked rejection here (a crash in one of the siblings) surfaces as a
  // logged failure and is then swallowed, exactly as it was before.
  if (fatal) throw fatal.reason;
  return { cfsUnavailable };
}

/**
 * QA R8 N19: refuse an AI run whose editor is behind the stored article
 * (aiRunLock.staleBase). Answers 409 in the save conflict's own shape
 * (contentRevision.conflictBody) with code STALE_DOCUMENT, so the editor
 * resolves it exactly like a conflicting save: merge, or Load latest / Keep
 * mine. Nothing was run or reserved.
 * `releaseLock` drops the lock this run took and is awaited BEFORE the answer:
 * the editor runs again as soon as it has the stored copy, and that run must
 * find the document free.
 * @returns {Promise<boolean>} true when it answered (the caller returns)
 */
async function answerStaleRunBase(req, res, content, releaseLock) {
  const stale = await aiRunLock.staleBase(Content, content._id, {
    baseRevision: req.body?.baseRevision, writerId: req.body?.writerId,
  });
  if (!stale) return false;
  await releaseLock();
  console.warn(`[ai] refusing run on a stale editor copy content=${content.contentNumber} `
    + `editor=${req.body.baseRevision} stored=${Number(stale.revision) || 0}`);
  res.status(409).json({
    ...conflictBody(require('./contentController').toClientContent(stale), stale.lastWriter),
    code: 'STALE_DOCUMENT',
    message: aiRunLock.STALE_MESSAGE,
  });
  return true;
}

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/chat
// SSE streaming chat — streams thinking_delta, text_delta, tool events,
// and final draft/patch events so the UI can show live progress.
// ─────────────────────────────────────────────────────────────
const chat = async (req, res) => {
  let creditTxId = null;
  let threadLockKey = null; // P4: released in the finally
  // QA B86 (chat): the document lock a chat turn holds while it streams, and
  // whether the stream began (edits are applied live from then on).
  let aiHold = null;
  let chatStreamStarted = false;
  const tReq = Date.now(); // W0: request-start reference for [timing] lines
  // Threads Phase 1: backend-minted run identifier (no engine runId exists) —
  // the CORRELATION id linking this run's thread appends (user + assistant +
  // side-channels). Not a dedup key: each append site fires at most once per
  // request, and a browser retry is genuinely a new run (it re-charges).
  const runId = crypto.randomUUID();
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // QA R9 8: an open plan on an article with content is closed first.
    const planClosed = (await planClosure.closeIfArticleHasBody(content)).closed;

    const { prompt, avatarId, displayLabel } = req.body;
    // QA B33: text-deliverable commands (/meta-description) want the reply,
    // never an edit. Strict boolean — anything else is a normal chat turn.
    const replyOnly = req.body?.replyOnly === true;
    // trim(): a whitespace-only prompt would persist a blank thread row that
    // 400s every future compact AND seed (P3 lifecycle review BUG-2).
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'prompt is required' });
    }

    // QA B24 follow-up: a chat turn that can write an uncounted (never
    // analyzed) draft must pass the article limit like Auto-write does; the
    // slot is counted below only if the turn actually wrote. replyOnly turns
    // never write, so they are never blocked.
    if (!replyOnly) {
      const room = await checkPendingRoom(content);
      if (!room.ok) return res.status(429).json(room.payload);
    }

    // QA B86 (chat): a chat turn edits the document live, so it takes the same
    // document lock as /ai/agent (services/aiRunLock): other tabs and teammates
    // get 409 AI_RUN_ACTIVE on body saves meanwhile. Only when the editor named
    // its writer id; never for a replyOnly turn (it cannot write); never over a
    // lock that is already in force (an agent run keeps its own).
    // QA R8 N19: taken HERE, before the session is set up (setup pushes the
    // stored document to the engine; a save from another tab during it used
    // to slip in under the turn), and the turn starts only on the revision
    // its editor has. Nothing is set up, reserved or recorded for a refused
    // turn; the finally releases the lock on every early exit.
    if (!replyOnly) {
      aiHold = await aiRunLock.holdForStream(Content, content._id, {
        runId, writerId: req.body?.writerId, userId: req.user?.userId,
      });
      if (await answerStaleRunBase(req, res, content, async () => { if (aiHold) await aiHold.release(); })) return;
    }

    // Set up Writing Engine session. Threads P2: chat is STATELESS — a fresh
    // one-shot session per turn (never collides with a detached agent run's
    // single-flight lock), seeded from the durable thread by the setup fan-out
    // so it still has full conversation memory. `secondary` keeps it out of
    // the primary slot (pre-fix, every chat turn truncated agent memory).
    const { sessionId, warnings: setupWarnings, voiceRules: chatVoiceRules } = await setupSession(content, { avatarId, secondary: true });
    // W2-b: poison the doc-write marker until this run completes cleanly — a
    // crashed run must not leave a stale 0 that would let the next setup skip
    // the document push while the engine's copy is ahead of the FE's.
    recordRunDocWrites(content._id.toString(), sessionId, -1);

    // Pre-deduct credits before starting the stream
    if (req.creditContext?.deductionEnabled) {
      try {
        const result = await creditService.preDeduct(
          req.creditContext.orgId, req.user.userId,
          req.creditContext.estimatedCredits,
          req.creditContext.featureKey,
          { contentId: content._id.toString(), feature: 'aiChat', workspaceId: req.creditContext.workspaceId }
        );
        creditTxId = result.transactionId;
      } catch (creditErr) {
        // D2: 402 only for a genuine shortfall; busy → 503 credits_busy.
        return answerCreditReserveFailure(res, creditErr, { scope: 'ai.chat.credits', runId });
      }
    }

    // Threads Phase 1: record the user turn POST-GATE (a 402/400-bounced
    // request must not write a phantom prompt) and pre-run (a mid-run crash
    // must not lose it). Best-effort — appendMessage never throws.
    // P4: hold the thread-write lock across the whole user→assistant span so
    // an archive/activate can't split the pair across threads.
    threadLockKey = content._id.toString();
    lockThreadWrites(threadLockKey);
    const thread = await threadService.getOrCreateActiveThread(content, req.user?.userId);
    await threadService.appendMessage(thread, {
      kind: 'user',
      text: prompt,
      displayText: typeof displayLabel === 'string' ? displayLabel : '',
      meta: {
        runId, sessionId, userId: req.user?.userId || null, channel: 'chat',
        ...userOriginMeta(req.body?.origin, '', displayLabel),
        // QA R9 5 (N26): a chat-mode command (/meta-description) works on the
        // whole article; its bubble shows that and the words typed with it.
        ...(req.body?.origin === 'command' ? {
          scopeKind: 'whole', scopeLabel: 'Whole article',
          ...(commandScope.storedInstruction(req.body) ? { instruction: commandScope.storedInstruction(req.body) } : {}),
        } : {}),
      },
    });

    // AbortController tied to the client request so that if the browser
    // disconnects (user pressed Stop / Esc), we abort the fetch to the Go
    // engine — which in turn cancels the handler's r.Context(), stopping
    // the query loop mid-turn.
    const abortCtrl = new AbortController();
    let clientDisconnected = false;
    req.on('close', () => {
      clientDisconnected = true;
      abortCtrl.abort();
    });
    // QA R5 E1: the chat lock protects THIS tab's live edits while it streams.
    // Once the tab is gone (an in-app exit, a reload, a closed tab) nobody is
    // left to save them, so the lock goes at once and the reopened editor can
    // save. The request listener above never fires (utils/clientGone), so its
    // abort and refund have never run; turning them on is a billing decision
    // (it would refund a turn that already wrote), so only the lock uses the
    // real signal here. The response only (no request fallback): the request
    // keeps its own listener above.
    let chatClientGone = false;
    onClientGone(null, res, () => {
      chatClientGone = true;
      if (aiHold) aiHold.release();
    });

    // Start streaming request to the engine (Phase 4: tier preset → model set)
    const preset = await resolvePreset(req);
    const tConnect = Date.now();
    const chatRes = await writingEngine.sendChatMessageStream(sessionId, prompt, abortCtrl.signal, preset, {
      replyOnly,
      // QA R9 8: no planning tools on an article with content.
      ...(planClosure.engineArticleHasBody(content) ? { articleHasBody: true } : {}),
    });
    console.log(`[timing] ai.chat engine-connect=${Date.now() - tConnect}ms (request+${Date.now() - tReq}ms)`);

    // Set up SSE headers for the client
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (planClosed) res.write(`data: ${JSON.stringify(planClosure.planClosedEvent())}\n\n`); // QA R9 8

    // Raw byte pipe — forward Go engine SSE stream directly to the client.
    // All event transformation (document_diff → patch/draft) is now handled
    // client-side in EditorChatBar.tsx.
    writeSetupWarnings(res, setupWarnings);
    // QA R9 4: the run id this turn's row is stored under, so an Undo in the
    // editor can be stored with it (POST /ai/run-state). An older editor
    // ignores the event.
    // Brand Voice round 4: the rules the server used for this turn (as the
    // agent route's session_init), for the voice check of /meta-description
    // candidates. Absent when the setup could not tell.
    res.write(`data: ${JSON.stringify({ type: 'run_info', runId, ...(chatVoiceRules !== undefined ? { voiceRules: chatVoiceRules } : {}) })}\n\n`);

    const reader = chatRes.body.getReader();
    const usageTap = makeUsageTap({ articleMode: content.mode || 'chat' });
    chatStreamStarted = true;

    let firstByteAt = 0; // W0: time-to-first-engine-byte
    const processEvents = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstByteAt) {
          firstByteAt = Date.now();
          console.log(`[timing] ai.chat first-engine-byte=+${firstByteAt - tReq}ms (from request start)`);
        }
        // The tap returns the bytes to forward: the engine's own, except that
        // an `error` event's text is replaced with writer-facing copy.
        const out = usageTap.addChunk(Buffer.from(value));
        if (out.length) res.write(out);
      }
      const tail = usageTap.flush();
      if (tail.length && !clientDisconnected && !res.writableEnded) res.write(tail);
    };

    // Cancel reader on abort (belt-and-braces — the fetch signal already
    // aborts the upstream, but cancel() releases the reader lock cleanly).
    abortCtrl.signal.addEventListener('abort', () => {
      reader.cancel().catch(() => {});
    });

    try {
      await processEvents();
    } catch (streamErr) {
      if (clientDisconnected || abortCtrl.signal.aborted) {
        console.log('[chat-sse] stream aborted by client disconnect');
        // Refund credits on client abort
        if (creditTxId) {
          creditService.refund(creditTxId).catch((e) =>
            console.error('[credit] chat abort refund failed:', e.message)
          );
          creditTxId = null;
        }
      } else {
        throw streamErr;
      }
    }

    // QA B86 (chat): the stream is over. Edits were applied live and are saved
    // by this same tab, so keep the lock for the short grace (released by the
    // owner's first body save); a turn that wrote nothing releases it at once.
    if (aiHold) aiHold.end({ wrote: usageTap.snapshot().docWrites > 0 });

    // Stream completed — settle to the ACTUAL chat cost (computeSettlement):
    // a reply that wrote nothing to the document is free; one that wrote is
    // Table 2's ≤8K = 1 / above = 2, measured on the largest single turn. The
    // gate reserved 2 (the max), so settle refunds the rest.
    // p9 follow-up (integration N4): kept for the stored row; a refunded or
    // never-taken reservation costs 0.
    let chatCharge = 0;
    if (creditTxId) {
      const snap = usageTap.snapshot();
      const { credits, reason } = computeSettlement({
        kind: 'chat',
        reserved: req.creditContext?.estimatedCredits ?? 0,
        stopReason: snap.stopReason,
        // A replyOnly turn writes nothing by contract: the frontend does not
        // apply its diffs, and the backend never persists engine documents
        // (the editor's autosave is the only path to Mongo). So even an older
        // engine that ignores reply_only and emits a document_diff bills 0.
        wrote: !replyOnly && snap.docWrites > 0,
        documentChanged: snap.documentChanged, // QA B81: net-zero edits charge 0
        tokens: snap.maxTurnInputTokens,
        tier: req.creditContext?.tier,
      });
      if (reason !== 'chat') console.log(`[credit] chat settled ${credits} (${reason}) run=${runId}`);
      closeReservation(creditTxId, credits, 'chat');
      chatCharge = credits;
      creditTxId = null;
    }
    // QA B24 follow-up: the first chat turn that writes an uncounted draft
    // counts its article slot (atomic, once; a no-op for counted docs). A
    // disconnected turn was refunded above and is not counted either.
    // p9 last round (Y1): awaited (once per draft) so the turn knows it used an
    // article; its lines then never say "not charged" alone.
    let chatArticleUsed = null;
    if (!replyOnly && !clientDisconnected && usageTap.snapshot().docWrites > 0
        && content.articleQuotaState === 'pending') {
      const slot = await claimArticleSlot(content, { enforce: false }).catch((e) => {
        console.error('[article-quota] chat claim failed (non-fatal):', e.message);
        return null;
      });
      if (slot && slot.counted) chatArticleUsed = articleKindOf(content.articleQuotaCtx);
      if (chatArticleUsed && !chatClientGone && !res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({ type: 'article_used', kind: chatArticleUsed })}\n\n`);
        } catch { /* client gone */ }
      }
    }

    console.log(`[timing] ai.chat stream-total=${Date.now() - tReq}ms`);
    // W2-b: gate the next setup's document-push skip on whether THIS run
    // wrote to the engine-side document.
    recordRunDocWrites(content._id.toString(), sessionId, usageTap.snapshot().docWrites);
    persistUsage(req, content, usageTap, 'chat', { sessionId, runId, aborted: clientDisconnected });
    // Threads Phase 1: record the assistant turn at the single convergence
    // point (success AND client-abort funnel here; hard errors go to the
    // outer catch and deliberately append nothing — D6, the replay shaper
    // seals a dangling user message).
    {
      const t = usageTap.snapshot();
      let finalText = usageTap.finalAssistantText();
      // Review BUG-2 (chat variant): a tool-only chat reply that edited the
      // doc but narrated nothing still gets an honest assistant row.
      // QA B33: a replyOnly turn's diffs are never applied, so the thread
      // must not claim edits either.
      const appliedWrites = replyOnly ? 0 : t.docWrites;
      if (!finalText && !clientDisconnected && appliedWrites > 0) {
        // Parenthetical reported speech — see runSummaryLine.
        finalText = runSummaryLine(appliedWrites, t.stopReason);
      }
      // Review CAVEAT-5: a client-aborted chat reply is partial — mark it.
      if (finalText && clientDisconnected) {
        finalText += '\n\n(response interrupted before completion)';
      }
      if (finalText) {
        await threadService.appendMessage(thread, {
          kind: 'assistant',
          text: finalText,
          meta: {
            runId, sessionId, channel: 'chat',
            model: t.model, tokensIn: t.inputTokens, tokensOut: t.outputTokens,
            docWrites: appliedWrites, stopReason: t.stopReason, turns: usageTap.turnCount(),
            charged: chatCharge,
            ...(chatArticleUsed ? { articleUsed: chatArticleUsed } : {}),
          },
        }, content); // re-resolve target if the thread was archived mid-run
      } else {
        // Phase 7: same gap as the agent convergence — a chat turn that spent
        // turns but persisted no reply (client aborted before any text, and no
        // document writes to trigger the run-summary fallback) would otherwise
        // cost nothing against the conversation's budget.
        await threadService.recordTurns(thread, usageTap.turnCount());
      }
      if (usageTap.steeringWasApplied() && thread) {
        threadService.markSteersApplied(thread._id, tReq);
      }
      // P3: compaction trigger — detached (never delays the response, never
      // throws; failures retry after a later run).
      void threadService.maybeCompactThread(content);
    }
    if (!clientDisconnected) res.end();
  } catch (err) {
    // Refund credits on error
    if (creditTxId) {
      creditService.refund(creditTxId).catch((e) =>
        console.error('[credit] chat error refund failed:', e.message)
      );
    }

    // AbortError from fetch when client disconnected — silent.
    if (err.name === 'AbortError') {
      console.log('[chat-sse] upstream fetch aborted');
      return;
    }
    console.error('AI chat error:', err);
    if (answerSetupFailureAsSse(err, res)) return;
    if (!res.headersSent) {
      // P2 (review CAVEAT-1): a seed-409 (busy warm session) surfaces as the
      // SAME SSE busy event the engine's own single-flight bounce produces —
      // the FE already renders that as its neutral busy chip. An HTTP 409
      // would hit the generic !res.ok throw → red error bubble.
      if (err.status === 409) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ type: 'error', code: 'busy', error: clientPresenter.ERROR_COPY.busy.message })}\n\n`);
        return res.end();
      }
      // B09: never answer with the raw cause ("Writing Engine: push brief
      // failed (500)"). Stable code + plain copy; the cause is in the log.
      // engine4xxCode: an engine 4xx here is a failed start (setup push), not
      // "that run is no longer active"; nothing is reserved at that point.
      return clientPresenter.sendError(res, err, { scope: 'ai.chat', engine4xxCode: 'ai_start_failed' });
    }
    res.write(`data: ${JSON.stringify(clientPresenter.sseErrorEvent(clientPresenter.presentError(err, { scope: 'ai.chat.stream' })))}\n\n`);
    res.end();
  } finally {
    if (threadLockKey) unlockThreadWrites(threadLockKey); // P4
    // QA B86 (chat): an error path. A stream that began may have applied edits
    // the tab still has to save (grace); one that never began has nothing.
    if (aiHold && !aiHold.done) {
      if (chatStreamStarted) aiHold.end({ wrote: true });
      else aiHold.release();
    }
  }
};

// R9: clamp client-supplied agent budgets. The engine derives its turn budget
// from maxIterations (MaxTurns = maxIter*3+10 freeform, maxIter+10 sequential),
// so an uncapped value lets a single flat-priced (10-credit) request buy an
// enormous turn budget. The 16 ceiling matches the highest value any real
// slash command sends (/research, /facts), so legitimate commands are
// unaffected; only abusive values are clamped. targetScore is bounded to a
// sane band (the only value commands send is 80; default is 75).
const AGENT_MAX_ITERATIONS = 16;
const AGENT_TARGET_SCORE_MIN = 50;
const AGENT_TARGET_SCORE_MAX = 90;
function clampAgentBudget(maxIterations, targetScore) {
  const iter = parseInt(maxIterations, 10) || 5;
  const score = parseInt(targetScore, 10) || 75;
  return {
    safeIterations: Math.min(Math.max(iter, 1), AGENT_MAX_ITERATIONS),
    safeTargetScore: Math.min(Math.max(score, AGENT_TARGET_SCORE_MIN), AGENT_TARGET_SCORE_MAX),
  };
}

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/agent
// SSE streaming — agent writes/edits, streams progress
// ─────────────────────────────────────────────────────────────
const agent = async (req, res) => {
  let creditTxId = null;
  // W4-b/c: hoisted so the catch can clean the in-flight registry (content
  // itself is block-scoped to the try). myRunEntry is hoisted too so the catch
  // can identity-check before deleting (a shadowing same-content run must stay).
  let runRegistryKey = null;
  let myRunEntry = null;
  // Phase 3: hoisted for the same reason — the catch settles an image run to
  // the images it already bought instead of refunding them, and needs both the
  // billing class and the stream's observed image count to do it.
  let billingAction = null;
  let usageTap = null;
  let threadLockKey = null; // P4: released in the finally
  // QA B74/B86: hoisted so the finally can release the document lock and stop
  // the durable-stop poll on every exit path.
  let aiLock = null; // { contentId, review, ended }
  let runWatch = null; // interval handle
  // p9 follow-up (E2E E7): resolves once the run is settled, with what a Stop
  // kept and cost; POST /ai/stop answers with it. Hoisted so the catch can
  // release a waiting stop request too.
  let resolveRunSettled = () => {};
  // QA R9 4: a command run whose editor reads the run's last message from the
  // server; the outer catch stores a minimal failed row for it.
  let failedRowCtx = null;
  const tReq = Date.now(); // W0: request-start reference for [timing] lines
  // Threads Phase 1: backend-minted run identifier (see chat).
  const runId = crypto.randomUUID();
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // QA R9 8: an open plan on an article with content is closed before any
    // gate, so no command is paused by it (B99). Skipped while another run
    // holds the article; that run's busy answer then comes below.
    const planClosed = (await planClosure.closeIfArticleHasBody(content)).closed;

    // allowedTools is deliberately NOT destructured: the body's tool list is
    // never read. resolveAgentRun below is the only source of a whitelist.
    // `mode` is deliberately absent too: every read below uses runGate.mode,
    // the canonicalized value, so no code path can re-derive a different
    // answer from the raw field.
    const { goal, targetScore, maxIterations, avatarId, displayLabel, commandName } = req.body;
    if (!goal || typeof goal !== 'string') {
      return res.status(400).json({ error: 'goal is required' });
    }

    // Phase 2 enforcement: the server, not the browser, decides what a run may
    // do. Sequential runs need a known, non-disabled commandName (whitelist
    // comes from the server registry, verbatim); the no-command case is legal
    // only for the plan-approve article write, verified from server-side
    // content state; freeform forwards no tools at all. Checked before the
    // shadow guard, credit hold and thread append — a refused run costs
    // nothing and leaves no trace.
    const runGate = resolveAgentRun(req.body, content, systemSettings.getSettings().disabledAgentCommands);
    if (!runGate.ok) {
      // Log it: with no admin UI for the disabled list and a frontend whose
      // own gate is a build-time literal, this line is the only way an
      // operator sees enforcement firing or spots a drifted deploy.
      // COMMAND_MISCONFIGURED in particular is a pure config bug.
      console.warn(`[agent] refusing run content=${content.contentNumber} `
        + `code=${runGate.code} command=${JSON.stringify(req.body?.commandName ?? null)} `
        + `mode=${JSON.stringify(req.body?.mode ?? null)}`);
      return res.status(runGate.status).json({ error: runGate.error, code: runGate.code });
    }
    // QA B44: an editing command while a plan is open. The engine refuses
    // these ("autonomous agent cannot run while session is in plan mode"), but
    // only after a session was set up, credits were reserved and the user's
    // message was appended to the thread, and it said so in engine words.
    // Refused here instead, before all of that, in the writer's words.
    // Freeform messages are not refused: in plan mode they refine the plan.
    // QA R9 8: only a new article can be in plan mode now. With content (its
    // close skipped as busy), the busy or lock refusal below answers instead.
    if (runGate.mode === 'sequential' && content.mode === 'plan' && !hasArticleBody(content.blocks)) {
      console.warn(`[agent] refusing command in plan mode content=${content.contentNumber} `
        + `command=${JSON.stringify(req.body?.commandName ?? null)}`);
      return res.status(409).json({
        error: 'This article has a plan in progress, so commands that edit the article are paused. '
          + 'Write the draft from the plan or discard the plan, then run the command again.',
        code: 'PLAN_MODE_ACTIVE',
      });
    }
    const enforcedTools = runGate.allowedTools;

    // Durable-storage pre-flight for image-capable runs.
    //
    // REACHABILITY, so nobody mistakes this for the durability guarantee: on a
    // default config NOTHING reaches it. /image is the only command whose
    // whitelist carries an image tool, it ships disabled and is 403'd above,
    // COMMAND_IMAGE_PASS is empty, and freeform/plan-write forward no tools at
    // all. Those other paths — freeform (the editor's Auto-write), chat,
    // skills, actions, the parallel runner — no longer mint images either:
    // they are granted an image budget of zero, so the engine hides the image
    // tools from them entirely. The engine's REQUIRE_DURABLE_IMAGES, which removes the image
    // tools from the registry at startup, is the control that covers all six
    // TOOL paths — not POST /ai/generate-image, which mints an image directly
    // and is deliberately left ungated as a per-image-billed user action;
    // this block is the nicer error for the day /image is enabled, and it
    // deliberately ALLOWS engine-memory + backend-B2, which the engine-side
    // switch refuses.
    //
    // Without B2 the engine stores generated images in memory: they are served
    // from the engine's own host and expire within the hour. THIS tier is the
    // one that can judge it, because it also knows whether the rescue exists —
    // contentController re-hosts /api/images/ links to the backend's bucket
    // when a document is saved. So: refuse only when NEITHER side is durable,
    // which is the configuration where every generated image is guaranteed to
    // break. An unknown engine answer (health blip) is never treated as
    // "not durable" — that would refuse legitimate work over a timeout.
    if (IMAGE_TOOLS.some((t) => enforcedTools?.includes(t)) || runGate.imagePass) {
      const caps = await writingEngine.getEngineCapabilities();
      if (caps.imageStorage === 'memory' && !imageStorage.isEnabled()) {
        console.warn(`[agent] refusing image-capable run content=${content.contentNumber}: `
          + 'engine image storage is ephemeral and the backend has no B2 fallback');
        return res.status(503).json({
          error: 'Image generation is unavailable right now. This server has nowhere durable to store images, so they would stop loading within the hour. Your document is unchanged.',
          code: 'IMAGE_STORAGE_UNAVAILABLE',
        });
      }
    }
    // Forward the CANONICAL mode, never req.body.mode: the engine dispatches
    // on an exact `mode == "sequential"` comparison, so a raw "SEQUENTIAL"
    // would route to the freeform agent while this tier treated it as a
    // slash command.
    const safeMode = runGate.mode;
    // The plan draft run ("Write the draft", Continue writing, Auto-write),
    // whichever shape the editor sent it in (mode "execute", or the old
    // sequential/no-command), and only on an article in execute mode (server
    // state). QA R6 (N1): a typed message is never one.
    const draftRun = isDraftRun(runGate, content, req.body);

    // Article count-gate (Phase 6): runs classified as articleGenerate consume
    // the article allowance on RE-generation. Classification is content-aware:
    // plan-execute runs under a not-yet-generated approved plan are the plan's
    // article write (SERVER-side state — unspoofable), alongside the client-
    // declared auto-write intent and unknown sequential commands. Check BEFORE
    // any session/credit work so a blocked run does nothing. AT-1: the honest
    // write path hard-blocks past the allowance regardless of credit balance;
    // the finite-pool pricing is only the spoof backstop (AT-2). The slot is
    // consumed at COMPLETION and only if the run actually wrote the document.
    // Pricing launch A5: a typed message that asks for the whole article
    // ("write the full article", "rewrite the whole article") is an article
    // run, count-gated like Auto-write. The writing engine's own classifier
    // reads the message (1.5 s budget); on any failure the run keeps its
    // ordinary price and the post-run backstop below may still count it.
    // Only the server's answer is read, never a client field.
    const typedReading = await typedRequestKind(req.body, runGate, content, draftRun);
    const typedRun = !!typedReading; // a typed edit, kill switch on (A5 backstop)
    const typedKind = typedReading ? typedReading.kind : null;
    billingAction = classifyAgentRun(req.body, content, { requestKind: typedKind });
    req.typedArticleRequest = TYPED_ARTICLE_KINDS.has(typedKind) && billingAction === 'articleGenerate';
    if (TYPED_ARTICLE_KINDS.has(typedKind) && billingAction === 'articleGenerate') {
      console.log(`[agent] typed whole-article request (${typedKind}) billed as an article content=${content.contentNumber}`);
    }
    // A5 review: on an almost empty article a typed message the classifier
    // reads as nothing in particular, or could not read, may still write the
    // whole article. It keeps its edit price but must pass the article limit
    // first (fail closed); it counts only if the engine reports a
    // whole-article run (backstop below).
    const typedStubGated = billingAction === 'inlineAction' && typedStubNeedsGate(typedReading);
    if (typedStubGated) req.typedArticleRequest = 'stub';
    let typedGate = null;
    // SLOT enforcement (review BLOCKER-1): a spoofed mode/commandName can
    // lower the PRICE — an accepted, pool-bounded floor — but must NEVER
    // bypass the article allowance or the plan's one-generation stamp. QA R6
    // (B91, N1): only a draft run writes an outline's draft (every other run
    // reaches the engine in chat mode), and a draft run under an unwritten
    // outline always classifies articleGenerate. So a question, a typed edit
    // or /grammar on such an article is an ordinary run and is never refused
    // by the article limit; they used to be the outline's article write.
    // Known accepted limits: (a) the allowance check→increment is TOCTOU like
    // the platform-wide requireQuota pattern — two concurrent re-gens can land
    // used=limit+1 once, then block; (b) pricing launch A5: typed freeform
    // runs that ask for (or write) the whole article are counted by the
    // engine's reading (above and the backstop after the run).
    const slotGated = billingAction === 'articleGenerate';
    let articleGate = null;

    // Conversations Phase 8: refuse rather than SHADOW a live run.
    //
    // activeAgentRuns.set() on an occupied key silently orphans whatever was
    // there. The victim is usually a DETACHED run still draining server-side:
    // once its entry is replaced it becomes unreachable — /ai/run-status reports
    // nothing active, /ai/stop 409s because the sessionId no longer matches, and
    // the 30-minute TTL sweep can never abort it. It keeps writing the document
    // with no way to see or stop it.
    //
    // Continue is clicked at exactly the moment such a twin may still be
    // draining, which turns a rare race into a routine one. The frontend guards
    // too, but per-tab only — a second tab, or a detached run from a closed one,
    // reaches here regardless.
    //
    // Checked HERE, before setupSession, the credit hold and the user-row
    // append: a refused run must cost nothing and leave no trace. Guarding after
    // those (as the first cut did) still burned a session setup and left a
    // dangling user message that the replay shaper later seals as an
    // "interrupted" turn the user never actually made.
    //
    // The AbortController is created here, above the reservation, because the
    // registry entry carries abort() and that entry now goes in BEFORE
    // setupSession. The close handler that drives `detached` is still installed
    // further down, once the state it writes to exists.
    const abortCtrl = new AbortController();
    runRegistryKey = content._id.toString();
    {
      const live = activeAgentRuns.get(runRegistryKey);
      if (live) {
        console.warn(`[agent] refusing to shadow a live run content=${content.contentNumber} `
          + `existing=${live.runId} incoming=${runId}`);
        runRegistryKey = null; // that entry is not ours — the finally must not free it
        return res.status(409).json({
          error: 'Another AI run is still working on this document. Wait for it to finish (or stop it), then try again.',
          code: 'busy',
        });
      }

      // Per-USER in-flight cap. The guard above is per DOCUMENT, so one user
      // could hold N simultaneous runs across N documents — N engine sessions,
      // N image budgets, N credit holds — and the only other limiter is a
      // per-IP request-rate limit, which counts starts rather than in-flight
      // work and is shared by everyone behind a NAT.
      //
      // Counted from the same map, in the same synchronous step as the check
      // and reserve below: an await here would reopen exactly the
      // check-then-act window the comment underneath warns about.
      const uid = req.user?.userId ? String(req.user.userId) : null;
      if (uid) {
        let mine = 0;
        for (const entry of activeAgentRuns.values()) {
          if (entry.userId === uid) mine++;
        }
        if (mine >= MAX_RUNS_PER_USER) {
          console.warn(`[agent] refusing run content=${content.contentNumber} user=${uid}: `
            + `${mine} runs already in flight (cap ${MAX_RUNS_PER_USER})`);
          runRegistryKey = null; // nothing reserved — the finally must not free it
          return res.status(429).json({
            error: `You already have ${mine} AI runs going. Wait for one to finish, then try again.`,
            code: 'TOO_MANY_RUNS',
          });
        }
      }
    }
    // RESERVE the slot in the same synchronous step as the check above.
    //
    // The check alone was not a guard, it was check-then-act: it read the map
    // here and registered ~100 lines and FIVE awaits later — setupSession's 6-8
    // engine round trips, the credit pre-deduct, the thread read, the user-row
    // append. Two requests arriving inside that multi-second window both saw an
    // empty map, both passed, and the second orphaned the first — exactly the
    // failure this block exists to prevent, and Continue makes it routine by
    // being clicked while a twin may still be draining. Node runs a handler to
    // its first await without interleaving, so has()+set() with no await between
    // them is atomic and the window closes.
    //
    // sessionId and markdownBefore are filled in below, once setupSession
    // returns. Readers are unaffected: /ai/stop and /ai/stop-revert already
    // reject any entry whose sessionId does not match the caller's, which is how
    // they behaved during this window when there was no entry at all.
    myRunEntry = {
      sessionId: null,
      markdownBefore: '',
      startedAt: Date.now(),
      revertIntent: false,
      abort: () => abortCtrl.abort(),
      // Threads P1 review (CAVEAT-8): lets side-channel appends (steer/
      // clarify/plan-confirm) correlate their rows to the run they landed in
      // — sessionId alone is ambiguous (freeform reuses sessions across runs).
      runId,
      // Owner, for the per-user in-flight cap above. Entries are removed on
      // completion and swept after AGENT_RUN_TTL_MS, so the count self-heals
      // even if a run dies without cleaning up.
      userId: req.user?.userId ? String(req.user.userId) : null,
      // p9 follow-up (E7): { charged, kept } once settled (see stopRun).
      settled: new Promise((resolve) => { resolveRunSettled = resolve; }),
    };
    activeAgentRuns.set(runRegistryKey, myRunEntry);

    // QA B86 + review (leftover 1): the document lock (services/aiRunLock) is
    // taken HERE, atomically and only when free, before any session, credit or
    // thread work. The registry check above only sees runs on this process; a
    // run from another tab or a teammate that holds the lock (this process or
    // another one) refuses this run the same way: 409, code "busy". Nothing has
    // been reserved yet, and the finally frees the registry slot.
    // A run with no writer id (old frontend) takes no lock, as before.
    {
      const got = await aiRunLock.tryAcquire(Content, content._id, { runId, writerId: req.body.writerId, userId: req.user?.userId });
      if (got.status === 'busy') {
        console.warn(`[agent] refusing run: document locked by another AI run content=${content.contentNumber} `
          + `holder=${got.runId} incoming=${runId}`);
        return res.status(409).json({ error: aiRunLock.RUN_BUSY_MESSAGE, code: 'busy' });
      }
      if (got.status === 'acquired') aiLock = { contentId: content._id, review: false, ended: false };
    }
    // QA R8 N19: with the lock held, the run must start on the revision its
    // editor has. A save from another tab that landed before the lock (its
    // tab-hide flush) left this tab a revision behind; the engine was then
    // given the stored document, the tab applied the result to its older copy
    // and its save was a certain 409 (edits lost, run charged). Refused here,
    // before any session, credit or thread work: the lock is released before
    // the answer, the finally frees the registry slot, and the editor loads
    // or merges the stored copy and sends the run again.
    if (await answerStaleRunBase(req, res, content, async () => {
      if (aiLock) await aiRunLock.release(Content, aiLock.contentId, runId);
      aiLock = null;
    })) return;

    // The article allowance is checked AFTER the shadow guard, not before.
    // Ordered the other way, a free-tier document at its article limit with a
    // run already in flight answered the second request with "You've used all 3
    // articles included in the free plan" — reporting a permanent, plan-level
    // condition for what is actually a transient one that clears the moment the
    // running job finishes. Still before any session, credit or thread work, so
    // a blocked run does nothing; checkArticleAllowance is read-only (the
    // increment lives in commitArticleGeneration), and the finally frees the
    // slot this reserved.
    if (slotGated) {
      articleGate = await checkArticleAllowance(req, content);
      if (articleGate.blocked) {
        // QA B91: the draft of an approved outline that has not been written
        // yet is refused here (other runs are not slot-gated, R6). When the
        // article already has a draft, POST /plan/withdraw puts it back on
        // the outline that draft came from, and the editor offers that from
        // this answer.
        const planWithdrawable = isPlanArticleWrite(content) && !articleGate.slotPending && !articleGate.isFirstGen;
        return res.status(429).json(planWithdrawable ? { ...articleGate.payload, planWithdrawable: true } : articleGate.payload);
      }
    } else {
      // A5 review: a typed message on a stub that may write the article.
      if (typedStubGated) {
        typedGate = await checkArticleAllowance(req, content);
        if (typedGate.blocked) {
          console.warn(`[agent] typed message on an almost empty article refused at the article limit content=${content.contentNumber}`);
          return res.status(429).json(typedGate.payload);
        }
      }
      // QA B24 follow-up: a non-article run (freeform rewrite, slash command)
      // can still write a never-counted draft end to end; it must pass the
      // limit, and it counts the slot on completion if it wrote.
      const room = await checkPendingRoom(content);
      if (!room.ok) return res.status(429).json(room.payload);
    }

    // QA R9 5: the part of the article the writer picked ("Apply to"), checked
    // against the saved blocks before any session, credit or thread work. A
    // part that is no longer there is refused, free, and leaves no trace
    // (like the stale-base refusal above, whose lock release this mirrors).
    const scopeGate = commandScope.resolveRunScope({
      scope: req.body.scope, content, commandName: safeMode === 'sequential' ? commandName : '',
    });
    if (!scopeGate.ok) {
      console.warn(`[agent] refusing run: ${scopeGate.payload.code} content=${content.contentNumber} command=${JSON.stringify(commandName ?? null)}`);
      if (aiLock) await aiRunLock.release(Content, aiLock.contentId, runId);
      aiLock = null;
      return res.status(scopeGate.status).json(scopeGate.payload);
    }

    // B66: a planning message that states a limit ("6 to 8 sections", "1,800
    // words") is recorded on the draft plan BEFORE the plan is pushed, so the
    // engine's completeness check and the approve gate both honour it.
    // Best-effort: a failure here must never block the run.
    if (content.mode === 'plan' && safeMode === 'freeform') {
      await require('../services/writerConstraints').applyWriterConstraints(content, goal);
    }

    // Set up Writing Engine session (reuse for conversation memory in freeform
    // mode). P2: memoryRun mirrors isFreeform — sequential runs are outside
    // the memory contract (D5): no seed (the engine wipes it), no marker.
    const isFreeform = safeMode === 'freeform';
    const { sessionId, markdown: markdownBefore, warnings: setupWarnings, voiceRules: runVoiceRules } = await setupSession(content, { avatarId, reuseSession: isFreeform, memoryRun: isFreeform, draftRun });
    // Complete the reservation placed above. Until this line the entry holds the
    // slot but matches no sessionId, so stop/stop-revert correctly report "no
    // matching run in flight" rather than acting on a run that has not started.
    myRunEntry.sessionId = sessionId;
    myRunEntry.markdownBefore = markdownBefore || '';
    // W2-b: poison the doc-write marker until this run completes cleanly (see chat).
    recordRunDocWrites(content._id.toString(), sessionId, -1);

    // Pre-deduct credits before starting the stream
    if (req.creditContext?.deductionEnabled) {
      try {
        const result = await creditService.preDeduct(
          req.creditContext.orgId, req.user.userId,
          req.creditContext.estimatedCredits,
          req.creditContext.featureKey,
          { contentId: content._id.toString(), feature: 'aiAgent', workspaceId: req.creditContext.workspaceId }
        );
        creditTxId = result.transactionId;
      } catch (creditErr) {
        // D2: 402 only for a genuine shortfall; busy → 503 credits_busy. The
        // finally frees the registry slot and the document lock either way.
        return answerCreditReserveFailure(res, creditErr, { scope: 'ai.agent.credits', runId });
      }
    }

    // QA B74: durable run record (services/aiRunLedger). A review run is one
    // whose edits the editor holds until the stream ends (sequential mode) and
    // whose editor said it will report the outcome; only those can have their
    // reservation held for the outcome. An old frontend sends no outcomeAck
    // and is settled at stream end exactly as before.
    const reviewRun = safeMode === 'sequential' && req.body.outcomeAck === true;
    // QA R9 4 (SPEC-R9 G5): the editor reads this command run's last message
    // from the server (the run_end event) and applies its held edits whenever
    // that message says some landed, also after an engine error. Billing and
    // held-edit rules that rest on that (nothing charged for discarded held
    // edits within the daily cap, the small fee past it, 2-credit commands
    // held) apply only then. An older editor keeps today's rules.
    const runEndRun = reviewRun && !draftRun && typeof commandName === 'string' && !!commandName && req.body.runEndAck === true;
    const ledgerOn = await aiRunLedger.startRun({
      runId, contentId: content._id, workspaceId: content.workspaceId, userId: req.user?.userId,
      sessionId, mode: safeMode, billingClass: billingAction, reviewRun,
    });
    // QA B86: the document lock was taken before session setup (see above).
    if (aiLock) aiLock.review = reviewRun;

    // Threads Phase 1: record the user turn POST-GATE (article-gate 429 and
    // credit 402 bounces above must not write phantom prompts), pre-run.
    // `text` = the full engineered goal (the replay source); `displayLabel` =
    // what the FE bubble showed ('/auto-optimize'). Best-effort, never throws.
    // P4: thread-write lock across user→assistant appends (covers the
    // pre-registration window AND the post-registry-delete tail — the
    // registry is removed at the W4-b V3 point ~100 lines before the append).
    threadLockKey = content._id.toString();
    lockThreadWrites(threadLockKey);
    const thread = await threadService.getOrCreateActiveThread(content, req.user?.userId);
    // userAppended feeds the convergence bump's CONTIGUITY check (P2 review
    // BUG-2) — the marker may only advance across rows this run itself wrote.
    const userAppended = await threadService.appendMessage(thread, {
      kind: 'user',
      text: goal,
      displayText: typeof displayLabel === 'string' ? displayLabel : '',
      meta: {
        runId, sessionId, userId: req.user?.userId || null, channel: 'agent',
        commandName: typeof commandName === 'string' ? commandName.slice(0, 64) : '',
        ...userOriginMeta(req.body?.origin, commandName, displayLabel),
        // QA R9 5 (N26): the bubble shows the scope and the typed words, live
        // and after a reload. A typed scope is added when the engine reads it.
        ...(commandName && commandScope.storedInstruction(req.body) ? { instruction: commandScope.storedInstruction(req.body) } : {}),
        ...scopeGate.meta,
      },
    });
    if (runEndRun && userAppended) failedRowCtx = { thread, content, sessionId }; // QA R9 4

    // W4-c-2 DETACHED RUNS: a passive client disconnect (tab close / navigate
    // away) no longer aborts the engine — the run keeps going server-side and
    // the user catches up on reopen (run-status → engine-content reconcile).
    // An EXPLICIT Stop / Stop&Revert instead reaches the server out-of-band
    // (POST /ai/stop[-revert]), which calls the registry's abort().
    // p9 last round (Y6): the editor sends that request and closes this stream
    // in the same tick, and the close needs no auth, so the close is USUALLY
    // seen first: the run is marked detached, then the stop aborts it. The
    // stop still decides how the run ends (myRunEntry.userStopped,
    // revertIntent, discardIntent), so either order gives the same Stop
    // answer, charge and stored row; the one difference is that a detached
    // run releases the lock at its end instead of keeping the grace
    // (markEnded), and the "stopped" outcome the editor posts releases it
    // anyway (a probe of both orders: Y-REVIEW Y6). clientDisconnected then
    // stays false: every check below that reads it also reads
    // abortCtrl.signal.aborted, and the final res.end() is a no-op on the
    // closed response.
    // QA R5 E1: seen on the RESPONSE (utils/clientGone). This listened on
    // req.on('close'), which never fires once the body is parsed, so no exit
    // (an in-app exit, a reload, a closed tab) was ever a detach, and the end
    // of the run kept the lock for the departed tab's writer id for its grace
    // (the reopened editor's saves were refused 409 AI_RUN_ACTIVE meanwhile).
    // Only a stop sets clientDisconnected: below it also means "the writer
    // stopped it", and a detached run that finishes is delivered, not stopped.
    let clientDisconnected = false;
    let detached = false;
    onClientGone(req, res, () => {
      if (abortCtrl.signal.aborted) clientDisconnected = true;
      else detached = true;
    });

    // W4-b/c: the in-flight run is already registered — the reservation above
    // IS the registration, completed with its sessionId once setupSession
    // returned. Every read and delete below is identity-checked against
    // myRunEntry rather than trusting whatever currently occupies the key
    // (mirrors the W2 session guard), so a finishing run can never delete or
    // read a different run's entry. The finally releases the slot on any early
    // return (a 402 credit bounce) that exits before the normal delete.

    // Start agent — returns a raw SSE response from the Writing Engine
    // mode: "freeform" (default, Claude Code-style) or "sequential" (legacy phases)
    const agentPreset = await resolvePreset(req);
    const { safeIterations, safeTargetScore } = clampAgentBudget(maxIterations, targetScore);
    const tConnect = Date.now();
    // QA B64: a draft run is sized by the engine from the plan, not by the
    // editor's default of 5 iterations (see engineAgentParams).
    const engineParams = engineAgentParams(runGate, content, safeIterations, req.body);
    const agentRes = await writingEngine.startAgent(
      sessionId, goal, safeTargetScore, engineParams.maxIterations, abortCtrl.signal, enforcedTools, engineParams.mode, agentPreset, runGate.imagePass, runGate.imageBudget, runGate.editPolicy,
      // A run that writes the whole article has no word-loss budget (a
      // regenerated draft may be shorter than the one it replaces).
      billingAction === 'articleGenerate' ? 1 : undefined,
      // QA R9 8: no planning tools on an article with content (the article's
      // own writes keep theirs).
      // QA R9 5: the command's scope, as line spans or "typed".
      { articleHasBody: planClosure.engineArticleHasBody(content, { articleWrite: billingAction === 'articleGenerate' || engineParams.draftRun }), ...(scopeGate.engineScope ? { scope: scopeGate.engineScope } : {}) },
    );
    console.log(`[timing] ai.agent engine-connect=${Date.now() - tConnect}ms (request+${Date.now() - tReq}ms)`);

    // If the client already detached during the engine-connect await, the socket
    // is dead — skip the header + session_init writes (they'd hit a closed
    // response) but let the run continue detached below.
    if (!detached && !res.writableEnded) {
      // Set up SSE headers for the client
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      // Emit session_init event so frontend knows the sessionId for mid-run actions
      // runId (QA B74): what the editor reports the run's outcome against.
      // QA R9 5: a picked scope rides along (a typed one comes as the engine's run_scope).
      // Brand Voice round 4: the voice and writer rules the server used for
      // this run (GET /ai/voice's `rules` shape), so the editor checks the
      // run against them, not against a voice it loaded earlier. Absent when
      // the setup could not tell.
      res.write(`data: ${JSON.stringify({ type: 'session_init', sessionId, runId, ...(scopeGate.sessionScope ? { scope: scopeGate.sessionScope } : {}), ...(runVoiceRules !== undefined ? { voiceRules: runVoiceRules } : {}) })}\n\n`);
      writeSetupWarnings(res, setupWarnings);
      // QA R9 8: this request closed the article's open plan; the editor re-reads it.
      if (planClosed) res.write(`data: ${JSON.stringify(planClosure.planClosedEvent())}\n\n`);
    }

    // Raw byte pipe — forward Go engine SSE stream directly to the client.
    // All event transformation (document_diff → patch/draft) is now handled
    // client-side in EditorChatBar.tsx. This eliminates per-event JSON
    // parse/serialize overhead for text_delta and thinking_delta events.
    const reader = agentRes.body.getReader();
    // QA R6 (set F item 2): a review run's edits wait in the editor until the
    // stream ends; its engine-error line must not say they were kept.
    usageTap = makeUsageTap({ holdsEdits: reviewRun, absorbErrors: runEndRun }); // QA R9 4: run_end says how it ended

    let firstByteAt = 0; // W0: time-to-first-engine-byte
    const processEvents = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          // An unterminated last line the tap was still holding.
          const tail = usageTap.flush();
          if (tail.length && !detached && !res.writableEnded) {
            try { res.write(tail); } catch { detached = true; }
          }
          break;
        }
        if (!firstByteAt) {
          firstByteAt = Date.now();
          console.log(`[timing] ai.agent first-engine-byte=+${firstByteAt - tReq}ms (from request start)`);
        }
        // The tap returns the bytes to forward: the engine's own, except that
        // an `error` event's text is replaced with writer-facing copy.
        const buf = usageTap.addChunk(Buffer.from(value));
        // W4-c-2: once the client has detached, its socket is dead — keep
        // DRAINING the engine stream (so the run finishes and usage is tallied)
        // but stop forwarding to the closed response (a write would throw
        // EPIPE / ERR_STREAM_WRITE_AFTER_END).
        if (buf.length && !detached && !res.writableEnded) {
          try {
            res.write(buf);
          } catch (writeErr) {
            // Client vanished between the close event and this write — treat
            // the rest of the run as detached and keep draining the engine.
            detached = true;
          }
        }
      }
    };

    // Cancel reader on abort (explicit Stop / Stop&Revert only — a passive
    // detach never aborts, so the reader keeps draining to completion).
    abortCtrl.signal.addEventListener('abort', () => {
      reader.cancel().catch(() => {});
    });

    // QA B74: honour a DURABLE stop request. /ai/stop only reaches this run
    // directly when it lands on this process while the registry entry is live;
    // otherwise it is written to the run record and picked up here. The same
    // tick keeps the document lock (QA B86) alive while the stream is.
    if (ledgerOn || aiLock) {
      let ticks = 0;
      let polling = false;
      runWatch = setInterval(async () => {
        ticks++;
        if (aiLock && ticks % Math.round(aiRunLock.HEARTBEAT_MS / RUN_WATCH_MS) === 0) {
          aiRunLock.extend(Content, aiLock.contentId, runId);
        }
        if (!ledgerOn || polling || abortCtrl.signal.aborted) return;
        polling = true;
        try {
          const stop = await aiRunLedger.readStopRequest(runId);
          if (stop && !abortCtrl.signal.aborted) {
            console.log(`[agent] durable stop request honoured run=${runId} discard=${stop.discard}`);
            myRunEntry.userStopped = true;
            if (stop.discard) myRunEntry.discardIntent = true;
            abortCtrl.abort();
          }
        } finally {
          polling = false;
        }
      }, RUN_WATCH_MS);
      if (typeof runWatch.unref === 'function') runWatch.unref();
    }

    // W4-b: the stop-revert endpoint sets revertIntent on THIS entry (identity
    // via sessionId match) while the stream is live. Read it off myRunEntry —
    // the object stop-revert mutated — not a re-get, so a concurrent same-content
    // run that shadowed the key can't feed us its markdownBefore/revertIntent.
    const runEntry = myRunEntry;

    // W4-c-2: distinguishes a run that ran to completion (detached or attached)
    // from one cut short by an explicit Stop — drives the run record's `aborted`
    // flag that the catch-up UI reads to decide "finished" vs "was stopped".
    let streamCompleted = false;
    try {
      await processEvents();
      streamCompleted = true;
    } catch (streamErr) {
      if (clientDisconnected || abortCtrl.signal.aborted) {
        console.log('[agent-sse] stream aborted by explicit stop');
        // Refund when nothing was written (review BLOCKER-2) OR when the user
        // EXPLICITLY stopped-and-reverted (W4-b): the doc edits stream to the
        // client BEFORE completion, so a silent "read until the final
        // document_diff, then drop the connection" must never refund — but a
        // declared revert also restores the ENGINE document below.
        const revertNow = !!myRunEntry.revertIntent;
        const abortTotals = usageTap.snapshot();
        const wroteBeforeAbort = abortTotals.docWrites > 0;
        // Images already generated are spend we cannot take back, and they
        // are billed PER IMAGE by the provider. A slash command generates
        // every image BEFORE it embeds any, so "no document write yet" was
        // true for a run that had already bought eight images — stopping
        // there refunded the credits in full. A revert restores the document;
        // it cannot un-buy an image, so it does not excuse this either.
        const spentImages = (abortTotals.images || 0) > 0;
        // QA B04 (owner decision): a run that wrote NOTHING is free, images
        // included. Only a run that wrote and then reverted still has to have
        // bought no images to be refunded; otherwise it settles below.
        if (creditTxId && (!wroteBeforeAbort || (revertNow && !spentImages))) {
          creditService.refund(creditTxId).catch((e) =>
            console.error('[credit] agent abort refund failed:', e.message)
          );
          creditTxId = null;
        }
      } else {
        throw streamErr;
      }
    }

    if (runWatch) { clearInterval(runWatch); runWatch = null; }
    // QA B74: a stop or discard that was recorded durably but that the poll
    // above did not get to before the stream ended still counts.
    if (ledgerOn && reviewRun && !myRunEntry.discardIntent) {
      const lateStop = await aiRunLedger.readStopRequest(runId);
      if (lateStop) {
        myRunEntry.userStopped = true;
        if (lateStop.discard) myRunEntry.discardIntent = true;
      }
    }
    // A review run holds its edits in the editor until the stream ends, so a
    // Stop there keeps nothing: the writer did not receive the edits. It is
    // settled like a revert that wrote (the small inlineAction fee) and the
    // engine copy is restored. Never honoured for a run that applies edits
    // live, where a plain Stop keeps the partial work.
    const discardFinal = reviewRun && !!myRunEntry.discardIntent;
    // Re-read after the stream ended — the flag is now authoritative.
    const revertFinal = !!myRunEntry.revertIntent || discardFinal;
    // W4-b (review V3): delete the entry HERE, before the awaited settle/
    // commit below. A concurrent stop-revert POST landing during that await
    // then deterministically 409s (no matching in-flight run) instead of
    // setting an intent this handler has already read past. W4-c-2 review:
    // identity-guarded — only clear the key if it's still OURS, so a
    // same-content run that shadowed it (and is still live) is left intact.
    if (activeAgentRuns.get(runRegistryKey) === myRunEntry) activeAgentRuns.delete(runRegistryKey);

    // Stream completed — settle the deduction. Most agent runs cost a fixed
    // amount per mode (== the reserved estimate), so settle() refunds 0; an
    // /image run is the exception and settles DOWN to the images it produced
    // (Phase 3). Either way it must be settle(),
    // NOT a direct findByIdAndUpdate on the primary tx: a multi-pool deduction
    // (e.g. 100 credits spanning subscription+general) creates sibling pending
    // txs sharing a groupId; marking only the primary leaves the siblings
    // 'pending' for the orphan-sweep to later REFUND — silently under-charging.
    // settle() claims the whole group and fires the low-balance check.
    // Did this run actually write the document? Server-observed from the SSE
    // stream — document_diff ONLY, never document_update or draft, which mean
    // the mutating tool ran and changed nothing (see makeUsageTap) — an articleGenerate
    // run that only talked (e.g. a question asked in execute mode before "write
    // it") settles down to inlineAction cost and never consumes a slot.
    // Brand Voice round 4 (M9): a run the engine put back (its new text
    // still broke the voice after the repair) wrote nothing that stayed: no
    // charge, no article slot, nothing kept.
    const voiceRevertedRun = !!usageTap.snapshot().voiceReverted;
    const wroteDocument = usageTap.snapshot().docWrites > 0 && !voiceRevertedRun;
    // QA R6 (set F item 2): a review run (a slash command; the editor holds
    // its edits until the stream ends) that wrote and then ended on an engine
    // error the editor stops at. The editor never applies those edits, old or
    // new, yet the run settled `reserved_errored` at the full price under the
    // line "Edits already made are kept". Nothing reached the writer: it is
    // settled like a run they did not receive (computeSettlement's reverted
    // rule: the small edit fee for a run that wrote, 0 when its edits netted
    // out), never offered again, and its lines say nothing was applied.
    // Server-observed, so the daily cap on client-reported discards does not
    // apply.
    // QA R9 4: settled at 0 now (computeSettlement notReceived, SPEC-R9 G2),
    // and never for a runEndAck editor, which reads on past the error and
    // applies what landed (the run_end event says it), so nothing is undelivered.
    const undeliveredFinal = reviewRun && !runEndRun && wroteDocument && !revertFinal && !!usageTap.snapshot().editorStopsAtError;
    // The writer did not receive this run's edits: reverted, or never applied.
    const notReceived = revertFinal || undeliveredFinal;
    let settledAtStreamEnd = null; // QA B74: null when held (or nothing reserved)
    let heldAtStreamEnd = false; // p9 follow-up: the charge is decided later (outcome or hold timeout)
    // QA B81 + R5 integration (F9): {charged, full} when a command settled at
    // the small edit fee; the stored command line carries the same sentence
    // the editor shows live.
    let settledFee = null;
    // QA R9 4: why the run cost what it did, for its last message (runEnd.js
    // chargeLine), and what a held run costs once applied.
    let chargeWhy = '';
    let heldFull = null;

    if (creditTxId) {
      // computeSettlement owns the rules (see its header). In short:
      //  - nothing written → 0, every class (QA B04 owner decision; this used
      //    to settle a no-write articleGenerate to inlineAction and every other
      //    no-write run to its full reservation);
      //  - /image → run base + images actually produced (Phase 3);
      //  - a reverted run that WROTE → inlineAction (W4-b review V1: a full
      //    refund let a hostile client keep the streamed article for free);
      //  - otherwise the flat reservation.
      // No article slot is consumed by a revert or a no-write run either way.
      const snap = usageTap.snapshot();
      const settleWith = (reverted) => computeSettlement({
        kind: 'agent',
        billingClass: billingAction,
        reserved: req.creditContext?.estimatedCredits ?? 0,
        stopReason: snap.stopReason,
        wrote: wroteDocument,
        images: snap.images || 0,
        reverted,
        tier: req.creditContext?.tier,
        // QA B81: a run whose edits net out to nothing charges 0.
        documentChanged: snap.documentChanged,
        // QA B54: a command that changed something but delivered none of what
        // it is for (/external-link with no new link) settles to the small fee.
        deliverable: commandDeliverable(commandName, myRunEntry.markdownBefore, usageTap.lastDocumentContent()),
        // QA R9 4 (G2): the server saw that nothing reached the article: free.
        notReceived: undeliveredFinal,
        // Brand Voice QA D4: a /writer-tone run that changed no word (only
        // formatting) is free.
        wordsChanged: commandWordsChanged(commandName, myRunEntry.markdownBefore, usageTap.lastDocumentContent()),
        // ce10 Major 5: a run that could not finish is free (rule 2e), unless
        // the command's outcome says every unit asked for was delivered.
        deliveredInFull: deliveredInFullOf(usageTap.outcome()),
      });
      let { credits, reason } = settleWith(revertFinal || undeliveredFinal);
      if (myRunEntry.revertIntent && credits > 0 && reason.startsWith('reverted')) chargeWhy = 'reverted'; // QA R9 4: today's fee, stated
      // Brand Voice QA D4: its last message says why it was free. Not for a run
      // the writer did not receive (its line already says nothing changed).
      if (credits === 0 && !notReceived && String(reason).startsWith('no_word_change')) chargeWhy = 'no_word_change';
      // Review (abuse): a Stop on a review run settles like a revert only while
      // the user has reduced settlements left today and the server has not seen
      // the edits saved (aiRunLedger.reducedForRun). Past that it settles what
      // a plain Stop cost before the discard existed. An explicit Stop and
      // revert is not part of this: its price is unchanged.
      // QA R9 final review bill-01: an /image run that bought images keeps base
      // plus images (G2), so it takes the older branch, which never lowers it.
      const boughtImages = billingAction === 'imageGenerate' && (snap.images || 0) > 0;
      if (discardFinal && !myRunEntry.revertIntent && runEndRun && !boughtImages) {
        // QA R9 4 (G2): the writer stopped a run whose edits were held, so
        // nothing reached the article: free within the daily cap on reduced
        // settlements, past it (or once its edits were saved) the small fee,
        // never the full price. The run's last message names the fee and why.
        const plain = settleWith(false);
        if (plain.credits > 0) {
          const capFee = resolveCredits('inlineAction', { tier: req.creditContext?.tier });
          const r = await aiRunLedger.reducedForRun(runId, req.user?.userId, { full: plain.credits, fee: 0, capFee });
          credits = r.charged;
          reason = `discarded${r.note ? `:${r.note}` : ''}`;
          chargeWhy = r.note === 'daily_limit_fee' || r.note === 'save_landed_fee' ? r.note : '';
        } else {
          credits = 0;
        }
      } else if (discardFinal && !myRunEntry.revertIntent) {
        const plain = settleWith(false);
        if (credits < plain.credits) {
          const r = await aiRunLedger.reducedForRun(runId, req.user?.userId, { full: plain.credits, fee: credits });
          if (!r.reduced) {
            credits = plain.credits;
            reason = `${plain.reason}:${r.note || 'not_reduced'}`;
          }
        }
      }
      // ce10 B-fee: a 25-credit command or a draft that wrote and then hit a
      // limit pays the small fee. Its last message says so.
      if (credits > 0 && reason === 'unfinished_fee') chargeWhy = 'unfinished_fee';
      if (reason !== 'reserved') console.log(`[credit] agent settled ${credits} (${reason}) class=${billingAction} run=${runId}`);
      // QA B74: a review run that finished does not settle yet. The
      // reservation stays pending until the editor says what happened to the
      // edits (POST /ai/run-outcome): applied keeps this price, discarded /
      // stopped / save_failed settles to the small fee, and silence settles
      // this price when the hold times out. Any failure to record the hold
      // falls back to settling now, as before. A detached run is held too (the
      // reopened editor's catch-up reports it, see isHoldable); the hold is
      // the credit reservation only and never keeps the document lock, which
      // a detached run releases at its end (below).
      let held = false;
      // QA R9 4: a runEndAck editor applies what landed also after an engine
      // error, so such a run is held like a clean one (its reason carries the
      // "_errored" label only).
      const holdReason = runEndRun ? String(reason).replace(/_errored$/, '') : reason;
      if (holdReason === 'reserved' && streamCompleted && ledgerOn && !discardFinal) {
        // QA R9 4 (G2): a runEndAck run is held with fee 0 (nothing received is
        // free within the daily cap) and the small fee as its most past it.
        const smallFee = resolveCredits('inlineAction', { tier: req.creditContext?.tier });
        const fee = runEndRun ? 0 : smallFee;
        const capFee = runEndRun ? smallFee : null;
        if (aiRunLedger.isHoldable({ reviewRun, billingClass: billingAction, full: credits, fee, runEnd: runEndRun })) {
          held = await aiRunLedger.holdReservation(runId, { txId: creditTxId, full: credits, fee, capFee });
          if (held) heldFull = credits;
          if (!held) {
            // The hold was refused because an outcome is already recorded (it
            // raced the last stream event). Settle to that outcome now, under
            // the same conditions as a report against a held run.
            const early = await aiRunLedger.outcomeFor(runId);
            if (early && aiRunLedger.NOT_DELIVERED.has(early.outcome)) {
              const r = await aiRunLedger.reducedForRun(runId, req.user?.userId, { full: credits, fee, capFee });
              credits = r.charged;
              if (r.note === 'daily_limit_fee' || r.note === 'save_landed_fee') chargeWhy = r.note;
            }
          }
        }
      }
      if (!held) {
        closeReservation(creditTxId, credits, 'agent');
        settledAtStreamEnd = credits;
      }
      heldAtStreamEnd = held;
      // QA B81: a command that changed the document but delivered none of
      // what it is for (/external-link that added no new link) settles at the
      // small edit fee (computeSettlement rule 5b). Its label said the full
      // price, so the editor is told what was charged and why, before the
      // stream ends. An older editor ignores the event.
      const reservedCredits = req.creditContext?.estimatedCredits ?? 0;
      // QA R6 (set F item 2): a review run that never reached the editor says
      // what it was charged (0 is told below, with B125's free event).
      if (!held && undeliveredFinal && credits > 0 && credits < reservedCredits && !detached && !res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({ type: 'run_settled', charged: credits, full: reservedCredits, reason: 'undelivered' })}\n\n`);
        } catch { /* client gone */ }
      }
      // ce10 B-fee: the editor words the run's end from the server's number,
      // never its own guess, so it is told the fee before the stream ends.
      if (!held && chargeWhy === 'unfinished_fee' && credits < reservedCredits && !detached && !res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({ type: 'run_settled', charged: credits, full: reservedCredits, reason: 'unfinished_fee' })}\n\n`);
        } catch { /* client gone */ }
      }
      if (!held && String(reason).startsWith('below_deliverable') && credits < reservedCredits) {
        settledFee = { charged: credits, full: reservedCredits };
        chargeWhy = 'below_deliverable'; // QA R9 4
        if (!detached && !res.writableEnded) {
          try {
            res.write(`data: ${JSON.stringify({ type: 'run_settled', charged: credits, full: reservedCredits, reason: 'below_deliverable' })}\n\n`);
          } catch { /* client gone */ }
        }
      }
      creditTxId = null;
    }
    // QA R9 4 (review): the run is settled (or held) now. A throw from here on
    // must not store "not charged" over a charge already taken, or send a
    // second run_end after this run's own: the catch writes no failed row.
    failedRowCtx = null;

    // Article count-gate: commit whenever the run ACTUALLY WROTE — including
    // abort-after-write (the article was delivered; see BLOCKER-2 above) —
    // EXCEPT an explicit stop-&-revert (W4-b): the run is billed as an
    // inlineAction, not an article delivery, so no slot is consumed.
    // QA B39: how the run ended decides whether the generation is delivered.
    const genOutcome = {
      stopReason: usageTap.snapshot().stopReason,
      userStopped: clientDisconnected || abortCtrl.signal.aborted,
    };
    // Execute to chat on completion: is every planned section written? The
    // engine says so with writing_complete; a run that ended by itself under
    // another soft reason (a replay saw finished drafts end nudges_exhausted)
    // is checked against the plan with the backend's own conformance check on
    // the last document the engine streamed. A system cut or a Stop never
    // counts. Read here, before the article commit, so a finished Continue
    // also clears the incomplete mark. The engine's finish rule (openDrift,
    // v6): word length is advisory; only a stub section (under 40% of its
    // budget), a missing planned section or a repeated planned section mean
    // the draft is not finished.
    let draftComplete = false;
    if (draftRun && streamCompleted && !genOutcome.userStopped && !revertFinal) {
      const stop = genOutcome.stopReason;
      if (stop === 'writing_complete') {
        draftComplete = true;
      } else if (DRAFT_SOFT_STOPS.has(stop)) {
        try {
          const doc = usageTap.lastDocumentContent();
          const plan = typeof doc === 'string' && doc.trim() ? await Plan.findById(content.activePlanId) : null;
          draftComplete = isDraftComplete(doc, plan);
        } catch (e) {
          console.warn('[agent] draft conformance check failed (mode left as is):', e.message);
        }
      }
      if (draftComplete && !GENERATION_COMPLETE_STOPS.has(stop)) genOutcome.stopReason = 'writing_complete';
    }
    // p9 last round (Y1): which article this run used, if it counted one. Its
    // lines never say "not charged" alone then (a Free draft costs 0 credits
    // and one of the writer's three articles).
    let articleUsed = null;
    // Pricing launch A5 backstop: a typed run billed as an edit whose engine
    // reports a whole-article run (what it did: a Continue that wrote a new
    // article, a draft on a stub, or a request the pre-run reading missed),
    // and that wrote, uses an article like Auto-write. Credits cannot be
    // raised after the run (settlement only refunds), so this counts the
    // article only. Review (A5 medium): the article was written, so it is
    // counted even past the limit (the next run is then refused), with an
    // alert line; a never-counted (pending) draft claims its slot here too.
    const engineRequest = usageTap.requestKind();
    if (!articleGate && typedRun && wroteDocument && !notReceived && billingAction === 'inlineAction'
      && TYPED_ARTICLE_KINDS.has(engineRequest)) {
      try {
        const lateGate = typedGate || await checkArticleAllowance(req, content);
        if (lateGate.blocked) {
          console.warn(`[agent] ALERT typed whole-article run (${engineRequest}) past the article limit, counted over it content=${content.contentNumber} org=${req.creditContext?.orgId || ''}`);
        }
        articleUsed = await commitArticleGeneration(content, lateGate, genOutcome);
        console.log(`[agent] typed whole-article run (${engineRequest}) counted after the run content=${content.contentNumber}`);
      } catch (e) {
        console.error('[article-gate] typed-run backstop failed (non-fatal):', e.message);
      }
    } else if (articleGate && wroteDocument && !notReceived) {
      articleUsed = await commitArticleGeneration(content, articleGate, genOutcome);
    } else if (!articleGate && wroteDocument && !notReceived && content.articleQuotaState !== 'pending') {
      // A draft run that is not slot-gated (Continue writing) and finishes
      // the draft. QA R6 (N1): any other run cannot write the draft, so it
      // never ends the cover a system cut left.
      if (draftRun) await clearIncompleteGeneration(content, genOutcome);
    } else if (!articleGate && wroteDocument && !notReceived && content.articleQuotaState === 'pending') {
      // QA B24 follow-up: see the pre-run checkPendingRoom above.
      const slot = await claimArticleSlot(content, { enforce: false }).catch((e) => {
        console.error('[article-quota] agent claim failed (non-fatal):', e.message);
        return null;
      });
      if (slot && slot.counted) articleUsed = articleKindOf(content.articleQuotaCtx);
    }
    // The live chat words the run's end after the stream: tell it, like
    // run_settled. An older editor ignores the event.
    if (articleUsed && !detached && !res.writableEnded) {
      try {
        res.write(`data: ${JSON.stringify({ type: 'article_used', kind: articleUsed })}\n\n`);
      } catch { /* client gone */ }
    }
    // QA B125 (R6): a run that ended on an engine error ("The AI got stuck on
    // a change that kept failing") and wrote nothing is refunded here, after
    // the error line was already on screen, and the line never said so. Tell
    // the editor the run settled at 0, only now that it has (never before),
    // and only when no article was used (Y1). Same event as B81's fee note; an
    // older editor ignores it.
    const reservedAtStart = req.creditContext?.estimatedCredits ?? 0;
    if (settledAtStreamEnd === 0 && reservedAtStart > 0 && !articleUsed && !detached && !res.writableEnded) {
      try {
        res.write(`data: ${JSON.stringify({ type: 'run_settled', charged: 0, full: reservedAtStart, reason: 'free' })}\n\n`);
      } catch { /* client gone */ }
    }
    // QA R9 4 (N22, N23): the command run's ONE last message, built once now
    // that its charge is decided, sent as `run_end` and stored as the row's
    // text below, so a reload reads what the chat showed. A held run is worded
    // with what it costs once applied (ifApplied); the outcome report rebuilds
    // it when the writer does not receive it.
    let runEnd = null;
    // QA R9 4 (review): a run that bounced off the engine's busy lock did not
    // run: the editor keeps its busy notice (the error is not absorbed), so no
    // run message is built or stored for it.
    const busyBounce = usageTap.snapshot().stopReason === 'busy' && !wroteDocument;
    if (runEndRun && !busyBounce) {
      const t = usageTap.snapshot();
      runEnd = runEndService.buildRunEnd({
        commandName, outcome: usageTap.outcome(), stopReason: t.stopReason,
        docWrites: notReceived ? 0 : t.docWrites, documentChanged: t.documentChanged,
        refusalRule: t.refusalRule, refusedEdits: t.refusedEdits,
        closingSummary: usageTap.closingSummary(), modelText: usageTap.finalAssistantText(),
        stopped: discardFinal || !!myRunEntry.revertIntent,
        // QA R9 4 (review): cut short server-side (a run-time limit) or a
        // stream that ended with no `complete`: worded as unfinished, never
        // "Command complete".
        interrupted: !streamCompleted || abortCtrl.signal.aborted || (!usageTap.sawComplete() && !t.stopReason),
        charge: {
          charged: heldFull !== null ? heldFull : (settledAtStreamEnd ?? 0),
          full: reservedAtStart, why: chargeWhy, articleUsed,
        },
      });
      if (!detached && !res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify(runEndService.runEndEvent(runEnd, {
            runId, charged: heldFull !== null ? null : (settledAtStreamEnd ?? 0), held: heldFull !== null, ifApplied: heldFull,
          }))}\n\n`);
        } catch { /* client gone */ }
      }
    }
    // The draft is written: the article goes back to chat mode, with the plan
    // still approved and still the active plan. AFTER the commit above (it
    // stamps the plan id only while the article is in execute mode) and BEFORE
    // the stream ends (the editor refetches plan and mode when it closes).
    // Conditional on the state this run started from, so a plan reopened
    // mid-run is left alone. Never changes a price.
    if (draftComplete) {
      try {
        await Content.findOneAndUpdate(
          { _id: content._id, mode: 'execute', activePlanId: content.activePlanId },
          { $set: { mode: 'chat' } },
        );
        console.log(`[agent] draft complete, article back to chat mode content=${content.contentNumber} run=${runId}`);
      } catch (e) {
        console.error('[agent] setting chat mode after the draft failed (non-fatal):', e.message);
      }
    }
    // "Review before publishing": keep this run's list on the content item so a
    // reload can show it. A new list replaces the old one (an empty list too:
    // it says the new draft has nothing to check). A run that sent no list
    // (chat, commands, an old engine, a Stop before the end) leaves the stored
    // one alone, and a reverted run's list describes text that is gone. Awaited
    // before the stream closes, so a reload right after the run reads it.
    if (!notReceived) await persistReviewList(content._id, usageTap.reviewList(), runId);
    if (revertFinal && wroteDocument) {
      // Names the class rather than asserting inlineAction: an /image revert is
      // billed base + images (Phase 3), so the old wording told operators a
      // price that was no longer charged.
      console.log(`[audit] stop-revert content=${content.contentNumber} session=${sessionId} billed=${billingAction}`);
    }
    // Conversations Phase 7 (decision §4 #6): MEASURE the post-stamp path, do
    // not reprice it.
    //
    // A plan-execute run that wrote anything stamps articleGeneratedPlanId and
    // burns that plan's single paid generation. Every run afterwards on the same
    // plan bills inlineAction (2) with no article slot — so a full rewrite costs
    // 2 credits, repeatably, for as long as the plan stands. That may be
    // intended generosity or a leak; nobody can tell today because it is
    // invisible. This line makes it greppable so the question can be answered
    // with data instead of argued from the billing code.
    //
    // Deliberately NOT a new branch in classifyAgentRun: that function is the
    // subtlest code in the billing path, and adding a rule before the behaviour
    // is measured is how a pricing bug gets shipped.
    if (billingAction === 'inlineAction' && content.mode === 'execute'
        && content.activePlanId && String(content.activePlanId) === String(content.articleGeneratedPlanId || '')) {
      console.log(`[audit] post-stamp cheap run content=${content.contentNumber} plan=${content.activePlanId} `
        + `wrote=${wroteDocument} turns=${usageTap.turnCount()} action=inlineAction`);
    }

    // W4-b: make the revert REAL server-side — restore the engine session's
    // pre-run document so engine + FE (snapshot restore) + Mongo (reconcile
    // save of the reverted blocks) all converge on the pre-run state. Best
    // effort: on failure the poison marker below still forces a re-push of
    // the FE's (reverted) content on the next run.
    // QA R6 (set F item 2): an undelivered run's edits are in the engine copy
    // only; put it back the same way, so the next run starts from the editor's.
    if (notReceived && wroteDocument && runEntry?.markdownBefore) {
      // Review V2: AWAIT the restore before recording the doc-write marker so
      // the ordering is deterministic — a late fire-and-forget push could
      // otherwise interleave with the next run's setup.
      try {
        await writingEngine.pushDocument(sessionId, runEntry.markdownBefore);
      } catch (e) {
        console.warn('[agent] revert doc restore failed (next setup re-pushes):', e.message);
      }
    }
    // Brand Voice round 3 (C1): the session's history holds this run's edit
    // calls with their full text, and none of it reached the article. The
    // next run starts a fresh session seeded from the thread, where this
    // run's reply is replayed as reverted (threadService.replayText).
    if (notReceived && wroteDocument) forgetUndoneRuns(content, revertFinal ? 'stop and revert' : 'edits not delivered');
    // Brand Voice round 4 (M9): the engine put the article back, so its
    // history holds edits the article no longer has, as after an Undo.
    else if (voiceRevertedRun) forgetUndoneRuns(content, 'voice revert');

    console.log(`[timing] ai.agent stream-total=${Date.now() - tReq}ms${revertFinal ? ' (stop-revert)' : ''}`);
    // W2-b: gate the next setup's document-push skip on whether THIS run
    // wrote to the engine-side document. A reverted run poisons the marker
    // so the next setup re-pushes regardless of the restore's hash.
    recordRunDocWrites(content._id.toString(), sessionId, (notReceived || voiceRevertedRun) ? -1 : usageTap.snapshot().docWrites);
    // aborted reflects whether the RUN finished, not whether the CLIENT stayed:
    // a detached run that completed server-side is NOT aborted (the catch-up UI
    // reads this to show "finished while you were away" vs "was stopped").
    // QA B74: an explicit stop is recorded as aborted even if the cancelled
    // read resolved as a clean end of stream, so a stopped run is never offered
    // by the "finished while you were away" banner.
    const runAborted = !streamCompleted || abortCtrl.signal.aborted;
    persistUsage(req, content, usageTap, 'agent', { sessionId, runId, aborted: runAborted });
    if (ledgerOn) {
      await aiRunLedger.endRun(runId, {
        aborted: runAborted,
        userStopped: !!myRunEntry.userStopped || discardFinal || (abortCtrl.signal.aborted && !!myRunEntry.revertIntent),
        settledCredits: settledAtStreamEnd,
      });
      // QA R6 (set F item 2): recorded as not received, so the "finished while
      // you were away" banner never offers these edits (at the fee) and a
      // later outcome report changes nothing.
      // Round 4 trace: a run the engine put back has nothing to offer either
      // ("finished while you were away" in another browser or after a detach).
      if (undeliveredFinal || voiceRevertedRun) await aiRunLedger.markUndelivered(runId);
    }
    // p9 follow-up (E7, integration N4): what the run cost, as far as it is
    // decided now. A reservation refunded above (nothing written, or a stop
    // and revert) or never taken costs 0; a held one is decided later (null).
    const runCharge = heldAtStreamEnd ? null : (settledAtStreamEnd ?? 0);
    // QA R9 4: and its last message, so the Stop answer's line is the server's.
    resolveRunSettled({ charged: runCharge, kept: wroteDocument && !notReceived, articleUsed, ...(runEnd ? { runEnd } : {}) });
    if (aiLock) {
      // QA B86: the owning tab applies and saves AFTER the stream ends, so the
      // lock is kept for a grace period (its save, the outcome, or expiry
      // releases it). A run the writer will not receive releases it now.
      aiLock.ended = true;
      // Review: a DETACHED run has no owning tab left to apply and save (the
      // tab closed or reloaded, and a reload gets a new writer id). Keeping
      // the lock would shut the same person's reloaded tab out of its own
      // catch-up save for the whole grace period, so it is released at once;
      // whoever saves next goes through the ordinary revision check.
      // Review: awaited, so the lock's new state is stored before the stream
      // closes. The same tab's next run (Continue) takes the lock only when it
      // is ended or gone, and must not race this write. Neither call throws.
      // Round 4 trace: a run the engine put back left nothing to save either.
      if (notReceived || detached || voiceRevertedRun) await aiRunLock.release(Content, aiLock.contentId, runId);
      else await aiRunLock.markEnded(Content, aiLock.contentId, runId, { review: aiLock.review });
    }
    // Threads Phase 1: record the assistant turn at the convergence point —
    // success, passive detach (drained server-side, so the tap has the full
    // text), explicit stop, stop-revert, and the TTL abort ALL pass through
    // here exactly once. Hard errors hit the outer catch → no append (D6).
    {
      const t = usageTap.snapshot();
      // A plan draft sent in the old shape (sequential, no command) is not a
      // command: both shapes store the same row.
      const commandRun = safeMode === 'sequential' && !draftRun;
      let finalText = usageTap.finalAssistantText();
      // QA B108: a SLASH COMMAND stores a factual line built from the run's own
      // outcome, for every ending (stopped and reverted runs included), never
      // the model's narration: the live chat never shows that narration, a
      // reload must read like the live result card, and later runs replay this
      // row as memory. Twin of the frontend's commandEditReply/commandNoWriteReply.
      // Any other run that ran to its end must still not store the model's
      // claim of an edit that was refused ("Edited one phrase."); a stopped one
      // keeps its own markers below.
      // p9 follow-up (E2E E7): a typed run the writer stopped (Stop, not Stop
      // and revert) keeps what reached the editor and is settled like any run
      // that wrote. Its row is never partial narration and never missing.
      // p9 last round (Y5): typed runs replay this row as the model's own
      // words, so it is reported speech with no charge sentence; meta.stopped
      // (+ charged, articleUsed) lets the history build the line the live chat
      // showed (the editor's stoppedRunLine).
      const stoppedTyped = !commandRun && !revertFinal && runAborted && !!myRunEntry.userStopped;
      const stoppedAs = !stoppedTyped ? null : wroteDocument ? 'kept' : content.mode === 'plan' ? 'plan' : 'nothing';
      if (stoppedTyped) {
        finalText = stoppedRunSummary({ kept: wroteDocument, planning: content.mode === 'plan', docWrites: t.docWrites });
      } else if (streamCompleted || commandRun) {
        finalText = storedCommandReply({
          commandRun,
          docWrites: t.docWrites,
          documentChanged: t.documentChanged,
          stopReason: t.stopReason,
          refusedEdits: t.refusedEdits,
          refusedReason: t.refusedReason,
          refusalRule: t.refusalRule,
          unlinked: t.unlinked, // QA R10 M3
          // The run record's rule (runAborted above): a cancelled read can
          // resolve as a clean end of stream (B74), and that run was stopped.
          interrupted: runAborted,
          reverted: revertFinal,
          // QA R6 (set F item 2): the editor never applied this run's edits.
          undelivered: undeliveredFinal,
          closingSummary: usageTap.closingSummary(),
          // p9 verify V8: "you were not charged" only for a run that settles
          // at 0. An image run is charged even when its edits cancel out.
          images: t.images,
          imageRun: billingAction === 'imageGenerate',
          settledCredits: settledAtStreamEnd,
          // F9: the B81 fee sentence, kept for a reload.
          settledFee,
          commandName,
          // Y1: a line about a run that counted an article never says "not
          // charged" alone.
          articleUsed,
        }, finalText);
      }
      // QA R9 4: a runEndAck command run stores the message the chat showed.
      if (commandRun && runEnd && runEnd.text) finalText = runEnd.text;
      // Brand Voice round 4 (M9): the engine put the article back; the row
      // says so, as the live chat does, and replays as nothing changed.
      if (voiceRevertedRun) finalText = VOICE_REVERTED_LINE;
      // Review BUG-2: a SUCCESSFUL run whose model narrated nothing (tools
      // only) must still record an assistant row, else the thread ends in a
      // dangling user message and the Phase-2 replay shaper brands a
      // successful run "interrupted". (A command run always has its line.)
      if (!finalText && streamCompleted && (t.docWrites > 0 || t.stopReason)) {
        finalText = runSummaryLine(t.docWrites, t.stopReason); // QA R11 C2: a cut-off run says so
      }
      // Brand Voice round 3 trace (C1-D4): a typed run stopped and reverted
      // before it wrote any reply still gets its row (meta.reverted), so the
      // history replays it as reverted (not "interrupted") and the editor's
      // run-state report finds it.
      if (!finalText && revertFinal && !commandRun) {
        finalText = 'The run was stopped before it replied.';
      }
      // Review CAVEAT-5: partial text from a stopped/TTL-aborted/errored
      // stream must not read as a complete reply (revert has its own marker).
      // A command's line, and a stopped run's, already says how it ended.
      if (finalText && !streamCompleted && !revertFinal && !commandRun && !stoppedTyped) {
        finalText += '\n\n(response interrupted before completion)';
      }
      // QA R9 5: a scope the engine read from the instruction goes on the
      // run's user row too, so a reload shows the bubble the run showed.
      if (usageTap.runScope() && !scopeGate.meta.scopeKind) {
        await threadService.setUserRowScope(thread, runId, usageTap.runScope());
      }
      if (finalText) {
        const appended = await threadService.appendMessage(thread, {
          kind: 'assistant',
          text: revertFinal && !commandRun ? `${finalText}\n\n(this run was stopped and its changes were reverted)` : finalText,
          meta: {
            runId, sessionId, channel: 'agent',
            model: t.model, tokensIn: t.inputTokens, tokensOut: t.outputTokens,
            docWrites: notReceived ? 0 : t.docWrites, stopReason: t.stopReason,
            turns: usageTap.turnCount(),
            // p9 review S3: a stopped-and-reverted run can still carry the
            // engine's stop reason (a late stop after edits_refused) and was
            // charged the small edit fee; the history must not read it as a
            // free refusal.
            // R6 (set F item 2): an undelivered run reads like one: no chip, no
            // "edits applied" digest (its line says nothing was applied).
            ...(notReceived ? { reverted: true } : {}),
            // p9 verify V5: the engine's net verdict. Edits that cancel out
            // leave docWrites above 0, and the history must not then claim
            // "edits applied" under a line that says nothing changed.
            ...(!notReceived && typeof t.documentChanged === 'boolean' ? { documentChanged: t.documentChanged } : {}),
            // Brand Voice round 4 (M9, verify): the engine put the article
            // back. The history shows the row's line alone, no refusal chip.
            ...(voiceRevertedRun ? { voiceReverted: true } : {}),
            // p9 follow-up (integration N4): what the run was settled at, so
            // the history says "not charged" only when it was 0 (a run that
            // bought images is charged even when its edits cancel out).
            ...(runCharge !== null ? { charged: runCharge } : {}),
            // ce10 B-fee: the run paid the small fee for a limit stop. The
            // history words it as the live chat did, with the full price.
            ...(chargeWhy === 'unfinished_fee' && runCharge > 0 ? { chargeWhy: 'unfinished_fee', chargedFull: reservedAtStart } : {}),
            // p9 last round (Y1, Y5): the article this run used, and how a
            // stopped typed run ended (the history words both).
            ...(articleUsed ? { articleUsed } : {}),
            ...(stoppedAs ? { stopped: stoppedAs } : {}),
            // QA R12 (C2): the run ended with the engine's own closing line (an
            // article run). The editor shows no command sentence under such a
            // row ("The AI could not finish this change…"): live it reads the
            // completion, after a reload this flag.
            ...(!commandRun && usageTap.closingSummary() ? { closing: true } : {}),
            // B108/B58: the command on the reply row itself, so the history
            // knows this row is a command's factual line (and which command)
            // without joining it to its prompt row. B125: the refusing rule.
            ...(commandRun ? {
              commandName: typeof commandName === 'string' ? commandName.slice(0, 64) : '',
              ...(t.refusalRule ? { refusalRule: t.refusalRule } : {}),
            } : {}),
            // Brand Voice round 3 trace (Refusal-D1): a typed run keeps its
            // refusing rule too, so a reload words the reason the live chat
            // gave ("You asked to change nothing else, and it tried to...").
            ...(!commandRun && t.refusalRule ? { refusalRule: t.refusalRule } : {}),
            // QA R9 4: the message in parts, and what became of the edits
            // (the editor's outcome report, Undo and restore keep it current).
            ...(commandRun && runEnd ? {
              runEnd: runEndService.storedRunEnd(runEnd),
              runState: runEndService.initialRunState((runEnd.state === 'done' || runEnd.state === 'partial') && wroteDocument && !notReceived && t.documentChanged !== false),
            } : {}),
          },
        }, content); // re-resolve target if the thread was archived mid-run
        // Threads P2: this run's rows already live in the warm session's
        // NATIVE engine history — advance the seeded marker past them so the
        // next run doesn't re-seed over richer in-session context. The helper
        // enforces session + thread identity AND contiguity (review BUG-2):
        // any interleaved foreign row leaves the marker stale → re-seed.
        maybeBumpSeededMarker(content._id.toString(), sessionId, userAppended, appended);
      } else {
        // Phase 7: the run spent turns but persisted no reply (nothing narrated,
        // or a truncated run whose mid-work narration is suppressed, with the
        // run-summary fallback skipped because the stream was stopped rather
        // than completed). appendMessage charges the budget as a side effect of
        // writing the row, so without this those turns are free — and
        // run-then-stop-then-repeat is the loop the ceiling exists to bound.
        await threadService.recordTurns(thread, usageTap.turnCount());
      }
      if (usageTap.steeringWasApplied() && thread) {
        threadService.markSteersApplied(thread._id, tReq);
      }
      // P3: compaction trigger — detached (see the chat convergence note).
      void threadService.maybeCompactThread(content);
    }
    if (!clientDisconnected) res.end();
  } catch (err) {
    // W4-b/c: never leave a stale in-flight entry behind a thrown stream.
    if (runRegistryKey && activeAgentRuns.get(runRegistryKey) === myRunEntry) activeAgentRuns.delete(runRegistryKey);
    // A stop request waiting on this run's settlement gets no figure.
    resolveRunSettled(null);
    // QA B74: close the durable run record too (no-op when none was opened).
    aiRunLedger.endRun(runId, { aborted: true }).catch(() => {});
    // Refund credits on error — EXCEPT what the run already spent on images.
    // A thrown stream is usually our fault and the user should not pay for it,
    // but images are bought from the provider per image and are not returned
    // when the run that ordered them dies. Refunding those in full made a
    // failing run cheaper than a working one; settling to the images made
    // charges for the spend and forgives the rest. Mirrors the abort path.
    let catchCharged = 0; // QA R9 4: for the failed row below
    if (creditTxId) {
      // usageTap is null when the throw beat the stream (bad content, engine
      // unreachable) — nothing was generated, so the full refund is right.
      const imagesMade = usageTap ? (usageTap.snapshot().images || 0) : 0;
      // QA B04: only a run that actually WROTE keeps its image charge here;
      // a thrown run that wrote nothing is free (computeSettlement rule 2).
      const wroteBeforeThrow = usageTap ? usageTap.snapshot().docWrites > 0 : false;
      if (billingAction === 'imageGenerate' && imagesMade > 0 && wroteBeforeThrow) {
        const { credits } = computeSettlement({
          kind: 'agent',
          billingClass: billingAction,
          reserved: req.creditContext?.estimatedCredits ?? 0,
          stopReason: usageTap.snapshot().stopReason,
          wrote: true,
          images: imagesMade,
          tier: req.creditContext?.tier,
        });
        closeReservation(creditTxId, credits, 'agent error');
        catchCharged = credits;
      } else {
        creditService.refund(creditTxId).catch((e) =>
          console.error('[credit] agent error refund failed:', e.message)
        );
      }
    }

    // QA R9 4: a command run of a runEndAck editor that died here, after its
    // stream began, still gets its one last message, stored and sent, instead
    // of no row at all (D6): nothing reached the article and it was not
    // charged. A failure before the stream answers with an error as before
    // and stores nothing, so the history matches what the editor showed.
    if (failedRowCtx && err.name !== 'AbortError' && res.headersSent && !res.writableEnded) {
      const failedEnd = runEndService.buildRunEnd({
        commandName: req.body?.commandName, stopReason: 'internal_error', docWrites: 0,
        charge: { charged: catchCharged },
      });
      await threadService.appendMessage(failedRowCtx.thread, {
        kind: 'assistant', text: failedEnd.text,
        meta: {
          runId, sessionId: failedRowCtx.sessionId, channel: 'agent', docWrites: 0, stopReason: 'internal_error',
          charged: catchCharged, commandName: String(req.body?.commandName || '').slice(0, 64),
          runEnd: runEndService.storedRunEnd(failedEnd), runState: 'not_applied',
        },
      }, failedRowCtx.content).catch(() => null);
      try { res.write(`data: ${JSON.stringify(runEndService.runEndEvent(failedEnd, { runId, charged: catchCharged, runState: 'not_applied' }))}\n\n`); } catch { /* client gone */ }
    }
    // AbortError from fetch when client disconnected — silent.
    if (err.name === 'AbortError') {
      console.log('[agent-sse] upstream fetch aborted');
      return;
    }
    console.error('AI agent error:', err);
    if (answerSetupFailureAsSse(err, res)) return;
    if (!res.headersSent) {
      // P2 (review CAVEAT-1): seed-409 → the engine-shaped SSE busy event the
      // FE already understands (see the chat handler note).
      if (err.status === 409) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ type: 'error', code: 'busy', error: clientPresenter.ERROR_COPY.busy.message })}\n\n`);
        return res.end();
      }
      // B09/B36: see the chat handler note.
      return clientPresenter.sendError(res, err, { scope: 'ai.agent', engine4xxCode: 'ai_start_failed' });
    }
    res.write(`data: ${JSON.stringify(clientPresenter.sseErrorEvent(clientPresenter.presentError(err, { scope: 'ai.agent.stream' })))}\n\n`);
    res.end();
  } finally {
    if (threadLockKey) unlockThreadWrites(threadLockKey); // P4
    // QA B74/B86: an exit that never reached the normal end (a thrown stream,
    // an early return) must not leave the poll running, the run record
    // "running" or the document locked.
    if (runWatch) clearInterval(runWatch);
    if (aiLock && !aiLock.ended) aiRunLock.release(Content, aiLock.contentId, runId);
    // Release the slot reserved before setupSession if this request exited
    // without ever reaching the normal delete — the credit 402 returns from
    // inside the try, which runs this finally but NOT the catch. Identity-checked
    // so a request that was refused (and nulled its key), or one whose entry has
    // already been superseded, can never free somebody else's run. On every
    // normal path the entry is gone by now and this is a no-op. Without it a
    // failed setup would pin the document for a full sweep interval — far worse
    // than the shadowing the reservation prevents.
    if (runRegistryKey && activeAgentRuns.get(runRegistryKey) === myRunEntry) {
      activeAgentRuns.delete(runRegistryKey);
    }
  }
};

/**
 * Extract edit pairs from two markdown versions by diffing lines.
 * Returns an array of { old_string, new_string } suitable for mapEditsToPatches.
 *
 * Simple line-level diff: finds changed lines between old and new markdown.
 */
function extractEditsFromMarkdownDiff(oldMd, newMd) {
  const oldLines = oldMd.split('\n');
  const newLines = newMd.split('\n');
  const edits = [];

  // Simple approach: find contiguous groups of changed lines
  let i = 0;
  let j = 0;

  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      i++;
      j++;
      continue;
    }

    // Found a difference — collect the changed region
    const oldStart = i;
    const newStart = j;

    // Advance until we find a matching line again
    let found = false;
    for (let lookAhead = 1; lookAhead < 20; lookAhead++) {
      // Check if old[i+lookAhead] matches new[j] or new[j+lookAhead] matches old[i]
      if (i + lookAhead < oldLines.length && oldLines[i + lookAhead] === newLines[j]) {
        // Old had extra lines (deleted)
        const oldText = oldLines.slice(oldStart, i + lookAhead).join('\n').trim();
        if (oldText) {
          edits.push({ old_string: oldText, new_string: '' });
        }
        i = i + lookAhead;
        found = true;
        break;
      }
      if (j + lookAhead < newLines.length && newLines[j + lookAhead] === oldLines[i]) {
        // New has extra lines (inserted)
        const newText = newLines.slice(newStart, j + lookAhead).join('\n').trim();
        if (newText) {
          edits.push({ old_string: '', new_string: newText });
        }
        j = j + lookAhead;
        found = true;
        break;
      }
      if (i + lookAhead < oldLines.length && j + lookAhead < newLines.length &&
          oldLines[i + lookAhead] === newLines[j + lookAhead]) {
        // Both changed — replacement
        const oldText = oldLines.slice(oldStart, i + lookAhead).join('\n').trim();
        const newText = newLines.slice(newStart, j + lookAhead).join('\n').trim();
        if (oldText && newText && oldText !== newText) {
          edits.push({ old_string: oldText, new_string: newText });
        }
        i = i + lookAhead;
        j = j + lookAhead;
        found = true;
        break;
      }
    }

    if (!found) {
      // Single line replacement
      const oldText = (oldLines[i] || '').trim();
      const newText = (newLines[j] || '').trim();
      if (oldText && newText && oldText !== newText) {
        edits.push({ old_string: oldText, new_string: newText });
      }
      i++;
      j++;
    }
  }

  // Handle remaining old lines (deleted content at end)
  if (i < oldLines.length) {
    const remaining = oldLines.slice(i).join('\n').trim();
    if (remaining) {
      edits.push({ old_string: remaining, new_string: '' });
    }
  }

  // Handle remaining new lines (appended content at end)
  if (j < newLines.length) {
    const remaining = newLines.slice(j).join('\n').trim();
    if (remaining) {
      // Find the last non-empty line in old as an anchor
      let anchor = '';
      for (let k = oldLines.length - 1; k >= 0; k--) {
        if (oldLines[k].trim()) { anchor = oldLines[k].trim(); break; }
      }
      if (anchor) {
        // Append after the anchor line
        edits.push({ old_string: anchor, new_string: anchor + '\n\n' + remaining });
      } else {
        edits.push({ old_string: '', new_string: remaining });
      }
    }
  }

  return edits.filter((e) => e.old_string || e.new_string);
}

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/generate-image
// Direct image generation (SVG or PNG) — no chat loop
// ─────────────────────────────────────────────────────────────
const generateImage = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { description, format, style } = req.body;
    if (!description || typeof description !== 'string' || description.length < 5) {
      return res.status(400).json({ error: 'description is required (min 5 chars)' });
    }
    // 11b: cap the description (byte length, matching the engine's Go len())
    // before the engine round-trip. The engine now rejects >4096 bytes too;
    // reject here so an oversized prompt never reaches the LLM.
    if (Buffer.byteLength(description, 'utf8') > 4096) {
      return res.status(400).json({ error: 'description too long (max 4096 bytes)' });
    }
    // Cap style too (byte-parity with the engine). The SVG path feeds it into
    // the LLM prompt, so leaving it uncapped would be a bypass of the
    // description cap. May be undefined/non-string — guard before measuring.
    if (typeof style === 'string' && Buffer.byteLength(style, 'utf8') > 4096) {
      return res.status(400).json({ error: 'style too long (max 4096 bytes)' });
    }

    // R2b: image-only setup — the engine's /generate-image reads nothing from
    // the session except the image style, so the full 8-push setupSession was
    // pure overhead here.
    const { sessionId } = await setupSessionImage(content);

    const imageParams = {
      description,
      format: format || 'svg',
      // R2b: no 'flat' default — empty lets the engine resolve the workspace
      // image style for PNG (session > IMAGE_STYLE_PROMPT env); the engine
      // still defaults SVG to "flat" (SVG never uses the workspace style,
      // matching the chat-loop tool).
      style: style || '',
    };

    let result;
    try {
      result = await writingEngine.generateImage(sessionId, imageParams);
    } catch (err) {
      // Stale mapping: the engine was redeployed with a fresh DB while our
      // contentSessionMap still holds the old sessionId (its style push above
      // failed silently too). Drop the entry and retry ONCE with a fresh
      // session — without this, every retry re-pins the poisoned entry via
      // lastUsed and image generation 404s forever.
      if (err.status !== 404) throw err;
      console.warn(`[generate-image] engine session ${sessionId} gone (404) — recreating and retrying once`);
      contentSessionMap.delete(content._id.toString());
      const retry = await setupSessionImage(content);
      result = await writingEngine.generateImage(retry.sessionId, imageParams);
    }

    // Upload generated image to B2 if available
    if (imageStorage.isEnabled()) {
      const wsId = content.workspaceId.toString();
      const cn = content.contentNumber;
      try {
        if (result.dataUri && result.dataUri.startsWith('data:image/')) {
          result.dataUri = await imageStorage.uploadFromDataUri(result.dataUri, wsId, cn);
        } else if (imageStorage.looksLikeEngineImageUrl(result.dataUri)) {
          // Origin-checked like the save path. This URL comes from the engine's
          // own response rather than a request body, so it is a weaker position
          // to attack from — but the pre-filter should agree with the guard
          // that uploadFromUrl now enforces, or the only signal of a refused
          // origin is a generic upload failure.
          result.dataUri = await imageStorage.uploadFromUrl(result.dataUri, wsId, cn);
        }
        if (result.svg) {
          const svgDataUri = `data:image/svg+xml;base64,${Buffer.from(result.svg).toString('base64')}`;
          result.svgUrl = await imageStorage.uploadFromDataUri(svgDataUri, wsId, cn);
        }
      } catch (uploadErr) {
        console.error('B2 upload failed (non-fatal):', uploadErr.message);
      }
    }

    // AI cost ledger (Phase 1). PNG is billed flat per image. The engine now
    // reports the resolved image model (models.json role), so we price from that
    // instead of a hardcoded id that drifts when the model is reconfigured; the
    // literal stays as a fallback for older engine builds. SVG is an LLM text
    // call — the engine returns its usage + serving model in the response body,
    // so we record real tokens. Detached so it never delays the JSON response.
    void (async () => {
      try {
        const fmt = result.format || format || 'svg';
        const isPng = fmt === 'png';
        const orgId = req.creditContext?.orgId || null;
        let tier = '';
        if (orgId) tier = (await tierService.getOrgTierConfig(orgId))?.tier || '';
        costLedger.record({
          action: 'image',
          model: isPng
            ? (result.model || 'google/gemini-2.5-flash-image')
            : (result.model || WRITING_ENGINE_DEFAULT_MODEL),
          images: isPng ? 1 : undefined,
          tokensIn: isPng ? 0 : (result.usage?.input_tokens || 0),
          tokensOut: isPng ? 0 : (result.usage?.output_tokens || 0),
          organizationId: orgId,
          workspaceId: content.workspaceId,
          userId: req.user?.userId || null,
          tier,
          metadata: { contentId: content._id?.toString(), format: fmt },
        });
      } catch (e) {
        console.warn('[costLedger] image skipped:', e.message);
      }
    })();

    // Phase 6: finalize the image charge (Free draws from the 200 sample pool).
    // preDeduct+settle so the orphan-sweep can't refund it. Best-effort — the
    // image already generated and is being returned. Stock-image search is a
    // separate zero-credit path; this endpoint is always the AI generator.
    //
    // Phase 3: imageGenerate became a PER-IMAGE price. This endpoint makes
    // exactly one image per call and passes no count, so the resolver's default
    // of one unit keeps it at the same flat charge it has always had — the run
    // base belongs to agent runs, which take turns and write the document.
    await creditService.deductForRequest(req, { metadata: { contentId: content._id?.toString() } });

    return res.json(result);
  } catch (err) {
    console.error('Image generation error:', err);
    // N2: consistent with clarifyAnswer/planConfirm — a hung engine (the 11d
    // createSession/pushImageStyle AbortSignals, or generateImage's own
    // timeout, fired) is a 504, not a 500.
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return res.status(503).json({ error: 'Engine timed out generating the image', code: 'upstream_timeout' });
    }
    return clientPresenter.sendError(res, err, { scope: 'ai.image' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/inline-edit
// R15: fast Cmd+K-style edit for the editor's quick actions (Rewrite / Expand /
// Make Shorter / Improve Readability). ONE validation-model call — no agent
// loop, no ~8K-token chat overhead. On ANY engine failure this returns non-200
// and the editor reports the failure, changing nothing (there is no chat
// fallback since B68/B69: it pasted the agent's summary). Feature/permission/
// credit gates match chat (rc('aiChat', …)); the charge is settled to the SAME
// aiChatMessage cost, so users pay the same as the prior chat-based path.
// ─────────────────────────────────────────────────────────────
// B81: the ONE price for the selection toolbar's inline edit. The route
// reserves creditRules.inlineEditCredits (workspaceRoutes), this handler
// settles it, and tier-info publishes it under this key for the editor's label
// (commandCost.ts INLINE_COST_ACTION), so the three can never disagree. It is
// the chat floor (1): never more than this route charged before.
const INLINE_EDIT_COST_ACTION = INLINE_EDIT_PRICE_KEY;

const inlineEdit = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { selectedText, instruction, preview } = req.body || {};
    // B68/B69: optional self-contained shape. The editor sends the selection as
    // inline Markdown plus the Markdown of its block, so the engine does not
    // search its saved copy for a plain-text needle. Old clients omit these and
    // an old engine ignores them.
    const engineArgs = { selectedText, instruction, preview: !!preview };
    const rb = req.body || {};
    if (rb.selectionFormat === 'markdown' && typeof rb.context === 'string' && rb.context.trim()) {
      engineArgs.selectionFormat = 'markdown';
      engineArgs.context = rb.context.slice(0, 8000);
      if (typeof rb.action === 'string' && /^[a-z-]{1,32}$/.test(rb.action)) engineArgs.action = rb.action;
    }
    if (!selectedText || typeof selectedText !== 'string' || !selectedText.trim()) {
      return res.status(400).json({ error: 'selectedText is required' });
    }
    if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
      return res.status(400).json({ error: 'instruction is required' });
    }
    // R3: input caps. The engine's inline path has a 2000-token output budget;
    // a selection beyond ~6000 BYTES will truncate mid-sentence. The 422 here
    // makes the editor ask for a shorter selection (no chat fallback since
    // B68/B69). Byte length (not .length UTF-16 units) so this
    // cap matches the engine's Go len() exactly — CJK text would otherwise
    // pass here and waste the round-trip before the engine rejects it.
    if (Buffer.byteLength(selectedText, 'utf8') > 6000) {
      return res.status(422).json({ error: 'selection too large for inline edit' });
    }
    if (instruction.length > 2000) {
      return res.status(400).json({ error: 'instruction too long' });
    }

    // QA B24 rule: a never-analysed draft takes its article slot at the first
    // AI run that writes it. Chat and agent runs check that there is room
    // (checkPendingRoom) and count the slot when they write; the inline edit
    // did neither, so a never-counted draft could be edited here with no slot.
    // Checked before any engine or credit work, so a refusal costs nothing.
    const room = await checkPendingRoom(content);
    if (!room.ok) return res.status(429).json(room.payload);

    // Lean setup: reuse the shared session (1h contentSessionMap) and push ONLY
    // the current document — the engine's InlineEdit needs nothing else (finding
    // #2). Repeat quick-actions reuse the session; the doc re-push keeps the
    // engine in sync so selectedText resolves verbatim.
    // QA R9 3 (N20): while an agent run is in flight on this article (a
    // second tab), its session is the primary one, and pushing the stored
    // document into it would take the run's own edits away mid-run. The
    // inline edit gets a session of its own then.
    // Brand Voice QA (Dec 2026): the session also gets the voice: the active
    // brand voice and the writer the editor has selected (avatarId, checked
    // like an agent run's: active and in this workspace, else ignored).
    const { sessionId } = await setupSessionLite(content, {
      ownSession: activeAgentRuns.has(content._id.toString()),
      voice: { avatarId: rb.avatarId },
    });

    let result;
    try {
      // W5-a: preview mode computes the replacement + diff without mutating the
      // engine document — the editor applies on accept.
      result = await writingEngine.inlineEdit(sessionId, engineArgs);
    } catch (err) {
      // Engine unreachable / timeout / 5xx → 502; the editor reports a failed edit.
      console.error('[inline-edit] engine call failed:', err.message);
      return res.status(502).json({ error: 'inline edit failed' });
    }

    // Engine ran but produced no usable edit — e.g. selectedText not found in the
    // document (unsaved editor edits), or the model returned the text unchanged.
    // 422 → the editor reports it and changes nothing.
    // AI cost ledger (Phase 1) — real tokens from the engine's FastUsage.
    // Detached so it never delays the response; only recorded when the engine
    // reported a serving model (else the registry would price it at 0).
    const recordInlineEditCogs = (failed) => {
      if (!result.usage?.model) return;
      void (async () => {
        try {
          const orgId = req.creditContext?.orgId || null;
          let tier = '';
          if (orgId) tier = (await tierService.getOrgTierConfig(orgId))?.tier || '';
          costLedger.record({
            action: 'inlineEdit',
            model: result.usage.model,
            tokensIn: result.usage.input_tokens || 0,
            tokensOut: result.usage.output_tokens || 0,
            organizationId: orgId,
            workspaceId: content.workspaceId,
            userId: req.user?.userId || null,
            tier,
            metadata: { contentId: content._id?.toString(), ...(failed ? { failed: true } : {}) },
          });
        } catch (e) {
          console.warn('[costLedger] inline-edit skipped:', e.message);
        }
      })();
    };

    if (result.error || !result.editedText) {
      // R3: a failed call (truncation, sanitizer rejection) still burned real
      // tokens — record the COGS so the ledger isn't blind to this routine
      // path. The USER is not charged (charge-only-on-success unchanged).
      recordInlineEditCogs(true);
      return res.status(422).json({ error: result.error || 'no edit produced' });
    }

    // The editor runs this same check on the reply and refuses a bad one. Run
    // it BEFORE the charge so a reply the writer is never offered costs 0 (an
    // older engine does not validate; a newer one already did). Markdown shape
    // only: the legacy plain-text shape has no such client check.
    if (engineArgs.selectionFormat === 'markdown') {
      const problem = inlineReplyProblem(selectedText, result.editedText, engineArgs.action);
      if (problem) {
        recordInlineEditCogs(true);
        return res.status(422).json({ error: problem });
      }
      // QA R6 N11: the editor drops the words a reply repeats from around the
      // selection (Expand on "There are" returned the sentence's next words),
      // and when nothing is left it changes nothing. A run that changed
      // nothing is never charged, so the same check runs here, before the
      // charge, on the plain text around the selection the editor sends. An
      // older editor sends none: unchanged.
      if (repeatsOnlySurroundings(result.editedText, rb.textBefore, rb.textAfter)) {
        recordInlineEditCogs(true);
        return res.status(422).json({ error: REPEAT_ONLY_ERROR, code: 'repeat_only' });
      }
    }

    // W2-b: the engine applied this edit to ITS document copy. If the editor
    // discards its local apply (stale-range guard), the FE markdown hash won't
    // change — poison the marker so the next setup re-pushes rather than
    // skipping while the engine copy is ahead. W5-a: in PREVIEW mode the engine
    // did NOT apply (doc unchanged), so no poison — an accepted edit changes the
    // FE hash and re-pushes naturally; a rejected one leaves nothing to sync.
    if (!preview) {
      recordRunDocWrites(content._id.toString(), sessionId, -1);
    }

    // Charge ONLY on success. preDeduct + settle run as ONE cycle here so no
    // pending tx is left for the orphan-sweep to later refund (which would
    // silently undercharge). Settled to the SAME aiChatMessage cost the prior
    // chat-based quick action paid: ≤8K tokens = 1, above = 2 (reserved 2, so a
    // small edit refunds 1) — users pay exactly what they did before R15.
    if (req.creditContext?.deductionEnabled) {
      try {
        const { transactionId } = await creditService.preDeduct(
          req.creditContext.orgId, req.user.userId,
          req.creditContext.estimatedCredits,
          req.creditContext.featureKey,
          { contentId: content._id.toString(), feature: 'aiInlineEdit', workspaceId: req.creditContext.workspaceId },
        );
        const reserved = req.creditContext.estimatedCredits ?? 0;
        // B81: flat price, the same number the route reserved and the UI labels
        // (1; before this change: 1 up to 8K tokens, 2 above). Never above the
        // reservation.
        const actual = inlineEditCredits({ tier: req.creditContext.tier });
        creditService.settle(transactionId, Math.min(actual, reserved)).catch((e) =>
          console.error('[credit] inline-edit settle failed:', e.message));
      } catch (creditErr) {
        // Balance vanished between the gate and the charge (rare): 402 so the
        // client can react. D2: a busy credit store is a 503 credits_busy, not
        // a 402. The edit already ran engine-side; nothing was charged (an
        // unconfirmed commit that could not be read back is a 500 + reference).
        return answerCreditReserveFailure(res, creditErr, {
          scope: 'ai.inline-edit.credits', ids: `content=${content._id} session=${sessionId}`,
        });
      }
    }

    recordInlineEditCogs(false);
    // QA B24 rule (see the room check above): a successful edit counts a
    // never-counted draft's slot, once (atomic claim; a no-op otherwise), at
    // the same point the edit is charged.
    if (content.articleQuotaState === 'pending') {
      claimArticleSlot(content, { enforce: false }).catch((e) =>
        console.error('[article-quota] inline-edit claim failed (non-fatal):', e.message));
    }

    // W5-a: return originalText + diff so the editor can render the accept/reject
    // preview. Included only when the engine provides them — the real engine
    // populates both on the apply path too (so that response is {editedText,
    // originalText, diff}); a bare-editedText engine reply stays { editedText }.
    // Additive keys; no inline-edit consumer reads result.applied.
    const payload = { editedText: result.editedText };
    if (result.originalText != null) payload.originalText = result.originalText;
    if (result.diff != null) payload.diff = result.diff;
    return res.json(payload);
  } catch (err) {
    console.error('[inline-edit] handler error:', err);
    return res.status(500).json({ error: 'inline edit failed' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/autocomplete
// W5-b: ghost-text (Cursor-style Tab completion). The FLYWEIGHT AI endpoint —
// registered with the lightest auth chain (rwr only, NO feature/permission/
// credit gates), excluded from the global per-IP limiter, and metered by its
// OWN per-user bucket (see workspaceRoutes). It is FREE: no credit charge, only
// a fire-and-forget COGS ledger row for margin tracking. Every soft failure
// (engine down, timeout, refusal, empty) returns 200 {completion:''} so the
// editor simply shows no ghost text — autocomplete must NEVER surface an error.
// ─────────────────────────────────────────────────────────────
const AUTOCOMPLETE_TIMEOUT_MS = 5000;

const autocomplete = async (req, res) => {
  // Pricing launch S5: the backend kill switch (env GHOST_TEXT_ENABLED or
  // SystemSettings.ghostTextEnabled). An editor that has not re-read
  // tier-info yet gets "no suggestion", never an error, and no engine call.
  // `disabled: true` tells the editor to stop asking for this session.
  if (!systemSettings.isGhostTextEnabled()) return res.json({ completion: '', disabled: true });

  // resolveContent runs its OWN indexed Mongo read; on a transient DB error (or
  // a CastError) it REJECTS. This is the highest-QPS AI handler, so an unguarded
  // reject here would both violate the soft-fail contract AND (Express 4 doesn't
  // await handlers) surface as an unhandledRejection. Isolate it so any throw
  // degrades to "no suggestion".
  let content;
  try {
    content = await resolveContent(req, res);
  } catch (err) {
    console.warn('[autocomplete] content lookup failed:', err.message);
    if (res.headersSent) return;
    return res.json({ completion: '' });
  }
  if (!content) return; // 404 (not found) / 403 (locked) already sent

  const { textBefore, textAfter, maxTokens } = req.body || {};
  if (typeof textBefore !== 'string' || textBefore.trim() === '') {
    return res.status(400).json({ error: 'textBefore is required' });
  }

  // Security review: no free LLM endpoint. An account whose Free bundle was
  // withheld (repeat device or email) gets no ghost text, and every user has
  // a daily cap (autocompleteBudget, AUTOCOMPLETE_DAILY_CAP). Both answer
  // "no suggestion", never an error.
  try {
    if (await freeBundle.isWithheld({ req })) return res.json({ completion: '', disabled: true });
    if (!(await require('../services/autocompleteBudget').consume(req.user?.userId))) {
      return res.json({ completion: '', limited: true });
    }
  } catch (err) {
    console.warn('[autocomplete] budget check failed (allowed):', err.message);
  }
  // Bound the payload defensively (the engine trims to ~200 words anyway).
  const tb = textBefore.slice(-4000);
  const ta = typeof textAfter === 'string' && textAfter ? textAfter.slice(0, 2000) : undefined;
  let mt = Number(maxTokens);
  if (!Number.isFinite(mt) || mt <= 0) mt = 0; // 0 → engine default (100)
  else if (mt > 200) mt = 200;                 // ghost text is 1-2 sentences

  // Cancel the engine call if the client navigates away (stale keystroke) or we
  // exceed the latency budget — a ghost suggestion that arrives late is useless
  // and we shouldn't keep paying the model for it.
  const ac = new AbortController();
  let clientGone = false;
  const onClose = () => { clientGone = true; ac.abort(); };
  req.on('close', onClose);
  const timer = setTimeout(() => ac.abort(), AUTOCOMPLETE_TIMEOUT_MS);

  try {
    let sessionId = await setupSessionAutocomplete(content);
    let result;
    try {
      result = await writingEngine.complete(sessionId, { textBefore: tb, textAfter: ta, maxTokens: mt }, ac.signal);
    } catch (err) {
      // A reused session the engine no longer has (redeploy / eviction) 404s —
      // mirror setupSessionLite: drop the poisoned entry, mint a bare session,
      // retry ONCE. Any other error falls through to the soft-fail below.
      if (err.status === 404) {
        contentSessionMap.delete(content._id.toString());
        sessionId = await writingEngine.createSession(AbortSignal.timeout(10000));
        rememberSession(content._id.toString(), sessionId);
        result = await writingEngine.complete(sessionId, { textBefore: tb, textAfter: ta, maxTokens: mt }, ac.signal);
      } else {
        throw err;
      }
    }

    // FREE feature — no credit charge. Record COGS only (fire-and-forget) so the
    // margin dashboard sees autocomplete volume/cost. Mirrors inlineEdit's tap.
    if (result?.usage?.model) {
      costLedger.recordForWorkspace({
        action: 'autocomplete',
        model: result.usage.model,
        tokensIn: result.usage.input_tokens || 0,
        tokensOut: result.usage.output_tokens || 0,
        workspaceId: content.workspaceId,
        userId: req.user?.userId || null,
        metadata: { contentId: content._id?.toString() },
      });
    }

    // Soft-fail on any engine-reported error (refusal / empty) — no ghost text.
    return res.json({ completion: (result && !result.error && result.completion) || '' });
  } catch (err) {
    if (clientGone) return; // socket already gone — nothing to write
    // Timeout or engine failure: never error the editor, just suppress the ghost.
    if (!ac.signal.aborted) console.warn('[autocomplete] failed:', err.message);
    if (res.headersSent) return;
    return res.json({ completion: '' });
  } finally {
    clearTimeout(timer);
    req.off('close', onClose);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/rehost-image
// R18: rehost a user-picked image-search result onto our own B2/CDN instead of
// hotlinking the third-party server (matches the agent path). SSRF-hardened —
// the URL is hostile input. When B2 is off (dev) we return the original URL
// unchanged (rehosted:false) so behavior is identical to today. No credit gate
// (no LLM cost). On any failure the client keeps the original URL.
// ─────────────────────────────────────────────────────────────
const rehostImage = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url is required' });
    }

    // B2 off (dev) — no server-side fetch happens, so no SSRF surface; hand the
    // original URL back unchanged (current hotlink behavior).
    if (!imageStorage.isEnabled()) {
      return res.json({ url, rehosted: false });
    }

    let rehostedUrl;
    try {
      rehostedUrl = await imageStorage.uploadFromExternalUrl(
        url, content.workspaceId.toString(), content.contentNumber,
      );
    } catch (err) {
      if (err instanceof imageStorage.UrlValidationError) {
        return res.status(400).json({ error: err.message, code: 'INVALID_IMAGE_URL' });
      }
      console.error('[rehost-image] fetch/upload failed:', err.message);
      return res.status(503).json({ error: 'rehost failed', code: 'upstream_unavailable' });
    }

    return res.json({ url: rehostedUrl, rehosted: true });
  } catch (err) {
    console.error('[rehost-image] handler error:', err);
    return res.status(500).json({ error: 'rehost failed' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/upload-image
// Upload a base64 image to Backblaze B2
// ─────────────────────────────────────────────────────────────
const uploadImage = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;

    const { dataUri } = req.body;
    if (!dataUri || typeof dataUri !== 'string' || !dataUri.startsWith('data:image/')) {
      return res.status(400).json({ error: 'dataUri is required (must be a data:image/* URI)' });
    }

    if (!imageStorage.isEnabled()) {
      // B2 not configured — return the data URI as-is
      return res.json({ url: dataUri });
    }

    const url = await imageStorage.uploadFromDataUri(
      dataUri,
      content.workspaceId.toString(),
      content.contentNumber,
    );
    return res.json({ url });
  } catch (err) {
    console.error('Image upload error:', err);
    // imageStorage refuses a declared SVG it cannot parse; that is the
    // writer's file, not our failure, so it keeps a reason and a 4xx.
    if (err?.message === 'Invalid SVG image') {
      return res.status(400).json({ error: 'That SVG file could not be read. Upload a different image.', code: 'INVALID_IMAGE' });
    }
    return clientPresenter.sendError(res, err, { scope: 'ai.image-upload' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/clarify-answer
// Proxies the user's answer to the Writing Engine's clarify-answer endpoint.
// ─────────────────────────────────────────────────────────────
const clarifyAnswer = async (req, res) => {
  try {
    const { sessionId, answer } = req.body;
    if (!sessionId || !answer) {
      return res.status(400).json({ error: 'sessionId and answer are required' });
    }
    // Tenancy: the sessionId must be the one bound to THIS content's active
    // session (contentSessionMap), resolved from the authenticated URL — a
    // caller can't drive another content's resume loop with an arbitrary
    // sessionId. Fail-closed: a server restart clears the map and orphans the
    // in-memory engine session anyway, so 409 correctly tells the client to
    // restart the chat.
    const content = await resolveContent(req, res);
    if (!content) return;
    if (!sessionBoundToContent(content._id.toString(), sessionId)) {
      return res.status(409).json({ error: 'Session does not match this content (it may have expired). Restart the chat.' });
    }
    // W2-b (review Gap A, defensive): answering resumes the paused agent loop.
    // Its writes stream back on the ORIGINAL run's SSE (whose completion
    // records the real docWrites), but poison here anyway so a contract drift
    // (or a resume whose stream dies unobserved) can never leave a stale 0.
    recordRunDocWrites(content._id.toString(), sessionId, -1);
    const result = await writingEngine.submitClarifyAnswer(sessionId, answer);
    // Threads Phase 1: the user's answer to the AI's question is conversation
    // content (engine-side it lands as a tool_result, which D3 never persists
    // — this append is the only durable record). After-success only.
    {
      const runId = activeAgentRuns.get(content._id.toString())?.runId || '';
      const thread = await threadService.getOrCreateActiveThread(content, req.user?.userId);
      await threadService.appendMessage(thread, {
        kind: 'user',
        text: String(answer),
        meta: { runId, sessionId, userId: req.user?.userId || null, channel: 'clarify', origin: 'typed' },
      });
    }
    return res.json(result);
  } catch (err) {
    console.error('Clarify answer error:', err);
    // Same infrastructure/bug split as scoreTerms: a stuck engine (the 30s
    // AbortSignal in submitClarifyAnswer fired) is a 504, not a 500.
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return res.status(503).json({ error: 'Engine timed out submitting the answer', code: 'upstream_timeout' });
    }
    // Pass the engine's HTTP status through (e.g. 404 session gone, 409 wrong
    // state) instead of flattening to 500; non-HTTP failures (engine
    // unreachable) have no status and stay 500.
    return clientPresenter.sendError(res, err, { scope: 'ai.clarify', keepStatus: true, engine4xxCode: 'request_rejected' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/steer
// W4-a: queue a mid-run steering message for the in-flight run.
// Side-channel — no credit gate (the tokens it adds are billed
// through the run's own usage tap). 409 when no run is active.
// ─────────────────────────────────────────────────────────────
const steer = async (req, res) => {
  try {
    const { sessionId, message } = req.body;
    if (!sessionId || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'sessionId and message are required' });
    }
    if (message.length > 4096) {
      return res.status(400).json({ error: 'steering message too long (max 4096 chars)' });
    }
    const content = await resolveContent(req, res);
    if (!content) return;
    // Tenancy: same rule as clarifyAnswer — the sessionId must be bound to
    // THIS content, so a caller can't steer another content's run.
    if (!sessionBoundToContent(content._id.toString(), sessionId)) {
      return res.status(409).json({ error: 'Session does not match this content (it may have expired). Restart the chat.' });
    }
    const result = await writingEngine.steer(sessionId, message.trim());
    // Threads Phase 1: steers are user input — without this they vanish from
    // history and a replayed conversation shows the assistant reacting to
    // instructions that aren't there. Recorded only AFTER the engine accepted
    // the queue (a 409/429 bounce never reached the run). applied:false until
    // the run's tap sees steering_applied — an honest "queued but the run
    // ended first" stays false.
    {
      const runId = activeAgentRuns.get(content._id.toString())?.runId || '';
      const thread = await threadService.getOrCreateActiveThread(content, req.user?.userId);
      await threadService.appendMessage(thread, {
        kind: 'user',
        text: message.trim(),
        meta: { runId, sessionId, userId: req.user?.userId || null, channel: 'steer', applied: false, origin: 'typed' },
      });
    }
    return res.json(result);
  } catch (err) {
    console.error('Steer error:', err);
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return res.status(503).json({ error: 'Engine timed out queuing the message', code: 'upstream_timeout' });
    }
    // Pass engine statuses through: 409 = no active run (client should send
    // it as a normal message), 429 = queue full.
    return clientPresenter.sendError(res, err, { scope: 'ai.steer', keepStatus: true, engine4xxCode: 'request_rejected' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/stop-revert
// W4-b: declare stop-&-revert intent for the in-flight agent run.
// The FE awaits this BEFORE aborting the stream; the agent handler
// then refunds, skips the article slot, and restores the engine's
// pre-run document. 409 when no matching run is in flight.
// ─────────────────────────────────────────────────────────────
const stopRevert = async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const content = await resolveContent(req, res);
    if (!content) return;
    if (!sessionBoundToContent(content._id.toString(), sessionId)) {
      return res.status(409).json({ error: 'Session does not match this content' });
    }
    const entry = activeAgentRuns.get(content._id.toString());
    if (!entry || entry.sessionId !== sessionId) {
      return res.status(409).json({ error: 'No matching agent run is in flight. The run may have already finished. Use "Revert this run" instead.' });
    }
    entry.revertIntent = true;
    // W4-c-2: a socket close no longer aborts the engine (detached runs keep
    // going), so the stop MUST be driven here — halt the run out-of-band. The
    // handler then reads revertIntent, refunds/settles, and restores the doc.
    if (typeof entry.abort === 'function') entry.abort();
    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('Stop-revert error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.stop-revert' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/stop
// W4-c-2: explicit "Stop" (keep partial work). Halts the in-flight
// run out-of-band — a socket close alone now DETACHES rather than
// aborting, so an intentional stop must reach the server here. No
// revert, no refund beyond the existing docWrites anti-abuse guard
// (nothing written ⇒ refunded in the handler's abort branch).
// 409 when no matching run is in flight.
// ─────────────────────────────────────────────────────────────
const stopRun = async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const content = await resolveContent(req, res);
    if (!content) return;
    if (!sessionBoundToContent(content._id.toString(), sessionId)) {
      return res.status(409).json({ error: 'Session does not match this content' });
    }
    // QA B74: `discard: true` = the editor holds this run's edits unapplied
    // (a slash command), so stopping keeps nothing. Honoured by the agent
    // handler only for a review run; see discardFinal there.
    const discard = req.body.discard === true;
    const entry = activeAgentRuns.get(content._id.toString());
    if (!entry || entry.sessionId !== sessionId) {
      // No live run on THIS process. It may be running on another instance, or
      // have finished a moment ago: record the stop durably so a running
      // handler aborts on its next poll and a finished run is never offered
      // back by the "finished while you were away" banner.
      const durable = await aiRunLedger.requestStop({ contentId: content._id, sessionId, discard });
      if (durable === 'requested') return res.status(202).json({ status: 'requested' });
      return res.status(409).json({
        error: 'No matching agent run is in flight. The run may have already finished.',
        code: durable === 'marked' ? 'run_finished' : 'no_run',
      });
    }
    entry.userStopped = true;
    if (discard) entry.discardIntent = true;
    if (typeof entry.abort === 'function') entry.abort();
    // p9 follow-up (E2E E7): answer with what the stopped run kept and cost,
    // once the handler has settled it, so the editor's line names the real
    // charge. Bounded: a run that does not settle in time is answered without.
    // p9 last round (Y1): and the article it used, if it counted one (a Free
    // draft costs 0 credits and one of the writer's free articles).
    const settled = entry.settled
      ? await Promise.race([entry.settled, new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), STOP_SETTLE_WAIT_MS);
        if (typeof t.unref === 'function') t.unref();
      })])
      : null;
    return res.json({
      status: 'ok',
      ...(settled ? { charged: settled.charged, kept: settled.kept } : {}),
      ...(settled && settled.articleUsed ? { articleUsed: settled.articleUsed } : {}),
      // QA R9 4: a runEndAck command run's last message, so the Stop line is
      // the one the server stored.
      ...(settled && settled.runEnd ? { runEnd: { state: settled.runEnd.state, text: settled.runEnd.text } } : {}),
    });
  } catch (err) {
    console.error('Stop-run error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.stop' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/run-outcome
// QA B74: the editor reports how a run ended for the writer.
//   body: { runId, outcome: 'applied' | 'discarded' | 'stopped' | 'save_failed' }
//   200:  { status: 'ok' | 'already_recorded', outcome, charged, fee, full, reduced }
// Only the user who started the run, only for a run on this article, only
// within the outcome window, and only once: the first report wins and a repeat
// returns what was recorded without touching credits again.
// A held reservation (review run) settles here: applied keeps the full class
// price, anything else settles to the small edit fee. For a run that was not
// held this only records the outcome (the catch-up banner reads it).
// ─────────────────────────────────────────────────────────────
const runOutcome = async (req, res) => {
  try {
    const { runId, outcome } = req.body || {};
    if (typeof runId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(runId)) {
      return res.status(400).json({ error: 'runId is required', code: 'INVALID_RUN_ID' });
    }
    if (typeof outcome !== 'string') {
      return res.status(400).json({ error: 'outcome is required', code: 'INVALID_OUTCOME' });
    }
    const content = await resolveContent(req, res);
    if (!content) return;
    const r = await aiRunLedger.recordOutcome({
      runId, outcome, userId: req.user?.userId, contentId: content._id,
    });
    if (!r.ok) return res.status(r.status).json({ error: r.error, code: r.code });
    // QA B86: the outcome also settles the document lock. Edits the writer
    // will not receive need no protection; applied edits keep the lock until
    // the owner's save (or its short expiry).
    if (r.recorded && aiRunLedger.NOT_DELIVERED.has(r.outcome)) {
      aiRunLock.release(Content, content._id, runId);
    }
    // Brand Voice round 3 trace (C1-D6): edits the writer never received are
    // not in the article: the AI must not plan from them (forgetUndoneRuns
    // resets the warm session's memory). Not after save_failed (round 2
    // trace): the edits are on screen and "Keep mine" can still save them,
    // while a fresh session would replay the row as not saved.
    if (r.recorded && aiRunLedger.NOT_DELIVERED.has(r.outcome)) {
      forgetUndoneRuns(content, `run ${runId} ${r.outcome}`);
    }
    // QA R9 4: a runEndAck command run's stored message follows the outcome:
    // applied keeps it (with what it cost) and marks the edits applied; a run
    // the writer did not receive says so, with its charge. Awaited, so a
    // reload reads it. Returned too, so the chat shows the same line.
    let runEnd = null;
    if (r.recorded) {
      const why = r.note === 'daily_limit_fee' || r.note === 'save_landed_fee' ? r.note : '';
      const charge = { charged: typeof r.charged === 'number' ? r.charged : null, why };
      runEnd = await threadService.updateRunEnd(content._id, runId, (prev, cmd, meta) => {
        // A run that had nothing to apply (failed, stopped) keeps its message:
        // the editor reports those as discarded too.
        // QA R9 final review regB-clean-run-discarded: so does a clean run that
        // wrote nothing (/grammar on clean text: 'done', stored 'not_applied').
        const delivered = prev && (prev.state === 'done' || prev.state === 'partial') && !(meta && meta.runState === 'not_applied');
        if (!delivered) return { runState: 'not_applied' };
        // QA R9 4 (review): applied keeps the message as the chat showed it.
        // Its charge sentence already names what an applied run costs (a held
        // run's ifApplied price, or the fee settled at stream end with its why,
        // such as B81's), and a rebuild would drop that why.
        return aiRunLedger.NOT_DELIVERED.has(r.outcome)
          ? { runEnd: runEndService.notAppliedRunEnd(prev, r.outcome, charge, cmd), runState: 'not_applied', docWrites: 0, reverted: true, ...(typeof r.charged === 'number' ? { charged: r.charged } : {}) }
          : { runState: 'applied', ...(typeof r.charged === 'number' ? { charged: r.charged } : {}) };
      });
    }
    // QA R8 N19: the run's stored row was written at the stream end, when its
    // edits were on their way to the editor ("Command complete. The AI made 1
    // edit.", "1 edit applied"). They were never saved, so the row says that
    // instead, with what the run cost; awaited, so a reload reads it.
    // (QA R9 4: a row that carries a run message was rewritten above.)
    if (r.recorded && r.outcome === 'save_failed' && !runEnd) {
      await threadService.markRunUnsaved(content._id, runId, {
        text: unsavedRunLine(r.charged), charged: r.charged,
      });
    }
    return res.json({
      status: r.recorded ? 'ok' : 'already_recorded',
      outcome: r.outcome, charged: r.charged, fee: r.fee, full: r.full, reduced: !!r.reduced,
      // Review: set when a not-delivered run still settled in full (the daily
      // limit on reduced charges, or its edits were already saved).
      ...(r.message ? { limited: !!r.limited, note: r.note, message: r.message } : {}),
      ...(runEnd ? { runEnd: { state: runEnd.state, text: runEndService.composeText(runEnd) } } : {}),
    });
  } catch (err) {
    console.error('Run-outcome error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.run-outcome' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/run-state
// QA R9 4 (N22): what became of a run's edits after its stream, stored with
// the run so a reload shows the state the chat showed ("Undone" instead of
// "1 edit applied"). No credit effect, idempotent.
//   body: { runId, state: 'undone' | 'partly_undone' | 'applied' }
//         only the run's own author (its user row says who started it);
//         any run with a stored row, typed chat runs included.
//   body: { restoredFrom: ISO time }
//         a version restore put the article back to that time: every run
//         applied after it is undone (any writer of the article).
//   200:  { runState } | { undone: [runId] }
// ─────────────────────────────────────────────────────────────
const RUN_STATES_FROM_EDITOR = new Set(['undone', 'partly_undone', 'applied']);
const runState = async (req, res) => {
  try {
    const { runId, state, restoredFrom } = req.body || {};
    if (typeof restoredFrom === 'string' && restoredFrom) {
      const since = new Date(restoredFrom);
      if (Number.isNaN(since.getTime())) return res.status(400).json({ error: 'restoredFrom must be a date', code: 'INVALID_TIME' });
      const content = await resolveContent(req, res);
      if (!content) return;
      const undone = await threadService.markRunsUndoneSince(content._id, since);
      // Brand Voice round 3 (C1): the AI must not plan from runs that are no
      // longer in the article (forgetUndoneRuns).
      if (undone.length) forgetUndoneRuns(content, 'version restore');
      return res.json({ undone });
    }
    if (typeof runId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(runId)) {
      return res.status(400).json({ error: 'runId is required', code: 'INVALID_RUN_ID' });
    }
    if (!RUN_STATES_FROM_EDITOR.has(state)) {
      return res.status(400).json({ error: 'state must be undone, partly_undone or applied', code: 'INVALID_STATE' });
    }
    const content = await resolveContent(req, res);
    if (!content) return;
    const r = await threadService.setRunState(content._id, runId, state, { userId: req.user?.userId });
    if (r === 'not_found') return res.status(404).json({ error: 'No such run on this article.', code: 'RUN_NOT_FOUND' });
    // A teammate's Undo (the catch-up banner) cannot rewrite the run's record
    // (QA R9). Its memory is not reset either (round 2 trace): a fresh session
    // would replay the unmarked row as applied, while the warm one still holds
    // the edit calls, which the engine's own Undo check takes out
    // (undone_edits.go).
    if (r === 'not_owner') return res.status(403).json({ error: 'Only the person who started this run can change how it is recorded.', code: 'NOT_RUN_OWNER' });
    if (r !== 'ok') return res.status(503).json({ error: 'The run could not be updated. Try again.', code: 'RUN_STATE_UNAVAILABLE' });
    // Brand Voice round 3 (C1): an Undo (whole or part) resets the AI's memory
    // of the article. So does a Redo ("applied", round 3 trace C1-D7): a run
    // made between the Undo and the Redo kept a note that the change was
    // undone, and the next run must re-seed from the thread as it is now.
    forgetUndoneRuns(content, `run ${runId} ${state}`);
    return res.json({ runState: state });
  } catch (err) {
    console.error('Run-state error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.run-state' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/run-lock
// QA R8 N19: the tab that ran the AI still has the run's edits to save (it is
// answering a question, retrying a save, or in the background), so its
// document lock is kept (aiRunLock.keepAlive).
//   body: { writerId }      200: { held: boolean }
// ─────────────────────────────────────────────────────────────
const runLockKeepAlive = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const held = await aiRunLock.keepAlive(Content, content._id, {
      writerId: req.body?.writerId, userId: req.user?.userId,
    });
    return res.json({ held });
  } catch (err) {
    console.error('Run-lock keep-alive error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.run-lock' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /:workspaceNumber/content/:contentNumber/ai/engine-content?sessionId=
// W4-c-2: read the engine session's current document markdown for the
// detached-run catch-up reconcile. Tenancy: the sessionId must be the
// one bound to THIS content. The FE re-applies the returned markdown
// through its normal apply path (never verbatim) so structured blocks
// survive the round-trip.
// ─────────────────────────────────────────────────────────────
const engineContent = async (req, res) => {
  try {
    const sessionId = req.query.sessionId;
    // P2 review (CAVEAT-5): extended-qs can deliver an OBJECT here
    // (?sessionId[$ne]=x) which would flow into the durable-tenancy Mongo
    // query as an operator. Not exploitable end-to-end, but fail it early.
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const content = await resolveContent(req, res);
    if (!content) return;
    // Threads P2 (review GAP-6): the in-memory binding dies with the process,
    // but engine sessions are now recoverable — a post-restart catch-up read
    // used to 409 here even though the session lives on in engine SQLite.
    // Fall back to the DURABLE record: accept a session the thread has seen
    // serve THIS content within 24h. Mid-run side-channels (steer/stop/…)
    // deliberately keep the map-only check — they're instance-affine anyway.
    if (!sessionBoundToContent(content._id.toString(), sessionId)
      && !(await threadService.sessionSeenForContent(content._id, sessionId))) {
      return res.status(409).json({ error: 'Session does not match this content' });
    }
    const doc = await writingEngine.getContent(sessionId);
    return res.json({ title: doc.title || '', content: doc.content || '', wordCount: doc.wordCount || 0 });
  } catch (err) {
    // 404 = the engine evicted the session (TTL) — the catch-up can't reconcile
    // from the engine; the FE falls back to its autosaved mirror. Pass it through.
    if (err.status) {
      return clientPresenter.sendError(res, err, { scope: 'ai.engine-content', keepStatus: true, engine4xxCode: 'request_rejected' });
    }
    console.error('Engine-content error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.engine-content' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /:workspaceNumber/content/:contentNumber/ai/run-status
// W4-c prerequisite: is a run in flight, and how did the last one
// end? Read by the future detached-run catch-up UI.
// ─────────────────────────────────────────────────────────────
const runStatus = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const entry = activeAgentRuns.get(content._id.toString());
    const last = await AgentUsageLog.findOne({ contentId: content._id })
      .sort({ createdAt: -1 })
      .select('source sessionId runId stopReason docWrites images aborted completedAt createdAt')
      .lean();
    // QA B74: how the run ended for the writer (applied / discarded / stopped /
    // save_failed) and whether they stopped it. `offer` is the server's answer
    // to "should the catch-up banner offer this run": never for a run that was
    // stopped, discarded or already applied.
    if (last) {
      const o = last.runId ? await aiRunLedger.outcomeFor(last.runId) : null;
      last.outcome = o ? o.outcome : '';
      last.userStopped = o ? o.userStopped : false;
      // QA B113: ownerSavedAt only informs the offer; it is not sent.
      last.offer = aiRunLedger.shouldOfferCatchUp({ ...last, ownerSavedAt: o ? o.ownerSavedAt : null });
    }
    return res.json({
      // `entry.sessionId` is null between the slot reservation and setupSession
      // returning. Report that as "not active", exactly as this did when no
      // entry existed at all during that window — the catch-up UI keys off the
      // sessionId to reconcile engine content, and a null would send it looking
      // for a session that does not exist yet.
      // QA B113: `runId` lets the "writing continues" banner record how the run
      // ended once it applies the result (it had no run id to report).
      active: entry && entry.sessionId ? { sessionId: entry.sessionId, startedAt: entry.startedAt, runId: entry.runId || '' } : null,
      last: last || null,
    });
  } catch (err) {
    console.error('Run-status error:', err);
    return clientPresenter.sendError(res, err, { scope: 'ai.run-status' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/plan-confirm
// Proxies the user's plan confirmation to the Writing Engine.
// ─────────────────────────────────────────────────────────────
const planConfirm = async (req, res) => {
  try {
    const { sessionId, action, selectedSteps } = req.body;
    if (!sessionId || !action) {
      return res.status(400).json({ error: 'sessionId and action are required' });
    }
    // Tenancy: bind the sessionId to THIS content's active session (see
    // clarifyAnswer). Especially important here — plan-confirm resumes the
    // agent loop and spends credits.
    const content = await resolveContent(req, res);
    if (!content) return;
    if (!sessionBoundToContent(content._id.toString(), sessionId)) {
      return res.status(409).json({ error: 'Session does not match this content (it may have expired). Restart the chat.' });
    }
    // W2-b (review Gap A, defensive): see clarifyAnswer — the resumed run's
    // writes are recorded by its own stream completion; the poison guards
    // against any unobserved-resume edge.
    recordRunDocWrites(content._id.toString(), sessionId, -1);
    const result = await writingEngine.submitPlanConfirm(sessionId, {
      action,
      selectedSteps: selectedSteps || [],
    });
    // Threads Phase 1: the plan decision is user input (engine-side it's an
    // injected pseudo-message that D3's capture never sees). After-success.
    {
      const steps = Array.isArray(selectedSteps) && selectedSteps.length
        ? ` (steps: ${selectedSteps.slice(0, 20).join(', ')})`
        : '';
      const runId = activeAgentRuns.get(content._id.toString())?.runId || '';
      const thread = await threadService.getOrCreateActiveThread(content, req.user?.userId);
      await threadService.appendMessage(thread, {
        kind: 'user',
        text: `[Plan decision] ${action}${steps}`,
        meta: { runId, sessionId, userId: req.user?.userId || null, channel: 'plan-confirm', origin: 'button' },
      });
    }
    return res.json(result);
  } catch (err) {
    console.error('Plan confirm error:', err);
    // 12b: symmetric with clarifyAnswer — a stuck engine (the 30s AbortSignal
    // in submitPlanConfirm fired) is a 504, not a 500.
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return res.status(503).json({ error: 'Engine timed out submitting the plan confirmation', code: 'upstream_timeout' });
    }
    // Pass the engine's HTTP status through instead of flattening to 500.
    return clientPresenter.sendError(res, err, { scope: 'ai.plan-confirm', keepStatus: true, engine4xxCode: 'request_rejected' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /:workspaceNumber/content/:contentNumber/ai/thread
// Threads Phase 1: the active thread's history for the chat bar's
// reload-survival view. Paginated newest-first (?page=0 is the most
// recent page), each page returned ascending ready to render.
// ─────────────────────────────────────────────────────────────
const getThread = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const page = Math.max(0, parseInt(req.query.page, 10) || 0);
    const history = await threadService.getThreadHistory(content._id, { page, viewerUserId: req.user?.userId || null });
    return res.json(history);
  } catch (err) {
    console.error('[threads] getThread error:', err);
    return res.status(500).json({ error: 'Failed to load conversation history' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/threads
// Threads Phase 1 (pulled forward from Phase 4's UX wave): archive the
// active thread and start a fresh one. This makes the chat bar's existing
// "New chat" button REAL — pre-threads it only cleared component state, so
// the "cleared" conversation would resurrect from history on reload.
// (Until Phase 2 ships seeding, the warm ENGINE session may still remember
// the old conversation — pre-existing behavior, unchanged by this route.)
// ─────────────────────────────────────────────────────────────
const newThread = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    // Review BUG-2 (primary guard): archiving mid-run would file the in-flight
    // run's reply on the archived thread (its handler captured the thread doc
    // pre-run). The FE disables the button per-tab only — a second tab /
    // another user / a detached run still reaches here. Same 409 shape as
    // stop-revert. P4: ALSO consult threadWriteLocks — chat runs never
    // register in activeAgentRuns, and agent runs leave it before their
    // convergence append.
    if (activeAgentRuns.has(content._id.toString()) || threadWriteLocks.has(content._id.toString())) {
      return res.status(409).json({ error: 'An AI run is in progress on this document. Stop it (or let it finish) before starting a new conversation.' });
    }
    const thread = await threadService.startNewThread(content, req.user?.userId);
    if (thread && thread.disabled) {
      // Flag off — report cleanly; the FE treats this as "local clear only",
      // which is exactly the pre-threads behavior.
      return res.status(409).json({ error: 'Conversation threads are not enabled' });
    }
    if (!thread) {
      return res.status(500).json({ error: 'Failed to start a new conversation' });
    }
    // Phase 4: the warm engine session still holds the ARCHIVED conversation,
    // and nothing would displace it — the fresh thread is empty, so `taskSeed`
    // skips its replacing seed. Without this the next freeform run answers from
    // the conversation the user just left. Long-standing hole; the route comment
    // above has admitted it since Phase 1.
    forgetSession(content._id.toString());
    return res.json({ threadId: thread._id, status: 'ok' });
  } catch (err) {
    console.error('[threads] newThread error:', err);
    return res.status(500).json({ error: 'Failed to start a new conversation' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /:workspaceNumber/content/:contentNumber/ai/threads
// Threads Phase 4: the picker's list — active first, then archived.
// ─────────────────────────────────────────────────────────────
const listThreads = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const threads = await threadService.listThreads(content._id, {
      limit: Math.max(1, parseInt(req.query.limit, 10) || 20),
    });
    return res.json({ threads });
  } catch (err) {
    console.error('[threads] listThreads error:', err);
    return res.status(500).json({ error: 'Failed to list conversations' });
  }
};

// ─────────────────────────────────────────────────────────────
// POST /:workspaceNumber/content/:contentNumber/ai/threads/:threadId/activate
// Threads Phase 4: resume an archived conversation. Same in-flight-run
// guard as newThread — swapping the active thread mid-run would file the
// run's reply on an archived thread.
//
// Conversations Phase 4 CORRECTION: this used to say "no session surgery — the
// seeding invariant re-seeds the next run". That is true only when a seed
// actually runs, and taskSeed bails out silently in two cases (empty stamp, or
// a replay payload the shaper emptied). Both leave the warm session holding the
// previous conversation. It now evicts; see forgetSession.
// ─────────────────────────────────────────────────────────────
const activateThread = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const { threadId } = req.params;
    if (!threadId || !/^[a-f0-9]{24}$/i.test(threadId)) {
      return res.status(400).json({ error: 'Invalid conversation id' });
    }
    // P4 review BUG-2: threadWriteLocks covers chat runs (never in the
    // registry) and the agent tail window (registry deleted pre-append).
    if (activeAgentRuns.has(content._id.toString()) || threadWriteLocks.has(content._id.toString())) {
      return res.status(409).json({ error: 'An AI run is in progress on this document. Stop it (or let it finish) before switching conversations.' });
    }
    const thread = await threadService.activateThread(content, threadId);
    if (thread && thread.disabled) {
      return res.status(409).json({ error: 'Conversation threads are not enabled' });
    }
    // P4 review BUG-3: a genuine miss is a 404; an internal/race failure is a
    // retryable 503 — never tell the user their conversation "doesn't exist"
    // because Mongo hiccuped (or the bounded activate retry lost).
    if (thread && thread.error) {
      return res.status(503).json({ error: 'Could not switch conversations right now. Please try again.' });
    }
    if (!thread) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    // Phase 4: evict here too, despite the seeding invariant.
    //
    // The invariant re-seeds on a threadId mismatch, and a seed REPLACES engine
    // history — so in the common case switching does displace the old
    // conversation. But `taskSeed` has TWO silent bail-outs, and neither is
    // reachable from the marker check: it returns early when the stamp is null
    // (empty thread), and again when the replay shaper filters every message out
    // — which happens to a thread whose only row is an assistant message, the
    // exact shape the archived-thread re-resolve path produces. In either case
    // no seed runs and the warm session keeps the conversation the user just
    // switched AWAY from.
    //
    // Evicting makes the rule uniform — any conversation switch starts a fresh
    // engine session — and costs one setup on a deliberate, infrequent action.
    // Correctness here is worth more than a reused socket.
    forgetSession(content._id.toString());
    // Conversations Phase 9: report the DRAFT's mode alongside the conversation.
    //
    // Mode lives on the content, not the conversation (Content.mode is the
    // source of truth, and neither activate nor newThread touches it). So
    // switching to an old chat on a draft that is in plan mode silently
    // re-enters plan mode: the document tools are denied by the engine's mode
    // rules and the model can only research and propose. Nothing said so, and
    // the transcript the user just opened gives no hint.
    //
    // Reporting rather than RESETTING is deliberate. Forcing chat here would
    // abandon an in-progress plan the user may have spent a run building —
    // destructive, and surprising in the other direction. The conversation is
    // theirs to switch; the draft's mode is not something switching should
    // silently decide.
    return res.json({
      threadId: thread._id, title: thread.title || '',
      mode: content.mode || 'chat', status: 'ok',
    });
  } catch (err) {
    console.error('[threads] activateThread error:', err);
    return res.status(500).json({ error: 'Failed to switch conversations' });
  }
};

// ─────────────────────────────────────────────────────────────
// PATCH /:workspaceNumber/content/:contentNumber/ai/threads/:threadId
// Conversations Phase 2: rename a conversation. Auto-titles are the first user
// message truncated, which is frequently wrong or ugly.
//
// Carries the SAME in-flight guard as newThread/activateThread even though a
// rename cannot corrupt a run: the four thread routes are one surface, and a
// route that silently behaves differently under load is how the next reader
// concludes the guard is optional.
// ─────────────────────────────────────────────────────────────
const renameThread = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const { threadId } = req.params;
    if (!threadId || !/^[a-f0-9]{24}$/i.test(threadId)) {
      return res.status(400).json({ error: 'Invalid conversation id' });
    }
    if (activeAgentRuns.has(content._id.toString()) || threadWriteLocks.has(content._id.toString())) {
      return res.status(409).json({ error: 'An AI run is in progress on this document. Stop it (or let it finish) before renaming conversations.' });
    }
    const thread = await threadService.renameThread(content, threadId, req.body?.title);
    if (thread && thread.disabled) {
      return res.status(409).json({ error: 'Conversation threads are not enabled' });
    }
    // An empty/whitespace title is rejected rather than stored: a stored empty
    // title re-arms the auto-titler, so the next message would silently rename
    // the conversation again (see threadService.renameThread).
    if (thread && thread.invalid) {
      return res.status(400).json({ error: 'A conversation name cannot be empty' });
    }
    if (thread && thread.error) {
      return res.status(503).json({ error: 'Could not rename the conversation right now. Please try again.' });
    }
    if (!thread) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    return res.json({ threadId: thread._id, title: thread.title || '', status: 'ok' });
  } catch (err) {
    console.error('[threads] renameThread error:', err);
    return res.status(500).json({ error: 'Failed to rename the conversation' });
  }
};

// ─────────────────────────────────────────────────────────────
// DELETE /:workspaceNumber/content/:contentNumber/ai/threads/:threadId
// Conversations Phase 5: remove a conversation permanently.
//
// The in-flight guard is MANDATORY here, not a courtesy. Without it,
// appendMessage's archived-thread re-resolve files the running turn's assistant
// reply onto a freshly minted thread — whose leading assistant row
// shapeThreadForReplay then silently DROPS, so the reply exists in history but
// never in AI memory.
//
// The eviction is equally mandatory: deleting the active conversation leaves
// zero actives, the next run mints an EMPTY thread, and an empty thread makes
// taskSeed skip its replacing seed — so without forgetSession the warm engine
// session would keep answering from the conversation the user just deleted.
// Verified live: backend/scripts/forget-smoke.mjs fails at step 4 without it.
// ─────────────────────────────────────────────────────────────
const deleteThread = async (req, res) => {
  try {
    const content = await resolveContent(req, res);
    if (!content) return;
    const { threadId } = req.params;
    if (!threadId || !/^[a-f0-9]{24}$/i.test(threadId)) {
      return res.status(400).json({ error: 'Invalid conversation id' });
    }
    if (activeAgentRuns.has(content._id.toString()) || threadWriteLocks.has(content._id.toString())) {
      return res.status(409).json({ error: 'An AI run is in progress on this document. Stop it (or let it finish) before deleting conversations.' });
    }
    const result = await threadService.deleteThread(content, threadId);
    if (result && result.disabled) {
      return res.status(409).json({ error: 'Conversation threads are not enabled' });
    }
    if (result && result.error) {
      return res.status(503).json({ error: 'Could not delete the conversation right now. Please try again.' });
    }
    if (!result) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    // Phase 4. Unconditional: the deleted thread may have been the one the warm
    // session was seeded from even when it was not the ACTIVE one (the marker
    // records what was last replayed, not what is current).
    forgetSession(content._id.toString());
    // `wasActive` is load-bearing for the client, not diagnostics: if the user
    // deleted the conversation they were IN, its messages are still on their
    // screen and the header still names it. Only the server knows which one was
    // active, so it has to say.
    return res.json({
      threadId, deleted: result.threads, messages: result.messages,
      wasActive: !!result.wasActive, status: 'ok',
    });
  } catch (err) {
    console.error('[threads] deleteThread error:', err);
    return res.status(500).json({ error: 'Failed to delete the conversation' });
  }
};

// ─────────────────────────────────────────────────────────────
// GET /skills — user-facing wrapper around the internal skills bridge.
// Auth is the workspaceRoutes global token check; we don't require a
// workspaceNumber because skills are global to the writing-engine.
// ─────────────────────────────────────────────────────────────
const listSkills = async (req, res) => {
  try {
    const skills = await writingEngine.listSkills();
    res.json({ skills: Array.isArray(skills) ? skills : [] });
  } catch (err) {
    console.error('[skills] proxy failed:', err.message);
    res.status(502).json({ error: 'writing-engine unreachable', detail: err.message });
  }
};

// ─── Cross-controller helper ───────────────────────────────────────
//
// Phase 2 / Task #100: when analysis re-runs mid-edit, the engine session
// keeps the stale brief in memory until the next setupSession() call (i.e.,
// until the next chat/agent invocation). For a writer mid-conversation,
// that means seeing the live SEO gauge with outdated targets.
//
// resyncBriefIfActive(contentId) re-pushes the brief + context files for
// the already-open session, so the gauge updates as soon as analysis
// finishes — no need to start a new chat to pick up the new data.
//
// Returns true when a push happened, false when no active session exists.
// Logs errors but never throws; analysisController treats this as best-effort.
async function resyncBriefIfActive(contentId) {
  if (!contentId) return false;
  const key = contentId.toString();
  const entry = contentSessionMap.get(key);
  if (!entry) return false;

  // Reload the content with the freshly-saved analysis fields.
  const content = await Content.findById(key).lean().catch(() => null);
  if (!content) return false;

  try {
    const brief = benchmarkToContentBrief(content);
    // Re-append the link inventory — pushBrief replaces the whole brief on
    // the engine, so omitting this here would strip availableLinks from the
    // live session after every analysis re-run.
    try {
      const workspaceId = content.workspaceId || content.workspace;
      brief.availableLinks = await buildAvailableLinks(
        workspaceId,
        brief.targetKeyword,
        brief.secondaryKeywords,
      );
      // R3: keep the allowlist in sync too — pushBrief replaces the whole brief.
      brief.allowlistUrls = await buildAllowlistUrls(workspaceId);
    } catch (err) {
      console.error('availableLinks rebuild failed (non-fatal):', err.message);
    }
    await writingEngine.pushBrief(entry.sessionId, brief);

    // Also refresh the context files (research-outline / seo-targets /
    // content-audit) so ReadFile tool calls in the next turn see the same
    // updates the gauge does.
    const contextFiles = {};
    if (content.recommendedOutline || content.competitorPages?.length || content.peopleAlsoAsk?.length) {
      contextFiles['research-outline.md'] = buildResearchOutlineMd(content);
    }
    if (brief && (brief.nlpTerms?.length || brief.secondaryKeywords?.length || brief.targetKeyword)) {
      contextFiles['seo-targets.md'] = buildSeoTargetsMd(brief);
    }
    const latestAudit = content.audits?.[content.audits.length - 1];
    if (latestAudit) {
      const auditMd = buildContentAuditMd(latestAudit);
      if (auditMd) contextFiles['content-audit.md'] = auditMd;
    }
    if (Object.keys(contextFiles).length > 0) {
      await writingEngine.pushContextFiles(entry.sessionId, contextFiles);
    }

    entry.lastUsed = Date.now();
    console.log(`[resync] pushed fresh brief + context to session ${entry.sessionId} for content ${key}`);
    return true;
  } catch (err) {
    console.error(`[resync] failed for content ${key}:`, err.message);
    return false;
  }
}

module.exports = { chat, agent, generateImage, inlineEdit, INLINE_EDIT_COST_ACTION, recheckReviewList, autocomplete, rehostImage, uploadImage, clarifyAnswer, planConfirm, steer, stopRevert, stopRun, runOutcome, runState, runLockKeepAlive, engineContent, runStatus, getThread, newThread, listThreads, activateThread, renameThread, deleteThread, listSkills, resyncBriefIfActive,
  // Exported for test coverage (cost-ledger usage tap + Phase-4 preset resolver).
  // Not part of the runtime API surface.
  makeUsageTap, resolvePreset, clampAgentBudget, persistReviewList,
  checkArticleAllowance, commitArticleGeneration, generationOutcome, MAX_COVERED_REGENERATIONS,
  // Exported so tests can seed the content→session binding (resume tenancy)
  // and pin the W2-b doc-write marker's session guard.
  contentSessionMap, rememberSession, recordRunDocWrites, shouldSkipDocumentPush,
  // Conversations Phase 4: exported so tests can pin "a destructive thread
  // action makes the engine forget" — the property Phase 5's delete rests on.
  forgetSession,
  // Brand Voice round 3 (C1): an Undo resets the AI's memory of the article.
  forgetUndoneRuns, loadSessionVoice,
  // P2: exported for the seeding-marker contiguity tests (review BUG-2).
  maybeBumpSeededMarker,
  // P4: exported for the thread-write-lock guard tests (review BUG-2).
  lockThreadWrites, unlockThreadWrites,
  // Exported for the setupSession evicted-session (404) retry test.
  setupSession,
  // W4-b: exported for the stop-revert registry lifecycle test.
  activeAgentRuns };
