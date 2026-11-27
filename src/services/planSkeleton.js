/**
 * Build an initial Plan skeleton from a Content document, optionally carrying
 * forward strategic + deliberative + evidentiary state from a prior plan.
 *
 * Lives outside the controller so unit tests can exercise the carry-forward
 * contract directly. (Bug 2 fix.)
 */

// QA R5 review (S3): a stored word target outside 300 to 10,000 (1, 50,
// 999999, saved before contentController refused them) is read as no target,
// so it no longer sizes the plan or fails every plan's word-budget check.
const { effectiveTargetWords } = require('../config/wordTarget');

function deepClone(item) {
  if (item == null) return item;
  if (typeof item.toObject === 'function') return item.toObject();
  return JSON.parse(JSON.stringify(item));
}

function buildSkeleton({ content, version, parentVersion = null, carryFrom = null }) {
  const skeleton = {
    contentId: content._id,
    workspaceId: content.workspaceId,
    contentNumber: content.contentNumber,
    version,
    parentVersion,
    status: 'draft',
    targetAudience: '',
    angle: '',
    thesis: '',
    differentiation: [],
    sections: [],
    wordBudget: effectiveTargetWords(content.targetWordCount),
    evidenceMap: {},
    sources: [],
    alternatives: [],
    risks: [],
    openQuestions: [],
    predictedSeoScore: 0,
    evidenceVerified: false,
  };

  if (carryFrom) {
    skeleton.targetAudience = carryFrom.targetAudience || '';
    skeleton.angle = carryFrom.angle || '';
    skeleton.thesis = carryFrom.thesis || '';
    skeleton.differentiation = (carryFrom.differentiation || []).map(deepClone);
    skeleton.sections = (carryFrom.sections || []).map(deepClone);
    skeleton.wordBudget = carryFrom.wordBudget || skeleton.wordBudget;
    // B66: the writer's stated limits survive a reopen. New instructions
    // typed with /reopen overwrite them (see writerConstraints.js).
    if (carryFrom.constraints) {
      const c = deepClone(carryFrom.constraints) || {};
      skeleton.constraints = {
        minSections: c.minSections || 0,
        maxSections: c.maxSections || 0,
        targetWords: c.targetWords || 0,
      };
    }
    skeleton.evidenceMap = JSON.parse(JSON.stringify(carryFrom.evidenceMap || {}));
    skeleton.alternatives = (carryFrom.alternatives || []).map(deepClone);
    skeleton.risks = (carryFrom.risks || []).map(deepClone);
    skeleton.openQuestions = (carryFrom.openQuestions || []).map(deepClone);
    skeleton.sources = (carryFrom.sources || []).map(deepClone);
    // QA R6 N13: a plan carried from the /plan/fast outline is still that
    // outline, held to the same readiness rules.
    if (carryFrom.origin) skeleton.origin = carryFrom.origin;
  }

  return skeleton;
}

/**
 * Build the brief that planValidator.validateCompleteness expects, from the
 * actual Content fields. Content.contentBrief is a curated payload from the
 * analysis pipeline (curateContentBrief in analysisController) and does NOT
 * carry targetWordCount or subtopics — those live elsewhere on Content. If
 * we pass content.contentBrief directly, the validator's word-budget check
 * silently skips (since brief.targetWordCount is undefined). (Bug #3 fix
 * from second-round review.)
 */
function buildValidatorBrief(content) {
  if (!content) return null;
  const benchmark = content.benchmark || {};
  return {
    targetWordCount: effectiveTargetWords(content.targetWordCount),
    subtopics: Array.isArray(benchmark.subtopics) ? benchmark.subtopics : [],
  };
}

module.exports = { buildSkeleton, buildValidatorBrief, deepClone };
