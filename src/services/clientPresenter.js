'use strict';

/**
 * Client presentation boundary (QA B09/B81/B73/B36).
 *
 * The one place that decides what error text a writer may see. Handlers pass
 * whatever they caught; this module answers with a stable code and plain
 * copy. Raw causes (service names, status codes, engine bodies, provider
 * text) go to the log only, tagged with a short reference id the writer can
 * quote to support.
 *
 * Rule from the review: presentation happens on EGRESS only. Nothing here is
 * used when storing rows or building the model's memory.
 */

const crypto = require('crypto');

const GENERIC_CODE = 'internal_error';

// code -> { message, retryable, status }. `status` is the HTTP status used
// when the handler has not started a stream. Never 502/504: Cloudflare
// replaces those bodies with its own page, so the JSON would never arrive.
const ERROR_COPY = Object.freeze({
  ai_start_failed: {
    message: 'The AI could not start. Nothing was charged. Try again.',
    retryable: true,
    status: 503,
  },
  engine_unavailable: {
    message: 'The AI service is not responding right now. Try again in a moment.',
    retryable: true,
    status: 503,
  },
  busy: {
    message: 'Another AI run is still working on this document. Wait for it to finish (or stop it), then try again.',
    retryable: true,
    status: 409,
  },
  // QA D2: the credit reservation kept hitting write conflicts (parallel runs
  // in one org). No transaction committed. Never a 402: the writer has credits.
  credits_busy: {
    message: 'Your credits could not be checked just now. Nothing was charged. Please try again.',
    retryable: true,
    status: 503,
  },
  request_rejected: {
    message: 'That request could not be completed. Refresh the page and try again.',
    retryable: false,
    status: 400,
  },
  run_not_found: {
    message: 'That AI run is no longer active. Start it again.',
    retryable: false,
    status: 404,
  },
  context_unavailable: {
    message: 'Plan mode is unavailable right now because the document context could not be loaded. Nothing was charged. Please try again in a few minutes.',
    retryable: true,
    status: 503,
  },
  // The key, or the account behind it, needs the operator: refused, over its
  // limit or out of credit. Since QA R9 an ops alert (opsAlert.js) emails and
  // notifies the admins, but the writer cannot see or speed that up, so the
  // copy claims no notification and promises no recovery time. Not
  // retryable: no retry from the writer can succeed until the operator fixes
  // the key, so the panels disable Run for the session (QA R10 C1) and the
  // copy does not ask the writer to try again.
  llm_auth: {
    message: 'This review is unavailable right now because of a problem on our side. You were not charged.',
    retryable: false,
    status: 503,
  },
  llm_model_unavailable: {
    message: 'The review service is unavailable right now. You were not charged. Try again in a few minutes.',
    retryable: true,
    status: 503,
  },
  llm_rate_limited: {
    message: 'The review service is busy right now. You were not charged. Try again in a minute.',
    retryable: true,
    status: 503,
  },
  llm_unreachable: {
    message: 'The review service could not be reached. You were not charged. Try again.',
    retryable: true,
    status: 503,
  },
  llm_timeout: {
    message: 'The review took too long to start. You were not charged. Try again.',
    retryable: true,
    status: 503,
  },
  llm_stream_failed: {
    message: 'The review stopped before it finished. You were not charged. Try again.',
    retryable: true,
    status: 503,
  },
  upstream_unavailable: {
    message: 'A service this feature depends on is not responding right now. Try again in a moment.',
    retryable: true,
    status: 503,
  },
  upstream_timeout: {
    message: 'This took too long and was stopped. Try again.',
    retryable: true,
    status: 503,
  },
  [GENERIC_CODE]: {
    message: 'Something went wrong on our side. Try again.',
    retryable: true,
    status: 500,
  },
});

// Own-property lookup: an err.code of "constructor" or "toString" must not
// resolve to an Object.prototype member and pass for a copy entry.
function hasCopy(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_COPY, code);
}

function newRef() {
  return crypto.randomBytes(4).toString('hex');
}

function isEngineClientError(err) {
  return typeof err?.message === 'string' && /^Writing Engine\b/i.test(err.message);
}

function isNetworkError(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError') return true;
  if (err.name === 'TypeError' && /fetch failed/i.test(err.message || '')) return true;
  const c = err.cause?.code || err.code;
  return ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(c);
}

/** Pick the stable code for a caught error. Unknown input → GENERIC_CODE. */
function classifyError(err) {
  if (!err) return GENERIC_CODE;
  if (hasCopy(err.clientCode)) return err.clientCode;
  if (hasCopy(err.code)) return err.code;
  if (isEngineClientError(err)) {
    if (err.status === 409) return 'busy';
    if (err.status === 404) return 'run_not_found';
    if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) return 'request_rejected';
    return 'engine_unavailable';
  }
  if (isNetworkError(err)) return 'engine_unavailable';
  return GENERIC_CODE;
}

/**
 * Turn a caught error into what the client may see.
 * @param {unknown} err
 * @param {{ scope?: string, fallbackCode?: string, log?: (...a: unknown[]) => void }} [opts]
 * @returns {{ code: string, message: string, retryable: boolean, status: number, ref?: string }}
 */
function presentError(err, opts = {}) {
  const log = opts.log || console.error;
  let code = classifyError(err);
  // An error our own code worded for the writer (clientMessage, never set by
  // an upstream) is not a failure to disguise: it keeps its sentence, its code
  // and its status, and gets no support reference.
  if (typeof err?.clientMessage === 'string' && err.clientMessage && !hasCopy(err.clientCode)) {
    const own = typeof err.clientStatus === 'number' ? err.clientStatus : err.status;
    const out = {
      code: typeof err.clientCode === 'string' && err.clientCode ? err.clientCode : 'request_rejected',
      message: err.clientMessage,
      retryable: err.retryable === true,
      status: typeof own === 'number' && own >= 400 && own <= 499 ? own : 400,
    };
    if (!opts.quiet) log(`[client-error] code=${out.code} scope=${opts.scope || 'unknown'} status=${out.status} cause=${err.message}`);
    return out;
  }
  if (code === GENERIC_CODE && hasCopy(opts.fallbackCode)) code = opts.fallbackCode;
  // Handlers where an engine 4xx is not "busy" or "run gone" (answering a
  // question, steering) name the code an engine 4xx should read as.
  if (hasCopy(opts.engine4xxCode) && isEngineClientError(err) &&
      typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    code = opts.engine4xxCode;
  }
  const copy = ERROR_COPY[code];
  const out = { code, message: copy.message, retryable: copy.retryable, status: copy.status };
  // An error that carries its own writer-facing sentence (set on purpose by
  // our code, never by an upstream) keeps it.
  if (typeof err?.clientMessage === 'string' && err.clientMessage) out.message = err.clientMessage;
  if (code === GENERIC_CODE) {
    out.ref = newRef();
    out.message = `${copy.message} If it keeps happening, contact support and quote reference ${out.ref}.`;
    log(`[client-error] ref=${out.ref} scope=${opts.scope || 'unknown'} status=${err?.status ?? 'n/a'} cause=`, err);
  } else if (!opts.quiet) {
    log(`[client-error] code=${code} scope=${opts.scope || 'unknown'} status=${err?.status ?? 'n/a'} cause=${err?.cause?.message || err?.message || String(err)}`);
  }
  return out;
}

/** JSON body for a non-stream error answer. `error` keeps old clients working. */
function errorBody(p) {
  return {
    error: p.message,
    code: p.code,
    message: p.message,
    retryable: p.retryable,
    ...(p.ref && { ref: p.ref }),
  };
}

/** SSE `error` event for a stream the backend itself ends. */
function sseErrorEvent(p) {
  return {
    type: 'error',
    code: p.code,
    error: p.message,
    retryable: p.retryable,
    ...(p.ref && { ref: p.ref }),
  };
}

/** Answer a caught error on a response that has not started streaming. */
function sendError(res, err, opts = {}) {
  const p = presentError(err, opts);
  // keepStatus: handlers whose clients branch on the engine's own 4xx (404 =
  // session evicted, 409 = busy) keep that number; only the TEXT is replaced.
  // 502/504 are never passed on (Cloudflare replaces those bodies).
  let status = opts.status || p.status;
  const own = err?.status;
  if (opts.keepStatus && typeof own === 'number' && own >= 400 && own <= 599) {
    status = own === 502 || own === 504 ? 503 : own;
  }
  return res.status(status).json(errorBody(p));
}

/** Build an Error that already carries a stable client code. */
function codedError(code, cause, extra = {}) {
  const copy = hasCopy(code) ? ERROR_COPY[code] : ERROR_COPY[GENERIC_CODE];
  const e = new Error(copy.message);
  e.clientCode = code;
  e.code = code;
  e.status = copy.status;
  e.retryable = copy.retryable;
  if (cause) e.cause = cause;
  Object.assign(e, extra);
  return e;
}

// ── Engine-relayed SSE error events (QA c01, leak route 2/3) ────────────────
//
// The backend pipes the engine's SSE bytes to the browser. Deltas pass through
// untouched; an `error` event has its text replaced here, keyed by the engine's
// own error code. The engine's wording ("autonomous agent cannot run while
// session is in plan mode", edit-tool validation text naming old_string and
// new_string) goes to the log with a reference id, never to the writer.
// The event keeps its `code`: the frontend branches on it (busy, truncation).
const ENGINE_EVENT_COPY = Object.freeze({
  api_error: 'The AI service is temporarily unavailable. Please try again.',
  busy: ERROR_COPY.busy.message,
  max_turns: 'The AI reached its step limit before finishing. Progress so far is saved. Send another message to continue where it left off.',
  max_edits: 'The AI reached its edit limit before finishing. Progress so far is saved. Send another message to continue where it left off.',
  max_iterations: 'The AI reached its step limit before finishing. Progress so far is saved. Send another message to continue where it left off.',
  token_budget: 'This run reached its size limit and was stopped. Progress so far is saved. Send another message to continue.',
  output_limit: 'The response was too long to finish in one go. The partial result is saved. Try a smaller request or split the task.',
  repeated_tool_failure: 'The AI got stuck on a change that kept failing, so the run was stopped. Edits already made are kept. Try again, or word the request differently.',
  edits_no_effect: 'The AI tried several edits that changed nothing, so the run was stopped. Try again, or word the request differently.',
  // QA R9 3 (N20): a command run that ended on an error after its edits
  // landed (a truncation: the editor applies the held edits).
  api_error_after_edits: 'The AI service stopped responding before the run finished. The edits it made are kept. Send another message to continue.',
  repeated_failure_after_edits: 'The AI got stuck on a change that kept failing, so the run was stopped. Edits already made are kept. Send another message to continue.',
  image_storage_unavailable: 'Images cannot be generated right now. Nothing was changed. Try again later.',
  image_budget_spent: 'This run reached its image limit, so no more images were added.',
  cancelled: 'The run was cancelled.',
});

// QA R6 (set F item 2): a slash command holds its edits in the editor until
// the stream ends cleanly, and an engine error ends it before they are
// applied (the editor stops at the error). For such a run the general line's
// "Edits already made are kept" was false: nothing reached the article. The
// run is settled as not delivered (aiController), and its line says so.
const ENGINE_EVENT_COPY_HELD = Object.freeze({
  repeated_tool_failure: 'The AI got stuck on a change that kept failing, so the run was stopped. Nothing from this run was applied. Try again, or word the request differently.',
  // QA R9 3: an editor from before R9 does not know these codes, stops at
  // them and drops the held edits (the run is settled as not received).
  api_error_after_edits: 'The AI service stopped responding before the run finished. Nothing from this run was applied. Try again in a minute.',
  repeated_failure_after_edits: 'The AI got stuck on a change that kept failing, so the run was stopped. Nothing from this run was applied. Try again, or word the request differently.',
});

// Sentences the engine already words for the writer. An event carrying exactly
// one of these keeps it (so "busy, wait a moment" is not flattened into
// "unavailable"). Anything else is replaced.
const ENGINE_SAFE_SENTENCES = new Set([
  'The AI service is temporarily unavailable. Please try again.',
  'The AI service is busy right now. Please wait a moment and try again.',
  'The request was cancelled before it finished.',
  'You are still planning this article. Write the draft or discard the plan, then run this command again.',
]);

/**
 * Present one engine SSE event for the browser. Returns the SAME object when
 * nothing needs to change (the caller then forwards the original bytes), else a
 * new event with writer-facing text.
 *
 * Handles `error` events, and a `complete` event that carries an `error`
 * string. Egress only: callers must keep reading the ORIGINAL event for
 * anything they store.
 */
function presentEngineEvent(ev, opts = {}) {
  if (!ev || typeof ev !== 'object') return ev;
  const isError = ev.type === 'error';
  const isCompleteWithError = ev.type === 'complete' && typeof ev.error === 'string' && ev.error;
  if (!isError && !isCompleteWithError) return ev;
  const log = opts.log || console.error;
  const raw = typeof ev.error === 'string' ? ev.error : '';
  const detail = typeof ev.detail === 'string' ? ev.detail : '';
  const code = typeof ev.code === 'string' ? ev.code : '';
  let message;
  let ref;
  if (ENGINE_SAFE_SENTENCES.has(raw)) {
    message = raw;
  } else if (opts.holdsEdits && code && Object.prototype.hasOwnProperty.call(ENGINE_EVENT_COPY_HELD, code)) {
    message = ENGINE_EVENT_COPY_HELD[code];
  } else if (code && Object.prototype.hasOwnProperty.call(ENGINE_EVENT_COPY, code)) {
    message = ENGINE_EVENT_COPY[code];
  } else if (!code && /^cancelled$/i.test(raw.trim())) {
    message = ENGINE_EVENT_COPY.cancelled;
  } else {
    ref = newRef();
    message = `${ERROR_COPY[GENERIC_CODE].message} If it keeps happening, contact support and quote reference ${ref}.`;
  }
  if (message === raw && !detail) return ev;
  if (!ref && (message !== raw || detail)) ref = newRef();
  log(`[client-error] engine-event ref=${ref} scope=${opts.scope || 'ai.stream'} type=${ev.type} code=${code || 'none'} raw=${JSON.stringify(raw)}${detail ? ` detail=${JSON.stringify(detail)}` : ''}`);
  const out = { ...ev, error: message };
  delete out.detail;
  // The reference is shown to the writer only on the generic line; for known
  // codes it is in the log line above and on the event for support tooling.
  out.ref = ref;
  return out;
}

module.exports = {
  ENGINE_EVENT_COPY,
  ENGINE_EVENT_COPY_HELD,
  presentEngineEvent,
  ERROR_COPY,
  GENERIC_CODE,
  classifyError,
  presentError,
  errorBody,
  sseErrorEvent,
  sendError,
  codedError,
  isEngineClientError,
  isNetworkError,
};
