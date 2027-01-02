const express = require('express');
const router = express.Router();
const db = require('../database/query');
const { authenticate, requireRole } = require('../middleware/auth');
const { getEffectiveBranchId } = require('../utils/branchFilter');
const {
  listAccountsWithBalances,
  getAccountBalance,
  listLedgerEntries,
  buildStatements,
  transferBetweenAccounts,
  withdrawToCash,
  postLedgerEntry,
  syncBranchDigitalCollectionsForDay,
  purgeLedgerBeforeOpeningDate,
  DEFAULT_OPENING_BALANCE_DATE,
  ENTRY_TYPES,
} = require('../utils/bankingLedger');
const { toSqlDateString, getBusinessTodayYmd, assertNotFutureBusinessDate } = require('../utils/businessDate');
const { auditExpense, isPayrollPayment, payFromBank } = require('../utils/bankPayments');
const { BUILTIN_EXPENSE_CATEGORIES, customCategoryError } = require('./expenses');
// postLedgerEntry + ENTRY_TYPES used by /credit

function normalizeAccountType(value) {
  const t = String(value || 'bank').trim().toLowerCase();
  if (t === 'mpesa' || t === 'mobile_money' || t === 'mobile') return 'mpesa';
  // Card settlements use company bank accounts — do not create a separate card wallet type
  return 'bank';
}

// List accounts with running balances (admin Banking screen)
router.get('/', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const branchId = req.query.branch_id != null && req.query.branch_id !== ''
      ? req.query.branch_id
      : null;
    const accountType = req.query.account_type ? normalizeAccountType(req.query.account_type) : null;
    const rows = await listAccountsWithBalances({
      branchId: branchId === 'all' ? null : branchId,
      accountType: accountType || null,
      activeOnly: req.query.active_only === '1' || req.query.active_only === 'true',
    });
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Active accounts for dropdowns (expenses / cash deposits). Filter by type + branch.
// Non-admins: M-Pesa is locked to accounts assigned to their branch only (no company-wide pick).
router.get('/active', authenticate, async (req, res) => {
  try {
    const isAdmin = req.user?.role === 'admin';
    const accountType = req.query.account_type ? normalizeAccountType(req.query.account_type) : null;
    const branchId =
      req.query.branch_id != null && req.query.branch_id !== '' && isAdmin
        ? Number(req.query.branch_id)
        : getEffectiveBranchId(req);
    const clauses = ['COALESCE(is_active, TRUE) = TRUE'];
    const params = [];
    if (accountType) {
      clauses.push('account_type = ?');
      params.push(accountType);
    }
    if (branchId != null) {
      if (!isAdmin && accountType === 'mpesa') {
        // Staff may only use the M-Pesa wallet assigned to their branch
        clauses.push('branch_id = ?');
        params.push(branchId);
      } else if (!isAdmin) {
        clauses.push('(branch_id = ? OR branch_id IS NULL)');
        params.push(branchId);
      } else {
        // Admin: branch wallets + company-wide
        clauses.push('(branch_id = ? OR branch_id IS NULL)');
        params.push(branchId);
      }
    } else if (!isAdmin && accountType === 'mpesa') {
      return res.json([]);
    }
    const rows = await db.all(
      `SELECT id, name, account_number, account_type, branch_id, opening_balance
       FROM bank_accounts
       WHERE ${clauses.join(' AND ')}
       ORDER BY account_type, name`,
      params
    );
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Branch staff: read-only balances for their assigned M-Pesa wallet(s)
 * and bank accounts linked to their branch / company-wide banks they use.
 */
router.get('/my-balances', authenticate, async (req, res) => {
  try {
    const isAdmin = req.user?.role === 'admin';
    const branchId = getEffectiveBranchId(req);
    if (!isAdmin && branchId == null) {
      return res.status(400).json({ error: 'Select or assign a branch to view balances' });
    }
    const rows = await listAccountsWithBalances({
      branchId: isAdmin && req.query.branch_id ? req.query.branch_id : branchId,
      activeOnly: true,
    });
    // Non-admin: only their branch M-Pesa + bank accounts for their branch/company-wide
    const filtered = isAdmin
      ? rows
      : (rows || []).filter((a) => {
          if (a.account_type === 'mpesa') return Number(a.branch_id) === Number(branchId);
          return a.branch_id == null || Number(a.branch_id) === Number(branchId);
        });
    const mpesa = filtered.filter((a) => a.account_type === 'mpesa');
    const bank = filtered.filter((a) => a.account_type !== 'mpesa');
    res.json({
      branch_id: branchId,
      mpesa,
      bank,
      mpesa_balance: mpesa.reduce((s, a) => s + Number(a.balance || 0), 0),
      bank_balance: bank.reduce((s, a) => s + Number(a.balance || 0), 0),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/ledger/all', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const rows = await listLedgerEntries({
      branchId: req.query.branch_id || null,
      accountId: req.query.account_id || null,
      startDate: req.query.start_date || null,
      endDate: req.query.end_date || null,
      limit: req.query.limit || 150,
    });
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Statement with monthly opening/closing rows and running balance.
 * Query: account_id?, branch_id?, start_date?, end_date?
 */
router.get('/statement', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const statements = await buildStatements({
      accountId: req.query.account_id || null,
      branchId: req.query.branch_id || null,
      startDate: req.query.start_date || null,
      endDate: req.query.end_date || null,
    });
    res.json({
      default_opening_balance_date: DEFAULT_OPENING_BALANCE_DATE,
      statements,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* Expenses paid from a bank account. Payroll and salary advances are recorded elsewhere. */
const NOT_PAID_HERE = new Set(['salaries', 'salary advance', 'bank deposit']);

router.get('/expenses', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const [payments, custom] = await Promise.all([
      db.all(
        `SELECT e.id, e.date, e.category, e.amount, e.description, e.receipt_number, e.payment_source, e.branch_id,
                e.deposit_reference_number AS reference_number, e.created_by, a.name AS account_name, b.name AS branch_name
         FROM expenses e
         JOIN bank_accounts a ON a.id = e.bank_account_id
         LEFT JOIN branches b ON b.id = e.branch_id
         WHERE e.payment_source = 'bank' AND e.bank_deposit_id IS NULL AND COALESCE(e.is_voided, FALSE) = FALSE
         ORDER BY e.date DESC, e.id DESC LIMIT 50`
      ),
      db.all('SELECT DISTINCT TRIM(name) AS name FROM expense_categories'),
    ]);
    const categories = new Map();
    for (const name of ['Packaging Materials', ...BUILTIN_EXPENSE_CATEGORIES, ...custom.map((c) => c.name)]) {
      const key = String(name || '').toLowerCase();
      if (key && !NOT_PAID_HERE.has(key) && !categories.has(key)) categories.set(key, name);
    }
    res.json({
      payments: payments.map((p) => ({ ...p, amount: Number(p.amount) || 0, is_payroll: isPayrollPayment(p) })),
      categories: [...categories.values()].sort((a, b) => a.localeCompare(b)),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/expenses', authenticate, requireRole('admin'), async (req, res) => {
  const { account_id, branch_id, date, amount, reference_number, allow_overdraw } = req.body || {};
  const category = String(req.body?.category || '').trim().slice(0, 120);
  const description = String(req.body?.description || '').trim() || null;
  if (!category) return res.status(400).json({ error: 'Choose what the payment was for.' });
  if (NOT_PAID_HERE.has(category.toLowerCase())) {
    return res.status(400).json({
      error: 'Payroll is recorded when you close the month under Payroll, and salary advances are paid in cash under Expenses.',
    });
  }
  const ymd = toSqlDateString(date);
  if (!ymd) return res.status(400).json({ error: 'Enter a valid payment date.' });
  if (!assertNotFutureBusinessDate(ymd, res, 'date')) return undefined;
  const branchId = branch_id == null || branch_id === '' ? null : Number(branch_id);
  try {
    if (branchId != null && !(Number.isInteger(branchId) && await db.get('SELECT id FROM branches WHERE id = ?', [branchId]))) {
      return res.status(400).json({ error: 'That branch does not exist.' });
    }
    const actor = req.user?.fullName || req.user?.username || 'admin';
    const payment = await db.withTransaction(async (tx) => {
      const out = await payFromBank(tx, {
        accountId: account_id,
        date: ymd,
        category,
        amount,
        branchId,
        description,
        reference: String(reference_number || '').trim() || null,
        createdBy: actor,
        allowOverdraw: allow_overdraw === true,
      });
      if (!out.duplicate_suppressed) {
        await auditExpense(tx, 'create', out.expense_id, { after: { ...out, category, branch_id: branchId }, reason: 'Paid from bank', actor });
      }
      return out;
    });
    return res.status(payment.duplicate_suppressed ? 200 : 201).json(payment);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message, code: err.status ? err.code : undefined });
  }
});

/** Add a category to the bank-payment list. Whole company stores it for every branch. */
router.post('/expense-categories', authenticate, requireRole('admin'), async (req, res) => {
  const checked = customCategoryError(req.body?.name);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const name = checked.name;
  const rawBranch = req.body?.branch_id;
  const oneBranch = rawBranch != null && rawBranch !== '' && rawBranch !== 'company';
  try {
    let branchIds;
    if (!oneBranch) {
      const rows = await db.all('SELECT id FROM branches ORDER BY id', []);
      branchIds = (rows || []).map((row) => row.id);
    } else {
      const branchId = Number(rawBranch);
      if (!Number.isInteger(branchId) || !(await db.get('SELECT id FROM branches WHERE id = ?', [branchId]))) {
        return res.status(400).json({ error: 'That branch does not exist.' });
      }
      branchIds = [branchId];
    }
    if (!branchIds.length) return res.status(400).json({ error: 'Add a branch before adding a category.' });
    let created = 0;
    for (const id of branchIds) {
      try {
        await db.run('INSERT INTO expense_categories (name, branch_id) VALUES (?, ?)', [name, id]);
        created += 1;
      } catch (err) {
        if (err.code !== '23505') throw err;
      }
    }
    return res.status(created ? 201 : 200).json({ name, created, already: created === 0 });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/:id/balance', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const bal = await getAccountBalance(req.params.id);
    if (!bal) return res.status(404).json({ error: 'Account not found' });
    res.json(bal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id/ledger', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const rows = await listLedgerEntries({
      accountId: req.params.id,
      startDate: req.query.start_date || null,
      endDate: req.query.end_date || null,
      limit: req.query.limit || 100,
    });
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create bank or M-Pesa account
router.post('/', authenticate, requireRole('admin'), async (req, res) => {
  const {
    name,
    account_number,
    account_type,
    branch_id,
    opening_balance,
    opening_balance_date,
    notes,
  } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Account name is required' });
  }
  const type = normalizeAccountType(account_type);
  if (type === 'mpesa' && (branch_id == null || branch_id === '')) {
    return res.status(400).json({ error: 'M-Pesa accounts must be linked to a branch' });
  }
  try {
    const opening = Number(opening_balance) || 0;
    const openDate =
      toSqlDateString(opening_balance_date) || DEFAULT_OPENING_BALANCE_DATE || getBusinessTodayYmd();
    const result = await db.run(
      `INSERT INTO bank_accounts
         (name, account_number, is_active, account_type, branch_id, opening_balance, opening_balance_date, notes)
       VALUES (?, ?, TRUE, ?, ?, ?, ?, ?) RETURNING id`,
      [
        name.trim(),
        (account_number && String(account_number).trim()) || null,
        type,
        branch_id != null && branch_id !== '' ? Number(branch_id) : null,
        opening,
        openDate,
        notes || null,
      ]
    );
    const newId = result.lastID ?? result.row?.id;
    const rows = await listAccountsWithBalances({});
    const row = rows.find((a) => Number(a.id) === Number(newId));
    res.status(201).json(row || { id: newId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', authenticate, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  const {
    name,
    account_number,
    is_active,
    account_type,
    branch_id,
    opening_balance,
    opening_balance_date,
    notes,
  } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Account name is required' });
  }
  const type = normalizeAccountType(account_type);
  if (type === 'mpesa' && (branch_id == null || branch_id === '')) {
    return res.status(400).json({ error: 'M-Pesa accounts must be linked to a branch' });
  }
  try {
    const isActiveBoolean = is_active !== false && is_active !== 0;
    const openDate =
      toSqlDateString(opening_balance_date) || DEFAULT_OPENING_BALANCE_DATE || getBusinessTodayYmd();
    const result = await db.run(
      `UPDATE bank_accounts
       SET name = ?, account_number = ?, is_active = ?, account_type = ?, branch_id = ?,
           opening_balance = ?, opening_balance_date = ?, notes = ?
       WHERE id = ?`,
      [
        name.trim(),
        (account_number && String(account_number).trim()) || null,
        isActiveBoolean,
        type,
        branch_id != null && branch_id !== '' ? Number(branch_id) : null,
        Number(opening_balance) || 0,
        openDate,
        notes || null,
        id,
      ]
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Account not found' });
    }
    // Drop any ledger rows that fall before the new opening date (already in opening balance)
    await purgeLedgerBeforeOpeningDate(id);
    const rows = await listAccountsWithBalances({});
    const row = rows.find((a) => Number(a.id) === Number(id));
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', authenticate, requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  try {
    const refsDeposit = await db.get('SELECT COUNT(*) as c FROM bank_deposits WHERE bank_account_id = ?', [id]);
    const refsExpense = await db.get('SELECT COUNT(*) as c FROM expenses WHERE bank_account_id = ?', [id]);
    const refsLedger = await db.get('SELECT COUNT(*) as c FROM banking_ledger WHERE account_id = ?', [id]);
    const used =
      Number(refsDeposit?.c || 0) + Number(refsExpense?.c || 0) + Number(refsLedger?.c || 0);
    if (used > 0) {
      return res.status(400).json({
        error: 'Cannot delete: this account has deposits, expenses, or ledger history. Deactivate it instead.',
      });
    }
    const result = await db.run('DELETE FROM bank_accounts WHERE id = ?', [id]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Account not found' });
    }
    res.json({ message: 'Account deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Align wallet balances to Cash Management digital sales for one or more days.
 * Body: { date?: YYYY-MM-DD, days_back?: number, branch_id?: number }
 * — omit branch_id to sync every branch; days_back includes prior calendar days (default 0).
 */
router.post('/sync-collections', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const endYmd =
      req.body?.date && String(req.body.date).trim()
        ? String(req.body.date).trim().slice(0, 10)
        : new Date().toISOString().slice(0, 10);
    const daysBack = Math.min(31, Math.max(0, Number(req.body?.days_back) || 0));
    const createdBy = req.user?.fullName || req.user?.username || 'admin';
    let branchIds = [];
    if (req.body?.branch_id != null && req.body.branch_id !== '' && req.body.branch_id !== 'all') {
      branchIds = [Number(req.body.branch_id)];
    } else {
      const rows = await db.all(`SELECT id FROM branches ORDER BY id`, []);
      branchIds = (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
    }

    // Drop stale pre-opening ledger rows so balances match seeded opening balances
    const purged = await purgeLedgerBeforeOpeningDate();

    const dates = [];
    const end = new Date(`${endYmd}T12:00:00`);
    for (let i = daysBack; i >= 0; i -= 1) {
      const d = new Date(end);
      d.setDate(d.getDate() - i);
      dates.push(d.toISOString().slice(0, 10));
    }

    const results = [];
    for (const ymd of dates) {
      for (const bid of branchIds) {
        const out = await syncBranchDigitalCollectionsForDay({
          branchId: bid,
          date: ymd,
          createdBy,
        });
        results.push(out);
      }
    }
    res.json({
      date: endYmd,
      days_back: daysBack,
      dates,
      branches: branchIds.length,
      purged_before_opening: purged.deleted || 0,
      results,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Transfer between accounts
router.post('/transfer', authenticate, requireRole('admin'), async (req, res) => {
  const {
    from_account_id,
    to_account_id,
    amount,
    entry_date,
    reference_number,
    description,
  } = req.body;
  if (!from_account_id || !to_account_id || !(Number(amount) > 0) || !entry_date) {
    return res.status(400).json({
      error: 'from_account_id, to_account_id, amount, and entry_date are required',
    });
  }
  try {
    const result = await transferBetweenAccounts({
      fromAccountId: from_account_id,
      toAccountId: to_account_id,
      amount,
      entryDate: entry_date,
      branchId: getEffectiveBranchId(req),
      referenceNumber: reference_number,
      description,
      createdBy: req.user?.fullName || req.user?.username || 'admin',
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Withdraw from bank/M-Pesa to cash
router.post('/withdraw', authenticate, requireRole('admin'), async (req, res) => {
  const { account_id, amount, entry_date, reference_number, description } = req.body;
  if (!account_id || !(Number(amount) > 0) || !entry_date) {
    return res.status(400).json({ error: 'account_id, amount, and entry_date are required' });
  }
  try {
    const row = await withdrawToCash({
      accountId: account_id,
      amount,
      entryDate: entry_date,
      branchId: getEffectiveBranchId(req),
      referenceNumber: reference_number,
      description,
      createdBy: req.user?.fullName || req.user?.username || 'admin',
    });
    res.status(201).json(row);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Manual wallet top-up / collection recorded onto an account (not cash till)
router.post('/credit', authenticate, requireRole('admin'), async (req, res) => {
  const { account_id, amount, entry_date, reference_number, description, entry_type } = req.body;
  if (!account_id || !(Number(amount) > 0) || !entry_date) {
    return res.status(400).json({ error: 'account_id, amount, and entry_date are required' });
  }
  try {
    const row = await postLedgerEntry({
      accountId: account_id,
      branchId: getEffectiveBranchId(req),
      entryDate: entry_date,
      entryType: entry_type === 'adjustment_in' ? ENTRY_TYPES.ADJUSTMENT_IN : ENTRY_TYPES.COLLECTION_IN,
      direction: 'in',
      amount,
      referenceNumber: reference_number,
      description: description || 'Wallet credit',
      createdBy: req.user?.fullName || req.user?.username || 'admin',
    });
    res.status(201).json(row);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

module.exports = router;
