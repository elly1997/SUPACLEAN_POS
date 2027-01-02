const test = require('node:test');
const assert = require('node:assert/strict');
const { RULES, points, suggestBonus, buildRecord, buildPerformanceReport } = require('./performanceReport');
const { addDays } = require('./reportInsights');

test('weights add up to 100', () => {
  assert.equal(Object.values(RULES.weights).reduce((a, b) => a + b, 0), 100);
});

test('points: level earns half, limits are capped, and stock growth loses points', () => {
  assert.equal(points(0, 70, 50), 35);
  assert.equal(points(50, 70, 50), 70);
  assert.equal(points(400, 70, 50), 70);
  assert.equal(points(-80, 70, 50), 0);
  assert.equal(points(25, 10, 25, false), 0);
  assert.equal(points(null, 10, 50), 5);
});

test('bonus suggestions change exactly at the limits', () => {
  assert.equal(suggestBonus(50), 'raise');
  assert.equal(suggestBonus(49.9), 'keep');
  assert.equal(suggestBonus(-9.9), 'keep');
  assert.equal(suggestBonus(-10), 'cut');
  assert.equal(suggestBonus(null), 'none');
});

test('records tell a new best from being on pace or behind', () => {
  const monthly = [{ month: '2026-10', sales: 100 }, { month: '2026-11', sales: 90 }, { month: '2026-12', sales: 95 }];
  assert.equal(buildRecord(monthly, '2026-12', 'sales', 114).status, 'on_pace');
  assert.equal(buildRecord(monthly, '2026-12', 'sales').status, 'behind');
  assert.equal(buildRecord(monthly, '2026-12', 'sales').gap, -5);
  assert.equal(buildRecord([...monthly.slice(0, 2), { month: '2026-12', sales: 101 }], '2026-12', 'sales').status, 'record');
  assert.equal(buildRecord(monthly.slice(2), '2026-12', 'sales').status, 'none');
});

/** Every branch takes an order every day from `from` to `to`, except on `closed` days. */
const openEveryDay = (from, to, closed = []) => {
  const rows = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    if (!closed.includes(day)) rows.push(...[1, 2, 3].map((id) => ({ branch_id: id, day, amount: '100' })));
  }
  return rows;
};

// Averages stop at yesterday, so December has ten measured days here.
const report = (over = {}) => buildPerformanceReport({
  today: '2026-12-11',
  month: '2026-12',
  months: ['2026-11', '2026-12'],
  deposits: [
    { branch_id: 1, day: '2026-11-05', amount: '3000' },
    { branch_id: 1, day: '2026-12-05', amount: '1600' },
    { branch_id: 2, day: '2026-11-16', amount: '1500' },
    { branch_id: 2, day: '2026-12-02', amount: '1000' },
    { branch_id: 3, day: '2026-11-28', amount: '100' },
    { branch_id: 3, day: '2026-12-02', amount: '9000' },
  ],
  money: [{ branch_id: 1, day: '2026-12-01', channel: 'cash', amount: '5000' }],
  sales: openEveryDay('2026-11-01', '2026-12-11'),
  cashExpenses: [],
  retention: [{ branch_id: 1, base: 100, retained: 30, prev_base: 100, prev_retained: 25 }, { branch_id: 2, base: 100, retained: 30, prev_base: 6, prev_retained: 5 }],
  stock: [{ branch_id: 1, value: '1100', prev_value: '1000' }],
  firstDeposits: [{ branch_id: 1, day: '2026-06-01' }, { branch_id: 2, day: '2026-11-16' }, { branch_id: 3, day: '2026-11-28' }],
  bankLike: [],
  unpaidCollected: [],
  doubleDeposits: [],
  managers: [{ branch_id: 1, names: 'Asha' }],
  branchNames: { 1: 'One', 2: 'Two', 3: 'Three' },
  ...over,
});

const branchOne = (over) => report(over).branches.find((b) => b.branch_id === 1);

test('days when every branch was closed do not lower the average', () => {
  const r = report({ sales: openEveryDay('2026-11-01', '2026-12-11', ['2026-12-09', '2026-12-10']) });
  assert.equal(r.open_days, 8);
  assert.equal(r.prev_open_days, 30);
  assert.equal(r.branches.find((b) => b.branch_id === 1).metrics.deposits.current, 200);
});

test('money banked today waits until tomorrow to count in the average', () => {
  const deposits = [{ branch_id: 1, day: '2026-11-05', amount: '3000' }, { branch_id: 1, day: '2026-12-05', amount: '1000' }, { branch_id: 1, day: '2026-12-11', amount: '9000' }];
  const one = branchOne({ deposits });
  assert.equal(one.metrics.deposits.current, 100);
  assert.equal(one.records.deposits.current, 10000);
});

test('no bonus is suggested in the first days of a month', () => {
  const early = branchOne({ today: '2026-12-05', deposits: [{ branch_id: 1, day: '2026-11-05', amount: '3000' }, { branch_id: 1, day: '2026-12-01', amount: '100' }] });
  assert.equal(early.suggestion, 'early');
  const first = branchOne({ today: '2026-12-01' });
  assert.equal(first.suggestion, 'early');
  assert.equal(first.metrics.deposits.current, null);
  assert.equal(first.metrics.deposits.change_pct, null);
});

test('deposits that look entered twice are pointed out for both months', () => {
  const one = branchOne({ doubleDeposits: [{ branch_id: 1, month: '2026-11', amount: '60000' }, { branch_id: 2, month: '2026-12', amount: '5' }] });
  assert.deepEqual(one.checks.filter((c) => c.type === 'double_deposit'), [{ type: 'double_deposit', amount: 0, previous: 60000 }]);
});

test('each month also carries its total up to the same day of the month', () => {
  const november = branchOne({ deposits: [{ branch_id: 1, day: '2026-11-05', amount: '3000' }, { branch_id: 1, day: '2026-11-20', amount: '700' }] })
    .monthly.find((m) => m.month === '2026-11');
  assert.equal(november.deposits, 3700);
  assert.equal(november.same_days.deposits, 3000);
});

test('deposits are averaged per open day, so a part-finished month is fair', () => {
  const one = report().branches.find((b) => b.branch_id === 1);
  assert.equal(one.metrics.deposits.previous, 100);
  assert.equal(one.metrics.deposits.current, 160);
  assert.equal(one.metrics.deposits.change_pct, 60);
  assert.equal(one.suggestion, 'raise');
  assert.equal(one.rank, 1);
  // 70 deposits + 5 mobile (no history) + 9 retention (+20%) + 3 stock (+10%)
  assert.equal(one.score, 87);
});

test('a branch that opened part-way through last month gets no bonus just for opening', () => {
  const two = report().branches.find((b) => b.branch_id === 2);
  assert.equal(two.metrics.deposits.previous, 100);
  assert.equal(two.metrics.deposits.change_pct, 0);
  assert.equal(two.suggestion, 'keep');
  assert.equal(two.metrics.retention.change_pct, null);
  const three = report().branches.find((b) => b.branch_id === 3);
  assert.equal(three.is_new, true);
  assert.equal(three.score, null);
  assert.equal(three.rank, undefined);
  assert.equal(three.suggestion, 'none');
});

test('a drop caused by cash expenses is pointed out', () => {
  const r = report({
    deposits: [{ branch_id: 1, day: '2026-11-05', amount: '3000' }, { branch_id: 1, day: '2026-12-05', amount: '500' }],
    cashExpenses: [{ branch_id: 1, day: '2026-12-03', amount: '900' }],
    bankLike: [{ branch_id: 1, amount: '200' }],
  });
  const one = r.branches.find((b) => b.branch_id === 1);
  assert.equal(one.suggestion, 'cut');
  assert.deepEqual(one.checks.map((c) => c.type), ['bank_as_expense', 'spent_not_banked']);
});

test('unpaid collected clothes are flagged, but rounding shillings are not', () => {
  const checksFor = (amount) => report({ unpaidCollected: [{ branch_id: 1, amount }] })
    .branches.find((b) => b.branch_id === 1).checks.filter((c) => c.type === 'collected_unpaid');
  assert.deepEqual(checksFor('3'), []);
  assert.deepEqual(checksFor('1000'), [{ type: 'collected_unpaid', amount: 1000 }]);
});

test('no data gives an empty report', () => {
  const r = report({ deposits: [], money: [], sales: [], retention: [], stock: [], firstDeposits: [] });
  assert.deepEqual(r.branches, []);
  assert.equal(r.company.records.sales.status, 'none');
});
