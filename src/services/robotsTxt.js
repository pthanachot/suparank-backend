/**
 * robots.txt (RFC 9309): the parser and the pattern matcher.
 * Pure text work, shared by AI Visits (aiVisits/access) and the free page
 * checks (services/publicFetch/robots). It requires nothing, so the free
 * tools do not reach the rest of the app through it.
 */

// robots.txt limits. Longer Allow/Disallow values have their star runs
// collapsed, then are cut. The line caps sit above anything the 512 KB fetch
// cap lets through (a rule line takes at least 7 bytes, "allow:" and a newline), so a real file is
// always read to the end: AI bot groups are usually appended at the end, and
// dropping them would show a wrong verdict as final (verify round V1-1). The
// whole 512 KB worst case costs about 150 ms; the caps only guard callers
// that pass more text.
const MAX_RULE_PATH = 2048;
const MAX_RULES = 100000;
const MAX_AGENT_LINES = 100000;

/**
 * The product token of a user-agent line value. Only its leading letters
 * count, as in Google's parser: "GPTBot/1.0", "GPTBot*" and "GPTBot, CCBot"
 * are all "gptbot". Digits stay, because AI2Bot has one.
 */
function agentToken(value) {
  const v = String(value || '').trim().toLowerCase();
  return /^\*(?:\s|$)/.test(v) ? '*' : /^[a-z0-9_-]*/.exec(v)[0];
}

/**
 * An Allow/Disallow value as stored. A value longer than MAX_RULE_PATH has
 * its star runs collapsed ("**" means "*"), then is cut. What is left after
 * the collapse is at least half literal characters, so a cut value still
 * matches no real path and still counts as a Disallow.
 */
function ruleValue(value) {
  if (value.length <= MAX_RULE_PATH) return value;
  const collapsed = value.replace(/\*+/g, '*');
  return collapsed.length <= MAX_RULE_PATH ? collapsed : collapsed.slice(0, MAX_RULE_PATH);
}

/**
 * Groups of a robots.txt: { agents: [lower case tokens], rules: [{ allow, path }] }.
 * Consecutive user-agent lines share a group; other records (Sitemap,
 * Crawl-delay) do not end a run of user-agent lines; rules before the first
 * user-agent line are ignored. Reading stops after MAX_RULES rule lines or
 * MAX_AGENT_LINES user-agent lines, which a fetched file (512 KB) never reaches.
 */
function parseRobots(text) {
  const groups = [];
  let current = null;
  let inAgents = false;
  let ruleLines = 0;
  let agentLines = 0;
  const lines = String(text || '').replace(/^﻿/, '').split(/\r\n|\r|\n/);
  for (const raw of lines) {
    const hash = raw.indexOf('#');
    const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const isAgent = key === 'user-agent' || key === 'useragent' || key === 'user agent';
    const isRule = key === 'allow' || key === 'disallow';
    if (!isAgent && !isRule) continue;
    if (ruleLines >= MAX_RULES || agentLines >= MAX_AGENT_LINES) break;
    const value = line.slice(colon + 1).trim();
    if (isAgent) {
      agentLines += 1;
      if (!current || !inAgents) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      const token = agentToken(value);
      if (token) current.agents.push(token);
      inAgents = true;
    } else {
      ruleLines += 1;
      if (current) current.rules.push({ allow: key === 'allow', path: ruleValue(value) });
      inAgents = false;
    }
  }
  return groups;
}

/**
 * Does a robots path pattern match `path`? "*" matches any run of
 * characters, a "$" at the end anchors the end, everything else is literal,
 * and the pattern only has to match the start of the path. No regex: star
 * runs collapse into one, the first literal part must start the path, each
 * later part is taken at its leftmost place after the one before (that is
 * always the best choice when "*" is the only wildcard), and with "$" the
 * last part must end the path. Linear in the pattern and the path, so a
 * hostile pattern cannot backtrack.
 */
function patternMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).replace(/\*+/g, '*').split('*');
  if (!path.startsWith(parts[0])) return false;
  let pos = parts[0].length;
  const last = parts.length - 1;
  if (last === 0) return !anchored || pos === path.length;
  for (let i = 1; i < last; i += 1) {
    const at = path.indexOf(parts[i], pos);
    if (at < 0) return false;
    pos = at + parts[i].length;
  }
  const tail = parts[last];
  if (!anchored) return path.indexOf(tail, pos) >= 0;
  return path.length - tail.length >= pos && path.endsWith(tail);
}

module.exports = { parseRobots, patternMatches, MAX_RULE_PATH, MAX_RULES, MAX_AGENT_LINES };
