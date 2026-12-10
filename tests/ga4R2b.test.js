/**
 * GA4 round 2 leftover (RIG, backend side R2b): a 403 SERVICE_DISABLED /
 * accessNotConfigured ("Google Analytics ... API has not been used in
 * project") is its own code, GA4_API_DISABLED (503), whose sentence tells the
 * app owner to enable the Admin and Data APIs, instead of 502 GA4_UPSTREAM
 * "did not respond". Pure classifier checks; the HTTP path is covered in
 * ga4Integration.test.js ('errors map to GA4 codes').
 *
 *   node --test tests/ga4R2b.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'cid.apps.test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'csecret';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const ga4Service = require('../src/services/ga4Service');

function httpError(status, data, message = 'Request failed') {
  return Object.assign(new Error(message), { response: { status, data } });
}

test('GA4_API_DISABLED: 503 with a plain sentence naming both APIs and no dash', () => {
  assert.equal(ga4Service.GA4_ERROR_STATUS.GA4_API_DISABLED, 503);
  const msg = ga4Service.ga4ErrorMessage('GA4_API_DISABLED');
  assert.match(msg, /Google Analytics Admin API/);
  assert.match(msg, /Google Analytics Data API/);
  assert.match(msg, /enable/);
  assert.doesNotMatch(msg, /[–—]/);
  assert.doesNotMatch(msg, /did not respond/);
});

test('classifyGa4Error: every disabled-API shape is GA4_API_DISABLED', () => {
  const shapes = [
    httpError(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Google Analytics Data API has not been used in project 1 before or it is disabled.', details: [{ reason: 'SERVICE_DISABLED' }] } }),
    httpError(403, { error: { code: 403, message: 'Access Not Configured.', errors: [{ reason: 'accessNotConfigured' }] } }),
    httpError(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Google Analytics Admin API has not been used in project 99 before or it is disabled.' } }),
    Object.assign(new Error('Google Analytics Admin API has not been used in project 99'), { code: 403 }),
  ];
  for (const err of shapes) assert.equal(ga4Service.classifyGa4Error(err), 'GA4_API_DISABLED', err.message);
});

test('classifyGa4Error: other failures keep their codes', () => {
  // A per-property 403 (no disabled-API marker) stays a property problem.
  assert.equal(ga4Service.classifyGa4Error(httpError(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'no access' } })), 'GA4_PROPERTY_FORBIDDEN');
  // The server's OAuth client is broken: still GA4_UPSTREAM (server config).
  assert.equal(ga4Service.classifyGa4Error(httpError(401, { error: 'invalid_client' }, 'invalid_client')), 'GA4_UPSTREAM');
  assert.equal(ga4Service.classifyGa4Error(httpError(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })), 'GA4_QUOTA');
  assert.equal(ga4Service.classifyGa4Error(httpError(400, { error: 'invalid_grant' }, 'invalid_grant')), 'GA4_REVOKED');
  // A GSC-coded error from the Search Console join is not a GA4 API problem,
  // even when Search Console's own API is the one turned off.
  const gscDisabled = Object.assign(new Error('Search Console API has not been used in project 1'), { code: 'GSC_UPSTREAM' });
  assert.equal(ga4Service.classifyGa4Error(gscDisabled), 'GA4_UPSTREAM');
  // Already coded errors pass through.
  assert.equal(ga4Service.classifyGa4Error(ga4Service.ga4Error('GA4_API_DISABLED')), 'GA4_API_DISABLED');
});
