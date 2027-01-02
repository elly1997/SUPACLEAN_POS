const test = require('node:test');
const assert = require('node:assert/strict');
const { buildExpenseHistory, buildExpenseStatement, pageExpenseStatement } = require('./expenseHistory');

test('history runs from the first expense to this month, filling empty months', () => {
  const h = buildExpenseHistory({
    today: '2026-12-10',
    rows: [
      { day: '2026-10-05', category: 'Lunch', amount: '100', entries: 1 },
      { day: '2026-10-20', category: ' lunch ', amount: '50', entries: 1 },
      { day: '2026-12-02', category: 'Moved', amount: '900', entries: 1 },
      { day: '2026-12-03', category: '', amount: '10', entries: 1 },
    ],
    money: [{ day: '2026-09-01', amount: 5 }, { day: '2026-11-15', amount: 400 }],
    overrides: { moved: 'exclude' },
  });
  assert.deepEqual(h.months, ['2026-10', '2026-11', '2026-12']);
  assert.deepEqual(h.total.amount, [150, 0, 10]);
  assert.deepEqual(h.total.to_date, [100, 0, 10]);
  assert.deepEqual(h.revenue.amount, [0, 400, 0]);
  assert.deepEqual(h.revenue.to_date, [0, 0, 0]);
  const lunch = h.categories.find((c) => c.key === 'lunch');
  assert.equal(lunch.total, 150);
  assert.equal(lunch.entries, 2);
  assert.equal(h.categories.find((c) => c.key === 'moved').excluded, true);
  assert.equal(h.categories.find((c) => c.key === 'uncategorised').category, 'Uncategorised');
});

test('history with no expenses is empty', () => {
  assert.deepEqual(buildExpenseHistory({ today: '2026-12-10', rows: [] }).months, []);
});

test('statement names the branch and tidies each entry', () => {
  const s = buildExpenseStatement({
    today: '2026-12-10',
    month: '2026-12',
    category: 'Other',
    branchNames: { 8: 'UHURU ROAD' },
    rows: [
      { id: 1, date: '2026-12-01', category: 'Other', amount: '3000.00', description: 'TO BANK\n AC ', branch_id: 8, payment_source: 'cash', created_by: 'Cashier', is_reconciled: true },
      { id: 2, date: '2026-12-02', category: 'Other', amount: 500, branch_id: null, payment_source: 'bank', account_name: 'FREMBO', is_reconciled: false },
    ],
  });
  assert.equal(s.category, 'other');
  assert.equal(s.entries[0].branch_name, 'UHURU ROAD');
  assert.equal(s.entries[0].description, 'TO BANK AC');
  assert.equal(s.entries[0].amount, 3000);
  assert.equal(s.entries[0].reconciled, true);
  assert.equal(s.entries[1].branch_name, 'Company-wide');
  assert.equal(s.entries[1].reconciled, false);
});

test('a statement page returns ten lines and the totals for every match', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1,
    date: `2026-12-${String(i + 1).padStart(2, '0')}`,
    category: 'Lunch',
    amount: 1000,
    branch_id: i < 8 ? 8 : 1,
    payment_source: 'cash',
    is_reconciled: i !== 3,
    description: i === 5 ? 'staff lunch' : '',
  }));
  const statement = buildExpenseStatement({
    today: '2026-12-28', month: '2026-12', category: 'Lunch', rows, branchNames: { 8: 'UHURU ROAD', 1: 'GOLDEN ROSE' },
  });
  const page = pageExpenseStatement(statement, { limit: 10 });
  assert.equal(page.entries.length, 10);
  assert.equal(page.total_entries, 12);
  assert.equal(page.amount, 12000);
  assert.equal(page.has_more, true);
  assert.equal(page.entries[0].running_total, 1000);
  assert.equal(page.unreconciled_count, 1);
  const next = pageExpenseStatement(statement, { offset: 10, limit: 10 });
  assert.equal(next.entries.length, 2);
  assert.equal(next.has_more, false);
  const branch = pageExpenseStatement(statement, { branch: '1', all: true });
  assert.equal(branch.total_entries, 4);
  assert.equal(branch.entries.length, 4);
  const search = pageExpenseStatement(statement, { q: 'staff' });
  assert.equal(search.total_entries, 1);
});
