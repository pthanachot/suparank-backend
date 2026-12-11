/**
 * Report Builder designs (feat/report-builder): the sanitizer and the CRUD
 * helpers behind /api/workspace/:workspaceNumber/report-designs.
 *
 * sanitizeDoc is an EXACT port of the frontend normalizeDoc
 * (suparank/components/report-builder/spec.ts). Both are driven by the same
 * widget spec: src/config/reportWidgetSpec.json is a byte-identical copy of
 * the frontend's widgetSpec.json. Same input, same output, rule for rule, so
 * a doc the editor normalized is stored exactly as sent. The rules are
 * lenient on purpose: a bad prop falls back to its default, an unknown widget
 * is dropped, nothing rejects the whole doc. They are deterministic (no
 * random ids). tests/fixtures/reportDesignParity.json pins the parity: the
 * frontend tests assert normalizeDoc(input) deep-equals the expected output
 * this file produced. When the two ever disagree, spec.ts is the source of
 * truth.
 *
 * Designs are layouts only. Rendering a design reads the workspace's
 * ReportSnapshot, never an AI model or a paid API, so every route here is
 * free (no credit gate).
 *
 * Errors carry err.status (+ err.code) like reportService; the controller
 * maps them to JSON.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const ReportDesign = require('../models/ReportDesign');
const OrgReportTemplate = require('../models/OrgReportTemplate');
const SPEC = require('../config/reportWidgetSpec.json');

const FORMATS = SPEC.formats;
const DEFAULT_FORMAT = SPEC.defaultFormat;
const LIMITS = SPEC.limits;
const DEFAULT_FONT = SPEC.defaultFont;
const WIDGET_SPECS = SPEC.widgets;
/**
 * The doc features the current editor keeps, as a level (the frontend's
 * EDITOR_SCHEMA, from the same spec file). 2 = the canvas upgrade.
 */
const EDITOR_SCHEMA = SPEC.editorSchema;

const COLOR_RE = new RegExp(SPEC.colorPattern);
const ID_RE = new RegExp(SPEC.limits.idPattern);
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

/** Starters a design can be cloned from (frontend TemplateKey). */
const TEMPLATE_KEYS = ['seo-monthly', 'ai-visibility', 'executive-summary', 'blank'];

function _hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// ─── Spec helpers (mirror spec.ts) ──────────────────────────────

function pageSize(format) {
  const f = _hasOwn(FORMATS, format) ? FORMATS[format] : FORMATS[DEFAULT_FORMAT];
  return { width: f.width, height: f.height };
}

function isWidgetType(t) {
  return typeof t === 'string' && _hasOwn(WIDGET_SPECS, t);
}

function isColorValue(v) {
  return typeof v === 'string' && COLOR_RE.test(v);
}

function isValidId(v) {
  return typeof v === 'string' && ID_RE.test(v);
}

function _enumValues(spec) {
  if (spec.valuesFrom === 'metrics') return SPEC.metrics;
  return spec.values || [];
}

// ─── Prop sanitizing ────────────────────────────────────────────

function _clampInt(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function sanitizeProp(spec, value) {
  switch (spec.kind) {
    case 'string':
    case 'text':
      return typeof value === 'string' ? value.slice(0, spec.max) : spec.default;
    case 'enum': {
      const values = _enumValues(spec);
      return typeof value === 'string' && values.includes(value) ? value : spec.default;
    }
    case 'bool':
      return typeof value === 'boolean' ? value : spec.default;
    case 'int':
      return typeof value === 'number' && Number.isFinite(value)
        ? _clampInt(Math.round(value), spec.min, spec.max)
        : spec.default;
    case 'color':
      return isColorValue(value) ? value : spec.default;
    case 'url': {
      if (typeof value !== 'string') return spec.default;
      const v = value.trim();
      if (v === '') return '';
      if (v.length > spec.max) return spec.default;
      return v.startsWith('https://') ? v : spec.default;
    }
    case 'enumArray': {
      if (!Array.isArray(value)) return [...spec.default];
      const values = _enumValues(spec);
      const seen = new Set();
      const out = [];
      for (const item of value) {
        if (typeof item === 'string' && values.includes(item) && !seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
      const capped = out.slice(0, spec.max);
      return capped.length < spec.min ? [...spec.default] : capped;
    }
    default:
      return undefined;
  }
}

function sanitizeProps(type, props) {
  const spec = WIDGET_SPECS[type];
  const src = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  const out = {};
  for (const [key, p] of Object.entries(spec.props)) {
    out[key] = sanitizeProp(p, src[key]);
  }
  return out;
}

// ─── Geometry ───────────────────────────────────────────────────

function _toInt(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback;
}

/** Clamp a block's box inside the page, honoring the type's minimum size. */
function clampBox(type, box, format) {
  const { width: W, height: H } = pageSize(format);
  const s = WIDGET_SPECS[type];
  const minW = Math.min(s.minW, W);
  const minH = Math.min(s.minH, H);
  const w = _clampInt(_toInt(box.w, s.defaultW), minW, W);
  const h = _clampInt(_toInt(box.h, s.defaultH), minH, H);
  const x = _clampInt(_toInt(box.x, 0), 0, W - w);
  const y = _clampInt(_toInt(box.y, 0), 0, H - h);
  return { x, y, w, h };
}

// ─── Doc normalizer ─────────────────────────────────────────────

function emptyPage(id = 'p1') {
  return { id, name: '', background: 'white', blocks: [] };
}

function emptyDoc(format = DEFAULT_FORMAT) {
  return { schemaVersion: 1, format, theme: { accent: null, font: DEFAULT_FONT }, pages: [emptyPage()] };
}

function _uniqueId(candidate, fallback, used) {
  let id = isValidId(candidate) && !used.has(candidate) ? candidate : fallback;
  let n = 2;
  while (used.has(id)) {
    id = `${fallback}_${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

function _normalizeTheme(theme) {
  const t = theme && typeof theme === 'object' ? theme : {};
  const accent = typeof t.accent === 'string' && HEX_RE.test(t.accent) ? t.accent.toUpperCase() : null;
  const font = typeof t.font === 'string' && SPEC.fonts.includes(t.font) ? t.font : DEFAULT_FONT;
  return { accent, font };
}

/**
 * A block's layer name (frontend normalizeBlockName): a string sliced to
 * blockNameMax, or null (key omitted) when it is not a string or the slice
 * is ''. Not trimmed, so sanitizing a stored name is idempotent.
 */
function sanitizeBlockName(v) {
  if (typeof v !== 'string') return null;
  const name = v.slice(0, LIMITS.blockNameMax);
  return name === '' ? null : name;
}

/**
 * Page ruler guides (frontend normalizeGuides, rule 7): entries that are
 * objects with axis 'x'|'y' and a finite number pos; pos rounded and clamped
 * to the page ([0, width] for x, [0, height] for y); exact duplicates (same
 * axis and pos) dropped, first wins; the first maxGuidesPerPage kept. []
 * when none survive (sanitizeDoc then omits the key).
 */
function sanitizeGuides(input, format) {
  if (!Array.isArray(input)) return [];
  const { width: W, height: H } = pageSize(format);
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (out.length >= LIMITS.maxGuidesPerPage) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const axis = raw.axis;
    if (axis !== 'x' && axis !== 'y') continue;
    if (typeof raw.pos !== 'number' || !Number.isFinite(raw.pos)) continue;
    const pos = _clampInt(Math.round(raw.pos), 0, axis === 'x' ? W : H);
    const key = `${axis}:${pos}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ axis, pos });
  }
  return out;
}

/**
 * Rule 6 (frontend dropLoneGroupIds): remove, in place, the groupId of every
 * block whose group has fewer than 2 members among `blocks` (one page).
 */
function _dropLoneGroupIds(blocks) {
  const counts = new Map();
  for (const b of blocks) {
    if (b.groupId !== undefined) counts.set(b.groupId, (counts.get(b.groupId) || 0) + 1);
  }
  for (const b of blocks) {
    if (b.groupId !== undefined && (counts.get(b.groupId) || 0) < 2) delete b.groupId;
  }
}

/**
 * Normalize any input into a valid ReportDoc. Rule for rule the frontend
 * normalizeDoc (spec.ts):
 *  1. non-object -> emptyDoc(); schemaVersion is always 1
 *  2. format must be a known key, else defaultFormat
 *  3. theme.accent: "#RRGGBB" (uppercased) or null; theme.font in fonts else defaultFont
 *  4. pages: first maxPages entries that are objects; page id valid and
 *     unique else "p<index+1>" (suffix _2, _3... on collision); name string
 *     sliced to pageNameMax else ""; background a color value else "white"
 *  5. blocks: objects with a known type, in order, until maxBlocksPerPage on
 *     the page or maxBlocksTotal overall; id valid and unique across the doc
 *     else "b<page+1>_<n>" where n = 1 + blocks already KEPT on this page
 *     (same suffix rule); box via clampBox (w, h, then x, y); locked only
 *     when === true (the key is omitted otherwise); props via sanitizeProps
 *     (unknown keys dropped, bad values -> defaults); hidden only when
 *     === true; name via sanitizeBlockName (omitted when ''); groupId only
 *     when isValidId. Key order: id, type, x, y, w, h, props, locked?,
 *     hidden?, name?, groupId?
 *  6. groups are page-scoped: once every block of the page is kept, a
 *     groupId held by fewer than 2 kept blocks of that page is removed
 *  7. page guides via sanitizeGuides, the key omitted when empty. Page key
 *     order: id, name, background, blocks, guides?
 *  8. zero pages -> one empty page "p1"
 */
function sanitizeDoc(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return emptyDoc();
  const src = input;
  const format =
    typeof src.format === 'string' && _hasOwn(FORMATS, src.format) ? src.format : DEFAULT_FORMAT;
  const theme = _normalizeTheme(src.theme);

  const rawPages = Array.isArray(src.pages) ? src.pages : [];
  const pageIds = new Set();
  const blockIds = new Set();
  let totalBlocks = 0;
  const pages = [];

  for (const rawPage of rawPages) {
    if (pages.length >= LIMITS.maxPages) break;
    if (!rawPage || typeof rawPage !== 'object' || Array.isArray(rawPage)) continue;
    const p = rawPage;
    const pageIndex = pages.length;
    const id = _uniqueId(p.id, `p${pageIndex + 1}`, pageIds);
    const name = typeof p.name === 'string' ? p.name.slice(0, LIMITS.pageNameMax) : '';
    const background = isColorValue(p.background) ? p.background : 'white';

    const blocks = [];
    const rawBlocks = Array.isArray(p.blocks) ? p.blocks : [];
    for (const rawBlock of rawBlocks) {
      if (blocks.length >= LIMITS.maxBlocksPerPage || totalBlocks >= LIMITS.maxBlocksTotal) break;
      if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
      const b = rawBlock;
      if (!isWidgetType(b.type)) continue;
      const type = b.type;
      const bid = _uniqueId(b.id, `b${pageIndex + 1}_${blocks.length + 1}`, blockIds);
      const box = clampBox(type, { x: b.x, y: b.y, w: b.w, h: b.h }, format);
      const block = { id: bid, type, ...box, props: sanitizeProps(type, b.props) };
      if (b.locked === true) block.locked = true;
      if (b.hidden === true) block.hidden = true;
      const blockName = sanitizeBlockName(b.name);
      if (blockName !== null) block.name = blockName;
      if (isValidId(b.groupId)) block.groupId = b.groupId;
      blocks.push(block);
      totalBlocks += 1;
    }
    _dropLoneGroupIds(blocks);
    const page = { id, name, background, blocks };
    const guides = sanitizeGuides(p.guides, format);
    if (guides.length > 0) page.guides = guides;
    pages.push(page);
  }

  if (pages.length === 0) pages.push(emptyPage('p1'));
  return { schemaVersion: 1, format, theme, pages };
}

/**
 * The logged-out view of a sanitized doc (public link and PDF): hidden
 * blocks are dropped, and every editor-only label is removed: block `name`
 * and `groupId`, page `guides`, and page names (blanked to '', the default,
 * so rendering does not change). Pages are an allowlist (id, name,
 * background, blocks). Returns a new doc; `doc` is not mutated.
 */
function publicDoc(doc) {
  return {
    ...doc,
    pages: doc.pages.map((p) => ({
      id: p.id,
      name: '',
      background: p.background,
      blocks: p.blocks.filter((b) => b.hidden !== true).map(_publicBlock),
    })),
  };
}

function _publicBlock(b) {
  const out = { ...b };
  delete out.name;
  delete out.groupId;
  return out;
}

/** JSON size check on a sanitized doc (the frontend runs the same check). */
function docTooLarge(doc) {
  return JSON.stringify(doc).length > LIMITS.maxDocBytes;
}

/**
 * sha1 of the doc's JSON, as stored. Agency templates keep it as docSig (a
 * doc write bumps docVersion only when it changes), and a linked design keeps
 * the signature of the doc written at its last sync (orgTemplateDocSig): the
 * design has local edits when its stored doc no longer hashes to it. Stored
 * docs are sanitizeDoc output (fixed key order, JSON-only values) and Mongo
 * keeps key order, so the same doc always hashes the same.
 */
function docSignature(doc) {
  return crypto.createHash('sha1').update(JSON.stringify(doc === undefined ? null : doc)).digest('hex');
}

/**
 * sha1 of what a client is shown: publicDoc of the sanitized doc (no hidden
 * blocks, no layer names, group ids, guides or page names), without `locked`
 * either (an editor-only flag). Edits no client can see (a ruler guide, a
 * layer name, a group, a lock, a page rename) keep it; anything that changes
 * a client's pages changes it. Re-sanitizing first makes it the same for a
 * doc stored before a spec change and the same layout saved after it. The
 * monthly email's approval binds to it, so editor-only edits do not send an
 * approved email back to review.
 */
function publicSignature(doc) {
  const pub = publicDoc(sanitizeDoc(doc));
  // publicDoc made fresh block objects: deleting here touches nothing else.
  for (const p of pub.pages) for (const b of p.blocks) delete b.locked;
  return docSignature(pub);
}

// ─── Canvas upgrade: outdated editors and pre-upgrade signatures ──

/**
 * Props the canvas upgrade (editor schema 2) appended to existing widgets,
 * in spec order; their defaults come from the spec. An editor from before
 * the upgrade sends these widgets without them (its normalizer writes only
 * the props it knows); a schema 2 editor always sends all of them.
 */
const CANVAS_PROPS = {
  shape: ['kind', 'stroke', 'strokeWidth', 'shadow'],
  divider: ['lineStyle', 'arrow'],
  text: ['weight'],
  image: ['opacity'],
};

function _canvasPropIsDefault(type, key, value) {
  return value === WIDGET_SPECS[type].props[key].default;
}

/**
 * True when a SANITIZED doc uses anything an editor from before the canvas
 * upgrade drops on its next save: a page guide; a hidden, named or grouped
 * block; an icon; text in the "xl" size; an appended prop away from its
 * default (an ellipse, a border or its color, a shadow, a dashed line, an
 * arrow, a text weight, a faded image).
 */
function usesCanvasFeatures(doc) {
  for (const p of doc.pages) {
    if (Array.isArray(p.guides) && p.guides.length > 0) return true;
    for (const b of p.blocks) {
      if (b.hidden === true || b.name !== undefined || b.groupId !== undefined) return true;
      if (b.type === 'icon') return true;
      if (b.type === 'text' && b.props.size === 'xl') return true;
      for (const key of CANVAS_PROPS[b.type] || []) {
        if (!_canvasPropIsDefault(b.type, key, b.props[key])) return true;
      }
    }
  }
  return false;
}

/**
 * True when a write's RAW doc shows it came from a schema 2 editor: it holds
 * shapes, dividers, texts or images, and every one of them carries all the
 * props the upgrade appended. False for an older editor, and also when the
 * doc has none of those widgets (it tells nothing then).
 */
function _sentByCanvasEditor(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pages)) return false;
  let seen = false;
  for (const p of raw.pages) {
    if (!p || typeof p !== 'object' || !Array.isArray(p.blocks)) continue;
    for (const b of p.blocks) {
      if (!b || typeof b !== 'object' || typeof b.type !== 'string' || !_hasOwn(CANVAS_PROPS, b.type)) continue;
      const props = b.props && typeof b.props === 'object' && !Array.isArray(b.props) ? b.props : null;
      if (!props || CANVAS_PROPS[b.type].some((k) => !_hasOwn(props, k))) return false;
      seen = true;
    }
  }
  return seen;
}

/**
 * True when the editor behind a doc write keeps the canvas features: the
 * body says `editorSchema` >= EDITOR_SCHEMA (the frontend sends it), or the
 * doc itself shows it (_sentByCanvasEditor). Such a write is never refused.
 */
function writerKeepsCanvas(rawDoc, editorSchema) {
  return (Number.isInteger(editorSchema) && editorSchema >= EDITOR_SCHEMA) || _sentByCanvasEditor(rawDoc);
}

/**
 * The guard against outdated editors (a tab opened before the canvas
 * upgrade deployed, or a rolled back frontend): true when the write must be
 * refused because it would drop canvas features the stored doc uses. Hidden
 * drafts would then reach the client's link and PDF, and icons, groups,
 * layer names, guides and new styles would be deleted, with no error.
 * Refused: a writer not known to keep them (writerKeepsCanvas) whose
 * sanitized doc uses no canvas feature while the stored doc uses one (an
 * older editor can produce none). A design or template without canvas
 * features stays writable by older editors.
 * `storedDoc` as read from the DB, `rawDoc` the body's doc, `cleanDoc` its
 * sanitizeDoc output.
 */
function isOutdatedEditorWrite(storedDoc, rawDoc, cleanDoc, editorSchema) {
  if (writerKeepsCanvas(rawDoc, editorSchema)) return false;
  return !usesCanvasFeatures(cleanDoc) && usesCanvasFeatures(sanitizeDoc(storedDoc));
}

/**
 * 409 for a refused outdated write, with the stored version like a
 * version_conflict. Editors from before the upgrade show their "changed in
 * another tab" banner with Reload for any 409, and Reload loads the current
 * editor. `noun`: "report" or "template".
 */
function editorOutdatedError(version, noun = 'report') {
  const err = _error(409, `This ${noun} was saved by a newer version of the editor. Reload the page to keep editing.`, 'editor_outdated');
  err.version = typeof version === 'number' ? version : 1;
  return err;
}

/**
 * A sanitized doc as the sanitizer wrote it before the canvas upgrade: the
 * props the upgrade appended are removed where they hold their defaults (a
 * new object; `doc` is not mutated). Everything else stays: a doc that uses
 * hidden blocks, names, groups, guides, icons or styled props can never
 * match a pre-upgrade signature, and should not.
 */
function preCanvasDoc(doc) {
  return {
    ...doc,
    pages: doc.pages.map((p) => ({
      ...p,
      blocks: p.blocks.map((b) => {
        const keys = CANVAS_PROPS[b.type];
        if (!keys) return b;
        const props = { ...b.props };
        for (const k of keys) if (_canvasPropIsDefault(b.type, k, props[k])) delete props[k];
        return { ...b, props };
      }),
    })),
  };
}

// ─── Serialization ──────────────────────────────────────────────

/**
 * Fields the Reports home needs; `doc.pages.id` is enough to count pages.
 * The agency-template link rides along (orgTemplateDocSig is only read when
 * listDesigns works out local edits for linked designs).
 */
const SUMMARY_PROJECTION =
  'name templateKey isDefault version createdAt updatedAt doc.format doc.pages.id orgTemplateId orgTemplateDocVersion';

/**
 * Format and page count of a stored doc WITHOUT sanitizing it (works on a
 * summary projection), with the same fallbacks sanitizeDoc applies.
 */
function docShape(rawDoc) {
  const raw = rawDoc && typeof rawDoc === 'object' && !Array.isArray(rawDoc) ? rawDoc : null;
  const format = raw && typeof raw.format === 'string' && _hasOwn(FORMATS, raw.format) ? raw.format : DEFAULT_FORMAT;
  const pages = raw && Array.isArray(raw.pages)
    ? raw.pages.filter((p) => p && typeof p === 'object' && !Array.isArray(p))
    : [];
  return { format, pageCount: Math.max(1, Math.min(pages.length, LIMITS.maxPages)) };
}

/**
 * True when a linked design's stored doc differs from the doc written at its
 * last template sync. A linked design without a signature counts as edited
 * (unknown), so "Update from template" always warns before replacing it.
 *
 * A design synced before the canvas upgrade keeps a signature of a doc
 * without the props the upgrade appended. Saved again (or duplicated) with
 * the same layout, its doc now holds those props at their defaults, so it is
 * also compared in its pre-upgrade form (preCanvasDoc): only a real edit
 * counts. A later spec change that appends props needs the same treatment.
 */
function hasLocalEdits(d) {
  if (!d || typeof d.orgTemplateDocSig !== 'string') return true;
  if (docSignature(d.doc) === d.orgTemplateDocSig) return false;
  return docSignature(preCanvasDoc(sanitizeDoc(d.doc))) !== d.orgTemplateDocSig;
}

/** The API `orgTemplate` link: { id, docVersion, localEdits? } or null. */
function _serializeLink(d, localEdits) {
  if (!d || !d.orgTemplateId) return null;
  const link = {
    id: String(d.orgTemplateId),
    docVersion: Number.isInteger(d.orgTemplateDocVersion) ? d.orgTemplateDocVersion : 1,
  };
  if (typeof localEdits === 'boolean') link.localEdits = localEdits;
  return link;
}

/**
 * API shape (frontend ReportDesignSummary / ReportDesign). The doc is
 * re-sanitized on the way out (idempotent), so a design saved under an older
 * widget spec still renders. Without the doc, format and pageCount come
 * from the summary projection with the same fallbacks sanitizeDoc applies.
 *
 * `orgTemplate` is the agency-template link or null. With the doc, its
 * localEdits is computed from the stored doc; a summary carries it only when
 * the caller passes `localEdits` (listDesigns does, for linked designs).
 */
function serializeDesign(d, { withDoc = false, localEdits } = {}) {
  const raw = d && d.doc && typeof d.doc === 'object' && !Array.isArray(d.doc) ? d.doc : null;
  let doc = null;
  let format;
  let pageCount;
  if (withDoc) {
    doc = sanitizeDoc(raw);
    format = doc.format;
    pageCount = doc.pages.length;
  } else {
    ({ format, pageCount } = docShape(raw));
  }
  const out = {
    id: String(d._id),
    name: typeof d.name === 'string' ? d.name : '',
    templateKey: typeof d.templateKey === 'string' ? d.templateKey : null,
    isDefault: d.isDefault === true,
    format,
    pageCount,
    version: typeof d.version === 'number' ? d.version : 1,
    createdAt: d.createdAt || null,
    updatedAt: d.updatedAt || null,
    orgTemplate: _serializeLink(d, withDoc && d.orgTemplateId ? hasLocalEdits(d) : localEdits),
  };
  if (withDoc) out.doc = doc;
  return out;
}

// ─── CRUD ───────────────────────────────────────────────────────

function _error(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function _isId(v) {
  return mongoose.isObjectIdOrHexString(v);
}

function _notFound() {
  return _error(404, 'Design not found');
}

/** Trimmed name of 1..nameMax characters, or null. */
function _cleanName(name) {
  if (typeof name !== 'string') return null;
  const n = name.trim();
  return n.length >= 1 && n.length <= LIMITS.nameMax ? n : null;
}

function _nameError() {
  return _error(400, `Name must be 1 to ${LIMITS.nameMax} characters`);
}

function _tooLargeError() {
  return _error(413, 'This design is too large to save', 'doc_too_large');
}

function _capError() {
  return _error(
    422,
    `You can keep up to ${LIMITS.maxDesignsPerWorkspace} designs per workspace. Delete one to add another.`,
    'design_limit'
  );
}

/** An agency template that is missing, deleted, or not in this org. */
function _templateGone() {
  return _error(404, 'This template was deleted.', 'template_gone');
}

/**
 * The agency template `templateId` of `organizationId` (lean, with its doc),
 * or 404 template_gone. The org is the LIVE Workspace.organizationId of the
 * request (never a design's denormalized organizationId), so a template of
 * another org is never reachable, and a personal workspace (no org) has none.
 */
async function loadOrgTemplate(organizationId, templateId) {
  if (!organizationId || !_isId(organizationId) || !_isId(templateId)) throw _templateGone();
  const t = await OrgReportTemplate.findOne({ _id: templateId, organizationId }).lean();
  if (!t) throw _templateGone();
  return t;
}

/** The three link fields of a design synced to `template` with `doc`. */
function _linkFields(template, doc) {
  return {
    orgTemplateId: template._id,
    orgTemplateDocVersion: Number.isInteger(template.docVersion) ? template.docVersion : 1,
    orgTemplateDocSig: docSignature(doc),
  };
}

const UNLINKED = { orgTemplateId: null, orgTemplateDocVersion: null, orgTemplateDocSig: null };

/**
 * Unlink every design from a template (template deleted). No version bump and
 * no updatedAt change: the layout did not change, and bumping would hand an
 * editor open on a linked design a false 409. Returns how many were unlinked.
 */
async function unlinkTemplate(templateId) {
  if (!_isId(templateId)) return 0;
  const res = await ReportDesign.updateMany(
    { orgTemplateId: templateId },
    { $set: { ...UNLINKED } },
    { timestamps: false }
  );
  return res?.modifiedCount || 0;
}

/**
 * Close the delete race: a design linked while its template was being deleted
 * (the delete's unlink ran first) is unlinked again, so no design points at a
 * template that is gone.
 */
async function _unlinkIfTemplateGone(templateId) {
  if (await OrgReportTemplate.exists({ _id: templateId })) return false;
  await unlinkTemplate(templateId);
  return true;
}

/** The cheap early check: a full workspace answers 422 before any write. */
async function _assertBelowCap(workspaceId) {
  const count = await ReportDesign.countDocuments({ workspaceId });
  if (count >= LIMITS.maxDesignsPerWorkspace) throw _capError();
}

/**
 * Insert a design and re-count once it has landed (review fix: the early
 * check and the insert are not atomic, so parallel creates all passed it).
 * Over the cap, the new design is deleted again and the request gets the
 * same 422. The workspace can never stay above the cap: the last insert to
 * re-count sees every design that survives. At worst two racing requests
 * both get 422. The controller audits only after this returns, so a
 * rolled-back insert leaves no audit entry.
 */
async function _createBelowCap(workspaceId, fields) {
  const created = await ReportDesign.create({ ...fields, workspaceId });
  const total = await ReportDesign.countDocuments({ workspaceId });
  if (total > LIMITS.maxDesignsPerWorkspace) {
    await ReportDesign.deleteOne({ _id: created._id, workspaceId });
    throw _capError();
  }
  return created;
}

/**
 * Summaries for the Reports home, most recently edited first (no docs).
 * Designs linked to an agency template also carry orgTemplate.localEdits
 * (the card's "Update from template" confirm warns about them): only those
 * docs are read, in a second query, so an unlinked workspace pays nothing.
 */
async function listDesigns(workspaceId) {
  if (!_isId(workspaceId)) return [];
  const rows = await ReportDesign.find({ workspaceId })
    .select(SUMMARY_PROJECTION)
    .sort({ updatedAt: -1, _id: -1 })
    .lean();
  const edits = new Map();
  if (rows.some((d) => d.orgTemplateId)) {
    const linked = await ReportDesign.find({ workspaceId, orgTemplateId: { $ne: null } })
      .select('doc orgTemplateDocSig')
      .lean();
    for (const l of linked) edits.set(String(l._id), hasLocalEdits(l));
  }
  return rows.map((d) => serializeDesign(d, d.orgTemplateId ? { localEdits: edits.get(String(d._id)) } : {}));
}

async function getDesign(workspaceId, designId) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).lean();
  if (!d) throw _notFound();
  return serializeDesign(d, { withDoc: true });
}

/** True when the design exists in this workspace (share / PDF validation). */
async function designExists(workspaceId, designId) {
  if (!_isId(workspaceId) || !_isId(designId)) return false;
  return Boolean(await ReportDesign.exists({ _id: designId, workspaceId }));
}

/**
 * Create a design. With `orgTemplateId` (an agency template of the
 * workspace's org) the server copies the template's doc and its
 * baseTemplateKey, and links the design; any client doc and templateKey are
 * ignored. A template that is missing or in another org answers 404
 * template_gone.
 */
async function createDesign({
  workspaceId,
  organizationId = null,
  userId = null,
  name,
  templateKey = null,
  doc,
  orgTemplateId = null,
} = {}) {
  if (!_isId(workspaceId)) throw _error(400, 'Invalid workspace');
  const cleanName = _cleanName(name);
  if (!cleanName) throw _nameError();
  if (orgTemplateId !== null) {
    if (typeof orgTemplateId !== 'string' || !_isId(orgTemplateId)) throw _error(400, 'Unknown template');
    const template = await loadOrgTemplate(organizationId, orgTemplateId);
    return createDesignFromOrgTemplate({ workspaceId, organizationId, userId, name: cleanName, template });
  }
  const key = templateKey; // absent -> null (destructuring default)
  if (key !== null && !TEMPLATE_KEYS.includes(key)) throw _error(400, 'Unknown template');
  const clean = sanitizeDoc(doc);
  if (docTooLarge(clean)) throw _tooLargeError();
  await _assertBelowCap(workspaceId);

  const created = await _createBelowCap(workspaceId, {
    organizationId: organizationId || null,
    name: cleanName,
    templateKey: key,
    doc: clean,
    isDefault: false,
    version: 1,
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  return serializeDesign(created.toObject(), { withDoc: true });
}

/**
 * A design linked to an already-loaded agency template (its doc copied and
 * re-sanitized, templateKey = the template's baseTemplateKey when it is a
 * known starter). The design cap applies (422 design_limit). `applyId` tags
 * a bulk apply: the { workspaceId, applyId } partial unique index turns a
 * second insert for the same apply into a duplicate-key error (code 11000),
 * which the bulk apply maps back to the design that already landed.
 */
async function createDesignFromOrgTemplate({
  workspaceId,
  organizationId = null,
  userId = null,
  name,
  template,
  applyId = null,
}) {
  if (!_isId(workspaceId)) throw _error(400, 'Invalid workspace');
  const cleanName = _cleanName(name);
  if (!cleanName) throw _nameError();
  if (!template || !template._id) throw _templateGone();
  const clean = sanitizeDoc(template.doc);
  if (docTooLarge(clean)) throw _tooLargeError();
  await _assertBelowCap(workspaceId);

  const key = TEMPLATE_KEYS.includes(template.baseTemplateKey) ? template.baseTemplateKey : null;
  const created = await _createBelowCap(workspaceId, {
    organizationId: organizationId || null,
    name: cleanName,
    templateKey: key,
    doc: clean,
    isDefault: false,
    version: 1,
    ..._linkFields(template, clean),
    applyId: typeof applyId === 'string' ? applyId : null,
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  const out = created.toObject();
  if (await _unlinkIfTemplateGone(template._id)) Object.assign(out, UNLINKED);
  return serializeDesign(out, { withDoc: true });
}

/**
 * "Update from template": replace a linked design's doc with its agency
 * template's current doc. Optimistic like updateDesign (`version` must be
 * the version the client loaded; a stale one answers 409 version_conflict
 * with the current version). Name, isDefault and share links are kept; the
 * link is reset to the template's current docVersion and the signature of
 * the doc written, so the design has no local edits afterwards.
 * 404 template_gone when the design is not linked, or its template was
 * deleted or is not in the workspace's live org (a moved workspace).
 */
async function updateFromTemplate(workspaceId, organizationId, designId, input = {}, userId = null) {
  const body = input && typeof input === 'object' ? input : {};
  const { version } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();

  const current = await ReportDesign.findOne({ _id: designId, workspaceId })
    .select('orgTemplateId version')
    .lean();
  if (!current) throw _notFound();
  if (!current.orgTemplateId) throw _templateGone();
  const template = await loadOrgTemplate(organizationId, current.orgTemplateId);
  const clean = sanitizeDoc(template.doc);
  if (docTooLarge(clean)) throw _tooLargeError();

  const updated = await ReportDesign.findOneAndUpdate(
    // The link is part of the filter: a design re-linked or unlinked since
    // it was read is not overwritten with the wrong template.
    { _id: designId, workspaceId, version, orgTemplateId: current.orgTemplateId },
    {
      $set: { doc: clean, ..._linkFields(template, clean), updatedBy: userId || null },
      $inc: { version: 1 },
    },
    { new: true }
  ).lean();

  if (!updated) {
    const now = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version orgTemplateId').lean();
    if (!now) throw _notFound();
    // Same version but no link: the template was deleted meanwhile.
    if (now.version === version && !now.orgTemplateId) throw _templateGone();
    const err = _error(
      409,
      'This design changed in another tab. Reload to see the latest version.',
      'version_conflict'
    );
    err.version = now.version;
    throw err;
  }
  if (await _unlinkIfTemplateGone(template._id)) Object.assign(updated, UNLINKED);
  return serializeDesign(updated, { withDoc: true });
}

/**
 * The workspace's ONE "Use for monthly emails" design. Clears the others
 * first, then sets this one: of two racing calls the last set survives, so a
 * race leaves at most a second default (getDefaultDesignId picks the newest),
 * never none. No version bump and no updatedAt change on the others: the
 * flag is not a layout edit, and bumping would hand an open editor on another
 * design a false conflict.
 */
async function setDefault(workspaceId, designId) {
  await ReportDesign.updateMany(
    { workspaceId, _id: { $ne: designId }, isDefault: true },
    { $set: { isDefault: false } },
    { timestamps: false }
  );
  await ReportDesign.updateOne(
    { _id: designId, workspaceId },
    { $set: { isDefault: true } },
    { timestamps: false }
  );
}

/**
 * Optimistic-concurrency update. `version` must be the version the client
 * loaded: the write matches { _id, workspaceId, version } and increments it.
 * A stale version answers 409 with the current version (err.version); the
 * editor shows a reload banner instead of silently overwriting another tab.
 *
 * A doc write from an editor that would drop the canvas features the stored
 * doc uses answers 409 editor_outdated (isOutdatedEditorWrite). The editor
 * sends `editorSchema`; without it the stored doc is read first.
 *
 * A PATCH whose only change is isDefault is not a layout edit (the editor's
 * autosave never sends it), so it skips the version check and the bump and
 * returns the current version (review fix): setting the monthly default
 * from the Reports home must not hand an editor open on this design a false
 * 409, just as setDefault never bumps the designs it clears. `version` is
 * still required in the body.
 */
async function updateDesign(workspaceId, designId, input = {}, userId = null) {
  const body = input && typeof input === 'object' ? input : {};
  const { version } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');

  const $set = {};
  if (body.name !== undefined) {
    const cleanName = _cleanName(body.name);
    if (!cleanName) throw _nameError();
    $set.name = cleanName;
  }
  if (body.isDefault !== undefined && typeof body.isDefault !== 'boolean') {
    throw _error(400, 'isDefault must be true or false');
  }
  if (body.doc !== undefined) {
    // A PATCH replaces the stored layout, so a doc that is not an object
    // (null, a string) is refused rather than normalized into an empty
    // design: a client bug must never wipe a saved report. Create stays
    // lenient (anything becomes at worst a blank design).
    if (!body.doc || typeof body.doc !== 'object' || Array.isArray(body.doc)) {
      throw _error(400, 'Invalid doc');
    }
    const clean = sanitizeDoc(body.doc);
    if (docTooLarge(clean)) throw _tooLargeError();
    $set.doc = clean;
  }
  if ($set.name === undefined && $set.doc === undefined && body.isDefault === undefined) {
    throw _error(400, 'Nothing to update');
  }
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  if (body.isDefault !== undefined) $set.isDefault = body.isDefault;
  $set.updatedBy = userId || null;

  if ($set.name === undefined && $set.doc === undefined) {
    // Flag only: no version filter, no $inc. This write is also the
    // existence check, and it runs BEFORE setDefault: setDefault clears the
    // other defaults first, so an id that is not in this workspace must
    // never reach it.
    const flagged = await ReportDesign.findOneAndUpdate(
      { _id: designId, workspaceId },
      { $set },
      { new: true }
    ).lean();
    if (!flagged) throw _notFound();
    if (body.isDefault === true) {
      await setDefault(workspaceId, designId);
      flagged.isDefault = true;
    }
    return serializeDesign(flagged, { withDoc: true });
  }

  if ($set.doc !== undefined && !writerKeepsCanvas(body.doc, body.editorSchema)) {
    // Maybe an editor from before the canvas upgrade: refuse a save that
    // would strip what the stored doc uses (a race with another write is
    // still caught by the version filter below).
    const stored = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version doc').lean();
    if (!stored) throw _notFound();
    if (isOutdatedEditorWrite(stored.doc, body.doc, $set.doc, body.editorSchema)) {
      throw editorOutdatedError(stored.version, 'report');
    }
  }

  const updated = await ReportDesign.findOneAndUpdate(
    { _id: designId, workspaceId, version },
    { $set, $inc: { version: 1 } },
    { new: true }
  ).lean();

  if (!updated) {
    const current = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version').lean();
    if (!current) throw _notFound();
    const err = _error(
      409,
      'This design changed in another tab. Reload to see the latest version.',
      'version_conflict'
    );
    err.version = current.version;
    throw err;
  }

  if (body.isDefault === true) {
    await setDefault(workspaceId, designId);
    updated.isDefault = true;
  }
  return serializeDesign(updated, { withDoc: true });
}

/** Deletes the design; returns { id, name, isDefault } of what was removed. */
async function deleteDesign(workspaceId, designId) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const removed = await ReportDesign.findOneAndDelete({ _id: designId, workspaceId })
    .select('name isDefault')
    .lean();
  if (!removed) throw _notFound();
  return { id: String(removed._id), name: removed.name, isDefault: removed.isDefault === true };
}

/**
 * Copy of a design in the same workspace: "<name> copy" (cut to nameMax),
 * never the monthly default, version 1. The design cap applies. A copy of a
 * linked design stays linked to the same agency template (same docVersion
 * and sync signature, so the same local-edit state); it never inherits the
 * source's applyId (that tags the bulk apply's own design only).
 */
async function duplicateDesign(workspaceId, designId, { userId = null, organizationId } = {}) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const src = await ReportDesign.findOne({ _id: designId, workspaceId }).lean();
  if (!src) throw _notFound();
  await _assertBelowCap(workspaceId);

  const baseName = typeof src.name === 'string' && src.name.trim() ? src.name.trim() : 'Untitled report';
  const name = `${baseName} copy`.slice(0, LIMITS.nameMax).trim();
  const created = await _createBelowCap(workspaceId, {
    organizationId: (organizationId !== undefined ? organizationId : src.organizationId) || null,
    name,
    templateKey: typeof src.templateKey === 'string' ? src.templateKey : null,
    doc: sanitizeDoc(src.doc),
    isDefault: false,
    version: 1,
    ...(src.orgTemplateId && {
      orgTemplateId: src.orgTemplateId,
      orgTemplateDocVersion: Number.isInteger(src.orgTemplateDocVersion) ? src.orgTemplateDocVersion : null,
      orgTemplateDocSig: typeof src.orgTemplateDocSig === 'string' ? src.orgTemplateDocSig : null,
    }),
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  return serializeDesign(created.toObject(), { withDoc: true });
}

/** The workspace's monthly-email design id, or null (classic layout). */
async function getDefaultDesignId(workspaceId) {
  if (!_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ workspaceId, isDefault: true })
    .sort({ updatedAt: -1, _id: -1 })
    .select('_id')
    .lean();
  return d ? d._id : null;
}

/**
 * The PUBLIC view of a design for a share: an explicit allowlist ({ doc }
 * only: no design name, no ids, no authors), doc re-sanitized on the way
 * out, then stripped by publicDoc. Every page name is blanked: the design
 * name and the page names are editor labels the public page never renders,
 * so they stay with the agency (review fix). '' is the default page name on
 * both sides, so rendering does not change. Canvas upgrade: hidden blocks
 * never leave the server (they render nothing anyway), and block names,
 * group ids and page guides are editor labels too, so they are deleted.
 * Tenant check: the design must live in the share's workspace. null when
 * missing.
 */
async function getDesignForShare(designId, workspaceId) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('doc').lean();
  if (!d) return null;
  return { doc: publicDoc(sanitizeDoc(d.doc)) };
}

/**
 * Page format of a design for the PDF renderer (viewport + page size), or
 * null when the design is gone (the public page then renders the classic
 * layout, so the PDF prints the classic way too).
 */
async function getDesignFormat(designId, workspaceId) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('doc.format').lean();
  if (!d) return null;
  const f = d.doc && typeof d.doc === 'object' && !Array.isArray(d.doc) ? d.doc.format : undefined;
  return typeof f === 'string' && _hasOwn(FORMATS, f) ? f : DEFAULT_FORMAT;
}

module.exports = {
  SPEC,
  FORMATS,
  DEFAULT_FORMAT,
  LIMITS,
  TEMPLATE_KEYS,
  pageSize,
  isWidgetType,
  isColorValue,
  isValidId,
  sanitizeProp,
  sanitizeProps,
  clampBox,
  emptyPage,
  emptyDoc,
  sanitizeBlockName,
  sanitizeGuides,
  sanitizeDoc,
  publicDoc,
  docTooLarge,
  docSignature,
  publicSignature,
  docShape,
  hasLocalEdits,
  // Canvas upgrade: the outdated-editor guard (orgReportTemplateService
  // applies it to template writes too) and pre-upgrade signatures.
  EDITOR_SCHEMA,
  CANVAS_PROPS,
  usesCanvasFeatures,
  writerKeepsCanvas,
  isOutdatedEditorWrite,
  editorOutdatedError,
  preCanvasDoc,
  serializeDesign,
  listDesigns,
  getDesign,
  designExists,
  createDesign,
  createDesignFromOrgTemplate,
  loadOrgTemplate,
  unlinkTemplate,
  updateFromTemplate,
  updateDesign,
  setDefault,
  deleteDesign,
  duplicateDesign,
  getDefaultDesignId,
  getDesignForShare,
  getDesignFormat,
  // Shared with orgReportTemplateService (same name rule as designs).
  cleanName: _cleanName,
  // Exposed for unit tests.
  _uniqueId,
  _normalizeTheme,
};
