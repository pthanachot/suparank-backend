'use strict';

/**
 * The background part: fetches icons and looks for the websites of brands, a
 * few at a time, never for the answer that asked. It does nothing until the
 * server calls start(), so a test or a script never opens a website by itself.
 *
 * Limits of one process: MAX_WAITING jobs in line (more are dropped, the next
 * read asks again), AT_ONCE at the same time and PER_DAY a day. Two processes
 * never do the same job: a row is claimed first (store.js).
 */

const { DAY } = require('./store');
const { fetchIcon } = require('./fetchIcon');
const { findBrandSite } = require('./brandSite');

const AT_ONCE = 4;
const MAX_WAITING = 500;
const PER_DAY = 3000;
const OK_DAYS = 30;
const NONE_DAYS = 7;
const BRAND_DAYS = 30;
const RETRY_DAYS = 2; // a brand whose website did not answer

function createWork({ store, fetchUrl, now = () => new Date(), perDay = PER_DAY, maxWaiting = MAX_WAITING } = {}) {
  const waiting = new Map(); // 'icon example.com' -> job
  const busy = new Set();
  const today = { day: '', done: 0 };
  let on = false;
  let idle = [];

  const isOff = () => String(process.env.SITE_ICONS || '').trim().toLowerCase() === 'off';
  const after = (days) => new Date(+now() + days * DAY);

  function roomToday() {
    const day = now().toISOString().slice(0, 10);
    if (today.day !== day) Object.assign(today, { day, done: 0 });
    return today.done < perDay;
  }

  async function doIcon(domain) {
    if (!(await store.claimIcon(domain, now()))) return;
    const { status, icon } = await fetchIcon(domain, { fetchUrl });
    await store.saveIcon(domain, { status, icon, nextAt: after(icon ? OK_DAYS : NONE_DAYS), now: now() });
  }

  async function doBrand(key, name) {
    if (!(await store.claimBrand(key, now()))) return;
    const { domain, sure } = await findBrandSite(name, { fetchUrl });
    await store.saveBrand(key, { domain, nextAt: after(sure ? BRAND_DAYS : RETRY_DAYS), now: now() });
    if (domain) add(`icon ${domain}`, () => doIcon(domain));
  }

  function pump() {
    while (on && busy.size < AT_ONCE && waiting.size > 0 && roomToday()) {
      const [id, job] = waiting.entries().next().value;
      waiting.delete(id);
      busy.add(id);
      today.done += 1;
      job().catch((err) => console.warn('[site-icons] job failed:', err.message)).finally(() => {
        busy.delete(id);
        pump();
      });
    }
    if (busy.size === 0) {
      const done = idle;
      idle = [];
      for (const fn of done) fn();
    }
  }

  function add(id, job) {
    if (!on || isOff() || waiting.has(id) || busy.has(id) || waiting.size >= maxWaiting || !roomToday()) return;
    waiting.set(id, job);
    setImmediate(pump); // after the answer that asked
  }

  return {
    icon: (domain) => add(`icon ${domain}`, () => doIcon(domain)),
    brand: (key, name) => add(`brand ${key}`, () => doBrand(key, name)),
    start() { on = true; },
    stop() { on = false; waiting.clear(); },
    /** Resolves when nothing is left to do. For tests and one-off runs. */
    settled: () => new Promise((resolve) => { idle.push(resolve); setImmediate(pump); }),
    _state: () => ({ waiting: waiting.size, busy: busy.size, done: today.done }),
  };
}

module.exports = { createWork, AT_ONCE, OK_DAYS, NONE_DAYS, BRAND_DAYS, RETRY_DAYS };
