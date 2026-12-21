/**
 * Puppeteer config (UX lane 2, #1: PDF export failed on every deploy).
 *
 * By default puppeteer downloads Chrome into ~/.cache/puppeteer at install.
 * A build image that does not keep the home cache (Railway with Nixpacks)
 * then starts with no browser, and every PDF and server PNG answers 501.
 * On a deploy, keeping the download inside the app folder ships it with the
 * app.
 *
 * Only on a deploy (review EXP-4): a dev machine keeps the home cache, so the
 * Chrome already downloaded there still works (no 300 MB download, and PDF
 * export, server PNG and PDF import keep working locally).
 *
 * A deploy is: Railway (it sets RAILWAY_* at build and at run time), or
 * PUPPETEER_IN_APP_CACHE=1 for any other host. Puppeteer reads this file
 * from the working directory both when it installs Chrome and when the
 * server starts, so the two agree as long as both see the same env.
 * PUPPETEER_CACHE_DIR still wins over this file (puppeteer reads it first),
 * and PUPPETEER_EXECUTABLE_PATH still overrides the path (a system Chrome).
 */
const { join } = require('path');

function isDeploy(env = process.env) {
  return Boolean(
    env.RAILWAY_ENVIRONMENT ||
      env.RAILWAY_ENVIRONMENT_NAME ||
      env.RAILWAY_PROJECT_ID ||
      env.PUPPETEER_IN_APP_CACHE === '1'
  );
}

const IN_APP_CACHE = join(__dirname, '.cache', 'puppeteer');

module.exports = isDeploy() ? { cacheDirectory: IN_APP_CACHE } : {};
// Not puppeteer options (puppeteer ignores unknown keys); for tests.
Object.defineProperty(module.exports, '_isDeploy', { value: isDeploy, enumerable: false });
Object.defineProperty(module.exports, '_inAppCache', { value: IN_APP_CACHE, enumerable: false });
