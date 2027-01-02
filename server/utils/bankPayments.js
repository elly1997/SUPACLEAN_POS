/**
 * Company costs paid from a bank account: rent, packaging, payroll and so on.
 * The expense row (profit) and the ledger row (bank balance) are always saved together,
 * so callers pass the connection of an open transaction.
 */
const db = require('../database/query');
const { sqlOperatingExpensesOnly } = require('./operatingExpenses');
const {
  accountOpeningDate,
  getAccountBalance,
  normalizeDate,
  postExpensePayment,
  removeExpenseLedgerPosts,
} = require('./bankingLedger');

/** Branch privilege an admin turns on to let that branch's manager pay from the bank. */
const BANK_EXPENSES_FEATURE = 'bank_expenses';
const PAYROLL_CATEGORY = 'Salaries';

function fail(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function canPayFromBank(user) {
  if (user?.role === 'admin') return true;
  if (user?.role !== 'manager' || !user.branchId) return false;
  const row = await db.get(
    'SELECT 1 AS ok FROM branch_features WHERE branch_id = ? AND feature_key = ? AND is_enabled = true',
    [user.branchId, BANK_EXPENSES_FEATURE]
  );
  return Boolean(row);
}

/**
 * Bank payments never touch the cash drawer, so a locked day keeps its cash figures and
 * only its "paid from bank" total is updated. Company-wide costs belong to no branch's day.
 */
async function syncBankExpenseTotal(conn, date, branchId) {
  if (branchId == null) return;
  await conn.run(
    `UPDATE daily_cash_summaries SET expenses_from_bank = (
       SELECT COALESCE(SUM(e.amount), 0) FROM expenses e
       WHERE e.date::date = ?::date AND e.branch_id = ? AND e.payment_source = 'bank' ${sqlOperatingExpensesOnly()}
     ) WHERE date::date = ?::date AND branch_id = ?`,
    [date, Number(branchId), date, Number(branchId)]
  );
}

/**
 * Checks a payment against its account and locks the account until the transaction ends,
 * so two payments at once cannot both pass the balance check.
 * `onlyBranchId` limits managers to company accounts and their own branch's account.
 */
async function checkBankPayment(conn, { accountId, date, amount, allowOverdraw = false, onlyBranchId = null }) {
  const value = Math.round(Number(amount) * 100) / 100;
  if (!(value > 0)) throw fail(400, 'Enter an amount above zero.');
  const ymd = normalizeDate(date);
  if (!ymd) throw fail(400, 'Enter a valid payment date.');

  const account = Number.isInteger(Number(accountId)) && accountId !== '' && accountId != null
    ? await conn.get('SELECT * FROM bank_accounts WHERE id = ? FOR UPDATE', [Number(accountId)])
    : null;
  const outOfReach = onlyBranchId != null && account?.branch_id != null && Number(account.branch_id) !== Number(onlyBranchId);
  if (!account || account.account_type === 'mpesa' || outOfReach) throw fail(400, 'Choose the bank account this was paid from.');
  if (account.is_active === false || account.is_active === 0) throw fail(400, `${account.name} is not active.`);

  // The opening balance already includes anything paid before its date.
  const changesBalance = ymd >= accountOpeningDate(account);
  const { balance } = await getAccountBalance(account.id, conn);
  if (changesBalance && balance + 0.001 < value && !allowOverdraw) {
    throw fail(
      409,
      `${account.name} has TSh ${balance.toLocaleString('en-US')} recorded, which is less than this payment of TSh ${value.toLocaleString('en-US')}.`,
      'insufficient_balance'
    );
  }
  return { account, value, ymd, changesBalance, balance };
}

/**
 * Records a cost and takes it off the bank balance. `branchId` null means company-wide.
 * The same payment sent again within 20 minutes returns the first one instead of paying twice.
 */
async function payFromBank(conn, {
  category, branchId = null, description = null, receiptNumber = null, reference = null, createdBy = null, ...payment
}) {
  // Locking the account first makes a double tap wait here until the first one is saved.
  const lockId = Number(payment.accountId);
  if (Number.isInteger(lockId)) await conn.get('SELECT id FROM bank_accounts WHERE id = ? FOR UPDATE', [lockId]);
  const repeat = Number.isInteger(lockId) && normalizeDate(payment.date) && Number(payment.amount) > 0 && await conn.get(
    `SELECT id FROM expenses
     WHERE bank_account_id = ? AND payment_source = 'bank' AND date::date = ?::date AND LOWER(category) = LOWER(?)
       AND amount = ?::numeric AND COALESCE(branch_id, 0) = ? AND COALESCE(description, '') = ?
       AND COALESCE(deposit_reference_number, '') = ? AND COALESCE(is_voided, FALSE) = FALSE
       AND created_at >= CURRENT_TIMESTAMP - INTERVAL '20 minutes'
     ORDER BY id DESC LIMIT 1`,
    [lockId, normalizeDate(payment.date), category, Math.round(Number(payment.amount) * 100) / 100, Number(branchId) || 0, description || '', reference || '']
  );
  if (repeat) return { expense_id: repeat.id, duplicate_suppressed: true };

  const { account, value, ymd, changesBalance, balance } = await checkBankPayment(conn, payment);
  const saved = await conn.run(
    `INSERT INTO expenses (date, category, amount, payment_source, description, receipt_number, created_by, branch_id, bank_account_id, deposit_reference_number)
     VALUES (?, ?, ?, 'bank', ?, ?, ?, ?, ?, ?) RETURNING id`,
    [ymd, category, value, description, receiptNumber, createdBy, branchId, account.id, reference]
  );
  if (changesBalance) {
    await postExpensePayment({
      expenseId: saved.lastID,
      accountId: account.id,
      branchId,
      date: ymd,
      amount: value,
      description: description ? `${category} — ${description}` : category,
      referenceNumber: reference,
      createdBy,
    }, conn);
  }
  await syncBankExpenseTotal(conn, ymd, branchId);
  return {
    expense_id: saved.lastID,
    amount: value,
    date: ymd,
    account_id: account.id,
    account_name: account.name,
    changes_balance: changesBalance,
    balance_after: changesBalance ? balance - value : balance,
  };
}

async function auditExpense(conn, action, expenseId, { before = null, after = null, reason = null, actor = null }) {
  await conn.run(
    `INSERT INTO expense_audit_log (expense_id, action, old_data, new_data, reason, changed_by)
     VALUES (?, ?, ?::jsonb, ?::jsonb, ?, ?)`,
    [expenseId, action, before && JSON.stringify(before), after && JSON.stringify(after), reason, actor || 'User']
  );
}

/* ---------------------------------------------------------------- Payroll */

const payrollReference = (monthKey) => `PAYROLL-${monthKey}`;

/** Only closing or reopening the payroll month may change these. */
const isPayrollPayment = (expense) =>
  expense?.payment_source === 'bank' && expense.branch_id == null && /^PAYROLL-\d{4}-\d{2}$/.test(expense.receipt_number || '');

function findPayrollPayment(conn, monthKey) {
  return conn.get(
    `SELECT e.*, a.name AS account_name FROM expenses e LEFT JOIN bank_accounts a ON a.id = e.bank_account_id
     WHERE e.receipt_number = ? AND e.payment_source = 'bank' AND e.branch_id IS NULL AND COALESCE(e.is_voided, FALSE) = FALSE
     ORDER BY e.id DESC LIMIT 1`,
    [payrollReference(monthKey)]
  );
}

/** Net pay leaves the bank. Advances were already paid in cash and are not in the net figure. */
async function payPayroll(conn, { monthKey, amount, staffCount, accountId, date, actor, allowOverdraw }) {
  const payment = await payFromBank(conn, {
    accountId,
    date,
    category: PAYROLL_CATEGORY,
    amount,
    description: `Payroll ${monthKey} (${staffCount} staff)`,
    receiptNumber: payrollReference(monthKey),
    createdBy: actor,
    allowOverdraw,
  });
  await auditExpense(conn, 'create', payment.expense_id, { after: payment, reason: `Payroll ${monthKey} closed`, actor });
  return payment;
}

/** Puts a payroll payment back into the bank when its month is reopened. */
async function reversePayroll(conn, { monthKey, actor }) {
  const payment = await findPayrollPayment(conn, monthKey);
  if (!payment) return null;
  const reason = `Payroll ${monthKey} reopened`;
  await conn.run(
    `UPDATE expenses SET is_voided = TRUE, void_reason = ?, voided_by = ?, voided_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [reason, actor, payment.id]
  );
  const removed = await removeExpenseLedgerPosts(payment.id, conn);
  await auditExpense(conn, 'void', payment.id, { before: payment, reason, actor });
  return { amount: Number(payment.amount), account_name: payment.account_name, changes_balance: removed > 0 };
}

module.exports = {
  BANK_EXPENSES_FEATURE,
  auditExpense,
  canPayFromBank,
  checkBankPayment,
  fail,
  findPayrollPayment,
  isPayrollPayment,
  payFromBank,
  payPayroll,
  reversePayroll,
  syncBankExpenseTotal,
};
