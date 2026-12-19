/**
 * AI Tracker test report (19 Dec 2026), answers lane: C1 (Google redirect
 * citations), H2 (highlight markers), H3 (AI Mode doubled names), M1 (Claude
 * search preamble), M2 (source chips glued to sentences), M3 (app follow-up
 * suggestions), at parse time and in the read-time repair
 * (services/aiTrackerAnswerRepair).
 *
 * Run: node --test tests/aiTracker/answers.dec19.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const vendorMock = require('./helpers/vendorMock');
const engine = require('../../src/services/aiTrackerScanEngine');
const llmScraper = require('../../src/services/llmScraper');
const repair = require('../../src/services/aiTrackerAnswerRepair');
const { ownCitationTotals } = require('../../src/services/aiTrackerCitations');

const { parseGoogleAiResult, normalizeGoogleAnswer } = engine.__test;
const goto = (u) => `https://google.com/goto?url=${encodeURIComponent(u)}`;

const ctx = { organizationId: 'org1', workspaceId: 'ws1', userId: 'u1', tier: 'agency', trackerId: 't1', runId: 'scan1', promptId: 'p1' };

const serp = (items) => ({ status_code: 20000, cost: 0.002, tasks: [{ status_code: 20000, result: [{ items }] }] });

describe('C1: Google redirect links', () => {
  it('unwrapGoogleRedirect reads the real address from goto?url= and url?q=, else returns the input', () => {
    assert.equal(repair.unwrapGoogleRedirect(goto('https://scrap.io/crm?a=1&b=2')), 'https://scrap.io/crm?a=1&b=2');
    assert.equal(repair.unwrapGoogleRedirect('https://www.google.com/url?q=https://www.g2.com/x&sa=U'), 'https://www.g2.com/x');
    assert.equal(repair.unwrapGoogleRedirect('https://www.google.com/url?url=https%3A%2F%2Fpipedrive.com%2Fen'), 'https://pipedrive.com/en');
    assert.equal(repair.unwrapGoogleRedirect('https://www.google.com/search?q=crm'), 'https://www.google.com/search?q=crm');
    assert.equal(repair.unwrapGoogleRedirect('https://google.com/goto?url=javascript:alert(1)'), 'https://google.com/goto?url=javascript:alert(1)');
    assert.equal(repair.unwrapGoogleRedirect('https://notgoogle.com/goto?url=https://x.com'), 'https://notgoogle.com/goto?url=https://x.com');
    // Idempotent.
    assert.equal(repair.unwrapGoogleRedirect('https://scrap.io/crm'), 'https://scrap.io/crm');
  });

  it('parseGoogleAiResult stores the real pages, deduped and safety-checked on the real address', () => {
    const r = parseGoogleAiResult(serp([{
      type: 'ai_overview',
      markdown: 'Pipedrive is strong.',
      references: [
        { url: goto('https://www.pipedrive.com/en/crm'), source: 'Pipedrive', domain: 'pipedrive.com' },
        { url: goto('https://www.pipedrive.com/en/crm'), source: 'Pipedrive' },
        { url: 'https://www.google.com/url?q=https://10.0.0.1/admin' },
        { url: goto('https://scrap.io/best-crm'), source: 'Scrap.io' },
      ],
    }]));
    assert.deepEqual(r.citations, ['https://www.pipedrive.com/en/crm', 'https://scrap.io/best-crm']);
    assert.ok(r.sourceNames.includes('Scrap.io'));
  });

  it('normalizeGoogleAnswer names each marker by its real site and drops a repeat of the same real page', () => {
    const md = `CRMs help.[](${goto('https://scrap.io/a')}) [[1]](${goto('https://scrap.io/a')})[[2]](${goto('https://www.g2.com/b')})`;
    const out = normalizeGoogleAnswer(md, []);
    assert.equal(out, 'CRMs help.[scrap.io](https://scrap.io/a) [g2.com](https://www.g2.com/b)');
    assert.ok(!out.includes('google.com'));
  });

  it('own-page credit: urlMatchesDomain and the citation totals read the real page', () => {
    assert.equal(engine.urlMatchesDomain(goto('https://www.pipedrive.com/en/crm'), 'pipedrive.com'), true);
    assert.equal(engine.urlMatchesDomain(goto('https://hubspot.com/x'), 'pipedrive.com'), false);
    const totals = ownCitationTotals([{ platformId: 'ai_overview', citedUrls: [goto('https://pipedrive.com/en')] }], 'pipedrive.com');
    assert.equal(totals.answersCitingYou, 1);
  });

  it('read-time repair: stored text, cited URLs, sources and the cited flag use the real pages', () => {
    const pl = {
      platformId: 'ai_overview',
      aiResponse: `Pipedrive works.[google.com](${goto('https://pipedrive.com/en')}) [google.com](${goto('https://www.g2.com/p')})\n\nSources: [google.com](${goto('https://scrap.io/x')})`,
      citedUrls: [goto('https://pipedrive.com/en'), goto('https://pipedrive.com/en#top'), goto('https://www.g2.com/p')],
      cited: false,
      citationCount: 3,
      sources: [{ url: goto('https://scrap.io/x'), domain: 'google.com' }],
    };
    assert.equal(repair.repairPlatformResult(pl, { domain: 'pipedrive.com' }), true);
    assert.equal(pl.aiResponse, 'Pipedrive works.[pipedrive.com](https://pipedrive.com/en) [g2.com](https://www.g2.com/p)\n\nSources: [scrap.io](https://scrap.io/x)');
    assert.deepEqual(pl.citedUrls, ['https://pipedrive.com/en', 'https://www.g2.com/p']);
    assert.equal(pl.citationCount, 2);
    assert.equal(pl.cited, true);
    assert.deepEqual(pl.sources, [{ url: 'https://scrap.io/x', domain: 'scrap.io' }]);
    // Idempotent.
    const again = JSON.parse(JSON.stringify(pl));
    repair.repairPlatformResult(again, { domain: 'pipedrive.com' });
    assert.deepEqual(again, JSON.parse(JSON.stringify(pl)));
  });

  it('repairScansInPlace leaves ordinary results untouched', () => {
    const pl = { platformId: 'chatgpt', aiResponse: 'HubSpot [hubspot.com](https://hubspot.com/x).', citedUrls: ['https://hubspot.com/x'], cited: false };
    const scans = [{ results: [{ platforms: [pl] }] }];
    const before = JSON.stringify(scans);
    repair.repairScansInPlace(scans);
    assert.equal(JSON.stringify(scans), before);
  });
});

describe('H2 / M2 / H3: Google answer text', () => {
  it('H2: highlight markers become bold; a lone marker goes', () => {
    assert.equal(repair.convertHighlights('The best CRM is [Highlight start] HubSpot Sales Hub [Highlight end] for inbound.'), 'The best CRM is **HubSpot Sales Hub** for inbound.');
    assert.equal(repair.convertHighlights('A [Highlight end] B'), 'A B');
    assert.equal(repair.convertHighlights('No markers.'), 'No markers.');
  });

  it('M2: source chips glued to sentences go, with or without a reference list', () => {
    assert.equal(repair.stripSourceChips('It suits enterprise operations.Scrap.io +2 Next point.'), 'It suits enterprise operations. Next point.');
    assert.equal(repair.stripSourceChips('It adds to the bill.YouTube-OneHourProfessor +3\nMore.'), 'It adds to the bill.\nMore.');
    assert.equal(repair.stripSourceChips('Expect a longer rollout.G2 +3'), 'Expect a longer rollout.');
    assert.equal(repair.stripSourceChips('Good for outbound calling and email.PCMag +2[](https://pcmag.com/a)'), 'Good for outbound calling and email. [](https://pcmag.com/a)');
    // With the response's reference names, a chip without a count goes too.
    assert.equal(repair.stripSourceChips('Expect a longer rollout.G2 Next.', ['G2']), 'Expect a longer rollout. Next.');
    // Ordinary text stays.
    assert.equal(repair.stripSourceChips('Pricing starts at $14.99 +tax. Version 2.0 is out.'), 'Pricing starts at $14.99 +tax. Version 2.0 is out.');
    assert.equal(repair.stripSourceChips('See scrap.io for more.'), 'See scrap.io for more.');
  });

  it('H3: a name written twice (plain, then bold) is written once', () => {
    assert.equal(repair.collapseDoubledNames('- HubSpot Sales Hub**HubSpot** Sales Hub: best for inbound'), '- HubSpot Sales Hub: best for inbound');
    assert.equal(repair.collapseDoubledNames('Salesforce Sales Cloud**Salesforce** Sales Cloud leads.'), 'Salesforce Sales Cloud leads.');
    assert.equal(repair.collapseDoubledNames('Close **Close** is simple.'), 'Close is simple.');
    assert.equal(repair.collapseDoubledNames('Zoho CRM**Zoho** CRM is cheap.'), 'Zoho CRM is cheap.');
    assert.equal(repair.collapseDoubledNames('[Pipedrive](https://pipedrive.com) **Pipedrive** is visual.'), '[Pipedrive](https://pipedrive.com) is visual.');
    // Ordinary bold stays.
    assert.equal(repair.collapseDoubledNames('**HubSpot** and **Pipedrive** lead.'), '**HubSpot** and **Pipedrive** lead.');
    assert.equal(repair.collapseDoubledNames('### Close\n**Close** is simple.'), '### Close\n**Close** is simple.');
  });

  it('H3: the doubled name no longer doubles the own-brand mention count', () => {
    const doubled = 'Pipedrive **Pipedrive** is a visual CRM. HubSpot is free.';
    const ranking = [{ brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 2 }, { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 }];
    const before = engine.__test.rankByAnswerText ? engine.__test.rankByAnswerText(ranking, doubled, 'Pipedrive') : null;
    const after = engine.__test.rankByAnswerText ? engine.__test.rankByAnswerText(ranking, repair.cleanGoogleText(doubled), 'Pipedrive') : null;
    if (before && after) {
      assert.equal(before.find((b) => b.isTargetBrand).mentionCount, 2);
      assert.equal(after.find((b) => b.isTargetBrand).mentionCount, 1);
      assert.deepEqual(after.map((b) => b.brandName), before.map((b) => b.brandName), 'order unchanged');
    }
  });

  describe('searchGoogleSurface (mocked DataForSEO)', () => {
    const saved = {};
    before(() => {
      vendorMock.install();
      for (const k of ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD']) saved[k] = process.env[k];
      process.env.DATAFORSEO_LOGIN = 'l';
      process.env.DATAFORSEO_PASSWORD = 'p';
    });
    after(() => {
      vendorMock.uninstall();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('stores clean text and real citations for a new AI Overviews answer', async () => {
      vendorMock.script({
        dataforseo: [vendorMock.jsonReply(serp([{
          type: 'ai_overview',
          markdown: `The best CRM for most sales teams is [Highlight start] HubSpot Sales Hub [Highlight end] for inbound. Pipedrive suits enterprise operations.Scrap.io +2[](${goto('https://scrap.io/best')}) [[1]](${goto('https://www.pipedrive.com/en')})`,
          references: [{ url: goto('https://scrap.io/best'), source: 'Scrap.io' }, { url: goto('https://www.pipedrive.com/en'), source: 'Pipedrive' }],
        }]))],
      });
      const r = await engine.searchGoogleAiOverview('best crm', ctx);
      assert.ok(!r.noAnswer);
      assert.match(r.answer, /is \*\*HubSpot Sales Hub\*\* for inbound\./);
      assert.ok(!/Highlight/.test(r.answer));
      assert.ok(!/Scrap\.io \+2/.test(r.answer));
      assert.ok(!/google\.com/.test(r.answer), r.answer);
      assert.match(r.answer, /\[scrap\.io\]\(https:\/\/scrap\.io\/best\)/);
      assert.match(r.answer, /\[pipedrive\.com\]\(https:\/\/www\.pipedrive\.com\/en\)/);
      assert.deepEqual(r.citations, ['https://scrap.io/best', 'https://www.pipedrive.com/en']);
      // What the analyzer path stores as cited pages.
      assert.ok(engine.answerCitationUrls(r.answer).some((u) => engine.urlMatchesDomain(u, 'pipedrive.com')));
    });
  });
});

describe('M1: Claude search preamble', () => {
  it('stripToolPreamble drops the leading tool sentence and keeps the answer', () => {
    assert.equal(repair.stripToolPreamble("I'll search for current information on CRM software for sales teams.Based on the search results, HubSpot leads."), 'Based on the search results, HubSpot leads.');
    assert.equal(repair.stripToolPreamble('Let me search for the latest Salesforce.com pricing. Salesforce costs more.'), 'Salesforce costs more.');
    assert.equal(repair.stripToolPreamble('HubSpot leads. I will search later.'), 'HubSpot leads. I will search later.');
    assert.equal(repair.stripToolPreamble("I'll search for this."), "I'll search for this.");
  });

  describe('searchClaude (mocked Anthropic)', () => {
    let savedKey;
    before(() => { vendorMock.install(); savedKey = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'test-key'; });
    after(() => {
      vendorMock.uninstall();
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
    });

    it('keeps only the text after the last web search result', async () => {
      vendorMock.script({
        claude: [vendorMock.jsonReply({
          content: [
            { type: 'text', text: "I'll search for current information on CRM software for sales teams." },
            { type: 'server_tool_use', name: 'web_search', input: { query: 'best crm 2026' } },
            { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://cited.com/a' }] },
            { type: 'text', text: 'Based on the search results, ' },
            { type: 'text', text: 'HubSpot leads', citations: [{ type: 'web_search_result_location', url: 'https://cited.com/a' }] },
            { type: 'text', text: ' for inbound teams.' },
          ],
          usage: { input_tokens: 60, output_tokens: 25 },
        })],
      });
      const r = await engine.searchClaude('best crm', ctx);
      assert.equal(r.answer, 'Based on the search results, HubSpot leads for inbound teams.');
      assert.equal(r.blocks.length, 3);
      assert.ok(!r.blocks.some((b) => /I'll search/.test(b.text)));
      assert.deepEqual(r.fanoutQueries, ['best crm 2026']);
    });
  });

  it('read-time repair applies to Claude answers only', () => {
    const text = "I'll search for current information on CRMs.Based on the search results, HubSpot leads.";
    assert.equal(repair.repairAnswerText(text, { platformId: 'claude' }), 'Based on the search results, HubSpot leads.');
    assert.equal(repair.repairAnswerText(text, { platformId: 'chatgpt' }), text);
  });
});

describe('M3: app follow-up suggestions', () => {
  const answer = 'For a small team, **Zoho CRM** and **Pipedrive** are the usual picks.';
  const suggestions = 'Compare top CRMs for a small outbound team -> ...\nHelp choose a CRM for my team size and stack -> ...\nBuild a CRM evaluation checklist for my team →';

  it('stripTrailingSuggestions drops the trailing arrow lines, keeps a Sources line', () => {
    assert.equal(repair.stripTrailingSuggestions(`${answer}\n\n${suggestions}`), answer);
    assert.equal(repair.stripTrailingSuggestions(`${answer}\n\n${suggestions}\n\nSources: [a.com](https://a.com/x)`), `${answer}\n\nSources: [a.com](https://a.com/x)`);
    // An arrow inside the answer (not trailing) stays.
    const mid = 'Lead -> deal -> won is the pipeline.\n\nPipedrive shows it.';
    assert.equal(repair.stripTrailingSuggestions(mid), mid);
    // Never the whole answer.
    assert.equal(repair.stripTrailingSuggestions('Plan -> act'), 'Plan -> act');
  });

  function scraperData(markdown, items) {
    return { status_code: 20000, cost: 0.004, tasks: [{ status_code: 20000, result: [{ markdown, items, sources: [], datetime: '2026-12-19 04:30:00 +00:00', location_code: 2840, language_code: 'en' }] }] };
  }

  it('llmScraper drops the text of suggestion / button items from the answer and their sources', () => {
    const md = `${answer}\n\nFind my best CRM\n\nExplore HubSpot\n\n${suggestions}`;
    const p = llmScraper.parseLlmScraperResult('chatgpt', scraperData(md, [
      { type: 'chat_gpt_text', markdown: answer },
      { type: 'chat_gpt_buttons', items: [{ text: 'Find my best CRM' }, { text: 'Explore HubSpot' }], sources: [{ url: 'https://hubspot.com/pricing' }] },
      { type: 'chat_gpt_suggestions', markdown: suggestions },
    ]));
    assert.equal(p.markdown, answer);
    assert.deepEqual(p.citations, []);
  });

  describe('searchGeminiScraper (mocked LLM Scraper)', () => {
    const saved = {};
    before(() => {
      vendorMock.install();
      for (const k of ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD']) saved[k] = process.env[k];
      process.env.DATAFORSEO_LOGIN = 'l';
      process.env.DATAFORSEO_PASSWORD = 'p';
    });
    after(() => {
      vendorMock.uninstall();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('the stored app answer has no suggestion lines, so brands in them are not mentions', async () => {
      vendorMock.script({
        dataforseoLlmScraper: [vendorMock.jsonReply(scraperData(`${answer}\n\nExplore HubSpot Sales Hub -> ...`, [{ type: 'gemini_text', markdown: answer }]))],
      });
      const r = await engine.searchGeminiScraper('best crm', ctx, { market: { locationCode: 2840, languageCode: 'en' } });
      assert.equal(r.answer, answer);
      assert.ok(!/HubSpot/.test(r.answer));
    });
  });

  it('read-time repair strips suggestions for app answers only', () => {
    const text = `${answer}\n\n${suggestions}`;
    assert.equal(repair.repairAnswerText(text, { platformId: 'gemini', source: 'app' }), answer);
    assert.equal(repair.repairAnswerText(text, { platformId: 'gemini', source: 'api' }), text);
  });
});

describe('review: conservative edges', () => {
  it('H2: a highlight already bold (around or inside) never becomes "****"', () => {
    assert.equal(repair.convertHighlights('Best is **[Highlight start]HubSpot[Highlight end]** now.'), 'Best is **HubSpot** now.');
    assert.equal(repair.convertHighlights('Best is [Highlight start]**HubSpot** Sales Hub[Highlight end] now.'), 'Best is **HubSpot** Sales Hub now.');
    assert.equal(repair.cleanGoogleText('Best is [Highlight start]HubSpot Sales Hub**HubSpot** Sales Hub[Highlight end] now.'), 'Best is HubSpot Sales Hub now.');
  });

  it('M2: a host name in the text is not a chip', () => {
    assert.equal(repair.stripSourceChips('Visit www.g2.com today.', ['g2.com']), 'Visit www.g2.com today.');
    assert.equal(repair.stripSourceChips('See https://www.g2.com for more.', ['g2.com']), 'See https://www.g2.com for more.');
    // A sentence ending in a link still loses its chip.
    assert.equal(repair.stripSourceChips('See [this](https://x.com/a).G2 +3 Next.'), 'See [this](https://x.com/a). Next.');
  });

  it('M3: arrow lines with text after the arrow are answer text, kept', () => {
    const picks = 'Pick one.\n\nQuick picks:\n- Budget → Zoho\n- Visual pipeline → Pipedrive';
    assert.equal(repair.stripTrailingSuggestions(picks), picks);
    const bottom = 'Text here.\n\nBottom line: start with Pipedrive -> upgrade to HubSpot later.';
    assert.equal(repair.stripTrailingSuggestions(bottom), bottom);
    assert.equal(repair.repairAnswerText(picks, { platformId: 'gemini', source: 'app' }), picks);
  });

  it('M1: every leading search sentence goes (one per search); an abbreviation does not end one', () => {
    assert.equal(repair.stripToolPreamble("I'll search for CRM info.Let me search for more specific pricing.Based on the results, HubSpot leads."), 'Based on the results, HubSpot leads.');
    assert.equal(repair.stripToolPreamble("I'll search for HubSpot vs. Pipedrive.Based on the results, HubSpot leads."), 'Based on the results, HubSpot leads.');
  });
});

describe('read-time repair is idempotent on Google answers', () => {
  it('a repaired answer does not change on a second pass', () => {
    const text = `The best CRM is [Highlight start] Pipedrive [Highlight end]. Close **Close** is simple.G2 +3 [google.com](${goto('https://g2.com/x')})`;
    const once = repair.repairAnswerText(text, { platformId: 'ai_mode' });
    assert.equal(once, 'The best CRM is **Pipedrive**. Close is simple. [g2.com](https://g2.com/x)');
    assert.equal(repair.repairAnswerText(once, { platformId: 'ai_mode' }), once);
  });
});


describe('migration 2026-12-tracker-answer-repair (pure parts)', () => {
  const mig = require('../../scripts/migrations/2026-12-tracker-answer-repair');

  it('dry run by default; --apply writes; bad arguments refused', () => {
    assert.equal(mig.parseArgs([]).apply, false);
    assert.equal(mig.parseArgs(['--apply']).apply, true);
    assert.throws(() => mig.parseArgs(['--apply', '--dry-run']));
    assert.throws(() => mig.parseArgs(['--nope']));
  });

  it('unwraps stored Google citations, credits the own page and recounts a doubled own name', () => {
    const scan = {
      results: [{
        platforms: [
          {
            platformId: 'ai_mode',
            aiResponse: `Pipedrive **Pipedrive** is visual.[google.com](${goto('https://www.pipedrive.com/en')}) HubSpot is free.`,
            citedUrls: [goto('https://www.pipedrive.com/en')],
            cited: false,
            citationCount: 1,
            rankMethod: 'text-order',
            brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 2 }, { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 }],
          },
          { platformId: 'chatgpt', aiResponse: 'HubSpot leads.', citedUrls: ['https://hubspot.com/x'], cited: false },
        ],
      }],
    };
    const { set, counts } = mig.scanSet(scan, { domain: 'pipedrive.com', ownBrand: 'pipedrive' });
    assert.equal(set['results.0.platforms.0.aiResponse'], 'Pipedrive is visual.[pipedrive.com](https://www.pipedrive.com/en) HubSpot is free.');
    assert.deepEqual(set['results.0.platforms.0.citedUrls'], ['https://www.pipedrive.com/en']);
    assert.equal(set['results.0.platforms.0.cited'], true);
    assert.equal(set['results.0.platforms.0.brandRanking'][0].mentionCount, 1);
    assert.ok(!Object.keys(set).some((k) => k.startsWith('results.0.platforms.1.')), 'an ordinary result is not written');
    assert.equal(counts.cited, 1);
    // Idempotent: the repaired scan needs no second write.
    const repaired = JSON.parse(JSON.stringify(scan));
    for (const [k, v] of Object.entries(set)) {
      const [, i, , j, f] = k.split('.');
      repaired.results[i].platforms[j][f] = v;
    }
    assert.deepEqual(mig.scanSet(repaired, { domain: 'pipedrive.com', ownBrand: 'pipedrive' }).set, {});
  });
});
