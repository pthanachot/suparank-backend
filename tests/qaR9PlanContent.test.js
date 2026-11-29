'use strict';
/**
 * QA R9 item 8: plan mode only for new, empty articles.
 *   - one "has content" rule from the saved blocks, the first H1 left out
 *     (services/articleBody.js, twin of the editor's articleHasBody, one case
 *     list in both repos);
 *   - /plan/enter, /plan/fast, /plan/reopen and /plan/approve answer 409
 *     PLAN_NEW_ARTICLES_ONLY on an article with content;
 *   - GET /plan closes an open draft or proposed plan on such an article, and
 *     the article is not changed: not its blocks, revision or updatedAt (a real
 *     in-memory MongoDB, so { timestamps: false } is what is tested);
 *   - the engine is never given plan mode for such an article, and is told it
 *     has content (no planning tools).
 * The agent and chat routes' close is in agentArticleGate.test.js and
 * chatSettlement.test.js.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { hasArticleBody } = require('../src/services/articleBody');
const planClosure = require('../src/services/planClosure');
const { engineSessionMode } = require('../src/config/agentBilling');
const writingEngine = require('../src/services/writingEngine');
const Content = require('../src/models/Content');
const Plan = require('../src/models/Plan');
const planController = require('../src/controllers/planController');

const FIXTURE = path.join(__dirname, 'fixtures', 'articleBody', 'cases.json');
const FRONTEND_FIXTURE = path.join(__dirname, '..', '..', 'suparank', 'components', 'editor', '__fixtures__', 'article-body-cases.json');
const { cases } = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

const BODY = [
  { id: 'h', type: 'h1', text: 'AI search optimization' },
  { id: 's1', type: 'h2', text: 'What is GEO?' },
  { id: 'p1', type: 'p', text: 'Generative engine optimization earns citations in AI answers.' },
];
const NEW_ARTICLE = [{ id: 'h', type: 'h1', text: '' }, { id: 'p', type: 'p', text: '' }];
const SECTIONS = [
  { id: 's-intro', heading: 'Why briefs matter', headingLevel: 2, wordTarget: 300 },
  { id: 's-steps', heading: 'How to write one', headingLevel: 2, wordTarget: 300 },
];

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
  };
}

describe('one rule for "the article has content"', () => {
  it('holds for every shared case', () => {
    assert.ok(cases.length >= 20, 'a truncated case list must not pass by asserting nothing');
    for (const c of cases) assert.equal(hasArticleBody(c.blocks), c.hasBody, c.name);
  });

  it('reads missing or broken blocks as no content', () => {
    for (const blocks of [undefined, null, 'x', {}, [null, 1, 'p']]) assert.equal(hasArticleBody(blocks), false, String(blocks));
  });

  it('is the same case list as the editor\'s copy', (t) => {
    if (!fs.existsSync(FRONTEND_FIXTURE)) {
      t.skip('the frontend is not checked out beside the backend');
      return;
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(FRONTEND_FIXTURE, 'utf8')), JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
  });
});

describe('the copy', () => {
  it('says plans are for new articles, in plain sentences', () => {
    assert.equal(planClosure.PLAN_CLOSED_NOTICE, 'Plans are only used for new articles. Your article was not changed.');
    for (const line of [planClosure.PLAN_CLOSED_NOTICE, planClosure.PLAN_NEW_ARTICLES_ONLY_MESSAGE]) {
      assert.doesNotMatch(line, /[—;]|\/plan|\[[A-Z_]+\]/, line);
    }
    assert.match(planClosure.PLAN_NEW_ARTICLES_ONLY_MESSAGE, /^Plans are only used for new articles\. To change this article, ask the AI chat/);
  });
});

describe('the engine never plans an article with content', () => {
  it('engineSessionMode gives chat for plan mode with content, plan for a new article', () => {
    assert.equal(engineSessionMode({ mode: 'plan', blocks: BODY }, false), 'chat');
    assert.equal(engineSessionMode({ mode: 'plan', blocks: NEW_ARTICLE }, false), 'plan');
    assert.equal(engineSessionMode({ mode: 'plan' }, false), 'plan');
    // Execute mode is unchanged: the draft run of a half-written new article.
    assert.equal(engineSessionMode({ mode: 'execute', blocks: BODY }, true), 'execute');
    assert.equal(engineSessionMode({ mode: 'execute', blocks: BODY }, false), 'chat');
  });

  it('the engine is told an article has content, except for a run that writes the whole article', () => {
    assert.equal(planClosure.engineArticleHasBody({ blocks: BODY }), true);
    assert.equal(planClosure.engineArticleHasBody({ blocks: BODY }, { articleWrite: true }), false);
    assert.equal(planClosure.engineArticleHasBody({ blocks: NEW_ARTICLE }), false);
    assert.equal(planClosure.engineArticleHasBody(null), false);
  });

  it('startAgent and the chat call send articleHasBody only when true (older engines see the same body)', async () => {
    const realFetch = globalThis.fetch;
    const bodies = [];
    globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true }; };
    try {
      await writingEngine.startAgent('s1', 'g', 75, 5, undefined, undefined, 'freeform', '', false, 0, undefined, undefined, { articleHasBody: true });
      await writingEngine.startAgent('s1', 'g', 75, 5, undefined, undefined, 'freeform', '');
      await writingEngine.sendChatMessageStream('s1', 'p', undefined, '', { articleHasBody: true });
      await writingEngine.sendChatMessageStream('s1', 'p', undefined, '', { articleHasBody: false });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(bodies[0].articleHasBody, true);
    assert.equal('articleHasBody' in bodies[1], false);
    // QA R9 final review bill-04: every agent request says it knows edits_failed.
    assert.deepEqual(bodies[0].stopReasons, ['edits_failed']);
    assert.deepEqual(bodies[1].stopReasons, ['edits_failed']);
    assert.deepEqual(bodies[2], { prompt: 'p', articleHasBody: true });
    assert.deepEqual(bodies[3], { prompt: 'p' });
  });

  it('the SSE event an AI run sends when it closed the plan', () => {
    assert.deepEqual(planClosure.planClosedEvent(), {
      type: 'plan_closed', reason: 'article_has_content', message: planClosure.PLAN_CLOSED_NOTICE,
    });
  });
});

describe('with a real database', () => {
  const wsId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  let number = 31000000;

  before(async () => { await connect(); await Plan.init(); }, { timeout: 120000 });
  after(async () => { await disconnect(); });
  beforeEach(async () => { await clear(); });

  async function article(over = {}) {
    number += 1;
    return Content.create({ userId, workspaceId: wsId, contentNumber: number, title: 'AI search optimization', blocks: BODY, revision: 4, ...over });
  }
  function plan(content, over = {}) {
    return Plan.create({ contentId: content._id, workspaceId: wsId, contentNumber: content.contentNumber, version: 1, status: 'draft', sections: SECTIONS, ...over });
  }
  const req = (content, extra = {}) => ({ params: { contentNumber: String(content.contentNumber) }, workspace: { _id: wsId }, user: { userId: String(userId) }, query: {}, body: {}, ...extra });
  async function get(content) {
    const res = makeRes();
    await planController.get(req(content), res);
    return res;
  }
  const later = () => new Promise((r) => setTimeout(r, 25));

  describe('refused plan actions', () => {
    for (const action of ['enter', 'fast', 'reopen', 'approve']) {
      it(`/plan/${action} answers 409 PLAN_NEW_ARTICLES_ONLY on an article with content, and changes nothing`, async () => {
        const content = await article({ mode: 'chat' });
        const draft = action === 'approve' ? await plan(content) : null;
        const before = await Content.findById(content._id).lean();
        let engineCalls = 0;
        const realCreate = writingEngine.createSession;
        writingEngine.createSession = async () => { engineCalls++; return 's'; };
        const res = makeRes();
        try {
          await planController[action](req(content), res);
        } finally {
          writingEngine.createSession = realCreate;
        }
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'PLAN_NEW_ARTICLES_ONLY');
        assert.equal(res.body.error, planClosure.PLAN_NEW_ARTICLES_ONLY_MESSAGE);
        assert.equal(engineCalls, 0, 'the engine is never asked for an outline');
        const now = await Content.findById(content._id).lean();
        assert.equal(now.mode, 'chat');
        assert.equal(now.updatedAt.getTime(), before.updatedAt.getTime());
        assert.equal(await Plan.countDocuments({ contentId: content._id }), draft ? 1 : 0, 'no plan made');
        if (draft) assert.equal((await Plan.findById(draft._id).lean()).status, 'draft');
      });
    }

    it('/plan/enter still works on a new, empty article', async () => {
      const content = await article({ blocks: NEW_ARTICLE, mode: 'chat' });
      const res = makeRes();
      await planController.enter(req(content), res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.mode, 'plan');
      assert.equal(res.body.event.type, 'plan_entered');
    });
  });

  describe('GET /plan closes an open plan on load', () => {
    it('archives the draft, puts the article in chat mode, and leaves the article itself as it was', async () => {
      const content = await article({ mode: 'plan' });
      const draft = await plan(content, { enteredFromMode: 'chat' });
      const before = await Content.findById(content._id).lean();
      await later();

      const res = await get(content);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(
        { plan: res.body.plan, kind: res.body.kind, mode: res.body.mode, articleHasBody: res.body.articleHasBody },
        { plan: null, kind: null, mode: 'chat', articleHasBody: true },
      );
      assert.deepEqual(res.body.closedOnLoad, {
        reason: 'article_has_content',
        message: 'Plans are only used for new articles. Your article was not changed.',
        planIds: [String(draft._id)],
        version: 1,
      });

      const now = await Content.findById(content._id).lean();
      assert.equal(now.mode, 'chat');
      assert.equal(now.updatedAt.getTime(), before.updatedAt.getTime(), 'updatedAt did not move (the article list keeps its order)');
      assert.equal(now.revision, 4, 'the revision did not move (no save conflict in another tab)');
      assert.deepEqual(now.blocks, before.blocks, 'the blocks are unchanged');
      const closed = await Plan.findById(draft._id).lean();
      assert.equal(closed.status, 'archived');
      assert.equal(closed.closedReason, 'article_has_content');

      // Once: the next load finds nothing open and says nothing.
      const again = await get(content);
      assert.equal(again.body.closedOnLoad, null);
      assert.equal(again.body.plan, null);
      assert.equal(again.body.mode, 'chat');
    });

    it('a proposed plan is closed too', async () => {
      const content = await article({ mode: 'plan' });
      await plan(content, { status: 'proposed' });
      const res = await get(content);
      assert.equal(res.body.kind, null);
      assert.ok(res.body.closedOnLoad);
      assert.equal(await Plan.countDocuments({ contentId: content._id, status: { $in: ['draft', 'proposed'] } }), 0);
    });

    it('a reopened outline comes back, in the mode the article was in before', async () => {
      const content = await article({ mode: 'plan', activePlanId: null });
      const v1 = await plan(content, { version: 1, status: 'superseded' });
      await plan(content, { version: 2, parentVersion: 1, enteredFromMode: 'chat' });
      const res = await get(content);
      assert.equal(res.body.kind, 'approved');
      assert.equal(String(res.body.plan._id), String(v1._id));
      assert.equal(res.body.mode, 'chat');
      assert.equal(res.body.closedOnLoad.version, 2);
      const now = await Content.findById(content._id).lean();
      assert.equal(now.mode, 'chat');
      assert.equal(String(now.activePlanId), String(v1._id));
      assert.equal((await Plan.findById(v1._id).lean()).status, 'approved');
    });

    it('a plan made before enteredFromMode, on a draft a limit cut short, goes back on the draft path', async () => {
      const content = await article({ mode: 'plan', activePlanId: null, articleGenIncomplete: true });
      await plan(content, { version: 1, status: 'superseded' });
      await plan(content, { version: 2, parentVersion: 1 });
      const res = await get(content);
      assert.equal(res.body.mode, 'execute');
      assert.equal((await Content.findById(content._id).lean()).mode, 'execute');
    });

    it('a draft carried from the approved outline (B99) is closed and that outline stays the article\'s', async () => {
      const content = await article({ mode: 'plan' });
      const v1 = await plan(content, { version: 1, status: 'approved' });
      await Content.updateOne({ _id: content._id }, { $set: { activePlanId: v1._id } });
      await plan(content, { version: 2, parentVersion: 1, enteredFromMode: 'chat' });
      const res = await get(await Content.findById(content._id));
      assert.equal(res.body.kind, 'approved');
      assert.equal(String(res.body.plan._id), String(v1._id));
      assert.equal(res.body.mode, 'chat');
      const now = await Content.findById(content._id).lean();
      assert.equal(now.mode, 'chat');
      assert.equal(String(now.activePlanId), String(v1._id));
      assert.equal((await Plan.findById(v1._id).lean()).status, 'approved');
    });

    it('plan mode with no plan left is closed to chat mode', async () => {
      const content = await article({ mode: 'plan' });
      const res = await get(content);
      assert.equal(res.body.mode, 'chat');
      assert.deepEqual(res.body.closedOnLoad.planIds, []);
      assert.equal('version' in res.body.closedOnLoad, false);
    });

    it('a legacy plan that no longer validates is closed all the same', async () => {
      const content = await article({ mode: 'plan' });
      const { insertedId } = await Plan.collection.insertOne({
        contentId: content._id, workspaceId: wsId, contentNumber: content.contentNumber, version: 1, status: 'draft',
        sections: [{ id: 'bad id with spaces', headingLevel: 9 }],
      });
      const res = await get(content);
      assert.equal(res.statusCode, 200);
      assert.ok(res.body.closedOnLoad);
      assert.equal((await Plan.collection.findOne({ _id: insertedId })).status, 'archived');
      assert.equal((await Content.findById(content._id).lean()).mode, 'chat');
    });

    it('is skipped while another run holds the article, and answers as before', async () => {
      const content = await article({
        mode: 'plan',
        aiRun: { runId: 'r-other', writerId: 'w-other', expiresAt: new Date(Date.now() + 60000) },
      });
      const draft = await plan(content);
      const res = await get(content);
      assert.equal(res.body.kind, 'draft');
      assert.equal(res.body.closedOnLoad, null);
      assert.equal((await Plan.findById(draft._id).lean()).status, 'draft');
      assert.equal((await Content.findById(content._id).lean()).mode, 'plan');
    });

    it('leaves a new article\'s plan alone', async () => {
      const content = await article({ mode: 'plan', blocks: NEW_ARTICLE });
      const draft = await plan(content);
      const res = await get(content);
      assert.equal(res.body.kind, 'draft');
      assert.equal(res.body.mode, 'plan');
      assert.equal(res.body.articleHasBody, false);
      assert.equal(res.body.closedOnLoad, null);
      assert.equal((await Plan.findById(draft._id).lean()).status, 'draft');
    });

    it('a close that fails never blocks the load', async () => {
      const content = await article({ mode: 'plan' });
      await plan(content);
      const real = Plan.closeOpenPlansForExistingArticle;
      const realError = console.error;
      Plan.closeOpenPlansForExistingArticle = async () => { throw new Error('E11000 one_approved_per_content'); };
      console.error = () => {};
      let res;
      try {
        res = await get(content);
      } finally {
        Plan.closeOpenPlansForExistingArticle = real;
        console.error = realError;
      }
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.kind, 'draft');
      assert.equal(res.body.closedOnLoad, null);
    });

    it('two loads at once close the plan once', async () => {
      const content = await article({ mode: 'plan' });
      await plan(content);
      const [a, b] = await Promise.all([get(await Content.findById(content._id)), get(await Content.findById(content._id))]);
      assert.equal([a, b].filter((r) => r.body.closedOnLoad).length, 1);
      for (const r of [a, b]) assert.equal(r.body.mode, 'chat');
    });

    // QA R9 final review: the interleaving behind the flaky run above, made
    // certain. Load A has archived the plan but not yet written the mode; load
    // B finds nothing open and writes the mode. B closed nothing: no notice.
    it('a load that finds the plan just archived by another load shows no notice', async () => {
      const content = await article({ mode: 'plan' });
      const draft = await plan(content);
      await Plan.collection.updateOne({ _id: draft._id }, { $set: { status: 'archived', closedReason: 'article_has_content' } });
      const res = await get(await Content.findById(content._id));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.closedOnLoad, null);
      assert.equal(res.body.mode, 'chat');
      assert.equal((await Content.findById(content._id).lean()).mode, 'chat');
    });
  });
});
