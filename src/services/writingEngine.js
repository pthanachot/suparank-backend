/**
 * Writing Engine client — manages sessions and communication
 * with the AI Writing Engine (Go service).
 *
 * The Writing Engine is stateless per-conversation. Each AI interaction:
 * 1. Creates a session
 * 2. Pushes the document (markdown) and SEO brief
 * 3. Sends the user's prompt
 * 4. Receives edits or new document content
 * 5. Session is discarded
 */

// The writing engine (agentic chat/agent/plan, /api/session/*) is a SEPARATE
// app from the analysis engine (ENGINE_URL, /api/analyze etc.). Resolve only
// WRITING_ENGINE_URL — never fall back to ENGINE_URL, or a split-host deploy
// would send session traffic to the analysis engine.
const WRITING_ENGINE_URL = process.env.WRITING_ENGINE_URL || 'http://localhost:8090';

// Bound for the quick config-push / metadata calls below (createSession,
// pushDocument, pushBrief, …). Without a deadline a hung engine holds the
// request open for undici's ~300s default, stacking up requests. Streaming
// helpers (sendChatMessageStream, startAgent) are intentionally exempt — they
// run for minutes and are bounded only by the caller's disconnect signal.
const ENGINE_PUSH_TIMEOUT_MS = 30000;
// fast-plan invokes the LLM, so it needs more headroom than a pure config push.
const ENGINE_FAST_PLAN_TIMEOUT_MS = 60000;

/**
 * Standard headers for engine calls. The engine authenticates callers with
 * a shared internal key (X-Internal-Key ← ENGINE_INTERNAL_KEY) and rejects
 * requests without it — see writing-engine internal auth middleware.
 */
function engineHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    ...(process.env.ENGINE_INTERNAL_KEY && {
      'X-Internal-Key': process.env.ENGINE_INTERNAL_KEY,
    }),
    ...extra,
  };
}

/**
 * B73/B36: the push helpers used to drop the engine's error body, so the
 * cause of a 500 existed only in the engine's own log. Read a bounded summary,
 * log it here, and hand it back for the caller's log line. It is NEVER put in
 * the error message (that could reach the client).
 */
async function readEngineErrorBody(res, what, sessionId) {
  let body = '';
  try {
    body = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch { /* body unreadable; the status is still logged */ }
  console.error(`[writing-engine] ${what} failed status=${res.status} session=${sessionId} body=${body || '(empty)'}`);
  return body;
}

/**
 * Create a new Writing Engine session.
 * @returns {Promise<string>} sessionId
 */
async function createSession(signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session`, {
    method: 'POST',
    headers: engineHeaders(),
    signal: signal ?? AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Writing Engine: create session failed (${res.status})`);
  }
  const data = await res.json();
  return data.sessionId;
}

/**
 * Push document content to a Writing Engine session.
 * @param {string} sessionId
 * @param {string} markdownContent
 */
async function pushDocument(sessionId, markdownContent, signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/document`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ content: markdownContent }),
    signal: signal ?? AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = new Error(`Writing Engine: push document failed (${res.status})`);
    err.engineBody = await readEngineErrorBody(res, 'push document', sessionId);
    err.status = res.status; // 13b: lets setupSessionLite retry once on a stale-session 404
    throw err;
  }
}

/**
 * Push SEO brief to a Writing Engine session.
 * @param {string} sessionId
 * @param {Object} brief - ContentBrief object
 */
async function pushBrief(sessionId, brief) {
  if (!brief || !brief.targetKeyword) return;
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/brief`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify(brief),
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = new Error(`Writing Engine: push brief failed (${res.status})`);
    err.engineBody = await readEngineErrorBody(res, 'push brief', sessionId);
    err.status = res.status; // parity with pushDocument (line 74): brief is a
    // FATAL push wired into setupSession's recreate-retry (isGone checks
    // reason.status === 404). Without this, a stale-session 404 on a reused
    // session whose document push was hash-skipped is invisible to the retry
    // and aborts setup instead of self-healing.
    throw err;
  }
}

/**
 * Push the session's brand voice (Brand Voice QA, Dec 2026, contract C1): the
 * readable guide and the checkable rules (writing-engine internal/voice Rules,
 * built by services/sessionVoice). Empty content with null rules CLEARS the
 * session's voice and rules, so a reused session never keeps the last voice.
 *
 * An engine from before this change ignores `rules` and refuses "" with 400;
 * err.status lets the caller treat that refusal as non-fatal.
 *
 * @param {string} sessionId
 * @param {string} markdownContent - Combined brand voice + avatar markdown ('' clears)
 * @param {object|null} [rules] - the voice rules, or null
 * @param {AbortSignal} [signal] - bounds the push (the inline-edit path passes a shorter one)
 */
async function pushBrandVoice(sessionId, markdownContent, rules = null, signal) {
  const content = typeof markdownContent === 'string' ? markdownContent : '';
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/brand-voice`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ content, rules: rules && typeof rules === 'object' ? rules : null }),
    signal: signal ?? AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = new Error(`Writing Engine: push brand voice failed (${res.status})`);
    err.engineBody = await readEngineErrorBody(res, 'push brand voice', sessionId);
    err.status = res.status;
    throw err;
  }
}

/**
 * Push the workspace's image style to a Writing Engine session.
 * The engine applies it to AI-generated images and AI-modified stock photos
 * so the site's visuals stay consistent.
 *
 * NOTE: no early-return on empty — an empty style is meaningful (it CLEARS
 * the style, important for reused sessions after the user removes a style).
 *
 * @param {string} sessionId
 * @param {string} style - preset name (e.g. "editorial") or custom prompt; '' clears
 * @param {AbortSignal} [signal] - 11d: bounds the push so a hung engine can't
 *        hold the image-setup path on undici's ~300s default
 */
async function pushImageStyle(sessionId, style, signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/image-style`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ style: style || '' }),
    signal: signal ?? AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Writing Engine: push image style failed (${res.status})`);
  }
}

/**
 * Send a chat message to the Writing Engine via SSE streaming.
 * The engine's /chat endpoint streams every event (thinking_delta,
 * text_delta, tool_start, document_diff, complete, error) so the UI
 * can render the model's reasoning and draft text live.
 *
 * Returns the raw fetch Response — caller is responsible for reading
 * the SSE stream from response.body.
 *
 * @param {string} sessionId
 * @param {string} prompt
 * @param {AbortSignal} [signal] - optional signal to abort the stream when the client disconnects
 * @returns {Promise<Response>} The raw fetch response (SSE stream)
 */
// opts.replyOnly (QA B33): a text-deliverable turn (/meta-description etc.)
// whose answer is the reply itself. Forwarded as `reply_only` so the engine
// runs the turn without document-mutating tools. Omitted when false, so an
// older engine sees a byte-identical body.
// opts.articleHasBody (QA R9 8): the article already has content, so the
// engine offers no planning tools (services/planClosure.engineArticleHasBody).
// Omitted when false, like reply_only; an older engine ignores the key.
async function sendChatMessageStream(sessionId, prompt, signal, preset, opts = {}) {
  const payload = { prompt };
  if (opts.replyOnly === true) payload.reply_only = true;
  if (opts.articleHasBody === true) payload.articleHasBody = true;
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/chat`, {
    method: 'POST',
    headers: engineHeaders(preset ? { 'X-Model-Preset': preset } : {}),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Writing Engine chat failed (${res.status}): ${body}`);
  }
  return res;
}

/**
 * Start an agent run via SSE streaming.
 * Returns a readable stream of SSE events.
 *
 * @param {string} sessionId
 * @param {string} goal
 * @param {number} [targetScore=75]
 * @param {number} [maxIterations=5]
 * @param {AbortSignal} [signal] - optional signal to abort the stream when the client disconnects
 * @param {string[]} [allowedTools] - restrict agent to only these tools (e.g. ["EditTool"])
 * @returns {Promise<Response>} The raw fetch response (SSE stream)
 */
// extra (QA R9): named run fields, so later ones do not grow the positional
// list. extra.articleHasBody (item 8): as on the chat call above.
async function startAgent(sessionId, goal, targetScore = 75, maxIterations = 5, signal, allowedTools, mode, preset, imagePass = false, imageBudget = 0, editPolicy = undefined, maxWordLoss = undefined, extra = {}) {
  const payload = { goal, targetScore, maxIterations };
  // QA R9 final review bill-04: the stop reasons this backend knows beyond
  // those of before R9. Without it the engine sends its failed-edit stop as
  // edits_refused, which a backend from before R9 holds. Older engines ignore it.
  payload.stopReasons = ['edits_failed'];
  if (extra && extra.articleHasBody === true) payload.articleHasBody = true;
  // QA R9 5: the command's scope (services/commandScope.js): line spans of a
  // picked part, "whole", or "typed" for the engine to read. An older engine
  // ignores the key and keeps its own readers.
  if (extra && extra.scope && typeof extra.scope === 'object') payload.scope = extra.scope;
  // QA B33: the engine's run-level word-loss budget. 1 = none, sent for runs
  // that write the whole article (Auto-write, Regenerate, a plan draft), where
  // a new draft may be shorter than the old one. Absent = the engine derives
  // the budget from the command's edit policy and the goal. An older engine
  // ignores the key.
  if (typeof maxWordLoss === 'number' && maxWordLoss > 0 && maxWordLoss <= 1) {
    payload.maxWordLoss = maxWordLoss;
  }
  // Phase 5: the command's EditTool policy (COMMAND_EDIT_POLICY), e.g.
  // "proofread" for /grammar. Absent = no extra limits.
  if (editPolicy) {
    payload.editPolicy = editPolicy;
  }
  if (allowedTools?.length > 0) {
    payload.allowedTools = allowedTools;
  }
  if (mode) {
    payload.mode = mode;
  }
  // Only sent when a command opts in (COMMAND_IMAGE_PASS — empty today). The
  // engine treats an absent flag as off, so omitting it is the safe default.
  if (imagePass) {
    payload.imagePass = true;
  }
  // How many images this run may generate. The engine grants NOTHING unless
  // asked, and clamps what we ask for, so omitting this is the safe default
  // for every run nobody is billing for images.
  if (imageBudget > 0) {
    payload.imageBudget = imageBudget;
  }
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/agent`, {
    method: 'POST',
    headers: engineHeaders(preset ? { 'X-Model-Preset': preset } : {}),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Writing Engine: agent start failed (${res.status}): ${body}`);
  }
  // Return raw response — caller reads the SSE stream
  return res;
}

/**
 * Generate an image directly (no chat loop).
 * Uses the Writing Engine's /generate-image endpoint.
 *
 * @param {string} sessionId
 * @param {{ description: string, format: 'svg' | 'png', style?: string }} params
 * @returns {Promise<{ format: string, url?: string, svg?: string }>}
 */
async function generateImage(sessionId, { description, format, style }) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/generate-image`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ description, format, style }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: image generation failed (${res.status}): ${body}`);
    // R2b: the engine now requires the session (404 on unknown id). Carry the
    // status so the controller can drop a stale contentSessionMap entry
    // (engine redeployed with a fresh DB) and retry with a new session.
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * R15: Cmd+K-style inline edit — the fast, single-call path for the editor's
 * quick actions (Rewrite/Expand/Shorten/Readability). Non-streaming: the engine
 * runs one validation-model pass and returns the replacement text.
 *
 * The engine requires selectedText to exist verbatim in the session document
 * (push it first via pushDocument/setupSession) and returns
 * { originalText, editedText, applied, diff, error? }.
 *
 * @param {string} sessionId
 * @param {{ selectedText: string, instruction: string, context?: string, preview?: boolean }} params
 * @returns {Promise<{ originalText: string, editedText: string, applied: boolean, diff?: object, error?: string }>}
 */
async function inlineEdit(sessionId, { selectedText, instruction, context, preview, selectionFormat, action }) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/inline-edit`, {
    method: 'POST',
    headers: engineHeaders(),
    // W5-a: preview=true → engine computes the replacement + diff without
    // mutating its document (the editor applies on accept).
    // B68/B69: selectionFormat + action are additive (undefined keys are
    // dropped by JSON.stringify; an old engine ignores them).
    body: JSON.stringify({ selectedText, instruction, context, preview: !!preview, selectionFormat, action }),
    // 20s > the engine's 15s LLM client timeout, so on a slow model the
    // engine's own cleaner error (→ 422 → chat fallback) usually wins the
    // race instead of an abort here surfacing as a generic 502. (Was 15s ==
    // 15s, a coin flip.) Not a hard guarantee: the engine also spends time on
    // the DB apply + webhook after the model call.
    // B68/B69: 35s, because a rejected reply gets one engine-side retry.
    signal: AbortSignal.timeout(35000),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Writing Engine: inline edit failed (${res.status}): ${body}`);
  }
  return res.json();
}

/**
 * V8 "Check again": the engine's review list for the session's document (or
 * `content`), built with no model call. `previous` is the stored list's items,
 * so the engine keeps the ones no builder recomputes while they are still in
 * the document. Returns { reviewList }.
 */
async function recheckReviewList(sessionId, { content, previous, brief, briefPushed } = {}) {
  const payload = { content: content || '', previous: Array.isArray(previous) ? previous : [] };
  // QA R12: the article's brief rides along. The engine gives it to a session
  // that has none (a fresh one after a deploy), so SEO items are recomputed
  // instead of kept as they were. briefPushed says the caller did send what
  // the article has, so "still no brief" means the article has none.
  if (brief && brief.targetKeyword) payload.brief = brief;
  if (briefPushed) payload.briefPushed = true;
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/review-list`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Writing Engine: review list check failed (${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

/**
 * W5-b: ghost-text autocomplete. Non-streaming, latency-critical single call —
 * the engine's /complete needs only the surrounding text (never the document),
 * so this is the lightest engine hop we make. Propagates err.status so the
 * controller can recreate an evicted (404) session and retry once.
 *
 * @param {string} sessionId
 * @param {{textBefore:string, textAfter?:string, maxTokens?:number}} args
 * @param {AbortSignal} [signal] caller's abort (client-disconnect + budget cap).
 *   Falls back to a short timeout so a hung engine can't pin the request.
 * @returns {Promise<{completion?:string, error?:string, usage?:object}>}
 */
async function complete(sessionId, { textBefore, textAfter, maxTokens }, signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/complete`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ textBefore, textAfter, maxTokens }),
    signal: signal ?? AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: complete failed (${res.status}): ${body}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * Threads Phase 2: seed a session's conversation history from the durable
 * thread (shaped [{role, content}] — see threadService.shapeThreadForReplay).
 * REPLACES the engine session's history. The engine claims the single-flight
 * lock for the write; 409 (run in flight) propagates via err.status so
 * setupSession's seed task can surface it as the existing busy path.
 */
async function seedMessages(sessionId, messages, signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/messages`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ messages }),
    signal: signal ?? AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: seed messages failed (${res.status}): ${body}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * Threads Phase 3: summarize a span of thread rows into a compaction record.
 * Session-independent (the backend owns all thread state). 70s timeout — the
 * engine's dedicated compact client allows 60s for ~24k-token inputs; ours
 * must outlast it so the engine's cleaner error wins the race.
 */
async function compact({ messages, previousSummary, maxTokens }, signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/compact`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ messages, previousSummary: previousSummary || '', maxTokens: maxTokens || 1200 }),
    signal: signal ?? AbortSignal.timeout(70000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: compact failed (${res.status}): ${body}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Pricing launch A5: the request kinds POST /api/request-kind may answer.
const REQUEST_KINDS = new Set(['whole', 'rewrite', 'narrow', 'chat_only', 'continue', 'other']);
const REQUEST_KIND_TIMEOUT_MS = 1500;

// The engine route's body cap (4 MB) holds these slices JSON-escaped.
const REQUEST_KIND_GOAL_CHARS = 20000;
const REQUEST_KIND_ARTICLE_CHARS = 200000;

/**
 * Pricing launch A5: what a typed message asks for, read by the engine's own
 * request classifier (the one a typed run applies at its start). No model
 * call. `article` is the document the run will start on (markdown from the
 * server's blocks: its word count decides a stub); `sessionId` is the session
 * the run will reuse, if any (its conversation decides a Continue).
 * Returns { kind, articleWords, stub } (articleWords/stub null when the engine
 * did not say). Throws on any failure (the caller decides); an answer outside
 * the known kinds is "other".
 */
async function requestKind({ goal, article = '', articleWords = 0, sessionId = '', previousKind = '' }, signal) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/request-kind`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({
      goal: String(goal || '').slice(0, REQUEST_KIND_GOAL_CHARS),
      article: String(article || '').slice(0, REQUEST_KIND_ARTICLE_CHARS),
      article_words: Math.max(0, Math.round(Number(articleWords) || 0)),
      session_id: sessionId ? String(sessionId) : '',
      previous_kind: previousKind || '',
    }),
    signal: signal ?? AbortSignal.timeout(REQUEST_KIND_TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = new Error(`Writing Engine: request-kind failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const kind = data && typeof data.kind === 'string' ? data.kind : '';
  const words = Number(data && data.article_words);
  return {
    kind: REQUEST_KINDS.has(kind) ? kind : 'other',
    articleWords: Number.isFinite(words) && words >= 0 ? words : null,
    stub: data && typeof data.stub === 'boolean' ? data.stub : null,
  };
}

// ─── M5: plan-mode push methods ─────────────────────────────────────────
//
// Express orchestrates plan-mode state by pushing the current view onto
// the Go session at the start of each chat request. Three independent
// pushes (mode/plan/cfs) avoid an "everything-or-nothing" call so a
// future evolution can update one without re-sending the others.
//
// All three are best-effort — if Go is unreachable we log and let the
// chat proceed (Go falls back to chat-mode defaults). The push payloads
// are tolerant: pushing the same state twice is a no-op.

/**
 * Push the session mode (chat | plan | execute) and an optional explicit
 * allowedTools list. When allowedTools is omitted, Go derives the set
 * from its FilterByMode mapping.
 */
async function pushMode(sessionId, mode, allowedTools) {
  const body = { mode };
  if (Array.isArray(allowedTools) && allowedTools.length > 0) {
    body.allowedTools = allowedTools;
  }
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/mode`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Writing Engine: push mode failed (${res.status}): ${text}`);
    // Parity with pushDocument/pushBrief: setupSession's recreate-retry keys
    // off `.status === 404`. A non-chat mode push is FATAL now, so without
    // this a session the engine had evicted would hard-fail the run instead of
    // self-healing — the retry could not see that the cause was a dead session.
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * Push the current Plan onto the session. Pass `null` (or omit) to
 * clear the session's plan snapshot — used after /plan/reject so a
 * subsequent /plan/enter doesn't start from a stale archived plan.
 *
 * The plan should already be in the Go-side wire shape (use
 * planSerializer.toGoPlan to convert from a Mongoose doc).
 */
async function pushPlan(sessionId, plan) {
  const payload = plan == null ? 'null' : JSON.stringify(plan);
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/plan`, {
    method: 'POST',
    headers: engineHeaders(),
    body: payload,
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Writing Engine: push plan failed (${res.status}): ${text}`);
  }
  return res.json();
}

/**
 * Push CFS connection info — baseUrl + internal API key + workspace/
 * content scoping. Go's tool layer (ListContext/ReadContext/...) uses
 * these to call back into Express's /api/internal/cfs/* routes.
 */
async function pushCFSConfig(sessionId, { baseUrl, apiKey, workspaceNumber, contentNumber }) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/cfs`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ baseUrl, apiKey, workspaceNumber, contentNumber }),
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Writing Engine: push cfs failed (${res.status}): ${text}`);
    // Parity with pushDocument/pushBrief/pushMode. This push is FATAL in plan
    // mode, so without a status setupSession's recreate-retry cannot recognise
    // a 404 as a dead session — and entering plan mode on an evicted session
    // would hard-fail instead of self-healing. CFS is not hash-skipped at all,
    // so it 404s on EVERY evicted reuse, making this the likeliest of the four
    // to be the one that notices.
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * Call Go's fast-plan generator to produce a draft plan from the
 * brief + outline + index summary. Returns the generated skeleton —
 * caller is responsible for persisting it as a Plan in Mongo.
 */
async function generateFastPlan(sessionId, { brief, outline, indexSummary, rules }) {
  // CE10: `rules` (the article's voice rules, sessionVoicePayload().rules)
  // lets the outline's headings follow the voice's habits. Omitted when null:
  // an engine from before CE10 ignores unknown fields anyway.
  const body = { brief, outline, indexSummary };
  if (rules) body.rules = rules;
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/fast-plan`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ENGINE_FAST_PLAN_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Writing Engine: fast-plan failed (${res.status}): ${text}`);
  }
  return res.json();
}

/**
 * Fetch the list of available skills from the writing-engine. Used by
 * Express's GET /api/internal/skills bridge.
 */
async function listSkills() {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/skills`, {
    method: 'GET',
    headers: engineHeaders({ Accept: 'application/json' }),
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Writing Engine: list skills failed (${res.status}): ${text}`);
  }
  return res.json();
}

/**
 * Submit the user's clarify answer to the Writing Engine.
 * Called when the user responds to an AskUserTool popup.
 *
 * @param {string} sessionId - Go engine session ID
 * @param {string} answer - User's chosen answer
 * @returns {Promise<{status: string}>}
 */
async function submitClarifyAnswer(sessionId, answer) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/clarify-answer`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ answer }),
    // Depositing the answer into the engine's clarify channel is sub-second;
    // without a signal a hung engine holds this request on undici's ~300s
    // default and the user's modal spinner with it.
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: clarify answer failed (${res.status}): ${body}`);
    err.status = res.status; // let the controller pass the engine status through
    throw err;
  }
  return res.json();
}

/**
 * W4-a: queue a mid-run steering message. Side-channel like clarify-answer —
 * the engine injects it between turns of the in-flight run; 409 when no run
 * is active (caller tells the user to send it as a normal message).
 *
 * @param {string} sessionId
 * @param {string} message
 */
async function steer(sessionId, message) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/steer`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ message }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: steer failed (${res.status}): ${body}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * W4-c-2: read a session's CURRENT document markdown. Used by the detached-run
 * catch-up path — when a run finished while the editor was closed, the FE pulls
 * the engine's authoritative markdown and re-applies it through the normal
 * apply path (markdownToBlocks → mergeUiMetadata), never verbatim.
 *
 * @param {string} sessionId
 * @returns {Promise<{title:string, content:string, format:string, wordCount:number}>}
 */
async function getContent(sessionId) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/content`, {
    method: 'GET',
    headers: engineHeaders(),
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: get content failed (${res.status}): ${body}`);
    err.status = res.status; // let the controller pass the engine status through (404 = session evicted)
    throw err;
  }
  return res.json();
}

/**
 * Push context files (.md virtual files) to a Writing Engine session.
 * The AI reads these on demand via ReadFile tool.
 *
 * @param {string} sessionId
 * @param {Object<string, string>} files - Map of filename → markdown content
 */
async function pushContextFiles(sessionId, files) {
  if (!files || Object.keys(files).length === 0) return;
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/context-files`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify({ files }),
    signal: AbortSignal.timeout(ENGINE_PUSH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Writing Engine: push context files failed (${res.status})`);
  }
}

/**
 * Submit the user's plan confirmation response.
 *
 * @param {string} sessionId - Go engine session ID
 * @param {Object} response - { action: "confirm"|"retry"|"reject", selectedSteps: string[] }
 */
async function submitPlanConfirm(sessionId, response) {
  const res = await fetch(`${WRITING_ENGINE_URL}/api/session/${sessionId}/plan-confirm`, {
    method: 'POST',
    headers: engineHeaders(),
    body: JSON.stringify(response),
    // 12b: mirror submitClarifyAnswer — resuming the agent loop past the
    // confirm is sub-second on the engine's side, so bound the hop instead of
    // letting a hung engine hold the request (and the user's modal) on
    // undici's ~300s default. The controller maps the TimeoutError to 504.
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Writing Engine: plan confirm failed (${res.status}): ${body}`);
    err.status = res.status; // let the controller pass the engine status through
    throw err;
  }
  return res.json();
}

// E8: liveness probe for /health. Non-fatal by design — the caller reports the
// result as informational and never flips its own status on engine-down. Tightly
// timed so a slow/hung engine can't stall the (frequently polled) health check.
async function checkEngineHealth() {
  try {
    const res = await fetch(`${WRITING_ENGINE_URL}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok ? 'ok' : 'unhealthy';
  } catch {
    return 'unreachable';
  }
}

// Cached engine capability read. /health also reports image_storage ("b2" =
// durable, "memory" = images expire within the hour), which the agent route
// needs BEFORE starting an image-capable run — but it must not add a round
// trip per request, and a health blip must not block writing.
let engineCapsCache = { at: 0, caps: null };
const ENGINE_CAPS_TTL_MS = 60 * 1000;

/**
 * @returns {Promise<{imageStorage: string|null}>} imageStorage is null when
 *   the engine could not be reached or did not report — callers must treat
 *   that as "unknown", never as "not durable", or a health blip would start
 *   refusing legitimate work.
 */
async function getEngineCapabilities() {
  const now = Date.now();
  if (engineCapsCache.caps && now - engineCapsCache.at < ENGINE_CAPS_TTL_MS) {
    return engineCapsCache.caps;
  }
  let caps = { imageStorage: null };
  try {
    const res = await fetch(`${WRITING_ENGINE_URL}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const body = await res.json();
      if (typeof body?.image_storage === 'string') {
        caps = { imageStorage: body.image_storage };
      }
    }
  } catch { /* unknown — cached briefly so a flapping engine isn't hammered */ }
  // Stamped AFTER the fetch, not from `now`: starting the TTL at request time
  // silently shortens the window by the round trip, and under concurrent cold
  // misses the SLOWEST response would otherwise install itself last carrying
  // the OLDEST timestamp.
  engineCapsCache = { at: Date.now(), caps };
  return caps;
}

// Drops the 60s capability cache. Called by tests only — nothing wires it to a
// route, so it is NOT an operational escape hatch today: after an operator
// fixes B2 and restarts the engine, the choices are wait out the TTL or
// restart the backend. Wire it to an admin/health action before relying on it.
function __resetEngineCapsCache() {
  engineCapsCache = { at: 0, caps: null };
}

module.exports = {
  createSession,
  checkEngineHealth,
  getEngineCapabilities,
  __resetEngineCapsCache,
  pushDocument,
  pushBrief,
  pushBrandVoice,
  pushImageStyle,
  pushMode,
  pushPlan,
  pushCFSConfig,
  generateFastPlan,
  listSkills,
  sendChatMessageStream,
  startAgent,
  generateImage,
  inlineEdit,
  recheckReviewList,
  complete,
  seedMessages,
  compact,
  requestKind, // pricing launch A5
  submitClarifyAnswer,
  steer,
  getContent,
  pushContextFiles,
  submitPlanConfirm,
  WRITING_ENGINE_URL,
  engineHeaders,
};
