'use strict';

// ce10 E-lows (Brand Voice lows left by the L5 review). The engine twin
// (writing-engine internal/voice/ce10_elows_test.go) runs the same cases:
// keep the two lists identical.

const { test } = require('node:test');
const assert = require('node:assert');

const { personCounts, translatedBans, findWords, tidyVocabulary } = require('../src/services/voiceOutputCheck');

test('Thai คุณ as a title (คุณแม่, คุณครู, คุณหมอ...) is not "you"', () => {
  const cases = [
    ['คุณแม่ควรรู้เรื่องนี้', 0],
    ['คุณครูสอนดี', 0],
    ['คุณหมอบอกว่าคุณควรพัก', 1],
    ['คุณพ่อและคุณป้าและคุณลุงมาด้วย', 0],
    ['คุณนายมาถึงแล้ว', 0],
    ['คุณผู้หญิงทุกคน', 0],
    ['คุณพระช่วย', 0],
    ['คุณยายกับคุณปู่', 0],
    ['คุณตาไปตลาด', 0],
    ['คุณตามหาอะไร', 1],
    ['คุณอาจจะชอบ', 1],
    ['คุณสร้างแบบทดสอบได้', 1],
  ];
  for (const [text, you] of cases) {
    assert.strictEqual(personCounts(text).you, you, text);
  }
});

test('everyday Thai words are not banned translations', () => {
  const got = translatedBans(['elevate', 'landscape', 'delve', 'dive into', 'unlock']);
  assert.deepStrictEqual(got, ['เจาะลึก', 'ปลดล็อก', 'ปลดล็อค']);
  for (const w of ['ยกระดับ', 'ภูมิทัศน์', 'ดำดิ่ง']) assert.ok(!got.includes(w), w);
  assert.deepStrictEqual(findWords('ยกระดับทักษะ ภูมิทัศน์สวย', translatedBans(['elevate', 'landscape'])), []);
});

test('a quoted line of speech that is exactly a brand word keeps its marks', () => {
  for (const s of [
    '"Practice," she said.',
    '"Practice!" said the coach.',
    '"Practice," Maria Lopez told us.',
    '"Practice?" the coach asked.',
  ]) {
    assert.strictEqual(tidyVocabulary(s, ['practice']).text, s);
  }
  assert.strictEqual(tidyVocabulary('Daily "practice" helps.', ['practice']).text, 'Daily practice helps.');
  assert.strictEqual(tidyVocabulary('Use "practice" notes every day.', ['practice']).text, 'Use practice notes every day.');
  assert.strictEqual(tidyVocabulary('"Practice," it is the key.', ['practice']).text, 'Practice, it is the key.');
});
