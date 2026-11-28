'use strict';

// QA B35 (Round 8): Content Audit and Writing Quality answer 503 `llm_auth` on
// production. This pins what turns into which client code, and that the log
// line carries the provider's status, code and message with a plain cause,
// never the key. Pure: nothing here calls a provider.

const test = require('node:test');
const assert = require('node:assert/strict');

const { openRouterKey, keyDefect, explainProviderError, readUpstreamFailure } = require('../src/services/openRouter');
const { ERROR_COPY } = require('../src/services/clientPresenter');

const KEY = 'sk-or-v1-0123456789abcdefSECRETKEYMATERIAL';
const jsonRes = (status, body) => ({ status, text: async () => JSON.stringify(body) });
const or = (code, message, metadata) => ({ error: { code, message, ...(metadata && { metadata }) } });

// [HTTP status, provider body, client code, cause in the log]
const CASES = [
  [401, or(401, 'User not found.'), 'llm_auth', 'key_rejected'],
  [401, or(401, 'No auth credentials found'), 'llm_auth', 'key_not_sent'],
  [403, or(403, 'Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys'), 'llm_auth', 'key_limit_reached'],
  [403, or(403, 'openai/gpt-5 requires moderation on OpenRouter. Your input was flagged for "violence".'), 'llm_auth', 'input_flagged'],
  [403, or(403, 'Provider returned error', { provider_name: 'Novita', raw: '{"message":"region not supported"}' }), 'llm_auth', 'access_denied'],
  [402, or(402, 'Insufficient credits. Add more using https://openrouter.ai/settings/credits'), 'llm_auth', 'no_credit'],
  [404, or(404, 'No endpoints found matching your data policy.'), 'llm_model_unavailable', 'data_policy'],
  [404, or(404, 'No endpoints found for moonshotai/kimi-k2-0905.'), 'llm_model_unavailable', 'no_endpoint'],
  [400, or(400, 'moonshotai/kimi-k9 is not a valid model ID'), 'llm_unreachable', 'invalid_model_id'],
  [429, or(429, 'Rate limit exceeded'), 'llm_rate_limited', 'rate_limited'],
  [408, or(408, 'Request timed out'), 'llm_timeout', 'timeout'],
  [503, or(503, 'No allowed providers are available'), 'llm_unreachable', 'provider_error'],
];

for (const [status, body, code, cause] of CASES) {
  test(`provider ${status} "${body.error.message.slice(0, 40)}" is ${code} / ${cause}`, async () => {
    const f = await readUpstreamFailure(jsonRes(status, body), KEY);
    assert.equal(f.code, code);
    assert.equal(f.cause, cause);
    assert.ok(ERROR_COPY[f.code], 'the code has writer copy');
    assert.ok(f.line.includes(`status=${status}`), 'upstream HTTP status');
    assert.ok(f.line.includes(`provider_code=${body.error.code}`), 'provider error code');
    assert.ok(f.line.includes(`cause=${cause} (`), 'cause with its meaning');
    assert.ok(f.line.includes(body.error.message), 'provider message');
    assert.ok(!f.line.includes('\n'), 'one line');
    assert.ok(!f.line.includes('SECRETKEYMATERIAL'), 'never the key');
    assert.ok(!ERROR_COPY[f.code].message.includes(body.error.message), 'provider text is not writer copy');
  });
}

// A 402 is here by decision (R8): the account cannot pay, so "try again in a
// few minutes" (the llm_model_unavailable copy it used to get) is false.
test('only 401, 402 and 403 are llm_auth; the status decides the code, the message only the wording', async () => {
  for (const status of [400, 404, 408, 409, 422, 429, 500, 502, 503]) {
    const f = await readUpstreamFailure(jsonRes(status, or(status, 'Key limit exceeded. User not found.')), KEY);
    assert.notEqual(f.code, 'llm_auth', `status ${status}`);
  }
  for (const status of [401, 402, 403]) {
    assert.equal((await readUpstreamFailure(jsonRes(status, or(status, 'something new')), KEY)).code, 'llm_auth');
  }
});

test('provider metadata reaches the line: provider name and raw upstream text', async () => {
  const f = await readUpstreamFailure(jsonRes(403, CASES[4][1]), KEY);
  assert.ok(f.line.includes('provider=Novita'));
  assert.ok(f.line.includes('raw={"message":"region not supported"}'));
});

test('an edge page (not JSON) keeps its status and a readable snippet', async () => {
  const html = '<!DOCTYPE html>\n<html><head><title>Attention Required! | Cloudflare</title></head><body>' + 'x'.repeat(5000) + '</body></html>';
  const f = await readUpstreamFailure({ status: 403, text: async () => html }, KEY);
  assert.equal(f.code, 'llm_auth');
  assert.equal(f.cause, 'edge_blocked');
  assert.ok(f.line.includes('Attention Required! | Cloudflare'));
  assert.ok(f.line.length < 700, 'bounded');
  assert.ok(!f.line.includes('\n'));
});

test('a body that cannot be read still answers with the status', async () => {
  const noText = await readUpstreamFailure({ status: 401 }, KEY);
  assert.equal(noText.code, 'llm_auth');
  assert.ok(noText.line.includes('status=401') && noText.line.includes('body=(no body)'));
  const throws = await readUpstreamFailure({ status: 502, text: async () => { throw new Error('socket closed'); } }, KEY);
  assert.equal(throws.code, 'llm_unreachable');
});

test('the key never reaches the line, even when the provider echoes it', async () => {
  const echoed = or(401, `Invalid key ${KEY} for Bearer ${KEY}`, { raw: `{"key":"${KEY}","other":"sk-proj-ABCDEFGH12345678"}` });
  const f = await readUpstreamFailure(jsonRes(401, echoed), KEY);
  assert.ok(!f.line.includes(KEY));
  assert.ok(!f.line.includes('SECRETKEYMATERIAL'));
  assert.ok(!f.line.includes('sk-proj-ABCDEFGH12345678'), 'another key in the text is masked too');
  assert.ok(f.line.includes('[key]'));
});

test('key_format says only whether the value has the provider key shape, and only when the key was refused (401, 403)', async () => {
  const body = or(401, 'User not found.');
  assert.ok((await readUpstreamFailure(jsonRes(401, body), KEY)).line.includes('key_format=sk-or '));
  const other = await readUpstreamFailure(jsonRes(401, body), 'sk-proj-ANOTHERPROVIDERKEY');
  assert.ok(other.line.includes('key_format=not sk-or '));
  assert.ok(!other.line.includes('ANOTHERPROVIDERKEY'));
  assert.ok((await readUpstreamFailure(jsonRes(403, or(403, 'Key limit exceeded')), KEY)).line.includes('key_format=sk-or '));
  for (const status of [402, 429]) {
    assert.ok(!(await readUpstreamFailure(jsonRes(status, or(status, 'Insufficient credits')), KEY)).line.includes('key_format'), `status ${status}`);
  }
});

test('an error sent inside a 200 stream is classified by its own code', () => {
  const f = explainProviderError(200, { code: 502, message: 'Provider returned an empty response', metadata: { provider_name: 'Google AI Studio' } }, KEY);
  assert.equal(f.cause, 'provider_error');
  assert.ok(f.line.startsWith('status=200 '));
  assert.ok(f.line.includes('provider_code=502'));
  assert.ok(f.line.includes('provider=Google AI Studio'));
  assert.equal(explainProviderError(200, { code: 429, message: 'Rate limit exceeded' }, KEY).cause, 'rate_limited');
  assert.equal(explainProviderError(200, 'plain text error', KEY).line.includes('body=plain text error'), true);
});

test('openRouterKey: trimmed; a blank or unsendable value is no key, and keyDefect says which', () => {
  const saved = process.env.OPENROUTER_API_KEY;
  try {
    process.env.OPENROUTER_API_KEY = `  ${KEY}\n`;
    assert.equal(openRouterKey(), KEY);
    assert.equal(keyDefect(), null);
    // Quotes can be sent, so the provider judges them: a 401 with key_format=not sk-or.
    process.env.OPENROUTER_API_KEY = `"${KEY}"`;
    assert.equal(openRouterKey(), `"${KEY}"`);
    for (const blank of ['', '   ', '\n']) {
      process.env.OPENROUTER_API_KEY = blank;
      assert.equal(openRouterKey(), '');
      assert.match(keyDefect(), /^key_missing \(/);
    }
    delete process.env.OPENROUTER_API_KEY;
    assert.equal(openRouterKey(), '');
    assert.match(keyDefect(), /^key_missing \(/);
    for (const broken of [`sk-or-v1-abc\ndef`, 'sk-or-v1-abc def', '\u201csk-or-v1-abcdef\u201d']) {
      process.env.OPENROUTER_API_KEY = broken;
      assert.equal(openRouterKey(), '', JSON.stringify(broken));
      assert.match(keyDefect(), /^key_malformed \(/);
      assert.ok(!keyDefect().includes('abc'), 'the defect never quotes the value');
    }
  } finally {
    if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = saved;
  }
});
