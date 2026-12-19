'use strict';

/**
 * Tracker 2.0 (T4, D11, tracker2-engines lane): the "where did this answer
 * come from" fields of a stored platform result, as the API serves them.
 *
 *  - always (when stored): source ('app' | 'api'), provider, answeredAt,
 *    fallbackFrom ('scraper'), market { locationCode, languageCode, label };
 *  - with { evidence: true } (answer view, scan details): the compact
 *    evidence too: sources, searchResultsCount, brandEntities, checkUrl,
 *    vendorModel.
 *
 * Older results have none of these and serve nothing extra (a reader treats a
 * missing `source` as 'api': every older answer came from an API). Pure.
 */
const { unescapeMarkdown } = require('./aiTrackerAppAnswer');

function answerSourceFields(pl, { evidence = false } = {}) {
  if (!pl || typeof pl !== 'object') return {};
  const out = {};
  if (pl.source === 'app' || pl.source === 'api') out.source = pl.source;
  if (typeof pl.provider === 'string' && pl.provider) out.provider = pl.provider;
  if (pl.answeredAt) {
    const d = new Date(pl.answeredAt);
    if (!Number.isNaN(d.getTime())) out.answeredAt = d.toISOString();
  }
  if (pl.fallbackFrom === 'scraper') out.fallbackFrom = 'scraper';
  if (pl.market && Number.isFinite(Number(pl.market.locationCode))) {
    out.market = {
      locationCode: Number(pl.market.locationCode),
      languageCode: pl.market.languageCode || null,
      ...(pl.market.label ? { label: pl.market.label } : {}),
    };
  }
  if (!evidence) return out;
  if (Array.isArray(pl.sources) && pl.sources.length > 0) {
    // Bug report v3 (M2): stored titles with markdown escapes ("https\://
    // acequiz.ai") are served without them.
    out.sources = pl.sources.map((s) => ({
      url: s.url,
      domain: s.domain || null,
      title: unescapeMarkdown(s.title) || null,
      snippet: unescapeMarkdown(s.snippet) || null,
      sourceName: unescapeMarkdown(s.sourceName) || null,
      publicationDate: s.publicationDate ? new Date(s.publicationDate).toISOString() : null,
    }));
  }
  if (Number.isFinite(pl.searchResultsCount)) out.searchResultsCount = pl.searchResultsCount;
  if (Array.isArray(pl.brandEntities) && pl.brandEntities.length > 0) {
    out.brandEntities = pl.brandEntities.map((b) => ({ title: b.title, category: b.category || null }));
  }
  if (typeof pl.checkUrl === 'string' && pl.checkUrl) out.checkUrl = pl.checkUrl;
  if (typeof pl.vendorModel === 'string' && pl.vendorModel) out.vendorModel = pl.vendorModel;
  return out;
}

module.exports = { answerSourceFields };
