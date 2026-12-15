/**
 * Helpers for banking_ledger posts and account balances.
 * Balances feed Admin → Banking; expense/deposit posts keep P&L and wallets in sync.
 */
const db = require('../database/query');

const ENTRY_TYPES = {
  OPENING: 'opening',
  DEPOSIT_IN: 'deposit_in', // cash banked into bank/mpesa
  COLLECTION_IN: 'collection_in', // digital collections recorded onto wallet
  EXPENSE_OUT: 'expense_out', // company expense paid from account (hits P&L via expenses)
  TRANSFER_IN: 'transfer_in',
  TRANSFER_OUT: 'transfer_out',
  WITHDRAWAL_OUT: 'withdrawal_out', // wallet → cash (not P&L expense)
  ADJUSTMENT_IN: 'adjustment_in',
  ADJUSTMENT_OUT: 'adjustment_out',
};

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

async function getAccountById(accountId) {
  if (accountId == null || accountId === '') return null;
  return db.get('SELECT * FROM bank_accounts WHERE id = ?', [Number(accountId)]);
}

/**
 * Running balance = opening_balance + sum(in) − sum(out) from ledger.
 */
async function getAccountBalance(accountId) {
  const account = await getAccountById(accountId);
  if (!account) return null;
  const row = await db.get(
    `SELECT
       COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END), 0) AS inflow,
       COALESCE(SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END), 0) AS outflow
     FROM banking_ledger
     WHERE account_id = ?`,
    [Number(accountId)]
  );
  const opening = num(account.opening_balance);
  const inflow = num(row?.inflow);
  const outflow = num(row?.outflow);
  return {
    account_id: Number(accountId),
    opening_balance: opening,
    inflow,
    outflow,
    balance: opening + inflow - outflow,
    account,
  };
}

async function listAccountsWithBalances({ branchId = null, accountType = null, activeOnly = false } = {}) {
  const clauses = [];
  const params = [];
  if (branchId != null && branchId !== '' && branchId !== 'all') {
    clauses.push('(branch_id = ? OR branch_id IS NULL)');
    params.push(Number(branchId));
  }
  if (accountType) {
    clauses.push('account_type = ?');
    params.push(String(accountType));
  }
  if (activeOnly) {
    clauses.push('COALESCE(is_active, TRUE) = TRUE');
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const accounts = await db.all(
    `SELECT a.*, b.name AS branch_name, b.code AS branch_code
     FROM bank_accounts a
     LEFT JOIN branches b ON b.id = a.branch_id
     ${where}
     ORDER BY a.account_type, COALESCE(b.name, ''), a.name`,
    params
  );
  const out = [];
  for (const acc of accounts || []) {
    const bal = await getAccountBalance(acc.id);
    out.push({
      ...acc,
      balance: bal?.balance ?? num(acc.opening_balance),
      inflow: bal?.inflow ?? 0,
      outflow: bal?.outflow ?? 0,
    });
  }
  return out;
}

function isMobileMoneyMethod(method) {
  const m = String(method || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  return m === 'mobile_money' || m === 'mpesa' || m === 'm-pesa' || m === 'm_pesa';
}

async function getBranchMpesaAccount(branchId) {
  if (branchId == null || branchId === '') return null;
  return db.get(
    `SELECT * FROM bank_accounts
     WHERE account_type = 'mpesa'
       AND branch_id = ?
       AND COALESCE(is_active, TRUE) = TRUE
     ORDER BY id ASC
     LIMIT 1`,
    [Number(branchId)]
  );
}

async function postLedgerEntry({
  accountId,
  branchId = null,
  entryDate,
  entryType,
  direction,
  amount,
  counterpartyAccountId = null,
  expenseId = null,
  bankDepositId = null,
  transactionId = null,
  orderId = null,
  referenceNumber = null,
  description = null,
  createdBy = null,
}) {
  const amt = num(amount);
  if (!(amt > 0)) {
    const err = new Error('Ledger amount must be greater than 0');
    err.status = 400;
    throw err;
  }
  if (direction !== 'in' && direction !== 'out') {
    const err = new Error('Ledger direction must be in or out');
    err.status = 400;
    throw err;
  }
  const account = await getAccountById(accountId);
  if (!account) {
    const err = new Error('Bank / M-Pesa account not found');
    err.status = 404;
    throw err;
  }
  const ymd = normalizeDate(entryDate);
  if (!ymd) {
    const err = new Error('Valid entry_date is required (YYYY-MM-DD)');
    err.status = 400;
    throw err;
  }

  const result = await db.run(
    `INSERT INTO banking_ledger (
       account_id, branch_id, entry_date, entry_type, direction, amount,
       counterparty_account_id, expense_id, bank_deposit_id, transaction_id, order_id,
       reference_number, description, created_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      Number(accountId),
      branchId != null ? Number(branchId) : account.branch_id || null,
      ymd,
      String(entryType || 'adjustment_in'),
      direction,
      amt,
      counterpartyAccountId != null ? Number(counterpartyAccountId) : null,
      expenseId != null ? Number(expenseId) : null,
      bankDepositId != null ? Number(bankDepositId) : null,
      transactionId != null ? Number(transactionId) : null,
      orderId != null ? Number(orderId) : null,
      referenceNumber || null,
      description || null,
      createdBy || null,
    ]
  );
  const id = result.lastID ?? result.row?.id;
  return db.get('SELECT * FROM banking_ledger WHERE id = ?', [id]);
}

/** Post expense outflow when paid from bank or mpesa account (P&L still comes from expenses row). */
async function postExpensePayment({ expenseId, accountId, branchId, date, amount, description, createdBy }) {
  if (accountId == null || accountId === '') return null;
  // Idempotent: one ledger row per expense
  const existing = await db.get(
    `SELECT id FROM banking_ledger WHERE expense_id = ? AND entry_type = ? LIMIT 1`,
    [Number(expenseId), ENTRY_TYPES.EXPENSE_OUT]
  );
  if (existing?.id) return existing;
  return postLedgerEntry({
    accountId,
    branchId,
    entryDate: date,
    entryType: ENTRY_TYPES.EXPENSE_OUT,
    direction: 'out',
    amount,
    expenseId,
    description: description || `Expense #${expenseId}`,
    createdBy,
  });
}

async function removeExpenseLedgerPosts(expenseId) {
  if (expenseId == null) return;
  await db.run(`DELETE FROM banking_ledger WHERE expense_id = ?`, [Number(expenseId)]);
}

/** Cash → bank/mpesa deposit credits the destination wallet. */
async function postBankDepositIn({ depositId, accountId, branchId, date, amount, referenceNumber, description, createdBy }) {
  if (accountId == null || accountId === '') return null;
  const existing = await db.get(
    `SELECT id FROM banking_ledger WHERE bank_deposit_id = ? AND entry_type = ? LIMIT 1`,
    [Number(depositId), ENTRY_TYPES.DEPOSIT_IN]
  );
  if (existing?.id) return existing;
  return postLedgerEntry({
    accountId,
    branchId,
    entryDate: date,
    entryType: ENTRY_TYPES.DEPOSIT_IN,
    direction: 'in',
    amount,
    bankDepositId: depositId,
    referenceNumber,
    description: description || `Bank deposit #${depositId}`,
    createdBy,
  });
}

async function removeDepositLedgerPosts(depositId) {
  if (depositId == null) return;
  await db.run(`DELETE FROM banking_ledger WHERE bank_deposit_id = ?`, [Number(depositId)]);
}

/**
 * Credit the branch-assigned M-Pesa wallet when a customer pays via mobile money.
 * Idempotent per transaction_id, or per order_id when no payment transaction row exists
 * (e.g. paid_full at order create, which does not insert payment_received).
 */
async function postMobileMoneyCollection({
  transactionId = null,
  orderId = null,
  branchId,
  date,
  amount,
  receiptNumber = null,
  createdBy = null,
}) {
  const amt = num(amount);
  if (!(amt > 0) || branchId == null || branchId === '') return null;

  if (transactionId != null) {
    const existing = await db.get(
      `SELECT id FROM banking_ledger
       WHERE transaction_id = ? AND entry_type = ?
       LIMIT 1`,
      [Number(transactionId), ENTRY_TYPES.COLLECTION_IN]
    );
    if (existing?.id) return existing;
  } else if (orderId != null) {
    const existing = await db.get(
      `SELECT id FROM banking_ledger
       WHERE order_id = ? AND entry_type = ? AND transaction_id IS NULL
       LIMIT 1`,
      [Number(orderId), ENTRY_TYPES.COLLECTION_IN]
    );
    if (existing?.id) return existing;
  }

  const wallet = await getBranchMpesaAccount(branchId);
  if (!wallet?.id) {
    console.warn(
      `[banking] No M-Pesa wallet for branch ${branchId}; mobile money TSh ${amt} not posted to ledger`
    );
    return null;
  }

  return postLedgerEntry({
    accountId: wallet.id,
    branchId,
    entryDate: date,
    entryType: ENTRY_TYPES.COLLECTION_IN,
    direction: 'in',
    amount: amt,
    transactionId,
    orderId,
    referenceNumber: receiptNumber ? `Receipt ${receiptNumber}` : null,
    description: receiptNumber
      ? `Mobile money collection · ${receiptNumber}`
      : 'Mobile money collection',
    createdBy,
  });
}

/** Soft wrapper: only posts when payment method is mobile money / M-Pesa. */
async function maybePostMobileMoneyFromPayment({
  paymentMethod,
  transactionId = null,
  orderId = null,
  branchId,
  date,
  amount,
  receiptNumber = null,
  createdBy = null,
}) {
  if (!isMobileMoneyMethod(paymentMethod)) return null;
  try {
    return await postMobileMoneyCollection({
      transactionId,
      orderId,
      branchId,
      date,
      amount,
      receiptNumber,
      createdBy,
    });
  } catch (err) {
    console.error('[banking] mobile money ledger post failed:', err.message);
    return null;
  }
}

async function removeTransactionLedgerPosts(transactionId) {
  if (transactionId == null) return;
  await db.run(`DELETE FROM banking_ledger WHERE transaction_id = ?`, [Number(transactionId)]);
}

async function removeOrderCollectionLedgerPosts(orderId) {
  if (orderId == null) return;
  await db.run(
    `DELETE FROM banking_ledger WHERE order_id = ? AND entry_type = ?`,
    [Number(orderId), ENTRY_TYPES.COLLECTION_IN]
  );
}

async function removeOrderIdsCollectionLedgerPosts(orderIds) {
  const ids = (orderIds || []).map(Number).filter((n) => Number.isFinite(n));
  if (!ids.length) return;
  const placeholders = ids.map(() => '?').join(',');
  await db.run(
    `DELETE FROM banking_ledger
     WHERE entry_type = ?
       AND (
         order_id IN (${placeholders})
         OR transaction_id IN (
           SELECT id FROM transactions WHERE order_id IN (${placeholders})
         )
       )`,
    [ENTRY_TYPES.COLLECTION_IN, ...ids, ...ids]
  );
}

/**
 * Transfer between two accounts (e.g. M-Pesa A → bank, or branch M-Pesa → HQ).
 * Creates paired out + in rows.
 */
async function transferBetweenAccounts({
  fromAccountId,
  toAccountId,
  amount,
  entryDate,
  branchId = null,
  referenceNumber = null,
  description = null,
  createdBy = null,
}) {
  if (Number(fromAccountId) === Number(toAccountId)) {
    const err = new Error('Cannot transfer to the same account');
    err.status = 400;
    throw err;
  }
  const from = await getAccountById(fromAccountId);
  const to = await getAccountById(toAccountId);
  if (!from || !to) {
    const err = new Error('Both source and destination accounts are required');
    err.status = 404;
    throw err;
  }
  const bal = await getAccountBalance(fromAccountId);
  if (bal && bal.balance + 0.001 < num(amount)) {
    const err = new Error(
      `Insufficient balance on ${from.name}. Available TSh ${Number(bal.balance).toLocaleString()}, need TSh ${Number(amount).toLocaleString()}.`
    );
    err.status = 400;
    throw err;
  }
  const ymd = normalizeDate(entryDate);
  const outRow = await postLedgerEntry({
    accountId: fromAccountId,
    branchId: branchId ?? from.branch_id,
    entryDate: ymd,
    entryType: ENTRY_TYPES.TRANSFER_OUT,
    direction: 'out',
    amount,
    counterpartyAccountId: toAccountId,
    referenceNumber,
    description: description || `Transfer to ${to.name}`,
    createdBy,
  });
  const inRow = await postLedgerEntry({
    accountId: toAccountId,
    branchId: branchId ?? to.branch_id,
    entryDate: ymd,
    entryType: ENTRY_TYPES.TRANSFER_IN,
    direction: 'in',
    amount,
    counterpartyAccountId: fromAccountId,
    referenceNumber,
    description: description || `Transfer from ${from.name}`,
    createdBy,
  });
  return { out: outRow, in: inRow };
}

/**
 * Withdraw from M-Pesa/bank to cash (float). Not a P&L expense — cash drawer increases elsewhere if recorded.
 */
async function withdrawToCash({
  accountId,
  amount,
  entryDate,
  branchId = null,
  referenceNumber = null,
  description = null,
  createdBy = null,
}) {
  const account = await getAccountById(accountId);
  if (!account) {
    const err = new Error('Account not found');
    err.status = 404;
    throw err;
  }
  const bal = await getAccountBalance(accountId);
  if (bal && bal.balance + 0.001 < num(amount)) {
    const err = new Error(
      `Insufficient balance on ${account.name}. Available TSh ${Number(bal.balance).toLocaleString()}.`
    );
    err.status = 400;
    throw err;
  }
  return postLedgerEntry({
    accountId,
    branchId: branchId ?? account.branch_id,
    entryDate,
    entryType: ENTRY_TYPES.WITHDRAWAL_OUT,
    direction: 'out',
    amount,
    referenceNumber,
    description: description || 'Withdrawal to cash',
    createdBy,
  });
}

async function listLedgerEntries({ accountId, branchId = null, startDate = null, endDate = null, limit = 100 } = {}) {
  const clauses = [];
  const params = [];
  if (accountId != null) {
    clauses.push('l.account_id = ?');
    params.push(Number(accountId));
  }
  if (branchId != null && branchId !== '' && branchId !== 'all') {
    clauses.push('(l.branch_id = ? OR a.branch_id = ?)');
    params.push(Number(branchId), Number(branchId));
  }
  if (startDate) {
    clauses.push('l.entry_date >= ?::date');
    params.push(normalizeDate(startDate));
  }
  if (endDate) {
    clauses.push('l.entry_date <= ?::date');
    params.push(normalizeDate(endDate));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  // Statements may need a larger window than the old on-page ledger preview
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 5000));
  return db.all(
    `SELECT l.*,
            a.name AS account_name, a.account_type,
            c.name AS counterparty_name,
            b.name AS branch_name
     FROM banking_ledger l
     JOIN bank_accounts a ON a.id = l.account_id
     LEFT JOIN bank_accounts c ON c.id = l.counterparty_account_id
     LEFT JOIN branches b ON b.id = l.branch_id
     ${where}
     ORDER BY l.entry_date DESC, l.id DESC
     LIMIT ?`,
    params
  );
}

module.exports = {
  ENTRY_TYPES,
  getAccountById,
  getAccountBalance,
  listAccountsWithBalances,
  getBranchMpesaAccount,
  isMobileMoneyMethod,
  postLedgerEntry,
  postExpensePayment,
  removeExpenseLedgerPosts,
  postBankDepositIn,
  removeDepositLedgerPosts,
  postMobileMoneyCollection,
  maybePostMobileMoneyFromPayment,
  removeTransactionLedgerPosts,
  removeOrderCollectionLedgerPosts,
  removeOrderIdsCollectionLedgerPosts,
  transferBetweenAccounts,
  withdrawToCash,
  listLedgerEntries,
  normalizeDate,
};
