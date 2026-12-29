'use strict';

/**
 * Full reports (paid plans): which starters and which widget types they are.
 * Pure data and one reader; who may use them is decided in
 * reportDesignService (assertProAllowed).
 *
 * The keys are the frontend's ProTemplateKey (report-builder/types.ts), the
 * types the ones editor schema 6 added to reportWidgetSpec.json. Editing,
 * publishing, sharing, the PDF and the monthly email of a report that
 * already holds them are never blocked: a downgrade takes nothing away.
 */

const PRO_TEMPLATE_KEYS = Object.freeze([
  'pro-monthly',
  'pro-executive',
  'pro-ai-search',
  'pro-work',
  'pro-review',
]);

const PRO_WIDGET_TYPES = Object.freeze([
  'statStrip',
  'trend',
  'compareBars',
  'beforeAfter',
  'movers',
  'waterfall',
  'detailTable',
  'matrix',
  'goalTable',
  'actions',
  'sources',
]);

const UPGRADE_CODE = 'UPGRADE_REQUIRED';
const UPGRADE_MESSAGE = 'Full reports come with every paid plan.';

const TYPE_SET = new Set(PRO_WIDGET_TYPES);

function isProTemplateKey(key) {
  return typeof key === 'string' && PRO_TEMPLATE_KEYS.includes(key);
}

/** The full-report widget types of a doc, hidden blocks included. Anything that is not a doc has none. */
function proWidgetTypesIn(doc) {
  const out = new Set();
  const pages = doc && typeof doc === 'object' && Array.isArray(doc.pages) ? doc.pages : [];
  for (const p of pages) {
    for (const b of p && Array.isArray(p.blocks) ? p.blocks : []) {
      if (b && TYPE_SET.has(b.type)) out.add(b.type);
    }
  }
  return out;
}

/**
 * The full-report widget types a stored report or agency template may keep on
 * a free plan: what it holds now, what it ever held (`proTypes`, below), what
 * clients see of it, and all of them when it began as a full report. So a
 * deleted part comes back with undo, also after a downgrade.
 */
function keptProTypes(stored, templateKey) {
  if (isProTemplateKey(templateKey)) return new Set(PRO_WIDGET_TYPES);
  const published = stored.published && typeof stored.published === 'object' ? stored.published.doc : null;
  return new Set([
    ...proWidgetTypesIn(stored.doc), ...proWidgetTypesIn(published),
    ...(Array.isArray(stored.proTypes) ? stored.proTypes.filter((t) => TYPE_SET.has(t)) : []),
  ]);
}

/**
 * `proTypes` of the two models: every full-report widget type a doc has held.
 * It only grows, and only a write that passed the plan check adds to it. Set
 * when the document is made; `seenProTypes(doc)` is the update for a new doc.
 */
const PRO_TYPES_FIELD = {
  type: [String],
  default() {
    const types = [...proWidgetTypesIn(this.doc)];
    return types.length > 0 ? types : undefined;
  },
};
function seenProTypes(doc) {
  const types = [...proWidgetTypesIn(doc)];
  return types.length > 0 ? { $addToSet: { proTypes: { $each: types } } } : {};
}

module.exports = {
  PRO_TEMPLATE_KEYS,
  PRO_WIDGET_TYPES,
  UPGRADE_CODE,
  UPGRADE_MESSAGE,
  isProTemplateKey,
  proWidgetTypesIn,
  keptProTypes,
  seenProTypes,
  PRO_TYPES_FIELD,
};
