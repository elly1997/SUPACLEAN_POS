/**
 * Read-only: runs the overview, retention and decision reports against the live database and prints the headlines.
 * Usage: node scripts/check_report_insights.js
 */
require('dotenv').config();
const db = require('../server/database/query');
const router = require('../server/routes/reportInsights');

function call(path, query = {}, effectiveBranchId = null) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.get);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const res = {
      code: 200,
      status(code) { this.code = code; return this; },
      json(body) {
        if (this.code !== 200) return reject(new Error(`${path}: ${this.code} ${body.error}`));
        console.log(`\n=== ${path} ${JSON.stringify(query)} branch=${effectiveBranchId} ${Date.now() - started}ms, ${JSON.stringify(body).length} bytes`);
        return resolve(body);
      },
    };
    handler({ query, user: { role: 'admin' }, effectiveBranchId }, res);
  });
}

(async () => {
  for (const month of [undefined, '2026-11']) {
    const p = await call('/performance', { month });
    console.log(p.month, p.company.records);
    for (const b of p.branches) {
      console.log(b.rank ?? 'new', b.branch_name, 'score', b.score, b.suggestion, 'since', b.banking_since, b.checks);
      console.table(b.metrics);
    }
  }
  if (process.argv.includes('--performance')) process.exit(0);
  for (const [month, branch] of [[undefined, null], ['2026-11', null], [undefined, 8]]) {
    const s = await call('/summary', { month }, branch);
    console.log({ ...s, monthly: undefined, branches: undefined, customers: undefined });
    console.table(s.monthly);
    console.table(s.branches);
    console.table(s.customers.monthly);
    console.log(s.customers.current, s.customers.previous);
  }
  const kept = await call('/retention');
  console.log({ ...kept, monthly: undefined, missing: kept.missing.length });
  if (process.argv.includes('--overview')) process.exit(0);
  const items = await call('/items', { start_date: '2026-12-01', end_date: '2026-12-26' });
  console.log(items.totals, items.previous, items.unnamed, items.items.length);
  console.table(items.items.slice(0, 15).map(({ regular, express, ...i }) => ({ ...i, express: express.revenue })));
  if (process.argv.includes('--items')) process.exit(0);

  const stock = await call('/stock');
  console.log(stock.totals);
  console.table(stock.branches.map(({ buckets, ...b }) => b));
  console.table(stock.monthly);
  console.log(stock.weekly_flow.slice(-3));
  const list = await call('/stock/receipts');
  console.log(list.receipts.length, list.receipts.reduce((s, r) => s + r.value, 0), { ...list.receipts[0], customer_name: '-', customer_phone: '-' });

  const credit = await call('/credit');
  console.log({ ...credit.totals, by_month: undefined });
  console.table(credit.monthly);
  console.table(credit.branches.map(({ by_month, aging, ...b }) => b));
  console.table(Object.entries(credit.segments).map(([k, s]) => ({ k, ...s, customers: s.customers.length })));
  const past = await call('/credit', { month: '2026-11' });
  console.table(past.monthly);

  const exp = await call('/expense-insight');
  console.log(exp.totals, exp.baseline_months);
  console.table(exp.monthly);
  console.table(exp.categories.map(({ by_month, ...c }) => c));
  console.table(exp.branches);
  console.table(exp.other_items.slice(0, 12));

  const bank = await call('/banking', { start_date: '2026-12-01', end_date: '2026-12-31' });
  console.log(bank.start, bank.end, bank.days, bank.prev_start, bank.prev_end, bank.totals);
  console.table(bank.branches);

  const one = await call('/stock', {}, 8);
  console.log(one.branches.map((b) => [b.branch_name, b.value]));
  const oneBank = await call('/banking', { start_date: '2026-12-01', end_date: '2026-12-26' }, 8);
  console.log(oneBank.branches.map((b) => [b.branch_name, b.deposits]));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
void db;
