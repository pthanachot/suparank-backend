'use strict';

/**
 * The backend's own OpenRouter credential, and what the provider means when
 * it refuses a call made with it (QA B35).
 *
 * Content Audit, Writing Quality and the AI Tracker analyzer are the only
 * callers. Chat, agent runs and analysis go through the two engines, which
 * hold their own keys, so those keep working while this one is refused.
 *
 * The writer only ever gets the plain copy for `code` (clientPresenter). The
 * `line` is for the server log: the provider's HTTP status, its own error
 * code and message, and what that combination means. Never the key.
 */

const rawKey = () => (typeof process.env.OPENROUTER_API_KEY === 'string' ? process.env.OPENROUTER_API_KEY.trim() : '');

/**
 * Why the variable holds no key that can be sent, or null when it does.
 * - A blank value used to go out as an empty bearer (a provider 401).
 * - A value with a line break or a control character inside makes fetch throw
 *   before any request, with the whole header, key included, in the error
 *   text, which was logged. No key contains a space or a non-ASCII character
 *   either, so such a value is never sent.
 */
function keyDefect() {
  const key = rawKey();
  if (!key) return 'key_missing (the variable is unset or blank on this service)';
  if (/[^\x21-\x7E]/.test(key)) return 'key_malformed (the value holds a space, a line break or a non-ASCII character, which no key contains: paste it again)';
  return null;
}

/** The key as it is sent: trimmed, '' when there is none that can be sent. */
function openRouterKey() {
  return keyDefect() ? '' : rawKey();
}

const NOT_JSON = /^non-JSON body/;

// [status, message pattern or null, client code, cause, what it means].
// First match wins. The client code follows from the status alone; a pattern
// only picks the wording for the log, so an unknown message still gets the
// right code and its text is in the line either way.
// llm_auth is "the key or its account needs the operator": 401, 402 and 403.
// A 402 used to answer llm_model_unavailable, whose copy tells the writer to
// try again in a few minutes, which is false for an account with no credit.
const RULES = [
  [401, /no auth|missing auth/i, 'llm_auth', 'key_not_sent', 'the provider found no credential in the request, so the value is not a key it can read'],
  [401, null, 'llm_auth', 'key_rejected', 'the provider does not accept this key, which is wrong, revoked, disabled or expired: replace it'],
  [403, /limit exceeded/i, 'llm_auth', 'key_limit_reached', 'the key is valid but its spend limit is used up: raise the limit or replace the key'],
  [403, /moderation|flagged/i, 'llm_auth', 'input_flagged', 'the provider moderation refused this text; the key is fine'],
  [403, NOT_JSON, 'llm_auth', 'edge_blocked', 'an edge or firewall page answered instead of the API; the key was not judged'],
  [403, null, 'llm_auth', 'access_denied', 'the provider refused this key for this request: a key or account restriction, or a provider or region policy'],
  [402, null, 'llm_auth', 'no_credit', 'the account or key cannot pay for this request: add credit'],
  [404, /data policy/i, 'llm_model_unavailable', 'data_policy', 'the account privacy settings exclude every provider of these models'],
  [404, null, 'llm_model_unavailable', 'no_endpoint', 'no provider serves these models for this account: a retired model id or a provider filter'],
  [400, /not a valid model/i, 'llm_unreachable', 'invalid_model_id', 'a model id in the request does not exist'],
  [429, null, 'llm_rate_limited', 'rate_limited', 'the provider is rate limiting this key or model'],
  [408, null, 'llm_timeout', 'timeout', 'the provider timed out'],
];
const OTHER = ['llm_unreachable', 'provider_error', 'the provider failed or answered in an unexpected way'];

/** Provider text made safe for one log line: no key, no line breaks, bounded. */
function clean(value, apiKey, max = 300) {
  let text = typeof value === 'string' ? value : JSON.stringify(value) || '';
  if (apiKey) text = text.split(apiKey).join('[key]');
  return text.replace(/\bsk-[\w-]{8,}/g, '[key]').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Explain one provider error.
 *
 * @param {number} status  HTTP status of the answer. 200 for an `error` that
 *                         arrived inside a stream: its own code classifies it.
 * @param {*} error        the provider's `error` object (or string, or null)
 * @param {string} apiKey  only so it can be kept out of the line
 * @param {string} [fallback] message when the provider sent none
 * @returns {{ code: string, cause: string, line: string }}
 */
function explainProviderError(status, error, apiKey, fallback = '(no message)') {
  const e = error && typeof error === 'object' ? error : { message: typeof error === 'string' ? error : '' };
  const meta = e.metadata && typeof e.metadata === 'object' ? e.metadata : {};
  const message = clean(e.message || fallback, apiKey);
  const classStatus = status >= 400 ? status : Number(e.code) || 0;
  const rule = RULES.find(([s, pattern]) => s === classStatus && (!pattern || pattern.test(message)));
  const [code, cause, meaning] = rule ? rule.slice(2) : OTHER;

  const parts = [`status=${status}`, `cause=${cause} (${meaning})`];
  if (e.code != null) parts.push(`provider_code=${clean(e.code, apiKey, 40)}`);
  if (meta.provider_name) parts.push(`provider=${clean(meta.provider_name, apiKey, 40)}`);
  // Says whether the value has the provider's key shape, nothing about its
  // content: another provider's key pasted into this variable is a 401 too.
  if (classStatus === 401 || classStatus === 403) parts.push(`key_format=${/^sk-or-/.test(apiKey) ? 'sk-or' : 'not sk-or'}`);
  parts.push(`body=${message}`);
  if (meta.raw != null) parts.push(`raw=${clean(meta.raw, apiKey, 200)}`);
  return { code, cause, line: parts.join(' ') };
}

/** Read and explain a refused (non-2xx) provider answer. Never throws. */
async function readUpstreamFailure(res, apiKey) {
  const text = await Promise.resolve().then(() => res.text()).catch(() => '');
  let body = null;
  try { body = JSON.parse(text); } catch { /* an edge page, not the provider's JSON */ }
  if (body && typeof body === 'object') return explainProviderError(res.status, body.error || body, apiKey);
  return explainProviderError(res.status, null, apiKey, text ? `non-JSON body: ${text}` : '(no body)');
}

module.exports = { openRouterKey, keyDefect, explainProviderError, readUpstreamFailure };
