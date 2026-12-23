/**
 * The PDF of one finished audit: the public report page, printed by the same
 * Chrome that prints client reports (reportPdfService). Two renders run at
 * once in this process, so visitors get at most one of them: a busy audit page
 * must never block an agency's client report.
 *
 * Errors are fixed texts with { status, code, retryAfter? }, safe to send as
 * they are. Chrome's own messages (server paths, addresses) stay in the log.
 */

const reportEmailService = require('../reportEmailService');
const reportPdfService = require('../reportPdfService');

const MAX_PUBLIC_RENDERS = 1;
const RETRY_AFTER_S = 30;
let publicRenders = 0;

function pdfError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

const busy = () => pdfError(429, 'pdf_busy', 'The PDF is busy. Try again in a minute.', { retryAfter: RETRY_AFTER_S });

/** "<host>-ai-visibility-audit.pdf" with only safe characters. */
function pdfFilename(host) {
  const safe = String(host || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
    .replace(/[-.]+$/g, '');
  return `${safe ? `${safe}-` : ''}ai-visibility-audit.pdf`;
}

/** Can a PDF be made right now? For `pdfAvailable`. Never throws or waits. */
async function pdfAvailable() {
  const status = await reportPdfService.pdfStatus({ waitMs: 0 });
  return Boolean(status && status.available);
}

/**
 * Print one audit. `rawToken`: the token from the address (public route); the
 * agency's route leaves it out and the sealed copy is opened. `isPublic`: a
 * visitor asked. Answers { buffer, filename }.
 */
async function renderAuditPdf({ audit, rawToken = null, isPublic = false }) {
  if (!audit || audit.status !== 'done') throw pdfError(409, 'NOT_READY', 'The report is not ready yet.');
  // The page we print is the public one, so its link has to work.
  if (audit.revokedAt) throw pdfError(410, 'REPORT_OFF', 'This report is turned off. Turn the link on to download the PDF.');
  const token = rawToken || reportEmailService.openSecret(audit.reportTokenEnc);
  if (!token) throw pdfError(409, 'NO_LINK', 'This report has no working link. Run a new check, then download the PDF.');
  if (isPublic && publicRenders >= MAX_PUBLIC_RENDERS) throw busy();

  if (isPublic) publicRenders += 1;
  try {
    const buffer = await reportPdfService.generateAuditPdf({ rawToken: token });
    return { buffer, filename: pdfFilename(audit.input && audit.input.host) };
  } catch (err) {
    const status = err && err.status;
    if (status === 501) {
      console.warn('[visibility-audit] PDF unavailable:', err.message);
      throw pdfError(501, 'pdf_unavailable', 'PDF download is not available right now.');
    }
    // 429 both slots in use, 503 the page showed an error, 504 too slow.
    if (status === 429 || status === 503 || status === 504) {
      console.warn(`[visibility-audit] PDF ${status}:`, err.message);
      throw busy();
    }
    console.error('[visibility-audit] PDF failed:', err && err.message);
    throw pdfError(500, 'pdf_failed', 'Could not make the PDF.');
  } finally {
    if (isPublic) publicRenders -= 1;
  }
}

module.exports = { renderAuditPdf, pdfAvailable, pdfFilename };
