/**
 * ISO-7: trigger ids are names ('member_invite'), not ObjectIds. With
 * 'triggerId' in ID_PARAMS every tenant template save/reset and the admin
 * default-template editor answered 400 "Invalid triggerId". Router-level:
 * the real validator installed on a real express router, over loopback.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const installIdValidators = require('../src/middleware/validateIdParams');

let server;
let base;

before(async () => {
  const app = express();
  const r = express.Router();
  installIdValidators(r);
  r.put('/organizations/:orgId/email-templates/:triggerId', (req, res) => res.json({ reached: req.params.triggerId }));
  r.delete('/organizations/:orgId/email-templates/:triggerId', (req, res) => res.json({ reached: req.params.triggerId }));
  r.get('/email-portal/triggers/:triggerId/default', (req, res) => res.json({ reached: req.params.triggerId }));
  app.use('/api', r);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const ORG = '507f191e810c19729de860ea';

describe('triggerId param (ISO-7)', () => {
  it('is not validated as an ObjectId', () => {
    assert.equal(installIdValidators.ID_PARAMS.includes('triggerId'), false);
  });

  it('tenant PUT and DELETE reach the handler with a trigger name', async () => {
    for (const method of ['PUT', 'DELETE']) {
      const res = await fetch(`${base}/organizations/${ORG}/email-templates/member_invite`, { method });
      assert.equal(res.status, 200, method);
      assert.deepEqual(await res.json(), { reached: 'member_invite' });
    }
  });

  it('the admin default-template route reaches the handler', async () => {
    const res = await fetch(`${base}/email-portal/triggers/monthly_report/default`);
    assert.equal(res.status, 200);
  });

  it('orgId is still validated', async () => {
    const res = await fetch(`${base}/organizations/not-an-id/email-templates/member_invite`, { method: 'PUT' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Invalid orgId' });
  });
});
