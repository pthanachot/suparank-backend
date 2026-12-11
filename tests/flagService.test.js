/**
 * flagService lookup-failure handling (BRD-11 / EML-7).
 *
 * A failed FeatureFlag read used to be cached as "off" for the full 5-minute
 * TTL, which de-branded every agency's client mail and reports. Now: the
 * last known-good value is served on an error, the error result is cached
 * for a few seconds only, and strict callers can tell an error from "off".
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const FeatureFlag = require('../src/models/FeatureFlag');
const flagService = require('../src/services/flagService');

const realFindOne = FeatureFlag.findOne;
const realNow = Date.now;

let state;

beforeEach(() => {
  flagService.clearFlagCache();
  state = { flag: { enabled: true, implemented: true }, fail: false, reads: 0, now: 1_000_000 };
  Date.now = () => state.now;
  FeatureFlag.findOne = () => ({
    select: () => ({
      lean: async () => {
        state.reads += 1;
        if (state.fail) throw new Error('mongo failover');
        return state.flag;
      },
    }),
  });
});

afterEach(() => {
  FeatureFlag.findOne = realFindOne;
  Date.now = realNow;
  flagService.clearFlagCache();
});

describe('flagService.isFlagLive', () => {
  it('reads and caches a live flag', async () => {
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
    assert.equal(state.reads, 1);
  });

  it('a missing flag is off (fail closed)', async () => {
    state.flag = null;
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
  });

  it('an error with no known-good value answers false but is NOT cached for 5 minutes', async () => {
    state.fail = true;
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
    state.fail = false;
    // Within the short error TTL the cached error answer is reused…
    state.now += 1000;
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
    // …but well inside the old 5-minute window the next read goes back to the DB.
    state.now += flagService.ERROR_TTL;
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
  });

  it('an error after a good read serves the last known-good value', async () => {
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
    state.now += flagService.CACHE_TTL + 1; // the good entry expires
    state.fail = true;
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
    const st = await flagService.getFlagState('whiteLabel');
    assert.deepEqual(st, { live: true, error: true, stale: true });
  });

  it('a successful read always wins (the kill switch still works)', async () => {
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
    state.now += flagService.CACHE_TTL + 1;
    state.flag = { enabled: true, implemented: false }; // ops turns it off
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
  });

  it('strict mode throws FLAG_LOOKUP_FAILED when the read fails with nothing known', async () => {
    state.fail = true;
    await assert.rejects(flagService.isFlagLive('whiteLabel', { strict: true }), (err) => {
      assert.equal(err.code, 'FLAG_LOOKUP_FAILED');
      assert.equal(err.retryable, true);
      return true;
    });
    // The non-strict answer during the same window is still false.
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
  });

  it('strict mode returns the last known-good value instead of throwing', async () => {
    state.flag = { enabled: false, implemented: true };
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
    state.now += flagService.CACHE_TTL + 1;
    state.fail = true;
    assert.equal(await flagService.isFlagLive('whiteLabel', { strict: true }), false);
  });

  it('clearFlagCache forgets cached and known-good values', async () => {
    assert.equal(await flagService.isFlagLive('whiteLabel'), true);
    flagService.clearFlagCache();
    state.fail = true;
    assert.equal(await flagService.isFlagLive('whiteLabel'), false);
  });
});
