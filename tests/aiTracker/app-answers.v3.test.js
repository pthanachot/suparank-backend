/**
 * AI Tracker bug report v3 (19 Dec 2026), lane B app-answers: M1 (the ChatGPT
 * and Gemini apps' buttons, questionnaires and product cards captured as
 * answer text) and M2's escaped source titles ("https\://acequiz.ai"), at
 * parse time (llmScraper, buildScraperAnswer) and at read time
 * (aiTrackerAnswerRepair -> aiTrackerAppAnswer). The tester's strings are
 * used verbatim; "..." in the report is the tester's truncation, so the
 * suggestion lines are tested with and without a continuation.
 *
 * Run: node --test tests/aiTracker/app-answers.v3.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const vendorMock = require('./helpers/vendorMock');
const engine = require('../../src/services/aiTrackerScanEngine');
const llmScraper = require('../../src/services/llmScraper');
const repair = require('../../src/services/aiTrackerAnswerRepair');
const app = require('../../src/services/aiTrackerAppAnswer');
const { answerSourceFields } = require('../../src/services/aiTrackerAnswerSource');

const ctx = { organizationId: 'org1', workspaceId: 'ws1', userId: 'u1', tier: 'agency', trackerId: 't1', runId: 'scan1', promptId: 'p1' };

// Tester's strings (report-v3.md, M1).
const GEMINI_CRM = 'Compare HubSpot vs. Pipedrive vs. Salesforce -> ...';
const GEMINI_ACE = 'Compare AceQuiz with other AI study tools -> ...';
const CONT_CRM = 'Compare HubSpot vs. Pipedrive vs. Salesforce -> Compare HubSpot vs. Pipedrive vs. Salesforce for a small B2B sales team';
const CONT_ACE = 'Compare AceQuiz with other AI study tools → Compare AceQuiz with Quizlet, Anki and Knowt for exam prep';
const CRM_ANSWER = 'For a small sales team, **Pipedrive** is the easiest pick, and **Zoho CRM** is the budget option.';
const ACE_ANSWER = 'AceQuiz (acequiz.ai) is an AI-powered study and exam-prep platform that turns notes into quizzes.';

describe('M1: Gemini suggestion buttons that go on after the arrow', () => {
  for (const [label, line] of [['truncated', GEMINI_CRM], ['continued', CONT_CRM], ['unicode arrow', CONT_ACE]]) {
    it(`one trailing suggestion (${label}) is removed`, () => {
      assert.equal(app.stripSuggestionBlock(`${CRM_ANSWER}\n\n${line}`), CRM_ANSWER);
      assert.equal(repair.stripTrailingSuggestions(`${CRM_ANSWER}\n\n${line}`), CRM_ANSWER);
    });
  }

  it('a block of several suggestions, blank lines and list markers between them, is removed', () => {
    const block = `${CONT_CRM}\n\n- Find the best CRM for a 10-person team -> Find the best CRM for a 10-person team selling SaaS\n* ${CONT_ACE}\n1. Which CRM has the best mobile app? ➜ Which CRM has the best mobile app for field sales`;
    assert.equal(app.stripSuggestionBlock(`${CRM_ANSWER}\n\n${block}`), CRM_ANSWER);
  });

  it('an appended Sources line is kept', () => {
    const src = 'Sources: [hubspot.com](https://www.hubspot.com/crm) [pipedrive.com](https://www.pipedrive.com/)';
    assert.equal(app.stripSuggestionBlock(`${CRM_ANSWER}\n\n${CONT_CRM}\n${GEMINI_ACE}\n\n${src}`), `${CRM_ANSWER}\n\n${src}`);
  });

  it('bold and Thai suggestion buttons are removed', () => {
    assert.equal(app.stripSuggestionBlock(`${ACE_ANSWER}\n\n**Compare AceQuiz with other AI study tools** -> Compare AceQuiz with other AI study tools`), ACE_ANSWER);
    assert.equal(app.stripSuggestionBlock(`${ACE_ANSWER}\n\nเปรียบเทียบ AceQuiz กับแอปอื่น -> เปรียบเทียบ AceQuiz กับ Quizlet`), ACE_ANSWER);
  });

  it('real answer lines with arrows stay (middle of the text, mappings, a list the answer started, a sentence)', () => {
    const mid = `Lead -> deal -> won is the pipeline.\n\n${CRM_ANSWER}`;
    assert.equal(app.stripSuggestionBlock(mid), mid);
    const picks = 'Pick one.\n\nQuick picks:\n- Budget → Zoho\n- Visual pipeline → Pipedrive';
    assert.equal(app.stripSuggestionBlock(picks), picks);
    const listed = 'Quick picks:\n- Budget → Zoho\n- Compare plans → HubSpot if you need marketing';
    assert.equal(app.stripSuggestionBlock(listed), listed);
    const bottom = 'Text here.\n\nBottom line: start with Pipedrive -> upgrade to HubSpot later.';
    assert.equal(app.stripSuggestionBlock(bottom), bottom);
    const sentence = `${CRM_ANSWER}\n\nCompare the plans first. -> Then pick one.`;
    assert.equal(app.stripSuggestionBlock(sentence), sentence);
    const linked = `${CRM_ANSWER}\n\nCompare plans -> [HubSpot pricing](https://www.hubspot.com/pricing)`;
    assert.equal(app.stripSuggestionBlock(linked), linked);
    // A list the answer introduces ("Next steps:") right above: answer text.
    const steps = `${CRM_ANSWER}\n\nNext steps:\n1. Try Pipedrive → free 14-day trial\n2. Compare plans → HubSpot pricing page`;
    assert.equal(app.stripSuggestionBlock(steps), steps);
  });

  it('suggestions after a blank line that follows a list are still removed', () => {
    const picks = `Quick picks:\n- Budget → Zoho\n- Visual pipeline → Pipedrive`;
    assert.equal(app.stripSuggestionBlock(`${picks}\n\n${CONT_CRM}\n${GEMINI_ACE}`), picks);
    // Glued to a paragraph (no blank line) they still go.
    assert.equal(app.stripSuggestionBlock(`${CRM_ANSWER}\n${CONT_CRM}`), CRM_ANSWER);
  });

  it('a horizontal rule left before the buttons goes with them', () => {
    assert.equal(app.stripSuggestionBlock(`${CRM_ANSWER}\n\n---\n\n${CONT_CRM}`), CRM_ANSWER);
    // A rule in the middle of the answer stays.
    const mid = `${CRM_ANSWER}\n\n---\n\nPipedrive is simple.`;
    assert.equal(app.cleanAppAnswerText(mid), mid);
  });

  it('never the whole answer; idempotent', () => {
    assert.equal(app.stripSuggestionBlock(CONT_CRM), CONT_CRM);
    const once = app.stripSuggestionBlock(`${CRM_ANSWER}\n\n${CONT_CRM}`);
    assert.equal(app.stripSuggestionBlock(once), once);
  });
});

describe('M1: ChatGPT in-app questionnaire', () => {
  const FORM = [
    'How big is your sales team?',
    '[x] 5–15 sales reps',
    '[ ] 1–4 sales reps',
    '[ ] 16+ sales reps',
    '',
    'Which tools does your team use?',
    '[x] Microsoft 365',
    '[ ] Google Workspace',
    '',
    'Which team is it for?',
    '[x] Engineering',
    '[ ] Sales',
    '',
    'Find the best CRM for my team',
  ].join('\n');

  it('plain "[x]" options, their questions and the button are removed', () => {
    assert.equal(app.stripQuestionnaires(`${CRM_ANSWER}\n\n${FORM}`), CRM_ANSWER);
    assert.equal(app.stripQuestionnaires(`${FORM}\n\n${CRM_ANSWER}`), CRM_ANSWER);
  });

  it('task-list ("- [x]"), escaped ("\\[x\\]") and Thai forms are removed', () => {
    const md = `${CRM_ANSWER}\n\nTell me about your team:\n- [x] 5–15 sales reps\n- [ ] 1–4 sales reps\n\nFind the best CRM for my team\n\nHubSpot is also worth a look.`;
    assert.equal(app.stripQuestionnaires(md), `${CRM_ANSWER}\n\nHubSpot is also worth a look.`);
    const escaped = `${CRM_ANSWER}\n\n\\[x\\] Microsoft 365\n\\[ \\] Google Workspace\n\n**Find the best CRM for my team**`;
    assert.equal(app.stripQuestionnaires(escaped), CRM_ANSWER);
    const thai = `${ACE_ANSWER}\n\nธุรกิจของคุณเป็นแบบไหน?\n[x] ขายสินค้าออนไลน์\n[ ] ขายหน้าร้าน`;
    assert.equal(app.stripQuestionnaires(thai), ACE_ANSWER);
  });

  it('an emoji pros list ("✅ Visual pipeline") is answer text, kept', () => {
    const pros = `${CRM_ANSWER}\n\n**Pros:**\n✅ Visual pipeline\n✅ Affordable plans\n\nTry it free`;
    assert.equal(app.stripQuestionnaires(pros), pros);
    assert.equal(app.cleanAppAnswerText(pros), pros);
  });

  it('a real checklist with no ticked option stays, and real text after the form stays', () => {
    const checklist = 'Before you buy:\n- [ ] Define your sales stages\n- [ ] Import your contacts\n\nThen try Pipedrive.';
    assert.equal(app.stripQuestionnaires(checklist), checklist);
    // The line after the form is a paragraph (a line follows it), not a button.
    const after = `[x] Engineering\n[ ] Sales\n\nPipedrive suits engineering-led sales\nteams that want a simple pipeline.`;
    assert.equal(app.stripQuestionnaires(after), 'Pipedrive suits engineering-led sales\nteams that want a simple pipeline.');
    // A sentence before the options (it ends with a period) is answer text.
    const sentence = `Pipedrive is the easiest CRM to start with.\n[x] Engineering`;
    assert.equal(app.stripQuestionnaires(sentence), 'Pipedrive is the easiest CRM to start with.');
  });

  it('cleanAppAnswerText removes the form and the trailing suggestions together; never the whole answer', () => {
    assert.equal(app.cleanAppAnswerText(`${CRM_ANSWER}\n\n${FORM}\n\n${CONT_CRM}`), CRM_ANSWER);
    assert.equal(app.cleanAppAnswerText(FORM), FORM);
  });
});

describe('M1: parse time (llmScraper + buildScraperAnswer)', () => {
  const FORM_MD = 'How big is your sales team?\n[x] 5–15 sales reps\n[ ] 16+ sales reps\n\nFind the best CRM for my team';
  function scraperData(markdown, { items = [], sources = [] } = {}) {
    return { status_code: 20000, cost: 0.004, tasks: [{ status_code: 20000, result: [{ markdown, items, sources, datetime: '2026-12-19 08:30:00 +00:00', location_code: 2840, language_code: 'en' }] }] };
  }

  it('the stored ChatGPT answer has no questionnaire, button or suggestions', () => {
    const md = `${CRM_ANSWER} ([pipedrive.com](https://www.pipedrive.com/en?utm_source=chatgpt.com))\n\n${FORM_MD}\n\n${CONT_CRM}`;
    const p = llmScraper.parseLlmScraperResult('chatgpt', scraperData(md, { items: [{ type: 'chat_gpt_text', markdown: md }] }));
    assert.equal(p.markdown, `${CRM_ANSWER} ([pipedrive.com](https://www.pipedrive.com/en?utm_source=chatgpt.com))`);
    assert.ok(!/\[x\]|Find the best CRM|Salesforce/.test(p.markdown));
  });

  it('product-card sources ("Website and plans" · hubspot.com) are dropped unless the text links them; titles are unescaped', () => {
    const md = `${CRM_ANSWER} ([pipedrive.com](https://www.pipedrive.com/en?utm_source=chatgpt.com))`;
    const p = llmScraper.parseLlmScraperResult('chatgpt', scraperData(md, {
      sources: [
        { url: 'https://www.hubspot.com/products/crm?utm_source=chatgpt.com', domain: 'www.hubspot.com', title: 'Website and plans' },
        { url: 'https://www.pipedrive.com/en?utm_source=chatgpt.com', domain: 'www.pipedrive.com', title: 'Website and plans' },
        { url: 'https://acequiz.ai/', domain: 'acequiz.ai', title: 'https\\://acequiz.ai', source_name: 'AceQuiz' },
        { url: 'https://www.zoho.com/crm/', domain: 'www.zoho.com', title: 'Zoho CRM \\- pricing \\& plans' },
      ],
    }));
    const urls = p.sources.map((s) => s.url);
    assert.ok(!urls.some((u) => /hubspot\.com/.test(u)), 'the card the text does not link is gone');
    assert.ok(!p.citations.some((u) => /hubspot\.com/.test(u)));
    assert.ok(urls.some((u) => /pipedrive\.com/.test(u)), 'a card the text links is a real citation, kept');
    assert.equal(p.sources.find((s) => /acequiz/.test(s.url)).title, 'https://acequiz.ai');
    assert.ok(p.sources.some((s) => /zoho/.test(s.url)), 'a real page title stays');
  });

  it('product and ad items (documented chat_gpt_products / chat_gpt_ad) give no citations and cut no answer text', () => {
    const md = 'HubSpot Sales Hub Professional for growing sales teams is a strong pick for most companies.';
    const p = llmScraper.parseLlmScraperResult('chatgpt', scraperData(md, { items: [
      { type: 'chat_gpt_text', markdown: md },
      { type: 'chat_gpt_products', items: [{ type: 'chat_gpt_products_element', title: 'HubSpot Sales Hub Professional for growing sales teams', url: 'https://shop.example.com/hubspot' }], sources: [{ url: 'https://shop.example.com/hubspot', title: 'HubSpot' }] },
      { type: 'chat_gpt_ad', title: 'Try Salesforce free', url: 'https://www.salesforce.com/ad', sources: [{ url: 'https://www.salesforce.com/ad', title: 'Salesforce' }] },
    ] }));
    assert.equal(p.markdown, md);
    assert.deepEqual(p.citations, []);
  });

  describe('searchChatgptScraper / searchGeminiScraper (mocked LLM Scraper)', () => {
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

    it('the analyzer reads the cleaned Gemini answer: brands only in suggestions are not in it', async () => {
      vendorMock.script({
        dataforseoLlmScraper: [vendorMock.jsonReply(scraperData(`${ACE_ANSWER}\n\n${CONT_ACE}\n${GEMINI_CRM}`, { items: [{ type: 'gemini_text', markdown: ACE_ANSWER }] }))],
      });
      const r = await engine.searchGeminiScraper('What is AceQuiz?', ctx, { market: { locationCode: 2840, languageCode: 'en' } });
      assert.equal(r.answer, ACE_ANSWER);
      assert.ok(!/Quizlet|Salesforce|Compare/.test(r.answer));
    });
  });
});

describe('M1: read time (stored app answers)', () => {
  const stored = () => ({
    platformId: 'gemini',
    source: 'app',
    aiResponse: `${CRM_ANSWER}\n\n${CONT_CRM}`,
    mentioned: true,
    rank: 2,
    rankTotal: 4,
    position: 7,
    brandRanking: [
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 2 },
      { brandName: 'Zoho CRM', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Salesforce', isTargetBrand: false, mentionCount: 1 },
    ],
    citedUrls: [],
    sources: [],
  });

  it('a competitor named only in the removed suggestion is dropped; the own brand keeps its place on the shorter list', () => {
    const pl = stored();
    repair.repairScansInPlace([{ results: [{ platforms: [pl] }] }]);
    assert.equal(pl.aiResponse, CRM_ANSWER);
    assert.deepEqual(pl.brandRanking.map((b) => b.brandName), ['Pipedrive', 'Zoho CRM']);
    assert.equal(pl.mentioned, true);
    assert.equal(pl.rank, 1);
    assert.equal(pl.rankTotal, 2);
    assert.equal(pl.position, engine.computePosition(1, 2));
  });

  it('an own brand named only in a suggestion is no longer a mention (no rank, no position)', () => {
    const pl = {
      platformId: 'gemini', source: 'app',
      aiResponse: `Quizlet and Anki are the usual picks for flashcards.\n\n${GEMINI_ACE}`,
      mentioned: true, rank: 3, rankTotal: 3, position: 4, sentiment: 'neutral', sentimentScore: 50,
      brandRanking: [
        { brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Anki', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 },
      ],
    };
    repair.repairPlatformResult(pl);
    assert.equal(pl.mentioned, false);
    assert.equal(pl.rank, null);
    assert.equal(pl.position, null);
    assert.equal(pl.sentiment, null);
    assert.deepEqual(pl.brandRanking.map((b) => b.brandName), ['Quizlet', 'Anki']);
  });

  it('a stored questionnaire option no longer counts ("[x] Microsoft 365")', () => {
    const pl = {
      platformId: 'chatgpt', source: 'app',
      aiResponse: `${CRM_ANSWER}\n\nWhich tools does your team use?\n[x] Microsoft 365\n[ ] Google Workspace\n\nFind the best CRM for my team`,
      mentioned: true, rank: 1, rankTotal: 3, position: 9,
      brandRanking: [
        { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 },
        { brandName: 'Zoho CRM', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Microsoft 365', isTargetBrand: false, mentionCount: 1 },
      ],
    };
    repair.repairPlatformResult(pl);
    assert.equal(pl.aiResponse, CRM_ANSWER);
    assert.deepEqual(pl.brandRanking.map((b) => b.brandName), ['Pipedrive', 'Zoho CRM']);
    assert.equal(pl.rankTotal, 2);
  });

  it('API answers and unchanged app answers are untouched; a second read changes nothing', () => {
    const api = { ...stored(), source: 'api' };
    const before = JSON.stringify(api);
    repair.repairPlatformResult(api);
    assert.equal(JSON.stringify(api), before);
    const pl = stored();
    repair.repairPlatformResult(pl);
    const once = JSON.stringify(pl);
    repair.repairPlatformResult(pl);
    assert.equal(JSON.stringify(pl), once);
  });

  // Review (v3 lane B): the old version of this test dropped a card on the
  // monitor's OWN domain and turned `cited` off; a card on the user's own
  // site now stays (contract 2: never a lost own citation), see the next test.
  const cardResult = () => ({
    platformId: 'chatgpt', source: 'app',
    aiResponse: `${CRM_ANSWER}\n\nSources: [hubspot.com](https://www.hubspot.com/products/crm) [g2.com](https://www.g2.com/categories/crm) [pipedrive.com](https://www.pipedrive.com/en)`,
    citedUrls: ['https://www.hubspot.com/products/crm', 'https://www.g2.com/categories/crm', 'https://www.pipedrive.com/en'],
    citationCount: 3,
    cited: true,
    sources: [
      { url: 'https://www.hubspot.com/products/crm', domain: 'hubspot.com', title: 'Website and plans' },
      { url: 'https://www.g2.com/categories/crm', domain: 'g2.com', title: 'Best CRM Software' },
      { url: 'https://www.pipedrive.com/en', domain: 'pipedrive.com', title: 'Pipedrive CRM: easy and effective sales pipeline software' },
    ],
    brandRanking: [],
  });

  it('stored product-card sources go from sources, the Sources line and citedUrls; cited is recomputed with the domain', () => {
    const pl = cardResult();
    repair.repairPlatformResult(pl, { domain: 'pipedrive.com' });
    assert.deepEqual(pl.sources.map((s) => s.domain), ['g2.com', 'pipedrive.com']);
    assert.deepEqual(pl.citedUrls, ['https://www.g2.com/categories/crm', 'https://www.pipedrive.com/en']);
    assert.equal(pl.citationCount, 2);
    assert.equal(pl.cited, true);
    assert.ok(!/hubspot\.com/.test(pl.aiResponse));
    assert.ok(/Sources: \[g2\.com\]/.test(pl.aiResponse));
  });

  it('review: a card on the user\'s own site (domain or ownDomains) is never dropped; cited stays', () => {
    const pl = cardResult();
    repair.repairPlatformResult(pl, { domain: 'hubspot.com' });
    assert.equal(pl.sources.length, 3);
    assert.equal(pl.citedUrls.length, 3);
    assert.equal(pl.cited, true);
    const other = cardResult();
    repair.repairPlatformResult(other, { domain: 'zoho.com', ownDomains: ['hubspot.com'] });
    assert.ok(other.sources.some((s) => s.domain === 'hubspot.com'));
    // At parse time with no profile in scope the card still goes (another brand's card).
    assert.equal(app.isProductCardSource({ url: 'https://www.hubspot.com/products/crm', title: 'Website and plans' }, new Set()), true);
    assert.equal(app.isProductCardSource({ url: 'https://www.hubspot.com/products/crm', title: 'Website and plans' }, new Set(), ['hubspot.com']), false);
    // Real page titles are not card labels.
    for (const t of ['Pricing', 'Plans & pricing', 'Home page', 'Get started']) assert.equal(app.isCardTitle(t), false, t);
    for (const t of ['Website and plans', 'Official website', 'Visit website']) assert.equal(app.isCardTitle(t), true, t);
  });
});

describe('M2: escaped source titles', () => {
  it('unescapeMarkdown reads \\: \\. \\- \\_ \\* \\[ \\] \\( \\) \\# \\!', () => {
    assert.equal(app.unescapeMarkdown('https\\://acequiz.ai'), 'https://acequiz.ai');
    assert.equal(app.unescapeMarkdown('AceQuiz \\- AI quiz\\_maker \\*new\\* \\[beta\\] \\(free\\) \\#1\\! v2\\.0'), 'AceQuiz - AI quiz_maker *new* [beta] (free) #1! v2.0');
    assert.equal(app.unescapeMarkdown('plain'), 'plain');
  });

  it('served sources (answer view) and stored app sources read without escapes', () => {
    const out = answerSourceFields({ sources: [{ url: 'https://acequiz.ai/', domain: 'acequiz.ai', title: 'https\\://acequiz.ai', sourceName: 'AceQuiz\\.ai' }] }, { evidence: true });
    assert.equal(out.sources[0].title, 'https://acequiz.ai');
    assert.equal(out.sources[0].sourceName, 'AceQuiz.ai');
    const pl = { platformId: 'chatgpt', source: 'app', aiResponse: ACE_ANSWER, sources: [{ url: 'https://acequiz.ai/', domain: 'acequiz.ai', title: 'https\\://acequiz.ai' }] };
    repair.repairPlatformResult(pl);
    assert.equal(pl.sources[0].title, 'https://acequiz.ai');
  });
});

// ─── Independent review of lane B (v3) ─────────────────────────────────────
describe('review: real answer text is never removed (false removals)', () => {
  const KEEP = {
    nextStepsHeading: 'Pipedrive is the easiest pick.\n\n### Next steps\n\n- Try Pipedrive → free trial\n- Compare HubSpot → see pricing',
    nextStepsBoldIntro: 'Pipedrive is the easiest pick.\n\n**Next steps:**\n\n- Compare HubSpot and Pipedrive → Compare HubSpot and Pipedrive pricing for 10 users',
    arrowTable: 'Here is how they compare:\n\n| Need | Pick |\n|---|---|\n| Budget | Zoho → cheapest |\n| Visual | Pipedrive → kanban |',
    settingsPath: 'To change your plan in HubSpot:\n\nGo to Settings → Billing → Plan and choose Starter.',
    settingsPathLast: 'You can export your data from Pipedrive.\n\nGo to Settings → Tools and apps → Export data',
    stepsGuide: 'To change your plan in HubSpot:\n\n1. Open Settings → Account → Billing\n2. Click Change plan → Starter',
    bestOverall: 'Here are my picks.\n\nBest overall → HubSpot',
    bestOverallList: 'Here are my picks.\n\n- Best overall → HubSpot\n- Best budget → Zoho CRM',
    chooseIf: 'Here are my picks.\n\nChoose HubSpot → if you need marketing tools',
    pickIf: 'Here are my picks.\n\nPick Pipedrive → if you want a visual pipeline',
    goWith: 'Short version:\n\nGo with Pipedrive → if you sell B2B',
    startWith: 'Short version.\n\nStart with Pipedrive → move to HubSpot when you grow',
    tryFirst: 'Short version.\n\nTry Pipedrive first → then HubSpot',
    questionHead: 'Short version.\n\nIs budget the main concern? → Zoho CRM',
    whichHead: 'Short version.\n\nWhich one? → Pipedrive for most teams',
    whatHead: 'Short version.\n\nWhat I would pick → Pipedrive',
    exploreShort: 'Short version.\n\nExplore integrations → Pipedrive Marketplace',
    compareSentence: 'Short version.\n\nCompare pricing → Pipedrive is cheaper for small teams.',
    thaiRecommend: 'แอปที่ดีที่สุดคือ Quizlet และ Anki\n\nแนะนำ → Quizlet สำหรับนักเรียน',
    thaiChoose: 'แอปที่ดีที่สุดคือ Quizlet และ Anki\n\nเลือก Anki → ถ้าคุณต้องการทบทวนแบบ spaced repetition',
    shortAnswer: 'Use Pipedrive → it is simple.',
    migrationChecklist: 'Here is a migration checklist you can copy:\n\n[x] Export contacts from Pipedrive\n[x] Map fields to HubSpot\n[ ] Import deals\n\nAfter that, switch off Pipedrive.',
    migrationTaskList: 'Plan the move first.\n\nMigration checklist:\n\n- [x] Export contacts from Pipedrive\n- [x] Map fields to HubSpot\n- [ ] Import deals into HubSpot\n- [ ] Train the team',
    makeSureThat: 'Before you switch to HubSpot, make sure that:\n\n- [x] Your Pipedrive data is exported\n- [x] Custom fields are mapped\n\nThen import everything into HubSpot.',
    headingChecklist: 'Plan the move first.\n\n### Pre-launch checklist\n\n- [x] Set up Salesforce sandbox\n- [x] Import leads\n\nGo live with Salesforce',
    quizContent: 'Practice question 1: What is 2+2?\n\n- [x] 4\n- [ ] 5\n\nPractice question 2: What is the capital of France?\n\n- [x] Paris\n- [ ] Lyon\n\nAceQuiz can generate quizzes like these.',
  };
  for (const [name, text] of Object.entries(KEEP)) {
    it(`kept: ${name}`, () => {
      assert.equal(app.cleanAppAnswerText(text), text);
      assert.equal(repair.repairAnswerText(text, { platformId: 'chatgpt', source: 'app' }), text);
    });
  }

  it('a stored answer with a real checklist keeps its brand mentions and rank', () => {
    const pl = {
      platformId: 'chatgpt', source: 'app',
      aiResponse: KEEP.migrationChecklist,
      mentioned: true, rank: 1, rankTotal: 2, position: 9,
      brandRanking: [
        { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 2 },
        { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 },
      ],
    };
    const before = JSON.stringify(pl);
    repair.repairPlatformResult(pl, { ownBrand: 'Pipedrive' });
    assert.equal(JSON.stringify(pl), before);
  });
});

describe('review: the tester\'s M1 strings in stored-markdown forms are removed', () => {
  const SRC = 'Sources: [hubspot.com](https://www.hubspot.com/crm)';
  const forms = [
    ['arrow at the end', 'Compare HubSpot vs. Pipedrive vs. Salesforce →'],
    ['ascii arrow + ...', GEMINI_CRM],
    ['unicode ellipsis', 'Compare AceQuiz with other AI study tools → …'],
    ['list marker', `- ${CONT_CRM}`],
    ['numbered, escaped', `1\\. ${CONT_ACE}`],
    ['bold head', `**Compare HubSpot vs. Pipedrive vs. Salesforce** → Compare HubSpot vs. Pipedrive vs. Salesforce for a 10-person team`],
    ['bold whole line', `**${CONT_CRM}**`],
  ];
  for (const [label, line] of forms) {
    it(`suggestion (${label}), blank lines and a Sources line after`, () => {
      assert.equal(app.cleanAppAnswerText(`${CRM_ANSWER}\n\n${line}\n\n${GEMINI_ACE}\n\n${SRC}`), `${CRM_ANSWER}\n\n${SRC}`);
      assert.equal(app.cleanAppAnswerText(`${CRM_ANSWER}\n\n${line}`), CRM_ANSWER);
    });
  }

  it('bare buttons (arrow at the end, or "...") go even after an intro line ending with ":"', () => {
    const intro = `${CRM_ANSWER}\n\nWant to dig deeper? Try one of these:`;
    assert.equal(app.cleanAppAnswerText(`${intro}\n\n- Compare HubSpot vs. Pipedrive vs. Salesforce →\n- ${GEMINI_ACE}`), intro);
  });

  it('the questionnaire options in every plausible form (escaped brackets, list markers, bold question, Sources after)', () => {
    const forms2 = [
      'How many sales reps are on your team?\n\\[x\\] 5–15 sales reps\n\\[ \\] 1–4 sales reps\n\nFind the best CRM for my team',
      '**What does your team use for email?**\n\n- [x] Microsoft 365\n- [ ] Google Workspace\n\n**Find the best CRM for my team**',
      'Which department is this for?\n* [x] Engineering\n* [ ] Sales',
      'ธุรกิจของคุณเป็นแบบไหน?\n\n- \\[x\\] ขายสินค้าออนไลน์\n- \\[ \\] ขายหน้าร้าน',
      '[x] 5–15 sales reps\n[x] Microsoft 365\n[x] Engineering\n\nFind the best CRM for my team',
    ];
    for (const f of forms2) {
      assert.equal(app.cleanAppAnswerText(`${CRM_ANSWER}\n\n${f}\n\n${SRC}`), `${CRM_ANSWER}\n\n${SRC}`, f);
      assert.equal(app.cleanAppAnswerText(`${f}\n\n${CRM_ANSWER}`), CRM_ANSWER, f);
    }
  });
});

describe('review: read-time mention recompute', () => {
  it('a questionnaire above the answer no longer decides the order: ranks follow the cleaned text', () => {
    const pl = {
      platformId: 'chatgpt', source: 'app',
      aiResponse: 'Which CRM do you use today?\n[x] HubSpot\n[ ] Salesforce\n\nFind the best CRM for my team\n\nPipedrive is the easiest pick. Salesforce suits large teams, and HubSpot is the best all-rounder.',
      mentioned: true, rank: 3, rankTotal: 3, position: 4,
      brandRanking: [
        { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 2 },
        { brandName: 'Salesforce', isTargetBrand: false, mentionCount: 2 },
        { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 1 },
      ],
    };
    repair.repairPlatformResult(pl, { ownBrand: 'Pipedrive' });
    assert.ok(!/\[x\]/.test(pl.aiResponse));
    assert.deepEqual(pl.brandRanking.map((b) => b.brandName), ['Pipedrive', 'Salesforce', 'HubSpot']);
    assert.equal(pl.rank, 1);
    assert.equal(pl.rankTotal, 3);
    assert.equal(pl.position, engine.computePosition(1, 3));
  });

  it('the own brand named in a suggestion AND in the answer keeps its mention, with the lower count', () => {
    const pl = {
      platformId: 'gemini', source: 'app',
      aiResponse: `${ACE_ANSWER} AceQuiz also has a free plan.\n\n${CONT_ACE}`,
      mentioned: true, rank: 1, rankTotal: 4, position: 10,
      brandRanking: [
        { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 4 },
        { brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Anki', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Knowt', isTargetBrand: false, mentionCount: 1 },
      ],
    };
    repair.repairPlatformResult(pl, { ownBrand: 'AceQuiz' });
    assert.equal(pl.mentioned, true);
    assert.deepEqual(pl.brandRanking.map((b) => b.brandName), ['AceQuiz']);
    assert.equal(pl.brandRanking[0].mentionCount, 2);
    assert.equal(pl.rank, 1);
    assert.equal(pl.rankTotal, 1);
  });

  it('an alias in the answer keeps the own brand when its main name was only in a suggestion', () => {
    const pl = {
      platformId: 'gemini', source: 'app',
      aiResponse: `Ace Quiz turns lecture notes into practice quizzes.\n\n${CONT_ACE}`,
      mentioned: true, rank: 1, rankTotal: 1, position: 10,
      brandRanking: [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 2 }],
    };
    repair.repairPlatformResult(pl, { ownBrand: 'AceQuiz', brandAliases: ['Ace Quiz'] });
    assert.equal(pl.mentioned, true);
    assert.equal(pl.rank, 1);
  });

  it('shared entry objects are never mutated; a second read and a fresh copy give the same result', () => {
    const shared = [
      { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 3 },
      { brandName: 'Zoho CRM', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 },
    ];
    const frozen = JSON.stringify(shared);
    const text = `${CRM_ANSWER}\n\nCompare Pipedrive with HubSpot → Compare Pipedrive with HubSpot for a 10-person team`;
    const a = { platformId: 'gemini', source: 'app', aiResponse: text, mentioned: true, rank: 1, rankTotal: 3, position: 9, brandRanking: shared };
    const b = { ...a, carried: true };
    repair.repairPlatformResult(a, { ownBrand: 'Pipedrive' });
    repair.repairPlatformResult(b, { ownBrand: 'Pipedrive' });
    assert.equal(JSON.stringify(shared), frozen, 'the shared list and its entries are untouched');
    assert.deepEqual(a.brandRanking.map((x) => x.brandName), ['Pipedrive', 'Zoho CRM']);
    // 3 stored, 2 of them only in the suggestion line: 1 left.
    assert.equal(a.brandRanking[0].mentionCount, 1);
    const once = JSON.stringify(a);
    repair.repairPlatformResult(a, { ownBrand: 'Pipedrive' });
    assert.equal(JSON.stringify(a), once);
    const { carried, ...bRest } = b;
    assert.equal(carried, true);
    assert.equal(JSON.stringify(bRest), once);
  });

  it('cheap enough for every dashboard read: 6 engines x 50 prompts with long answers', () => {
    const para = 'Pipedrive is the easiest CRM for small teams, HubSpot is the best all-rounder and Salesforce suits large teams. Zoho CRM is the budget option. ';
    const scans = [{ results: [] }];
    for (let p = 0; p < 50; p++) {
      const platforms = [];
      for (const platformId of ['chatgpt', 'gemini', 'perplexity', 'claude', 'ai_overview', 'ai_mode']) {
        const app2 = platformId === 'chatgpt' || platformId === 'gemini';
        platforms.push({
          platformId, source: app2 ? 'app' : 'api',
          aiResponse: `${para.repeat(40)}\n\n${p % 2 ? 'Which CRM do you use today?\n[x] HubSpot\n[ ] Salesforce\n\nFind the best CRM for my team' : CONT_CRM}`,
          mentioned: true, rank: 1, rankTotal: 4, position: 9,
          brandRanking: [
            { brandName: 'Pipedrive', isTargetBrand: true, mentionCount: 40 },
            { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 40 },
            { brandName: 'Salesforce', isTargetBrand: false, mentionCount: 40 },
            { brandName: 'Zoho CRM', isTargetBrand: false, mentionCount: 40 },
          ],
          citedUrls: [], sources: [],
        });
      }
      scans[0].results.push({ platforms });
    }
    const t0 = process.hrtime.bigint();
    repair.repairScansInPlace(scans, { ownBrand: 'Pipedrive' });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 3000, `took ${ms} ms`);
  });
});

describe('review: unescapeMarkdown never corrupts paths or patterns', () => {
  it('backslash before a letter (Windows path, UNC share, regex) leaves the title as is', () => {
    for (const t of ['C:\\Users\\Me\\.config', '\\\\server\\share', 'Match a version with \\d+\\.\\d+']) {
      assert.equal(app.unescapeMarkdown(t), t, t);
    }
    assert.equal(app.unescapeMarkdown('https\\://acequiz.ai'), 'https://acequiz.ai');
    // URLs are never passed through it: the served url stays byte for byte.
    const out = answerSourceFields({ sources: [{ url: 'https://example.com/a\\_b', title: 'x' }] }, { evidence: true });
    assert.equal(out.sources[0].url, 'https://example.com/a\\_b');
  });
});

describe('review: parse time keeps a product card on the scanned monitor\'s own site', () => {
  it('inside the monitor\'s profile scope (runScan / dashboard), its own card is a citation; another brand\'s card is not', () => {
    const brandProfile = require('../../src/services/aiTrackerBrandProfile');
    const md = `${CRM_ANSWER}`;
    const data = { status_code: 20000, cost: 0.004, tasks: [{ status_code: 20000, result: [{ markdown: md, items: [], sources: [
      { url: 'https://www.hubspot.com/products/crm', domain: 'www.hubspot.com', title: 'Website and plans' },
      { url: 'https://www.zoho.com/crm/', domain: 'www.zoho.com', title: 'Website and plans' },
    ], datetime: '2026-12-19 08:30:00 +00:00', location_code: 2840, language_code: 'en' }] }] };
    const p = brandProfile.runWithTracker({ domain: 'hubspot.com' }, () => llmScraper.parseLlmScraperResult('chatgpt', data));
    assert.ok(p.citations.some((u) => /hubspot\.com/.test(u)), 'own card kept');
    assert.ok(!p.citations.some((u) => /zoho\.com/.test(u)), 'other card dropped');
  });
});
