/**
 * Decision reports: stock, customer credit, expenses and banking.
 * Mounted by routes/reports.js, which already applies authentication and the
 * reports_basic feature check. The calculations live in utils/reportInsights.js.
 *
 * "Money received" always comes from the payments themselves, not from
 * daily_cash_summaries, so days nobody has reconciled still count.
 */
const express = require('express');
const router = express.Router();
const db = require('../database/query');
const { requireBranchAccess, requireBranchFeature, requireRole } = require('../middleware/auth');
const { requirePermission, hasPermission } = require('../middleware/permissions');
const { getBranchFilter, getEffectiveBranchId } = require('../utils/branchFilter');
const { getBusinessTodayYmd } = require('../utils/businessDate');
const { sqlOperatingExpensesOnly } = require('../utils/operatingExpenses');
const { fetchMonthlyTarget } = require('../utils/monthlyTarget');
const insights = require('../utils/reportInsights');
const { buildPerformanceReport, RECORD_MONTHS } = require('../utils/performanceReport');
const { buildExpenseHistory, buildExpenseStatement, pageExpenseStatement } = require('../utils/expenseHistory');

const TREND_MONTHS = 6;
const FLOW_WEEKS = 12;
const MAX_RANGE_DAYS = 366;
const EXPENSE_CLASSES_KEY = 'reports_expense_classes';

const isYmd = (v) =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const isMonth = (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(v || ''));

const ACTIVE_ORDER = 'COALESCE(o.is_voided, FALSE) = FALSE AND o.archived_at IS NULL';
const ACTIVE_PAYMENT = "t.transaction_type = 'payment_received' AND COALESCE(t.is_voided, FALSE) = FALSE";
/** Lines sharing these belong to one receipt. */
const RECEIPT_KEY = 'o.branch_id, UPPER(TRIM(o.receipt_number)), o.customer_id';
const channelSql = (column) => `CASE
  WHEN LOWER(COALESCE(${column}, '')) IN ('mobile_money', 'mpesa', 'm-pesa') THEN 'mobile'
  WHEN LOWER(COALESCE(${column}, '')) IN ('bank', 'bank_transfer', 'card') THEN 'bank'
  ELSE 'cash' END`;

/** Month to report on: the requested one, never later than the current month. */
function resolveMonth(value, today) {
  const current = insights.monthOf(today);
  return isMonth(value) && value < current ? value : current;
}

async function getBranchNames() {
  const rows = await db.all('SELECT id, name FROM branches');
  return Object.fromEntries(rows.map((r) => [String(r.id), String(r.name || '').trim()]));
}

/**
 * Money received per day, branch and channel.
 * A later payment may be attached to one line of a receipt while every line's
 * paid_amount is updated, so the amount paid at drop-off is worked out per receipt.
 */
function fetchMoney(req, start, end) {
  const f = getBranchFilter(req, 'o');
  return db.all(
    `WITH paid_later AS (
       SELECT t.order_id, SUM(t.amount) AS amount FROM transactions t WHERE ${ACTIVE_PAYMENT} GROUP BY t.order_id
     ), receipts AS (
       SELECT o.branch_id, MIN(o.order_date::date) AS day,
              (ARRAY_AGG(o.payment_method ORDER BY COALESCE(o.paid_amount, 0) DESC, o.id))[1] AS method,
              GREATEST(SUM(COALESCE(o.paid_amount, 0)) - SUM(COALESCE(p.amount, 0)), 0) AS amount
       FROM orders o LEFT JOIN paid_later p ON p.order_id = o.id
       WHERE COALESCE(o.is_voided, FALSE) = FALSE AND o.order_date::date BETWEEN ?::date AND ?::date ${f.clause}
       GROUP BY ${RECEIPT_KEY}
     ), received AS (
       SELECT branch_id, day, ${channelSql('method')} AS channel, amount FROM receipts WHERE amount > 0
       UNION ALL
       SELECT o.branch_id, t.transaction_date::date, ${channelSql('t.payment_method')}, t.amount
       FROM transactions t JOIN orders o ON o.id = t.order_id
       WHERE ${ACTIVE_PAYMENT} AND COALESCE(o.is_voided, FALSE) = FALSE
         AND t.transaction_date::date BETWEEN ?::date AND ?::date ${f.clause}
     )
     SELECT branch_id, day::text AS day, channel, SUM(amount) AS amount
     FROM received GROUP BY 1, 2, 3`,
    [start, end, ...f.params, start, end, ...f.params]
  );
}

/** Operating expenses per day, branch and category. */
function fetchExpenses(req, start, end, { cashOnly = false } = {}) {
  const f = getBranchFilter(req, 'e');
  return db.all(
    `SELECT e.branch_id, e.date AS day, COALESCE(e.category, '') AS category,
            SUM(e.amount) AS amount, COUNT(*)::int AS entries
     FROM expenses e
     WHERE e.date BETWEEN ? AND ? ${sqlOperatingExpensesOnly()} ${f.clause}
       ${cashOnly ? "AND COALESCE(e.payment_source, 'cash') = 'cash'" : ''}
     GROUP BY 1, 2, 3`,
    [start, end, ...f.params]
  );
}

/** Value and number of receipts sitting in the shop at the end of each given day. */
function fetchStockAt(req, days) {
  const f = getBranchFilter(req, 'o');
  return db.all(
    `SELECT d.day::text AS day, COALESCE(SUM(o.total_amount), 0) AS value,
            COUNT(DISTINCT (${RECEIPT_KEY})) FILTER (WHERE o.id IS NOT NULL)::int AS receipts
     FROM (VALUES ${days.map(() => '(?::date)').join(', ')}) AS d(day)
     LEFT JOIN orders o ON ${ACTIVE_ORDER} AND o.order_date::date <= d.day
       AND (o.status <> 'collected' OR COALESCE(o.collected_date, o.order_date)::date > d.day) ${f.clause}
     GROUP BY d.day ORDER BY d.day`,
    [...days, ...f.params]
  );
}

/**
 * CTEs with one row per credit movement. Needs the branch filter's params twice.
 * Credit given     = what was left unpaid on the day the order was taken.
 * Credit collected = payments made on a later day than the order.
 */
const creditMovementsSql = (branchClause) => `
  later AS (
    SELECT o.branch_id, o.customer_id, o.order_date::date AS order_day, t.transaction_date::date AS paid_day, t.amount
    FROM transactions t JOIN orders o ON o.id = t.order_id
    WHERE ${ACTIVE_PAYMENT} AND ${ACTIVE_ORDER} AND t.transaction_date::date > o.order_date::date ${branchClause}
  ), open_receipts AS (
    SELECT o.branch_id, o.customer_id, MIN(o.order_date::date) AS order_day,
           BOOL_AND(o.status = 'collected') AS all_collected,
           GREATEST(SUM(o.total_amount) - SUM(COALESCE(o.paid_amount, 0)), 0) AS unpaid
    FROM orders o WHERE ${ACTIVE_ORDER} ${branchClause} GROUP BY ${RECEIPT_KEY}
  ), movements AS (
    SELECT branch_id, customer_id, order_day AS day, unpaid AS given, 0 AS collected FROM open_receipts WHERE unpaid > 0
    UNION ALL SELECT branch_id, customer_id, order_day, amount, 0 FROM later
    UNION ALL SELECT branch_id, customer_id, paid_day, 0, amount FROM later
  )`;

function fetchCreditDaily(req, start) {
  const f = getBranchFilter(req, 'o');
  return db.all(
    `WITH ${creditMovementsSql(f.clause)}
     SELECT branch_id, day::text AS day, SUM(given) AS given, SUM(collected) AS collected
     FROM movements WHERE day >= ?::date GROUP BY 1, 2`,
    [...f.params, ...f.params, start]
  );
}

/**
 * Customers per month: how many came, how many for the first time ever, and how many
 * had also come the month before. The *_to_date columns stop at `cutoffDay`, so a
 * part-finished month can be compared fairly.
 */
function fetchVisits(req, fromMonth, cutoffDay) {
  const f = getBranchFilter(req, 'o');
  return db.all(
    `WITH visits AS (
       SELECT o.customer_id, DATE_TRUNC('month', o.order_date)::date AS m,
              MIN(EXTRACT(DAY FROM o.order_date))::int AS first_day
       FROM orders o WHERE ${ACTIVE_ORDER} ${f.clause} GROUP BY 1, 2
     ), firsts AS (SELECT customer_id, MIN(m) AS first_month FROM visits GROUP BY 1),
     flagged AS (
       SELECT v.m, v.first_day <= ? AS early, f.first_month = v.m AS is_new, p.customer_id IS NOT NULL AS is_retained
       FROM visits v JOIN firsts f ON f.customer_id = v.customer_id
       LEFT JOIN visits p ON p.customer_id = v.customer_id AND p.m = (v.m - INTERVAL '1 month')::date
       WHERE v.m >= ?::date
     )
     SELECT TO_CHAR(m, 'YYYY-MM') AS month, COUNT(*)::int AS customers,
            COUNT(*) FILTER (WHERE is_new)::int AS new_customers,
            COUNT(*) FILTER (WHERE is_retained)::int AS retained,
            COUNT(*) FILTER (WHERE early)::int AS customers_to_date,
            COUNT(*) FILTER (WHERE early AND is_new)::int AS new_to_date,
            COUNT(*) FILTER (WHERE early AND is_retained)::int AS retained_to_date
     FROM flagged GROUP BY m`,
    [...f.params, cutoffDay, `${fromMonth}-01`]
  );
}

function handle(label, fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.error(`Error building ${label} report:`, err);
      res.status(500).json({ error: `Could not load the ${label} report. Please try again.` });
    }
  };
}

const canView = [requireBranchAccess(), requirePermission('canViewReports')];

/* --------------------------------------------------------------- Overview */

async function canSeeDeposits(req) {
  if (!hasPermission(req.user, 'canManageCash')) return false;
  if (req.user.role === 'admin') return true;
  const row = await db.get(
    'SELECT 1 AS ok FROM branch_features WHERE branch_id = ? AND feature_key = ? AND is_enabled = true',
    [req.user.branchId, 'bank_deposits']
  );
  return Boolean(row);
}

router.get('/summary', ...canView, handle('overview', async (req, res) => {
  const today = getBusinessTodayYmd();
  const month = resolveMonth(req.query.month, today);
  const months = insights.monthsEndingAt(month, TREND_MONTHS);
  const start = `${months[0]}-01`;
  const isCurrent = month === insights.monthOf(today);
  const end = isCurrent ? today : insights.monthEnd(month);
  const cutoffDay = isCurrent ? Number(today.slice(8, 10)) : 31;
  // Stock is compared with the same day last month, or that month's last day if it was shorter.
  const prevMonth = insights.addMonths(month, -1);
  const prevEnd = insights.monthEnd(prevMonth);
  const prevSameDay = `${prevMonth}-${String(cutoffDay).padStart(2, '0')}`;
  const stockDays = [prevSameDay < prevEnd ? prevSameDay : prevEnd, end];
  const o = getBranchFilter(req, 'o');
  const d = getBranchFilter(req, 'd');
  const showDeposits = await canSeeDeposits(req);
  const showExpenses = hasPermission(req.user, 'canManageExpenses');

  const [sales, credit, money, expenses, deposits, visits, stock, overrides, target, branchNames] = await Promise.all([
    db.all(
      `SELECT o.branch_id, o.order_date::date::text AS day, SUM(o.total_amount) AS amount,
              COUNT(DISTINCT (${RECEIPT_KEY}))::int AS receipts
       FROM orders o WHERE ${ACTIVE_ORDER} AND o.order_date::date BETWEEN ?::date AND ?::date ${o.clause}
       GROUP BY 1, 2`,
      [start, end, ...o.params]
    ),
    fetchCreditDaily(req, start),
    fetchMoney(req, start, end),
    showExpenses ? fetchExpenses(req, start, end) : null,
    showDeposits
      ? db.all(
        `SELECT d.branch_id, d.date AS day, SUM(d.amount) AS amount
         FROM bank_deposits d WHERE d.date BETWEEN ? AND ? ${d.clause} GROUP BY 1, 2`,
        [start, end, ...d.params]
      )
      : null,
    fetchVisits(req, insights.addMonths(months[0], -1), cutoffDay),
    fetchStockAt(req, stockDays),
    readExpenseClasses(),
    fetchMonthlyTarget(getEffectiveBranchId(req)),
    getBranchNames(),
  ]);

  res.json(insights.buildSummaryReport({
    today, month, months, sales, credit, money, expenses, deposits, visits, stock, overrides, target, branchNames,
  }));
}));

/** Month by month retention, and who came last month but not this month. */
router.get('/retention', ...canView, handle('customer retention', async (req, res) => {
  const today = getBusinessTodayYmd();
  const month = resolveMonth(req.query.month, today);
  const months = insights.monthsEndingAt(month, TREND_MONTHS);
  const prevMonth = insights.addMonths(month, -1);
  const cutoffDay = month === insights.monthOf(today) ? Number(today.slice(8, 10)) : 31;
  const f = getBranchFilter(req, 'o');
  const [visits, missing] = await Promise.all([
    fetchVisits(req, insights.addMonths(months[0], -1), cutoffDay),
    db.all(
      `WITH history AS (
         SELECT o.customer_id, MAX(o.order_date::date)::text AS last_visit,
                SUM(CASE WHEN TO_CHAR(o.order_date, 'YYYY-MM') = ? THEN o.total_amount ELSE 0 END) AS spent,
                COUNT(DISTINCT CASE WHEN TO_CHAR(o.order_date, 'YYYY-MM') = ? THEN UPPER(TRIM(o.receipt_number)) END)::int AS receipts,
                BOOL_OR(TO_CHAR(o.order_date, 'YYYY-MM') = ?) AS came_back
         FROM orders o WHERE ${ACTIVE_ORDER} AND o.order_date >= ?::date ${f.clause}
         GROUP BY o.customer_id
       )
       SELECT c.id, c.name, c.phone, h.last_visit, h.spent, h.receipts
       FROM history h JOIN customers c ON c.id = h.customer_id
       WHERE h.receipts > 0 AND NOT h.came_back
       ORDER BY h.spent DESC LIMIT 200`,
      [prevMonth, prevMonth, month, `${prevMonth}-01`, ...f.params]
    ),
  ]);
  res.json({
    ...insights.buildRetention({ month, months, visits, cutoffDay }),
    month,
    prev_month: prevMonth,
    is_partial: month === insights.monthOf(today),
    cutoff_day: cutoffDay,
    missing: missing.map((c) => ({ ...c, spent: Number(c.spent) || 0 })),
  });
}));

/* ------------------------------------------------------------------ Items */

router.get('/items', ...canView, handle('items', async (req, res) => {
  const today = getBusinessTodayYmd();
  const { start_date: start, end_date: requestedEnd } = req.query;
  if (!isYmd(start) || !isYmd(requestedEnd)) {
    return res.status(400).json({ error: 'Start date and end date are required' });
  }
  const end = requestedEnd > today ? today : requestedEnd;
  if (start > end) return res.status(400).json({ error: 'The start date must be on or before the end date' });
  const days = insights.daysBetweenInclusive(start, end);
  if (days > MAX_RANGE_DAYS) return res.status(400).json({ error: 'Choose a period of one year or less' });

  const prevEnd = insights.addDays(start, -1);
  const prevStart = insights.addDays(start, -days);
  const f = getBranchFilter(req, 'o');
  const rows = await db.all(
    `SELECT COALESCE(NULLIF(TRIM(o.garment_type), ''), i.name) AS item,
            (COALESCE(o.delivery_type, 'standard') <> 'standard' OR COALESCE(s.name, '') ILIKE 'express%') AS is_express,
            o.order_date::date >= ?::date AS is_current,
            SUM(COALESCE(o.quantity, 1))::int AS pieces, SUM(o.total_amount) AS revenue
     FROM orders o
     LEFT JOIN items i ON i.id = o.item_id
     LEFT JOIN services s ON s.id = o.service_id
     WHERE ${ACTIVE_ORDER} AND o.order_date::date BETWEEN ?::date AND ?::date ${f.clause}
     GROUP BY 1, 2, 3`,
    [start, prevStart, end, ...f.params]
  );
  return res.json(insights.buildItemsReport({ start, end, prevStart, prevEnd, rows }));
}));

/* ------------------------------------------------------------------ Stock */

router.get('/stock', ...canView, handle('stock', async (req, res) => {
  const today = getBusinessTodayYmd();
  const f = getBranchFilter(req, 'o');
  const months = insights.monthsEndingAt(insights.monthOf(today), TREND_MONTHS);
  const trendStart = `${months[0]}-01`;
  // Start on a Monday so the first week on the chart is a full one.
  const flowStart = insights.addDays(insights.weekStart(today), -7 * (FLOW_WEEKS - 1));
  // The current month is measured today; finished months on their last day.
  const measureDays = months.map((m) => (m === insights.monthOf(today) ? today : insights.monthEnd(m)));

  const [receipts, flow, monthEnds, money, allExpenses, overrides, branchNames] = await Promise.all([
    db.all(
      `SELECT o.branch_id, (?::date - MIN(o.order_date::date))::int AS age_days,
              BOOL_AND(o.status = 'ready') AS is_ready,
              SUM(COALESCE(o.quantity, 1))::int AS pieces,
              SUM(o.total_amount) AS value,
              GREATEST(SUM(o.total_amount) - SUM(COALESCE(o.paid_amount, 0)), 0) AS unpaid
       FROM orders o WHERE ${ACTIVE_ORDER} AND o.status <> 'collected' ${f.clause}
       GROUP BY ${RECEIPT_KEY}`,
      [today, ...f.params]
    ),
    db.all(
      `SELECT branch_id, day::text AS day, SUM(intake) AS intake, SUM(collected) AS collected FROM (
         SELECT o.branch_id, o.order_date::date AS day, o.total_amount AS intake, 0 AS collected
         FROM orders o WHERE ${ACTIVE_ORDER} AND o.order_date::date BETWEEN ?::date AND ?::date ${f.clause}
         UNION ALL
         SELECT o.branch_id, COALESCE(o.collected_date, o.order_date)::date, 0, o.total_amount
         FROM orders o WHERE ${ACTIVE_ORDER} AND o.status = 'collected'
           AND COALESCE(o.collected_date, o.order_date)::date BETWEEN ?::date AND ?::date ${f.clause}
       ) x GROUP BY 1, 2`,
      [flowStart, today, ...f.params, flowStart, today, ...f.params]
    ),
    fetchStockAt(req, measureDays),
    fetchMoney(req, trendStart, today),
    fetchExpenses(req, trendStart, today),
    readExpenseClasses(),
    getBranchNames(),
  ]);
  const expenses = allExpenses.filter((e) => insights.expenseClass(e.category, overrides) !== 'exclude');

  res.json(insights.buildStockReport({ today, receipts, flow, money, expenses, monthEnds, branchNames }));
}));

/** Every uncollected receipt, oldest first, for the follow-up list. */
router.get('/stock/receipts', ...canView, handle('uncollected stock', async (req, res) => {
  const today = getBusinessTodayYmd();
  const f = getBranchFilter(req, 'o');
  const rows = await db.all(
    `SELECT MIN(o.id) AS order_id, o.branch_id, TRIM(b.name) AS branch_name,
            MIN(o.receipt_number) AS receipt_number, c.name AS customer_name, c.phone AS customer_phone,
            MIN(o.order_date::date)::text AS order_date,
            (?::date - MIN(o.order_date::date))::int AS age_days,
            CASE WHEN BOOL_AND(o.status = 'ready') THEN 'ready' ELSE 'in_process' END AS stage,
            SUM(COALESCE(o.quantity, 1))::int AS pieces,
            SUM(o.total_amount) AS value,
            GREATEST(SUM(o.total_amount) - SUM(COALESCE(o.paid_amount, 0)), 0) AS unpaid
     FROM orders o
     LEFT JOIN branches b ON b.id = o.branch_id
     LEFT JOIN customers c ON c.id = o.customer_id
     WHERE ${ACTIVE_ORDER} AND o.status <> 'collected' ${f.clause}
     GROUP BY ${RECEIPT_KEY}, b.name, c.name, c.phone
     ORDER BY age_days DESC, unpaid DESC`,
    [today, ...f.params]
  );
  res.json({
    as_of: today,
    receipts: rows.map((r) => ({
      ...r,
      value: Number(r.value) || 0,
      unpaid: Number(r.unpaid) || 0,
      bucket: insights.stockBucket(r.age_days),
    })),
  });
}));

/* ----------------------------------------------------------------- Credit */

router.get('/credit', ...canView, handle('customer credit', async (req, res) => {
  const today = getBusinessTodayYmd();
  const month = resolveMonth(req.query.month, today);
  const months = insights.monthsEndingAt(month, TREND_MONTHS);
  const start = `${months[0]}-01`;
  const isCurrent = month === insights.monthOf(today);
  const cutoffDay = isCurrent ? Number(today.slice(8, 10)) : 31;
  const prevMonth = insights.addMonths(month, -1);
  const f = getBranchFilter(req, 'o');

  const movements = creditMovementsSql(f.clause);
  const movementParams = [...f.params, ...f.params];

  const [daily, open, customers, branchNames] = await Promise.all([
    fetchCreditDaily(req, start),
    db.all(
      `WITH ${movements}
       SELECT branch_id, (?::date - order_day)::int AS age_days, SUM(unpaid) AS unpaid,
              SUM(CASE WHEN all_collected THEN unpaid ELSE 0 END) AS collected_unpaid
       FROM open_receipts WHERE unpaid > 0 GROUP BY 1, 2`,
      [...movementParams, today]
    ),
    db.all(
      `WITH ${movements}, by_customer AS (
         SELECT customer_id,
                SUM(CASE WHEN TO_CHAR(day, 'YYYY-MM') = ? THEN given ELSE 0 END) AS given,
                SUM(CASE WHEN TO_CHAR(day, 'YYYY-MM') = ? THEN given ELSE 0 END) AS given_prev,
                SUM(CASE WHEN TO_CHAR(day, 'YYYY-MM') = ? THEN collected ELSE 0 END) AS collected
         FROM movements WHERE EXTRACT(DAY FROM day) <= ? GROUP BY 1
       ), owed AS (
         SELECT customer_id, SUM(unpaid) AS outstanding, MIN(order_day)::text AS oldest_debt
         FROM open_receipts WHERE unpaid > 0 GROUP BY 1
       )
       SELECT c.id, c.name, c.phone, COALESCE(m.given, 0) AS given, COALESCE(m.given_prev, 0) AS given_prev,
              COALESCE(m.collected, 0) AS collected, COALESCE(w.outstanding, 0) AS outstanding, w.oldest_debt
       FROM customers c
       LEFT JOIN by_customer m ON m.customer_id = c.id
       LEFT JOIN owed w ON w.customer_id = c.id
       WHERE COALESCE(m.given, 0) > 0 OR COALESCE(m.given_prev, 0) > 0 OR COALESCE(w.outstanding, 0) > 0`,
      [...movementParams, month, prevMonth, month, cutoffDay]
    ),
    getBranchNames(),
  ]);

  res.json(insights.buildCreditReport({ today, month, months, daily, open, customers, branchNames }));
}));

/* --------------------------------------------------------------- Expenses */

async function readExpenseClasses() {
  const row = await db.get('SELECT setting_value FROM settings WHERE setting_key = ?', [EXPENSE_CLASSES_KEY]);
  try {
    const parsed = JSON.parse(row?.setting_value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

router.get(
  '/expense-insight',
  ...canView,
  requirePermission('canManageExpenses'),
  handle('expenses', async (req, res) => {
    const today = getBusinessTodayYmd();
    const month = resolveMonth(req.query.month, today);
    const months = insights.monthsEndingAt(month, TREND_MONTHS);
    const start = `${months[0]}-01`;
    const end = month === insights.monthOf(today) ? today : insights.monthEnd(month);
    const f = getBranchFilter(req, 'e');

    // One pass over all history serves both this month's report and the trend chart.
    const [allRows, allMoney, otherItems, overrides, branchNames] = await Promise.all([
      fetchExpenses(req, '0000-01-01', today),
      fetchMoney(req, '2000-01-01', today),
      db.all(
        `SELECT COALESCE(NULLIF(TRIM(REGEXP_REPLACE(LOWER(e.description), '[[:space:]]+', ' ', 'g')), ''), 'no description') AS item,
                COUNT(*)::int AS entries, SUM(e.amount) AS amount
         FROM expenses e
         WHERE e.date BETWEEN ? AND ? AND LOWER(TRIM(COALESCE(e.category, ''))) IN ('other', '')
           ${sqlOperatingExpensesOnly()} ${f.clause}
         GROUP BY 1 ORDER BY 3 DESC LIMIT 30`,
        [`${month}-01`, end, ...f.params]
      ),
      readExpenseClasses(),
      getBranchNames(),
    ]);

    const inRange = (r) => r.day >= start && r.day <= end;
    res.json({
      ...insights.buildExpenseReport({
        today, month, months, rows: allRows.filter(inRange), money: allMoney.filter(inRange), otherItems, overrides, branchNames,
      }),
      history: buildExpenseHistory({ today, rows: allRows, money: allMoney, overrides }),
    });
  })
);

/** Matches insights.categoryKey. */
const CATEGORY_KEY_SQL = "COALESCE(NULLIF(LOWER(TRIM(REGEXP_REPLACE(COALESCE(e.category, ''), '[[:space:]]+', ' ', 'g'))), ''), 'uncategorised')";

/** One page of an expense statement. month=all covers every month; all=1 returns every matching line for Excel. */
router.get(
  '/expense-insight/statement',
  ...canView,
  requirePermission('canManageExpenses'),
  handle('expense statement', async (req, res) => {
    const today = getBusinessTodayYmd();
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    if (!category || category.length > 120) return res.status(400).json({ error: 'Choose an expense' });
    const allMonths = req.query.month === 'all';
    const month = allMonths ? null : resolveMonth(req.query.month, today);
    const end = allMonths || month === insights.monthOf(today) ? today : insights.monthEnd(month);
    const f = getBranchFilter(req, 'e');
    const [rows, branchNames] = await Promise.all([
      db.all(
        `SELECT e.id, e.date, e.category, e.amount, e.description, e.payment_source, e.created_by, e.receipt_number,
                e.deposit_reference_number, e.branch_id, a.name AS account_name,
                (SELECT emp.full_name FROM salary_advances sa JOIN employees emp ON emp.id = sa.employee_id
                 WHERE sa.source_expense_id = e.id LIMIT 1) AS employee_name,
                EXISTS (SELECT 1 FROM daily_cash_summaries d
                        WHERE d.branch_id = e.branch_id AND d.date = e.date::date AND d.is_reconciled) AS is_reconciled
         FROM expenses e
         LEFT JOIN bank_accounts a ON a.id = e.bank_account_id
         WHERE e.date <= ? ${allMonths ? '' : 'AND e.date >= ?'} AND ${CATEGORY_KEY_SQL} = ?
           ${sqlOperatingExpensesOnly()} ${f.clause}
         ORDER BY e.date, e.created_at, e.id`,
        [end, ...(allMonths ? [] : [`${month}-01`]), insights.categoryKey(category), ...f.params]
      ),
      getBranchNames(),
    ]);
    const statement = buildExpenseStatement({ today, month, category, rows, branchNames });
    return res.json(pageExpenseStatement(statement, {
      branch: typeof req.query.branch === 'string' ? req.query.branch : '',
      q: typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '',
      reconciledOnly: req.query.reconciled === '1',
      offset: req.query.offset,
      limit: req.query.limit,
      all: req.query.all === '1',
    }));
  })
);

/** Save how one category should be treated during cost containment (admin, all branches). */
router.put(
  '/expense-insight/class',
  requireRole('admin'),
  handle('expenses', async (req, res) => {
    const { category, class: cls } = req.body || {};
    if (typeof category !== 'string' || !category.trim() || category.length > 120) {
      return res.status(400).json({ error: 'A category is required' });
    }
    if (!insights.EXPENSE_CLASSES.includes(cls)) {
      return res.status(400).json({ error: `Choose one of: ${insights.EXPENSE_CLASSES.join(', ')}` });
    }
    const classes = { ...(await readExpenseClasses()), [insights.categoryKey(category)]: cls };
    const value = JSON.stringify(classes);
    const existing = await db.get('SELECT id FROM settings WHERE setting_key = ?', [EXPENSE_CLASSES_KEY]);
    if (existing) {
      await db.run(
        'UPDATE settings SET setting_value = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_key = ?',
        [value, EXPENSE_CLASSES_KEY]
      );
    } else {
      await db.run('INSERT INTO settings (setting_key, setting_value, description) VALUES (?, ?, ?)', [
        EXPENSE_CLASSES_KEY,
        value,
        'How each expense category is treated in the cost containment report',
      ]);
    }
    return res.json({ success: true, category: insights.categoryKey(category), class: cls });
  })
);

/* ---------------------------------------------------------------- Banking */

router.get(
  '/banking',
  ...canView,
  requirePermission('canManageCash'),
  requireBranchFeature('bank_deposits'),
  handle('banking', async (req, res) => {
    const today = getBusinessTodayYmd();
    const { start_date: start, end_date: requestedEnd } = req.query;
    if (!isYmd(start) || !isYmd(requestedEnd)) {
      return res.status(400).json({ error: 'Start date and end date are required' });
    }
    // Days that have not happened yet would pull the daily average down.
    const end = requestedEnd > today ? today : requestedEnd;
    if (start > end) return res.status(400).json({ error: 'The start date must be on or before the end date' });
    const days = insights.daysBetweenInclusive(start, end);
    if (days > MAX_RANGE_DAYS) return res.status(400).json({ error: 'Choose a period of one year or less' });

    const prevEnd = insights.addDays(start, -1);
    const prevStart = insights.addDays(start, -days);
    const f = getBranchFilter(req, 'd');
    const [deposits, money, cashExpenses, branchNames] = await Promise.all([
      db.all(
        `SELECT d.branch_id, d.date AS day, SUM(d.amount) AS amount, COUNT(*)::int AS entries
         FROM bank_deposits d WHERE d.date BETWEEN ? AND ? ${f.clause} GROUP BY 1, 2`,
        [prevStart, end, ...f.params]
      ),
      fetchMoney(req, prevStart, end),
      fetchExpenses(req, prevStart, end, { cashOnly: true }),
      getBranchNames(),
    ]);

    return res.json(
      insights.buildBankingReport({ start, end, prevStart, prevEnd, deposits, money, cashExpenses, branchNames })
    );
  })
);

/* ------------------------------------------------------------ Performance */

/** Manager scorecard and records. Always covers every branch, whichever one is selected. */
router.get('/performance', requireRole('admin'), handle('performance', async (req, res) => {
  const allBranches = { user: { role: 'admin' }, effectiveBranchId: null };
  const today = getBusinessTodayYmd();
  const month = resolveMonth(req.query.month, today);
  const months = insights.monthsEndingAt(month, RECORD_MONTHS);
  const isCurrent = month === insights.monthOf(today);
  const from = `${months[0]}-01`;
  const start = `${month}-01`;
  const end = isCurrent ? today : insights.monthEnd(month);
  const prevMonth = insights.addMonths(month, -1);
  const prevEnd = insights.monthEnd(prevMonth);
  const beforeMonth = insights.addMonths(month, -2);
  const cutoffDay = isCurrent ? Number(today.slice(8, 10)) : 31;

  const [
    deposits, firstDeposits, sales, stock, retention, bankLike, unpaidCollected, managers, doubleDeposits, money, cashExpenses, branchNames,
  ] = await Promise.all([
    db.all(
      'SELECT d.branch_id, d.date AS day, SUM(d.amount) AS amount FROM bank_deposits d WHERE d.date BETWEEN ? AND ? GROUP BY 1, 2',
      [from, end]
    ),
    db.all('SELECT d.branch_id, MIN(d.date) AS day FROM bank_deposits d WHERE d.amount > 0 GROUP BY 1'),
    db.all(
      `SELECT o.branch_id, o.order_date::date::text AS day, SUM(o.total_amount) AS amount
       FROM orders o WHERE ${ACTIVE_ORDER} AND o.order_date::date BETWEEN ?::date AND ?::date GROUP BY 1, 2`,
      [from, end]
    ),
    db.all(
      `SELECT o.branch_id,
              SUM(CASE WHEN o.status <> 'collected' OR COALESCE(o.collected_date, o.order_date)::date > ?::date
                       THEN o.total_amount ELSE 0 END) AS value,
              SUM(CASE WHEN o.order_date::date <= ?::date
                        AND (o.status <> 'collected' OR COALESCE(o.collected_date, o.order_date)::date > ?::date)
                       THEN o.total_amount ELSE 0 END) AS prev_value
       FROM orders o WHERE ${ACTIVE_ORDER} AND o.order_date::date <= ?::date GROUP BY 1`,
      [end, prevEnd, prevEnd, end]
    ),
    // Customers are matched within the branch: coming back means coming back to the same manager.
    db.all(
      `WITH visits AS (
         SELECT o.branch_id, o.customer_id, TO_CHAR(o.order_date, 'YYYY-MM') AS m, MIN(EXTRACT(DAY FROM o.order_date))::int AS first_day
         FROM orders o WHERE ${ACTIVE_ORDER} AND o.order_date::date BETWEEN ?::date AND ?::date GROUP BY 1, 2, 3
       ), pairs AS (
         SELECT b.branch_id, b.m AS base_month, (n.customer_id IS NOT NULL AND n.first_day <= ?) AS came_back
         FROM visits b LEFT JOIN visits n ON n.branch_id = b.branch_id AND n.customer_id = b.customer_id
           AND n.m = CASE WHEN b.m = ? THEN ? ELSE ? END
         WHERE b.m IN (?, ?)
       )
       SELECT branch_id,
              COUNT(*) FILTER (WHERE base_month = ?)::int AS base,
              COUNT(*) FILTER (WHERE base_month = ? AND came_back)::int AS retained,
              COUNT(*) FILTER (WHERE base_month = ?)::int AS prev_base,
              COUNT(*) FILTER (WHERE base_month = ? AND came_back)::int AS prev_retained
       FROM pairs GROUP BY 1`,
      [
        `${beforeMonth}-01`, end, cutoffDay, prevMonth, month, prevMonth, prevMonth, beforeMonth,
        prevMonth, prevMonth, beforeMonth, beforeMonth,
      ]
    ),
    db.all(
      `SELECT e.branch_id, SUM(e.amount) AS amount FROM expenses e
       WHERE e.date BETWEEN ? AND ? ${sqlOperatingExpensesOnly()}
         AND COALESCE(e.payment_source, 'cash') = 'cash'
         AND e.description ~* '\\mbank\\M' AND e.description !~* '(charge|fee|statement|loan)'
       GROUP BY 1`,
      [start, end]
    ),
    db.all(
      `SELECT o.branch_id, SUM(GREATEST(o.total_amount - COALESCE(o.paid_amount, 0), 0)) AS amount
       FROM orders o WHERE ${ACTIVE_ORDER} AND o.status = 'collected'
         AND COALESCE(o.collected_date, o.order_date)::date BETWEEN ?::date AND ?::date GROUP BY 1`,
      [start, end]
    ),
    db.all(
      `SELECT u.branch_id, STRING_AGG(COALESCE(NULLIF(TRIM(u.full_name), ''), u.username), ', ' ORDER BY u.id) AS names
       FROM users u WHERE u.role = 'manager' AND u.is_active = TRUE AND u.branch_id IS NOT NULL GROUP BY 1`
    ),
    // The same amount for the same day saved again within two minutes is most likely a double tap.
    db.all(
      `SELECT d.branch_id, SUBSTR(d.date, 1, 7) AS month, SUM(d.amount) AS amount
       FROM bank_deposits d
       WHERE d.date BETWEEN ? AND ? AND EXISTS (
         SELECT 1 FROM bank_deposits x
         WHERE x.branch_id = d.branch_id AND x.date = d.date AND x.amount = d.amount AND x.id < d.id
           AND d.created_at - x.created_at < INTERVAL '2 minutes')
       GROUP BY 1, 2`,
      [`${prevMonth}-01`, end]
    ),
    fetchMoney(allBranches, from, end),
    fetchExpenses(allBranches, `${prevMonth}-01`, end, { cashOnly: true }),
    getBranchNames(),
  ]);

  res.json(buildPerformanceReport({
    today, month, months, deposits, money, sales, cashExpenses, retention, stock, firstDeposits, bankLike, unpaidCollected, doubleDeposits, managers, branchNames,
  }));
}));

module.exports = router;
