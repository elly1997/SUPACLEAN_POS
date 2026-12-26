const test = require('node:test');
const assert = require('node:assert/strict');
const {
  monthsEndingAt,
  monthEnd,
  weekStart,
  stockBucket,
  stockHealth,
  buildStockReport,
  creditSegment,
  buildCreditReport,
  expenseClass,
  expenseTrend,
  buildExpenseReport,
  buildBankingReport,
  buildRetention,
  buildSummaryReport,
  buildItemsReport,
} = require('./reportInsights');

const branchNames = { 1: 'Moshono', 8: 'Uhuru' };

test('months roll across a year boundary', () => {
  assert.deepEqual(monthsEndingAt('2027-01', 3), ['2026-11', '2026-12', '2027-01']);
  assert.equal(monthEnd('2028-02'), '2028-02-29');
});

test('weeks start on Monday, including for a Sunday', () => {
  assert.equal(weekStart('2026-12-21'), '2026-12-21');
  assert.equal(weekStart('2026-12-27'), '2026-12-21');
});

test('stock ages fall in the right bucket at each edge', () => {
  assert.equal(stockBucket(7), 'd0_7');
  assert.equal(stockBucket(8), 'd8_14');
  assert.equal(stockBucket(30), 'd15_30');
  assert.equal(stockBucket(31), 'd31_60');
  assert.equal(stockBucket(91), 'd90_plus');
});

test('stock health uses the worse of ageing and cash tied up', () => {
  assert.equal(stockHealth({ agedSharePct: 10, cashDays: 5 }), 'healthy');
  assert.equal(stockHealth({ agedSharePct: 25, cashDays: 5 }), 'watch');
  assert.equal(stockHealth({ agedSharePct: 10, cashDays: 30 }), 'critical');
});

test('stock report totals match the sum of branches', () => {
  const report = buildStockReport({
    today: '2026-12-26',
    receipts: [
      { branch_id: 1, age_days: 3, is_ready: false, pieces: 2, value: '10000', unpaid: '4000' },
      { branch_id: 8, age_days: 95, is_ready: true, pieces: 5, value: '30000', unpaid: '30000' },
    ],
    flow: [{ branch_id: 1, day: '2026-12-20', intake: '20000', collected: '10000' }],
    money: [
      { branch_id: 1, day: '2026-12-20', channel: 'cash', amount: '300000' },
      { branch_id: 1, day: '2026-10-01', channel: 'cash', amount: '999' },
    ],
    expenses: [],
    monthEnds: [{ day: '2026-12-26', value: '40000', receipts: 2 }],
    branchNames,
  });
  assert.equal(report.totals.value, 40000);
  assert.equal(report.branches.reduce((s, b) => s + b.value, 0), 40000);
  assert.equal(report.totals.money_30d, 300000);
  assert.equal(report.totals.cash_days, 3.4); // 34,000 owed / 10,000 a day
  assert.equal(report.totals.clearance_pct, 50);
  assert.equal(report.branches[0].health, 'critical');
  assert.equal(report.branches[0].cash_days, null); // no income: not a made-up number
  assert.equal(report.monthly[0].money_received, 300000);
});

test('credit segments', () => {
  assert.equal(creditSegment({ given: 5, given_prev: 0, outstanding: 5 }), 'new');
  assert.equal(creditSegment({ given: 9, given_prev: 5, outstanding: 0 }), 'rising');
  assert.equal(creditSegment({ given: 0, given_prev: 5, outstanding: 0 }), 'falling');
  assert.equal(creditSegment({ given: 0, given_prev: 0, outstanding: 5 }), 'inactive_debt');
  assert.equal(creditSegment({ given: 0, given_prev: 0, outstanding: 0 }), null);
});

test('credit compares a part-finished month with the same days last month', () => {
  const report = buildCreditReport({
    today: '2026-12-10',
    month: '2026-12',
    months: ['2026-11', '2026-12'],
    daily: [
      { branch_id: 1, day: '2026-11-05', given: 100, collected: 0 },
      { branch_id: 1, day: '2026-11-25', given: 900, collected: 0 },
      { branch_id: 1, day: '2026-12-04', given: 150, collected: 50 },
    ],
    open: [{ branch_id: 1, age_days: 40, unpaid: 1100, collected_unpaid: 0 }],
    customers: [],
    branchNames,
  });
  assert.equal(report.totals.given_prev, 100);
  assert.equal(report.totals.given_change_pct, 50);
  // November closed at 1,000: today's 1,100 less December's net 100.
  assert.deepEqual(report.monthly.map((m) => m.balance), [1000, 1100]);
  assert.equal(report.monthly[0].given, 1000); // the trend still shows full months
  assert.equal(report.totals.aging.d31_60, 1100);
});

test('a past month is rolled back using later months', () => {
  const report = buildCreditReport({
    today: '2026-12-10',
    month: '2026-11',
    months: ['2026-10', '2026-11'],
    daily: [
      { branch_id: 1, day: '2026-11-05', given: 100, collected: 0 },
      { branch_id: 1, day: '2026-12-04', given: 300, collected: 0 },
    ],
    open: [{ branch_id: 1, age_days: 6, unpaid: 400, collected_unpaid: 0 }],
    customers: [],
    branchNames,
  });
  assert.deepEqual(report.monthly.map((m) => m.balance), [0, 100]);
  assert.equal(report.is_partial, false);
});

test('expense class: saved choice wins, then default, then reduce', () => {
  assert.equal(expenseClass(' School  Fees '), 'pause');
  assert.equal(expenseClass('school fees', { 'school fees': 'protect' }), 'protect');
  assert.equal(expenseClass('Something new'), 'reduce');
  assert.equal(expenseClass('Something new', { 'something new': 'nonsense' }), 'reduce');
});

test('expense trend ignores small rises', () => {
  assert.equal(expenseTrend(20000, 5000), 'steady');
  assert.equal(expenseTrend(200000, 100000), 'over');
  assert.equal(expenseTrend(110000, 100000), 'steady');
  assert.equal(expenseTrend(40000, 0), 'new');
  assert.equal(expenseTrend(50000, 100000), 'down');
});

test('expense report compares like with like and leaves out non-costs', () => {
  const row = (day, category, amount) => ({ branch_id: 1, day, category, amount, entries: 1 });
  const report = buildExpenseReport({
    today: '2026-12-10',
    month: '2026-12',
    months: monthsEndingAt('2026-12', 6),
    rows: [
      row('2026-10-05', 'Lunch', 100000),
      row('2026-11-05', 'lunch ', 100000),
      row('2026-11-25', 'Lunch', 500000),
      row('2026-12-05', 'Lunch', 200000),
      row('2026-12-06', 'lipa namba', 70000),
    ],
    money: [{ branch_id: 1, day: '2026-12-05', channel: 'cash', amount: 1000000 }],
    otherItems: [],
    overrides: {},
    branchNames,
  });
  assert.deepEqual(report.baseline_months, ['2026-10', '2026-11']); // September had no expenses
  const lunch = report.categories.find((c) => c.key === 'lunch');
  assert.equal(lunch.baseline, 100000);
  assert.equal(lunch.typical_month, 350000);
  assert.equal(lunch.trend, 'over');
  assert.equal(report.totals.amount, 200000);
  assert.equal(report.totals.excluded, 70000);
  assert.equal(report.totals.ratio_pct, 20);
});

test('banking averages over every day in the period', () => {
  const report = buildBankingReport({
    start: '2026-12-01',
    end: '2026-12-10',
    prevStart: '2026-11-21',
    prevEnd: '2026-11-30',
    deposits: [
      { branch_id: 1, day: '2026-12-02', amount: 300000, entries: 1 },
      { branch_id: 8, day: '2026-12-02', amount: 100000, entries: 1 },
      { branch_id: 8, day: '2026-12-05', amount: 100000, entries: 1 },
      { branch_id: 1, day: '2026-11-25', amount: 250000, entries: 1 },
    ],
    money: [
      { branch_id: 1, day: '2026-12-02', channel: 'cash', amount: 1100000 },
      { branch_id: 1, day: '2026-12-02', channel: 'mobile', amount: 200000 },
    ],
    cashExpenses: [{ branch_id: 1, day: '2026-12-03', amount: 100000 }],
    branchNames,
  });
  assert.equal(report.totals.deposits, 500000);
  assert.equal(report.totals.deposits_per_day, 50000);
  assert.equal(report.totals.deposit_days, 2);
  assert.equal(report.totals.deposits_per_banking_day, 250000);
  assert.equal(report.totals.deposits_change_pct, 100);
  assert.equal(report.totals.mobile_per_day, 20000);
  assert.equal(report.totals.banked_pct, 50);
  assert.equal(report.daily.length, 10);
  // Branch daily averages add up to the business average.
  assert.equal(report.branches.reduce((s, b) => s + b.deposits_per_day, 0), 50000);
});

const visits = [
  { month: '2026-10', customers: 100, new_customers: 100, retained: 0, customers_to_date: 90, new_to_date: 90, retained_to_date: 0 },
  { month: '2026-11', customers: 120, new_customers: 50, retained: 40, customers_to_date: 100, new_to_date: 45, retained_to_date: 30 },
  { month: '2026-12', customers: 80, new_customers: 20, retained: 36, customers_to_date: 80, new_to_date: 20, retained_to_date: 36 },
];

test('retention compares a part-finished month with the same days last month', () => {
  const r = buildRetention({ month: '2026-12', months: ['2026-11', '2026-12'], visits, cutoffDay: 26 });
  assert.equal(r.current.retention_pct, 30);
  assert.equal(r.current.missing, 84);
  assert.equal(r.current.returning, 24);
  assert.equal(r.previous.retained, 30);
  assert.equal(r.previous.retention_pct, 30);
  assert.equal(r.monthly[0].retained, 40);
});

const summary = (over = {}) => buildSummaryReport({
  today: '2026-12-26',
  month: '2026-12',
  months: ['2026-11', '2026-12'],
  sales: [
    { branch_id: 1, day: '2026-12-02', amount: '1000', receipts: 2 },
    { branch_id: 8, day: '2026-12-03', amount: '3000', receipts: 4 },
    { branch_id: 8, day: '2026-11-10', amount: '2000', receipts: 3 },
    { branch_id: 8, day: '2026-11-29', amount: '5000', receipts: 3 },
  ],
  credit: [{ branch_id: 8, day: '2026-12-03', given: '1000', collected: '200' }],
  money: [{ branch_id: 8, day: '2026-12-03', amount: '2500' }],
  expenses: [
    { branch_id: 1, day: '2026-12-04', category: 'Lunch', amount: '300' },
    { branch_id: 1, day: '2026-12-04', category: 'lipa namba', amount: '900' },
  ],
  deposits: [{ branch_id: 1, day: '2026-12-05', amount: '700' }],
  visits,
  stock: [{ value: '400', receipts: 1 }, { value: '500', receipts: 2 }],
  overrides: {},
  target: 5000,
  branchNames,
  ...over,
});

test('summary splits sales into cash and credit, and ranks branches', () => {
  const s = summary();
  assert.equal(s.current.sales, 4000);
  assert.equal(s.current.cash_sales, 3000);
  assert.equal(s.current.credit_sales, 1000);
  assert.equal(s.previous.sales, 2000);
  assert.equal(s.changes.sales, 100);
  assert.equal(s.monthly[0].sales, 7000);
  assert.deepEqual(s.branches.map((b) => [b.branch_id, b.sales]), [[8, 3000], [1, 1000]]);
  assert.equal(s.target_pct, 50);
  assert.equal(s.changes.stock, 25);
});

test('summary leaves out non-costs and keeps hidden figures hidden', () => {
  assert.equal(summary().current.expenses, 300);
  const hidden = summary({ expenses: null, deposits: null });
  assert.equal(hidden.current.expenses, null);
  assert.equal(hidden.changes.deposits, null);
  assert.deepEqual(hidden.top_expenses, []);
});

test('items split regular and express, and unnamed sales are kept apart', () => {
  const r = buildItemsReport({
    start: '2026-12-01', end: '2026-12-26', prevStart: '2026-11-05', prevEnd: '2026-11-30',
    rows: [
      { item: 'Suit 2 pcs', is_express: false, is_current: true, pieces: 2, revenue: '10000' },
      { item: 'suit 2  pcs ', is_express: true, is_current: true, pieces: 1, revenue: '10000' },
      { item: 'Suit 2 pcs', is_express: false, is_current: false, pieces: 2, revenue: '10000' },
      { item: 'Blankets', is_express: false, is_current: true, pieces: 4, revenue: '15000' },
      { item: 'Carpets', is_express: false, is_current: false, pieces: 1, revenue: '9000' },
      { item: null, is_express: false, is_current: true, pieces: 1, revenue: '5000' },
      { item: '', is_express: false, is_current: false, pieces: 1, revenue: '7000' },
    ],
  });
  assert.deepEqual(r.items.map((i) => [i.name, i.revenue, i.pieces]), [['Suit 2 pcs', 20000, 3], ['Blankets', 15000, 4]]);
  assert.equal(r.items[0].express.revenue, 10000);
  assert.equal(r.items[0].change_pct, 100);
  assert.equal(r.items[1].change_pct, null);
  assert.equal(r.totals.revenue, 40000);
  assert.equal(r.totals.express_share_pct, 25);
  assert.equal(r.previous.revenue, 26000);
  assert.deepEqual(r.unnamed, { revenue: 5000, previous_revenue: 7000 });
});
