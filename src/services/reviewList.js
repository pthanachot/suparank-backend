'use strict';

/**
 * "Review before publishing": the checklist the writing engine sends at the
 * end of an article run (Auto-write, plan-then-draft drafts) as one SSE event,
 *
 *   {"type":"review_list","reviewList":{"total":N,"items":[{kind,severity,text,heading,message}]}}
 *
 * and again on the completion payload (complete.completion.reviewList).
 *
 * The stream tap forwards the engine's bytes untouched, so the browser gets the
 * event as the engine wrote it. This module only shapes the copy the backend
 * KEEPS on the content item (Content.reviewList) so a reload can show the list:
 * known kinds and severities only, strings capped, the item count capped, so a
 * malformed or oversized payload cannot bloat every later read of the document.
 */

const KINDS = new Set(['unsourced_figure', 'dated_figure', 'repeated_section', 'long_section', 'link_mismatch']);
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
  for (const it of raw.items) {
    if (items.length >= MAX_ITEMS) break;
    if (!it || typeof it !== 'object') continue;
    const kind = typeof it.kind === 'string' ? it.kind : '';
    if (!KINDS.has(kind)) continue;
    const text = str(it.text, MAX_TEXT);
    const message = str(it.message, MAX_MESSAGE);
    if (!text && !message) continue;
    items.push({
      kind,
      severity: SEVERITIES.has(it.severity) ? it.severity : 'medium',
      text,
      heading: str(it.heading, MAX_HEADING),
      message,
    });
  }
  const n = Number(raw.total);
  const total = Number.isFinite(n) && n >= items.length ? Math.min(Math.round(n), 10000) : items.length;
  return { total, items };
}

module.exports = { sanitizeReviewList, REVIEW_KINDS: KINDS, REVIEW_SEVERITIES: SEVERITIES, MAX_REVIEW_ITEMS: MAX_ITEMS };
