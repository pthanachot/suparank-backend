'use strict';
/**
 * Brand Voice & Writer Avatars, round 4 (agency report, sections 4 and 7).
 *
 *  - M10: drafting a voice from client content measures the perspective
 *    (pronouns), the sentence style (average words per sentence), the habits
 *    and the repeated terms from the sample, never from the model.
 *  - M8 / "Never use wins": a word on any never-use list (voice or avatar) is
 *    dropped from every always-use list, a banned base pronoun drops its
 *    family, and the avatar's guide and the sample and test prompts say so.
 *
 * Pure functions only: no network, no DB.
 */
const test = require('node:test');
const assert = require('node:assert');

const {
  parseDraftSettings, analyzeSample, detectPerspective, detectSentenceStyle, detectHabits, repeatedTerms, pronounCounts,
} = require('../src/services/voiceDraftSource');

const BASE = { formality: 35, warmth: 70, humor: 25, technicality: 40, perspective: 'you', sentenceStyle: 'mixed', formattingHabits: [], useWords: [], avoidWords: [] };

// The report's formal third-person sample (about 148 words, no "you" at all).
const FORMAL = [
  'Nimbus CRM consolidates customer records, sales activity and reporting into a structured workspace for small business owners who require dependable oversight of their operations.',
  'The platform presents the sales pipeline as a defined sequence of stages, so that managers can identify where opportunities stall and allocate resources accordingly.',
  'Each stage records auditable figures, which allows small business owners to evaluate performance against targets with a degree of precision that informal spreadsheets rarely provide.',
  'Furthermore, the reporting module calculates ROI for every campaign and attributes revenue to the activities that generated it, thereby supporting decisions grounded in evidence.',
  'Organisations that adopt the system typically report greater operational discipline, as responsibilities are assigned explicitly and progress through the sales pipeline is reviewed at regular intervals.',
  'Accurate ROI reporting, in turn, informs budgeting and staffing decisions across the business.',
].join(' ');

// The report's friendly "we" sample (about 91 words, short sentences).
const FRIENDLY_WE = [
  'Hi folks! We get it.',
  'Your inbox is a mess. Sound familiar?',
  'We built Nimbus to fix that.',
  'Our team hates busywork too.',
  'So we made the boring parts quick.',
  'Log a call in seconds. Track every deal.',
  'We even named a button after a terrible pun.',
  'Our support folks answer fast.',
  'We read every note we get.',
  'Small teams are our favourite people.',
  'We want to grow together with them.',
  'Give our free plan a spin.',
  'We think it will feel like home.',
  'Our door is always open.',
  'We are here when it gets busy.',
  'Thanks for reading, folks.',
].join(' ');

/* ── M10: perspective from the pronouns ───────────────────────────────── */

test('M10: the formal third-person sample gives "they" (no pronoun of either family)', () => {
  const p = detectPerspective(FORMAL);
  assert.strictEqual(p.perspective, 'they');
  assert.deepStrictEqual([p.reader, p.brand], [0, 0]);
  // Even when the model says "you".
  const out = parseDraftSettings('{"formality":85,"warmth":30,"humor":10,"technicality":75,"perspective":"you","useWords":[]}', FORMAL, BASE);
  assert.strictEqual(out.settings.perspective, 'they');
  assert.strictEqual(out.detected.perspective, 'they');
});

test('M10: a "we" sample of short sentences gives "we" and short', () => {
  const out = parseDraftSettings('{"formality":15,"warmth":90,"humor":70,"technicality":10,"sentenceStyle":"mixed","useWords":["sound familiar","terrible pun","grow together","folks"]}', FRIENDLY_WE, BASE);
  assert.strictEqual(out.settings.perspective, 'we');
  assert.strictEqual(out.settings.sentenceStyle, 'short');
  assert.ok(out.detected.averageWords <= 12, `average ${out.detected.averageWords}`);
});

test('M10: the pronoun rule (both 0, 2 and twice the other, a real mix, too few, curly apostrophes, "US")', () => {
  assert.strictEqual(detectPerspective('Teams track deals. Owners read reports.').perspective, 'they');
  assert.strictEqual(detectPerspective('You can track your deals. We help.').perspective, 'you'); // 2 vs 1
  assert.strictEqual(detectPerspective('We track our deals. You can too.').perspective, 'we');
  const mix = detectPerspective('You and your team, we and our team.');
  assert.strictEqual(mix.perspective, null);
  assert.strictEqual(mix.mixed, true);
  const few = detectPerspective('Teams can see what you mean.');
  assert.strictEqual(few.perspective, null);
  assert.strictEqual(few.mixed, false);
  assert.deepStrictEqual(pronounCounts('You’re right, and we’ll see. You’ve got it.'), { reader: 2, brand: 1 });
  // "US" in capitals is the country, not "us".
  assert.deepStrictEqual(pronounCounts('Sales in the US grew. The US market is big.'), { reader: 0, brand: 0 });
  assert.deepStrictEqual(pronounCounts('They told us. It helps us.'), { reader: 0, brand: 2 });
  // A real mix keeps the form's perspective (the base here).
  const out = parseDraftSettings('{"formality":50}', 'You and your team, we and our team. '.repeat(20), { ...BASE, perspective: 'we' });
  assert.strictEqual(out.settings.perspective, 'we');
  assert.strictEqual(out.detected.perspective, null);
  assert.strictEqual(out.detected.perspectiveMixed, true);
});

/* ── M10: sentence style from the average length ──────────────────────── */

test('M10: 12 words or fewer is short, 20 or more is detailed, else mixed (the BrandVoice enum values)', () => {
  assert.strictEqual(detectSentenceStyle('One two three four five six. Seven eight nine ten.').sentenceStyle, 'short');
  const fifteen = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.';
  assert.strictEqual(detectSentenceStyle(`${fifteen} ${fifteen}`).sentenceStyle, 'mixed');
  const long = `${fifteen.replace('.', '')} sixteen seventeen eighteen nineteen twenty twentyone.`;
  assert.strictEqual(detectSentenceStyle(`${long} ${long}`).sentenceStyle, 'detailed');
  assert.strictEqual(detectSentenceStyle(FORMAL).sentenceStyle, 'detailed');
});

/* ── M10: always-use only what the sample repeats ─────────────────────── */

test('M10: one-off phrases like "terrible pun" are not kept; repeated ones are', () => {
  const terms = repeatedTerms(FRIENDLY_WE, ['sound familiar', 'terrible pun', 'grow together', 'folks']);
  assert.ok(!terms.includes('terrible pun'));
  assert.ok(!terms.includes('sound familiar'));
  assert.ok(!terms.includes('grow together'));
  assert.ok(terms.includes('folks')); // 3 times
});

test('M10: the formal sample keeps the client\'s repeated terms, not the model\'s one-offs', () => {
  const model = ['consolidates', 'structured workspace', 'auditable figures', 'defined sequence', 'operational discipline'];
  const out = parseDraftSettings(`{"formality":85,"useWords":${JSON.stringify(model)}}`, FORMAL, BASE);
  for (const t of model) assert.ok(!out.settings.useWords.includes(t), `${t} is a one-off`);
  assert.ok(out.settings.useWords.includes('small business owners'), out.settings.useWords.join('|'));
  assert.ok(out.settings.useWords.includes('sales pipeline'), out.settings.useWords.join('|'));
  assert.ok(out.settings.useWords.includes('ROI'), out.settings.useWords.join('|'));
  // Not the pieces of a longer repeated phrase, and not a proper name.
  assert.ok(!out.settings.useWords.includes('small business'));
  assert.ok(!out.settings.useWords.includes('business owners'));
  assert.ok(out.settings.useWords.every((w) => !/nimbus/i.test(w)));
  assert.ok(out.settings.useWords.length <= 5);
});

test('M10: model terms count plurals and any case as the same word, whole words only', () => {
  const text = 'The sales pipelines grew. Each Sales Pipeline was reviewed. A pipe line is not one.';
  assert.deepStrictEqual(repeatedTerms(text, ['sales pipeline']), ['sales pipeline']);
  assert.deepStrictEqual(repeatedTerms('A pipeline. Pipelines.', ['pipe']), []);
  // Nothing repeats: nothing is drafted (the page then leaves Always use as it is).
  assert.deepStrictEqual(repeatedTerms('Every word here appears once only, with no repeats at all.', ['repeats']), []);
});

test('M10: at most 5 terms, model terms first', () => {
  const text = 'red apple green pear blue plum gold fig pink kiwi teal lime. '.repeat(3);
  const terms = repeatedTerms(text, ['teal lime']);
  assert.strictEqual(terms.length, 5);
  assert.strictEqual(terms[0], 'teal lime');
});

/* ── M10: habits only when the sample shows them ──────────────────────── */

test('M10: habits are added only when the sample shows them', () => {
  assert.deepStrictEqual(detectHabits(FORMAL), []);
  const numbered = 'Steps to start.\n1. Import the contacts.\n2. Set the stages.\n3. Invite the team.';
  assert.ok(detectHabits(numbered).includes('numbered-lists'));
  const questions = '## Why track deals?\nBecause deals slip away.\n## How long does setup take?\nAbout an hour.';
  assert.ok(detectHabits(questions).includes('questions-as-headings'));
  const bold = '**Start small.** Import one list.\n\n**Then grow.** Add the team later.';
  assert.ok(detectHabits(bold).includes('bold-openers'));
  const short = 'One idea here. Then another.\n\nA second paragraph. Short too.\n\nA third one. Still short. Done.';
  assert.ok(detectHabits(short).includes('short-paragraphs'));
  const long = 'One. Two. Three. Four.\n\nA. B.\n\nC. D.';
  assert.ok(!detectHabits(long).includes('short-paragraphs'));
  const out = parseDraftSettings('{"formality":40,"formattingHabits":["bold-openers"]}', `${numbered} ${'More words here. '.repeat(10)}`, BASE);
  assert.deepStrictEqual(out.settings.formattingHabits, ['numbered-lists']);
});

test('M10: analyzeSample reports what it measured', () => {
  const a = analyzeSample(FRIENDLY_WE);
  assert.strictEqual(a.perspective.perspective, 'we');
  assert.strictEqual(a.sentenceStyle, 'short');
  assert.ok(a.sentences > 10);
});

/* ── M8 and "Never use wins" (sessionVoice, the guides, the prompts) ──── */

const { sessionVoicePayload } = require('../src/services/sessionVoice');
const { generateAvatarMarkdown } = require('../src/services/brandVoiceMarkdown');
const { checkVoiceOutput } = require('../src/services/voiceOutputCheck');
const controller = require('../src/controllers/brandVoiceController');

const { buildTestSystemPrompt, buildPreviewSystemPrompt } = controller._test;

// The report's Voice B and avatar Dana (section 3).
const VOICE_B = {
  name: 'Nimbus CRM - Friendly Team',
  settings: {
    formality: 15, warmth: 90, humor: 75, technicality: 15, perspective: 'we', sentenceStyle: 'short',
    formattingHabits: ['questions-as-headings', 'short-paragraphs', 'no-intro-filler'],
    useWords: ['folks', 'heads-up'],
    avoidWords: ['Leverage', 'seamless', 'game-changer', 'cheap', 'you', 'your', 'utilize', 'robust', 'ascertain', 'facilitate', 'crucial'],
  },
};
const DANA = {
  name: 'Dana Reyes',
  writingQuirks: 'Basketball analogies. A "Dana\'s take:" line at the end of each section.',
  openingStyle: 'contrarian',
  sample: 'You don\'t need the fanciest playbook. You need the one your team actually runs.',
  vocabulary: { uses: ['full-court press', 'yours', 'your'], avoids: ['folks', 'synergy'] },
};

test('Never use wins: a word on either never-use list leaves every always-use list', () => {
  const { rules } = sessionVoicePayload(VOICE_B, DANA);
  // The voice's "folks" is on Dana's never-use list; "your" and "yours" are
  // forms of the "you" the voice bans.
  assert.deepStrictEqual(rules.useWords, ['heads-up', 'full-court press']);
  for (const w of ['you', 'your', 'folks', 'synergy']) assert.ok(rules.avoidWords.includes(w), w);
  assert.strictEqual(rules.perspective, 'we');
});

test('Never use wins keeps the round 3 pronoun rules: own family, contractions, "let\'s", "US"', () => {
  const we = (avoidWords, useWords) => sessionVoicePayload({ settings: { ...VOICE_B.settings, avoidWords, useWords } }, null).rules.useWords || [];
  // The voice's own perspective family is never banned ("we" voice, "us" is own).
  assert.deepStrictEqual(we(['us'], ['our', 'we']), ['our', 'we']);
  // A contraction or "let's" bans only itself.
  assert.deepStrictEqual(we(["let's"], ['our', "let's"]), ['our']);
  assert.deepStrictEqual(we(["you're"], ['your', "you're"]), ['your']);
  // A base pronoun of another person bans its family, contractions too.
  assert.deepStrictEqual(we(['you'], ["you're", 'yourself', 'heads-up']), ['heads-up']);
  // "US" in capitals is the country: "you" or "they" voices that ban "us" keep it.
  const they = sessionVoicePayload({ settings: { ...VOICE_B.settings, perspective: 'they', avoidWords: ['us', 'we'], useWords: ['US', 'our'] } }, null).rules;
  assert.deepStrictEqual(they.useWords, ['US']);
});

test('M8: the guides say Never use wins, and the avatar never changes the perspective', () => {
  const { content } = sessionVoicePayload(VOICE_B, DANA);
  assert.match(content, /Never use wins: a word on any Never use list/);
  assert.match(content, /It never changes the brand voice's perspective/);
  assert.doesNotMatch(content, /except where this profile overrides them/);
  // The avatar's always-use list in the guide holds no banned word.
  const avatarPart = content.split('# Writer Avatar: Dana Reyes')[1];
  assert.ok(avatarPart);
  assert.doesNotMatch(avatarPart.split('Never Uses')[0] + (avatarPart.split('Always Uses')[1] || ''), /- "your?s?"/);
  assert.match(generateAvatarMarkdown(DANA), /Do not copy a word a Never use list bans/);
  assert.doesNotMatch(content, /—/);
});

test('M8: the avatar test and the samples get the voice\'s never-use words and perspective as hard rules', () => {
  const { content, rules } = sessionVoicePayload(VOICE_B, DANA);
  for (const prompt of [buildTestSystemPrompt(content, 'write', rules), buildPreviewSystemPrompt(content, rules)]) {
    assert.match(prompt, /Never use these, in any form[^\n]*"you"[^\n]*"your"/);
    assert.match(prompt, /every form of a banned pronoun/);
    assert.match(prompt, /"We", "our" and "us" mean the brand only|"we", "our" and "us" mean the brand only/);
    assert.match(prompt, /Never use wins/);
    assert.doesNotMatch(prompt, /Work each of these in at least once[^\n]*"your"/);
  }
});

test('M8: the avatar test is checked like the voice test: "you" and "your" are found in the report\'s output', () => {
  const { rules } = sessionVoicePayload(VOICE_B, DANA);
  const text = 'Nimbus helps you organise your efforts so you can apply a full-court press to your targets. If you\'re not tracking every play, you\'re already losing.';
  const check = checkVoiceOutput(text, rules, {});
  const found = check.bannedFound.map((b) => b.word);
  assert.ok(found.includes('you'));
  assert.deepStrictEqual(check.perspective.offPerspective, ['you']);
  assert.deepStrictEqual(check.useWordsUsed, ['full-court press']);
  // With no voice switched on, only the avatar's own rules apply.
  const own = sessionVoicePayload(null, DANA).rules;
  assert.strictEqual(own.perspective, undefined);
  assert.deepStrictEqual(checkVoiceOutput(text, own, {}).bannedFound, []);
});

/* ── On/off: an article keeps a writer it picked, switched off or not ─── */

const BrandVoiceModel = require('../src/models/BrandVoice');
const AvatarModel = require('../src/models/Avatar');
const ContentModel = require('../src/models/Content');
const contentVoiceController = require('../src/controllers/contentVoiceController');

const WS4 = '64b0000000000000000000ff';
const DANA_ID = '64b0000000000000000000d1';
const OTHER_ID = '64b0000000000000000000d3';

function lean(value) {
  return { lean: async () => value, select() { return this; }, sort() { return this; } };
}
function stub(obj, key, fn) {
  const saved = obj[key];
  obj[key] = fn;
  return () => { obj[key] = saved; };
}
function mockRes() {
  const r = { statusCode: 200, body: undefined };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

test('On/off: GET /ai/voice keeps a switched-off writer the article picked, flagged, and its rules include her', async () => {
  const queries = [];
  const content = { _id: 'c4', workspaceId: WS4, contentNumber: 4, voiceChoice: { voice: 'none', avatarChosen: true, avatarId: DANA_ID } };
  const danaOff = { _id: DANA_ID, workspace: WS4, name: 'Dana Reyes', active: false, vocabulary: { uses: ['full-court press'], avoids: ['synergy'] } };
  const restores = [
    stub(ContentModel, 'findByNumber', async () => content),
    stub(BrandVoiceModel, 'find', () => lean([])),
    stub(BrandVoiceModel, 'findOne', () => lean(null)),
    stub(AvatarModel, 'find', () => lean([{ ...danaOff }])),
    stub(AvatarModel, 'findOne', (q) => { queries.push(q); return lean(String(q._id) === DANA_ID && !('active' in q) ? { ...danaOff } : null); }),
  ];
  try {
    const res = mockRes();
    await contentVoiceController.getVoice({ params: { contentNumber: '4' }, user: { userId: 'u1' }, workspace: { _id: WS4 } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.resolved.avatar, { id: DANA_ID, name: 'Dana Reyes', switchedOff: true });
    assert.strictEqual(res.body.resolved.rules.avatarName, 'Dana Reyes');
    assert.deepStrictEqual(res.body.resolved.rules.useWords, ['full-court press']);
    // Locked writers are never used: the lookup excludes them, not the switch.
    assert.deepStrictEqual(queries[0].locked, { $ne: true });
    assert.strictEqual(res.body.avatars[0].active, false);
  } finally {
    for (const r of restores) r();
  }
});

test('On/off: a switched-off writer can not be a new pick, but the article that has it may keep it', async () => {
  const updates = [];
  const content = { _id: 'c5', workspaceId: WS4, contentNumber: 5, voiceChoice: { voice: 'workspace', avatarChosen: true, avatarId: DANA_ID } };
  const restores = [
    stub(ContentModel, 'findByNumber', async () => content),
    stub(ContentModel, 'updateOne', async (filter, update) => { updates.push(update); return { modifiedCount: 1 }; }),
    stub(BrandVoiceModel, 'find', () => lean([])),
    stub(BrandVoiceModel, 'findOne', () => lean(null)),
    stub(AvatarModel, 'find', () => lean([])),
    stub(AvatarModel, 'findOne', (q) => lean([DANA_ID, OTHER_ID].includes(String(q._id)) ? { _id: String(q._id), name: 'W', active: false } : null)),
  ];
  const call = async (body) => {
    const res = mockRes();
    await contentVoiceController.putVoice({ params: { contentNumber: '5' }, body, user: { userId: 'u1' }, workspace: { _id: WS4 } }, res);
    return res;
  };
  try {
    assert.strictEqual((await call({ avatarId: OTHER_ID })).body.code, 'AVATAR_OFF');
    assert.strictEqual(updates.length, 0);
    const keep = await call({ avatarId: DANA_ID });
    assert.strictEqual(keep.statusCode, 200);
    assert.strictEqual(updates.length, 1);
  } finally {
    for (const r of restores) r();
  }
});

/* ── Follow-up 1: the voice an avatar writes under ────────────────────── */

const activeBrandVoice = require('../src/services/activeBrandVoice');

function voiceModelStub(store, { many = false } = {}) {
  const query = (pick) => {
    const c = {
      sort: () => c,
      lean: async () => pick(),
    };
    return c;
  };
  return (filter) => query(() => {
    let rows = store.filter((v) => String(v.workspace) === String(filter.workspace));
    if (filter.active === true) rows = rows.filter((v) => v.active === true);
    if (filter._id && filter._id.$ne) rows = rows.filter((v) => String(v._id) !== String(filter._id.$ne));
    if (filter.locked && filter.locked.$ne === true) rows = rows.filter((v) => v.locked !== true);
    rows = [...rows].sort((a, b) => b.updatedAt - a.updatedAt).map((r) => ({ ...r }));
    if (many) return rows;
    return rows[0] || null;
  });
}

test('Follow-up 1: the avatar voice is the voice switched on, else the latest unlocked voice, else none', async () => {
  const realFindOne = BrandVoiceModel.findOne;
  const realFind = BrandVoiceModel.find;
  const store = [];
  BrandVoiceModel.findOne = voiceModelStub(store);
  BrandVoiceModel.find = voiceModelStub(store, { many: true });
  try {
    assert.strictEqual(await activeBrandVoice.findAvatarVoice('ws9'), null); // no voice at all
    // Tracer fix: the untouched, auto-created Default (off, never chosen) is
    // nobody's voice: no fallback, so it can't block a writer's lists.
    store.push({ _id: 'v0', workspace: 'ws9', name: 'Default', active: false, chosenAt: null, locked: false, createdAt: new Date(), updatedAt: new Date('2026-12-08T13:00:00Z'), imageStyle: '', settings: { ...activeBrandVoice.DEFAULT_SETTINGS } });
    assert.strictEqual(await activeBrandVoice.findAvatarVoice('ws9'), null);
    const free = { _id: 'v1', workspace: 'ws9', name: 'Nimbus CRM - Friendly Team', active: false, chosenAt: new Date(), locked: false, updatedAt: new Date('2026-12-08T10:00:00Z'), settings: { perspective: 'we' } };
    store.push(free);
    // Free plan, its one voice switched off: still the avatar's voice, flagged.
    assert.deepStrictEqual(await activeBrandVoice.findAvatarVoice('ws9'), { voice: free, switchedOff: true });
    // The latest unlocked CHOSEN voice wins; a locked one never does.
    store.push({ _id: 'v2', workspace: 'ws9', name: 'Newer', active: false, chosenAt: new Date(), locked: false, updatedAt: new Date('2026-12-08T11:00:00Z') });
    store.push({ _id: 'v3', workspace: 'ws9', name: 'Locked', active: false, chosenAt: new Date(), locked: true, updatedAt: new Date('2026-12-08T12:00:00Z') });
    assert.strictEqual((await activeBrandVoice.findAvatarVoice('ws9')).voice.name, 'Newer');
    // A voice switched on always wins.
    free.active = true;
    const on = await activeBrandVoice.findAvatarVoice('ws9');
    assert.strictEqual(on.voice.name, 'Nimbus CRM - Friendly Team');
    assert.strictEqual(on.switchedOff, false);
  } finally {
    BrandVoiceModel.findOne = realFindOne;
    BrandVoiceModel.find = realFind;
  }
});

/* ── Follow-up 3: the client's facts, and no forced always-use words ──── */

const { _test: { checkAndRepair, buildFixPrompt } } = controller;

// The report's Voice B test (M5) and avatar test (M8) client text.
const CLIENT_TEXT = 'Nimbus CRM keeps every deal in one place. It costs less than most competitors, and the 14-day trial is free.';

test('Follow-up 3: a rewrite that drops the client\'s facts is repaired once, and the check lists what is still missing', async () => {
  const { rules } = sessionVoicePayload(VOICE_B, null);
  const dropped = 'Folks, we keep every deal in one spot. Heads-up: the trial runs 14 days.';
  // The repair puts "less than most competitors" and "free" back.
  const realFetch = global.fetch;
  let repairPrompt = '';
  global.fetch = async (url, opts) => {
    repairPrompt = JSON.parse(opts.body).systemPrompt;
    const text = 'Folks, we keep every deal in one spot. It costs less than most competitors. Heads-up: the 14-day trial is free.';
    const body = `data: ${JSON.stringify({ type: 'text_delta', textDelta: text })}\n\ndata: [DONE]\n\n`;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    const out = await checkAndRepair({ text: dropped, guide: '# G', rules, input: CLIENT_TEXT });
    assert.match(repairPrompt, /dropped facts the user's text states/);
    assert.match(repairPrompt, /"less than most competitors"/);
    assert.match(repairPrompt, /"free"/);
    assert.strictEqual(out.repaired, true);
    assert.deepStrictEqual(out.check.facts, { total: 3, missing: [] });
  } finally {
    global.fetch = realFetch;
  }
});

test('Follow-up 3: a repair that loses more facts, or adds banned words, is not kept', async () => {
  const { rules } = sessionVoicePayload(VOICE_B, null);
  const first = 'Folks, it costs less than most competitors. Your 14-day trial is free.'; // "your" is banned
  const realFetch = global.fetch;
  global.fetch = async () => {
    // Removes "your" but also drops "free": worse on facts.
    const text = 'Folks, it costs less than most competitors. The 14-day trial is on us.';
    return new Response(`data: ${JSON.stringify({ type: 'text_delta', textDelta: text })}\n\n`, { status: 200 });
  };
  try {
    const out = await checkAndRepair({ text: first, guide: '# G', rules, input: CLIENT_TEXT });
    assert.strictEqual(out.repaired, false);
    assert.strictEqual(out.repairFailed, true);
    assert.strictEqual(out.text, first);
    assert.deepStrictEqual(out.check.facts.missing, []);
  } finally {
    global.fetch = realFetch;
  }
});

test('Follow-up 3: banned words and lost facts are fixed in one call; no user text means no facts check', () => {
  const p = buildFixPrompt('# Guide', [{ word: 'your', matches: ['your'], count: 1 }], ['free'], { perspective: 'we', input: CLIENT_TEXT });
  assert.match(p, /Remove every one of these words/);
  assert.match(p, /Keep each of them, stated as plainly as the user did: "free"/);
  assert.match(p, /The brand voice, for reference/);
  assert.ok(p.indexOf('"free"') < p.indexOf('The brand voice, for reference'));
  const factsOnly = buildFixPrompt('# Guide', [], ['less than most competitors'], { input: CLIENT_TEXT });
  assert.match(factsOnly, /^You fix one problem in a short text: it dropped facts/);
  assert.doesNotMatch(factsOnly, /—/);
});

test('Follow-up 3: the test prompts no longer force always-use words in (M5 "heads-up")', () => {
  const { content, rules } = sessionVoicePayload(VOICE_B, null);
  for (const mode of ['rewrite', 'write']) {
    const p = buildTestSystemPrompt(content, mode, rules);
    assert.doesNotMatch(p, /at least once/);
    assert.doesNotMatch(p, /Work each of these/);
    // ce10: optional, at most once each, plain words.
    assert.match(p, /Use one only where the text already talks about that thing, at most once each/);
    assert.match(p, /Never add a sentence, a feature or a claim just to fit one in\./);
  }
});

/* ── Follow-up 4: "US" in capitals is the country ─────────────────────── */

test('Follow-up 4: a listed "us" never matches "US" in capitals; a listed "US" still does', () => {
  const rules = { perspective: 'they', avoidWords: ['us'], useWords: [] };
  assert.deepStrictEqual(checkVoiceOutput('Sales in the US grew fast.', rules).bannedFound, []);
  assert.deepStrictEqual(checkVoiceOutput('Call us today.', rules).bannedFound.map((b) => b.word), ['us']);
  assert.strictEqual(checkVoiceOutput('Sales in the US grew.', { perspective: 'they' }).perspective.ok, true);
  assert.deepStrictEqual(checkVoiceOutput('Sales in the US grew.', { avoidWords: ['US'] }).bannedFound.map((b) => b.word), ['US']);
});

/* ── Tracer fixes 2 to 4 (M10) ─────────────────────────────────────────── */

const { unwrapLines, extractReadableText } = require('../src/services/voiceDraftSource');

/** The text as a narrow editor pastes it: a line break every `n` words. */
function wrapEvery(text, n) {
  const words = text.split(/\s+/);
  const lines = [];
  for (let i = 0; i < words.length; i += n) lines.push(words.slice(i, i + n).join(' '));
  return lines.join('\n');
}

test('Tracer 2: soft-wrapped text measures like the same text unwrapped', () => {
  const wrapped = wrapEvery(FORMAL, 10);
  assert.strictEqual(detectSentenceStyle(wrapped).sentenceStyle, 'detailed');
  assert.ok(detectSentenceStyle(wrapped).averageWords >= 20);
  // Repeated phrases are still found when a wrap falls inside one.
  const terms = repeatedTerms(wrapEvery(FORMAL, 7), []);
  assert.ok(terms.includes('small business owners'), terms.join('|'));
  assert.ok(terms.includes('sales pipeline'), terms.join('|'));
  // Paragraphs, list lines, headings and sentence ends keep their breaks.
  assert.strictEqual(unwrapLines('One line that\nwraps here.\n\nNext para.'), 'One line that wraps here.\n\nNext para.');
  assert.strictEqual(unwrapLines('Steps\n1. Import\n2. Invite'), 'Steps\n1. Import\n2. Invite');
  assert.strictEqual(unwrapLines('## Why it matters\nBecause deals slip.'), '## Why it matters\nBecause deals slip.');
});

test('Tracer 2: a page whose <p> source has line breaks reads as one paragraph', () => {
  const html = `<html><body><main><p>${wrapEvery(FORMAL, 9)}</p></main></body></html>`;
  const { text } = extractReadableText(html);
  assert.strictEqual(text.split('\n').filter(Boolean).length, 1);
  assert.strictEqual(detectSentenceStyle(text).sentenceStyle, 'detailed');
});

test('Tracer 3: stock calls to action do not make a third-person page "we"', () => {
  const page = `${FORMAL} Contact us for a demo. Call us on weekdays. Email us any time. Talk to us. Join us. About us.`;
  assert.strictEqual(detectPerspective(page).perspective, 'they');
  // A real "we" voice still reads as "we".
  assert.strictEqual(detectPerspective('We build it. Our team ships weekly. Contact us.').perspective, 'we');
});

test('Tracer 4: repeated phrases with a pronoun, and names next to acronyms, are not kept; casing is the source\'s', () => {
  const text = 'Nimbus CRM helps teams grow your business. With Nimbus CRM you grow your business. '
    + 'CRM data stays clean. Good CRM data matters. Small business owners like it. Most small business owners agree.';
  const terms = repeatedTerms(text, ['grow your business', 'Nimbus CRM']);
  assert.ok(!terms.some((t) => /your/i.test(t)), terms.join('|'));
  assert.ok(!terms.some((t) => /nimbus/i.test(t)), terms.join('|'));
  assert.ok(terms.includes('CRM'), terms.join('|'));
  assert.ok(terms.includes('CRM data'), terms.join('|'));
  assert.ok(terms.includes('small business owners'), terms.join('|'));
  // A pronoun in the middle counts too.
  assert.deepStrictEqual(repeatedTerms('Track their pipeline weekly. Track their pipeline daily.', []).filter((t) => /their/.test(t)), []);
});

/* ── Tracer fixes 5 to 8, 10, 12 ───────────────────────────────────────── */

test('Tracer 5: an instruction is not text to rewrite, so its numbers are not checked as facts', async () => {
  const { isInstruction } = controller._test;
  assert.strictEqual(isInstruction('Write a 100-word intro about CRM. Give 3 tips.'), true);
  assert.strictEqual(isInstruction('Give me 3 tips for small teams.'), true);
  assert.strictEqual(isInstruction(CLIENT_TEXT), false);
  // Without user text (an instruction), the check has no facts and no repair runs for them.
  const out = await checkAndRepair({ text: 'Here are two tips for teams.', guide: '# G', rules: { perspective: 'they' } });
  assert.deepStrictEqual(out.check.facts, { total: 0, missing: [] });
  assert.strictEqual(out.repaired, false);
});

test('Tracer 6: the check says what the repair fixed (a facts-only repair removed no word)', async () => {
  const { rules } = sessionVoicePayload(VOICE_B, null);
  const realFetch = global.fetch;
  global.fetch = async () => new Response(`data: ${JSON.stringify({ type: 'text_delta', textDelta: 'Folks, it costs less than most competitors. The 14-day trial is free.' })}\n\n`, { status: 200 });
  try {
    const out = await checkAndRepair({ text: 'Folks, it costs less than most competitors. The 14-day trial runs now.', guide: '# G', rules, input: CLIENT_TEXT });
    assert.strictEqual(out.repaired, true);
    assert.deepStrictEqual(out.check.repairedWords, []);
    assert.deepStrictEqual(out.check.repairedFacts, ['free']);
  } finally {
    global.fetch = realFetch;
  }
});

test('Tracer 7: one-line rhetorical questions are not question headings', () => {
  const rhetorical = 'Your inbox is a mess.\nSound familiar?\nWe fixed that.\nReady to try it?\nStart today.';
  assert.ok(!detectHabits(rhetorical).includes('questions-as-headings'));
  const headed = 'Why track deals?\n\nBecause deals slip away when nobody owns the next step, and the team loses sight of them.\n\n'
    + 'How long does setup take?\n\nAbout an hour for most teams, with the import and the invites done in one sitting.';
  assert.ok(detectHabits(headed).includes('questions-as-headings'));
  assert.ok(detectHabits('## Why track deals?\nBecause they slip.').includes('questions-as-headings'));
});

test('Tracer 10: a listed "US" bans only itself, never the "we" family', () => {
  const rules = { perspective: 'they', avoidWords: ['US'] };
  assert.deepStrictEqual(checkVoiceOutput('We help our team. Call us.', rules).bannedFound, []);
  assert.deepStrictEqual(checkVoiceOutput('Sales in the US grew.', rules).bannedFound.map((b) => b.word), ['US']);
  // A "we" voice may list "US": it is kept as a never-use word, and "us" stays allowed.
  const we = sessionVoicePayload({ settings: { ...VOICE_B.settings, avoidWords: ['US'], useWords: ['us'] } }, null).rules;
  assert.deepStrictEqual(we.avoidWords, ['US']);
  assert.deepStrictEqual(we.useWords, ['us']);
});

test('Tracer 12: a sample run records the voice the samples were written under', () => {
  const { planAvatarPreviews } = controller._test;
  const avatarDoc = { ...DANA, _id: 'a9', role: 'Coach', toObject() { return { ...this }; } };
  const plan = planAvatarPreviews(avatarDoc, { _id: 'v1', name: 'Nimbus CRM - Friendly Team', settings: VOICE_B.settings });
  assert.strictEqual(plan.status, 'generating');
  assert.deepStrictEqual(plan.voice, { id: 'v1', name: 'Nimbus CRM - Friendly Team' });
  assert.strictEqual(planAvatarPreviews(avatarDoc, null).voice, null);
});

/* ── Verifier fixes (A, B, E, F, G) ────────────────────────────────────── */

const mongoose = require('mongoose');

test('Verifier A: the avatar test fact-checks client text, never a request to the AI', () => {
  const { clientTextOf } = controller._test;
  assert.strictEqual(clientTextOf('Can you write an intro about CRM pricing?'), null);
  assert.strictEqual(clientTextOf('Write a 100-word intro about CRM. Give 3 tips.'), null);
  assert.strictEqual(clientTextOf('5 reasons to switch CRMs'), null);
  assert.strictEqual(clientTextOf('Why small teams need a CRM in 2025'), null);
  assert.strictEqual(clientTextOf('Rewrite this as a LinkedIn post: Nimbus costs less than most competitors, and the trial is free.'),
    'Nimbus costs less than most competitors, and the trial is free.');
  assert.strictEqual(clientTextOf(CLIENT_TEXT), CLIENT_TEXT);
});

test('Verifier B: older samples have no voice fields (unknown), not "no voice"', () => {
  const doc = AvatarModel.hydrate({
    _id: new mongoose.Types.ObjectId(), workspace: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId(),
    name: 'Old', generatedSample: 'An old sample.',
  });
  assert.strictEqual(doc.toObject().previewVoiceId, undefined);
  assert.strictEqual(doc.toObject().previewVoiceName, undefined);
});

/** Wrap at a character width, as a narrow text box does. */
function wrapChars(text, width) {
  const lines = [];
  let line = '';
  for (const w of text.split(/\s+/)) {
    if (line && (line.length + 1 + w.length) > width) { lines.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

test('Verifier E: the formal sample wrapped at 30 characters measures detailed, with no short-paragraphs habit', () => {
  const wrapped = wrapChars(FORMAL, 30);
  assert.strictEqual(detectSentenceStyle(wrapped).sentenceStyle, 'detailed');
  assert.ok(!detectHabits(wrapped).includes('short-paragraphs'));
  // A short wrapped line is not a title when the next line goes on in lower case.
  assert.strictEqual(unwrapLines('Nimbus CRM consolidates\ncustomer records daily.'), 'Nimbus CRM consolidates customer records daily.');
});

test('Verifier E: a page with a 10-item list keeps its prose sentence length; headings and bullets keep their marks', () => {
  const items = Array.from({ length: 10 }, (_, i) => `<li>Item ${i + 1}</li>`).join('');
  const html = `<main><h2>How it works</h2><p>${FORMAL}</p><ul>${items}</ul></main>`;
  const { text } = extractReadableText(html);
  assert.match(text, /^## How it works$/m);
  assert.match(text, /^- Item 1$/m);
  const prose = detectSentenceStyle(text);
  assert.strictEqual(prose.sentenceStyle, 'detailed');
  assert.strictEqual(prose.averageWords, detectSentenceStyle(FORMAL).averageWords);
});

test('Verifier F: more stock calls to action are not the brand speaking', () => {
  const page = `${FORMAL} Get in touch with us. Chat with us. Book a demo with us. Work with us. Partner with us. `
    + 'Speak with us. Sign up with us. Find us downtown. Drop us a line. Write us. Let us know.';
  assert.strictEqual(detectPerspective(page).perspective, 'they');
});

test('Verifier G: a name the model offers is not kept, and terms take the sample\'s spelling', () => {
  const text = 'Teams pick Nimbus for speed. Owners trust Nimbus with data. The sales pipeline grows. A clean sales pipeline helps.';
  const terms = repeatedTerms(text, ['Nimbus', 'Sales Pipeline']);
  assert.ok(!terms.includes('Nimbus'), terms.join('|'));
  assert.strictEqual(terms[0], 'sales pipeline');
});
