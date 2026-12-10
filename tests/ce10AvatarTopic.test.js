'use strict';

// CE10: avatar samples were about "small business tools" for a STEM tutor in
// a workspace with no articles yet. The writer's own role now comes before
// the neutral topic.

const test = require('node:test');
const assert = require('node:assert/strict');

const { workspaceTopic, avatarTopic, FALLBACK_TOPIC } = require('../src/services/workspaceTopic');

test('avatarTopic: role gives "advice from a/an <role>"', () => {
  assert.equal(avatarTopic({ role: 'Chemistry tutor' }), 'advice from a chemistry tutor');
  assert.equal(avatarTopic({ role: 'Exam coach for STEM students' }), 'advice from an exam coach for STEM students');
});

test('avatarTopic: background first sentence when there is no role', () => {
  assert.equal(avatarTopic({ background: 'Teaches organic chemistry to first-year students. Loves cooking.' }), 'Teaches organic chemistry to first-year students');
});

test('avatarTopic: nothing usable gives empty', () => {
  assert.equal(avatarTopic(null), '');
  assert.equal(avatarTopic({}), '');
  assert.equal(avatarTopic({ role: '   ' }), '');
});

test('workspaceTopic: without a workspace, the avatar topic beats the neutral one', async () => {
  assert.deepEqual(await workspaceTopic(null, { avatar: { role: 'STEM tutor' } }), { topic: 'advice from a STEM tutor', source: 'avatar', keywords: [] });
  assert.deepEqual(await workspaceTopic(null), { topic: FALLBACK_TOPIC, source: 'none', keywords: [] });
});
