/**
 * QA R9 item 6: what an open editor tab learns about the stored article
 * without sending a save (GET /api/workspace/:wn/content/:cn/sync).
 *
 * An idle tab used to learn about another tab's (or a teammate's, or an AI
 * run's) save only from the answer to a save of its own, so it kept showing
 * old text with no notice. Every body write bumps content.revision
 * (services/contentRevision), so a cheap poll of the revision catches AI
 * edits, Undo, Revert and version restore alike.
 *
 * Contract (C-SYNC), 200:
 *   {
 *     revision: number,
 *     status: string,
 *     aiRun: null | { mine: boolean, streaming: boolean, startedAt: string|null },
 *     lastEdit: null | { source: 'ai'|'person', byYou: boolean, byThisTab: boolean, at: string },
 *     score: number|null, wordCount: number|null,
 *     citabilitySnapshot: null | { score, covered, total, at },
 *     pollMs: number,
 *     content?: { revision, title, description, slug, blocks }   // only when the caller is behind
 *   }
 *   or { disabled: true, pollMs: 0 } when CONTENT_SYNC_POLL_MS=0 (kill switch).
 * Query: rev (the revision the tab holds), writer (its editor-session id, the
 * one its saves carry), seen (the revision whose body this tab was already
 * sent and could not take yet: not sent again).
 * aiRun is relative to the caller and never carries a writer or user id.
 */

const aiRunLock = require('./aiRunLock');

const DEFAULT_POLL_MS = 3000;
const MIN_POLL_MS = 1000;
const MAX_POLL_MS = 60000;

// The poll reads only these; the body is read only when the caller is behind.
const HEAD_PROJECTION = Object.freeze({
  revision: 1, status: 1, locked: 1, aiRun: 1, lastWriter: 1, lastBodyEdit: 1,
  score: 1, wordCount: 1, citabilitySnapshot: 1,
});
// One read builds the whole answer when the body is sent, so the labels and
// the body always describe the same revision.
const BODY_PROJECTION = Object.freeze({ ...HEAD_PROJECTION, title: 1, slug: 1, description: 1, blocks: 1 });

/** How often editors poll (env CONTENT_SYNC_POLL_MS). 0 or "off" turns the sync off. */
function syncPollMs(env = process.env) {
  const raw = env.CONTENT_SYNC_POLL_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_POLL_MS;
  if (String(raw).trim().toLowerCase() === 'off') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_POLL_MS;
  if (n <= 0) return 0;
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Math.round(n)));
}

/** A non-negative integer from the query, else null. */
function parseRev(v) {
  if (typeof v !== 'string' || !/^\d{1,12}$/.test(v)) return null;
  return Number(v);
}

/** The body goes out only to a caller that is behind and was not already sent it. */
function needsBody(rev, seen, revision) {
  if (rev === revision) return false;
  return seen !== revision;
}

function iso(d) {
  if (!d) return null;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

/** The AI run lock, relative to the caller (null when no lock is in force). */
function syncAiRun(aiRun, writerId, now = Date.now()) {
  if (!aiRunLock.isActive(aiRun, now)) return null;
  return {
    mine: !!writerId && aiRun.writerId === writerId,
    streaming: !aiRun.ended,
    startedAt: iso(aiRun.startedAt),
  };
}

/** Who made the last body write, relative to the caller. */
function syncLastEdit(lastBodyEdit, lastWriter, writerId, userId) {
  if (!lastBodyEdit || !lastBodyEdit.at) return null;
  return {
    source: lastBodyEdit.source === 'ai' ? 'ai' : 'person',
    byYou: !!userId && String(lastBodyEdit.userId || '') === String(userId),
    byThisTab: !!writerId && !!lastWriter && lastWriter.id === writerId,
    at: iso(lastBodyEdit.at),
  };
}

function syncCitability(snap) {
  if (!snap || typeof snap !== 'object') return null;
  return { score: snap.score ?? null, covered: snap.covered ?? null, total: snap.total ?? null, at: iso(snap.at) };
}

/**
 * The C-SYNC answer for one stored row (see the contract above).
 * toClient: the controller's toClientContent, so the body is block for block
 * what GET returns (image URL migration included) and the editor's body key
 * matches.
 */
function buildSyncState(row, { writerId = null, userId = null, includeBody = false, pollMs = DEFAULT_POLL_MS, toClient, now = Date.now() } = {}) {
  const revision = Number(row.revision) || 0;
  const out = {
    revision,
    status: typeof row.status === 'string' && row.status ? row.status : 'draft',
    aiRun: syncAiRun(row.aiRun, writerId, now),
    lastEdit: syncLastEdit(row.lastBodyEdit, row.lastWriter, writerId, userId),
    score: typeof row.score === 'number' ? row.score : null,
    wordCount: typeof row.wordCount === 'number' ? row.wordCount : null,
    citabilitySnapshot: syncCitability(row.citabilitySnapshot),
    pollMs,
  };
  if (includeBody) {
    const c = toClient ? toClient(row) : row;
    out.content = {
      revision,
      title: c.title ?? '',
      description: c.description ?? '',
      slug: c.slug ?? '',
      blocks: Array.isArray(c.blocks) ? c.blocks : [],
    };
  }
  return out;
}

module.exports = {
  DEFAULT_POLL_MS, MIN_POLL_MS, MAX_POLL_MS, HEAD_PROJECTION, BODY_PROJECTION,
  syncPollMs, parseRev, needsBody, syncAiRun, syncLastEdit, buildSyncState,
};
