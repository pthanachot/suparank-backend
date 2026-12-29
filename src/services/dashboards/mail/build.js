/**
 * The e-mail of a dashboard as subject, HTML and plain text. Pure.
 *
 * Made for mail programs: tables, inline styles, 600 px, no web font, no
 * picture but the logo, and every number is text. The class names are only for
 * dark mode and phones. A program that knows neither shows the light form.
 * Everything that a person typed is escaped here.
 */

const { htmlEscape: esc, headerSafe } = require('../../../utils/htmlEscape');
const { FONT_STACK: FONT, EMAIL_WIDTH: WIDTH } = require('../../../utils/emailTheme');
const { periodLabel } = require('./timing');
const { dayLabel, sentenceText } = require('./words');

const DEFAULT_ACCENT = '#2B5BE8';
const INK = '#111827';
const TONES = {
  good: { ink: '#047857', back: '#ECFAF3' },
  bad: { ink: '#B42318', back: '#FEF3F2' },
  none: { ink: '#5F6877', back: '#F1F3F6' },
};
const ARROWS = { up: '&uarr;', down: '&darr;' };
// Fills the preview line of an inbox, so it does not read on into the e-mail.
const PAD = '&#847;&zwnj;&nbsp;'.repeat(60);

// ─── Colours ────────────────────────────────────────────────────

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
const darker = (hex, part) => `#${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - part)).toString(16).padStart(2, '0')).join('')}`.toUpperCase();

/** The agency's colour, dark enough to be seen on white, and the colour of words on it. */
function accentOf(...choices) {
  const own = choices.find((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)) || DEFAULT_ACCENT;
  let fill = own.toUpperCase();
  while (contrast(fill, '#FFFFFF') < 3) fill = darker(fill, 0.08);
  return { fill, ink: ['#FFFFFF', INK, '#000000'].find((ink) => contrast(fill, ink) >= 4.5) };
}

// ─── Words ──────────────────────────────────────────────────────

/** 'December 2026 in numbers' | 'Last 7 days in numbers' */
const titleOf = (every, period) => `${every === 'week' ? 'Last 7 days' : periodLabel(period)} in numbers`;

function subjectOf({ client, every, period, test }) {
  const title = titleOf(every, period);
  const what = client ? `${client}: ${title.replace(/^Last/, 'last')}` : title;
  return headerSafe(`${test ? 'Test: ' : ''}${what}`);
}

/**
 * 'Compared with November 2026.' | 'Dec 22 to Dec 28, compared with the 7 days before.' | ''
 * Sources that end on other days: '7 days between Dec 19 and Dec 28, compared with ...'
 */
function datesLine({ dates, comparedWith }) {
  const versus = comparedWith && `compared with ${comparedWith}`;
  const [from, to] = dates ? [dayLabel(dates.start), dayLabel(dates.end)] : [];
  const line = [dates && (dates.mixed ? `7 days between ${from} and ${to}` : `${from} to ${to}`), versus].filter(Boolean).join(', ');
  return line && `${line[0].toUpperCase()}${line.slice(1)}.`;
}

/** 'up 12%', 'no change', 'from 7 to 166' */
function changeWords({ dir, text }) {
  if (dir === 'flat') return 'no change';
  return / to /.test(text) ? `from ${text}` : `${dir} ${text}`;
}

const labelText = (n) => [n.label, ...n.chips].join(', ');
const valueText = (n) => (n.of ? `${n.value} ${n.of}` : n.value);
const passwordWords = 'This page has a password. Your agency has it.';
const pageWords = (dates) => `The page shows ${dates}.`;
const untilWords = (until) => `Some numbers end on ${dayLabel(until)}. Newer days were not ready yet.`;

/** The first numbers, for the line under the subject in an inbox. */
const previewLine = (numbers) => numbers.slice(0, 3).map((n) => `${labelText(n)} ${n.value}${n.change ? `, ${changeWords(n.change)}` : ''}.`).join(' ');

// ─── HTML ───────────────────────────────────────────────────────

const css = (rules) => Object.entries(rules).map(([k, v]) => `${k}:${v}`).join(';');
const text = (size, line, extra = {}) => css({ 'font-family': FONT, 'font-size': `${size}px`, 'line-height': `${line}px`, ...extra });
const table = (inner, { width = '100%', style = '', cls = '' } = {}) =>
  `<table role="presentation"${width ? ` width="${width}"` : ''} cellpadding="0" cellspacing="0" border="0"${cls ? ` class="${cls}"` : ''}${style ? ` style="${style}"` : ''}>${inner}</table>`;
const gap = (h) => `<tr><td height="${h}" style="height:${h}px;font-size:0;line-height:${h}px;">&nbsp;</td></tr>`;

/** The mark with the name next to it, a wide logo alone, or the name. Without pictures the name stays readable. */
function brandRow({ name, iconUrl, logoUrl }) {
  const nameStyle = text(16, 22, { 'font-weight': 700, 'letter-spacing': '-0.01em', color: INK });
  const image = (src, alt, extra) => `<img src="${esc(src)}" alt="${esc(alt)}" height="32" style="display:block;height:32px;width:auto;max-width:200px;border:0;outline:none;text-decoration:none;${nameStyle};${extra}" />`;
  if (iconUrl) {
    return table(`<tr><td class="logo" style="padding:0 10px 0 0;vertical-align:middle;">${image(iconUrl, '', 'border-radius:6px')}</td><td class="ink" style="vertical-align:middle;${nameStyle}">${esc(name)}</td></tr>`, { width: '' });
  }
  if (logoUrl) return table(`<tr><td class="logo is-wide">${image(logoUrl, name, '')}</td></tr>`, { width: '' });
  return table(`<tr><td class="ink" style="${nameStyle}">${esc(name)}</td></tr>`, { width: '' });
}

function changeMark(change) {
  const tone = TONES[change.tone];
  const spoken = `${changeWords(change)}${change.tone === 'good' ? '. This is better' : change.tone === 'bad' ? '. This is worse' : ''}`;
  return `<span class="tone-${change.tone}" role="img" aria-label="${esc(spoken)}" style="display:inline-block;padding:1px 8px 1px 7px;border-radius:10px;background-color:${tone.back};${text(13, 18, { 'font-weight': 600, color: tone.ink })};white-space:nowrap;">${ARROWS[change.dir] ? `${ARROWS[change.dir]}&nbsp;` : ''}${esc(change.text)}</span>`;
}

function goalBar(goal, accent) {
  const part = Math.max(2, Math.round(goal.part * 100));
  const fill = goal.reached ? TONES.good.ink : accent;
  const cell = (width, color, cls = '') => `<td width="${width}%" height="6"${cls ? ` class="${cls}"` : ''} bgcolor="${color}" style="width:${width}%;height:6px;font-size:0;line-height:6px;background-color:${color};">&nbsp;</td>`;
  return table(`<tr>${cell(part, fill)}${part < 100 ? cell(100 - part, '#E6E8EC', 'track') : ''}</tr>`, { style: 'margin:8px 0 6px 0;border-radius:3px;overflow:hidden;' });
}

/** Long numbers get smaller instead of leaving their half of a phone. */
function numberSize(value, big) {
  if (big) return value.length > 11 ? 32 : 40;
  return value.length > 10 ? 19 : value.length > 7 ? 23 : 28;
}

function numberCell(n, accent, { big = false } = {}) {
  const size = numberSize(n.value, big);
  const chips = n.chips.map((c) => `<span class="mute" style="font-weight:400;color:${TONES.none.ink};">, ${esc(c)}</span>`).join('');
  return [
    `<p class="ink2" style="margin:0;${text(13, 18, { 'font-weight': 500, color: '#374151' })}">${esc(n.label)}${chips}</p>`,
    `<p class="ink" style="margin:${big ? 4 : 2}px 0 0 0;${text(size, Math.max(34, Math.round(size * 1.2)), { 'font-weight': 700, 'letter-spacing': '-0.02em', color: INK })};white-space:nowrap;">${esc(n.value)}${n.of ? `<span class="mute" style="${text(13, 18, { 'font-weight': 400, 'letter-spacing': 0, color: TONES.none.ink })}">&nbsp;${esc(n.of)}</span>` : ''}</p>`,
    n.goal ? goalBar(n.goal, accent) : '',
    n.goal ? `<p class="${n.goal.reached ? 'good' : 'mute'}" style="margin:0;${text(12, 17, { color: n.goal.reached ? TONES.good.ink : TONES.none.ink, 'font-weight': n.goal.reached ? 600 : 400 })}">${esc(n.goal.words)}</p>` : '',
    n.change ? `<p style="margin:6px 0 0 0;font-size:13px;line-height:20px;">${changeMark(n.change)}</p>` : '',
    n.note ? `<p class="mute" style="margin:6px 0 0 0;${text(12, 17, { color: TONES.none.ink })}">${esc(n.note)}</p>` : '',
  ].join('');
}

/** Two in a row. An odd one is the first: it gets the whole row and a larger number. */
function numberGrid(numbers, accent) {
  const lead = numbers.length % 2 ? 1 : 0;
  const rows = [];
  if (lead) rows.push([numbers[0]]);
  for (let i = lead; i < numbers.length; i += 2) rows.push(numbers.slice(i, i + 2));
  const line = '1px solid #E6E8EC';
  const html = rows.map((row, r) => `<tr>${row.map((n, c) => {
    const whole = row.length === 1;
    const style = `padding:18px 16px;vertical-align:top;${whole ? '' : 'width:50%;'}${r ? `border-top:${line};` : ''}${c ? `border-left:${line};` : ''}`;
    return `<td class="cell"${whole ? ' colspan="2"' : ' width="50%"'} valign="top" align="left" style="${style}">${numberCell(n, accent, { big: whole })}</td>`;
  }).join('')}</tr>`).join('');
  return table(html, { cls: 'grid', style: `border:${line};border-radius:12px;border-collapse:separate;` });
}

function sentenceList(sentences) {
  const rows = sentences.map((s, i) => {
    const words = s.parts.map((p) => (typeof p === 'string' ? esc(p) : `<strong class="ink" style="font-weight:600;color:${INK};">${esc(p.b)}</strong>`)).join('');
    const top = i ? 'padding-top:8px;' : '';
    return `<tr><td class="${s.tone === 'none' ? 'mute' : s.tone}" valign="top" width="16" style="width:16px;${top}${text(15, 23, { color: TONES[s.tone].ink })}">&bull;</td><td class="ink2" valign="top" style="${top}${text(15, 23, { color: '#374151' })}">${words}</td></tr>`;
  }).join('');
  return table(rows);
}

function button(url, label, accent) {
  return table(
    `<tr><td class="btn" align="center" bgcolor="${accent.fill}" style="border-radius:8px;background-color:${accent.fill};"><a href="${esc(url)}" target="_blank" style="display:inline-block;padding:13px 22px;border-radius:8px;${text(15, 20, { 'font-weight': 600, color: accent.ink })};text-decoration:none;">${label}</a></td></tr>`,
    { width: '' },
  );
}

const STYLES = `
  body { margin:0 !important; padding:0 !important; width:100% !important; }
  body, table, td { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
  img { -ms-interpolation-mode:bicubic; }
  @media only screen and (max-width:${WIDTH}px) {
    .out { padding:0 !important; }
    .card { border-left:0 !important; border-right:0 !important; border-top:0 !important; border-radius:0 !important; }
    .pad { padding:24px 20px 28px 20px !important; }
    .foot { padding:20px 20px 32px 20px !important; }
    .cell { padding:16px 14px !important; }
    .h1 { font-size:24px !important; line-height:30px !important; }
  }
  @media (prefers-color-scheme:dark) {
    .page { background-color:#0F1217 !important; }
    .card { background-color:#181C23 !important; border-color:#2A303A !important; }
    .ink { color:#F3F5F8 !important; }
    .ink2 { color:#D3D8E0 !important; }
    .mute { color:#A3ACBA !important; }
    .good { color:#4ADE9F !important; }
    .bad { color:#FF9B8F !important; }
    .grid, .cell { border-color:#2A303A !important; }
    .track { background-color:#2F3641 !important; }
    .tone-good { color:#4ADE9F !important; background-color:#12332A !important; }
    .tone-bad { color:#FF9B8F !important; background-color:#3B1F1D !important; }
    .tone-none { color:#C0C7D2 !important; background-color:#262C36 !important; }
    .is-wide { background-color:#FFFFFF !important; padding:6px 10px !important; border-radius:8px !important; }
    .btn { border:1px solid rgba(255,255,255,0.28) !important; }
  }`;
// Outlook on the web and on phones. In a block of its own: a program that does
// not know these selectors may drop the whole block.
const OUTLOOK_DARK = `
  [data-ogsc] .ink { color:#F3F5F8 !important; }
  [data-ogsc] .ink2 { color:#D3D8E0 !important; }
  [data-ogsc] .mute { color:#A3ACBA !important; }`;

function html(m, accent) {
  const p = (cls, style, inner) => `<p class="${cls}" style="margin:0;${style}">${inner}</p>`;
  const muted = text(14, 20, { color: TONES.none.ink });
  const small = text(12, 18, { color: TONES.none.ink });
  const link = `class="mute" style="color:${TONES.none.ink};text-decoration:underline;"`;
  const head = [
    m.client ? p('ink2', text(15, 22, { 'font-weight': 600, color: '#374151' }), esc(m.client)) : '',
    `<h1 class="ink h1" style="margin:${m.client ? 2 : 0}px 0 0 0;${text(28, 34, { 'font-weight': 700, 'letter-spacing': '-0.02em', color: INK })}">${esc(titleOf(m.every, m.period))}</h1>`,
    datesLine(m) ? p('mute', `padding-top:6px;${muted}`, esc(datesLine(m))) : '',
  ].join('');
  const rows = [
    m.test ? `<tr><td>${p('mute', muted, 'This is a test. Only you got it.')}</td></tr>${gap(20)}` : '',
    `<tr><td>${brandRow(m.brand)}</td></tr>`, gap(28),
    `<tr><td>${head}</td></tr>`, gap(22),
    `<tr><td>${numberGrid(m.numbers, accent.fill)}</td></tr>`,
    m.until ? `${gap(10)}<tr><td>${p('mute', small, untilWords(m.until))}</td></tr>` : '',
    m.sentences.length ? `${gap(26)}<tr><td><h2 class="ink" style="margin:0 0 8px 0;${text(15, 22, { 'font-weight': 700, color: INK })}">In short</h2>${sentenceList(m.sentences)}</td></tr>` : '',
    gap(28),
    `<tr><td>${button(m.url || '#', 'Open the dashboard', accent)}</td></tr>`,
    m.pageDates || m.hasPassword ? `${gap(12)}<tr><td>${p('mute', muted, [m.pageDates && esc(pageWords(m.pageDates)), m.hasPassword && passwordWords].filter(Boolean).join('<br />'))}</td></tr>` : '',
  ].join('\n');
  const foot = [
    m.replyTo ? `Questions? Write to <a href="mailto:${esc(m.replyTo)}" ${link}>${esc(m.replyTo)}</a>.<br />` : '',
    `You get this email because ${esc(m.addedBy || m.brand.name)} added your address.`,
    m.test ? '<br />Your client gets a link to unsubscribe here.' : ` <a href="${esc(m.unsubscribeUrl || '#')}" target="_blank" ${link}>Unsubscribe</a>`,
  ].join('');
  const subject = subjectOf(m);
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="x-apple-disable-message-reformatting" />
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no" />
<meta name="color-scheme" content="light dark" />
<meta name="supported-color-schemes" content="light dark" />
<title>${esc(subject)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<style>${STYLES}
</style>
<style>${OUTLOOK_DARK}
</style>
</head>
<body class="page" style="margin:0;padding:0;background-color:#F4F5F7;">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${esc(previewLine(m.numbers))}${PAD}</div>
${table(`<tr><td class="out" align="center" style="padding:32px 8px;">
<!--[if mso]><table role="presentation" width="${WIDTH}" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
${table(`<tr><td class="card pad" align="left" style="padding:32px 30px 34px 30px;background-color:#FFFFFF;border:1px solid #E6E8EC;border-radius:14px;">
${table(rows)}
</td></tr>
<tr><td class="foot" align="left" style="padding:20px 30px 8px 30px;">${p('mute', small, foot)}</td></tr>`, { style: `width:100%;max-width:${WIDTH}px;` })}
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>`, { cls: 'page', style: 'background-color:#F4F5F7;' })}
</body>
</html>`;
}

// ─── Plain text ─────────────────────────────────────────────────

function plain(m) {
  const number = (n) => {
    const about = [n.goal && n.goal.words, n.change && changeWords(n.change), n.note].filter(Boolean).join('. ');
    return `${labelText(n)}: ${valueText(n)}${about ? ` (${about})` : ''}`;
  };
  return [
    m.test ? 'This is a test. Only you got it.\n' : null,
    m.brand.name,
    '',
    m.client || null,
    titleOf(m.every, m.period),
    datesLine(m) || null,
    '',
    ...m.numbers.map(number),
    m.until ? untilWords(m.until) : null,
    ...(m.sentences.length ? ['', 'In short', ...m.sentences.map((s) => `- ${sentenceText(s)}`)] : []),
    '',
    m.url ? `Open the dashboard: ${m.url}` : null,
    m.pageDates ? pageWords(m.pageDates) : null,
    m.hasPassword ? passwordWords : null,
    '',
    m.replyTo ? `Questions? Write to ${m.replyTo}.` : null,
    `You get this email because ${m.addedBy || m.brand.name} added your address.`,
    m.test ? 'Your client gets a link to unsubscribe here.' : null,
    m.unsubscribeUrl && !m.test ? `Unsubscribe: ${m.unsubscribeUrl}` : null,
  ].filter((line) => line !== null).join('\n');
}

/**
 * m: { brand: { name, iconUrl, logoUrl }, addedBy, accents: [color, ...], client, every,
 *      period, dates, comparedWith, numbers, sentences, until, url, pageDates, hasPassword,
 *      replyTo, unsubscribeUrl, test }
 */
function buildMail(m) {
  return { subject: subjectOf(m), html: html(m, accentOf(...(m.accents || []))), text: plain(m) };
}

module.exports = { buildMail, subjectOf, accentOf, contrast };
