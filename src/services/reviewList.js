'use strict';

/**
 * "Review before publishing": the checklist the writing engine sends at the
 * end of an article run (Auto-write, plan-then-draft drafts) as one SSE event,
 *
 *   {"type":"review_list","reviewList":{"total":N,"items":[{id,kind,severity,text,heading,message}]}}
 *
 * and again on the completion payload (complete.completion.reviewList).
 *
 * The stream tap forwards the engine's bytes untouched, so the browser gets the
 * event as the engine wrote it. This module only shapes the copy the backend
 * KEEPS on the content item (Content.reviewList) so a reload can show the list:
 * known kinds and severities only, strings capped, the item count capped, so a
 * malformed or oversized payload cannot bloat every later read of the document.
 */

const crypto = require('crypto');

// V8 adds the finish passes' kinds: seo_gap, answer_first, unfinished_step.
// QA R11 M2 adds brief_check: a client fact or price the brief does not give,
// a structure ask not met, old text kept on a from-scratch rewrite.
// QA R12 adds two checks computed from the document alone: placeholder_link (a
// link to example.com and the like) and duplicate_text (a paragraph or a
// sentence the article has twice).
const KINDS = new Set(['unsourced_figure', 'dated_figure', 'repeated_section', 'long_section', 'link_mismatch', 'seo_gap', 'answer_first', 'unfinished_step', 'brief_check', 'placeholder_link', 'duplicate_text']);
const SEVERITIES = new Set(['high', 'medium', 'low']);

// The engine quotes at most 220 characters; a little slack for its own
// ellipsis handling, never unbounded.
const MAX_TEXT = 240;
const MAX_HEADING = 300;
const MAX_MESSAGE = 600;
// A long article can carry many findings. Past this the list is no longer a
// checklist anyone works through; the stored copy keeps the first ones and the
// engine's own total.
const MAX_ITEMS = 100;

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * The stored shape of an engine reviewList, or null when the payload is not a
 * review list at all. An empty list is a valid list ({ total: 0, items: [] }):
 * it says "this run found nothing to check", which replaces an older list.
 */
function sanitizeReviewList(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.items)) return null;
  const items = [];
  const seen = new Map();
  const used = new Set();
  for (const it of raw.items) {
    if (items.length >= MAX_ITEMS) break;
    if (!it || typeof it !== 'object') continue;
    const kind = typeof it.kind === 'string' ? it.kind : '';
    if (!KINDS.has(kind)) continue;
    const text = str(it.text, MAX_TEXT);
    const message = str(it.message, MAX_MESSAGE);
    if (!text && !message) continue;
    const heading = str(it.heading, MAX_HEADING);
    items.push({
      id: pickId(it.id, kind, heading, text, seen, used),
      kind,
      severity: SEVERITIES.has(it.severity) ? it.severity : 'medium',
      text,
      heading,
      message,
    });
  }
  const n = Number(raw.total);
  const total = Number.isFinite(n) && n >= items.length ? Math.min(Math.round(n), 10000) : items.length;
  return { total, items };
}

// ── Item ids and checks (V8) ────────────────────────────────────────────────
//
// Every item has a stable id: the first 12 hex characters of
// sha1(kind|heading|text); the n-th repeat of the same triple in one list
// hashes kind|heading|text|n. The engine sets it (review_ids.go); a list from
// an older engine gets the same ids here. The editor's checks are kept on the
// stored list as checks: { [id]: state }, and a later run's list keeps the
// checks of the ids it still has.

const ID_RE = /^[0-9a-f]{12}$/;
const CHECK_STATES = new Set(['checked', 'removed', 'softened', 'sourced']);

function reviewItemId(kind, heading, text, n = 0) {
  const key = `${kind}|${heading}|${text}${n > 0 ? `|${n}` : ''}`;
  return crypto.createHash('sha1').update(key, 'utf8').digest('hex').slice(0, 12);
}

// The engine's id when it is well formed and not taken; else the rule's id.
function pickId(given, kind, heading, text, seen, used) {
  const base = `${kind}|${heading}|${text}`;
  let n = seen.get(base) || 0;
  let id = typeof given === 'string' && ID_RE.test(given) && !used.has(given) ? given : '';
  if (!id) {
    id = reviewItemId(kind, heading, text, n);
    while (used.has(id)) { n += 1; id = reviewItemId(kind, heading, text, n); }
  }
  seen.set(base, n + 1);
  used.add(id);
  return id;
}

/** checks narrowed to known states of ids the list has (never a key Mongo would read as an operator). */
function sanitizeChecks(raw, ids) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, state] of Object.entries(raw)) {
    if (ID_RE.test(id) && ids.has(id) && CHECK_STATES.has(state)) out[id] = state;
  }
  return out;
}

/** The checks of an older stored list that a newer list still has items for. */
function carryReviewChecks(prevStored, nextList) {
  if (!prevStored || !nextList || !Array.isArray(nextList.items)) return {};
  return sanitizeChecks(prevStored.checks, new Set(nextList.items.map((i) => i.id)));
}

/**
 * The update that stores a new list (Content.reviewList) in ONE write: a
 * pipeline that keeps the stored checks of the new list's ids, read inside the
 * write, so a check mark saved while a run stores its list is never lost.
 * Everything from the list is a $literal (an item text such as "$600 or more"
 * is data, never a field path). A stored checks value that is not an object
 * counts as no checks, so it cannot fail the store.
 */
function reviewListStoreUpdate(list, { runId = '', at = new Date(), docHash = '', voiceSignature = '' } = {}) {
  const ids = list.items.map((i) => i.id);
  // QA R12: the editor's hash of the document the list was checked against
  // (Check again sends it). A run's list is stored without one: the backend
  // cannot compute the editor's hash, so that list reads as "not checked
  // against this text yet" and the editor checks it once.
  const hash = sanitizeDocHash(docHash);
  const head = { total: list.total, items: list.items, runId, at };
  if (hash) head.docHash = hash;
  // Brand Voice round 3 (M3): the voice the list was checked with (GET
  // /ai/voice resolved.signature, sent by Check again), so every editor of
  // the article can tell a list checked with an older voice.
  const sig = sanitizeVoiceSignature(voiceSignature);
  if (sig) head.voiceSignature = sig;
  const prevChecks = {
    $cond: [{ $eq: [{ $type: '$reviewList.checks' }, 'object'] }, '$reviewList.checks', { $literal: {} }],
  };
  const kept = {
    $arrayToObject: {
      $filter: {
        input: { $objectToArray: prevChecks },
        as: 'c',
        cond: { $and: [{ $in: ['$$c.k', { $literal: ids }] }, { $in: ['$$c.v', { $literal: [...CHECK_STATES] }] }] },
      },
    },
  };
  return [{
    $set: {
      reviewList: { $mergeObjects: [{ $literal: head }, { checks: kept }] },
    },
  }];
}

/**
 * The stored list (Content.reviewList) as the editor reads it: items with ids,
 * checks of those ids only, runId and at kept. null when there is none.
 */
function storedReviewList(raw) {
  const list = sanitizeReviewList(raw);
  if (!list) return null;
  const out = { ...list, checks: sanitizeChecks(raw.checks, new Set(list.items.map((i) => i.id))) };
  if (typeof raw.runId === 'string') out.runId = raw.runId.slice(0, 100);
  if (raw.at) out.at = raw.at;
  const docHash = sanitizeDocHash(raw.docHash);
  if (docHash) out.docHash = docHash;
  const voiceSignature = sanitizeVoiceSignature(raw.voiceSignature);
  if (voiceSignature) out.voiceSignature = voiceSignature;
  return out;
}

// Brand Voice round 3: the voice signature (services/contentVoice
// voiceSignature: lowercase hex). Anything else is no signature.
const VOICE_SIG_RE = /^[0-9a-f]{8,64}$/;
function sanitizeVoiceSignature(v) {
  return typeof v === 'string' && VOICE_SIG_RE.test(v) ? v : '';
}

// QA R12: the editor's document hash (components/editor/reviewList
// reviewDocHash: lowercase base 36). Anything else is no hash.
const DOC_HASH_RE = /^[0-9a-z]{4,40}$/;
function sanitizeDocHash(v) {
  return typeof v === 'string' && DOC_HASH_RE.test(v) ? v : '';
}

module.exports = {
  sanitizeReviewList, storedReviewList, carryReviewChecks, sanitizeChecks, reviewItemId, reviewListStoreUpdate, sanitizeDocHash, sanitizeVoiceSignature,
  REVIEW_KINDS: KINDS, REVIEW_SEVERITIES: SEVERITIES, MAX_REVIEW_ITEMS: MAX_ITEMS,
  REVIEW_ID_RE: ID_RE, REVIEW_CHECK_STATES: CHECK_STATES,
};
