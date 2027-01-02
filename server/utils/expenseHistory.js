/**
 * Expense history for the trend chart and the statement of one expense.
 * Categories are matched the same way as in the monthly expenses report.
 */
const { addMonths, categoryKey, expenseClass, monthOf } = require('./reportInsights');

const num = (v) => Number(v) || 0;
const round = (v) => Math.round(num(v));
const dayOf = (ymd) => Number(String(ymd).slice(8, 10));
const categoryName = (category) => String(category || '').trim().replace(/\s+/g, ' ') || 'Uncategorised';

/** Every month from the first expense to today, with each category's total. */
function buildExpenseHistory({ today, rows, money = [], overrides = {} }) {
  const current = monthOf(today);
  const cutoffDay = dayOf(today);
  const first = rows.reduce((min, r) => (monthOf(r.day) < min ? monthOf(r.day) : min), current);
  const months = [];
  if (rows.length) {
    for (let m = first; m <= current; m = addMonths(m, 1)) months.push(m);
  }
  const index = new Map(months.map((m, i) => [m, i]));
  const blank = () => months.map(() => 0);
  const total = { amount: blank(), to_date: blank() };
  const revenue = { amount: blank(), to_date: blank() };
  const categories = new Map();

  const add = (series, i, day, amount) => {
    series.amount[i] += amount;
    if (dayOf(day) <= cutoffDay) series.to_date[i] += amount;
  };

  for (const r of rows) {
    const i = index.get(monthOf(r.day));
    if (i == null) continue;
    const key = categoryKey(r.category);
    if (!categories.has(key)) {
      categories.set(key, {
        key,
        category: categoryName(r.category),
        excluded: expenseClass(r.category, overrides) === 'exclude',
        amount: blank(),
        to_date: blank(),
        entries: 0,
      });
    }
    const c = categories.get(key);
    const amount = num(r.amount);
    add(c, i, r.day, amount);
    c.entries += num(r.entries);
    if (!c.excluded) add(total, i, r.day, amount);
  }
  for (const r of money) {
    const i = index.get(monthOf(r.day));
    if (i != null) add(revenue, i, r.day, num(r.amount));
  }

  const finish = (s) => ({ ...s, amount: s.amount.map(round), to_date: s.to_date.map(round) });
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  return {
    as_of: today,
    cutoff_day: cutoffDay,
    months,
    total: finish(total),
    revenue: finish(revenue),
    categories: [...categories.values()]
      .map((c) => ({ ...finish(c), total: round(sum(c.amount)) }))
      .sort((a, b) => b.total - a.total),
  };
}

/** One expense's entries, in the date order they were read. */
function buildExpenseStatement({ today, month, category, rows, branchNames }) {
  const entries = rows.map((r) => {
    const source = r.payment_source || 'cash';
    return {
      id: r.id,
      date: String(r.date).slice(0, 10),
      category: categoryName(r.category),
      branch_id: r.branch_id ?? null,
      branch_name: r.branch_id == null
        ? (source === 'bank' ? 'Company-wide' : 'No branch recorded')
        : branchNames[String(r.branch_id)] || `Branch ${r.branch_id}`,
      description: String(r.description || '').trim().replace(/\s+/g, ' '),
      employee: r.employee_name || null,
      payment_source: source,
      account_name: r.account_name || null,
      reference: r.receipt_number || r.deposit_reference_number || null,
      recorded_by: r.created_by || null,
      reconciled: r.is_reconciled === true || r.is_reconciled === 1,
      amount: num(r.amount),
    };
  });
  return {
    as_of: today,
    month,
    category: category ? categoryKey(category) : null,
    entries,
  };
}

const branchKey = (id) => (id == null ? 'none' : String(id));
const describe = (e) => [e.employee, e.description].filter(Boolean).join(' · ');

/**
 * Filters a statement, adds running totals, and returns one page.
 * Newest month first; days inside a month stay in date order.
 * `all` returns every matching line, for the Excel export.
 */
function pageExpenseStatement(statement, { branch = '', q = '', reconciledOnly = false, offset = 0, limit = 10, all = false } = {}) {
  const branches = new Map();
  for (const e of statement.entries) {
    const key = branchKey(e.branch_id);
    const b = branches.get(key) || { key, branch_id: e.branch_id, name: e.branch_name, amount: 0, entries: 0 };
    b.amount += e.amount;
    b.entries += 1;
    branches.set(key, b);
  }

  const needle = String(q || '').trim().toLowerCase();
  const running = new Map();
  const matched = statement.entries
    .filter((e) => (!branch || branchKey(e.branch_id) === branch)
      && (!reconciledOnly || e.reconciled)
      && (!needle || [describe(e), e.branch_name, e.recorded_by, e.reference].some((v) => String(v || '').toLowerCase().includes(needle))))
    .map((e) => {
      const month = e.date.slice(0, 7);
      running.set(month, (running.get(month) || 0) + e.amount);
      return { ...e, month, running_total: running.get(month) };
    });
  matched.sort((a, b) => b.month.localeCompare(a.month));

  const monthTotals = {};
  for (const e of matched) monthTotals[e.month] = e.running_total;
  const start = Math.max(0, Number(offset) || 0);
  const size = all ? matched.length : Math.min(50, Math.max(1, Number(limit) || 10));
  const entries = all ? matched : matched.slice(start, start + size);
  const amount = matched.reduce((s, e) => s + e.amount, 0);
  const open = matched.filter((e) => !e.reconciled && e.branch_id != null);

  return {
    as_of: statement.as_of,
    month: statement.month,
    category: statement.category,
    entries,
    total_entries: matched.length,
    amount,
    days: new Set(matched.map((e) => e.date)).size,
    unreconciled_count: open.length,
    unreconciled_amount: open.reduce((s, e) => s + e.amount, 0),
    month_totals: monthTotals,
    branches: [...branches.values()].sort((a, b) => b.amount - a.amount),
    has_more: !all && start + entries.length < matched.length,
  };
}

module.exports = { buildExpenseHistory, buildExpenseStatement, pageExpenseStatement };
