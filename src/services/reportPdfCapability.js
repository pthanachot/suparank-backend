/**
 * Can this server make a PDF (and a server PNG) right now? (UX lane 2, #1)
 *
 * The editor's Export menu, the reports list and the client link ask before
 * they offer Download PDF, so nobody clicks a button that can only fail.
 *
 * The answer, cheapest check first:
 *  1. an app origin is configured (APP_URL or FRONTEND_URL), else
 *     reason 'not_configured';
 *  2. puppeteer and its Chrome binary are on disk, else 'no_browser';
 *  3. Chrome actually starts: ONE launch probe per process, shared by every
 *     caller. A success is kept for the life of the process; a failure is
 *     kept for FAILED_RETRY_MS, then probed again ('launch_failed').
 *
 * Never blocking for long: a caller waits at most `waitMs` for a probe that
 * is still running, then gets `{ available: true, checking: true }` (the
 * binary is there, so the button shows; a real render that fails to launch
 * calls `renderLaunchFailed`, which makes the next call probe again). Never throws.
 */

const PROBE_TIMEOUT_MS = 20 * 1000;
const FAILED_RETRY_MS = 10 * 60 * 1000;
const DEFAULT_WAIT_MS = 1500;

function _sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * @param {object} deps
 * @param {() => Promise<boolean>} deps.isAvailable  puppeteer + binary on disk
 * @param {() => any} deps.loadPuppeteer            the lazy require (null when missing)
 * @param {() => boolean} deps.isConfigured          an app origin is set
 * @param {string[]} deps.launchArgs                 the renderer's Chrome flags
 * @param {() => number} [deps.now]
 * @param {number} [deps.probeTimeoutMs]
 */
function createPdfCapability({
  isAvailable,
  loadPuppeteer,
  isConfigured,
  launchArgs,
  now = Date.now,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
}) {
  // { ok, reason, at } once known; `pending` while a probe runs.
  let known = null;
  let pending = null;

  function record(ok, reason = null) {
    known = { ok: Boolean(ok), reason: ok ? null : reason || 'launch_failed', at: now() };
  }

  async function _probe() {
    const puppeteer = loadPuppeteer();
    if (!puppeteer) {
      record(false, 'no_browser');
      return;
    }
    let browser = null;
    let timedOut = false;
    const launch = puppeteer.launch({ headless: true, args: launchArgs });
    try {
      browser = await Promise.race([
        launch,
        _sleep(probeTimeoutMs).then(() => {
          timedOut = true;
          throw new Error('Chrome did not start in time');
        }),
      ]);
      record(true);
    } catch (err) {
      console.warn('[reportPdf] launch probe failed:', err && err.message);
      record(false, 'launch_failed');
      // A launch that finishes after the timeout still holds a Chrome.
      if (timedOut) launch.then((late) => late && late.close()).catch(() => {});
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch {
          /* the probe's answer stands */
        }
      }
    }
  }

  function _fresh() {
    if (!known) return null;
    if (known.ok) return known;
    return now() - known.at < FAILED_RETRY_MS ? known : null;
  }

  /**
   * { available, checking, reason }. `waitMs` caps how long this call waits
   * for a probe in flight (0: answer at once).
   */
  async function status({ waitMs = DEFAULT_WAIT_MS } = {}) {
    try {
      if (!isConfigured()) return { available: false, checking: false, reason: 'not_configured' };
      if (!(await isAvailable())) return { available: false, checking: false, reason: 'no_browser' };
      const cached = _fresh();
      if (cached) return { available: cached.ok, checking: false, reason: cached.reason };
      if (!pending) {
        pending = _probe().finally(() => {
          pending = null;
        });
      }
      if (waitMs > 0) await Promise.race([pending, _sleep(waitMs)]);
      const settled = _fresh();
      if (settled) return { available: settled.ok, checking: false, reason: settled.reason };
      return { available: true, checking: true, reason: null };
    } catch (err) {
      console.warn('[reportPdf] capability check failed:', err && err.message);
      return { available: false, checking: false, reason: 'error' };
    }
  }

  /**
   * A real render could not start Chrome. That can be passing (a slow start
   * under load, ENOMEM while other renders run), so it does not overwrite the
   * probe's answer for 10 minutes: the answer is dropped and the next status
   * call probes again. A probe in flight decides on its own.
   */
  function renderLaunchFailed() {
    if (!pending) known = null;
  }

  function _reset() {
    known = null;
    pending = null;
  }

  return { status, record, renderLaunchFailed, _reset };
}

module.exports = { createPdfCapability, PROBE_TIMEOUT_MS, FAILED_RETRY_MS, DEFAULT_WAIT_MS };
