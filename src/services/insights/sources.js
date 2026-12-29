'use strict';

/** 5.10 GET /sources: where people come from, and what became of them. */
const { rowsOf, grouped, visitorFields, inOrder, labelFor, reached, DIMENSIONS, ACCOUNTS, at } = require('./funnel');
const { asJson } = require('./range');
const { share, meta } = require('./numbers');

const BY = ['channel', 'campaign', 'landing', 'referrer'];
const MAX_ROWS = 100;
const NUMBERS = ['accounts', 'firstValue', 'paid', 'paying', 'moneyPerMonth'];

async function sources({ range, previous, by }) {
  const { fields } = DIMENSIONS[by];
  const [visitors, accounts, about] = await Promise.all([rowsOf('v', range, {}, fields), rowsOf('a', range, {}, [...fields, 'mo']), meta()]);
  const now = Date.now();
  const groups = grouped(by, visitors, accounts, () => Object.fromEntries(NUMBERS.map((key) => [key, 0])), (g, r) => {
    const far = reached(r, ACCOUNTS);
    g.accounts += 1;
    if (far >= at.value) g.firstValue += 1;
    if (far >= at.paid) g.paid += 1;
    if (r.s12 && (!r.en || +r.en > now)) { g.paying += 1; g.moneyPerMonth += r.mo || 0; }
  });
  const sum = { visitors: visitors.length, ...Object.fromEntries(NUMBERS.map((key) => [key, 0])) };
  for (const g of groups.values()) for (const key of NUMBERS) sum[key] += g[key];
  sum.moneyPerMonth = Math.round(sum.moneyPerMonth);
  return {
    range: asJson(range), previous: asJson(previous), meta: about, by, total: groups.size,
    rows: inOrder(groups, (g) => g.accounts, MAX_ROWS).map((g) => ({
      key: g.key, label: labelFor(by, g.key), ...visitorFields(g, visitors),
      accounts: g.accounts, firstValue: g.firstValue, paid: g.paid, paidShare: share(g.paid, g.accounts),
      paying: g.paying, moneyPerMonth: Math.round(g.moneyPerMonth),
    })),
    sum,
  };
}

module.exports = { sources, BY };
