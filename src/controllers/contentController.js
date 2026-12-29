const mongoose = require('mongoose');
const Content = require('../models/Content');
// startAnalysis, not runAnalysis: both call sites below are fire-and-forget, and
// the wrapper guarantees the promise can never reject and kill the process.
// claimAnalysisRun (AI Search audit A2/C3): the same atomic run claim every
// analysis route uses.
const { startAnalysis, claimAnalysisRun } = require('./analysisController');
const imageStorage = require('../services/imageStorage');
const auditService = require('../services/auditService');
const creditService = require('../services/creditService');
const tierService = require('../services/tierService');
const { pruneVersions } = require('../services/versionRetention');
const costLedger = require('../services/costLedgerService');
const { isSupportedLanguage, isSelectableLanguage } = require('../config/locales');
const { claimArticleSlot, quotaCtxFromReq } = require('../services/articleQuotaService');
const { sanitizeBlocks, sanitizeVersions } = require('../utils/sanitizeBlockHtml');
const { normalizePublishedUrl, isUnchangedPublishedUrl } = require('../services/urlNormalize');
const {
  parseBaseRevision, parseWriter, revisionFilter, revisionUpdate, conflictBody, RevisionInputError,
} = require('../services/contentRevision');
const { presentAnalysisError } = require('../services/analysisErrors');
const { doneLockBody, isReopen, touchesContent, changesContent, dropContent } = require('../services/doneLock');
// QA R9 item 2: the live AI Search snapshot and its done-time copy.
const { citabilityUpdates } = require('../services/citabilityAtDone');
const aiRunLock = require('../services/aiRunLock');
const { taskMarker } = require('../services/blocksToMarkdown');
const clientPresenter = require('../services/clientPresenter');
const { canonicalKeyword } = require('../services/keywordService');
const contentVoice = require('../services/contentVoice');

/** A src the save path would rehost (data URI or temporary engine URL). */
const pendingRehost = (src) => typeof src === 'string'
  && (src.startsWith('data:image/') || imageStorage.looksLikeEngineImageUrl(src));

/**
 * Done lock: the stored copy as a client holds it, so a body that merely
 * echoes what GET returned is never mistaken for an edit. GET migrates old
 * public image URLs (toClientContent) and every save runs the sanitizer, so
 * an old document stored before either existed compares in that same form.
 */
function asClientSees(current) {
  const c = toClientContent(current);
  return { ...c, blocks: Array.isArray(c.blocks) ? sanitizeBlocks(c.blocks).blocks : c.blocks };
}

/**
 * The ONE client shape of a content document (GET, PUT, POST and the 409
 * revision_conflict body all use it):
 *   - per-user favorite state stripped (never leaves the API),
 *   - internal article-quota bookkeeping stripped,
 *   - old public B2 image URLs migrated,
 *   - analysis error presented as code + friendly copy (never raw engine text),
 *   - `revision` always present (0 for rows that predate it).
 */
function toClientContent(doc) {
  if (!doc) return doc;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  // analysisCreditTxId (AI Search audit C2): an internal credit reservation id.
  // analysisAuditQuota (AI Search re-trace A3): internal usage-counter keys.
  // QA R9 item 6: lastBodyEdit names the user who saved last; only the sync
  // endpoint reads it, and it answers "by you or not", never the id.
  // eslint-disable-next-line no-unused-vars
  const { favoritedBy, articleQuotaCtx, lastWriter, analysisCreditTxId, analysisAuditQuota, lastBodyEdit, ...rest } = obj;
  // AI Search re-trace B13: contentBrief.pipelineCost is internal COGS (D9).
  // New analyses no longer store it; rows analysed before still hold it, and
  // GET, PUT, POST and the 409 conflict body all return this shape. Copied
  // first, so the caller's document is never changed.
  if (rest.contentBrief && typeof rest.contentBrief === 'object' && 'pipelineCost' in rest.contentBrief) {
    const { pipelineCost, ...brief } = rest.contentBrief; // eslint-disable-line no-unused-vars
    rest.contentBrief = brief;
  }
  if (Array.isArray(rest.blocks)) {
    rest.blocks = rest.blocks.map((block) => {
      if (block && block.type === 'img' && block.src) {
        const migrated = imageStorage.migratePublicUrl(block.src);
        if (migrated) return { ...block, src: migrated };
      }
      return block;
    });
  }
  const presented = presentAnalysisError(rest);
  rest.analysisError = presented.analysisError;
  rest.analysisErrorCode = presented.analysisErrorCode;
  rest.revision = Number(rest.revision) || 0;
  return rest;
}

// Workspace is resolved by the permissions middleware (resolveWorkspaceWithRole)
// and available as req.workspace.

// QA B101: the writer's word target (new-article wizard). The AI writer's
// brief, the plan skeleton and the plan approve gate all read it, so 0, -500,
// 999999 or "1e5" (stored as 1) steered the AI or made every plan fail
// approval. A whole number from 300 to 10,000, the same rule the wizard shows
// and every reader applies (config/wordTarget.js, the one source of the rule).
const { isValidTargetWordCount } = require('../config/wordTarget');
const INVALID_WORD_COUNT = Object.freeze({
  error: 'Word count must be a whole number from 300 to 10,000.',
  code: 'INVALID_WORD_COUNT',
  field: 'targetWordCount',
});

// ─── Wave 5 Phase 6 (§9): approved-outline sanitising ──────────────────────
// approvedOutline lands in a Mixed column, which accepts anything the client
// sends. These caps keep a stored outline recognisably an outline and stop a
// crafted payload bloating every later read of the document.
const OUTLINE_EDIT_DEPTHS = ['unedited', 'renamed', 'sections-changed', 'heavy'];
const MAX_SECTIONS = 60;
const MAX_CHILDREN = 30;
const MAX_HEADING = 300;

const nonNegInt = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
const heading = (v) => (typeof v === 'string' ? v.slice(0, MAX_HEADING) : '');

// AI Search audit B12/C6: citabilitySnapshot counts are whole numbers from 0
// to 100,000 (no article has more phrases); numeric strings are read with
// Number. The schema's all-null default is the "no snapshot" state.
const SNAPSHOT_MAX_COUNT = 100000;
const EMPTY_CITABILITY_SNAPSHOT = Object.freeze({ score: null, covered: null, total: null, at: null });
function snapshotCount(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= SNAPSHOT_MAX_COUNT ? n : null;
}
function citabilitySnapshotFrom(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_CITABILITY_SNAPSHOT };
  const total = snapshotCount(raw.total);
  const sentCovered = snapshotCount(raw.covered);
  if (total === null || sentCovered === null) return { ...EMPTY_CITABILITY_SNAPSHOT };
  const covered = Math.min(sentCovered, total);
  return {
    // Recomputed from covered/total rather than trusting a sent score, so the
    // ratio and the score can never disagree.
    score: total > 0 ? Math.round((covered / total) * 100) : 0,
    covered,
    total,
    at: new Date(), // server clock
  };
}

/** Keep only the outline shape: h1, sections[].h2, sections[].children[].h3. */
function sanitizeOutline(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sections = Array.isArray(raw.sections) ? raw.sections.slice(0, MAX_SECTIONS) : [];
  return {
    h1: heading(raw.h1),
    sections: sections.map((s) => ({
      h2: heading(s?.h2),
      children: (Array.isArray(s?.children) ? s.children.slice(0, MAX_CHILDREN) : []).map((c) => ({
        h3: heading(c?.h3),
      })),
    })),
  };
}

// ─── LIST CONTENTS (summaries) ─────────────────────────────────

const listContents = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { status, folder } = req.query;
    // favoritedBy is per-user state — collapse it to a boolean for the caller
    // and never ship the raw member list. .lean() is safe: the schema has no
    // virtuals and no toJSON transform, so the wire shape is unchanged.
    const docs = await Content.findSummariesByWorkspace(workspace._id, { status, folder }).lean();
    const me = String(req.user.userId);
    const contents = docs.map(({ favoritedBy, ...rest }) => ({
      ...rest,
      favorite: Array.isArray(favoritedBy) && favoritedBy.some((id) => String(id) === me),
    }));
    res.json({ contents });
  } catch (err) {
    console.error('listContents error:', err.message);
    res.status(500).json({ error: 'Failed to fetch contents' });
  }
};

// ─── GET SINGLE CONTENT (by contentNumber) ─────────────────────

// Speed: what the editor reads of an article (GET ?view=...). Asked for by
// name, so every other caller keeps the whole document. The analysis is left
// out: the editor gets it from GET /benchmark. `locked` belongs to every view,
// the gate below reads it.
const CONTENT_VIEWS = new Map([
  ['editor', {
    locked: 1, revision: 1, status: 1, title: 1, metaTitle: 1, slug: 1, description: 1, blocks: 1,
    score: 1, wordCount: 1, citabilitySnapshot: 1, targetWordCount: 1, targetPageUrl: 1, publishedUrl: 1,
    reviewList: 1, comments: 1, versions: 1,
    // Only the newest of each is shown.
    audits: { $slice: -1 }, writingQualityAudits: { $slice: -1 },
  }],
  ['comments', { locked: 1, revision: 1, comments: 1 }],
]);

/** A view is read as stored. Puts in the defaults the whole document shows for
 *  a field the row does not have (rows older than the field). */
function withDefaults(row, view) {
  if (!row) return row;
  const defaults = new Content().toObject();
  const out = { ...row };
  for (const field of Object.keys(view)) {
    if (out[field] === undefined && defaults[field] !== undefined) out[field] = defaults[field];
  }
  const withText = (blocks) => (Array.isArray(blocks) ? blocks.map((b) => (b && b.text === undefined ? { ...b, text: '' } : b)) : blocks);
  if (out.blocks) out.blocks = withText(out.blocks);
  if (Array.isArray(out.versions)) out.versions = out.versions.map((v) => ({ ...v, blocks: withText(v.blocks) }));
  if (Array.isArray(out.comments)) out.comments = out.comments.map((c) => (c.replies ? c : { ...c, replies: [] }));
  return out;
}

const getContent = async (req, res) => {
  try {
    const workspace = req.workspace;

    const view = CONTENT_VIEWS.get(req.query?.view);
    const content = view
      ? withDefaults(await Content.findByNumber(workspace._id, req.params.contentNumber, view), view)
      : await Content.findByNumber(workspace._id, req.params.contentNumber);
    if (!content) {
      return res.status(404).json({ error: 'Content not found' });
    }

    // Block access to locked content (e.g. paid-created content on free tier)
    if (content.locked) {
      return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    }

    // toClientContent: migrates old public B2 URLs to the /api/b2-image/ path
    // format, strips per-user favorite state (it would expose which members
    // starred this doc), and carries `revision` for the B03 save contract.
    res.json({ content: toClientContent(content) });
  } catch (err) {
    console.error('getContent error:', err.message);
    res.status(500).json({ error: 'Failed to fetch content' });
  }
};

// ─── CREATE CONTENT ────────────────────────────────────────────

// KR retest N1: every Create Article / Write click in Keyword Research made
// another empty draft. Keyword Research now sends reuseDraft: true, and the
// create returns this user's newest draft that the create would have stored
// the same way and that nobody has touched yet, instead of a new one.
// One rule:
//   - same draft: this workspace and user, and every field the create stores
//     from the request: keywords (canonical form, so "Running Shoes" is
//     "running shoes"), country, device, language, target page, entry path
//     (createdVia: Keyword Research reuses only its own drafts, never a New
//     article or Sites one) and how it is counted (plan and quota context).
//     The title is not compared: it is the keyword as typed;
//   - untouched: never analysed (no run ever claimed), not counted against
//     the article quota, no body ever saved (revision 0, no blocks), no
//     comments, no outline plan, still a draft and not locked. A delete
//     removes the row, so every row found still exists.
// Unset counts as the default for fields added over time. The scan is pinned
// to the { workspaceId, status } index, so it only walks this workspace's
// drafts (the planner could pick the global analysisStatus index instead).
// It has no count limit: the keyword is compared in code, and a limit taken
// before that would hide an older match behind newer drafts. It reads only
// the ids and keywords of these empty drafts, then loads the newest match
// with the same filter, so a draft touched in between is never returned.
// It writes nothing, so it has no quota, credit or usage effect. Two clicks
// at the same instant can still both create a draft.
const QUOTA_CTX_KEYS = ['orgId', 'userId', 'isUserLevel', 'orgCounted', 'lifetime', 'quotaSource', 'workspaceId'];
// 'ai_tracker' (UX audit H7): AI Tracker Action Items "Write this page".
const CREATED_VIA = ['blank', 'url', 'keyword', 'template', 'ai_tracker'];
// UX audit H7: a create may carry the wizard's "Context & Instructions"
// (the AI Tracker brief). Plain text: control characters other than newline
// and tab dropped, trimmed, capped. Anything that is not a string is ignored.
const CONTENT_CONTEXT_MAX = 4000;
function cleanContentContext(value) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, CONTENT_CONTEXT_MAX);
}
// Wave 1 (§4c-5): entry-path attribution, enum-guarded (client-supplied).
const createdViaOf = (body) => (CREATED_VIA.includes(body.createdVia) ? body.createdVia : 'blank');
const storedAs = (value, fallback) => (value === fallback ? { $in: [fallback, null] } : value);
const canonicalList = (list) => (Array.isArray(list) ? list.map((k) => canonicalKeyword(k)) : []);

async function findReusableDraft(req, { targetKeywords, targetPageUrl, country, device, language, createdVia, createdOnPlan, articleQuotaCtx }) {
  const wanted = canonicalList(targetKeywords);
  if (!wanted.length || wanted.some((k) => !k)) return null;
  const reusable = {
    workspaceId: req.workspace._id,
    userId: req.user.userId,
    targetKeywords: { $size: wanted.length },
    country: storedAs(country || '', ''),
    device: storedAs(device || '', ''),
    language: storedAs(language || 'en', 'en'),
    targetPageUrl: storedAs(targetPageUrl || '', ''),
    createdVia: storedAs(createdVia, 'blank'),
    createdOnPlan,
    ...(articleQuotaCtx
      ? { articleQuotaState: 'pending', ...Object.fromEntries(QUOTA_CTX_KEYS.map((k) => [`articleQuotaCtx.${k}`, articleQuotaCtx[k] ?? null])) }
      : { articleQuotaState: 'exempt' }),
    status: 'draft',
    locked: { $ne: true },
    analysisStatus: 'idle',
    analyzedAt: null,
    analysisRunId: storedAs('', ''),
    revision: storedAs(0, 0),
    'blocks.0': { $exists: false },
    'comments.0': { $exists: false },
    mode: storedAs('chat', 'chat'),
    activePlanId: null,
  };
  try {
    const scan = () => Content.find(reusable, { targetKeywords: 1 }).sort({ createdAt: -1 }).lean();
    // A database without that index rejects the hint; the query planner's own
    // choice is still correct there, just possibly slower.
    const candidates = await scan().hint({ workspaceId: 1, status: 1 }).catch(() => scan());
    const match = candidates.find((d) => {
      const have = canonicalList(d.targetKeywords);
      return have.length === wanted.length && have.every((k, i) => k === wanted[i]);
    });
    return match ? await Content.findOne({ ...reusable, _id: match._id }).lean() : null;
  } catch (err) {
    // Never fail the click over this: a new draft is the old behaviour.
    console.error('findReusableDraft error (non-fatal):', err.message);
    return null;
  }
}

/**
 * The striking-distance snapshot stored on create (Sites fix W9, L10). Keeps
 * the keyword and page the start position belongs to, and the site's GSC
 * property read from the workspace's own Site (never trusted from the body),
 * so the movement check survives a removed and re-added site. undefined when
 * the body carries no snapshot.
 */
// D14: the start position and the movement re-check use the same short
// window, read on the server (never the client's range average).
const STRIKING_WINDOW = '7d';
const STRIKING_SNAPSHOT_TIMEOUT_MS = 10000;

// Plain sentence for each reason a snapshot has no start position.
const START_POSITION_MESSAGES = {
  storage_off: 'Search Console storage was off when this article started, so no start position was saved.',
  not_ranking: 'This page did not rank for the keyword in the 7 days before the start, so there is no start position.',
  no_site: 'No unlocked Search Console site covered this page when the article started.',
  not_connected: 'Search Console was not connected when the article started.',
  needs_reconnect: 'Search Console needed to be reconnected when the article started.',
  no_keyword: 'The article had no target keyword when it started.',
  timeout: 'Search Console did not answer in time when the article started, so no start position was saved.',
  no_start_position: 'No start position was saved for this article.',
};

function startPositionMessage(reason) {
  if (START_POSITION_MESSAGES[reason]) return START_POSITION_MESSAGES[reason];
  if (/^GSC_/.test(String(reason || ''))) {
    return 'Search Console returned an error when the article started, so no start position was saved.';
  }
  return START_POSITION_MESSAGES.no_start_position;
}

// The Pacific calendar date (GSC's day) of a moment, as YYYY-MM-DD.
const pacificDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});
function pacificDate(d) {
  return pacificDateFormatter.format(d);
}

// The start position for a striking snapshot: { position, reason }. reason
// is '' when a position was read, else why not (stored on the snapshot).
async function readStartPosition({ workspace, site, keyword, page }) {
  const gscService = require('../services/gscService');
  const siteResolver = require('../services/gscSiteResolver');
  const GscConnection = require('../models/GscConnection');
  if (!keyword) return { position: null, reason: 'no_keyword' };
  const conn = workspace.organizationId
    ? await GscConnection.findOne({ organizationId: workspace.organizationId })
      .select('refreshToken persistData needsReconnect').lean()
    : null;
  if (!siteResolver.isGscConnected(conn)) return { position: null, reason: 'not_connected' };
  if (conn.needsReconnect) return { position: null, reason: 'needs_reconnect' };
  // Decision 5 (C3): with storage OFF no GSC position is stored.
  if (conn.persistData === false) return { position: null, reason: 'storage_off' };
  if (!site || site.locked || !site.gscPropertyId) return { position: null, reason: 'no_site' };
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), STRIKING_SNAPSHOT_TIMEOUT_MS);
    });
    const position = await Promise.race([
      gscService.getKeywordPosition(
        workspace.organizationId, site.gscPropertyId, siteResolver.gscQueryForm(keyword), STRIKING_WINDOW,
        { page, pageRegex: page ? siteResolver.pageRegexForUrl(page) : '' },
      ),
      timeout,
    ]);
    if (position === 'timeout') return { position: null, reason: 'timeout' };
    if (position == null || !Number.isFinite(Number(position))) return { position: null, reason: 'not_ranking' };
    return { position: Number(position), reason: '' };
  } catch (err) {
    const code = typeof err?.code === 'string' && /^GSC_[A-Z_]+$/.test(err.code) ? err.code : 'GSC_UPSTREAM';
    console.error('striking snapshot: start position failed:', err?.message);
    return { position: null, reason: code };
  } finally {
    clearTimeout(timer);
  }
}

async function buildStrikingSnapshot(strikingSnapshot, { workspace, targetKeywords, targetPageUrl }) {
  if (!strikingSnapshot || typeof strikingSnapshot !== 'object') return undefined;
  const siteResolver = require('../services/gscSiteResolver');
  const gscService = require('../services/gscService');
  const Site = require('../models/Site');
  const keyword = Array.isArray(targetKeywords) && typeof targetKeywords[0] === 'string' ? targetKeywords[0] : '';
  const page = typeof targetPageUrl === 'string' ? targetPageUrl : '';

  // The site: the one the body names when it is this workspace's, unlocked
  // and has a property; else the unlocked site covering the page (decision 20).
  const bodySiteId = strikingSnapshot.siteId && mongoose.Types.ObjectId.isValid(strikingSnapshot.siteId)
    ? strikingSnapshot.siteId : null;
  let site = bodySiteId
    ? await Site.findOne({ _id: bodySiteId, workspaceId: workspace._id }).select('_id gscPropertyId locked').lean()
    : null;
  if (!site || site.locked || !site.gscPropertyId) {
    site = (await siteResolver.resolveGscSite(workspace._id, { articleUrl: page })) || site;
  }

  // The client-sent positionAtStart (an average over the range the user had
  // open, up to 12 months) is ignored: the server reads the last 7 days.
  const startWindow = gscService.parseDateRange(STRIKING_WINDOW);
  const { position, reason } = await readStartPosition({ workspace, site, keyword, page });
  return {
    positionAtStart: position,
    siteId: site?._id || bodySiteId,
    dateRange: STRIKING_WINDOW,
    windowStart: startWindow.startDate,
    windowEnd: startWindow.endDate,
    positionReason: reason,
    snapshotAt: new Date(),
    keyword,
    page,
    gscPropertyId: site?.gscPropertyId || '',
  };
}

const createContent = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { title, slug, description, blocks, targetKeywords, targetPageUrl, strikingSnapshot, country, device, language, score, wordCount, status, folder, platform, versions, targetWordCount } = req.body;
    if (targetWordCount !== undefined && !isValidTargetWordCount(targetWordCount)) {
      return res.status(400).json(INVALID_WORD_COUNT);
    }

    // Validate the content language before persisting (W3). A falsy value
    // (absent/empty/null) defaults to English in the model. A tier-3 language is
    // a real supported language but not usable until Phase C, so it is rejected
    // here as well as hidden in the UI — the two gates must agree.
    if (language) {
      if (!isSupportedLanguage(language)) {
        return res.status(422).json({ error: `Unsupported language: ${language}` });
      }
      if (!isSelectableLanguage(language)) {
        return res.status(422).json({ error: `Language not yet available: ${language}` });
      }
    }

    // Determine plan tier at creation time.
    // Paid users can opt to use a free lifetime slot (quotaSource='free').
    const orgId = workspace.organizationId;
    let createdOnPlan = 'free';
    if (orgId) {
      if (req.body.quotaSource === 'free') {
        createdOnPlan = 'free';
      } else {
        const { tier } = await tierService.getOrgTierConfig(orgId);
        createdOnPlan = tier === 'free' ? 'free' : 'paid';
      }
    }
    const articleQuotaCtx = quotaCtxFromReq(req.tierQuota, req.body.quotaSource);
    const createdVia = createdViaOf(req.body);

    // KR retest N1: Keyword Research opens the same untouched draft again
    // (findReusableDraft). Only a deferred create asks; every other create
    // path sends no reuseDraft and always gets a new draft.
    if (req.body.reuseDraft === true && req.body.deferAnalysis === true && req.body.startAnalysis !== true) {
      const draft = await findReusableDraft(req, { targetKeywords, targetPageUrl, country, device, language, createdVia, createdOnPlan, articleQuotaCtx });
      // 200, not 201: nothing was created. Same body as a create, plus reused.
      if (draft) return res.status(200).json({ content: toClientContent(draft), reused: true });
    }

    const contentNumber = await Content.getNextContentNumber();

    // Phase 11: enforce the tier's version-retention window on save (org-scoped
    // only — personal workspaces keep the count-cap-only behaviour). QA R5
    // B124: only automatic copies expire, as on POST /versions.
    let retainedVersions = versions || [];
    if (orgId && Array.isArray(retainedVersions) && retainedVersions.length > 1) {
      const { config } = await tierService.getOrgTierConfig(orgId);
      const { kindOf } = require('./contentVersionController');
      retainedVersions = pruneVersions(retainedVersions, config?.contentVersionHistoryDays, undefined, { keep: (v) => kindOf(v) === 'manual' });
    }

    // QA N1: never persist executable markup in block text (see
    // utils/sanitizeBlockHtml). Versions too — a restore puts them back.
    const cleanBlocks = sanitizeBlocks(blocks || []).blocks;
    retainedVersions = sanitizeVersions(retainedVersions).versions;

    // CE10 Major 8: a new article starts with the writer switched on in
    // Brand Voice (contentVoice.initialVoiceChoice). None switched on: no
    // stored choice, as before. Choice only, no credits involved.
    const voiceChoice = await contentVoice.initialVoiceChoice(workspace._id);

    const content = await Content.create({
      userId: req.user.userId,
      workspaceId: workspace._id,
      contentNumber,
      title,
      slug,
      description,
      blocks: cleanBlocks,
      targetKeywords: targetKeywords || [],
      targetPageUrl: targetPageUrl || '',
      strikingSnapshot: await buildStrikingSnapshot(strikingSnapshot, { workspace, targetKeywords, targetPageUrl }),
      country,
      device,
      ...(language ? { language } : {}),
      ...(targetWordCount !== undefined ? { targetWordCount } : {}),
      score,
      wordCount,
      status,
      folder,
      platform,
      versions: retainedVersions,
      createdOnPlan,
      // QA B24: the article slot is CHECKED here (requireQuota) but COUNTED
      // when the article is first put to work — see articleQuotaService.
      ...(articleQuotaCtx
        ? { articleQuotaState: 'pending', articleQuotaCtx }
        : { articleQuotaState: 'exempt' }),
      createdVia, // createdViaOf: enum-guarded (client-supplied)
      ...(cleanContentContext(req.body.contentContext) ? { contentContext: cleanContentContext(req.body.contentContext) } : {}),
      ...(voiceChoice ? { voiceChoice } : {}),
    });

    // KR trust fix (decision 3): analysis starts at create ONLY when the caller
    // asks for it (startAnalysis: true) and keywords are provided. It used to
    // auto-start unless the caller sent deferAnalysis, so any creation path that
    // forgot the flag counted an article and started a run the user had not
    // confirmed. The article wizard creates first, lets its Content Type step
    // persist the page type (runAnalysis reads content.contentType), then
    // starts analysis via the updateContent startAnalysis directive, which
    // mirrors this trigger's billing exactly. deferAnalysis is still accepted
    // (older clients send it) and is now simply the default.
    let analysisBlocked = null;
    if (req.body.startAnalysis === true && content.targetKeywords && content.targetKeywords.length > 0) {
      // Starting the analysis is what counts the article (QA B24). The limit
      // was checked by requireQuota a moment ago; the claim re-checks it only
      // to close the window where concurrent creates all passed that check.
      const slot = await claimArticleSlot(content);
      if (slot.ok) {
        // AI Search audit A2/C3: the same atomic claim as every analysis
        // route (a new run id the run's writes are filtered on). Free (D1).
        const runId = await claimAnalysisRun(content, { conditions: { analyzedAt: null } });
        if (runId) {
          content.analysisStatus = 'pending';
          content.analysisRunId = runId;
          // This analysis was started FOR the user, not BY them, so they may well
          // have navigated away — hence the "analysis ready" email. No flag is
          // threaded for it: runAnalysis decides from the content's own state
          // (analyzedAt unset = first run), so every entry point behaves the same.
          startAnalysis(content._id, { runId });
        }
      } else {
        analysisBlocked = slot.payload;
      }
    }
    // QA B24: NO article count here any more. An abandoned setup wizard used to
    // burn a lifetime slot on an empty draft.

    auditService.fromReq(req, {
      action: 'content.create',
      resource: 'content',
      resourceId: content.contentNumber,
      meta: { title: content.title || '(untitled)' },
    });
    // No favoritedBy strip here (unlike getContent/updateContent): nobody can
    // have starred a document that did not exist a moment ago, so the field is
    // always [] and carries no information about any member.
    res.status(201).json({ content: toClientContent(content), ...(analysisBlocked ? { analysisBlocked } : {}) });
  } catch (err) {
    console.error('createContent error:', err.message);
    res.status(500).json({ error: 'Failed to create content' });
  }
};

// ─── UPDATE CONTENT ────────────────────────────────────────────

// QA R10 M6: the server's own safety net for a save that would leave the
// article with less than LARGE_DELETION_KEEP_RATIO of its stored words (and
// the stored body has at least LARGE_DELETION_MIN_WORDS). The stored body is
// kept as a protected "Before large deletion" version first (no AI, one read
// and one snapshot write). It fires only while the STORED body is the big one:
// once the short body is saved the next save compares against it. The id is
// tied to the stored revision, so a retried or conflicting save stores it once.
const LARGE_DELETION_MIN_WORDS = 200;
const LARGE_DELETION_KEEP_RATIO = 0.2;
const LARGE_DELETION_LABEL = 'Before large deletion';
async function keepBeforeLargeDeletion(filter, workspace, contentNumber, incomingBlocks) {
  try {
    // The newest snapshot only ($slice), to see whether the editor already
    // kept this body (its "Before bulk delete" copy, made 1.5 s earlier).
    const stored = await Content.findOne(filter, { blocks: 1, revision: 1, versions: { $slice: 1 } }, { lean: true });
    if (!stored || !Array.isArray(stored.blocks) || !stored.blocks.length) return false;
    const before = auditWordCount(stored.blocks);
    if (before < LARGE_DELETION_MIN_WORDS) return false;
    if (auditWordCount(incomingBlocks) >= before * LARGE_DELETION_KEEP_RATIO) return false;
    const { storeSnapshot, isProtected } = require('./contentVersionController');
    const newest = Array.isArray(stored.versions) ? stored.versions[0] : null;
    if (newest && isProtected(newest) && Array.isArray(newest.blocks)
      && computeContentHash(newest.blocks) === computeContentHash(stored.blocks)) return false;
    const rev = Number.isInteger(stored.revision) ? stored.revision : 0;
    const r = await storeSnapshot(filter, workspace, contentNumber, {
      id: `bigdel_r${rev}`, kind: 'auto', label: LARGE_DELETION_LABEL, blocks: stored.blocks, protected: true,
    });
    return r.statusCode === 201;
  } catch (err) {
    console.error('keepBeforeLargeDeletion error (non-fatal):', err.message);
    return false;
  }
}

// Speed: a save may ask for a short answer (header x-save-answer). The editor
// saves every few seconds and reads only these fields; the whole document with
// up to ten version copies went over the wire each time. Asked for by name, so
// a tab from before this, and every other caller, gets the whole document. The
// refusals (403, 409, 428) never change.
//   body     what the editor compares and adopts after a save
//   numbers  a save of the score and the word count, whose answer nobody reads
const SAVE_ANSWERS = new Map([
  ['body', ['title', 'slug', 'description', 'blocks', 'status', 'revision']],
  ['numbers', ['status', 'revision']],
]);
// What updateContent itself reads of the row it wrote.
const SAVE_READS = ['contentNumber', 'title', 'publishedUrl', 'aiRun'];

const updateContent = async (req, res) => {
  try {
    const workspace = req.workspace;

    // Not for a save that starts the analysis (it needs the whole row), nor for
    // an old client that sends its versions (they go back to it).
    const answer = req.body.startAnalysis === true || (Array.isArray(req.body.versions) && req.body.versions.length)
      ? undefined
      : SAVE_ANSWERS.get(req.headers?.['x-save-answer']);

    // QA B03: optimistic concurrency (services/contentRevision).
    let baseRevision;
    let writer;
    try {
      baseRevision = parseBaseRevision(req.body);
      writer = parseWriter(req.body);
    } catch (e) {
      if (e instanceof RevisionInputError) return res.status(400).json({ error: e.message, code: 'INVALID_BASE_REVISION' });
      throw e;
    }

    const allowedFields = [
      'title', 'slug', 'description', 'blocks', 'targetKeywords',
      'country', 'device', 'score', 'wordCount', 'status', 'folder', 'platform',
      // QA B71: `versions` is NOT here. Version snapshots are a server-owned
      // sub-resource (contentVersionController); a `versions` array in this
      // body (old clients still send one) is ignored, never used to replace
      // the stored list.
      'publishedAt', 'scheduledAt', 'publishedUrl',
      'contentType', 'contentContext', 'targetWordCount',
      'styleReferenceContentNumber',
      // QA R12: the SEO meta title. Sent by its own field handler (like
      // publishedUrl), never in the autosave body, so it is not a content
      // field: it does not move the revision.
      'metaTitle',
    ];

    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }

    // QA R12: plain one-line text, capped. Empty means "use the article title".
    if (updates.metaTitle !== undefined) {
      updates.metaTitle = String(updates.metaTitle == null ? '' : updates.metaTitle).replace(/\s+/g, ' ').trim().slice(0, 300);
    }

    // QA B101: refused, never clamped, so the wizard can say what is wrong.
    if (updates.targetWordCount !== undefined && !isValidTargetWordCount(updates.targetWordCount)) {
      return res.status(400).json(INVALID_WORD_COUNT);
    }

    // QA B85: a Published URL is empty or an absolute http(s) address. It is
    // sent only by its own field handler, never in the autosave body, so this
    // 400 cannot block a content save.
    if (updates.publishedUrl !== undefined) {
      const r = normalizePublishedUrl(updates.publishedUrl);
      if (!r.ok) {
        // An article saved before this rule can already hold a value that
        // fails it. A request that sends that same value back (an old tab, a
        // client that echoes the whole document) is not changing the field,
        // so it is left as stored and the rest of the save goes through.
        const stored = await Content.findOne(
          { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) },
          { publishedUrl: 1 },
          { lean: true },
        );
        if (!isUnchangedPublishedUrl(updates.publishedUrl, stored)) {
          return res.status(400).json({
            error: 'Enter a full web address, for example https://example.com/page',
            code: 'INVALID_PUBLISHED_URL',
            field: 'publishedUrl',
          });
        }
        delete updates.publishedUrl;
      } else {
        updates.publishedUrl = r.value;
      }
    }

    // Wave 5 Phase 6 (§9): the approved outline and the citability snapshot are
    // NOT in allowedFields on purpose. Both are client-supplied and two of them
    // land in Mixed columns, so they are reshaped here instead of stored as
    // sent — a Mixed field will accept literally anything, including a payload
    // large enough to bloat every subsequent read of the document.
    if (req.body.approvedOutline !== undefined) {
      updates.approvedOutline = sanitizeOutline(req.body.approvedOutline);
    }
    if (req.body.outlineEdit !== undefined) {
      const e = req.body.outlineEdit || {};
      const depth = OUTLINE_EDIT_DEPTHS.includes(e.depth) ? e.depth : null;
      // A classification we don't recognise is dropped rather than stored:
      // a junk value would read as a real edit-depth bucket in the dashboard.
      if (depth) {
        updates.outlineEdit = {
          depth,
          sectionsBefore: nonNegInt(e.sectionsBefore),
          sectionsAfter: nonNegInt(e.sectionsAfter),
          headingsRenamed: nonNegInt(e.headingsRenamed),
          at: new Date(), // server clock — never trust a client timestamp
        };
      }
    }
    // QA R9 item 2 (owner decision, reverses AI Search audit D8): the
    // snapshot is the CURRENT AI Search score, stored from any PUT that sends
    // it (null or invalid clears it), and the done-time copy is
    // citabilityAtDone (services/citabilityAtDone). AI Search re-trace N-B4
    // still holds for that copy: only a REAL transition, read from the stored
    // status, sets or clears it, so a stale tab that re-sends 'done' or
    // 'draft' never re-stamps or clears another tab's.
    {
      const sent = req.body.citabilitySnapshot !== undefined ? citabilitySnapshotFrom(req.body.citabilitySnapshot) : undefined;
      const stored = updates.status === 'done' || updates.status === 'draft'
        ? await Content.findOne(
          { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) },
          { status: 1, citabilitySnapshot: 1 },
          { lean: true },
        )
        : null;
      Object.assign(updates, citabilityUpdates({ nextStatus: updates.status, stored, sent }));
    }

    // Phase 11 version retention, the snapshot sanitiser and the snapshot image
    // rehost used to run here because the versions array rode in this PUT.
    // They now run when a snapshot is created (contentVersionController).

    // QA N1: sanitize block HTML before anything else touches it. Server-side
    // defence in depth for the editor's innerHTML render; a clean document is
    // returned byte-identical, so ordinary autosaves are unaffected.
    if (Array.isArray(updates.blocks)) {
      const r = sanitizeBlocks(updates.blocks);
      if (r.changed) console.warn(`[sanitize] stripped unsafe markup from content ${req.params.contentNumber} blocks`);
      updates.blocks = r.blocks;
    }

    const docFilter = { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) };

    // QA round 4 review: an editor session (it stamps `writer`) that names a
    // content field must say which revision it builds on. Without one the
    // write below has no revision filter and would overwrite another tab's
    // body with no conflict. Refused before anything is read or uploaded;
    // the editor keeps the text and retries. Callers that send no `writer`
    // (API, pre-B03 clients) keep the documented behaviour: accepted, bumped.
    if (writer && baseRevision === null && touchesContent(updates)) {
      return res.status(428).json({
        error: 'This save did not say which revision it was based on. Reload the page and try again.',
        code: 'BASE_REVISION_REQUIRED',
      });
    }

    // Done lock (services/doneLock). Checked after sanitising (the stored copy
    // is the sanitised form) and before any image is rehosted, so a refused
    // save uploads nothing. Reopening ("status" away from done) always passes.
    // doneGuarded adds `status != done` to the write itself, which closes the
    // race where another tab marks the article done between this read and the
    // write below.
    let doneGuarded = false;
    if (touchesContent(updates) && !isReopen(updates)) {
      // Projection + { lean } as arguments (not .select().lean()), so the
      // controller tests' plain async findOne stubs work unchanged.
      const st = await Content.findOne(docFilter, { status: 1 }, { lean: true });
      if (st && st.status === 'done') {
        const current = await Content.findOne(docFilter, { title: 1, slug: 1, description: 1, blocks: 1 }, { lean: true });
        if (current && changesContent(Content, asClientSees(current), updates, { pendingRehost })) {
          return res.status(409).json(doneLockBody('edit'));
        }
        // Unchanged content (an autosave of score/versions): save the rest,
        // never the body, so nothing on a done article is rewritten.
        dropContent(updates);
      } else {
        doneGuarded = true;
      }
    }
    // Rehosting (below) rewrites img src in place; the race check after the
    // write must compare the body as the client sent it.
    const sentBlocks = doneGuarded && Array.isArray(updates.blocks) ? updates.blocks.map((b) => ({ ...b })) : undefined;

    // QA B86: AI run lock (services/aiRunLock). While an AI run started from
    // another tab holds this document, a save that would change the body is
    // refused; the run's own writer and body-neutral saves pass.
    // Review: a blocked writer whose body is UNCHANGED has its content fields
    // dropped (the rest is saved): writing an identical body would still bump
    // the revision and make the owner's post-run save a revision conflict.
    // The same lock is also part of the write filter below, so a run that
    // starts between this read and the write cannot be overwritten either.
    const aiLockChanges = (current) => changesContent(Content, asClientSees(current), updates, { pendingRehost });
    let aiOwnerRunSaved = null; // runId when the owner's changed body lands after its run ended
    let ownsAiLock = false; // QA R9 item 6: this writer holds the AI run lock (an AI edit)
    if (touchesContent(updates)) {
      const lk = await aiRunLock.checkSave(Content, docFilter, writer, aiLockChanges);
      if (lk.status === 'refused') return res.status(409).json(lk.body);
      if (lk.status === 'neutral') dropContent(updates);
      if (lk.status === 'owner' && lk.changed) aiOwnerRunSaved = lk.runId;
      ownsAiLock = lk.ownLock === true;
    }

    // QA R10 M6: a save that empties most of the article (⌘A + Backspace, a
    // bad paste) keeps the stored body as a kept "Before large deletion"
    // copy first. Never refuses the save, never fails it.
    if (Array.isArray(updates.blocks)) {
      await keepBeforeLargeDeletion(docFilter, workspace, req.params.contentNumber, updates.blocks);
    }

    // Copy any base64 / engine-hosted images to B2 before saving.
    if (imageStorage.isEnabled()) {
      // One cache per request, keyed by the ORIGINAL src. The same image
      // usually appears in the live blocks AND in several version snapshots;
      // without this each occurrence would be fetched and uploaded again under
      // a fresh timestamped key, so one save could store the same bytes a dozen
      // times. A failure is cached too (as null) so a dead engine URL is
      // attempted once per save, not once per block that references it.
      const rehosted = new Map();

      // Ceiling on DISTINCT fetches per save. `blocks` has no length limit and
      // versions multiply it, so a crafted save could name hundreds of unique
      // engine URLs and we would fetch them one after another, each with a 15s
      // timeout — an authenticated way to tie up a request handler for hours.
      // Well above any real article (the cache below collapses repeats, which
      // is what a genuine document is made of), and the excess keeps its
      // existing src rather than failing the save.
      const MAX_REHOSTS_PER_SAVE = 60;
      let rehostBudgetLogged = false;

      const rehostOne = async (block) => {
        if (!block || block.type !== 'img' || !block.src || typeof block.src !== 'string') return;
        const original = block.src;
        if (rehosted.has(original)) {
          const cached = rehosted.get(original);
          if (cached) block.src = cached;
          return;
        }
        if (rehosted.size >= MAX_REHOSTS_PER_SAVE) {
          if (!rehostBudgetLogged) {
            rehostBudgetLogged = true;
            console.warn(`[images] save for content ${req.params.contentNumber} named more than `
              + `${MAX_REHOSTS_PER_SAVE} distinct images; the rest keep their original src`);
          }
          return;
        }
        try {
          let next = null;
          if (original.startsWith('data:image/')) {
            next = await imageStorage.uploadFromDataUri(
              original, workspace._id.toString(), req.params.contentNumber,
            );
          } else if (imageStorage.looksLikeEngineImageUrl(original)) {
            // NOT `src.includes('/api/images/img_')`. That was a substring test
            // on a client-supplied string, so any URL carrying those characters
            // anywhere — `http://169.254.169.254/latest/meta-data/?/api/images/img_`
            // — was fetched server-side and its body stored in B2 under a URL
            // the caller could then read. looksLikeEngineImageUrl compares the
            // parsed origin against the engine allowlist, and uploadFromUrl
            // re-asserts it authoritatively before fetching.
            next = await imageStorage.uploadFromUrl(
              original, workspace._id.toString(), req.params.contentNumber,
            );
          }
          rehosted.set(original, next);
          if (next) block.src = next;
        } catch (err) {
          rehosted.set(original, null);
          // A rejected URL is left in place, not saved as an image we fetched:
          // the block keeps pointing at whatever it named and no bytes of ours
          // are involved. Logged apart from transport failures so a refused
          // origin is greppable rather than looking like a flaky network.
          const why = err instanceof imageStorage.UrlValidationError ? 'refused' : 'failed';
          console.error(`B2 upload ${why} for block ${block.id} (non-fatal):`, err.message);
        }
      };

      if (Array.isArray(updates.blocks)) {
        for (const block of updates.blocks) await rehostOne(block);
      }
    }

    // QA B32 / B03: `revision` is the revision of the document BODY. Only a
    // save that carries a content field (title, slug, description, blocks) is
    // checked against baseRevision, bumps the revision and stamps lastWriter.
    // A save without one (score, word count, status, published URL, outline
    // approval, or a done article's autosave after dropContent) is written
    // unconditionally and changes neither, so it can never make a stale tab
    // look current and opening an article never moves the revision.
    // Evaluated per attempt: dropContent below can turn a body save into one
    // without content.
    // QA R5 B32: a write of the derived numbers only (the editor's score
    // sync, or a done article's autosave once its unchanged body is dropped)
    // is not an edit. The article list shows and sorts by updatedAt ("last
    // edited"), so it must not move it, exactly as setFavorite does.
    // QA R9 item 2: the AI Search score sync (citabilitySnapshot) is one of
    // these numbers too, so it moves neither updatedAt nor the revision.
    const metricsOnly = () => {
      const keys = Object.keys(updates);
      return keys.length > 0 && keys.every((k) => k === 'score' || k === 'wordCount' || k === 'citabilitySnapshot');
    };
    const writeOnce = (guardDone) => {
      const body = touchesContent(updates);
      // QA R9 item 6: every body write says who made it, for the other tabs'
      // sync notice. Built on a copy, never on `updates`: a later dropContent
      // retry is a non-body write and must not stamp it (nor stop being metricsOnly).
      const bodySet = body ? { ...updates, lastBodyEdit: { source: ownsAiLock ? 'ai' : 'person', userId: String(req.user?.userId || ''), at: new Date() } } : updates;
      return Content.findOneAndUpdate(
        { ...docFilter, ...(body ? revisionFilter(baseRevision, writer) : {}), ...(guardDone ? { status: { $ne: 'done' } } : {}), ...(body ? aiRunLock.writeFilter(writer) : {}) },
        body ? revisionUpdate(bodySet, writer) : { $set: updates },
        {
          new: true, runValidators: true, ...(metricsOnly() ? { timestamps: false } : {}),
          ...(answer ? { projection: Object.fromEntries([...answer, ...SAVE_READS].map((f) => [f, 1])) } : {}),
        }
      );
    };
    let content = await writeOnce(doneGuarded);

    if (!content && doneGuarded) {
      // The done guard, not the revision, may be what stopped the write: the
      // article was marked done after the check above. Refuse a real change;
      // an identical body (nothing to protect) is written without the guard.
      const now = await Content.findOne(docFilter, { status: 1, title: 1, slug: 1, description: 1, blocks: 1 }, { lean: true });
      if (now && now.status === 'done') {
        const asSent = sentBlocks ? { ...updates, blocks: sentBlocks } : updates;
        if (changesContent(Content, asClientSees(now), asSent, { pendingRehost })) return res.status(409).json(doneLockBody('edit'));
        dropContent(updates);
        content = await writeOnce(false);
      }
    }

    if (!content && touchesContent(updates)) {
      // Review: the AI run lock in the write filter may be what stopped it (a
      // run started after the check above). Same answers as the first check.
      const lk = await aiRunLock.checkSave(Content, docFilter, writer, aiLockChanges);
      if (lk.status === 'refused') return res.status(409).json(lk.body);
      if (lk.status === 'neutral') {
        dropContent(updates);
        content = await writeOnce(false);
      } else if (baseRevision === null) {
        // No revision to conflict on, so only a lock that has since lapsed can
        // have stopped the write: once more (still filtered on the lock).
        content = await writeOnce(doneGuarded);
      }
    }

    if (!content) {
      // No match: either the document is gone, or (with a baseRevision) a
      // newer save landed first. Tell those apart with one read.
      const current = (baseRevision !== null || doneGuarded) ? await Content.findOne(docFilter) : null;
      if (!current) return res.status(404).json({ error: 'Content not found' });
      if (current.locked) {
        return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
      }
      return res.status(409).json(conflictBody(toClientContent(current), current.lastWriter));
    }

    // QA B86: the AI tab's own save after its run is what the run lock waits for.
    aiRunLock.releaseAfterOwnerSave(Content, content, writer, touchesContent(updates));
    // Review: the server saw the run's edits arrive. A later 'discarded' or
    // 'save_failed' report for that run cannot reduce its charge.
    if (aiOwnerRunSaved && touchesContent(updates)) require('../services/aiRunLedger').noteOwnerSave(aiOwnerRunSaved);

    // startAnalysis directive (wizard Content Type step): kick off the deferred
    // first analysis now that the declared page type is saved. Deliberately
    // mirrors createContent's auto-trigger — same fire-and-forget, same billing
    // (free, like every first analysis since AI Search audit D1). Guarded to the
    // never-analyzed state so it cannot restart or double-run an analysis; the
    // directive itself is not in allowedFields, so nothing persists.
    let analysisBlocked = null;
    if (req.body.startAnalysis === true &&
        content.analysisStatus === 'idle' &&
        content.targetKeywords && content.targetKeywords.length > 0) {
      // QA B24: this is where a wizard-created article is COUNTED (exactly
      // once — the slot claim is atomic and a no-op for counted/legacy docs).
      // Over the limit → the analysis is not started, the save still stands,
      // and the response carries analysisBlocked (same body as the 429).
      const slot = await claimArticleSlot(content);
      if (!slot.ok) {
        analysisBlocked = slot.payload;
      } else {
        // Atomic claim: only one concurrent request can flip idle → pending.
        // The status check above is a stale read — a double-clicked Continue or
        // a second wizard tab could both pass it and start two engine runs.
        // Losing claimants match no document and do nothing. AI Search audit
        // A2/C3: the shared claim helper, so the run carries a run id too.
        // AI Search re-trace N-A5: and only a row that never reached ready.
        // This start is free (D1), so an analysed article that ended up idle
        // must not get a free run of any keyword through it.
        const runId = await claimAnalysisRun(content, { conditions: { analysisStatus: 'idle', analyzedAt: null } });
        // Same as the creation auto-trigger above: this IS that analysis, just
        // deferred by the wizard, so it emails for the same reason. Double-send
        // is prevented in emailAnalysisReady by an atomic claim rather than by
        // reasoning about which path ran — the wizard's step-1 fallback can also
        // start this piece's first analysis, through POST /analyze.
        if (runId) {
          content.analysisStatus = 'pending';
          content.analysisRunId = runId;
          startAnalysis(content._id, { runId });
        }
      }
    }

    // IndexNow (ints/SPEC.md decision 11a): the published URL was set or
    // changed, or an article that has one was marked published / done.
    // Fire-and-forget: the service checks the site's opt-in and repeats,
    // never throws, and never holds this response.
    // SEC-2 (accepted by design): this route needs only content:update, so an
    // editor's publish can send a URL. It does so only after a sites:manage
    // user turned autoSubmit.published on for a verified site, and the 24 h
    // repeat guard, the per-site daily cap and the 429 pause still apply.
    if (content.publishedUrl && (updates.publishedUrl !== undefined || updates.status === 'published' || updates.status === 'done')) {
      try {
        require('../services/indexNowService')
          .onContentPublished({ workspaceId: workspace._id, url: content.publishedUrl, contentId: content._id })
          .catch(() => {});
      } catch (err) {
        console.error('[indexnow] publish hook failed (non-fatal):', err.message);
      }
    }

    // Autosave fires every ~1.5s while typing — dedupe to one entry per
    // 30 minutes per user per document. Meaningful changes bypass the
    // window: status/publish transitions always write, and a rename
    // writes because the dedupe compares meta (title) content.
    const significant =
      updates.status !== undefined ||
      updates.publishedAt !== undefined ||
      updates.scheduledAt !== undefined;
    auditService.fromReq(req, {
      action: 'content.update',
      resourceId: content.contentNumber,
      meta: {
        title: content.title || '(untitled)',
        ...(updates.status !== undefined && { status: updates.status }),
        ...(updates.publishedAt !== undefined && { published: true }),
      },
      dedupeMinutes: significant ? 0 : 30,
    });
    // Same shape as getContent (favorites stripped, revision included).
    const clientContent = toClientContent(content);
    if (answer) return res.json({ content: Object.fromEntries(answer.map((f) => [f, clientContent[f]])) });
    // Old frontends still send their whole versions list here. It never
    // replaces the stored list (B71); a snapshot in it that was just made and
    // that the server does not hold is appended, so "Save version" from a tab
    // loaded before the deploy is not silently dropped. Lazy require: the
    // version controller is only needed for those clients.
    if (Array.isArray(req.body.versions) && req.body.versions.length) {
      const { mergeLegacyVersions } = require('./contentVersionController');
      if (await mergeLegacyVersions(docFilter, workspace, req.params.contentNumber, req.body.versions)) {
        const fresh = await Content.findOne(docFilter, { versions: 1 }, { lean: true });
        if (fresh && Array.isArray(fresh.versions)) clientContent.versions = fresh.versions;
      }
    }
    res.json({ content: clientContent, ...(analysisBlocked ? { analysisBlocked } : {}) });
  } catch (err) {
    console.error('updateContent error:', err.message);
    res.status(500).json({ error: 'Failed to update content' });
  }
};

// ─── DELETE CONTENT ────────────────────────────────────────────

// QA R5 B89: what a delete refused by the AI run lock is told.
const DELETE_RUN_ACTIVE_MESSAGE = 'The AI is editing this article right now. Wait for it to finish, then delete it.';

const deleteContent = async (req, res) => {
  try {
    const workspace = req.workspace;
    const filter = { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) };

    // QA R5 B89: never delete an article an AI run is writing to (its edits
    // and its charge would land on nothing). Checked BEFORE the delete: the
    // delete's cascade removes the article's conversations first, so a
    // refusal decided inside the delete could leave the article without them.
    // Projection + { lean } as arguments, like the done-lock reads above.
    const held = await Content.findOne(filter, { aiRun: 1 }, { lean: true });
    if (held && aiRunLock.isActive(held.aiRun)) {
      return res.status(409).json({ error: DELETE_RUN_ACTIVE_MESSAGE, code: 'AI_RUN_ACTIVE' });
    }

    const content = await Content.findOneAndDelete(filter);
    if (!content) {
      return res.status(404).json({ error: 'Content not found' });
    }
    auditService.fromReq(req, {
      action: 'content.delete',
      resource: 'content',
      resourceId: content.contentNumber,
      meta: { title: content.title || '(untitled)' },
    });
    res.json({ message: 'Content deleted' });
  } catch (err) {
    console.error('deleteContent error:', err.message);
    res.status(500).json({ error: 'Failed to delete content' });
  }
};

// ─── SET FAVORITE (per-user star) ─────────────────────────────

const setFavorite = async (req, res) => {
  try {
    const workspace = req.workspace;
    const favorite = req.body.favorite === true;

    // timestamps: false is load-bearing. The schema has { timestamps: true }
    // and the list is sorted updatedAt: -1 with "last edited" rendered from it,
    // so without this a star would jump the row to the top of the list and
    // falsely report it as just edited.
    // $addToSet/$pull are atomic, so concurrent toggles can't lose an update.
    const content = await Content.findOneAndUpdate(
      { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) },
      favorite
        ? { $addToSet: { favoritedBy: req.user.userId } }
        : { $pull: { favoritedBy: req.user.userId } },
      { new: true, timestamps: false, projection: { _id: 1 } }
    );
    if (!content) return res.status(404).json({ error: 'Content not found' });

    // No audit entry: this is a personal UI preference, not a content mutation.
    res.json({ favorite });
  } catch (err) {
    console.error('setFavorite error:', err.message);
    res.status(500).json({ error: 'Failed to update favorite' });
  }
};

// ─── ADD COMMENT ──────────────────────────────────────────────

const User = require('../models/User');
const { can } = require('../middleware/permissions.policy');

const COMMENT_NOT_YOURS = 'You can only change or delete your own comments.';

// QA R5 review: limits that keep an article from being pushed toward
// MongoDB's 16 MB document limit through its comments. The JSON body limit is
// 10 MB, and content.comment is held by viewers and agency clients too.
const MAX_COMMENT_CHARS = 5000;
const MAX_REPLIES_PER_COMMENT = 100;
const MAX_BLOCK_ID_CHARS = 200;
const COMMENT_TOO_LONG = `A comment can be at most ${MAX_COMMENT_CHARS.toLocaleString('en-US')} characters.`;
const REPLY_TOO_LONG = `A reply can be at most ${MAX_COMMENT_CHARS.toLocaleString('en-US')} characters.`;
const TOO_MANY_REPLIES = `This comment has ${MAX_REPLIES_PER_COMMENT} replies, which is the limit. Start a new comment to go on.`;

// QA R5 review round 2: the caps above still let one commenter fill an
// article. 555 comments of 5,000 Thai characters (3 bytes each in UTF-8) with
// a 5,000-character quote reach MongoDB's 16 MB document limit inside one
// rate-limit window, and then the owner's saves and Save version fail with a
// 500. So a write that can grow the article through its comments (a new
// comment, a reply, a reworded comment) only lands while the whole stored
// article is under this budget. The check is in the write's own filter, so
// parallel requests cannot all pass it the way they could a read before the
// write. Half the hard limit leaves the other half for the article itself:
// its blocks, 10 versions and 20 audits are a few MB for a long article.
// $bsonSize needs MongoDB 4.4 or later.
const COMMENTS_DOC_BUDGET_BYTES = 8 * 1024 * 1024;
// A new object per query: mongoose casts a $expr in place.
const underCommentsBudget = () => ({ $expr: { $lt: [{ $bsonSize: '$$ROOT' }, COMMENTS_DOC_BUDGET_BYTES] } });
const COMMENTS_FULL = 'This article has too many comments to add more. Delete some old comments first.';
const COMMENTS_FULL_EDIT = 'This article has too many comments to change this one. Delete some old comments first.';

/**
 * QA R5: who may edit or delete a comment. Its author, or a role that edits
 * the workspace's content (owner, admin, editor: the policy's content.edit).
 * content.comment alone (viewers, agency clients) covers their own comments
 * only. Resolving and reopening stay open to every commenter.
 * Authorship is the stored authorId; a comment written before authorId
 * existed is matched on its author's email against the user's CURRENT email,
 * read here (never taken from the request).
 */
async function mayManageComment(req, comment) {
  if (can(req.workspaceRole, 'content.edit')) return true;
  if (!comment) return false;
  if (comment.authorId) return String(comment.authorId) === String(req.user.userId);
  if (!comment.authorEmail) return false;
  const me = await User.findById(req.user.userId).select('email').lean();
  return !!me?.email && me.email.toLowerCase() === String(comment.authorEmail).toLowerCase();
}

/** The one stored comment `commentId` on this article (null when it is gone). */
async function findComment(filter, commentId) {
  const doc = await Content.findOne(filter, { comments: { $elemMatch: { id: commentId } } }, { lean: true });
  if (!doc) return { found: false, comment: null };
  return { found: true, comment: Array.isArray(doc.comments) && doc.comments[0] ? doc.comments[0] : null };
}

const addComment = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { blockId, selectedText, text } = req.body;
    if (typeof blockId !== 'string' || !blockId || blockId.length > MAX_BLOCK_ID_CHARS || typeof text !== 'string' || !text) {
      return res.status(400).json({ error: 'blockId and text are required' });
    }
    if (text.length > MAX_COMMENT_CHARS) return res.status(400).json({ error: COMMENT_TOO_LONG, code: 'COMMENT_TOO_LONG' });

    const user = await User.findById(req.user.userId).select('email profile.name').lean();
    const comment = {
      id: 'c' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      blockId,
      // Only a quote of the commented text (the panel shows 80 characters), so
      // a long selection is shortened rather than refused.
      selectedText: typeof selectedText === 'string' && selectedText ? selectedText.slice(0, MAX_COMMENT_CHARS) : undefined,
      text,
      authorId: String(req.user.userId),
      authorEmail: user?.email || req.user.email,
      authorName: user?.profile?.name || undefined,
      createdAt: Date.now(),
    };

    const filter = { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) };
    const content = await Content.findOneAndUpdate(
      { ...filter, ...underCommentsBudget() },
      { $push: { comments: comment } },
      { new: true, projection: { _id: 1 } }
    );
    if (!content) {
      // Nothing matched: no such article, or one over the budget.
      if (await Content.exists(filter)) return res.status(409).json({ error: COMMENTS_FULL, code: 'COMMENTS_FULL' });
      return res.status(404).json({ error: 'Content not found' });
    }

    res.json({ comment });
  } catch (err) {
    console.error('addComment error:', err.message);
    res.status(500).json({ error: 'Failed to add comment' });
  }
};

// ─── UPDATE COMMENT (resolve / edit) ──────────────────────────

const updateComment = async (req, res) => {
  try {
    const workspace = req.workspace;

    const { commentId } = req.params;
    const filter = { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) };
    const update = {};
    if (req.body.text !== undefined) {
      if (typeof req.body.text !== 'string' || !req.body.text.trim()) return res.status(400).json({ error: 'text must be a non-empty string' });
      if (req.body.text.length > MAX_COMMENT_CHARS) return res.status(400).json({ error: COMMENT_TOO_LONG, code: 'COMMENT_TOO_LONG' });
      update['comments.$.text'] = req.body.text;
    }
    if (req.body.resolvedAt !== undefined) update['comments.$.resolvedAt'] = req.body.resolvedAt;

    if (Object.keys(update).length === 0) return res.status(400).json({ error: 'No fields to update' });

    // QA R5: rewording a comment is its author's (or an editor's) call.
    const rewording = update['comments.$.text'] !== undefined;
    if (rewording) {
      const { comment } = await findComment(filter, commentId);
      if (!comment) return res.status(404).json({ error: 'Content or comment not found' });
      if (!(await mayManageComment(req, comment))) return res.status(403).json({ error: COMMENT_NOT_YOURS, code: 'COMMENT_NOT_YOURS' });
    }

    // A reword can grow the article (up to 5,000 characters per comment), so
    // it takes the same budget as a new comment. Resolving and reopening do
    // not, and stay open on a full article.
    const content = await Content.findOneAndUpdate(
      { ...filter, 'comments.id': commentId, ...(rewording ? underCommentsBudget() : {}) },
      { $set: update },
      { new: true, projection: { comments: 1 } }
    );
    if (!content) {
      if (rewording && (await findComment(filter, commentId)).comment) {
        return res.status(409).json({ error: COMMENTS_FULL_EDIT, code: 'COMMENTS_FULL' });
      }
      return res.status(404).json({ error: 'Content or comment not found' });
    }

    const updated = content.comments.find(c => c.id === commentId);
    res.json({ comment: updated });
  } catch (err) {
    console.error('updateComment error:', err.message);
    res.status(500).json({ error: 'Failed to update comment' });
  }
};

// ─── DELETE COMMENT ───────────────────────────────────────────

const deleteComment = async (req, res) => {
  try {
    const workspace = req.workspace;
    const filter = { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) };

    // QA R5: only its author or an editor may delete a comment. One that is
    // already gone (deleted in another tab) is not refused: the delete below
    // is the same harmless no-op it always was.
    const { found, comment } = await findComment(filter, req.params.commentId);
    if (!found) return res.status(404).json({ error: 'Content not found' });
    if (comment && !(await mayManageComment(req, comment))) {
      return res.status(403).json({ error: COMMENT_NOT_YOURS, code: 'COMMENT_NOT_YOURS' });
    }

    const content = await Content.findOneAndUpdate(
      filter,
      { $pull: { comments: { id: req.params.commentId } } },
      { new: true, projection: { _id: 1 } }
    );
    if (!content) return res.status(404).json({ error: 'Content not found' });

    res.json({ message: 'Comment deleted' });
  } catch (err) {
    console.error('deleteComment error:', err.message);
    res.status(500).json({ error: 'Failed to delete comment' });
  }
};

// ─── REPLY TO A COMMENT (QA R5 B31) ───────────────────────────

/** POST /content/:n/comments/:commentId/replies { text } → { reply, comment }.
 *  Same permission as adding a comment (content.comment). */
const addReply = async (req, res) => {
  try {
    const workspace = req.workspace;
    const { commentId } = req.params;
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'A reply needs some text.' });
    if (text.length > MAX_COMMENT_CHARS) return res.status(400).json({ error: REPLY_TOO_LONG, code: 'COMMENT_TOO_LONG' });

    const user = await User.findById(req.user.userId).select('email profile.name').lean();
    const reply = {
      id: 'r' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      text,
      authorId: String(req.user.userId),
      authorEmail: user?.email || req.user.email,
      authorName: user?.profile?.name || undefined,
      createdAt: Date.now(),
    };

    // The reply cap is part of the write: it only matches a comment that
    // still has room (no reply at the last allowed index), so two replies
    // racing at 99 cannot both land. The article's byte budget too.
    const filter = { workspaceId: workspace._id, contentNumber: Number(req.params.contentNumber) };
    const content = await Content.findOneAndUpdate(
      { ...filter, comments: { $elemMatch: { id: commentId, [`replies.${MAX_REPLIES_PER_COMMENT - 1}`]: { $exists: false } } }, ...underCommentsBudget() },
      { $push: { 'comments.$.replies': reply } },
      { new: true, projection: { comments: 1 } }
    );
    if (!content) {
      const { found, comment: full } = await findComment(filter, commentId);
      if (!found) return res.status(404).json({ error: 'Content not found' });
      // The code tells the editor the comment is gone (deleted in another tab
      // or by a teammate), unlike a 404 from a server with no replies route.
      if (!full) return res.status(404).json({ error: 'Content or comment not found', code: 'COMMENT_NOT_FOUND' });
      if (Array.isArray(full.replies) && full.replies.length >= MAX_REPLIES_PER_COMMENT) {
        return res.status(400).json({ error: TOO_MANY_REPLIES, code: 'TOO_MANY_REPLIES' });
      }
      return res.status(409).json({ error: COMMENTS_FULL, code: 'COMMENTS_FULL' });
    }

    const comment = content.comments.find((c) => c.id === commentId);
    res.json({ reply, comment });
  } catch (err) {
    console.error('addReply error:', err.message);
    res.status(500).json({ error: 'Failed to add reply' });
  }
};

// ─── CONTENT AUDIT (via OpenRouter / Kimi K2) ────────────────

const crypto = require('crypto');
const { decodeCharRefs } = require('../services/exportJsonLd');

// QA R12: block text is stored escaped ("Sales &amp; Marketing"). The tags
// were removed but the character references were not, so both review models
// read "&amp;" in a heading and reported it as a defect the writer could not
// see. Tags go first, then the references are decoded, so an escaped "<" the
// writer typed stays as text. A line break or the end of a block (toggle
// content holds paragraphs) is a space, not a joined word.
function stripTags(html) {
  if (html == null) return '';
  return decodeCharRefs(
    String(html)
      .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr|td|th|blockquote)>/gi, ' ')
      .replace(/<[^>]*>/g, ''),
  ).trim();
}

function blocksToText(blocks) {
  return (blocks || []).map((b) => {
    // QA R5 B119: an image is not text. Older image blocks keep their alt in
    // `text` (newer ones in `alt` only), which the audit read as a paragraph.
    if (b.type === 'img') return '';
    const text = stripTags(b.text);
    if (b.type === 'h1') return '# ' + text;
    if (b.type === 'h2') return '## ' + text;
    if (b.type === 'h3') return '### ' + text;
    if (b.type === 'h4') return '#### ' + text;
    if (b.type === 'h5') return '##### ' + text;
    if (b.type === 'h6') return '###### ' + text;
    if (b.type === 'li') return '- ' + taskMarker(b) + text; // QA B26: keep checklist state
    if (b.type === 'ol') return '1. ' + text;
    if (b.type === 'quote') return '> ' + text;
    // QA R12: FAQ, table and toggle text is stored as inline HTML too. It
    // went to the model with its tags and escaped characters.
    if (b.type === 'faq' && b.faqItems) return b.faqItems.map((f) => `**Q: ${stripTags(f && f.question)}**\nA: ${stripTags(f && f.answer)}`).join('\n');
    if (b.type === 'code' && b.codeData) return '```' + (b.codeData.language || '') + '\n' + b.codeData.code + '\n```';
    if (b.type === 'table' && b.tableData) {
      const cells = (r) => (Array.isArray(r) ? r : []).map(stripTags).join(' | ');
      const h = cells(b.tableData.headers);
      const rows = (b.tableData.rows || []).map(cells).join('\n');
      return h + '\n' + rows;
    }
    if (b.type === 'toggle' && b.toggleData) return '**' + stripTags(b.toggleData.summary) + '**\n' + stripTags(b.toggleData.content);
    if (b.type === 'divider') return '---';
    return text;
  }).filter(Boolean).join('\n\n');
}

/** The article's word count for the audit prompts: image blocks are not words (QA R5 B119). */
function auditWordCount(blocks) {
  const text = (blocks || []).filter((b) => b && b.type !== 'img').map((b) => stripTags(b.text)).join(' ');
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function computeContentHash(blocks) {
  const text = (blocks || []).map((b) => {
    let t = b.text || '';
    if (b.faqItems) t += b.faqItems.map((f) => f.question + f.answer).join('');
    if (b.toggleData) t += (b.toggleData.summary || '') + (b.toggleData.content || '');
    if (b.tableData) t += (b.tableData.headers || []).join('') + (b.tableData.rows || []).map((r) => r.join('')).join('');
    return t;
  }).join('');
  return crypto.createHash('md5').update(text).digest('hex').slice(0, 12);
}

// QA R12: the panels render the summary and feedback as plain text, so the
// model is told not to send markdown (reviewPlainText cleans what still
// slips through). The escape hint keeps a quoted sentence valid inside JSON.
// Single quotes on purpose: a double quote the model forgets to escape inside a
// JSON string makes the whole result unparseable, and the writer gets nothing.
const REVIEW_PLAIN_TEXT_RULE = "- Write the summary and all feedback as plain text. Put text you quote from the article in single quotes. Do not use double quotes inside a JSON string, and do not use markdown: no backticks, no asterisks, no # signs.";

function buildAuditPrompt(markdown, keyword, wordCount) {
  return `You are a senior content editor with 15 years of experience in digital publishing and SEO.

Audit the following article against 8 editorial criteria. For each criterion, provide:
- A score from 1-10
- A status: "good" (7-10), "warning" (4-6), or "fail" (1-3)
- Specific, actionable feedback (2-3 sentences max). Reference exact sections, headings, or paragraphs from the article. Do NOT give generic advice.
${REVIEW_PLAIN_TEXT_RULE}

Target keyword: ${keyword || '(not specified)'}
Word count: ${wordCount}

THE 8 CRITERIA (evaluate in this order):

1. AUDIENCE-PURPOSE FIT
   - Is the target audience clearly defined through language and depth?
   - Does the content match a clear intent (educate, convert, rank)?
   - Would a reader know within 10 seconds if this is for them?

2. ANGLE & DIFFERENTIATION
   - What unique perspective does this offer vs existing content?
   - Is there a clear "why read THIS instead of the top 3 Google results"?
   - Flag if it reads like a generic overview with no original insight.

3. STRUCTURE & LOGICAL FLOW
   - Does it flow logically: intro → core ideas → conclusion?
   - Is the heading hierarchy clean (H1→H2→H3, no skipped levels)?
   - Are there redundant sections, missing transitions, or logical gaps?

4. EVIDENCE & DEPTH
   - Are claims supported by data, examples, or credible reasoning?
   - Is depth appropriate for the audience (beginner=clarity, expert=insight)?
   - Flag unsupported claims and thin sections.

5. SEO & DISCOVERABILITY
   - Is the target keyword present in H1, intro, and naturally throughout?
   - Does the content cover the subtopics that searchers expect?
   - Are there missing questions or topics the competitors cover?

6. FEASIBILITY & COMPLETENESS
   - Does the article deliver on the promise of its title/H1?
   - Are there sections that feel rushed or incomplete?
   - Does the scope match what a reader would expect?

7. VOICE, TONE & BRAND
   - Is the tone consistent throughout (not switching between formal/casual)?
   - Does it sound human and confident, not robotic or hedging?
   - Is there unnecessary jargon or filler language?

8. RISK & ACCURACY
   - Are there misleading claims, absolute statements without evidence?
   - Could any content create legal, factual, or reputational risk?
   - Flag any "guaranteed", "best", "always/never" language without support.

ARTICLE TO AUDIT:
---
${markdown}
---

Return ONLY valid JSON (no markdown fences, no extra text) in this exact format:
{
  "overallScore": <number 1-100>,
  "summary": "<1-2 sentence overall assessment>",
  "criteria": [
    {
      "name": "<criterion name>",
      "score": <number 1-10>,
      "status": "good" | "warning" | "fail",
      "feedback": "<specific actionable feedback, reference exact parts of the article>"
    }
  ]
}`;
}

/**
 * Shared streaming audit helper. Streams from OpenRouter, detects complete
 * criterion JSON objects, emits SSE events per criterion, then a final
 * "complete" event with the full sanitized result.
 */
/**
 * QA R12: the review panels show feedback as plain text, so the model's
 * markdown showed up raw (32 backticks in one Writing Quality result). Code
 * spans become quoted text, bold and heading marks go. Twin of the editor's
 * reviewPlainText (suparank components/editor/sidebar/reviewText.ts), which
 * cleans results stored before this fix.
 */
function reviewPlainText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/```[a-z0-9]*[ \t]*\n?/gi, '')
    .replace(/`([^`\n]+)`/g, (m, inner) => {
      const t = inner.trim();
      return /^["'“‘].*["'”’]$/.test(t) ? t : `"${t}"`;
    })
    .replace(/`/g, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .trim();
}

function sanitizeCriterion(c) {
  return {
    name: reviewPlainText(c.name) || 'Unknown',
    score: Math.min(10, Math.max(1, Math.round(c.score || 1))),
    status: ['good', 'warning', 'fail'].includes(c.status) ? c.status : (c.score >= 7 ? 'good' : c.score >= 4 ? 'warning' : 'fail'),
    feedback: reviewPlainText(c.feedback) || 'No feedback provided.',
  };
}

/**
 * Extract complete criterion objects from a partial JSON buffer.
 * Looks for the "criteria" array and counts complete {...} objects by tracking brace depth.
 */
function extractCriteria(buffer) {
  // Search for "criteria": (with colon) to avoid matching the word inside string values
  const keyPattern = '"criteria"';
  let arrStart = -1;
  let searchFrom = 0;
  while (searchFrom < buffer.length) {
    const idx = buffer.indexOf(keyPattern, searchFrom);
    if (idx === -1) break;
    // Check if followed by optional whitespace then colon
    const afterKey = buffer.slice(idx + keyPattern.length).trimStart();
    if (afterKey.startsWith(':')) { arrStart = idx; break; }
    searchFrom = idx + 1;
  }
  if (arrStart === -1) return [];
  const bracketStart = buffer.indexOf('[', arrStart);
  if (bracketStart === -1) return [];

  const criteria = [];
  let depth = 0;
  let objStart = -1;

  for (let i = bracketStart + 1; i < buffer.length; i++) {
    const ch = buffer[i];
    if (ch === '"') {
      // Skip string content
      i++;
      while (i < buffer.length && buffer[i] !== '"') {
        if (buffer[i] === '\\') i++; // skip escaped char
        i++;
      }
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        const objStr = buffer.slice(objStart, i + 1);
        try {
          criteria.push(JSON.parse(objStr));
        } catch { /* incomplete or malformed, skip */ }
        objStart = -1;
      }
    }
  }
  return criteria;
}

// QA B35: the audit model has a single provider endpoint. OpenRouter tries
// `models` in order, so a provider outage degrades to the next model instead
// of failing Content Audit and Writing Quality together. The model that
// actually answered is read from the response for the ledger and the stored
// audit. Override with AUDIT_MODELS (comma separated, first is primary).
// The list lives in services/auditModels so the AI Tracker analyzer (same key,
// same model) degrades the same way.
const { auditModels, auditReasoning, openRouterUsageCost } = require('../services/auditModels');
// The key, and what a refusal of it means: the status to client code mapping
// and the log line live there, shared with the AI Tracker analyzer.
const { openRouterKey, keyDefect, explainProviderError, readUpstreamFailure } = require('../services/openRouter');
// Time allowed for OpenRouter to answer with headers. A hung upstream used to
// be bounded only by the edge.
const AUDIT_FIRST_BYTE_TIMEOUT_MS = 45000;
// Time allowed between two chunks once the stream has started. A stream that
// stalled after its first byte used to hang until the edge cut it.
const AUDIT_IDLE_TIMEOUT_MS = 30000;
// ce10 Major 6 (HTTP 524 after about 2 min): the edge in front of the app
// (Cloudflare, ~100 s) cuts a response that sends no byte for that long.
// res.writeHead alone sends nothing: Node holds the headers until the first
// body write, and the first write used to be the first COMPLETE criterion.
// Writing Quality's JSON opens with the score and the summary, so on a slow
// provider no byte left the server for over 100 s and the browser got a 524.
// Now the headers go out at once with an SSE comment, and a comment follows
// every AUDIT_KEEPALIVE_MS until the stream ends. Comments are ignored by
// every SSE reader (the panel reads only `data:` lines), so the contract is
// unchanged.
const AUDIT_KEEPALIVE_MS = 15000;

/**
 * Answer an audit failure that happened before the stream started. 503, not
 * 502/504: Cloudflare replaces a 502/504 body with its own page, so the JSON
 * never reached the panel. Provider text stays in the log.
 */
function answerAuditFailure(res, code) {
  const copy = clientPresenter.ERROR_COPY[code];
  return res.status(503).json({ code, message: copy.message, error: copy.message, retryable: copy.retryable });
}

// QA R11 C1: the memory of a refused backend key, and the one place a review
// call reports its outcome (key re-check, ops alert, availability). Injectable
// through streamAudit's `availability` option for tests.
const reviewAvailability = require('../services/reviewAvailability');

async function streamAudit(req, res, { prompt, contentHash, contentId, dbField, errorPrefix, tierQuota, idleTimeoutMs = AUDIT_IDLE_TIMEOUT_MS, keepaliveMs = AUDIT_KEEPALIVE_MS, availability = reviewAvailability }) {
  const apiKey = openRouterKey();
  if (!apiKey) {
    console.error(`[${dbField}] ${errorPrefix}: no usable OPENROUTER_API_KEY on the backend, the provider was not called code=llm_auth cause=${keyDefect()}`);
    // QA R9 item 2: tell the team (services/opsAlert). The writer copy is unchanged.
    availability.noteKeyDefect(keyDefect(), 'no usable OPENROUTER_API_KEY');
    return answerAuditFailure(res, 'llm_auth');
  }
  // QA R11 C1: a call with this key was refused moments ago, or the free key
  // check rejects the key. Every click used to go to the provider and fail
  // the same way. Same 503 at once, no model call, no charge (the deduction
  // only follows a completed audit).
  const down = availability.blocker();
  if (down) {
    const until = down.until ? new Date(down.until).toISOString() : 'the key check accepts the key';
    console.warn(`[${dbField}] ${errorPrefix}: the backend key is refused, the provider was not called code=llm_auth cause=${down.cause} until=${until}`);
    return answerAuditFailure(res, 'llm_auth');
  }
  const models = auditModels();

  // Set up SSE
  const abortCtrl = new AbortController();
  let clientDisconnected = false;
  // B35 review: `req.on('close')` never fires here. The request stream is
  // already consumed (body parser + awaited lookups) by the time this runs,
  // so the abort was dead code and an audit whose client had left still ran
  // to completion and was billed. The RESPONSE closing before we ended it is
  // the real disconnect signal.
  const onClientGone = () => {
    if (res.writableEnded) return;
    clientDisconnected = true;
    abortCtrl.abort();
  };
  if (typeof res.on === 'function') res.on('close', onClientGone);
  else if (typeof req.on === 'function') req.on('close', onClientGone);
  let firstByteTimedOut = false;
  const firstByteTimer = setTimeout(() => { firstByteTimedOut = true; abortCtrl.abort(); }, AUDIT_FIRST_BYTE_TIMEOUT_MS);

  // Start streaming request to OpenRouter
  let orRes;
  try {
    orRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: models[0],
        ...(models.length > 1 && { models }),
        // Models lane (SPEC M3): Kimi K2.5/K2.6 think by default; nested
        // OpenRouter reasoning off (left out for a mandatory-reasoning override).
        ...auditReasoning(models),
        temperature: 0,
        stream: true,
        // include_usage → OpenRouter emits a final chunk carrying token counts
        // (empty choices), which we tap for the AI cost ledger below.
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: abortCtrl.signal,
    });
  } catch (e) {
    clearTimeout(firstByteTimer);
    if (clientDisconnected) return;
    const timedOut = firstByteTimedOut || e.name === 'TimeoutError' || e.name === 'AbortError';
    const code = timedOut ? 'llm_timeout' : 'llm_unreachable';
    console.error(`[${dbField}] ${errorPrefix}: upstream request failed code=${code} cause=${e.name}: ${e.message}`);
    return answerAuditFailure(res, code);
  }
  clearTimeout(firstByteTimer);

  if (!orRes.ok || !orRes.body) {
    const failure = await readUpstreamFailure(orRes, apiKey);
    console.error(`[${dbField}] ${errorPrefix}: upstream code=${failure.code} models=${models.join(',')} ${failure.line}`);
    // llm_auth only: re-checks the key (free), opens the call alert and, QA
    // R11 C1, remembers the refusal so the next clicks skip the provider (a
    // moderation refusal of one text, input_flagged, does neither of the last
    // two). The writer copy is unchanged.
    availability.noteFailure(failure);
    return answerAuditFailure(res, failure.code);
  }

  // Start SSE response
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // ce10 Major 6: send the headers and a first byte now, then keep the line
  // warm (see AUDIT_KEEPALIVE_MS). The timer stops itself once the response
  // has ended or the client left, and every exit below stops it at once.
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  const writeKeepalive = () => {
    if (clientDisconnected || res.writableEnded) return false;
    try { res.write(': keepalive\n\n'); } catch { return false; }
    return true;
  };
  writeKeepalive();
  let keepaliveTimer = null;
  const stopKeepalive = () => { clearInterval(keepaliveTimer); keepaliveTimer = null; };
  if (keepaliveMs > 0) {
    keepaliveTimer = setInterval(() => { if (!writeKeepalive()) stopKeepalive(); }, keepaliveMs);
    if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
  }

  const reader = orRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let fullContent = '';
  let emittedCount = 0;
  let usage = null; // OpenRouter final-chunk token counts (include_usage)
  let answeredModel = models[0]; // the model that actually answered (fallbacks)

  // AI cost ledger (Phase 1): record this audit's real COGS. Detached, never
  // delays the SSE response. Also called when the stream dies part way: the
  // tokens were spent either way (B35 review).
  const recordAuditCost = () => void (async () => {
    try {
      const orgId = req.creditContext?.orgId || tierQuota?.orgId || null;
      let tier = '';
      if (orgId) tier = (await tierService.getOrgTierConfig(orgId))?.tier || '';
      costLedger.record({
        action: 'audit',
        model: answeredModel,
        tokensIn: usage?.prompt_tokens || 0,
        tokensOut: usage?.completion_tokens || 0,
        // SPEC M7: OpenRouter's own charge when the usage chunk carries it.
        costUsdOverride: openRouterUsageCost(usage),
        organizationId: orgId,
        workspaceId: req.workspace?._id || null,
        userId: req.user?.userId || null,
        tier,
        metadata: { contentId: contentId?.toString(), dbField },
      });
    } catch (e) {
      console.warn('[costLedger] audit skipped:', e.message);
    }
  })();

  // Idle timeout: re-armed on every chunk. When it fires the upstream is
  // aborted, which rejects the pending read below.
  let idleTimedOut = false;
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      abortCtrl.abort();
      Promise.resolve().then(() => reader.cancel()).catch(() => {});
    }, idleTimeoutMs);
  };

  // A reader that ignores the abort must not keep the request open.
  const aborted = new Promise((_, reject) => {
    abortCtrl.signal.addEventListener('abort', () => {
      const e = new Error('audit stream aborted');
      e.name = 'AbortError';
      reject(e);
    }, { once: true });
  });
  aborted.catch(() => {});

  // One exit for every way the audit can die after the 200. The tokens
  // streamed so far were spent, so the cost is recorded; the writer is not
  // charged (the credit deduction only happens after a completed audit) and
  // gets the coded error. The reason goes to the log only.
  const failStream = (reason) => {
    stopKeepalive();
    console.error(`[${dbField}] ${errorPrefix}: ${reason}`);
    recordAuditCost();
    if (clientDisconnected) return;
    const copy = clientPresenter.ERROR_COPY.llm_stream_failed;
    res.write(`data: ${JSON.stringify({ type: 'error', code: 'llm_stream_failed', error: copy.message, retryable: copy.retryable })}\n\n`);
    res.end();
  };
  let providerError = null; // an `error` chunk the provider sent after the 200

  try {
    armIdle();
    while (!providerError) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      armIdle();

      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;

        try {
          const event = JSON.parse(data);
          // Final usage chunk (choices empty). Capture for the cost ledger.
          if (event.usage) usage = event.usage;
          if (typeof event.model === 'string' && event.model) answeredModel = event.model;
          if (event.error) { providerError = event.error; break; }
          const delta = event.choices?.[0]?.delta?.content || '';
          if (delta) {
            fullContent += delta;

            // Check for newly completed criteria
            const criteria = extractCriteria(fullContent);
            while (emittedCount < criteria.length) {
              const c = sanitizeCriterion(criteria[emittedCount]);
              if (!clientDisconnected) {
                res.write(`data: ${JSON.stringify({ type: 'criterion', index: emittedCount, criterion: c })}\n\n`);
              }
              emittedCount++;
            }
          }
        } catch { /* skip unparseable SSE line */ }
      }
    }
  } catch (e) {
    clearTimeout(idleTimer);
    stopKeepalive();
    // Stalled mid-response.
    if (idleTimedOut && !clientDisconnected) return failStream(`stream idle for ${idleTimeoutMs}ms mid-response model=${answeredModel}, stopped`);
    if (clientDisconnected || abortCtrl.signal.aborted) {
      console.log(`[${dbField}-sse] stream aborted by client disconnect`);
      return;
    }
    // B35 review: this branch used to send the raw cause to the client, log
    // nothing and skip the cost ledger.
    return failStream(`stream failed mid-response model=${answeredModel} cause=${e.name}: ${e.message}`);
  }

  clearTimeout(idleTimer);
  // The model is done; parsing, the save and the charge are quick.
  stopKeepalive();
  // The provider reports a failure after the 200 as a chunk with a top-level
  // `error`. It used to be skipped, so the audit ended as "AI returned invalid
  // response." with only a JSON parse error in the log.
  if (providerError) {
    Promise.resolve().then(() => reader.cancel()).catch(() => {});
    const explained = explainProviderError(200, providerError, apiKey);
    // QA R11 C1: a key or credit refusal inside the stream (a 402 once the
    // account runs dry) is the same news as one before it.
    availability.noteFailure(explained);
    return failStream(`provider error inside the stream code=llm_stream_failed model=${answeredModel} ${explained.line}`);
  }
  // Placed BEFORE the parse so a billed-but-unparseable response still lands
  // in the ledger (the tokens were spent either way).
  recordAuditCost();

  // Parse final result
  const cleaned = fullContent.replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    console.error(`[${dbField}] final JSON parse error:`, e.message);
    if (!clientDisconnected) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: 'AI returned invalid response.' })}\n\n`);
      res.end();
    }
    return;
  }

  // QA R9 item 2: a completed call is what closes the call alert (the key
  // check alone can pass while completions still fail). QA R11 C1: and what
  // ends a remembered refusal.
  availability.noteSuccess();

  const auditResult = {
    overallScore: Math.min(100, Math.max(0, Math.round(parsed.overallScore || 0))),
    summary: reviewPlainText(parsed.summary),
    criteria: (parsed.criteria || []).map(sanitizeCriterion),
    contentHash,
    createdAt: Date.now(),
    model: answeredModel,
  };

  // Save to database
  try {
    await Content.findOneAndUpdate(
      { _id: contentId },
      { $push: { [dbField]: { $each: [auditResult], $slice: -10 } } }
    );

    // Track quota only after successful audit completion + DB save
    if (tierQuota) {
      await tierService.incrementQuota(tierQuota);
    }
  } catch (e) {
    console.error(`[${dbField}] DB save error:`, e.message);
  }

  // Deduct the flat audit cost. Phase 6: audits bill the Table-2 fixed price
  // (5 credits; Free fixed-bundle = 0, count-gated) — NOT the old word-based
  // cost. The gate already resolved the amount into creditContext.estimatedCredits
  // (via resolveCredits('contentAudit', {tier})). deductForRequest finalizes the
  // charge (preDeduct + settle) so the 30-min orphan-sweep can't refund it — a
  // bare preDeduct left the tx 'pending' and the sweep silently made audits free.
  await creditService.deductForRequest(req, { metadata: { contentId: contentId?.toString() } });

  // Emit final complete event
  if (!clientDisconnected) {
    res.write(`data: ${JSON.stringify({ type: 'complete', audit: auditResult })}\n\n`);
    res.end();
  }
}

// QA R12: one review per article at a time, for both tools. The Run buttons
// stayed clickable while a check ran, and nothing here stopped a second POST
// from starting a second provider call and a second count against the
// lifetime reviews. In memory, per process (like reviewAvailability): it
// covers the double click and the second tab on one instance. A claim older
// than the cap is treated as lost, so a leaked one cannot block an article.
const REVIEW_INFLIGHT_MAX_MS = 5 * 60 * 1000;
const REVIEW_RUNNING_MESSAGE = 'A review is already running for this article. Wait for it to finish, then try again. You were not charged.';
const reviewsInFlight = new Map(); // contentId -> { token, startedAt }

/** Claim the article for one review. Returns the release function, or null while another review holds it. */
function claimReview(contentId, now = Date.now()) {
  const key = String(contentId);
  const held = reviewsInFlight.get(key);
  if (held && now - held.startedAt < REVIEW_INFLIGHT_MAX_MS) return null;
  const token = {};
  reviewsInFlight.set(key, { token, startedAt: now });
  return () => {
    const cur = reviewsInFlight.get(key);
    if (cur && cur.token === token) reviewsInFlight.delete(key);
  };
}

/** The 409 for a review refused because one is running. No model call, no count, no charge. */
function answerReviewRunning(res) {
  return res.status(409).json({ code: 'REVIEW_RUNNING', error: REVIEW_RUNNING_MESSAGE, message: REVIEW_RUNNING_MESSAGE, retryable: true });
}

const runAudit = async (req, res) => {
  try {
    const workspace = req.workspace;

    const content = await Content.findOne({
      workspaceId: workspace._id,
      contentNumber: Number(req.params.contentNumber),
    });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    // B4: same lock gate as getContent — a locked doc must not be audited
    // (leaks its data to the LLM and burns credits).
    if (content.locked) return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });

    const contentHash = computeContentHash(content.blocks);

    // Cache check: return regular JSON (no streaming needed)
    const latestAudit = content.audits?.[content.audits.length - 1];
    if (latestAudit && latestAudit.contentHash === contentHash && !req.body.force) {
      return res.json({ audit: latestAudit, cached: true });
    }

    const markdown = blocksToText(content.blocks);
    const keyword = content.targetKeywords?.[0] || req.body.keyword || '';
    const wordCount = auditWordCount(content.blocks);

    // QA R12: after the cache answer (a stored result costs nothing to show).
    const release = claimReview(content._id);
    if (!release) return answerReviewRunning(res);
    try {
      await streamAudit(req, res, {
        prompt: buildAuditPrompt(markdown, keyword, wordCount),
        contentHash,
        contentId: content._id,
        dbField: 'audits',
        errorPrefix: 'AI audit failed',
        tierQuota: req.tierQuota || null,
      });
    } finally {
      release();
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('runAudit error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Audit failed: ' + err.message });
    }
  }
};

// ─── WRITING QUALITY AUDIT (via OpenRouter / Kimi K2) ─────────

function buildWritingQualityPrompt(markdown, wordCount) {
  return `You are an expert writing coach and editor specializing in digital content quality.

Evaluate the following article on 3 writing quality dimensions. For each, provide:
- A score from 1-10
- A status: "good" (7-10), "warning" (4-6), or "fail" (1-3)
- Specific, actionable feedback (2-3 sentences max). Reference exact sentences or paragraphs from the article. Do NOT give generic advice.
${REVIEW_PLAIN_TEXT_RULE}

Word count: ${wordCount}

THE 3 CRITERIA (evaluate in this order):

1. READABILITY
   - Are sentences clear and easy to follow?
   - Is paragraph length appropriate (not walls of text)?
   - Is the vocabulary level right for the audience?
   - Flag overly complex sentences, passive voice overuse, and run-on sentences.

2. GRAMMAR & MECHANICS
   - Are there spelling, punctuation, or grammar errors?
   - Is verb tense consistent throughout?
   - Are there subject-verb agreement issues?
   - Quote the exact problematic sentences and show the correction.

3. HUMAN WRITING QUALITY
   - Does this sound like it was written by a knowledgeable human?
   - Are there signs of AI-generated text (repetitive structure, hedging, list-heavy, generic transitions like "In today's world")?
   - Is the voice authentic and confident?
   - Flag specific passages that sound robotic or formulaic.

ARTICLE TO EVALUATE:
---
${markdown}
---

Return ONLY valid JSON (no markdown fences, no extra text) in this exact format:
{
  "overallScore": <number 1-100>,
  "summary": "<1-2 sentence overall assessment of writing quality>",
  "criteria": [
    {
      "name": "<criterion name>",
      "score": <number 1-10>,
      "status": "good" | "warning" | "fail",
      "feedback": "<specific actionable feedback, reference exact parts of the article>"
    }
  ]
}`;
}

const runWritingQualityAudit = async (req, res) => {
  try {
    const workspace = req.workspace;

    const content = await Content.findOne({
      workspaceId: workspace._id,
      contentNumber: Number(req.params.contentNumber),
    });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    // B4: same lock gate as getContent — no writing-quality audit on locked
    // content (leaks its data to the LLM and burns credits).
    if (content.locked) return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });

    const contentHash = computeContentHash(content.blocks);

    // Cache check: return regular JSON
    const latest = content.writingQualityAudits?.[content.writingQualityAudits.length - 1];
    if (latest && latest.contentHash === contentHash && !req.body.force) {
      return res.json({ audit: latest, cached: true });
    }

    const markdown = blocksToText(content.blocks);
    const wordCount = auditWordCount(content.blocks);

    // QA R12: one review per article at a time (see claimReview).
    const release = claimReview(content._id);
    if (!release) return answerReviewRunning(res);
    try {
      await streamAudit(req, res, {
        prompt: buildWritingQualityPrompt(markdown, wordCount),
        contentHash,
        contentId: content._id,
        dbField: 'writingQualityAudits',
        errorPrefix: 'AI writing quality check failed',
        tierQuota: req.tierQuota || null,
      });
    } finally {
      release();
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('runWritingQualityAudit error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Writing quality check failed: ' + err.message });
    }
  }
};


/**
 * GET available internal links for a content — the same inventory the
 * backend pushes to the writing engine as brief.availableLinks (single
 * source of truth: buildAvailableLinks). The editor uses it for the
 * client-side Internal Links scoring signal + hallucinated-link warnings.
 * Empty array when the workspace has no completed sitemap crawl.
 */
const getAvailableLinks = async (req, res) => {
  try {
    const workspace = req.workspace;
    const content = await Content.findByNumber(workspace._id, req.params.contentNumber, undefined, { versions: false });
    if (!content) {
      return res.status(404).json({ error: 'Content not found' });
    }
    // Same lock gate as getContent — locked content must not leak its data.
    if (content.locked) {
      return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    }

    const { benchmarkToContentBrief, buildAvailableLinks, buildAllowlistUrls } = require('../services/benchmarkToContentBrief');
    const brief = benchmarkToContentBrief(content);
    const workspaceId = content.workspaceId || workspace._id;
    const links = await buildAvailableLinks(
      workspaceId,
      brief.targetKeyword,
      brief.secondaryKeywords,
    );
    // R3: the editor's Internal Links ring classifies against the full crawled
    // set (top-30 `links` is only for display/suggestions), matching the engine.
    const allowlistUrls = await buildAllowlistUrls(workspaceId);
    res.json({ links, allowlistUrls });
  } catch (err) {
    console.error('getAvailableLinks error:', err.message);
    res.status(500).json({ error: 'Failed to load available links' });
  }
};

// ─── GET /:contentNumber/movement — striking-distance outcome ───
// For content started from a GSC striking-distance opportunity, re-pulls the
// keyword's current position (same window) and reports the delta vs. start.
const getMovement = async (req, res) => {
  try {
    const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, undefined, { versions: false });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    // Consistent with getContent/getAvailableLinks — locked content leaks nothing.
    if (content.locked) return res.status(403).json({ error: 'This content is locked.', locked: true });

    const snap = content.strikingSnapshot;
    if (!snap || snap.positionAtStart == null) {
      // Decision 5: a snapshot taken (or purged) while GSC storage was OFF
      // has no start position, so there is nothing to compare against.
      // D14: the server could not read one at the start; say why.
      if (!snap || !snap.snapshotAt) return res.json({ available: false });
      const reason = snap.positionReason || 'no_start_position';
      return res.json({ available: false, reason, message: startPositionMessage(reason) });
    }
    const siteResolver = require('../services/gscSiteResolver');
    const currentKeyword = (content.targetKeywords || [])[0];
    // W9: the start position belongs to the snapshotted keyword. If the
    // article's primary keyword changed since, the two are not comparable.
    if (snap.keyword && siteResolver.gscQueryForm(snap.keyword) !== siteResolver.gscQueryForm(currentKeyword)) {
      return res.json({ available: false, reason: 'keyword_changed' });
    }
    const keyword = snap.keyword || currentKeyword;
    if (!keyword) return res.json({ available: false });
    const page = snap.page || content.targetPageUrl || '';

    // Site: the snapshotted one; L10: else the workspace's site with the same
    // property (a removed and re-added site gets a new _id); legacy snapshots
    // without a property fall back to the unlocked site covering the page.
    const Site = require('../models/Site');
    const gscService = require('../services/gscService');
    let site = null;
    // A malformed siteId must not throw a CastError (500).
    if (snap.siteId && mongoose.Types.ObjectId.isValid(snap.siteId)) {
      site = await Site.findOne({ _id: snap.siteId, workspaceId: req.workspace._id });
    }
    if (!site && snap.gscPropertyId) {
      // Decision 2 identity: the normalised property id (scheme/host case).
      const wanted = gscService.normalizePropertyId(snap.gscPropertyId);
      const sites = await siteResolver.listGscSites(req.workspace._id);
      site = (sites || []).find((s) => gscService.normalizePropertyId(s.gscPropertyId) === wanted) || null;
    }
    if (!site && !snap.gscPropertyId && page) {
      const candidate = await siteResolver.resolveGscSite(req.workspace._id, { articleUrl: page });
      if (candidate && siteResolver.siteCoversUrl(candidate, page)) site = candidate;
    }
    if (!site || site.locked || !site.gscPropertyId) return res.json({ available: false });

    // Default to the short-lived cache; ?fresh=1 forces a live re-pull for an
    // explicit refresh.
    const fresh = req.query.fresh === '1';
    // D14: the start was read on the server over the 7 days before the start
    // (snap.windowStart set), so the current position is the LAST 7 DAYS:
    // same window length, and a real move shows at full size once the two
    // windows stop overlapping. A legacy snapshot holds a client-sent
    // average over its own range, so it is compared over that same range
    // (never a long average against 7 days, which showed false moves).
    const legacyWindow = !snap.windowStart;
    const MOVEMENT_WINDOW = legacyWindow ? gscService.normalizeDateRange(snap.dateRange) : STRIKING_WINDOW;
    const currentRange = gscService.parseDateRange(MOVEMENT_WINDOW);
    let currentPosition = null;
    try {
      currentPosition = await gscService.getKeywordPosition(
        req.workspace.organizationId, site.gscPropertyId, siteResolver.gscQueryForm(keyword), MOVEMENT_WINDOW,
        // W3: the regex (when the page parses) also matches the http/https,
        // www and trailing-slash forms of a hand-typed target page.
        { fresh, page, pageRegex: page ? siteResolver.pageRegexForUrl(page) : '' },
      );
    } catch (e) {
      if (e.code === 'GSC_NOT_CONNECTED') return res.json({ available: false, reason: 'gsc_disconnected' });
      const mapped = siteResolver.gscErrorResponse(e);
      if (mapped) return res.json({ available: false, reason: mapped.body.code });
      throw e;
    }

    const snapshotAt = snap.snapshotAt ? new Date(snap.snapshotAt) : null;
    res.json({
      available: true,
      keyword,
      positionAtStart: snap.positionAtStart,
      currentPosition,
      // Positive delta = improved (lower position is better).
      delta: currentPosition != null ? +(snap.positionAtStart - currentPosition).toFixed(1) : null,
      snapshotAt: snap.snapshotAt,
      currentWindow: MOVEMENT_WINDOW,
      currentRange: { startDate: currentRange.startDate, endDate: currentRange.endDate },
      ...(snap.windowStart ? { startRange: { startDate: snap.windowStart, endDate: snap.windowEnd } } : {}),
      ...(legacyWindow ? { legacyWindow: true } : {}),
      // True while the current window still starts before the start day.
      // The window ends at Pacific today minus GSC's 3-day lag, so this
      // stays true until about day 10, not day 7.
      early: !!snapshotAt && !Number.isNaN(snapshotAt.getTime())
        && currentRange.startDate < pacificDate(snapshotAt),
    });
  } catch (err) {
    console.error('getMovement error:', err.message);
    res.status(500).json({ error: 'Failed to compute movement' });
  }
};

module.exports = { listContents, getContent, getAvailableLinks, getMovement, createContent, updateContent, deleteContent, setFavorite, addComment, updateComment, deleteComment, addReply, runAudit, runWritingQualityAudit,
  // Exported for test coverage (cost-ledger usage capture). Not part of the runtime API surface.
  streamAudit };

// Exported for test coverage (QA R5 B119: the audit's text and word count).
module.exports.blocksToText = blocksToText;
module.exports.auditWordCount = auditWordCount;
module.exports.keepBeforeLargeDeletion = keepBeforeLargeDeletion;
// The client shape of a document, for the 409 an AI run answers when its
// editor is behind the stored copy (aiController.answerStaleRunBase).
module.exports.toClientContent = toClientContent;
// AI Search re-trace B12: the mark-done snapshot rule, so
// tests/contentTier2Writes.test.js tests the real sanitiser (it re-implemented
// an old one).
module.exports.citabilitySnapshotFrom = citabilitySnapshotFrom;
