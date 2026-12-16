/**
 * AI Visits: Overview insights (aiv/SPEC.md section 6). Deterministic rules
 * over numbers the overview already computed; no I/O.
 *
 * Rules (at most MAX_INSIGHTS, ranked warn > good > info, rule order inside
 * a tone):
 *   - a company visited this range and not in the previous one (good; only
 *     when a server tracker covered the whole previous range:
 *     totals.prevComparable, the AI bot flag)
 *   - a company that visited in the previous range was silent the last 7 days (warn)
 *   - AI bot errors on pages (the default Pages view: pages and "(other)")
 *     >= 5% of their hits with a known status and >= 10 (warn; never when
 *     errors are n/a)
 *   - live answers > 0 (good; the change vs the previous range only when
 *     totals.prevComparable)
 *   - unverified >= 10% of verifiable hits and >= 20 (warn)
 *   - search or answer bots visit, but no visitor from AI was recorded (info)
 *   - robots.txt blocks a bot that still visits, from the cached audit (warn)
 *   - AI bots read llms.txt (info; served reads only)
 *
 * Copy: plain short sentences, no dashes, no product name (agency clients
 * read it).
 */

const MAX_INSIGHTS = 4;
const TONE_RANK = { warn: 0, good: 1, info: 2 };

const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const times = (n) => `${fmt(n)} ${n === 1 ? 'time' : 'times'}`;
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

function listNames(names) {
  if (names.length <= 1) return names[0] || '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/**
 * @param {object} p
 * @param {object} p.site       the AiVisitSite row
 * @param {object} p.range      RangeInfo
 * @param {object} p.totals     OverviewResponse.totals (prevComparable: the AI
 *   bot numbers; prevComparableRefs: Visitors from AI, for any rule that
 *   compares referrals with the previous range)
 * @param {object[]} p.companies OverviewCompany rows plus _lastWeek (hits in the last 7 days)
 * @param {Map<string, number>} p.botHits hits per bot id in the range
 * @param {number} p.llmsHits   llms.txt reads that were served, in the range
 * @param {number} [p.errorBase] page hits with a known status (the error rate's base)
 * @param {object|null} p.access the cached audit (site.access), verdicts by lower case token
 * @param {boolean} p.tagSeen
 * @param {boolean} p.canManage
 * @param {object} p.view       query.catalogView()
 * @returns {object[]} Insight[]
 */
function build(p) {
  const out = [];
  const { totals, companies } = p;
  // Compare with the previous range only when the input the rule counts
  // covered all of it (C24): bot rules use the server tracker flag, so a
  // visitor tag that ran long before never makes a new server tracker's
  // companies "new". A range with a few tracked days would read as a big
  // rise. No flag: no comparison.
  const prevComparable = totals.prevComparable === true;

  // New company this range (only meaningful once the previous range is fully tracked).
  const fresh = prevComparable ? companies.filter((c) => c.hits > 0 && c.prevHits === 0 && c.id !== 'other') : [];
  if (fresh.length) {
    const first = fresh[0];
    out.push({
      id: 'new-company',
      tone: 'good',
      title: fresh.length === 1 ? `${first.label} started visiting` : `${listNames(fresh.map((c) => c.label))} started visiting`,
      body: fresh.length === 1
        ? `${first.label} bots read your site ${times(first.hits)} in this range. They did not visit in the previous range.`
        : `These companies read your site in this range but not in the previous one. ${first.label} visited the most, ${times(first.hits)}.`,
      tab: 'overview',
    });
  }

  // A company that visited before went silent in the last 7 days.
  const silent = companies.filter((c) => c.prevHits > 0 && (c._lastWeek || 0) === 0 && c.id !== 'other');
  if (silent.length) {
    const first = silent[0];
    out.push({
      id: 'silent-company',
      tone: 'warn',
      title: silent.length === 1 ? `${first.label} stopped visiting` : `${listNames(silent.map((c) => c.label))} stopped visiting`,
      body: `${silent.length === 1 ? `${first.label} bots have` : 'Their bots have'} not visited in the last 7 days. `
        + `${silent.length === 1 ? 'They' : `${first.label} bots`} visited ${times(first.prevHits)} in the previous range. `
        + 'Check that robots.txt and your firewall let them in.',
      tab: 'access',
    });
  }

  // Errors on pages, as a share of the page hits whose status is known (C14,
  // C25). n/a errors (no status codes reported) never warn.
  const errorBase = typeof p.errorBase === 'number' && Number.isFinite(p.errorBase) ? p.errorBase : totals.hits;
  if (typeof totals.errors === 'number' && totals.errors >= 10 && errorBase > 0 && totals.errors / errorBase >= 0.05) {
    out.push({
      id: 'bot-errors',
      tone: 'warn',
      title: 'AI bots hit errors',
      body: `${pct(totals.errors, errorBase)}% of AI bot visits to your pages (${fmt(totals.errors)}) got an error page. Fix these pages so AI can read them.`,
      tab: 'pages',
    });
  }

  // Live answers.
  if (totals.live > 0) {
    const trend = prevComparable && totals.prevLive > 0
      ? ` That is ${totals.live >= totals.prevLive ? 'up' : 'down'} from ${fmt(totals.prevLive)} in the previous range.`
      : '';
    out.push({
      id: 'live-answers',
      tone: 'good',
      title: 'AI used your pages to answer people',
      body: `AI assistants opened your pages ${times(totals.live)} to answer questions in this range.${trend}`,
      tab: 'overview',
    });
  }

  // Possible fakes.
  const verifiable = totals.verified + totals.unverified;
  if (totals.unverified >= 20 && verifiable > 0 && totals.unverified / verifiable >= 0.1) {
    out.push({
      id: 'possible-fakes',
      tone: 'warn',
      title: 'Some visits may be fake',
      body: `${fmt(totals.unverified)} visits (${pct(totals.unverified, verifiable)}% of the ones we could check) used an AI bot name `
        + 'but came from an address the operator does not list. They are still counted in the totals.',
      tab: 'overview',
    });
  }

  // Search or answer bots visit, but no visitor from AI was recorded yet.
  // The tag only reports a visit an AI assistant sent, so this is no proof
  // that the tag is missing (C13, C21): say what is known, and point
  // managers to the tag test.
  const askOrSearch = companies.reduce((n, c) => n + (c.byPurpose.search || 0) + (c.byPurpose.user || 0), 0);
  if (askOrSearch > 0 && !p.tagSeen && totals.referrals === 0) {
    out.push({
      id: 'no-tag',
      tone: 'info',
      title: 'No visitors from AI recorded yet',
      body: p.canManage
        ? 'AI search and answer bots read your site, but no visitor from AI was recorded yet. '
          + 'The visitor tag reports a visit only when an AI assistant sends someone. Test the tag in Setup to check that it works.'
        : 'AI search and answer bots read your site, but no visitor from AI was recorded yet. '
          + 'A visit shows up here when an AI assistant sends someone to the site.',
      ...(p.canManage ? { tab: 'setup' } : {}),
    });
  }

  // robots.txt blocks a bot that still visits (cached audit only).
  const verdicts = p.access && p.access.verdicts && typeof p.access.verdicts === 'object' ? p.access.verdicts : null;
  if (verdicts && p.view) {
    const blocked = [];
    const seen = new Set();
    for (const bot of p.view.bots.values()) {
      const token = bot.robotsToken ? String(bot.robotsToken).toLowerCase() : null;
      if (!token || !verdicts[token] || verdicts[token].verdict !== 'blocked') continue;
      const hits = p.botHits.get(bot.id) || 0;
      if (!hits || seen.has(bot.id)) continue;
      seen.add(bot.id);
      blocked.push({ name: bot.name, hits });
    }
    blocked.sort((a, b) => b.hits - a.hits);
    if (blocked.length) {
      const first = blocked[0];
      out.push({
        id: 'blocked-visiting',
        tone: 'warn',
        title: blocked.length === 1 ? `${first.name} is blocked but still visits` : 'Blocked bots still visit',
        body: blocked.length === 1
          ? `Your robots.txt blocks ${first.name}, but it visited ${times(first.hits)} in this range.`
          : `Your robots.txt blocks ${listNames(blocked.map((b) => b.name))}, but they still visit. ${first.name} visited ${times(first.hits)} in this range.`,
        tab: 'access',
      });
    }
  }

  // llms.txt read.
  if (p.llmsHits > 0) {
    out.push({
      id: 'llms-read',
      tone: 'info',
      title: 'AI bots read your llms.txt',
      body: `Your llms.txt file was read ${times(p.llmsHits)} in this range.`,
      tab: 'pages',
    });
  }

  return out
    .map((insight, i) => ({ insight, i }))
    .sort((a, b) => TONE_RANK[a.insight.tone] - TONE_RANK[b.insight.tone] || a.i - b.i)
    .slice(0, MAX_INSIGHTS)
    .map(({ insight }) => insight);
}

module.exports = { build, MAX_INSIGHTS };
