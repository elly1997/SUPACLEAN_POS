const express = require('express');
const router = express.Router();
const db = require('../database/query');
const { authenticate, requireBranchAccess, requireBranchFeature } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { getBranchFilter, getEffectiveBranchId } = require('../utils/branchFilter');
const cashManagement = require('./cashManagement');
const { sqlOperatingExpensesOnly } = require('../utils/operatingExpenses');
const { assertNotFutureBusinessDate } = require('../utils/businessDate');
const {
  readIdempotencyKey,
  getStoredIdempotencyResponse,
  storeIdempotencyResponse,
} = require('../utils/idempotency');
const {
  postExpensePayment,
  removeExpenseLedgerPosts,
} = require('../utils/bankingLedger');
const {
  canPayFromBank,
  checkBankPayment,
  isPayrollPayment,
  payFromBank,
  syncBankExpenseTotal,
} = require('../utils/bankPayments');

const BANK_NOT_ALLOWED = {
  error: 'Only an admin can record payments from a bank account. An admin can allow your branch under Branches → Privileges.',
  code: 'bank_not_allowed',
};
const ADVANCE_IS_CASH = { error: 'Salary advances are paid in cash. Choose Cash in Hand.' };
const PAYROLL_LOCKED = {
  error: 'This is a payroll payment. Reopen the month under Payroll to change or remove it.',
  code: 'payroll_payment',
};
const isYes = (v) => v === true || v === 'true';
const actorOf = (req) => req.user?.fullName || req.user?.username || 'User';

const IDEMPOTENCY_ROUTE_EXPENSE_CREATE = 'POST /expenses';

/** Normalize expense date to YYYY-MM-DD for consistent daily closing buckets */
function normalizeExpenseDate(d) {
  if (d == null || d === '') return null;
  const s = String(d).trim();
  return s.includes('T') ? s.split('T')[0] : s.slice(0, 10);
}

/** When true, allow create/update/void that touches a reconciled day and force-refresh that locked summary. */
function wantsReconciledDayAcknowledgement(req) {
  const v = req.body?.acknowledge_reconciled_day;
  return v === true || v === 'true' || v === 1 || v === '1';
}

/**
 * Recompute daily closing for affected dates: force-refresh any reconciled days in the set,
 * then refresh the cash chain from the earliest date for all later unreconciled days.
 */
async function refreshDailyClosingForExpenseDates(branchId, ...dates) {
  if (branchId == null) {
    return { reconciledDaysForced: [], anchor: null, expenseDayRefresh: { skipped: true, reason: 'invalid' } };
  }
  const normalized = [...new Set(dates.map(normalizeExpenseDate).filter(Boolean))].sort();
  if (!normalized.length) {
    return { reconciledDaysForced: [], anchor: null, expenseDayRefresh: { skipped: true, reason: 'invalid' } };
  }
  const anchor = normalized[0];
  const reconciledDaysForced = [];
  let expenseDayRefresh = { skipped: false };
  try {
    for (const d of normalized) {
      if (await isReconciledDay(d, branchId)) {
        await cashManagement.refreshDailySummaryForce(d, branchId);
        reconciledDaysForced.push(d);
      }
    }
    const out = await cashManagement.refreshUnreconciledSummariesFromDate(branchId, anchor);
    expenseDayRefresh = out.expenseDayRefresh || expenseDayRefresh;
  } catch (err) {
    console.error('refreshDailyClosingForExpenseDates failed:', anchor, err.message);
  }
  return { reconciledDaysForced, anchor, expenseDayRefresh };
}

async function isReconciledDay(date, branchId) {
  const row = await db.get(
    'SELECT is_reconciled FROM daily_cash_summaries WHERE date = ? AND branch_id = ?',
    [date, branchId]
  );
  return !!(row && row.is_reconciled);
}

async function writeExpenseAudit(action, expenseId, oldData, newData, reason, req) {
  try {
    await db.run(
      `INSERT INTO expense_audit_log (expense_id, action, old_data, new_data, reason, changed_by)
       VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6)`,
      [
        expenseId || null,
        action,
        oldData ? JSON.stringify(oldData) : null,
        newData ? JSON.stringify(newData) : null,
        reason || null,
        req.user?.fullName || req.user?.username || 'User'
      ]
    );
  } catch (err) {
    console.error('Failed to write expense audit log:', err.message);
  }
}

function isSalaryAdvanceCategory(category) {
  return String(category || '').trim().toLowerCase() === 'salary advance';
}

/**
 * A salary advance is one payment per employee, amount and day. The old check only
 * looked back 20 minutes and only counted a row once the payroll link existed, so a
 * failed link (inactive employee) let every retry add another full copy.
 */
function duplicateExpenseSql(salaryAdvance) {
  const windowSql = salaryAdvance
    ? ''
    : `AND e.created_at >= CURRENT_TIMESTAMP - INTERVAL '20 minutes'`;
  const employeeSql = salaryAdvance
    ? 'AND (sa.employee_id = $8::int OR sa.id IS NULL)'
    : '';
  return `SELECT e.id
    FROM expenses e
    LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
    WHERE e.branch_id = $1
      AND left(e.date::text, 10) = left($2::text, 10)
      AND lower(e.category) = lower($3::text)
      AND e.amount = $4::numeric
      AND e.payment_source = $5
      AND COALESCE(e.description, '') = COALESCE($6, '')
      AND COALESCE(e.receipt_number, '') = COALESCE($7, '')
      AND COALESCE(e.is_voided, FALSE) = FALSE
      ${windowSql}
      ${employeeSql}
    ORDER BY e.id DESC
    LIMIT 1`;
}

async function upsertLinkedSalaryAdvance({ expenseId, employeeId, date, amount, notes, req }, conn = db) {
  if (!expenseId) return;
  const existing = await conn.get('SELECT id FROM salary_advances WHERE source_expense_id = $1', [expenseId]);
  if (!employeeId) {
    throw new Error('employee_id is required for Salary Advance expense category');
  }
  const employee = await conn.get(
    'SELECT id FROM employees WHERE id = $1 AND is_active = TRUE',
    [Number(employeeId)]
  );
  if (!employee) {
    throw new Error('Selected employee is not active');
  }
  if (existing) {
    await conn.run(
      `UPDATE salary_advances
       SET employee_id = $1, advance_date = $2, amount = $3, notes = $4, branch_id = NULL
       WHERE source_expense_id = $5`,
      [Number(employeeId), date, amount, notes || null, expenseId]
    );
    return;
  }
  await conn.run(
    `INSERT INTO salary_advances (employee_id, advance_date, amount, notes, branch_id, created_by, source_expense_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      Number(employeeId),
      date,
      amount,
      notes || null,
      null,
      req.user?.fullName || req.user?.username || 'User',
      expenseId
    ]
  );
}

async function removeLinkedSalaryAdvance(expenseId, conn = db) {
  if (!expenseId) return;
  await conn.run('DELETE FROM salary_advances WHERE source_expense_id = $1', [expenseId]);
}

/** Built-in categories (Salary Advance has special handling). Bank deposits are recorded under Cash Management → Bank deposits, not here. */
const BUILTIN_EXPENSE_CATEGORIES = [
  'Lunch',
  'Breakfast',
  'Car Fuel',
  'Rent',
  'Salaries',
  'Salary Advance',
  'Maintenance & Repairs',
  'Water Bill',
  'Electricity',
  'Office Supplies',
  'Transport',
  'Other'
];

/** Cannot be added as a custom category (reserved / use other flows). */
const RESERVED_EXPENSE_CATEGORY_NAMES = new Set(['bank deposit']);

function normalizeCustomCategoryName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

/** A new category name, or the reason it cannot be added. */
function customCategoryError(name) {
  const clean = normalizeCustomCategoryName(name);
  if (!clean) return { error: 'Category name is required.' };
  if (BUILTIN_EXPENSE_CATEGORIES.some((c) => c.toLowerCase() === clean.toLowerCase())) {
    return { error: 'This name matches a built-in category. Use the list as-is.' };
  }
  if (RESERVED_EXPENSE_CATEGORY_NAMES.has(clean.toLowerCase())) {
    return { error: 'This name is reserved. Record bank deposits under Cash Management → Bank deposits.' };
  }
  return { name: clean };
}

router.use(authenticate, requireBranchFeature('expenses'));

// Custom + built-in category list for the expense form (register before /:id)
router.get('/categories', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const branchId = getEffectiveBranchId(req) ?? req.user?.branchId ?? null;
  if (!branchId) {
    return res.status(400).json({
      error:
        req.user?.role === 'admin'
          ? 'Select a branch in the header to load categories.'
          : 'Your account has no branch assigned; contact an administrator.'
    });
  }
  try {
    const rows = await db.all(
      'SELECT id, name FROM expense_categories WHERE branch_id = $1 ORDER BY lower(name)',
      [branchId]
    );
    res.json({ built_in: BUILTIN_EXPENSE_CATEGORIES, custom: rows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/categories', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const checked = customCategoryError(req.body?.name);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const name = checked.name;
  const branchId = getEffectiveBranchId(req) ?? req.user?.branchId ?? null;
  if (!branchId) {
    return res.status(400).json({
      error:
        req.user?.role === 'admin'
          ? 'Select a branch in the header to add a category.'
          : 'Your account has no branch assigned; contact an administrator.'
    });
  }
  try {
    const result = await db.run(
      'INSERT INTO expense_categories (name, branch_id) VALUES ($1, $2) RETURNING id, name',
      [name, branchId]
    );
    res.status(201).json({ id: result.lastID, name: result.row?.name || name });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'A category with this name already exists for this branch.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Get expense summary by category (register before /:id so "summary" is not captured as id)
router.get('/summary/by-category', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const { start_date, end_date } = req.query;
  const branchFilter = getBranchFilter(req, 'e');

  let query = `
    SELECT 
      e.category,
      e.payment_source,
      SUM(e.amount) as total_amount,
      COUNT(*) as count
    FROM expenses e
    WHERE 1=1
      ${sqlOperatingExpensesOnly()}
  `;
  const params = [];
  let paramIndex = 1;

  if (branchFilter.clause) {
    query += ` ${branchFilter.clause}`;
    params.push(...branchFilter.params);
    paramIndex += branchFilter.params.length;
  }

  if (start_date) {
    query += ` AND e.date >= $${paramIndex++}`;
    params.push(start_date);
  }

  if (end_date) {
    query += ` AND e.date <= $${paramIndex++}`;
    params.push(end_date);
  }

  query += ' GROUP BY e.category, e.payment_source ORDER BY total_amount DESC';

  try {
    const rows = await db.all(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get all expenses (managers and admins can view), with bank account name for Bank Deposit category
router.get('/', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const { start_date, end_date, category } = req.query;
  const branchFilter = getBranchFilter(req, 'e');
  
  let query = `SELECT e.*, b.name as bank_account_name, d.bank_name as deposit_bank_name,
      sa.employee_id as salary_advance_employee_id, emp.full_name as salary_advance_employee_name
    FROM expenses e
    LEFT JOIN bank_accounts b ON e.bank_account_id = b.id
    LEFT JOIN bank_deposits d ON e.bank_deposit_id = d.id
    LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
    LEFT JOIN employees emp ON emp.id = sa.employee_id
    WHERE 1=1 AND COALESCE(e.is_voided, FALSE) = FALSE`;
  const params = [];
  let paramIndex = 1;
  
  // Add branch filter
  if (branchFilter.clause) {
    query += ` ${branchFilter.clause}`;
    params.push(...branchFilter.params);
    paramIndex += branchFilter.params.length;
  }
  
  if (start_date) {
    query += ` AND e.date >= $${paramIndex++}`;
    params.push(start_date);
  }
  
  if (end_date) {
    query += ` AND e.date <= $${paramIndex++}`;
    params.push(end_date);
  }
  
  if (category) {
    query += ` AND e.category = $${paramIndex++}`;
    params.push(category);
  }
  
  query += ' ORDER BY e.date DESC, e.created_at DESC';
  
  try {
    const rows = await db.all(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get expense by ID (managers and admins can view); branch users only their branch
router.get('/:id', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const { id } = req.params;
  const branchFilter = getBranchFilter(req, 'e');
  const params = [id];
  const whereClause = branchFilter.clause ? ` AND ${branchFilter.clause.replace(/^AND\s+/, '').replace(/e\./g, 'e.')}` : '';
  
  try {
    const row = await db.get(
      `SELECT e.*, b.name as bank_account_name, d.bank_name as deposit_bank_name,
          sa.employee_id as salary_advance_employee_id, emp.full_name as salary_advance_employee_name
       FROM expenses e
       LEFT JOIN bank_accounts b ON e.bank_account_id = b.id
       LEFT JOIN bank_deposits d ON e.bank_deposit_id = d.id
       LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
       LEFT JOIN employees emp ON emp.id = sa.employee_id
       WHERE e.id = ? AND COALESCE(e.is_voided, FALSE) = FALSE ${whereClause}`,
      branchFilter.params.length ? [...params, ...branchFilter.params] : params
    );
    if (!row) {
      return res.status(404).json({ error: 'Expense not found' });
    }
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create new expense (managers and admins only). Bank deposits use Cash Management → bank_deposits only.
router.post('/', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const {
    date,
    category,
    amount,
    payment_source,
    description,
    receipt_number,
    created_by,
    bank_account_id,
    deposit_reference_number,
    bank_name: deposit_bank_name,
    employee_id
  } = req.body;
  
  if (!date || !category || !amount || !payment_source) {
    return res.status(400).json({ error: 'Date, category, amount, and payment_source are required' });
  }

  const expenseDate = normalizeExpenseDate(date);

  if (!assertNotFutureBusinessDate(expenseDate, res, 'date')) {
    return;
  }
  
  const branchId = getEffectiveBranchId(req) ?? req.user?.branchId ?? req.branch?.id ?? null;
  if (!branchId) {
    return res.status(400).json({
      error: req.user?.role === 'admin'
        ? 'Select a branch in the header to record expenses, or ensure branch is set.'
        : 'Your account is not assigned to a branch. Contact the administrator to assign your account to a branch before recording expenses.'
    });
  }

  if (category === 'Bank Deposit') {
    return res.status(400).json({
      error: 'Bank deposits are not recorded as expenses. Use Cash Management → Bank deposits.'
    });
  }

  if (isSalaryAdvanceCategory(category) && !employee_id) {
    return res.status(400).json({ error: 'employee_id is required when category is Salary Advance' });
  }

  const paidFromBank = payment_source === 'bank';
  if (paidFromBank) {
    if (isSalaryAdvanceCategory(category)) return res.status(400).json(ADVANCE_IS_CASH);
    try {
      if (!(await canPayFromBank(req.user))) return res.status(403).json(BANK_NOT_ALLOWED);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // Non-admins cannot pick an M-Pesa wallet — always use the one assigned to their branch.
  let resolvedBankAccountId =
    bank_account_id != null && bank_account_id !== '' ? Number(bank_account_id) : null;
  if (payment_source === 'mpesa' && req.user?.role !== 'admin') {
    const branchWallet = await db.get(
      `SELECT id, name FROM bank_accounts
       WHERE account_type = 'mpesa'
         AND branch_id = ?
         AND COALESCE(is_active, TRUE) = TRUE
       ORDER BY id ASC
       LIMIT 1`,
      [branchId]
    );
    if (!branchWallet?.id) {
      return res.status(400).json({
        error:
          'No M-Pesa account is assigned to this branch. Ask an admin to assign one under Banking.',
      });
    }
    resolvedBankAccountId = Number(branchWallet.id);
  }

  if (
    (payment_source === 'bank' || payment_source === 'mpesa') &&
    (resolvedBankAccountId == null || !Number.isFinite(resolvedBankAccountId))
  ) {
    return res.status(400).json({
      error:
        payment_source === 'mpesa'
          ? 'Select the M-Pesa wallet this expense was paid from'
          : 'Select the bank account this expense was paid from',
    });
  }
  
  try {
    const idempotencyKey = readIdempotencyKey(req);
    if (idempotencyKey) {
      const stored = await getStoredIdempotencyResponse(IDEMPOTENCY_ROUTE_EXPENSE_CREATE, idempotencyKey);
      if (stored) {
        return res.status(stored.status).json(stored.body);
      }
    }

    const salaryAdvance = isSalaryAdvanceCategory(category);
    if (salaryAdvance) {
      const employee = await db.get(
        'SELECT id FROM employees WHERE id = $1 AND is_active = TRUE',
        [Number(employee_id)]
      );
      if (!employee) {
        return res.status(400).json({
          error: 'That employee is not active. Activate them under Payroll, then record the advance again. Nothing was saved.',
        });
      }
    }
    const duplicateParams = [
      branchId,
      expenseDate,
      category,
      amount,
      payment_source,
      description || null,
      receipt_number || null,
    ];
    if (salaryAdvance) duplicateParams.push(Number(employee_id));
    const duplicate = await db.get(duplicateExpenseSql(salaryAdvance), duplicateParams);
    if (duplicate?.id) {
      const existing = await db.get(
        `SELECT e.*, b.name as bank_account_name, d.bank_name as deposit_bank_name,
            sa.employee_id as salary_advance_employee_id, emp.full_name as salary_advance_employee_name
         FROM expenses e
         LEFT JOIN bank_accounts b ON e.bank_account_id = b.id
         LEFT JOIN bank_deposits d ON e.bank_deposit_id = d.id
         LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
         LEFT JOIN employees emp ON emp.id = sa.employee_id
         WHERE e.id = $1`,
        [duplicate.id]
      );
      const payload = { ...existing, duplicate_suppressed: true };
      if (idempotencyKey) {
        await storeIdempotencyResponse(IDEMPOTENCY_ROUTE_EXPENSE_CREATE, idempotencyKey, 200, payload);
      }
      return res.status(200).json(payload);
    }

    const bankDepositId = null;

    // A bank payment never touches the cash drawer, so a locked day does not block it.
    if (!paidFromBank && await isReconciledDay(expenseDate, branchId) && !wantsReconciledDayAcknowledgement(req)) {
      return res.status(409).json({
        error:
          'This date is already reconciled. Tick “Adjust reconciled day” on the expense form to book on this date and refresh the locked daily summary, or choose another date.',
        code: 'reconciled_day'
      });
    }

    const result = paidFromBank ? await db.withTransaction(async (tx) => {
      const payment = await payFromBank(tx, {
        accountId: resolvedBankAccountId,
        date: expenseDate,
        category,
        amount,
        branchId,
        description: description || null,
        receiptNumber: receipt_number || null,
        reference: deposit_reference_number || null,
        createdBy: actorOf(req),
        allowOverdraw: isYes(req.body.allow_overdraw),
        onlyBranchId: req.user?.role === 'admin' ? null : branchId,
      });
      return { lastID: payment.expense_id };
    }) : await db.withTransaction(async (tx) => {
      // Identical saves wait their turn, then see the row the previous one just wrote.
      await tx.run('SELECT pg_advisory_xact_lock(hashtext($1), 0)', [
        `expense:${branchId}:${expenseDate}:${String(category).trim().toLowerCase()}:${amount}:${payment_source}:${employee_id || ''}:${description || ''}`,
      ]);
      const again = await tx.get(duplicateExpenseSql(salaryAdvance), duplicateParams);
      if (again?.id) return { duplicateId: again.id };
      const inserted = await tx.run(
        `INSERT INTO expenses (date, category, amount, payment_source, description, receipt_number, created_by, branch_id, bank_account_id, deposit_reference_number, bank_deposit_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [
          expenseDate,
          category,
          amount,
          payment_source,
          description || null,
          receipt_number || null,
          created_by || req.user?.fullName || req.user?.username || null,
          branchId,
          resolvedBankAccountId,
          deposit_reference_number || null,
          bankDepositId
        ]
      );
      if (salaryAdvance) {
        await upsertLinkedSalaryAdvance({
          expenseId: inserted.lastID,
          employeeId: employee_id,
          date: expenseDate,
          amount,
          notes: description,
          req
        }, tx);
      }
      return inserted;
    });
    if (result.duplicateId) {
      const existing = await db.get(
        `SELECT e.*, b.name as bank_account_name, d.bank_name as deposit_bank_name,
            sa.employee_id as salary_advance_employee_id, emp.full_name as salary_advance_employee_name
         FROM expenses e
         LEFT JOIN bank_accounts b ON e.bank_account_id = b.id
         LEFT JOIN bank_deposits d ON e.bank_deposit_id = d.id
         LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
         LEFT JOIN employees emp ON emp.id = sa.employee_id
         WHERE e.id = $1`,
        [result.duplicateId]
      );
      const payload = { ...existing, duplicate_suppressed: true };
      if (idempotencyKey) {
        await storeIdempotencyResponse(IDEMPOTENCY_ROUTE_EXPENSE_CREATE, idempotencyKey, 200, payload);
      }
      return res.status(200).json(payload);
    }
    
    const expense = await db.get(
      `SELECT e.*, b.name as bank_account_name, d.bank_name as deposit_bank_name,
          sa.employee_id as salary_advance_employee_id, emp.full_name as salary_advance_employee_name
       FROM expenses e
       LEFT JOIN bank_accounts b ON e.bank_account_id = b.id
       LEFT JOIN bank_deposits d ON e.bank_deposit_id = d.id
       LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
       LEFT JOIN employees emp ON emp.id = sa.employee_id
       WHERE e.id = $1`,
      [result.lastID]
    );

    // Debit the M-Pesa wallet (P&L still uses the expenses row). Bank payments were debited above.
    if (
      payment_source === 'mpesa' &&
      resolvedBankAccountId != null
    ) {
      try {
        await postExpensePayment({
          expenseId: result.lastID,
          accountId: resolvedBankAccountId,
          branchId,
          date: expenseDate,
          amount,
          description: `${category}${description ? ` — ${description}` : ''}`,
          createdBy: created_by || req.user?.fullName || req.user?.username || null,
        });
      } catch (ledgerErr) {
        console.error('[expenses] banking ledger post failed:', ledgerErr.message);
      }
    }

    await writeExpenseAudit('create', result.lastID, null, expense, req.body?.update_reason || null, req);

    const payload = {
      ...expense,
      daily_closing_updated: true,
      daily_closing_locked: false,
      reconciled_day_refreshed: false,
      daily_closing_refresh: 'background'
    };
    if (idempotencyKey) {
      await storeIdempotencyResponse(IDEMPOTENCY_ROUTE_EXPENSE_CREATE, idempotencyKey, 201, payload);
    }
    res.status(201).json(payload);
    if (paidFromBank) return;

    // Cash-chain refresh can take longer than the browser timeout. Run it after the
    // response so a slow recalc cannot be mistaken for a failed save and retried.
    const refreshBranchId = branchId;
    const refreshDate = expenseDate;
    setImmediate(async () => {
      try {
        await refreshDailyClosingForExpenseDates(refreshBranchId, refreshDate);
      } catch (err) {
        console.error('[expenses] background daily closing refresh failed:', err.message);
      }
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.status ? err.code : undefined });
  }
});

// Update expense (managers and admins only). If expense has bank_deposit_id, updates the linked bank_deposit.
router.put('/:id', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const { id } = req.params;
  const {
    date,
    category,
    amount,
    payment_source,
    description,
    receipt_number,
    bank_account_id,
    deposit_reference_number,
    bank_name: deposit_bank_name,
    employee_id
  } = req.body;
  
  try {
    const existing = await db.get('SELECT * FROM expenses WHERE id = $1 AND COALESCE(is_voided, FALSE) = FALSE', [id]);
    if (!existing) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    const isAdmin = req.user?.role === 'admin';
    const wasBank = existing.payment_source === 'bank';
    const isBank = payment_source === 'bank';
    const isOtherBranch = existing.branch_id != null
      ? Number(existing.branch_id) !== Number(req.user?.branchId)
      : wasBank;
    if (!isAdmin && isOtherBranch) return res.status(404).json({ error: 'Expense not found' });
    if (isPayrollPayment(existing)) return res.status(409).json(PAYROLL_LOCKED);
    if ((wasBank || isBank) && !(await canPayFromBank(req.user))) return res.status(403).json(BANK_NOT_ALLOWED);
    if (isBank && isSalaryAdvanceCategory(category)) return res.status(400).json(ADVANCE_IS_CASH);
    if (wasBank && !isBank && existing.branch_id == null) {
      return res.status(400).json({ error: 'A company-wide payment must stay paid from the bank. Delete it and record it under a branch instead.' });
    }

    const newDate = normalizeExpenseDate(date);
    const oldDate = normalizeExpenseDate(existing.date);
    const branchId = existing.branch_id != null || wasBank
      ? existing.branch_id
      : (getEffectiveBranchId(req) ?? req.user?.branchId ?? null);
    // Moving between two bank payments leaves the cash drawer alone.
    const touchesCash = !(wasBank && isBank);

    if (!assertNotFutureBusinessDate(newDate, res, 'date')) {
      return;
    }
    
    const oldReconciled = await isReconciledDay(oldDate, branchId);
    const newReconciled = await isReconciledDay(newDate, branchId);
    if (touchesCash && (oldReconciled || newReconciled) && !wantsReconciledDayAcknowledgement(req)) {
      return res.status(409).json({
        error:
          'This change affects a reconciled day. Tick “Adjust reconciled day” to save and refresh the locked daily summary.',
        code: 'reconciled_day'
      });
    }

    if (category === 'Bank Deposit' && existing.category !== 'Bank Deposit') {
      return res.status(400).json({
        error: 'Bank deposits are not recorded as expenses. Use Cash Management → Bank deposits.'
      });
    }
    if (existing.bank_deposit_id && category !== 'Bank Deposit') {
      return res.status(400).json({
        error: 'This line is linked to a bank deposit. Keep category as Bank Deposit or void the expense; use Cash Management for new deposits.'
      });
    }

    if (isSalaryAdvanceCategory(category) && !employee_id) {
      return res.status(400).json({ error: 'employee_id is required when category is Salary Advance' });
    }
    if (isSalaryAdvanceCategory(category)) {
      const employee = await db.get(
        'SELECT id FROM employees WHERE id = $1 AND is_active = TRUE',
        [Number(employee_id)]
      );
      if (!employee) {
        return res.status(400).json({
          error: 'That employee is not active. Activate them under Payroll, then record the advance again. Nothing was saved.',
        });
      }
    }

    let resolvedBankAccountId =
      bank_account_id != null && bank_account_id !== '' ? Number(bank_account_id) : null;
    if (payment_source === 'mpesa' && req.user?.role !== 'admin') {
      const branchWallet = await db.get(
        `SELECT id FROM bank_accounts
         WHERE account_type = 'mpesa'
           AND branch_id = ?
           AND COALESCE(is_active, TRUE) = TRUE
         ORDER BY id ASC
         LIMIT 1`,
        [branchId]
      );
      if (!branchWallet?.id) {
        return res.status(400).json({
          error:
            'No M-Pesa account is assigned to this branch. Ask an admin to assign one under Banking.',
        });
      }
      resolvedBankAccountId = Number(branchWallet.id);
    }

    // The expense, its linked rows and the account balance change together or not at all.
    const saved = await db.withTransaction(async (tx) => {
      await removeExpenseLedgerPosts(Number(id), tx);
      const bankPayment = isBank
        ? await checkBankPayment(tx, {
          accountId: resolvedBankAccountId,
          date: newDate,
          amount,
          allowOverdraw: isYes(req.body.allow_overdraw),
          onlyBranchId: isAdmin ? null : branchId,
        })
        : null;
      const result = await tx.run(
        `UPDATE expenses
         SET date = $1, category = $2, amount = $3, payment_source = $4, description = $5, receipt_number = $6,
             bank_account_id = $7, deposit_reference_number = $8, updated_by = $9, update_reason = $10
         WHERE id = $11`,
        [
          newDate,
          category,
          amount,
          payment_source,
          description || null,
          receipt_number || null,
          resolvedBankAccountId,
          deposit_reference_number || null,
          req.user?.fullName || req.user?.username || null,
          req.body?.update_reason || null,
          id
        ]
      );

      if (result.changes === 0) return false;

      if (existing.bank_deposit_id) {
        const accountId = resolvedBankAccountId;
        const otherName = deposit_bank_name && String(deposit_bank_name).trim() ? String(deposit_bank_name).trim() : null;
        await tx.run(
          `UPDATE bank_deposits SET date = $1, amount = $2, reference_number = $3, bank_name = $4, bank_account_id = $5, notes = $6 WHERE id = $7`,
          [newDate, amount, deposit_reference_number || null, otherName, accountId, description || null, existing.bank_deposit_id]
        );
      }
      if (isSalaryAdvanceCategory(category)) {
        await upsertLinkedSalaryAdvance({
          expenseId: Number(id),
          employeeId: employee_id,
          date: newDate,
          amount,
          notes: description,
          req
        }, tx);
      } else if (isSalaryAdvanceCategory(existing.category)) {
        await removeLinkedSalaryAdvance(Number(id), tx);
      }
      if (bankPayment ? bankPayment.changesBalance : payment_source === 'mpesa' && resolvedBankAccountId != null) {
        await postExpensePayment({
          expenseId: Number(id),
          accountId: resolvedBankAccountId,
          branchId,
          date: newDate,
          amount,
          description: `${category}${description ? ` — ${description}` : ''}`,
          referenceNumber: deposit_reference_number || null,
          createdBy: actorOf(req),
        }, tx);
      }
      if (!touchesCash) {
        for (const day of new Set([oldDate, newDate])) await syncBankExpenseTotal(tx, day, branchId);
      }
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Expense not found' });

    const expense = await db.get(
      `SELECT e.*, b.name as bank_account_name, d.bank_name as deposit_bank_name,
          sa.employee_id as salary_advance_employee_id, emp.full_name as salary_advance_employee_name
       FROM expenses e
       LEFT JOIN bank_accounts b ON e.bank_account_id = b.id
       LEFT JOIN bank_deposits d ON e.bank_deposit_id = d.id
       LEFT JOIN salary_advances sa ON sa.source_expense_id = e.id
       LEFT JOIN employees emp ON emp.id = sa.employee_id
       WHERE e.id = $1`,
      [id]
    );

    await writeExpenseAudit('update', Number(id), existing, expense, req.body?.update_reason || null, req);
    const closingRefresh = touchesCash ? await refreshDailyClosingForExpenseDates(branchId, oldDate, newDate) : {};
    res.json({
      ...expense,
      reconciled_days_refreshed: closingRefresh.reconciledDaysForced || []
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.status ? err.code : undefined });
  }
});

/**
 * Void an expense (soft delete with audit trail). Shared by the admin DELETE route and by
 * admin approval of a manager's delete request (admin inbox).
 * @returns {Promise<{ status: number, body: object }>}
 */
async function voidExpenseCore({ id, voidReason, actorName, acknowledgeReconciledDay = false, branchFallback = null }) {
  const existing = await db.get('SELECT * FROM expenses WHERE id = $1 AND COALESCE(is_voided, FALSE) = FALSE', [id]);
  if (!existing) {
    return { status: 404, body: { error: 'Expense not found' } };
  }
  if (isPayrollPayment(existing)) return { status: 409, body: PAYROLL_LOCKED };
  const isBank = existing.payment_source === 'bank';
  const delDate = normalizeExpenseDate(existing.date);
  const branchId = existing.branch_id != null || isBank ? existing.branch_id : branchFallback;
  if (!isBank && (await isReconciledDay(delDate, branchId)) && !acknowledgeReconciledDay) {
    return {
      status: 409,
      body: {
        error:
          'This expense is on a reconciled day. Confirm again to void and recalculate the locked daily summary (send acknowledge_reconciled_day).',
        code: 'reconciled_day'
      }
    };
  }
  const actor = actorName || 'User';
  // Voiding also puts the money back into the account it was paid from.
  const voided = await db.withTransaction(async (tx) => {
    const result = await tx.run(
      `UPDATE expenses
       SET is_voided = TRUE, void_reason = $1, voided_by = $2, voided_at = CURRENT_TIMESTAMP, updated_by = $2, update_reason = $1
       WHERE id = $3 AND COALESCE(is_voided, FALSE) = FALSE`,
      [voidReason || 'Voided by user', actor, id]
    );
    if (result.changes === 0) return false;
    if (isSalaryAdvanceCategory(existing.category)) await removeLinkedSalaryAdvance(Number(id), tx);
    await removeExpenseLedgerPosts(Number(id), tx);
    if (isBank) await syncBankExpenseTotal(tx, delDate, branchId);
    return true;
  });
  if (!voided) {
    return { status: 404, body: { error: 'Expense not found' } };
  }
  await writeExpenseAudit('void', Number(id), existing, null, voidReason || null, { user: { fullName: actor } });
  const closingRefresh = isBank ? {} : await refreshDailyClosingForExpenseDates(branchId, delDate);
  return {
    status: 200,
    body: {
      message: 'Expense voided successfully',
      reconciled_days_refreshed: closingRefresh.reconciledDaysForced || []
    }
  };
}

// Void expense. Admins void directly; managers/others send a request that an admin must approve
// (admin inbox). Keeps audit trail and avoids hard-delete.
router.delete('/:id', requireBranchAccess(), requirePermission('canManageExpenses'), async (req, res) => {
  const { id } = req.params;

  try {
    if (req.user?.role !== 'admin') {
      const existing = await db.get('SELECT * FROM expenses WHERE id = $1 AND COALESCE(is_voided, FALSE) = FALSE', [id]);
      const effectiveBranch = getEffectiveBranchId(req);
      if (
        !existing ||
        (effectiveBranch != null && existing.branch_id != null && Number(existing.branch_id) !== Number(effectiveBranch))
      ) {
        return res.status(404).json({ error: 'Expense not found' });
      }
      try {
        const { createExpenseDeleteRequest } = require('../utils/adminInbox');
        const { item } = await createExpenseDeleteRequest({
          expense: existing,
          reason: req.body?.void_reason ?? req.body?.reason,
          requestedBy: req.user?.fullName || req.user?.username || 'Manager',
          requestedByUserId: req.user?.id
        });
        return res.status(202).json({
          pending_approval: true,
          message: 'Delete request sent to admin for approval. The expense is voided once an admin approves it.',
          inbox_item: item
        });
      } catch (reqErr) {
        if (reqErr.status) {
          return res.status(reqErr.status).json({ error: reqErr.message, code: reqErr.code, inbox_item: reqErr.inboxItem });
        }
        throw reqErr;
      }
    }

    const out = await voidExpenseCore({
      id,
      voidReason: req.body?.void_reason,
      actorName: req.user?.fullName || req.user?.username || 'User',
      acknowledgeReconciledDay: wantsReconciledDayAcknowledgement(req),
      branchFallback: getEffectiveBranchId(req) ?? req.user?.branchId ?? null
    });
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.voidExpenseCore = voidExpenseCore;
module.exports.BUILTIN_EXPENSE_CATEGORIES = BUILTIN_EXPENSE_CATEGORIES;
module.exports.customCategoryError = customCategoryError;
