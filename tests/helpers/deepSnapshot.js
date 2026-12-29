'use strict';
/**
 * A made-up month of a shop as reportService stores it: the parts every report
 * has, and `deep`, the extra block of the full reports. Every number that a
 * client must not see by accident is unlike all others, so a test can look for
 * it in the text of a payload.
 */
const PERIOD = '2026-11';

const SECRET = { revenue: 910011, revenueBefore: 910012, organicRevenue: 910013, channelRevenue: 910014, pageRevenue: 910015, monthRevenue: 910016, aiRevenue: 910017, leads: 920021, manualRevenue: 920022 };

const monthsBack = (n) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 10 - (n - 1 - i), 1)).toISOString().slice(0, 7));

function deepBlock() {
  return {
    v: 1,
    gsc: {
      months: monthsBack(14).map((period, i) => ({ period, clicks: 1000 + i * 100, impressions: 20000 + i, ctr: 5, position: 9.1 })),
      daily: [{ date: '2026-11-01', clicks: 70, impressions: 900 }, { date: '2026-11-02', clicks: 80, impressions: 950 }],
      queries: [{ query: 'red shoes', clicks: 300, impressions: 4000, ctr: 7.5, position: 4.2, previous: { clicks: 200, impressions: 3900, position: 6 }, brand: false }],
      pages: [{ path: '/red', url: 'https://shop.example/red', clicks: 320, impressions: 4100, ctr: 7.8, position: 4.4, previous: null }],
      pageMoves: { gained: 0, lost: 0 },
      devices: [{ key: 'mobile', label: 'Phone', clicks: 1500, impressions: 12000, previous: null }],
      countries: [{ key: 'usa', label: 'United States', clicks: 1400, impressions: 11000, previous: null }],
      brand: { branded: { clicks: 600, impressions: 1200, previous: null }, other: { clicks: 900, impressions: 15000, previous: null }, shownShare: 0.65 },
      counts: { queries: { all: 1824, grew: 610, fell: 540 }, pages: { all: 312, grew: 120, fell: 98 } },
      ai: { clicks: 41, impressions: 5200, previous: { clicks: 30, impressions: 4100 }, pages: [{ path: '/red', clicks: 9, impressions: 800 }] },
    },
    ga4: {
      currency: 'EUR',
      months: monthsBack(13).map((period, i) => ({
        period, sessions: 5000 + i, users: 4000 + i, keyEvents: 90 + i, revenue: SECRET.monthRevenue + i * 100,
        organicSessions: 3000 + i, organicKeyEvents: 50 + i, organicRevenue: SECRET.organicRevenue + i * 100, aiSessions: 60 + i,
        // Analytics began to count in this month.
        ...(i === 0 ? { partial: true } : {}),
      })),
      channels: [
        { channel: 'Organic Search', sessions: 3012, keyEvents: 62, revenue: SECRET.channelRevenue, previous: { sessions: 2900, keyEvents: 55, revenue: SECRET.channelRevenue + 100 } },
        { channel: 'Direct', sessions: 1500, keyEvents: 30, revenue: 0, previous: null },
      ],
      landingPages: [{ path: '/red', sessions: 400, keyEvents: 12, revenue: SECRET.pageRevenue, previous: { sessions: 380, keyEvents: 10, revenue: 0 }, clicks: 320 }],
      counts: { landingPages: { all: 88, grew: 40, fell: 31 } },
      assistants: [{ id: 'chatgpt', label: 'ChatGPT', sessions: 45, keyEvents: 3, previous: { sessions: 30, keyEvents: 2 } }],
      organic: { sessions: 3012, keyEvents: 62, revenue: SECRET.organicRevenue, orders: 33, previous: { sessions: 2900, keyEvents: 55, revenue: SECRET.organicRevenue + 1, orders: 30 }, lastYear: null },
      ai: { sessions: 72, keyEvents: 6, revenue: SECRET.aiRevenue, previous: { sessions: 60, keyEvents: 5, revenue: SECRET.aiRevenue + 100 } },
    },
    ai: {
      months: monthsBack(3).map((period, i) => ({ period, visibility: 40 + i, mentionRate: 50 + i, shareOfVoice: 12 + i, linkRate: 20 + i, averageRank: 2.1, answers: 48, scans: 4 })),
      engines: [{ platformId: 'chatgpt', answers: 24, named: 12, linked: 6, previous: { answers: 24, named: 8, linked: 5 } }],
    },
    work: {
      published: [{ title: 'How to clean shoes', url: 'https://shop.example/clean', date: '2026-11-12' }],
      updated: 2,
      results: [{ title: 'Red shoes guide', url: 'https://shop.example/red', positionBefore: 9.1, positionAfter: 4.4, clicksBefore: 120, clicksAfter: 320 }],
    },
    opportunities: [{ source: 'gsc_striking', query: 'blue shoes', page: 'https://shop.example/blue', position: 12.4, impressions: 3000, potentialClicks: 210 }],
    opportunityTotals: { pageTwo: 31, gaps: 0 },
    health: { asOf: '2026-11-29T03:00:00.000Z', pages: 80, errors: 2, redirects: 5, noindex: 1 },
  };
}

function snapshot({ deep = true, ...over } = {}) {
  const ga4 = (n) => ({ sessions: 5012 - n, users: 4012 - n, keyEvents: 102 - n, revenue: n ? SECRET.revenueBefore : SECRET.revenue, aiSessions: 72 - n });
  return {
    period: PERIOD,
    generatedAt: '2026-12-01T06:00:00.000Z',
    data: {
      workspaceName: 'Example Shoes',
      content: { total: 40, createdInPeriod: 3, avgScore: 71 },
      tracker: { monitors: 1, latest: { visibility: 42, mentionRate: 52, shareOfVoice: 14, scannedAt: '2026-11-30T05:00:00.000Z' }, competitors: [{ name: 'Example Shoes', isOwn: true, mentions: 12 }, { name: 'Other Shoes', mentions: 20 }] },
      gsc: {
        clicks: 2300, impressions: 20013, avgPosition: 9.1, ctr: 11.5, dataThrough: '2026-11-30',
        history: monthsBack(12).map((period, i) => ({ period, clicks: 1200 + i * 100, impressions: 20002 + i, ctr: 5, position: 9.1 })),
        topQueries: [{ query: 'red shoes', clicks: 300, impressions: 4000, position: 4.2 }],
      },
      aiVisits: { crawlerHits: 700, answerFetches: 90, referralVisits: 40 },
      opportunities: [{ source: 'gsc_striking', query: 'blue shoes', page: 'https://shop.example/blue', potentialClicks: 210 }],
      deltas: { gsc: { clicks: { previous: 2200 } } },
      ga4: { status: 'ok', reason: null, propertyName: 'Shop property', dataThrough: '2026-11-30', currency: 'EUR', ...ga4(0), previous: ga4(9) },
      bing: { status: 'ok', reason: null, dataThrough: '2026-11-28', clicks: 130, impressions: 1900, previous: { clicks: 120, impressions: 1800 } },
      manual: { leads: SECRET.leads, revenue: SECRET.manualRevenue, currency: 'EUR', updatedAt: '2026-12-01T07:00:00.000Z' },
      manualPrevious: { leads: SECRET.leads + 1000, revenue: SECRET.manualRevenue + 1000, currency: 'EUR' },
      commentary: 'A good month. {{clicks}} clicks.',
      ...(deep ? { deep: deepBlock() } : {}),
      ...over,
    },
  };
}

module.exports = { PERIOD, SECRET, snapshot, deepBlock };
