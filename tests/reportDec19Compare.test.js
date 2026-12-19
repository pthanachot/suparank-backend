/**
 * Dec 19 (M10, owner's improvement 5): the report-level "Show comparisons"
 * switch, doc.showComparisons. The sanitizer keeps it only when it is
 * exactly false (on is the default and is omitted, like doc.params), in the
 * doc key order schemaVersion, format, theme, pages, showComparisons?,
 * params?, recipe?. It survives a save round trip, the public doc (clients
 * must not see change pills either) and "Save as template".
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const svc = require('../src/services/reportDesignService');

const PAGE = {
  id: 'p1',
  name: '',
  background: 'white',
  blocks: [{ id: 'k', type: 'kpi', x: 40, y: 40, w: 240, h: 140, props: { metric: 'ai.visibility' } }],
};

describe('Dec 19: doc.showComparisons', () => {
  it('keeps false, after pages and before params', () => {
    const doc = svc.sanitizeDoc({
      format: 'a4-portrait',
      pages: [PAGE],
      recipe: { scenario: 'ai', style: 'clean', detail: 'standard', sections: [] },
      params: { client: 'Acme', preparedFor: '', goals: [], fields: [] },
      showComparisons: false,
    });
    assert.equal(doc.showComparisons, false);
    assert.deepEqual(Object.keys(doc), ['schemaVersion', 'format', 'theme', 'pages', 'showComparisons', 'params', 'recipe']);
  });

  it('omits the default and anything that is not exactly false', () => {
    for (const v of [true, 'false', 0, null, undefined, {}, []]) {
      const doc = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE], showComparisons: v });
      assert.equal(Object.prototype.hasOwnProperty.call(doc, 'showComparisons'), false, `value ${JSON.stringify(v)}`);
    }
  });

  it('survives a second sanitize (save then load) unchanged', () => {
    const once = svc.sanitizeDoc({ format: 'slide-16x9', pages: [PAGE], showComparisons: false });
    const twice = svc.sanitizeDoc(JSON.parse(JSON.stringify(once)));
    assert.deepEqual(twice, once);
  });

  it('stays on the public doc, so the client link and the PDF hide comparisons too', () => {
    const doc = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE], showComparisons: false });
    assert.equal(svc.publicDoc(doc).showComparisons, false);
    const on = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE] });
    assert.equal(Object.prototype.hasOwnProperty.call(svc.publicDoc(on), 'showComparisons'), false);
  });

  it('changes the public signature (an approved monthly email notices the switch)', () => {
    const on = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE] });
    const off = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE], showComparisons: false });
    assert.notEqual(svc.publicSignature(off), svc.publicSignature(on));
  });

  it('"Update from template" keeps the report\'s own switch, never the template\'s', () => {
    const off = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE], showComparisons: false });
    const on = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE] });
    for (const keepLocal of [true, false]) {
      const kept = svc.mergeKeepLocal(on, off, null, null, { keepLocal }).doc;
      assert.equal(kept.showComparisons, false, `report off, template on, keepLocal ${keepLocal}`);
      assert.equal(svc.sanitizeDoc(kept).showComparisons, false);
      const fromOff = svc.mergeKeepLocal(off, on, null, null, { keepLocal }).doc;
      assert.equal(Object.prototype.hasOwnProperty.call(fromOff, 'showComparisons'), false, `report on, template off, keepLocal ${keepLocal}`);
    }
  });

  it('counts as a v3 feature, so an editor from before v3 cannot drop it on save', () => {
    const off = svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE], showComparisons: false });
    assert.equal(svc.usesV3Features(off), true);
    assert.equal(svc.usesV3Features(svc.sanitizeDoc({ format: 'a4-portrait', pages: [PAGE] })), false);
  });

  it('carries into a template ("Save as template")', () => {
    const doc = svc.sanitizeDoc({
      format: 'a4-portrait',
      pages: [PAGE],
      showComparisons: false,
      params: { client: 'Acme', preparedFor: 'Dana', goals: [], fields: [] },
    });
    const tpl = svc.docForTemplate(doc);
    assert.equal(tpl.showComparisons, false);
    assert.equal(tpl.params, undefined);
  });
});
