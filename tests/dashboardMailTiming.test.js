/**
 * The e-mail of a dashboard without a database: when it goes out, how it writes
 * numbers, and what is in the HTML and the text.
 *   node --test tests/dashboardMailTiming.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const timing = require('../src/services/dashboards/mail/timing');
const words = require('../src/services/dashboards/mail/words');
const { buildMail, accentOf, contrast } = require('../src/services/dashboards/mail/build');

const at = (text) => new Date(`${text}Z`);
const plan = (extra = {}) => ({ ...timing.DEFAULTS, on: true, activeFrom: at('2026-01-01T00:00'), ...extra });
const due = (schedule, now) => {
  const d = timing.dueSlot(schedule, at(now));
  return d && [d.period, d.sendAt.toISOString().slice(0, 16), d.late];
};
const next = (schedule, now, done) => {
  const s = timing.nextSlot(schedule, at(now), new Set(done || []));
  return s && [s.period, s.sendAt.toISOString().slice(0, 16)];
};

// ─── When ───────────────────────────────────────────────────────

test('every month: the last full month, on its day and hour', () => {
  const s = plan();
  assert.deepEqual(due(s, '2027-01-05T12:59'), ['2026-11', '2026-12-05T13:00', true], 'one minute early: still the one before');
  assert.deepEqual(due(s, '2027-01-05T13:00'), ['2026-12', '2027-01-05T13:00', false], 'over New Year');
  assert.deepEqual(next(s, '2027-01-05T12:59'), ['2026-12', '2027-01-05T13:00']);
  assert.deepEqual(next(s, '2027-01-05T13:00'), ['2027-01', '2027-02-05T13:00']);
});

test('month ends of 28, 29, 30 and 31 days never skip or repeat a month', () => {
  for (const [day, hourUtc] of [[4, 0], [28, 23]]) {
    for (const from of ['2026-01-01T00:20', '2028-01-01T00:20']) {
      const s = plan({ day, hourUtc, activeFrom: at(from) });
      const seen = [];
      for (let t = at(from).getTime(); seen.length < 14; t += timing.HOUR_MS) {
        const d = timing.dueSlot(s, new Date(t));
        if (d && seen[seen.length - 1] !== d.period) {
          assert.ok(t - d.sendAt.getTime() < timing.HOUR_MS, 'found in the hour it was due');
          assert.equal(d.sendAt.getUTCDate(), day);
          seen.push(d.period);
        }
      }
      assert.equal(new Set(seen).size, 14);
      assert.deepEqual(seen, [...seen].sort());
    }
  }
});

test('every week: one e-mail in each ISO week, also over New Year', () => {
  const s = plan({ every: 'week' });
  assert.deepEqual(due(s, '2026-12-28T13:20'), ['2026-W53', '2026-12-28T13:00', false]);
  assert.deepEqual(due(s, '2027-01-04T13:20'), ['2027-W01', '2027-01-04T13:00', false]);
  assert.deepEqual(due({ ...s, weekday: 0 }, '2027-01-03T13:20'), ['2026-W53', '2027-01-03T13:00', false], 'Sunday ends the week');
  assert.deepEqual(due({ ...s, weekday: 5 }, '2027-01-01T13:20'), ['2026-W53', '2027-01-01T13:00', false]);
  assert.equal(timing.weekKey(at('2024-12-30T00:00').getTime()), '2025-W01');
  assert.equal(timing.weekKey(at('2021-01-03T23:59').getTime()), '2020-W53');
  assert.equal(timing.periodLabel('2026-W53'), 'Week of Dec 28, 2026');
  assert.equal(timing.periodLabel('2027-W01'), 'Week of Jan 4, 2027');
  assert.equal(timing.periodLabel('2026-12'), 'December 2026');
});

test('turned on late: nothing for a time that has passed', () => {
  assert.equal(due(plan({ activeFrom: at('2026-12-05T13:01') }), '2026-12-05T13:20'), null);
  assert.equal(due(plan({ activeFrom: at('2026-12-05T13:01') }), '2027-01-05T13:20')[0], '2026-12');
  assert.equal(due(plan({ activeFrom: at('2026-12-05T12:59') }), '2026-12-05T13:20')[0], '2026-11');
  assert.equal(due(plan({ on: false }), '2026-12-05T13:20'), null);
  assert.equal(due(plan({ activeFrom: null }), '2026-12-05T13:20'), null);
});

test('missed hours: three days, then it is too late', () => {
  assert.equal(due(plan(), '2026-12-08T13:00')[2], false);
  assert.equal(due(plan(), '2026-12-08T13:01')[2], true);
});

test('the next date passes over a period that has its e-mail', () => {
  assert.deepEqual(next(plan({ day: 20 }), '2026-12-10T00:00', ['2026-11']), ['2026-12', '2027-01-20T13:00']);
  assert.deepEqual(next(plan({ every: 'week', weekday: 5 }), '2026-12-29T00:00', ['2026-W53']), ['2027-W01', '2027-01-08T13:00']);
  assert.equal(next(plan({ on: false }), '2026-12-10T00:00'), null);
});

test('settings from outside: only whole values in range', () => {
  assert.deepEqual(timing.readTiming({ day: 28 }), { every: 'month', day: 28, weekday: 1, hourUtc: 13 });
  for (const bad of [{ day: 3 }, { day: 29 }, { day: '5' }, { day: 5.5 }, { weekday: 7 }, { weekday: -1 }, { hourUtc: 24 }, { every: 'day' }, { every: null }]) {
    assert.equal(timing.readTiming(bad), null, JSON.stringify(bad));
  }
  const month = { every: 'month', day: 5, weekday: 1, hourUtc: 13 };
  assert.equal(timing.movesTime(month, { ...month, weekday: 3 }), false, 'a weekday means nothing for a month');
  assert.equal(timing.movesTime(month, { ...month, every: 'week' }), true);
});

// ─── Words ──────────────────────────────────────────────────────

test('changes: arrow and tone follow what is better', () => {
  const t = (value, previous, extra = {}) => ({ value, previous, change: value - previous, changePct: previous ? ((value - previous) / previous) * 100 : null, ...extra });
  assert.deepEqual(words.changeView(t(112, 100), 'gsc.clicks'), { dir: 'up', tone: 'good', text: '12%' });
  assert.deepEqual(words.changeView(t(90, 100), 'gsc.clicks'), { dir: 'down', tone: 'bad', text: '10%' });
  assert.deepEqual(words.changeView(t(3, 5), 'gsc.position'), { dir: 'up', tone: 'good', text: '2.0' }, 'place 3 is up from place 5');
  assert.deepEqual(words.changeView(t(166, 7, { changePct: null }), 'gsc.clicks'), { dir: 'up', tone: 'good', text: '7 to 166' });
  assert.deepEqual(words.changeView(t(100, 100), 'gsc.clicks'), { dir: 'flat', tone: 'none', text: 'No change' });
  assert.equal(words.changeView({ value: 4, previous: null }, 'gsc.clicks'), null);
  const chance = words.changeView(t(42, 30, { verdict: 'chance' }), 'ai.mentionRate');
  assert.deepEqual([chance.tone, chance.hint], ['none', 'Can be chance']);
});

// ─── The e-mail ─────────────────────────────────────────────────

const number = (extra = {}) => ({ key: 'gsc.clicks', label: 'Clicks from Google', chips: [], value: '12,480', of: '', change: { dir: 'up', tone: 'good', text: '12%' }, note: '', ...extra });
const letter = (extra = {}) => buildMail({
  brand: { name: 'Harbor Studio', iconUrl: '', logoUrl: '' }, accents: [], client: 'Harbor Dental', every: 'month', period: '2026-12', comparedWith: 'November 2026',
  numbers: [number()], sentences: [], until: null, url: 'https://reports.example.com/d/abc?range=2026-12', hasPassword: false, replyTo: 'hello@example.com',
  unsubscribeUrl: 'https://reports.example.com/report-email/unsubscribe/tok', ...extra,
});

test('subject, title and link', () => {
  const m = letter();
  assert.equal(m.subject, 'Harbor Dental: December 2026 in numbers');
  assert.equal(letter({ every: 'week', period: '2026-W53' }).subject, 'Harbor Dental: last 7 days in numbers');
  assert.match(letter({ every: 'week', dates: { start: '2026-12-28', end: '2027-01-03' }, comparedWith: 'the 7 days before' }).text, /^Dec 28 to Jan 3, compared with the 7 days before\.$/m);
  assert.doesNotMatch(letter({ comparedWith: '' }).html, /ompared with/);
  assert.equal(letter({ test: true }).subject, 'Test: Harbor Dental: December 2026 in numbers');
  assert.equal(letter({ client: 'A\r\nBcc: x@example.com' }).subject.includes('\n'), false);
  for (const part of [m.html, m.text]) {
    for (const said of ['December 2026 in numbers', 'Compared with November 2026.', 'Clicks from Google', '12,480', 'https://reports.example.com/d/abc?range=2026-12', 'hello@example.com', 'https://reports.example.com/report-email/unsubscribe/tok', 'Harbor Studio added your address']) {
      assert.ok(part.includes(said), said);
    }
    assert.doesNotMatch(part, /password|suparank|undefined|null|NaN|—|!(?!DOCTYPE|--|\[|important)/i);
  }
  assert.doesNotMatch(m.html, /<img/, 'no picture needed');
});

test('password, month that is not complete, and a test', () => {
  const m = letter({ hasPassword: true, until: '2026-12-29', test: true });
  for (const part of [m.html, m.text]) {
    assert.match(part, /This page has a password\. Your agency has it\./);
    assert.match(part, /Some numbers end on Dec 29\./);
    assert.match(part, /This is a test\. Only you got it\./);
    assert.doesNotMatch(part, /unsubscribe\/tok/);
  }
});

test('dates that the owner fixed: the e-mail says what the page shows', () => {
  const m = letter({ pageDates: 'the last 28 days', hasPassword: true });
  assert.match(m.html, /The page shows the last 28 days\.<br \/>This page has a password\./);
  assert.match(m.text, /^The page shows the last 28 days\.\nThis page has a password\. Your agency has it\.$/m);
  assert.doesNotMatch(letter({ pageDates: '' }).html, /The page shows/);
});

test('typed text is escaped, and stays readable in the text part', () => {
  const m = letter({ client: '<b>A & B</b>', numbers: [number({ label: '"><script>', chips: ['<i>'] })], brand: { name: 'X" onload="y', iconUrl: 'https://cdn.example.com/a.png?x="y', logoUrl: '' } });
  assert.doesNotMatch(m.html, /<script|<b>A|<i>|x="y/);
  assert.ok(m.text.includes('<b>A & B</b>'));
});

test('a change is never said by color alone', () => {
  const m = letter({ numbers: [number({ change: { dir: 'down', tone: 'bad', text: '8%' } }), number({ change: { dir: 'flat', tone: 'none', text: 'No change' } })] });
  assert.match(m.html, /&darr;&nbsp;8%/);
  assert.match(m.html, /aria-label="down 8%\. This is worse"/);
  assert.match(m.html, /No change/);
  assert.match(m.text, /\(down 8%\)/);
});

test('every accent gives a button that can be read', () => {
  for (const own of ['#FFFFFF', '#FFFF00', '#2B5BE8', '#000000', '#7FFFD4', '#808080', '#E11D48']) {
    const { fill, ink } = accentOf(own);
    assert.ok(contrast(fill, '#FFFFFF') >= 3, `${own} on the page`);
    assert.ok(ink && contrast(fill, ink) >= 4.5, `${own}: words on it`);
  }
  assert.equal(accentOf(null, 'red', '#1D4ED8').fill, '#1D4ED8');
  assert.equal(accentOf('javascript:1').fill, '#2B5BE8');
});
