'use strict';

/**
 * Is this request made by a program and not by a person? Used by /api/track
 * only to leave such visits out. The user agent is never stored or logged.
 */
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|monitor|curl|wget|python|axios|node-fetch|phantom|puppeteer|playwright|selenium/i;

function isBot(userAgent) {
  const ua = typeof userAgent === 'string' ? userAgent.trim() : '';
  return !ua || BOT.test(ua);
}

module.exports = { isBot };
