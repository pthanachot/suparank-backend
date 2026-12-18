/**
 * Pricing launch S5: ghost-text autocomplete is on by default with a backend
 * kill switch (env GHOST_TEXT_ENABLED or SystemSettings.ghostTextEnabled).
 * The editor reads it from tier-info and from the autocomplete answer
 * ({ completion: '', disabled: true }); a killed route never calls the engine.
 * Stubs only: no database, no network.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const SystemSettings = require('../src/models/SystemSettings');
const systemSettings = require('../src/services/systemSettingsService');
const aiController = require('../src/controllers/aiController');
const writingEngine = require('../src/services/writingEngine');
const Content = require('../src/models/Content');

const realFOU = SystemSettings.findOneAndUpdate;
const savedEnv = process.env.GHOST_TEXT_ENABLED;

async function loadWith(doc) {
  SystemSettings.findOneAndUpdate = () => ({ lean: async () => doc });
  await systemSettings.loadSettings();
}

describe('isGhostTextEnabled', () => {
  beforeEach(() => { delete process.env.GHOST_TEXT_ENABLED; });
  afterEach(async () => {
    if (savedEnv === undefined) delete process.env.GHOST_TEXT_ENABLED;
    else process.env.GHOST_TEXT_ENABLED = savedEnv;
    await loadWith({});
    SystemSettings.findOneAndUpdate = realFOU;
  });

  it('defaults on (built-in default and a settings doc saved before the field existed)', async () => {
    assert.equal(systemSettings.DEFAULTS.ghostTextEnabled, true);
    assert.equal(SystemSettings.schema.path('ghostTextEnabled').defaultValue, true);
    await loadWith({ key: 'global' });
    assert.equal(systemSettings.getSettings().ghostTextEnabled, true);
    assert.equal(systemSettings.isGhostTextEnabled(), true);
  });

  it('SystemSettings.ghostTextEnabled=false turns it off at runtime', async () => {
    await loadWith({ key: 'global', ghostTextEnabled: false });
    assert.equal(systemSettings.isGhostTextEnabled(), false);
    await loadWith({ key: 'global', ghostTextEnabled: true });
    assert.equal(systemSettings.isGhostTextEnabled(), true);
  });

  it('env GHOST_TEXT_ENABLED=off|false|0|no turns it off; anything else leaves it on', async () => {
    await loadWith({ key: 'global' });
    for (const v of ['off', 'false', '0', 'no', ' OFF ']) {
      assert.equal(systemSettings.isGhostTextEnabled({ GHOST_TEXT_ENABLED: v }), false, v);
    }
    for (const v of ['on', 'true', '', 'junk']) {
      assert.equal(systemSettings.isGhostTextEnabled({ GHOST_TEXT_ENABLED: v }), true, v);
    }
  });
});

describe('autocomplete route kill switch', () => {
  const realStart = writingEngine.autocomplete;
  const realFindOne = Content.findOne;
  afterEach(async () => {
    writingEngine.autocomplete = realStart;
    Content.findOne = realFindOne;
    delete process.env.GHOST_TEXT_ENABLED;
    await loadWith({});
    SystemSettings.findOneAndUpdate = realFOU;
  });

  function mockRes() {
    return {
      statusCode: 200, body: null, headersSent: false,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; this.headersSent = true; return this; },
    };
  }
  const req = () => ({
    params: { contentNumber: '1' }, body: { textBefore: 'Ghost text helps writers keep going ' },
    user: { userId: 'u1' }, workspace: { _id: 'w1', organizationId: 'o1' },
    on() {}, once() {}, socket: { on() {}, once() {} },
  });

  it('answers { completion: "", disabled: true } before any lookup or engine call', async () => {
    let touched = 0;
    Content.findOne = () => { touched += 1; throw new Error('must not be read'); };
    writingEngine.autocomplete = async () => { touched += 1; return { completion: 'x' }; };
    process.env.GHOST_TEXT_ENABLED = 'off';
    const res = mockRes();
    await aiController.autocomplete(req(), res);
    assert.deepEqual(res.body, { completion: '', disabled: true });
    assert.equal(res.statusCode, 200);
    assert.equal(touched, 0);

    delete process.env.GHOST_TEXT_ENABLED;
    await loadWith({ key: 'global', ghostTextEnabled: false });
    const res2 = mockRes();
    await aiController.autocomplete(req(), res2);
    assert.deepEqual(res2.body, { completion: '', disabled: true }, 'the admin switch works the same');
    assert.equal(touched, 0);
  });
});
