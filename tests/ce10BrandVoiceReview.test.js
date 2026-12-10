'use strict';

// ce10 review of lane L5 (Brand Voice + Avatars): bugs found by the
// independent reviewer, each with the case that proved it.

const { test } = require('node:test');
const assert = require('node:assert');

const { parseDraftSettings, formalityCap } = require('../src/services/voiceDraftSource');
const { tidyVocabulary } = require('../src/services/voiceOutputCheck');

test('tidyVocabulary: no Thai word merge, no repeat across lines, no span over two quotes, the user\'s quotes kept', () => {
  // เรียน ("study") ends นักเรียน ("student") and starts เรียนรู้ ("learn").
  assert.strictEqual(tidyVocabulary('นักเรียน เรียนรู้ได้เร็ว', ['เรียน']).text, 'นักเรียน เรียนรู้ได้เร็ว');
  assert.strictEqual(tidyVocabulary('ฝึก แบบทดสอบ แบบทดสอบ ทุกวัน', ['แบบทดสอบ']).text, 'ฝึก แบบทดสอบ ทุกวัน');
  const heading = '## Start free\n\nStart free with a 10 question quiz.';
  assert.strictEqual(tidyVocabulary(heading, ['start free']).text, heading);
  const two = 'Click "Learn more" practice "(free)" now.';
  assert.strictEqual(tidyVocabulary(two, ['practice']).text, two);
  const own = 'Our motto is "Practice" and we mean it.';
  assert.strictEqual(tidyVocabulary(own, ['practice'], own).text, own);
  // Still: an AI-added quote goes, a back-to-back repeat is written once.
  assert.strictEqual(tidyVocabulary('Regular "practice" helps. Start free and start free.', ['practice', 'start free']).text,
    'Regular practice helps. Start free.');
});

test('Draft from URL: a formal FAQ page that talks to "you" keeps the model\'s formality', () => {
  const legal = `Estate Planning and Probate

Frequently asked questions

What is probate?
Probate is the court-supervised process by which a decedent's estate is administered. Our attorneys advise you regarding your obligations as personal representative.

How long does probate take?
The duration depends upon the complexity of the estate. We will inform you of each statutory deadline.

Do I need a will?
A properly executed will ensures that your assets are distributed in accordance with your wishes. Contact our firm to schedule a consultation.

Who may serve as executor?
Any competent adult may serve. You should select an individual you trust.`;
  assert.strictEqual(formalityCap(legal), null);
  const out = parseDraftSettings(JSON.stringify({ formality: 75, warmth: 40, humor: 5, technicality: 50 }), legal, { perspective: 'you', avoidWords: [] });
  assert.strictEqual(out.settings.formality, 75);
  assert.strictEqual(out.detected.formalityCapped, false);

  const bank = `Wealth Management. Private Banking. Contact Us. Careers.
We provide comprehensive fiduciary services to high net worth clients. Your portfolio is managed by a dedicated relationship manager. You receive quarterly statements. Our investment committee meets monthly. Your assets remain segregated. Is your estate plan current? Are your beneficiaries up to date? Speak with your advisor.`;
  assert.strictEqual(formalityCap(bank), null);
});
