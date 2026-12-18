/**
 * Google surfaces (AI Overviews / AI Mode): the noAnswer state on the read
 * side. A noAnswer result means Google showed no AI answer for the prompt: it
 * counts as a DELIVERED check (promptDelivered, billing, schedule) but it is
 * not a measurement, so every metric leaves it out like an errored result
 * (isMeasured).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  isMeasured, computeWeightedVisibility, isScorableAnswer, promptVisibility, allAnswersSubjectOnly, allAnswersNoAnswer,
  averagePromptVisibility, averageAnswerVisibility, trendPointScore, promptNullReason, scoreNullReason, SCORE_VERSION,
} = require('../src/services/aiTrackerVisibility');
const { promptDelivered, buildEffectiveScan, brandDisplayName } = require('../src/services/aiTrackerView');

const noAnswer = (platformId) => ({ platformId, error: false, noAnswer: true, mentioned: false, cited: false, position: null, brandRanking: [] });

describe('isMeasured', () => {
  it('is true only for a result that answered', () => {
    assert.equal(isMeasured({ platformId: 'chatgpt', error: false, mentioned: false }), true);
    assert.equal(isMeasured({ platformId: 'chatgpt' }), true, 'legacy rows without the flags are measured');
    assert.equal(isMeasured({ platformId: 'chatgpt', error: true }), false);
    assert.equal(isMeasured(noAnswer('ai_overview')), false);
    assert.equal(isMeasured(null), false);
    assert.equal(isMeasured(undefined), false);
  });
});

describe('computeWeightedVisibility with noAnswer', () => {
  it('leaves a noAnswer result out of the denominator, like an errored one', () => {
    const answered = { platformId: 'chatgpt', mentioned: true, cited: true, position: 1 };
    assert.equal(computeWeightedVisibility([answered]), 100);
    assert.equal(computeWeightedVisibility([answered, noAnswer('ai_overview'), noAnswer('ai_mode')]), 100);
    assert.equal(computeWeightedVisibility([answered, { platformId: 'gemini', error: true }]), 100);
  });

  it('is 0 when nothing was measured', () => {
    assert.equal(computeWeightedVisibility([noAnswer('ai_overview')]), 0);
  });
});

describe('aiTrackerView with noAnswer', () => {
  const pid = 'p1';
  const active = new Set([pid]);

  it('promptDelivered counts a noAnswer as delivered (Google answered "no AI answer")', () => {
    assert.equal(promptDelivered({ platforms: [noAnswer('ai_overview')] }), true);
    assert.equal(promptDelivered({ platforms: [{ platformId: 'ai_mode', error: true }] }), false);
  });

  it('buildEffectiveScan keeps a noAnswer result as the prompt\'s latest state', () => {
    const scansDesc = [
      { completedAt: new Date('2026-06-02'), results: [{ promptId: pid, platforms: [noAnswer('ai_overview')] }] },
      { completedAt: new Date('2026-06-01'), results: [{ promptId: pid, platforms: [{ platformId: 'ai_overview', mentioned: true, brandRanking: [] }] }] },
    ];
    const view = buildEffectiveScan(scansDesc, active, 'acme', []);
    assert.equal(view.results.length, 1);
    assert.equal(view.results[0].platforms[0].noAnswer, true);
  });

  it('brandDisplayName reads names from measured answers only', () => {
    const results = [{
      platforms: [
        { ...noAnswer('ai_overview'), brandRanking: [{ brandName: 'ACME', isTargetBrand: true }] },
        { platformId: 'chatgpt', brandRanking: [{ brandName: 'Acme', isTargetBrand: true }] },
      ],
    }];
    assert.equal(brandDisplayName(results, 'acme.com'), 'Acme');
  });
});

// Port onto main (score v2, UX audit D1/D2): the noAnswer rules on the shared
// score helpers every surface uses.
describe('score v2 helpers with noAnswer', () => {
  const answered = { platformId: 'chatgpt', mentioned: true, cited: true, position: 1 };

  it('a noAnswer is not scorable and not subject-only', () => {
    assert.equal(isScorableAnswer(noAnswer('ai_overview')), false);
    assert.equal(allAnswersSubjectOnly([noAnswer('ai_overview')]), false);
    assert.equal(allAnswersNoAnswer([noAnswer('ai_overview'), { platformId: 'ai_mode', error: true }]), true);
    assert.equal(allAnswersNoAnswer([noAnswer('ai_overview'), answered]), false);
  });

  it('promptVisibility ignores a noAnswer next to a measured answer, and is null on its own', () => {
    assert.equal(promptVisibility([answered, noAnswer('ai_overview')]), promptVisibility([answered]));
    assert.equal(promptVisibility([noAnswer('ai_overview')]), null);
    assert.equal(promptNullReason([noAnswer('ai_overview')]), 'no_answer');
  });

  it('averages: counted apart, never as a 0, never as "not scored"', () => {
    const avg = averagePromptVisibility([{ platforms: [answered] }, { platforms: [noAnswer('ai_overview')] }]);
    assert.deepEqual(avg, { score: 100, scored: 1, notScored: 0, noAnswer: 1 });
    assert.equal(scoreNullReason(averagePromptVisibility([{ platforms: [noAnswer('ai_mode')] }])), 'no_answer');
    assert.deepEqual(averageAnswerVisibility([answered, noAnswer('ai_overview')]), { score: 100, scored: 1, notScored: 0, noAnswer: 1 });
  });

  it('a current-version recorded score is trusted; a no-answer-only point is a gap', () => {
    assert.equal(trendPointScore({ visibility: 61, scoreVersion: SCORE_VERSION }, [{ platforms: [noAnswer('ai_overview')] }]), 61);
    assert.equal(trendPointScore(null, [{ platforms: [noAnswer('ai_overview')] }]), null);
  });
});
