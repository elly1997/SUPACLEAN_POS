const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// Replace the database and the login check before the routes load: these tests never touch real data.
const state = {};
function reset() {
  Object.assign(state, {
    user: { id: 1, role: 'admin', branchId: null, fullName: 'Asha' },
    bankFeature: false,
    accounts: [
      { id: 1, name: 'FREMBO', account_type: 'bank', is_active: true, branch_id: null, opening_balance: '1000000', opening_balance_date: '2026-12-15' },
      { id: 2, name: 'Till', account_type: 'mpesa', is_active: true, branch_id: 1, opening_balance: '1000000', opening_balance_date: '2026-12-15' },
      { id: 3, name: 'Other branch bank', account_type: 'bank', is_active: true, branch_id: 9, opening_balance: '1000000', opening_balance_date: '2026-12-15' },
    ],
    expenses: [],
    ledger: [],
    advances: [],
    period: null,
  });
}
reset();

async function get(sql, p = []) {
  if (sql.includes('FROM branch_features')) return state.bankFeature || !p.includes('bank_expenses') ? { ok: 1 } : null;
  if (sql.includes('FROM branches')) return { id: p[0] };
  if (sql.includes('FROM bank_accounts')) return state.accounts.find((a) => a.id === p[0]) || null;
  if (sql.includes('AS inflow')) return { inflow: 0, outflow: state.ledger.filter((l) => l.account_id === p[0]).reduce((s, l) => s + l.amount, 0) };
  if (sql.includes("INTERVAL '20 minutes'") && sql.includes('bank_account_id = ?')) {
    return state.expenses.find((e) => !e.is_voided && e.bank_account_id === p[0] && e.date === p[1] && e.category === p[2] && e.amount === p[3]) || null;
  }
  if (sql.includes('WHERE e.receipt_number = ?')) {
    const e = state.expenses.find((x) => !x.is_voided && x.receipt_number === p[0]);
    return e ? { ...e, account_name: 'FREMBO' } : null;
  }
  if (sql.includes('FROM expenses')) return state.expenses.find((e) => e.id === Number(p[0]) && !e.is_voided) || null;
  if (sql.includes('FROM payroll_periods')) return state.period && { status: state.period };
  return null;
}
async function run(sql, p = []) {
  if (sql.includes('INSERT INTO expenses')) {
    const id = state.expenses.length + 1;
    state.expenses.push({
      id, date: p[0], category: p[1], amount: p[2], payment_source: 'bank', description: p[3], receipt_number: p[4], created_by: p[5], branch_id: p[6], bank_account_id: p[7],
    });
    return { lastID: id, changes: 1 };
  }
  if (sql.includes('INSERT INTO banking_ledger')) state.ledger.push({ account_id: p[0], amount: p[5], expense_id: p[7] });
  if (sql.includes('DELETE FROM banking_ledger')) {
    const before = state.ledger.length;
    state.ledger = state.ledger.filter((l) => l.expense_id !== p[0]);
    return { changes: before - state.ledger.length };
  }
  if (sql.includes('SET is_voided = TRUE')) state.expenses.find((e) => e.id === Number(p[2])).is_voided = true;
  if (sql.includes('INSERT INTO payroll_periods')) state.period = sql.includes("'closed'") ? 'closed' : state.period || 'open';
  if (sql.includes('UPDATE payroll_periods')) {
    if (state.period !== 'closed') return { changes: 0 };
    state.period = 'open';
  }
  return { lastID: 1, changes: 1 };
}
const all = async (sql) => (sql.includes('FROM salary_advances') ? state.advances : []);
const fakeDb = {
  all,
  get,
  run,
  withTransaction: async (fn) => {
    const saved = structuredClone(state);
    try {
      return await fn({ all, get, run });
    } catch (err) {
      Object.assign(state, saved);
      throw err;
    }
  },
};
function replaceModule(name, exports) {
  const file = require.resolve(name);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
const pass = (req, res, next) => next();
replaceModule('../database/query', fakeDb);
replaceModule('../middleware/auth', {
  authenticate: (req, res, next) => { req.user = state.user; next(); },
  requireBranchAccess: () => (req, res, next) => { req.effectiveBranchId = req.user.branchId ?? 1; next(); },
  requireBranchFeature: () => pass,
  requireRole: (...roles) => (req, res, next) => (roles.flat().includes(req.user.role) ? next() : res.status(403).json({ error: 'Not allowed' })),
});
replaceModule('../routes/cashManagement', {
  refreshDailySummaryForce: async () => {},
  refreshUnreconciledSummariesFromDate: async () => ({}),
});

const app = express();
app.use(express.json());
app.use('/expenses', require('../routes/expenses'));
app.use('/bank-accounts', require('../routes/bankAccounts'));
app.use('/payroll', require('../routes/payroll'));

async function request(method, path, body) {
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}
const manager = { id: 2, role: 'manager', branchId: 1, fullName: 'Juma' };
const rent = { account_id: 1, branch_id: 1, category: 'Rent', amount: 400000, date: '2026-12-20' };
const bankExpense = { date: '2026-12-20', category: 'Rent', amount: 400000, payment_source: 'bank', bank_account_id: 1 };

test.beforeEach(reset);

test('paying from Banking records the expense and lowers the balance', async () => {
  const res = await request('POST', '/bank-accounts/expenses', rent);
  assert.equal(res.status, 201);
  assert.equal(res.body.balance_after, 600000);
  assert.equal(state.expenses[0].created_by, 'Asha');
  assert.deepEqual(state.ledger, [{ account_id: 1, amount: 400000, expense_id: 1 }]);
});

test('a double tap pays once', async () => {
  await request('POST', '/bank-accounts/expenses', rent);
  const again = await request('POST', '/bank-accounts/expenses', rent);
  assert.equal(again.body.duplicate_suppressed, true);
  assert.equal(state.ledger.length, 1);
});

test('going below zero needs confirming, and nothing is saved until then', async () => {
  const big = { ...rent, amount: 1500000 };
  const res = await request('POST', '/bank-accounts/expenses', big);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'insufficient_balance');
  assert.equal(state.expenses.length, 0);
  const confirmed = await request('POST', '/bank-accounts/expenses', { ...big, allow_overdraw: true });
  assert.equal(confirmed.body.balance_after, -500000);
});

test('a payment before the opening balance date leaves the balance alone', async () => {
  const res = await request('POST', '/bank-accounts/expenses', { ...rent, date: '2026-12-10' });
  assert.equal(res.body.changes_balance, false);
  assert.equal(state.expenses.length, 1);
  assert.equal(state.ledger.length, 0);
});

test('a new bank category is added, and a built-in name is refused', async () => {
  const created = await request('POST', '/bank-accounts/expense-categories', { name: '  Internet  ', branch_id: 1 });
  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'Internet');
  assert.equal((await request('POST', '/bank-accounts/expense-categories', { name: 'Rent', branch_id: 1 })).status, 400);
  assert.equal((await request('POST', '/bank-accounts/expense-categories', { name: '   ' })).status, 400);
  state.user = manager;
  assert.equal((await request('POST', '/bank-accounts/expense-categories', { name: 'Security', branch_id: 1 })).status, 403);
});

test('Banking refuses bad payments', async () => {
  for (const bad of [{ account_id: 2 }, { account_id: null }, { amount: 0 }, { date: '2999-01-01' }, { category: 'Salary Advance' }, { category: 'Salaries' }]) {
    assert.equal((await request('POST', '/bank-accounts/expenses', { ...rent, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal(state.expenses.length, 0);
});

test('managers pay from the bank only when their branch is allowed to', async () => {
  state.user = manager;
  assert.equal((await request('POST', '/bank-accounts/expenses', rent)).status, 403);
  assert.equal((await request('POST', '/expenses', bankExpense)).status, 403);
  state.bankFeature = true;
  assert.equal((await request('POST', '/expenses', { ...bankExpense, bank_account_id: 3 })).status, 400);
  assert.equal((await request('POST', '/expenses', bankExpense)).status, 201);
  assert.equal(state.expenses[0].created_by, 'Juma');
  assert.equal(state.ledger.length, 1);
});

test('salary advances cannot be paid from the bank', async () => {
  const res = await request('POST', '/expenses', { ...bankExpense, category: 'Salary Advance', employee_id: 1 });
  assert.equal(res.status, 400);
  assert.equal(state.expenses.length, 0);
});

test('managers cannot change a bank payment without the privilege, or one of another branch', async () => {
  await request('POST', '/bank-accounts/expenses', rent);
  state.user = manager;
  assert.equal((await request('PUT', '/expenses/1', { ...bankExpense, payment_source: 'cash' })).status, 403);
  state.expenses[0].branch_id = 9;
  assert.equal((await request('PUT', '/expenses/1', bankExpense)).status, 404);
  assert.equal(state.ledger.length, 1);
});

test('voiding a bank payment puts the money back', async () => {
  await request('POST', '/bank-accounts/expenses', rent);
  assert.equal((await request('DELETE', '/expenses/1')).status, 200);
  assert.equal(state.ledger.length, 0);
});

const close = {
  month_key: '2026-12',
  mark_closed: true,
  completed_on: '2026-12-26',
  bank_account_id: 1,
  lines: [
    { employee_id: 1, net_salary: 300000.4, salary_advances: 50000 },
    { employee_id: 2, net_salary: 200000 },
    { employee_id: 3, net_salary: -10000 },
  ],
};

test('closing payroll takes net pay from the chosen bank, and reopening returns it', async () => {
  state.advances = [{ employee_id: 1, total: '50000' }];
  const res = await request('POST', '/payroll/monthly/save', close);
  assert.equal(res.status, 200);
  assert.equal(res.body.payment.amount, 500000);
  assert.equal(res.body.payment.balance_after, 500000);
  assert.equal(state.expenses[0].category, 'Salaries');
  assert.equal(state.expenses[0].branch_id, null);

  assert.equal((await request('POST', '/payroll/monthly/save', close)).status, 409);
  assert.equal((await request('DELETE', '/expenses/1')).status, 409);
  assert.equal(state.ledger.length, 1);

  const reopened = await request('POST', '/payroll/monthly/reopen', { month_key: '2026-12' });
  assert.equal(reopened.body.returned.amount, 500000);
  assert.equal(state.ledger.length, 0);
  assert.equal(state.period, 'open');
});

test('payroll does not close without a bank account, with a future date, or with old advances', async () => {
  state.advances = [{ employee_id: 1, total: '50000' }];
  assert.equal((await request('POST', '/payroll/monthly/save', { ...close, bank_account_id: null })).status, 400);
  assert.notEqual(state.period, 'closed');
  assert.equal((await request('POST', '/payroll/monthly/save', { ...close, completed_on: '2999-01-01' })).status, 400);
  state.advances = [{ employee_id: 1, total: '80000' }];
  assert.equal((await request('POST', '/payroll/monthly/save', close)).body.code, 'advances_changed');
  assert.equal(state.expenses.length, 0);
});

test('saving a draft does not touch the bank', async () => {
  const res = await request('POST', '/payroll/monthly/save', { ...close, mark_closed: false });
  assert.equal(res.status, 200);
  assert.equal(state.period, 'open');
  assert.equal(state.expenses.length, 0);
});
