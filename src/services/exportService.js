/**
 * Data export service (Phase 18B) — serialise a workspace or an entire org into a
 * downloadable tar.gz. Serves three needs: agency offboarding, client
 * offboarding, and GDPR data portability.
 *
 * Layout (per-workspace):
 *   manifest.json                          — workspace meta + counts + timestamp
 *   content/<num>-<slug>.md | .html | .json
 *   ai-tracker/<name>-<id>/{tracker,prompts,scans}.json
 *   reports/<period>.json
 *   report-designs/<name>-<id>.json      — Report Builder layouts
 *   client-dashboards/<name>-<id>.json   — Client Dashboard pages, each with its
 *                                            link's settings (no address, no password)
 *   monthly-email.json                   — monthly report email schedule, sends, unsubscribes
 *   keyword-research.json
 *   brand-voices.json
 *   ai-visits/sites.json, ai-visits/days.json (days-2.json, ...)
 *                                          — AI Visits tracked websites (no keys)
 *                                            and their daily rollups
 *
 * Per-org wraps each workspace under workspaces/<name>-<id>/… and adds org-level
 * files (organization.json, agency-plans.json, client-subscriptions.json,
 * brand-config.json, report-templates/<name>-<id>.json, ai-audits/page.json,
 * ai-audits/leads.json, ai-audits/audits.json (audits-2.json, ...): no links,
 * tokens or webhook secret).
 *
 * Content is emitted three ways: Markdown (blocksToMarkdown), a standalone HTML
 * document, and the raw JSON (lossless).
 *
 * wl-fix:
 *  - LIFE-7: streamWorkspaceArchive / streamOrgArchive write entries one by one
 *    into a streaming gzip (utils/tarStream) read from Mongo cursors, so an
 *    export never holds the archive in memory or blocks the event loop.
 *    Tracker scans are split into parts of SCAN_PART_SIZE (scans.json,
 *    scans-2.json, ...). exportWorkspaceArchive / exportOrgArchive (buffer)
 *    remain for small callers and tests.
 *  - LIFE-14: also exports avatars, tracker competitors, sites, a sitemap
 *    summary, and (org export only, owner or full admin) members, invites,
 *    tenant email templates and domains. Uploaded images (B2) are bundled
 *    under media/ with the article links rewritten to them, capped per file
 *    and per archive; anything not bundled is listed in the manifest.
 *  - LIFE-3: the ORG export (owner or full admin only) includes locked
 *    content bodies (opts.includeLocked): the paywall guards reading in the
 *    app, not handing an agency its own data on the way out. The workspace
 *    export (any reader) still withholds them.
 *  - RBR-14: the manifest is vendor neutral ('Data export').
 */

const Content = require('../models/Content');
const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTrackerScan = require('../models/AiTrackerScan');
const AiThread = require('../models/AiThread');
const AiThreadMessage = require('../models/AiThreadMessage');
const ReportSnapshot = require('../models/ReportSnapshot');
const ReportDesign = require('../models/ReportDesign');
const ClientDashboard = require('../models/ClientDashboard');
const DashboardShare = require('../models/DashboardShare');
const dashboardMailSettings = require('./dashboards/mail/settings');
const KeywordResearchHistory = require('../models/KeywordResearchHistory');
const AiSearchClusterRun = require('../models/AiSearchClusterRun');
const BrandVoice = require('../models/BrandVoice');
const Workspace = require('../models/Workspace');
const Organization = require('../models/Organization');
const AgencyPlan = require('../models/AgencyPlan');
const ClientSubscription = require('../models/ClientSubscription');
const OrgReportTemplate = require('../models/OrgReportTemplate');
const Avatar = require('../models/Avatar');
const proVoices = require('../config/proVoices');
const AiTrackerCompetitor = require('../models/AiTrackerCompetitor');
const Site = require('../models/Site');
const Sitemap = require('../models/Sitemap');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Invite = require('../models/Invite');
const TriggerableEmailTemplate = require('../models/TriggerableEmailTemplate');
const Domain = require('../models/Domain');
const User = require('../models/User');
const AiVisitSite = require('../models/AiVisitSite');
const AiVisitDay = require('../models/AiVisitDay');
const VisibilityAuditPage = require('../models/VisibilityAuditPage');
const VisibilityAudit = require('../models/VisibilityAudit');
const VisibilityAuditLead = require('../models/VisibilityAuditLead');

const { blocksToMarkdown } = require('./blocksToMarkdown');
const brandService = require('./brandService');
const { createTarGz } = require('../utils/tar');
const { createTarGzWriter } = require('../utils/tarStream');
const imageStorage = require('./imageStorage');
const { safeHref } = require('../utils/sanitizeBlockHtml');
const { cellInlineHtml } = require('./tableCellInline');
const { toClientThreadMessage, presentThreadRows } = require('./threadService');
const { foldLatin, LATIN_EXTRA } = require('./contextFs/slug');
const { canonicalUrlOf, contentJsonLd } = require('./exportJsonLd');
const reportEmailService = require('./reportEmailService');

// ─── helpers ────────────────────────────────────────────────────────

/** File-name-safe slug: ascii, hyphen-separated, capped short so composed tar
 *  paths (org-export prefix + content/tracker segment) stay well within the
 *  ustar 255-byte name+prefix budget. QA R10: an apostrophe joins the word
 *  ("CRM's" -> "crms") and accented Latin letters fold ("ü" -> "u"), with the
 *  same fold as the context-file slugs. */
function slugify(s, max = 40) {
  return foldLatin(s)
    .toLowerCase()
    .replace(/[ßæœøđðłþ]/g, (c) => LATIN_EXTRA[c])
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max) || 'untitled';
}

function json(value) {
  return JSON.stringify(value, null, 2);
}

const GENERATED_BY = 'Data export'; // RBR-14: vendor neutral
const SCAN_PART_SIZE = 200; // tracker scans per file (LIFE-7: bounded entries)
const MEDIA_MAX_FILE = 5 * 1024 * 1024; // per image
const MEDIA_MAX_TOTAL = 500 * 1024 * 1024; // per archive
const AI_VISIT_DAY_PART_SIZE = 1000; // AI Visits day rows per file
// AI Visits sites leave the server without any key material: no server key
// hash or sealed copy, no hint, no public key, no pending check nonce.
const AI_VISIT_SITE_EXPORT_SELECT = '-secretHash -secretSealed -secretHint -publicKey -check.nonce';
// AI Audits: what the agency typed, its leads and the finished reports. Named
// fields only: no link token or hash, no job or billing internals, no webhook.
const AUDIT_PAGE_EXPORT_SELECT = 'slug live headline subheadline buttonText askPhone askName defaultService defaultArea defaultCountryCode revealMode bookingUrl bookingLabel replyToEmail services offer legalName privacyUrl postalAddress publicDailyCap funnel createdAt updatedAt';
const AUDIT_LEAD_EXPORT_SELECT = '-organizationId -createdBy -convertedBy -events.userId -__v';
const AUDIT_EXPORT_SELECT = 'leadId source input questions engines site result edits status revokedAt revokedBy startedAt finishedAt createdAt';
const AUDIT_PART_SIZE = 200; // reports per file

/** Iterate a query's documents: a Mongo cursor when available (bounded
 *  memory), else the resolved array (tests stub queries with plain values). */
async function _each(query, fn) {
  const q = query && typeof query.lean === 'function' ? query.lean() : query;
  if (q && typeof q.cursor === 'function') {
    const cursor = q.cursor();
    for await (const doc of cursor) await fn(doc);
    return;
  }
  const docs = (await q) || [];
  for (const doc of docs) await fn(doc);
}

/** Read an optional (LIFE-14) collection. A failed read never fails the
 *  export: the collection is listed under readErrors in the manifest. */
async function _optional(label, readErrors, fn) {
  try {
    return (await fn()) || [];
  } catch (err) {
    console.error(`[export] ${label} not exported:`, err.message);
    readErrors.push(label);
    return [];
  }
}

/**
 * LIFE-14: bundle one uploaded image into the archive and return the block
 * pointing at the bundled copy (or the block unchanged when it is not an
 * uploaded image of this workspace, or could not be bundled). Callers await
 * it one block at a time (R2-1: the tar writer is not re-entrant).
 */
async function _bundleImageBlock(b, { p, workspaceId, media, emit }) {
  if (b.type !== 'img' || !b.src) return b;
  const key = _mediaKey(b.src, workspaceId);
  if (!key) return b;
  const archived = `${p}media/${key}`;
  if (!media.seen.has(archived)) {
    if (media.bytes >= MEDIA_MAX_TOTAL) { media.skipped.push({ key, reason: 'archive_media_cap' }); return b; }
    let buf;
    try {
      buf = await imageStorage.getObjectBuffer(key, MEDIA_MAX_FILE);
    } catch (err) {
      media.skipped.push({ key, reason: err.message === 'object too large' ? 'file_too_large' : 'unavailable' });
      return b;
    }
    if (media.bytes + buf.length > MEDIA_MAX_TOTAL) { media.skipped.push({ key, reason: 'archive_media_cap' }); return b; }
    media.seen.add(archived);
    media.bytes += buf.length;
    media.files++;
    // A write failure means the archive stream itself broke: let it abort
    // the export instead of reporting the image as unavailable.
    await emit(archived, buf);
  }
  return { ...b, src: `../media/${key}` };
}

/** B2 keys of uploaded images in this workspace's articles. */
function _mediaKey(src, workspaceId) {
  if (!imageStorage.isB2Path(src)) return null;
  const key = imageStorage.extractKey(src);
  if (!imageStorage.isServableImageKey(key)) return null;
  return key.startsWith(`images/${workspaceId}/`) ? key : null;
}

function escapeHtml(s = '') {
  // Quotes too (QA B82): this is used inside attribute values, where an
  // unescaped " lets an image alt or a URL close the attribute.
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── blocks → standalone HTML document ──
// block.text already holds inline HTML (produced by the editor / markdownToBlocks),
// so text-bearing blocks are wrapped, not escaped. Plain-text fields (code, table
// cells) ARE escaped.

function renderBlockHtml(b, opts = {}) {
  const t = b.text || '';
  switch (b.type) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
      return `<${b.type}>${t}</${b.type}>`;
    case 'p': return `<p>${t}</p>`;
    case 'quote': return `<blockquote>${t}</blockquote>`;
    case 'divider': return '<hr>';
    case 'img':
      // width/height let the browser reserve the box before the image loads
      // (no layout shift), matching the editor's own HTML export.
      // QA R11: every image loads lazily except a hero in the intro
      // (heroImageIndex), which loads at once with fetchpriority="high".
      return b.src
        ? `<figure><img src="${escapeHtml(b.src)}" alt="${escapeHtml(b.alt || '')}"${
            b.intrinsicWidth && b.intrinsicHeight ? ` width="${b.intrinsicWidth}" height="${b.intrinsicHeight}"` : ''
          }${opts.hero ? ' fetchpriority="high"' : ' loading="lazy"'} decoding="async"></figure>`
        : '';
    case 'code': {
      const code = escapeHtml(b.codeData?.code || t);
      const lang = b.codeData?.language ? ` class="language-${escapeHtml(b.codeData.language)}"` : '';
      return `<pre><code${lang}>${code}</code></pre>`;
    }
    case 'cta':
      // QA B82: same scheme rule as the save path; an unsafe url is no link.
      return b.ctaData?.url && safeHref(b.ctaData.url)
        ? `<p><a href="${escapeHtml(b.ctaData.url)}">${escapeHtml(b.ctaData.buttonText || 'Learn more')}</a></p>`
        : '';
    case 'faq':
      return '<dl>' + (b.faqItems || []).map((f) =>
        `<dt>${escapeHtml(f.question || '')}</dt><dd>${escapeHtml(f.answer || '')}</dd>`).join('') + '</dl>';
    case 'table': {
      // tableData stores `headers` and `rows` as SEPARATE fields (rows does NOT
      // include the header) — mirror blocksToMarkdown. Guard non-array rows.
      const headers = Array.isArray(b.tableData?.headers) ? b.tableData.headers : [];
      const rows = Array.isArray(b.tableData?.rows) ? b.tableData.rows : [];
      if (!headers.length && !rows.length) return '';
      // Caption and per-column alignment are real markup, so the archive
      // export carries them too — matching the editor's own HTML export.
      const aligns = Array.isArray(b.tableData?.columnAligns) ? b.tableData.columnAligns : [];
      const alignAttr = (i) =>
        aligns[i] && aligns[i] !== 'left' ? ` style="text-align:${escapeHtml(aligns[i])}"` : '';
      const cap = b.tableData?.caption ? `<caption>${escapeHtml(b.tableData.caption)}</caption>` : '';
      // QA R10 C3: a cell is text read as a small markdown subset (bold,
      // italic, code, links with a checked URL); everything else is escaped.
      // Same renderer as the editor's HTML export (tableCellInline).
      const th = headers.length
        ? `<thead><tr>${headers.map((c, i) => `<th${alignAttr(i)}>${cellInlineHtml(c)}</th>`).join('')}</tr></thead>`
        : '';
      const tb = rows
        .map((r) => `<tr>${(Array.isArray(r) ? r : []).map((c, i) => `<td${alignAttr(i)}>${cellInlineHtml(c)}</td>`).join('')}</tr>`)
        .join('');
      return `<table>${cap}${th}<tbody>${tb}</tbody></table>`;
    }
    case 'toggle':
      return `<details><summary>${t}</summary></details>`;
    case 'embed':
      return b.src ? `<p><a href="${escapeHtml(b.src)}">${escapeHtml(b.src)}</a></p>` : '';
    case 'toc': return ''; // navigational; regenerated on import
    default: return t ? `<p>${t}</p>` : '';
  }
}

// QA R11: R10 loaded the first image at once and every other lazily, so a
// one-image article had no loading="lazy" even when its image sat halfway
// down. Only a hero loads at once now: the first image, when it sits in the
// intro (before any section heading, with only the title and at most
// HERO_MAX_WORDS words of intro text above it). Twin of the editor's
// components/editor/exportImageLoading.ts; the shared fixture
// tests/fixtures/exportStructure/export-structure-r11.json pins both.
const HERO_MAX_WORDS = 100;
const INTRO_TYPES = new Set(['h1', 'p', 'quote', 'li', 'ol']);
const wordsIn = (html) => String(html || '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean).length;

/** The index of the hero image in `blocks`, or -1. The title adds no words. */
function heroImageIndex(blocks) {
  let words = 0;
  for (let i = 0; i < (blocks || []).length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.type === 'img') {
      if (String(b.src || '').trim()) return i;
      continue; // an image with no address is not published
    }
    if (!INTRO_TYPES.has(b.type)) return -1;
    if (b.type !== 'h1') {
      words += wordsIn(b.text);
      if (words > HERO_MAX_WORDS) return -1;
    }
  }
  return -1;
}

function renderBlocksHtml(blocks = []) {
  blocks = (blocks || []).filter(Boolean); // tolerate null slots persisted in blocks[]
  const out = [];
  let i = 0;
  const hero = heroImageIndex(blocks);
  while (i < blocks.length) {
    const type = blocks[i].type;
    if (type === 'li' || type === 'ol') {
      const tag = type === 'ol' ? 'ol' : 'ul';
      // QA B26: a checklist is its own list (never merged with bullets), as
      // GitHub-style task list items with a disabled checkbox.
      const isTask = (b) => b.type === 'li' && typeof b.checked === 'boolean';
      const task = isTask(blocks[i]);
      const items = [];
      while (i < blocks.length && blocks[i].type === type && isTask(blocks[i]) === task) {
        const b = blocks[i];
        items.push(task
          ? `  <li class="task-list-item"><input type="checkbox" disabled${b.checked ? ' checked' : ''}> ${b.text || ''}</li>`
          : `  <li>${b.text || ''}</li>`);
        i++;
      }
      out.push(task ? `<ul class="contains-task-list">\n${items.join('\n')}\n</ul>` : `<${tag}>\n${items.join('\n')}\n</${tag}>`);
    } else {
      out.push(renderBlockHtml(blocks[i], { hero: i === hero }));
      i++;
    }
  }
  return out.join('\n');
}

function contentToHtmlDoc(content, blocks = content.blocks) {
  const list = (blocks || []).filter(Boolean);
  const title = escapeHtml(content.title || 'Untitled');
  // QA R12: <title> is the SEO meta title when one is set, else the article
  // title. The fallback <h1> and the JSON-LD headline stay on the article title.
  const headTitle = String(content.metaTitle || '').trim() ? escapeHtml(String(content.metaTitle).trim()) : title;
  // QA R10: a canonical only when the article's real address is known, and
  // schema.org Article (+ FAQPage) JSON-LD, like the editor's HTML export.
  const canonicalUrl = canonicalUrlOf(content);
  const canonicalTag = canonicalUrl ? `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">\n` : '';
  const jsonLd = contentJsonLd(content, list, canonicalUrl);
  // QA R11: the article's own H1 block is its title on the page; a second
  // <h1> from content.title only when the article has none.
  const titleH1 = list.some((b) => b.type === 'h1') ? '' : `<h1>${title}</h1>\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${headTitle}</title>
${canonicalTag}${jsonLd ? `${jsonLd}\n` : ''}</head>
<body>
${titleH1}${renderBlocksHtml(list)}
</body>
</html>
`;
}

// ─── per-workspace serialisation ────────────────────────────────────

/** QA B43: thread fields safe to hand to any reader of the export. */
function exportThreadSummary(t) {
  return {
    id: String(t._id),
    contentId: t.contentId != null ? String(t.contentId) : null,
    title: t.title || '',
    status: t.status,
    messageCount: t.messageCount || 0,
    createdAt: t.createdAt,
    lastMessageAt: t.lastMessageAt,
  };
}

/**
 * Emit one workspace's tar entries through `emit(name, data)` (awaited, so a
 * streaming writer can apply backpressure). `prefix` (e.g.
 * 'workspaces/acme-<id>/') namespaces entries inside an org-level export.
 * opts: { viewerUserId, orgExport, includeLocked, bundleMedia, media }.
 */
async function emitWorkspace(workspaceId, prefix, opts, emit) {
  const p = prefix || '';

  const workspace = await Workspace.findById(workspaceId)
    .select('workspaceNumber name organizationId color createdAt proVoice')
    .lean();
  if (!workspace) return false;

  const readErrors = [];
  // Media budget is shared across the whole archive.
  const media = opts.media || { bytes: 0, files: 0, skipped: [], seen: new Set() };
  const bundle = opts.bundleMedia === true && imageStorage.isEnabled();

  // ── content ──
  // B4: locked content BODIES (paid-created, then downgraded to free) stay
  // out of the workspace export, which any reader can pull: the same
  // invariant contentController.getContent enforces on read. LIFE-3: the org
  // export (owner or full admin) includes them (opts.includeLocked), flagged.
  // -favoritedBy: the per-user star list is internal state, and the .json entry
  // below dumps the whole document; without this the export bundle would carry
  // member ObjectIds. Same invariant contentController enforces on every read.
  const contentFilter = opts.includeLocked ? { workspaceId } : { workspaceId, locked: { $ne: true } };
  const contents = []; // light index (no bodies) for threads + counts
  let lockedIncluded = 0;
  await _each(Content.find(contentFilter).select('-favoritedBy'), async (c) => {
    // Filter null slots: blocksToMarkdown/renderBlocksHtml deref block fields and
    // Mongoose can persist a null element in a DocumentArray.
    let blocks = (Array.isArray(c.blocks) ? c.blocks : []).filter(Boolean);
    const base = `${p}content/${c.contentNumber}-${slugify(c.title || c.slug)}`;
    if (c.locked) lockedIncluded++;
    // LIFE-14: bundle uploaded images and point the article at the copy.
    // R2-1: strictly one image at a time. The streaming tar writer is not
    // re-entrant (header, body and padding are separate awaited writes), so
    // two concurrent emits interleave and corrupt every later entry. The
    // sequential loop also makes the seen check and the media budget exact.
    if (bundle) {
      const rewritten = [];
      for (const b of blocks) {
        rewritten.push(await _bundleImageBlock(b, { p, workspaceId, media, emit }));
      }
      blocks = rewritten;
    }
    await emit(`${base}.md`, `# ${c.title || 'Untitled'}\n\n${blocksToMarkdown(blocks, { audience: 'export' })}`);
    await emit(`${base}.html`, contentToHtmlDoc(c, blocks));
    await emit(`${base}.json`, json(c));
    contents.push({ _id: c._id, contentNumber: c.contentNumber, title: c.title, slug: c.slug });
  });

  // ── AI Tracker history (tracker + its prompts + competitors + scans) ──
  const trackers = await AiTracker.find({ workspaceId }).lean();
  for (const tr of trackers) {
    const dir = `${p}ai-tracker/${slugify(tr.name)}-${tr._id}`;
    const [prompts, competitors] = await Promise.all([
      AiTrackerPrompt.find({ trackerId: tr._id }).lean(),
      _optional('ai-tracker competitors', readErrors, () => AiTrackerCompetitor.find({ trackerId: tr._id }).lean()),
    ]);
    await emit(`${dir}/tracker.json`, json(tr));
    await emit(`${dir}/prompts.json`, json(prompts));
    if (competitors.length) await emit(`${dir}/competitors.json`, json(competitors));
    // Scans can be very large (every answer of every run): parts of
    // SCAN_PART_SIZE, read from a cursor. The first part keeps the old name.
    let part = [];
    let partNo = 1;
    let scanCount = 0;
    const flush = async () => {
      await emit(`${dir}/${partNo === 1 ? 'scans' : `scans-${partNo}`}.json`, json(part));
      partNo++;
      part = [];
    };
    await _each(AiTrackerScan.find({ trackerId: tr._id }).sort({ startedAt: 1 }), async (scan) => {
      part.push(scan);
      scanCount++;
      if (part.length >= SCAN_PART_SIZE) await flush();
    });
    if (part.length || scanCount === 0) await flush();
  }

  // ── AI conversation threads (Threads P5: GDPR portability, prompts are
  // user personal data). Grouped per content, children fetched per thread.
  // P5 review: conversations for LOCKED contents export too: the thread is
  // the user's own typed prompts + replies (Art. 20 "data provided by the
  // data subject"), not the paid deliverable, and it never contains the
  // locked body. Only the content body stays excluded; locked dirs are
  // suffixed so the omitted body is legible in the archive.
  const lockedContents = opts.includeLocked
    ? []
    : await Content.find({ workspaceId, locked: true }).select('_id contentNumber title slug').lean();
  const threadContents = contents.concat(lockedContents.map((c) => ({ ...c, _locked: true })));
  const contentIds = threadContents.map((c) => c._id);
  const threads = contentIds.length ? await AiThread.find({ contentId: { $in: contentIds } }).lean() : [];
  for (const t of threads) {
    if (!t.messageCount) continue; // empty artifacts: nothing to port
    const rows = await AiThreadMessage.find({ threadId: t._id }).sort({ seq: 1 }).lean();
    const c = threadContents.find((x) => String(x._id) === String(t.contentId));
    const cDir = c ? `${c.contentNumber}-${slugify(c.title || c.slug)}${c._locked ? '-locked' : ''}` : String(t.contentId);
    // QA B43: the export is readable by any workspace member with read access,
    // so it gets the same client shape as GET /ai/thread: typed prompts and
    // replies (the portable personal data), never the engineered command
    // prompt, model, token counts or other members' userIds.
    // QA B108: rows as the history shows them (presentThreadRows), but every
    // stored row stays: a legacy inline-edit prompt is labelled, not dropped
    // (p9 review S4, data portability).
    const messages = presentThreadRows(rows, { keepLegacyInline: true }).map((m) => toClientThreadMessage(m, opts.viewerUserId || null));
    await emit(`${p}conversations/${cDir}/${t._id}.json`, json({ thread: exportThreadSummary(t), messages }));
  }

  // ── reports ──
  let reportCount = 0;
  await _each(ReportSnapshot.find({ workspaceId }), async (r) => {
    reportCount++;
    await emit(`${p}reports/${r.period || r._id}.json`, json(r));
  });

  // ── report designs (Report Builder layouts) ──
  const reportDesigns = await ReportDesign.find({ workspaceId }).lean();
  for (const d of reportDesigns) {
    await emit(`${p}report-designs/${slugify(d.name)}-${d._id}.json`, json(d));
  }

  // ── client dashboards. The link's address opens the page without an account
  // and its password is a secret, so only its settings and counters go along.
  const [dashboards, dashboardShares, dashboardMail] = await Promise.all([
    _optional('client dashboards', readErrors, () =>
      ClientDashboard.find({ workspaceId, deletedAt: null }).select('-deletedAt -purgeAt -deletedShareIds -lastSave -__v').lean()),
    _optional('client dashboard links', readErrors, () =>
      DashboardShare.find({ workspaceId }).select('-tokenHash -tokenEnc -passwordHash -__v').lean()),
    // Outside addresses as in monthly-email.json below.
    _optional('client dashboard emails', readErrors, () =>
      dashboardMailSettings.exportMail(workspaceId, { fullEmails: opts.orgExport === true })),
  ]);
  for (const d of dashboards) {
    await emit(`${p}client-dashboards/${slugify(d.name)}-${d._id}.json`, json({
      ...d,
      links: dashboardShares.filter((s) => String(s.dashboardId) === String(d._id)),
      email: dashboardMail[String(d._id)] || null,
    }));
  }

  // ── monthly report email (Report Builder v2): schedule, sends, unsubscribes.
  // Outside addresses are masked except in the org export (owner/full admin).
  const monthlyEmail = await reportEmailService.exportMonthlyEmail(workspaceId, { fullEmails: opts.orgExport === true });
  if (monthlyEmail) {
    await emit(`${p}monthly-email.json`, json(monthlyEmail));
  }

  // ── keyword research history ──
  const keywords = await KeywordResearchHistory.find({ workspaceId }).sort({ searchedAt: 1 }).lean();
  if (keywords.length) {
    await emit(`${p}keyword-research.json`, json(keywords));
  }

  // ── AI Search Clusters runs (kc/SPEC.md D4), without the run fencing
  // token and the credit ledger ids.
  const clusterRuns = await _optional('ai search clusters', readErrors, () =>
    AiSearchClusterRun.find({ workspaceId }).select('-runToken -creditTxId -__v').sort({ createdAt: 1 }).lean());
  if (clusterRuns.length) {
    await emit(`${p}search-clusters.json`, json(clusterRuns));
  }

  // ── brand voices + writer personas (NOTE: scoped by `workspace`, not `workspaceId`) ──
  const [brandVoices, avatars] = await Promise.all([
    BrandVoice.find({ workspace: workspaceId }).lean(),
    _optional('avatars', readErrors, () => Avatar.find({ workspace: workspaceId }).lean()),
  ]);
  if (brandVoices.length) await emit(`${p}brand-voices.json`, json(brandVoices));
  if (avatars.length) await emit(`${p}avatars.json`, json(avatars));

  // ── sites (Search Console properties) and a sitemap summary ──
  const [sites, sitemaps] = await Promise.all([
    _optional('sites', readErrors, () => Site.find({ workspaceId }).lean()),
    _optional('sitemaps', readErrors, () => Sitemap.find({ workspaceId }).select('-pages -urls').lean()),
  ]);
  if (sites.length) await emit(`${p}sites.json`, json(sites));
  if (sitemaps.length) await emit(`${p}sitemaps.json`, json(sitemaps));

  // ── AI Visits (aiv/SPEC.md D13): tracked websites WITHOUT their keys, and
  // the daily rollups (bot and referral counts; no IP address is ever stored).
  // Days are read from a cursor in parts of AI_VISIT_DAY_PART_SIZE.
  const aiVisitSites = await _optional('ai visits sites', readErrors, () =>
    AiVisitSite.find({ workspaceId }).select(AI_VISIT_SITE_EXPORT_SELECT).lean());
  let aiVisitDayCount = 0;
  if (aiVisitSites.length) {
    await emit(`${p}ai-visits/sites.json`, json(aiVisitSites));
    let part = [];
    let partNo = 1;
    const flushDays = async () => {
      await emit(`${p}ai-visits/${partNo === 1 ? 'days' : `days-${partNo}`}.json`, json(part));
      partNo++;
      part = [];
    };
    try {
      await _each(AiVisitDay.find({ workspaceId }).sort({ siteId: 1, day: 1 }), async (d) => {
        part.push(d);
        aiVisitDayCount++;
        if (part.length >= AI_VISIT_DAY_PART_SIZE) await flushDays();
      });
      if (part.length) await flushDays();
    } catch (err) {
      console.error('[export] ai visits days not exported:', err.message);
      readErrors.push('ai visits days');
    }
  }

  // ── manifest ──
  const proVoice = workspace.proVoice ? proVoices.get(workspace.proVoice.slug) : null;
  await emit(`${p}manifest.json`, json({
    generatedBy: GENERATED_BY,
    exportedAt: new Date().toISOString(),
    workspace: { id: String(workspace._id), number: workspace.workspaceNumber, name: workspace.name },
    // Custom Voice (Dec 2026): a pro voice is no record of the workspace, so
    // brand-voices.json cannot hold the choice.
    ...(proVoice && { proVoice: { id: `pro:${proVoice.slug}`, name: proVoice.name, chosenAt: workspace.proVoice.chosenAt } }),
    counts: {
      content: contents.length,
      // P5 review: locked bodies are withheld by design in the workspace
      // export: say so instead of silently omitting them.
      lockedContentExcluded: lockedContents.length,
      lockedContentIncluded: lockedIncluded,
      aiTrackers: trackers.length,
      conversations: threads.filter((t) => t.messageCount).length,
      reports: reportCount,
      reportDesigns: reportDesigns.length,
      clientDashboards: dashboards.length,
      keywordSearches: keywords.length,
      brandVoices: brandVoices.length,
      avatars: avatars.length,
      sites: sites.length,
      sitemaps: sitemaps.length,
      aiVisitSites: aiVisitSites.length,
      aiVisitDays: aiVisitDayCount,
    },
    // LIFE-14: what is not inside the archive.
    notIncluded: [
      ...(bundle ? [] : ['Uploaded images (links point to the hosted copies)']),
      'Search Console history (re-imported from Google when the site is connected again)',
      'Sitemap crawl page lists (summary only)',
      ...(aiVisitSites.length ? ['AI Visits tracking keys and per page rows (daily totals only)'] : []),
    ],
    ...(readErrors.length && { readErrors }),
  }));
  return true;
}

/**
 * Return an array of { name, data } tar entries for one workspace (in memory;
 * for small workspaces and tests). Streaming callers use emitWorkspace.
 */
async function serializeWorkspace(workspaceId, prefix = '', opts = {}) {
  const entries = [];
  await emitWorkspace(workspaceId, prefix, opts, async (name, data) => { entries.push({ name, data }); });
  return entries;
}

// ─── per-org serialisation ──────────────────────────────────────────

/** Emit an org's tar entries (org files + every workspace) through `emit`. */
async function emitOrg(orgId, opts, emit) {
  const org = await Organization.findById(orgId)
    .select('name slug ownerId createdAt lifecycleStatus stripeConnectAccountId connectChargesEnabled')
    .lean();
  if (!org) return false;

  await emit('organization.json', json(org));

  const [plans, subs, brand, workspaces] = await Promise.all([
    AgencyPlan.find({ organizationId: orgId }).lean(),
    ClientSubscription.find({ organizationId: orgId }).lean(),
    brandService.getBrandForOrg(orgId).catch(() => null),
    Workspace.find({ organizationId: orgId }).select('_id name workspaceNumber').lean(),
  ]);

  if (plans.length) await emit('agency-plans.json', json(plans));
  if (subs.length) await emit('client-subscriptions.json', json(subs));
  if (brand?.config) await emit('brand-config.json', json(brand.config));

  // ── agency report templates (Report Builder, org-scoped layouts) ──
  const reportTemplates = await OrgReportTemplate.find({ organizationId: orgId }).lean();
  for (const t of reportTemplates) {
    await emit(`report-templates/${slugify(t.name)}-${t._id}.json`, json(t));
  }

  // ── LIFE-14: team, invites, tenant templates, domains (org export only:
  // owner or full admin; member lists carry other people's emails) ──
  const readErrors = [];
  const [orgMembers, wsMembers, invites, templates, domains] = await Promise.all([
    _optional('members', readErrors, () => OrgMember.find({ organizationId: orgId }).select('userId role accessScope status createdAt').lean()),
    workspaces.length
      ? _optional('workspace members', readErrors, () => WorkspaceMember.find({ workspaceId: { $in: workspaces.map((w) => w._id) } }).select('workspaceId userId email role status').lean())
      : [],
    _optional('invites', readErrors, () => Invite.find({ organizationId: orgId }).select('email role accessScope workspaceIds expiresAt createdAt').lean()),
    _optional('email templates', readErrors, () => TriggerableEmailTemplate.find({ organizationId: orgId }).lean()),
    _optional('domains', readErrors, () => Domain.find({ organizationId: orgId }).select('hostname status isPrimary createdAt verifiedAt').lean()),
  ]);
  const userIds = [...orgMembers, ...wsMembers].map((m) => m.userId).filter(Boolean);
  const users = userIds.length
    ? await _optional('member emails', readErrors, () => User.find({ _id: { $in: userIds } }).select('email profile.name').lean())
    : [];
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const person = (id) => {
    const u = userById.get(String(id));
    return u ? { email: u.email, name: u.profile?.name || '' } : { email: null, name: '' };
  };
  await emit('members.json', json({
    owner: org.ownerId ? String(org.ownerId) : null,
    organization: orgMembers.map((m) => ({ ...person(m.userId), role: m.role, accessScope: m.accessScope, status: m.status })),
    workspaces: wsMembers.map((m) => ({ workspaceId: String(m.workspaceId), email: m.email || person(m.userId).email, role: m.role, status: m.status })),
    invites: invites.map((i) => ({ email: i.email, role: i.role, accessScope: i.accessScope, workspaceIds: (i.workspaceIds || []).map(String), expiresAt: i.expiresAt })),
  }));
  if (templates.length) await emit('email-templates.json', json(templates));
  if (domains.length) await emit('domains.json', json(domains));

  // ── AI Audits (aud/SPEC.md): the page, the leads and their reports ──
  const [auditPages, auditLeads] = await Promise.all([
    _optional('ai audit page', readErrors, () => VisibilityAuditPage.find({ organizationId: orgId }).select(AUDIT_PAGE_EXPORT_SELECT).lean()),
    _optional('ai audit leads', readErrors, () => VisibilityAuditLead.find({ organizationId: orgId, deletedAt: null }).select(AUDIT_LEAD_EXPORT_SELECT).sort({ createdAt: 1 }).lean()),
  ]);
  if (auditPages.length) await emit('ai-audits/page.json', json(auditPages[0]));
  if (auditLeads.length) await emit('ai-audits/leads.json', json(auditLeads));
  let auditCount = 0;
  if (auditLeads.length) {
    let part = [];
    let partNo = 1;
    const flushAudits = async () => {
      await emit(`ai-audits/${partNo === 1 ? 'audits' : `audits-${partNo}`}.json`, json(part));
      partNo++;
      part = [];
    };
    try {
      await _each(VisibilityAudit.find({ organizationId: orgId, status: 'done' }).select(AUDIT_EXPORT_SELECT).sort({ createdAt: 1 }), async (a) => {
        part.push(a);
        auditCount++;
        if (part.length >= AUDIT_PART_SIZE) await flushAudits();
      });
    } catch (err) {
      console.error('[export] ai audits not exported in full:', err.message);
      readErrors.push('ai audits');
    }
    if (part.length) await flushAudits();
  }

  const media = opts.media || { bytes: 0, files: 0, skipped: [], seen: new Set() };
  for (const ws of workspaces) {
    const wsPrefix = `workspaces/${slugify(ws.name)}-${ws._id}/`;
    await emitWorkspace(ws._id, wsPrefix, { ...opts, orgExport: true, media }, emit);
  }

  await emit('manifest.json', json({
    generatedBy: GENERATED_BY,
    exportedAt: new Date().toISOString(),
    organization: { id: String(org._id), name: org.name, slug: org.slug },
    counts: {
      workspaces: workspaces.length,
      agencyPlans: plans.length,
      clientSubscriptions: subs.length,
      reportTemplates: reportTemplates.length,
      members: orgMembers.length,
      invites: invites.length,
      emailTemplates: templates.length,
      domains: domains.length,
      auditLeads: auditLeads.length,
      audits: auditCount,
      mediaFiles: media.files,
    },
    ...(media.skipped.length && { mediaNotIncluded: media.skipped.slice(0, 1000) }),
    ...(readErrors.length && { readErrors }),
  }));
  return true;
}

async function serializeOrg(orgId, opts = {}) {
  const entries = [];
  await emitOrg(orgId, opts, async (name, data) => { entries.push({ name, data }); });
  return entries;
}

// ─── archive builders ───────────────────────────────────────────────

async function workspaceArchiveName(workspaceId) {
  const ws = await Workspace.findById(workspaceId).select('name workspaceNumber').lean();
  return `workspace-${ws?.workspaceNumber || workspaceId}-${slugify(ws?.name)}.tar.gz`;
}

async function orgArchiveName(orgId) {
  const org = await Organization.findById(orgId).select('slug').lean();
  return `org-${slugify(org?.slug)}-export.tar.gz`;
}

async function exportWorkspaceArchive(workspaceId, opts = {}) {
  const filename = await workspaceArchiveName(workspaceId);
  const entries = await serializeWorkspace(workspaceId, '', opts);
  return { filename, buffer: createTarGz(entries) };
}

async function exportOrgArchive(orgId, opts = {}) {
  const filename = await orgArchiveName(orgId);
  const entries = await serializeOrg(orgId, opts);
  return { filename, buffer: createTarGz(entries) };
}

/** LIFE-7: stream a workspace archive into `out` (an HTTP response). */
async function streamWorkspaceArchive(workspaceId, out, opts = {}) {
  const writer = createTarGzWriter(out);
  try {
    await emitWorkspace(workspaceId, '', { bundleMedia: true, ...opts }, (name, data) => writer.add(name, data));
    return await writer.finish();
  } catch (err) {
    writer.abort(err);
    throw err;
  }
}

/** LIFE-7: stream an org archive into `out`. */
async function streamOrgArchive(orgId, out, opts = {}) {
  const writer = createTarGzWriter(out);
  try {
    await emitOrg(orgId, { bundleMedia: true, ...opts }, (name, data) => writer.add(name, data));
    return await writer.finish();
  } catch (err) {
    writer.abort(err);
    throw err;
  }
}

module.exports = {
  slugify,
  heroImageIndex,
  renderBlocksHtml,
  contentToHtmlDoc,
  serializeWorkspace,
  serializeOrg,
  emitWorkspace,
  emitOrg,
  exportWorkspaceArchive,
  exportOrgArchive,
  workspaceArchiveName,
  orgArchiveName,
  streamWorkspaceArchive,
  streamOrgArchive,
  GENERATED_BY,
  SCAN_PART_SIZE,
};
