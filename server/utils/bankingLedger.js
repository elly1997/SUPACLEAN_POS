/**
 * Helpers for banking_ledger posts and account balances.
 * Balances feed Admin → Banking; expense/deposit posts keep P&L and wallets in sync.
 */
const db = require('../database/query');
const { toSqlDateString } = require('./businessDate');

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
  return toSqlDateString(value);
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
    clauses.push('(a.branch_id = ? OR a.branch_id IS NULL)');
    params.push(Number(branchId));
  }
  if (accountType) {
    clauses.push('a.account_type = ?');
    params.push(String(accountType));
  }
  if (activeOnly) {
    clauses.push('COALESCE(a.is_active, TRUE) = TRUE');
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  // Single query: opening + ledger in/out (avoids N+1 that made Banking load shake/stall)
  const accounts = await db.all(
    `SELECT a.*,
            b.name AS branch_name,
            b.code AS branch_code,
            COALESCE(agg.inflow, 0) AS inflow,
            COALESCE(agg.outflow, 0) AS outflow,
            (COALESCE(a.opening_balance, 0) + COALESCE(agg.inflow, 0) - COALESCE(agg.outflow, 0)) AS balance
     FROM bank_accounts a
     LEFT JOIN branches b ON b.id = a.branch_id
     LEFT JOIN (
       SELECT account_id,
              SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END) AS inflow,
              SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END) AS outflow
       FROM banking_ledger
       GROUP BY account_id
     ) agg ON agg.account_id = a.id
     ${where}
     ORDER BY a.account_type, COALESCE(b.name, ''), a.name`,
    params
  );
  return (accounts || []).map((acc) => ({
    ...acc,
    balance: num(acc.balance),
    inflow: num(acc.inflow),
    outflow: num(acc.outflow),
  }));
}

function normalizePaymentMethod(method) {
  return String(method || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

function isMobileMoneyMethod(method) {
  const m = normalizePaymentMethod(method);
  return m === 'mobile_money' || m === 'mpesa' || m === 'm-pesa' || m === 'm_pesa';
}

function isCardMethod(method) {
  return normalizePaymentMethod(method) === 'card';
}

function isBankTransferMethod(method) {
  const m = normalizePaymentMethod(method);
  return m === 'bank' || m === 'bank_transfer';
}

function digitalChannelForMethod(method) {
  if (isMobileMoneyMethod(method)) return 'mpesa';
  if (isCardMethod(method)) return 'card';
  if (isBankTransferMethod(method)) return 'bank';
  return null;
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

async function getCompanyBankAccount() {
  return db.get(
    `SELECT * FROM bank_accounts
     WHERE account_type = 'bank'
       AND branch_id IS NULL
       AND COALESCE(is_active, TRUE) = TRUE
     ORDER BY id ASC
     LIMIT 1`,
    []
  );
}

/**
 * Resolve the wallet that should receive a digital collection for this branch.
 * - mpesa → branch-assigned M-Pesa wallet
 * - card / bank transfer → company bank account
 */
async function resolveDigitalCollectionAccount(branchId, channel) {
  const ch = String(channel || '').toLowerCase();
  if (ch === 'mpesa') {
    return getBranchMpesaAccount(branchId);
  }
  if (ch === 'card' || ch === 'bank') {
    const companyBank = await getCompanyBankAccount();
    if (companyBank) return companyBank;
    // Last resort: any active bank (should still prefer company-wide)
    return db.get(
      `SELECT * FROM bank_accounts
       WHERE account_type = 'bank'
         AND COALESCE(is_active, TRUE) = TRUE
       ORDER BY CASE WHEN branch_id IS NULL THEN 0 ELSE 1 END, id ASC
       LIMIT 1`,
      []
    );
  }
  return null;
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
 * Credit the channel wallet for a digital collection.
 * Idempotent per transaction_id, or per order_id when no payment transaction row exists
 * (e.g. paid_full at order create, which does not insert payment_received).
 */
async function postDigitalCollection({
  channel,
  transactionId = null,
  orderId = null,
  branchId,
  date,
  amount,
  receiptNumber = null,
  createdBy = null,
}) {
  const amt = num(amount);
  const ch = String(channel || '').toLowerCase();
  if (!(amt > 0) || branchId == null || branchId === '' || !ch) return null;

  if (transactionId != null) {
    const existing = await db.get(
      `SELECT id FROM banking_ledger
       WHERE transaction_id = ? AND entry_type = ?
       LIMIT 1`,
      [Number(transactionId), ENTRY_TYPES.COLLECTION_IN]
    );
    if (existing?.id) return existing;
  } else if (orderId != null) {
    // Any collection for this order (txn-linked or order-only) means already posted
    const existing = await db.get(
      `SELECT id FROM banking_ledger
       WHERE order_id = ? AND entry_type = ?
       LIMIT 1`,
      [Number(orderId), ENTRY_TYPES.COLLECTION_IN]
    );
    if (existing?.id) return existing;
  }

  const wallet = await resolveDigitalCollectionAccount(branchId, ch);
  if (!wallet?.id) {
    console.warn(
      `[banking] No ${ch} account for branch ${branchId}; TSh ${amt} not posted to ledger`
    );
    return null;
  }

  const label =
    ch === 'mpesa' ? 'Mobile money' : ch === 'card' ? 'Card (company bank)' : 'Bank transfer';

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
    description: receiptNumber ? `${label} collection · ${receiptNumber}` : `${label} collection`,
    createdBy,
  });
}

async function postMobileMoneyCollection(opts) {
  return postDigitalCollection({ ...opts, channel: 'mpesa' });
}

/** Soft wrapper: posts digital channels (M-Pesa, card, bank transfer) to the right wallet. */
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
  const channel = digitalChannelForMethod(paymentMethod);
  if (!channel) return null;
  try {
    return await postDigitalCollection({
      channel,
      transactionId,
      orderId,
      branchId,
      date,
      amount,
      receiptNumber,
      createdBy,
    });
  } catch (err) {
    console.error('[banking] digital collection ledger post failed:', err.message);
    return null;
  }
}

function normalizedMethodSql(columnSql) {
  return `LOWER(REPLACE(REPLACE(COALESCE(${columnSql}, ''), ' ', '_'), '-', '_'))`;
}

function methodNormList(methods) {
  return [...new Set(methods.map((m) => normalizePaymentMethod(m).replace(/-/g, '_')))];
}

/**
 * Sum collection_in already on the wallet for this branch/day's digital sales.
 * Counts by linked transaction/order business day (not ledger entry_date) so a receipt
 * posted on day D+1 still covers day-D sales and DAYSYNC cannot double-post.
 */
async function sumPostedDigitalCollectionsForDay({
  accountId,
  branchId,
  date,
  methods,
}) {
  const { sqlActiveOrdersOnly, sqlActiveTransactionsOnly } = require('./orderVoidFilter');
  const norms = methodNormList(methods);
  const ph = norms.map(() => '?').join(', ');
  const txMethod = normalizedMethodSql('t.payment_method');
  const orderMethod = normalizedMethodSql('o.payment_method');

  const txPosted = await db.get(
    `SELECT COALESCE(SUM(l.amount), 0) AS total
     FROM banking_ledger l
     JOIN transactions t ON t.id = l.transaction_id
     LEFT JOIN orders o ON o.id = t.order_id
     WHERE l.account_id = ?
       AND l.entry_type = ?
       AND l.direction = 'in'
       AND DATE(t.transaction_date) = ?::date
       AND COALESCE(t.branch_id, o.branch_id) = ?
       AND ${txMethod} IN (${ph})
       ${sqlActiveTransactionsOnly('t')}`,
    [Number(accountId), ENTRY_TYPES.COLLECTION_IN, date, Number(branchId), ...norms]
  );

  const orderPosted = await db.get(
    `SELECT COALESCE(SUM(l.amount), 0) AS total
     FROM banking_ledger l
     JOIN orders o ON o.id = l.order_id
     WHERE l.account_id = ?
       AND l.entry_type = ?
       AND l.direction = 'in'
       AND l.transaction_id IS NULL
       AND DATE(o.order_date) = ?::date
       AND o.branch_id = ?
       AND o.payment_status = 'paid_full'
       AND ${orderMethod} IN (${ph})
       ${sqlActiveOrdersOnly('o')}
       AND NOT EXISTS (
         SELECT 1 FROM transactions t
         WHERE t.order_id = o.id
           AND t.transaction_type = 'payment_received'
           AND COALESCE(t.is_voided, FALSE) = FALSE
       )`,
    [Number(accountId), ENTRY_TYPES.COLLECTION_IN, date, Number(branchId), ...norms]
  );

  return num(txPosted?.total) + num(orderPosted?.total);
}

/**
 * Bring account collection_in for this branch/day up to an expected sales total.
 * Uses a single idempotent DAYSYNC ledger row for any remaining gap (fixes under-posts
 * like MN 84k M-Pesa sales vs 58k wallet after partial sync).
 */
async function alignAccountToExpected({
  syncKey,
  label,
  branchId,
  date,
  accountId,
  expected,
  createdBy = 'Reconcile',
  methods = null,
}) {
  const target = num(expected);
  const syncRef = `DAYSYNC:${syncKey}:B${branchId}:${date}`;
  const existingSync = await db.get(
    `SELECT id, amount FROM banking_ledger WHERE reference_number = ? LIMIT 1`,
    [syncRef]
  );

  let postedWithoutSync = 0;
  if (methods && methods.length) {
    postedWithoutSync = await sumPostedDigitalCollectionsForDay({
      accountId,
      branchId,
      date,
      methods,
    });
  } else {
    // Fallback: same-day entry_date totals excluding this DAYSYNC row
    const postedRow = await db.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM banking_ledger
       WHERE account_id = ?
         AND entry_date = ?::date
         AND entry_type = ?
         AND direction = 'in'
         AND (branch_id IS NULL OR branch_id = ?)
         AND (reference_number IS NULL OR reference_number <> ?)`,
      [Number(accountId), date, ENTRY_TYPES.COLLECTION_IN, Number(branchId), syncRef]
    );
    postedWithoutSync = num(postedRow?.total);
  }

  const gap = Math.round((target - postedWithoutSync) * 100) / 100;

  if (existingSync?.id) {
    await db.run(`DELETE FROM banking_ledger WHERE id = ?`, [existingSync.id]);
  }

  if (!(gap > 0.009)) {
    return { expected: target, posted: postedWithoutSync, gap: 0, topped_up: 0 };
  }

  await postLedgerEntry({
    accountId,
    branchId,
    entryDate: date,
    entryType: ENTRY_TYPES.COLLECTION_IN,
    direction: 'in',
    amount: gap,
    referenceNumber: syncRef,
    description: `${label} day sync — align to daily sales TSh ${target.toLocaleString()}`,
    createdBy,
  });
  return { expected: target, posted: postedWithoutSync, gap, topped_up: gap };
}

/**
 * On reconcile (and admin repair): post missing digital collections, then align wallet
 * totals to the same figures Cash Management uses for Card / M-Pesa / bank transfer.
 */
async function syncBranchDigitalCollectionsForDay({
  branchId,
  date,
  createdBy = 'Reconcile',
} = {}) {
  const ymd = normalizeDate(date);
  const bid = branchId != null ? Number(branchId) : null;
  if (!ymd || bid == null || !Number.isFinite(bid)) {
    return { posted: 0, skipped: 0, warnings: ['Missing branch or date'], alignments: [] };
  }

  const { sqlActiveOrdersOnly, sqlActiveTransactionsOnly } = require('./orderVoidFilter');
  const warnings = [];
  const alignments = [];
  let posted = 0;
  let skipped = 0;

  // Card not accepted — only M-Pesa (branch wallet) and bank transfer (company bank)
  const channelMethods = {
    mpesa: ['mobile_money', 'mpesa', 'm_pesa'],
    bank: ['bank', 'bank_transfer'],
  };

  const { calculateMobileMoneyReceived, calculateBankReceived } = require('./cashValidation');

  for (const [channel, methods] of Object.entries(channelMethods)) {
    const wallet = await resolveDigitalCollectionAccount(bid, channel);
    if (!wallet?.id) {
      warnings.push(
        channel === 'mpesa'
          ? 'No M-Pesa wallet assigned to this branch — mobile money not posted.'
          : 'No company bank account — card/bank-transfer sales not posted.'
      );
      continue;
    }

    const norms = methodNormList(methods);
    const ph = norms.map(() => '?').join(', ');

    try {
      // 1) Every payment_received txn for this channel/day (source of truth for money in)
      // Note: transactions has no created_at — use transaction_date only.
      const txMethodExpr = normalizedMethodSql('t.payment_method');
      const txRows = await db.all(
        `SELECT t.id, t.amount, t.payment_method, t.order_id,
                o.receipt_number,
                left(t.transaction_date::text, 10) AS entry_date
         FROM transactions t
         LEFT JOIN orders o ON o.id = t.order_id
         WHERE t.transaction_type = 'payment_received'
           AND DATE(t.transaction_date) = ?::date
           AND COALESCE(t.branch_id, o.branch_id) = ?
           AND ${txMethodExpr} IN (${ph})
           ${sqlActiveTransactionsOnly('t')}
           AND NOT EXISTS (
             SELECT 1 FROM banking_ledger l
             WHERE l.transaction_id = t.id AND l.entry_type = ?
           )`,
        [ymd, bid, ...norms, ENTRY_TYPES.COLLECTION_IN]
      );

      for (const t of txRows || []) {
        const row = await postDigitalCollection({
          channel,
          transactionId: t.id,
          orderId: t.order_id,
          branchId: bid,
          date: t.entry_date || ymd,
          amount: t.amount,
          receiptNumber: t.receipt_number,
          createdBy,
        });
        if (row?.id) posted += 1;
        else skipped += 1;
      }

      // 2) Paid-in-full at create with NO payment_received rows (same rule as cash/M-Pesa sales)
      const methodExpr = normalizedMethodSql('o.payment_method');
      const paidFullOrders = await db.all(
        `SELECT o.id, o.receipt_number, o.paid_amount, o.payment_method,
                left(o.order_date::text, 10) AS entry_date
         FROM orders o
         WHERE o.branch_id = ?
           AND DATE(o.order_date) = ?::date
           AND o.payment_status = 'paid_full'
           AND o.paid_amount > 0
           AND ${methodExpr} IN (${ph})
           ${sqlActiveOrdersOnly('o')}
           AND NOT EXISTS (
             SELECT 1 FROM transactions t
             WHERE t.order_id = o.id
               AND t.transaction_type = 'payment_received'
               AND COALESCE(t.is_voided, FALSE) = FALSE
           )
           AND NOT EXISTS (
             SELECT 1 FROM banking_ledger l
             WHERE l.order_id = o.id AND l.entry_type = ?
           )`,
        [bid, ymd, ...norms, ENTRY_TYPES.COLLECTION_IN]
      );

      for (const o of paidFullOrders || []) {
        const row = await postDigitalCollection({
          channel,
          orderId: o.id,
          branchId: bid,
          date: o.entry_date || ymd,
          amount: o.paid_amount,
          receiptNumber: o.receipt_number,
          createdBy,
        });
        if (row?.id) posted += 1;
        else skipped += 1;
      }
    } catch (channelErr) {
      warnings.push(`${channel} collection backfill failed: ${channelErr.message}`);
    }
  }

  // 3) Align wallets to Cash Management / reconciled summary totals
  try {
    const mpesaWallet = await resolveDigitalCollectionAccount(bid, 'mpesa');
    if (mpesaWallet?.id) {
      const computedMpesa = num(await calculateMobileMoneyReceived(ymd, bid));
      const summaryRow = await db.get(
        `SELECT mobile_money_sales, is_reconciled
         FROM daily_cash_summaries
         WHERE date = ?::date AND branch_id = ?`,
        [ymd, bid]
      );
      const summaryMpesa = num(summaryRow?.mobile_money_sales);
      const reconciled =
        summaryRow &&
        (summaryRow.is_reconciled === true ||
          summaryRow.is_reconciled === 1 ||
          String(summaryRow.is_reconciled).toLowerCase() === 'true');
      // Locked reconcile total wins. Never Math.max with computed — that re-introduced
      // WP duplicates when order_date and payment_received fell on different days.
      const expectedMpesa = reconciled ? summaryMpesa : computedMpesa;
      const alignment = await alignAccountToExpected({
        syncKey: 'mpesa',
        label: 'Mobile money',
        branchId: bid,
        date: ymd,
        accountId: mpesaWallet.id,
        expected: expectedMpesa,
        createdBy,
        methods: channelMethods.mpesa,
      });
      alignments.push({
        channel: 'mpesa',
        account_id: mpesaWallet.id,
        expected_source: reconciled ? 'reconciled_summary' : 'computed',
        ...alignment,
      });
      if (alignment.topped_up > 0) posted += 1;
    }
  } catch (alignErr) {
    warnings.push(`mpesa day align failed: ${alignErr.message}`);
  }

  try {
    const companyBank = await resolveDigitalCollectionAccount(bid, 'bank');
    if (companyBank?.id) {
      const bankSales = num(await calculateBankReceived(ymd, bid));
      const alignment = await alignAccountToExpected({
        syncKey: 'company',
        label: 'Bank transfer',
        branchId: bid,
        date: ymd,
        accountId: companyBank.id,
        expected: bankSales,
        createdBy,
        methods: channelMethods.bank,
      });
      alignments.push({ channel: 'company', account_id: companyBank.id, ...alignment });
      if (alignment.topped_up > 0) posted += 1;
    }
  } catch (alignErr) {
    warnings.push(`company bank day align failed: ${alignErr.message}`);
  }

  // Repair deposits that selected an account but never hit the ledger
  const orphanDeposits = await db.all(
    `SELECT d.id, d.amount, d.bank_account_id, d.reference_number, d.notes,
            left(d.date::text, 10) AS entry_date
     FROM bank_deposits d
     WHERE d.branch_id = ?
       AND DATE(d.date) = ?::date
       AND d.bank_account_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM banking_ledger l
         WHERE l.bank_deposit_id = d.id AND l.entry_type = ?
       )`,
    [bid, ymd, ENTRY_TYPES.DEPOSIT_IN]
  );
  for (const d of orphanDeposits || []) {
    try {
      const row = await postBankDepositIn({
        depositId: d.id,
        accountId: d.bank_account_id,
        branchId: bid,
        date: d.entry_date || ymd,
        amount: d.amount,
        referenceNumber: d.reference_number,
        description: d.notes || 'Cash deposit · reconcile backfill',
        createdBy,
      });
      if (row?.id) posted += 1;
    } catch (err) {
      warnings.push(`Deposit #${d.id} ledger backfill failed: ${err.message}`);
    }
  }

  return { posted, skipped, warnings, alignments, date: ymd, branch_id: bid };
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
  resolveDigitalCollectionAccount,
  isMobileMoneyMethod,
  isCardMethod,
  isBankTransferMethod,
  digitalChannelForMethod,
  postLedgerEntry,
  postExpensePayment,
  removeExpenseLedgerPosts,
  postBankDepositIn,
  removeDepositLedgerPosts,
  postDigitalCollection,
  postMobileMoneyCollection,
  maybePostMobileMoneyFromPayment,
  syncBranchDigitalCollectionsForDay,
  alignAccountToExpected,
  removeTransactionLedgerPosts,
  removeOrderCollectionLedgerPosts,
  removeOrderIdsCollectionLedgerPosts,
  transferBetweenAccounts,
  withdrawToCash,
  listLedgerEntries,
  normalizeDate,
};
