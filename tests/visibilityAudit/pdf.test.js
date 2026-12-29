'use strict';
/**
 * The PDF of an audit: printed from its own public page with the client report
 * renderer, one visitor at a time, fixed error texts. Puppeteer is faked, no
 * database: nothing may touch ReportShare on this path.
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

process.env.REPORT_UNSUBSCRIBE_SECRET = 'pdf-test-secret';
const env = { APP_URL: process.env.APP_URL, FRONTEND_URL: process.env.FRONTEND_URL };
process.env.APP_URL = 'https://app.example.test';
delete process.env.FRONTEND_URL;

// The real module opens an SMTP connection when it loads.
require.cache[require.resolve('../../src/utils/emailService')] = { exports: { sendEmail: async () => ({}) } };

const calls = [];
let marker = 'ready';
let gate = null;
let closing = null;
let launchError = null;
const newBrowser = () => ({
    newPage: async () => ({
      on: () => {},
      setRequestInterception: async () => {},
      setViewport: async (v) => { calls.push(['viewport', v]); },
      goto: async (url, options) => { calls.push(['goto', url, options.waitUntil]); if (gate) await gate; },
      waitForSelector: async () => {},
      $eval: async () => marker,
      pdf: async (options) => { calls.push(['pdf', options]); return new Uint8Array([0x25, 0x50, 0x44, 0x46]); },
    }),
    close: async () => { if (closing) await closing; calls.push(['close']); },
});
const puppeteer = {
  executablePath: async () => process.execPath,
  launch: async () => {
    if (launchError) throw launchError;
    return newBrowser();
  },
};
const soon = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request === 'puppeteer' ? puppeteer : realLoad.call(this, request, ...rest);
};

const ReportShare = require('../../src/models/ReportShare');
const reportEmailService = require('../../src/services/reportEmailService');
const reportPdfService = require('../../src/services/reportPdfService');
const { renderAuditPdf, pdfFilename } = require('../../src/services/visibilityAudit/pdf');

const TOKEN = 'a'.repeat(64);
const audit = (fields = {}) => ({
  status: 'done', revokedAt: null, reportTokenEnc: reportEmailService.sealSecret(TOKEN), input: { host: 'riverside-plumbing.test' }, ...fields,
});
const codeOf = (promise) => promise.then(() => null, (e) => [e.status, e.code]);
const real = {
  create: ReportShare.create, deleteOne: ReportShare.deleteOne, error: console.error, warn: console.warn,
  generateAuditPdf: reportPdfService.generateAuditPdf,
};

before(() => {
  ReportShare.create = async () => { throw new Error('no share for an audit'); };
  ReportShare.deleteOne = async () => { throw new Error('no share for an audit'); };
});
after(() => {
  Object.assign(ReportShare, { create: real.create, deleteOne: real.deleteOne });
  Module._load = realLoad;
  console.error = real.error;
  console.warn = real.warn;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => {
  calls.length = 0;
  marker = 'ready';
  gate = null;
  closing = null;
  launchError = null;
  reportPdfService.generateAuditPdf = real.generateAuditPdf;
  console.error = () => {};
  console.warn = () => {};
});

describe('renderAuditPdf', () => {
  test('prints the public report page on A4 and names the file after the website', async () => {
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    const { buffer, filename } = await renderAuditPdf({ audit: audit() });
    assert.equal(Buffer.from(buffer).toString('latin1'), '%PDF');
    assert.equal(filename, 'riverside-plumbing.test-ai-visibility-audit.pdf');
    await soon(); // Chrome closes behind the answer
    assert.deepEqual(calls, [
      // The page marks itself ready once logos and fonts are painted.
      ['goto', `https://app.example.test/audit/r/${TOKEN}?pdf=1`, 'domcontentloaded'],
      ['pdf', { format: 'A4', printBackground: true }],
      ['close'],
    ]);
    assert.deepEqual(errors, [], 'no report share was touched');
  });

  test('uses the token of the address on the public route', async () => {
    await renderAuditPdf({ audit: audit({ reportTokenEnc: null }), rawToken: 'b'.repeat(64), isPublic: true });
    assert.ok(calls[0][1].endsWith(`/audit/r/${'b'.repeat(64)}?pdf=1`));
  });

  test('refuses what cannot be printed', async () => {
    assert.deepEqual(await codeOf(renderAuditPdf({ audit: audit({ status: 'running' }) })), [409, 'NOT_READY']);
    assert.deepEqual(await codeOf(renderAuditPdf({ audit: null })), [409, 'NOT_READY']);
    assert.deepEqual(await codeOf(renderAuditPdf({ audit: audit({ revokedAt: new Date() }) })), [410, 'REPORT_OFF']);
    assert.deepEqual(await codeOf(renderAuditPdf({ audit: audit({ reportTokenEnc: 'broken' }) })), [409, 'NO_LINK']);
    assert.equal(calls.length, 0);
  });

  test('one visitor at a time; the agency still gets the other slot', async () => {
    let open;
    gate = new Promise((resolve) => { open = resolve; });
    const first = renderAuditPdf({ audit: audit(), isPublic: true });
    const error = await renderAuditPdf({ audit: audit(), isPublic: true }).catch((e) => e);
    assert.deepEqual([error.status, error.code, error.retryAfter], [429, 'pdf_busy', 30]);
    const agency = renderAuditPdf({ audit: audit() });
    open();
    assert.ok((await first).buffer);
    assert.ok((await agency).buffer);
    assert.ok((await renderAuditPdf({ audit: audit(), isPublic: true })).buffer, 'free again');
  });

  test('the file does not wait for Chrome to close, and the place stays taken until it has', async () => {
    let gone;
    closing = new Promise((resolve) => { gone = resolve; });
    const files = await Promise.all([renderAuditPdf({ audit: audit() }), renderAuditPdf({ audit: audit() })]);
    assert.equal(files.length, 2);
    assert.equal(calls.filter(([what]) => what === 'close').length, 0, 'both files came first');
    // Two are still closing: a third one waits for a place, it is neither refused nor a third Chrome.
    let third = null;
    const asked = renderAuditPdf({ audit: audit() }).then((file) => { third = file; });
    await soon();
    assert.equal(third, null);
    assert.equal(calls.filter(([what]) => what === 'goto').length, 2);
    gone();
    await asked;
    assert.ok(third.buffer);
  });

  test('two that still print are busy, as before', async () => {
    let open;
    gate = new Promise((resolve) => { open = resolve; });
    const two = [reportPdfService.generateAuditPdf({ rawToken: TOKEN }), reportPdfService.generateAuditPdf({ rawToken: TOKEN })];
    await soon();
    assert.equal((await reportPdfService.generateAuditPdf({ rawToken: TOKEN }).catch((e) => e)).status, 429);
    open();
    await Promise.all(two);
  });

  test('no Chrome: 501, and the place is free again', async () => {
    launchError = new Error('no such file');
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await reportPdfService.generateAuditPdf({ rawToken: TOKEN }).catch((e) => e)).status, 501);
    }
    launchError = null;
    assert.ok(await reportPdfService.generateAuditPdf({ rawToken: TOKEN }));
  });

  test('a failed render frees the visitor slot and never shows its own message', async () => {
    marker = 'error';
    assert.deepEqual(await codeOf(renderAuditPdf({ audit: audit(), isPublic: true })), [429, 'pdf_busy']);
    for (const [thrown, expected] of [
      [{ status: 501 }, [501, 'pdf_unavailable']],
      [{ status: 504 }, [429, 'pdf_busy']],
      [{}, [500, 'pdf_failed']],
    ]) {
      reportPdfService.generateAuditPdf = async () => { throw Object.assign(new Error('/srv/chrome crashed'), thrown); };
      const error = await renderAuditPdf({ audit: audit(), isPublic: true }).catch((e) => e);
      assert.deepEqual([error.status, error.code], expected);
      assert.doesNotMatch(error.message, /chrome/);
    }
    reportPdfService.generateAuditPdf = real.generateAuditPdf;
    marker = 'ready';
    assert.ok((await renderAuditPdf({ audit: audit(), isPublic: true })).buffer);
  });
});

test('the file name has only safe characters', () => {
  assert.equal(pdfFilename('münchen.test'), 'mu-nchen.test-ai-visibility-audit.pdf');
  assert.equal(pdfFilename('a"\r\nb/../c'), 'a-b-..-c-ai-visibility-audit.pdf');
  assert.equal(pdfFilename(''), 'ai-visibility-audit.pdf');
});
