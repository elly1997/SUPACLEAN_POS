/**
 * Calculations behind the Stock, Credit, Expenses and Banking report sections.
 * Pure functions only (no database access) so the business rules can be unit tested.
 *
 * Dates are 'YYYY-MM-DD' strings and months are 'YYYY-MM' strings throughout, so they
 * compare correctly as plain text and never shift with the server time zone.
 */

const DAY_MS = 86400000;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round = (v) => Math.round(num(v));
const pct = (part, whole) => (num(whole) > 0 ? Math.round((num(part) / num(whole)) * 1000) / 10 : null);
/** % change, or null when there is nothing to compare against. */
const changePct = (current, previous) =>
  num(previous) > 0 ? Math.round(((num(current) - num(previous)) / num(previous)) * 1000) / 10 : null;

const monthOf = (ymd) => String(ymd).slice(0, 7);
const dayOf = (ymd) => Number(String(ymd).slice(8, 10));

function addDays(ymd, days) {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}
/** The Monday of the week a day falls in. */
function weekStart(ymd) {
  return addDays(ymd, -((new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7));
}
function daysBetweenInclusive(start, end) {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
}
function addMonths(month, delta) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}
function monthEnd(month) {
  return addDays(`${addMonths(month, 1)}-01`, -1);
}
/** The `count` months ending with `month`, oldest first. */
function monthsEndingAt(month, count) {
  return Array.from({ length: count }, (_, i) => addMonths(month, i - count + 1));
}

const branchKey = (id) => (id == null ? 'none' : String(id));

/** Returns a getter that creates one accumulator per branch on first use. */
function branchAccumulator(branchNames, create, noBranchName = 'No branch recorded') {
  const map = new Map();
  const get = (id) => {
    const key = branchKey(id);
    if (!map.has(key)) {
      map.set(key, {
        branch_id: id ?? null,
        branch_name: id == null ? noBranchName : branchNames[key] || `Branch ${id}`,
        ...create(),
      });
    }
    return map.get(key);
  };
  return { get, values: () => [...map.values()] };
}

/* ------------------------------------------------------------------ Stock */

const STOCK_BUCKETS = [
  { key: 'd0_7', label: '0–7 days', max: 7 },
  { key: 'd8_14', label: '8–14 days', max: 14 },
  { key: 'd15_30', label: '15–30 days', max: 30 },
  { key: 'd31_60', label: '31–60 days', max: 60 },
  { key: 'd61_90', label: '61–90 days', max: 90 },
  { key: 'd90_plus', label: 'Over 90 days', max: Infinity },
];
const AGED_BUCKETS = new Set(['d31_60', 'd61_90', 'd90_plus']);

const stockBucket = (ageDays) => STOCK_BUCKETS.find((b) => num(ageDays) <= b.max).key;

/** Thresholds are shown to the user on the Stock report; keep the text there in step. */
function stockHealth({ agedSharePct, cashDays }) {
  if (num(agedSharePct) >= 50 || num(cashDays) >= 30) return 'critical';
  if (num(agedSharePct) >= 25 || num(cashDays) >= 14) return 'watch';
  return 'healthy';
}

function buildStockReport({ today, receipts, flow, money, expenses, monthEnds, branchNames }) {
  const emptyBuckets = () =>
    Object.fromEntries(STOCK_BUCKETS.map((b) => [b.key, { receipts: 0, value: 0, unpaid: 0 }]));
  const create = () => ({
    receipts: 0,
    ready_receipts: 0,
    pieces: 0,
    value: 0,
    unpaid: 0,
    aged_value: 0,
    buckets: emptyBuckets(),
    money_30d: 0,
    intake_30d: 0,
    collected_30d: 0,
  });
  const branches = branchAccumulator(branchNames, create);
  const total = create();

  for (const r of receipts) {
    const bucket = stockBucket(r.age_days);
    for (const acc of [branches.get(r.branch_id), total]) {
      acc.receipts += 1;
      if (r.is_ready) acc.ready_receipts += 1;
      acc.pieces += num(r.pieces);
      acc.value += num(r.value);
      acc.unpaid += num(r.unpaid);
      if (AGED_BUCKETS.has(bucket)) acc.aged_value += num(r.value);
      acc.buckets[bucket].receipts += 1;
      acc.buckets[bucket].value += num(r.value);
      acc.buckets[bucket].unpaid += num(r.unpaid);
    }
  }

  const from30 = addDays(today, -29);
  for (const m of money) {
    if (m.day < from30 || m.day > today) continue;
    branches.get(m.branch_id).money_30d += num(m.amount);
    total.money_30d += num(m.amount);
  }

  const weeks = new Map();
  for (const f of flow) {
    const week = weekStart(f.day);
    const w = weeks.get(week) || { week, intake: 0, collected: 0 };
    w.intake += num(f.intake);
    w.collected += num(f.collected);
    weeks.set(week, w);
    if (f.day >= from30 && f.day <= today) {
      for (const acc of [branches.get(f.branch_id), total]) {
        acc.intake_30d += num(f.intake);
        acc.collected_30d += num(f.collected);
      }
    }
  }

  const finish = (acc) => {
    const dailyMoney = acc.money_30d / 30;
    const agedSharePct = pct(acc.aged_value, acc.value);
    const cashDays = dailyMoney > 0 ? Math.round((acc.unpaid / dailyMoney) * 10) / 10 : null;
    return {
      ...acc,
      aged_share_pct: agedSharePct,
      cash_days: cashDays,
      clearance_pct: pct(acc.collected_30d, acc.intake_30d),
      health: acc.receipts > 0 ? stockHealth({ agedSharePct, cashDays }) : 'healthy',
    };
  };

  const byMonth = (rows) => {
    const map = new Map();
    for (const r of rows) map.set(monthOf(r.day), (map.get(monthOf(r.day)) || 0) + num(r.amount));
    return map;
  };
  const moneyByMonth = byMonth(money);
  const expensesByMonth = byMonth(expenses);

  return {
    as_of: today,
    buckets: STOCK_BUCKETS.map(({ key, label }) => ({ key, label })),
    totals: finish(total),
    branches: branches
      .values()
      .filter((b) => b.receipts > 0 || b.intake_30d > 0)
      .map(finish)
      .sort((a, b) => b.value - a.value),
    weekly_flow: [...weeks.values()].sort((a, b) => (a.week < b.week ? -1 : 1)),
    monthly: monthEnds.map((m) => ({
      month: monthOf(m.day),
      stock_value: round(m.value),
      stock_receipts: num(m.receipts),
      money_received: round(moneyByMonth.get(monthOf(m.day))),
      expenses: round(expensesByMonth.get(monthOf(m.day))),
    })),
  };
}

/* ----------------------------------------------------------------- Credit */

const DEBT_BUCKETS = [
  { key: 'd0_30', label: '0–30 days', max: 30 },
  { key: 'd31_60', label: '31–60 days', max: 60 },
  { key: 'd61_90', label: '61–90 days', max: 90 },
  { key: 'd90_plus', label: 'Over 90 days', max: Infinity },
];
const debtBucket = (ageDays) => DEBT_BUCKETS.find((b) => num(ageDays) <= b.max).key;

/** How a customer's credit buying moved between the two compared periods. */
function creditSegment({ given, given_prev: prev, outstanding }) {
  if (num(given) > 0 && num(prev) <= 0) return 'new';
  if (num(given) > num(prev)) return 'rising';
  if (num(given) < num(prev)) return 'falling';
  if (num(given) > 0) return 'steady';
  return num(outstanding) > 0 ? 'inactive_debt' : null;
}

function buildCreditReport({ today, month, months, daily, open, customers, branchNames, perSegment = 100 }) {
  const isCurrentMonth = month === monthOf(today);
  // A part-finished month is compared with the same days of the month before.
  const cutoffDay = isCurrentMonth ? dayOf(today) : 31;
  const prevMonth = addMonths(month, -1);

  const monthly = new Map(months.map((m) => [m, { month: m, given: 0, collected: 0 }]));
  const laterNet = new Map(); // given - collected per month, for rolling the balance back
  const create = () => ({
    given: 0,
    collected: 0,
    given_prev: 0,
    collected_prev: 0,
    outstanding: 0,
    collected_unpaid: 0,
    aging: Object.fromEntries(DEBT_BUCKETS.map((b) => [b.key, 0])),
    by_month: Object.fromEntries(months.map((m) => [m, { given: 0, collected: 0 }])),
  });
  const branches = branchAccumulator(branchNames, create);
  const total = create();

  for (const d of daily) {
    const m = monthOf(d.day);
    laterNet.set(m, (laterNet.get(m) || 0) + num(d.given) - num(d.collected));
    const row = monthly.get(m);
    if (row) {
      row.given += num(d.given);
      row.collected += num(d.collected);
    }
    for (const acc of [branches.get(d.branch_id), total]) {
      if (acc.by_month[m]) {
        acc.by_month[m].given += num(d.given);
        acc.by_month[m].collected += num(d.collected);
      }
      if (dayOf(d.day) > cutoffDay) continue;
      if (m === month) {
        acc.given += num(d.given);
        acc.collected += num(d.collected);
      } else if (m === prevMonth) {
        acc.given_prev += num(d.given);
        acc.collected_prev += num(d.collected);
      }
    }
  }

  for (const o of open) {
    const bucket = debtBucket(o.age_days);
    for (const acc of [branches.get(o.branch_id), total]) {
      acc.outstanding += num(o.unpaid);
      acc.collected_unpaid += num(o.collected_unpaid);
      acc.aging[bucket] += num(o.unpaid);
    }
  }

  const finish = (acc) => ({
    ...acc,
    given_change_pct: changePct(acc.given, acc.given_prev),
    collected_change_pct: changePct(acc.collected, acc.collected_prev),
    collection_rate_pct: pct(acc.collected, acc.given),
  });

  // Balance at a month's end = balance now, less everything that changed it afterwards.
  const monthlyRows = months.map((m) => {
    let balance = total.outstanding;
    for (const [other, net] of laterNet) if (other > m) balance -= net;
    const row = monthly.get(m);
    return {
      month: m,
      given: round(row.given),
      collected: round(row.collected),
      collection_rate_pct: pct(row.collected, row.given),
      balance: Math.max(0, round(balance)),
    };
  });

  const segments = {};
  for (const c of customers) {
    const segment = creditSegment(c);
    if (!segment) continue;
    const s = segments[segment] || (segments[segment] = { count: 0, given: 0, given_prev: 0, outstanding: 0, customers: [] });
    s.count += 1;
    s.given += num(c.given);
    s.given_prev += num(c.given_prev);
    s.outstanding += num(c.outstanding);
    s.customers.push({
      ...c,
      given: num(c.given),
      given_prev: num(c.given_prev),
      collected: num(c.collected),
      outstanding: num(c.outstanding),
      change: num(c.given) - num(c.given_prev),
    });
  }
  for (const [key, s] of Object.entries(segments)) {
    s.customers.sort(
      key === 'inactive_debt' || key === 'steady'
        ? (a, b) => b.outstanding - a.outstanding
        : (a, b) => Math.abs(b.change) - Math.abs(a.change)
    );
    s.customers = s.customers.slice(0, perSegment);
  }

  return {
    as_of: today,
    month,
    prev_month: prevMonth,
    is_partial: isCurrentMonth,
    cutoff_day: isCurrentMonth ? cutoffDay : null,
    months,
    debt_buckets: DEBT_BUCKETS.map(({ key, label }) => ({ key, label })),
    totals: finish(total),
    monthly: monthlyRows,
    branches: branches
      .values()
      .filter((b) => b.outstanding > 0 || b.given > 0 || b.collected > 0 || b.given_prev > 0)
      .map(finish)
      .sort((a, b) => b.outstanding - a.outstanding),
    segments,
  };
}

/* --------------------------------------------------------------- Expenses */

/**
 * What to do with a category when containing costs. Admin choices saved in settings
 * override these starting points.
 *   protect  – needed to operate
 *   reduce   – needed, but the amount can be managed down
 *   pause    – can stop without affecting service
 *   exclude  – not a running cost (money moved, not spent)
 */
const EXPENSE_CLASSES = ['protect', 'reduce', 'pause', 'exclude'];
const DEFAULT_EXPENSE_CLASSES = {
  'salary advance': 'protect',
  salaries: 'protect',
  overtime: 'reduce',
  electricity: 'protect',
  'water bill': 'protect',
  'rent olasiti': 'protect',
  rent: 'protect',
  security: 'protect',
  hangers: 'protect',
  softener: 'protect',
  detergent: 'protect',
  'packaging materials': 'protect',
  'customer refund': 'protect',
  'office renovations': 'pause',
  'director drawing': 'pause',
  'school fees': 'pause',
  carwash: 'pause',
  // Entries carry customer names and receipt numbers: customer money paid to the Lipa number.
  'lipa namba': 'exclude',
};
const categoryKey = (category) => String(category || '').trim().replace(/\s+/g, ' ').toLowerCase() || 'uncategorised';

function expenseClass(category, overrides = {}) {
  const key = categoryKey(category);
  if (EXPENSE_CLASSES.includes(overrides[key])) return overrides[key];
  return DEFAULT_EXPENSE_CLASSES[key] || 'reduce';
}

/** Rises smaller than this are noise, not a cost getting out of hand. */
const MIN_EXPENSE_RISE = 30000;

function expenseTrend(amount, baseline) {
  const rise = num(amount) - num(baseline);
  if (num(baseline) <= 0) return num(amount) >= MIN_EXPENSE_RISE ? 'new' : 'steady';
  if (rise >= MIN_EXPENSE_RISE && num(amount) > num(baseline) * 1.2) return 'over';
  if (-rise >= MIN_EXPENSE_RISE && num(amount) < num(baseline) * 0.8) return 'down';
  return 'steady';
}

function buildExpenseReport({ today, month, months, rows, money, otherItems, overrides, branchNames }) {
  const isCurrentMonth = month === monthOf(today);
  const cutoffDay = isCurrentMonth ? dayOf(today) : 31;
  // Only months that have expenses count towards "normal", so a new branch is not
  // measured against months before it opened.
  const monthsWithData = new Set(rows.map((r) => monthOf(r.day)));
  const baselineMonths = [3, 2, 1].map((n) => addMonths(month, -n)).filter((m) => monthsWithData.has(m));
  const perBaselineMonth = (v) => (baselineMonths.length ? v / baselineMonths.length : 0);

  const categories = new Map();
  const branches = branchAccumulator(branchNames, () => ({ amount: 0, baseline: 0, revenue: 0, top: new Map() }), 'Company-wide');
  const monthly = new Map(months.map((m) => [m, { month: m, expenses: 0, revenue: 0 }]));
  const totals = { amount: 0, baseline: 0, revenue: 0, revenue_baseline: 0, excluded: 0 };

  for (const r of rows) {
    const key = categoryKey(r.category);
    const m = monthOf(r.day);
    const amount = num(r.amount);
    const cls = expenseClass(r.category, overrides);
    const inWindow = dayOf(r.day) <= cutoffDay;
    const isBaseline = baselineMonths.includes(m);

    if (!categories.has(key)) {
      categories.set(key, {
        key,
        category: String(r.category || '').trim() || 'Uncategorised',
        class: cls,
        amount: 0,
        entries: 0,
        baseline: 0,
        typical_month: 0,
        by_month: Object.fromEntries(months.map((x) => [x, 0])),
      });
    }
    const c = categories.get(key);
    if (c.by_month[m] != null) c.by_month[m] += amount;
    if (isBaseline) c.typical_month += amount;
    if (inWindow && m === month) {
      c.amount += amount;
      c.entries += num(r.entries);
    }
    if (inWindow && isBaseline) c.baseline += amount;

    if (cls === 'exclude') {
      if (inWindow && m === month) totals.excluded += amount;
      continue;
    }
    if (monthly.has(m)) monthly.get(m).expenses += amount;
    if (!inWindow) continue;
    const b = branches.get(r.branch_id);
    if (m === month) {
      totals.amount += amount;
      b.amount += amount;
      b.top.set(c.category, (b.top.get(c.category) || 0) + amount);
    } else if (isBaseline) {
      totals.baseline += amount;
      b.baseline += amount;
    }
  }

  for (const r of money) {
    const m = monthOf(r.day);
    if (monthly.has(m)) monthly.get(m).revenue += num(r.amount);
    if (dayOf(r.day) > cutoffDay) continue;
    if (m === month) {
      totals.revenue += num(r.amount);
      branches.get(r.branch_id).revenue += num(r.amount);
    } else if (baselineMonths.includes(m)) {
      totals.revenue_baseline += num(r.amount);
    }
  }

  const baselineTotal = perBaselineMonth(totals.baseline);
  const revenueBaseline = perBaselineMonth(totals.revenue_baseline);

  const categoryRows = [...categories.values()]
    .map((c) => {
      const baseline = perBaselineMonth(c.baseline);
      return {
        ...c,
        baseline: round(baseline),
        typical_month: round(perBaselineMonth(c.typical_month)),
        change: round(c.amount - baseline),
        change_pct: changePct(c.amount, baseline),
        share_pct: c.class === 'exclude' ? null : pct(c.amount, totals.amount),
        trend: baselineMonths.length ? expenseTrend(c.amount, baseline) : 'steady',
      };
    })
    .filter((c) => c.amount > 0 || c.typical_month > 0)
    .sort((a, b) => b.amount - a.amount);

  return {
    as_of: today,
    month,
    is_partial: isCurrentMonth,
    cutoff_day: isCurrentMonth ? cutoffDay : null,
    baseline_months: baselineMonths,
    months,
    min_rise: MIN_EXPENSE_RISE,
    totals: {
      amount: round(totals.amount),
      baseline: round(baselineTotal),
      change_pct: changePct(totals.amount, baselineTotal),
      revenue: round(totals.revenue),
      revenue_change_pct: changePct(totals.revenue, revenueBaseline),
      ratio_pct: pct(totals.amount, totals.revenue),
      ratio_baseline_pct: pct(baselineTotal, revenueBaseline),
      excluded: round(totals.excluded),
    },
    monthly: months.map((m) => {
      const row = monthly.get(m);
      return {
        month: m,
        expenses: round(row.expenses),
        revenue: round(row.revenue),
        ratio_pct: pct(row.expenses, row.revenue),
      };
    }),
    categories: categoryRows,
    branches: branches
      .values()
      .map(({ top, ...b }) => {
        const baseline = perBaselineMonth(b.baseline);
        const [topCategory] = [...top.entries()].sort((x, y) => y[1] - x[1]);
        return {
          ...b,
          baseline: round(baseline),
          change_pct: changePct(b.amount, baseline),
          ratio_pct: pct(b.amount, b.revenue),
          top_category: topCategory ? topCategory[0] : null,
          top_category_amount: topCategory ? round(topCategory[1]) : 0,
        };
      })
      .filter((b) => b.amount > 0 || b.baseline > 0 || b.revenue > 0)
      .sort((a, b) => b.amount - a.amount),
    other_items: otherItems.map((o) => ({ ...o, amount: num(o.amount), entries: num(o.entries) })),
  };
}

/* ---------------------------------------------------------------- Banking */

function buildBankingReport({ start, end, prevStart, prevEnd, deposits, money, cashExpenses, branchNames }) {
  const days = daysBetweenInclusive(start, end);
  const create = () => ({
    deposits: 0,
    deposit_count: 0,
    deposit_days: new Set(),
    mobile: 0,
    cash: 0,
    bank_transfer: 0,
    cash_expenses: 0,
  });
  const branches = branchAccumulator(branchNames, create);
  const current = create();
  const previous = create();
  const series = new Map(
    Array.from({ length: days }, (_, i) => {
      const day = addDays(start, i);
      return [day, { day, deposits: 0, mobile: 0, cash: 0 }];
    })
  );

  /** Adds a row to the right period; returns false for rows outside both. */
  const apply = (row, add) => {
    if (row.day >= start && row.day <= end) {
      add(current);
      add(branches.get(row.branch_id));
      return true;
    }
    if (row.day >= prevStart && row.day <= prevEnd) add(previous);
    return false;
  };

  for (const d of deposits) {
    const inPeriod = apply(d, (acc) => {
      acc.deposits += num(d.amount);
      acc.deposit_count += num(d.entries);
      acc.deposit_days.add(d.day);
    });
    if (inPeriod) series.get(d.day).deposits += num(d.amount);
  }
  for (const m of money) {
    const field = m.channel === 'mobile' ? 'mobile' : m.channel === 'bank' ? 'bank_transfer' : 'cash';
    const inPeriod = apply(m, (acc) => {
      acc[field] += num(m.amount);
    });
    if (inPeriod && field !== 'bank_transfer') series.get(m.day)[field] += num(m.amount);
  }
  for (const e of cashExpenses) {
    apply(e, (acc) => {
      acc.cash_expenses += num(e.amount);
    });
  }

  const finish = ({ deposit_days: depositDays, ...acc }) => {
    const bankable = acc.cash - acc.cash_expenses;
    return {
      ...acc,
      deposit_days: depositDays.size,
      deposits_per_day: round(acc.deposits / days),
      deposits_per_banking_day: depositDays.size ? round(acc.deposits / depositDays.size) : 0,
      mobile_per_day: round(acc.mobile / days),
      cash_per_day: round(acc.cash / days),
      bankable_cash: round(bankable),
      banked_pct: pct(acc.deposits, bankable),
      not_banked: round(bankable - acc.deposits),
    };
  };
  const cur = finish(current);
  const prev = finish(previous);

  return {
    start,
    end,
    days,
    prev_start: prevStart,
    prev_end: prevEnd,
    totals: {
      ...cur,
      deposits_change_pct: changePct(cur.deposits, prev.deposits),
      mobile_change_pct: changePct(cur.mobile, prev.mobile),
      cash_change_pct: changePct(cur.cash, prev.cash),
    },
    previous: prev,
    daily: [...series.values()],
    branches: branches
      .values()
      .map(finish)
      .sort((a, b) => b.deposits + b.mobile - (a.deposits + a.mobile)),
  };
}

/* --------------------------------------------------------------- Overview */

/**
 * Retained = also came the month before. Returning = came before, but not last month.
 * Missing = came the month before and has not been back in this one.
 */
function buildRetention({ month, months, visits, cutoffDay }) {
  const byMonth = new Map(visits.map((v) => [v.month, v]));
  const row = (m, toDate) => {
    const v = byMonth.get(m) || {};
    const before = num(byMonth.get(addMonths(m, -1))?.customers);
    const customers = num(toDate ? v.customers_to_date : v.customers);
    const fresh = num(toDate ? v.new_to_date : v.new_customers);
    const retained = num(toDate ? v.retained_to_date : v.retained);
    return {
      month: m,
      customers,
      new_customers: fresh,
      retained,
      returning: customers - fresh - retained,
      missing: before - retained,
      previous_customers: before,
      retention_pct: pct(retained, before),
    };
  };
  return {
    monthly: months.map((m) => row(m, false)),
    current: row(month, false),
    previous: row(addMonths(month, -1), cutoffDay < 31),
  };
}

const TOP_EXPENSES = 6;

function buildSummaryReport({
  today, month, months, sales, credit, money, expenses, deposits, visits, stock, overrides, target, branchNames,
}) {
  const isCurrentMonth = month === monthOf(today);
  const cutoffDay = isCurrentMonth ? dayOf(today) : 31;
  const prevMonth = addMonths(month, -1);
  const blank = () => ({
    sales: 0, receipts: 0, credit_sales: 0, credit_collected: 0, money: 0, expenses: 0, deposits: 0,
  });
  const monthly = new Map(months.map((m) => [m, blank()]));
  const current = blank();
  const previous = blank();
  const branches = branchAccumulator(branchNames, () => ({ current: blank(), previous: blank() }));

  const apply = (rows, add) => {
    for (const r of rows || []) {
      const m = monthOf(r.day);
      if (monthly.has(m)) add(monthly.get(m), r);
      if (m === month) {
        add(current, r);
        add(branches.get(r.branch_id).current, r);
      } else if (m === prevMonth && dayOf(r.day) <= cutoffDay) {
        add(previous, r);
        add(branches.get(r.branch_id).previous, r);
      }
    }
  };
  const costs = expenses && expenses.filter((e) => expenseClass(e.category, overrides) !== 'exclude');
  apply(sales, (acc, r) => { acc.sales += num(r.amount); acc.receipts += num(r.receipts); });
  apply(credit, (acc, r) => { acc.credit_sales += num(r.given); acc.credit_collected += num(r.collected); });
  apply(money, (acc, r) => { acc.money += num(r.amount); });
  apply(costs, (acc, r) => { acc.expenses += num(r.amount); });
  apply(deposits, (acc, r) => { acc.deposits += num(r.amount); });

  const [stockBefore, stockNow] = stock;
  const finish = (acc, stockRow) => ({
    sales: round(acc.sales),
    receipts: acc.receipts,
    cash_sales: Math.max(0, round(acc.sales - acc.credit_sales)),
    credit_sales: round(acc.credit_sales),
    credit_collected: round(acc.credit_collected),
    money: round(acc.money),
    // null means "not allowed to see this", which is different from zero.
    expenses: expenses ? round(acc.expenses) : null,
    deposits: deposits ? round(acc.deposits) : null,
    ...(stockRow && { stock: round(stockRow.value), stock_receipts: num(stockRow.receipts) }),
  });
  const now = finish(current, stockNow);
  const before = finish(previous, stockBefore);

  const byCategory = new Map();
  for (const e of costs || []) {
    if (monthOf(e.day) !== month) continue;
    const key = categoryKey(e.category);
    const c = byCategory.get(key) || { key, name: String(e.category || '').trim() || 'Uncategorised', amount: 0 };
    c.amount += num(e.amount);
    byCategory.set(key, c);
  }
  const ranked = [...byCategory.values()].sort((a, b) => b.amount - a.amount);
  const rest = ranked.slice(TOP_EXPENSES).reduce((s, c) => s + c.amount, 0);

  return {
    as_of: today,
    month,
    prev_month: prevMonth,
    is_partial: isCurrentMonth,
    cutoff_day: isCurrentMonth ? cutoffDay : null,
    current: now,
    previous: before,
    changes: Object.fromEntries(
      Object.keys(now).map((k) => [k, now[k] == null ? null : changePct(now[k], before[k])])
    ),
    target,
    target_pct: target ? pct(now.money, target) : null,
    monthly: months.map((m) => ({ month: m, ...finish(monthly.get(m)) })),
    branches: branches
      .values()
      .map((b) => ({
        branch_id: b.branch_id,
        branch_name: b.branch_name,
        sales: round(b.current.sales),
        sales_change_pct: changePct(b.current.sales, b.previous.sales),
        money: round(b.current.money),
        money_change_pct: changePct(b.current.money, b.previous.money),
      }))
      .filter((b) => b.sales > 0 || b.money > 0)
      .sort((a, b) => b.sales - a.sales),
    top_expenses: rest > 0
      ? [...ranked.slice(0, TOP_EXPENSES), { key: '_rest', name: 'Everything else', amount: rest }]
      : ranked,
    customers: buildRetention({ month, months, visits, cutoffDay }),
  };
}

/* ------------------------------------------------------------------ Items */

/**
 * What was washed, split into regular and express. Sales entered without an item name
 * are totalled separately so they never appear as if they were an item.
 */
function buildItemsReport({ start, end, prevStart, prevEnd, rows }) {
  const blank = () => ({ revenue: 0, pieces: 0 });
  const create = () => ({ ...blank(), regular: blank(), express: blank(), previous_revenue: 0, previous_express: 0 });
  const totals = create();
  const unnamed = { revenue: 0, previous_revenue: 0 };
  const items = new Map();

  for (const r of rows) {
    const name = String(r.item || '').trim().replace(/\s+/g, ' ');
    const key = name.toLowerCase();
    if (name && !items.has(key)) items.set(key, { key, name, ...create() });
    const revenue = num(r.revenue);
    const pieces = num(r.pieces);
    for (const acc of [totals, items.get(key)]) {
      if (!acc) continue;
      if (!r.is_current) {
        acc.previous_revenue += revenue;
        if (r.is_express) acc.previous_express += revenue;
        continue;
      }
      const service = r.is_express ? acc.express : acc.regular;
      acc.revenue += revenue;
      acc.pieces += pieces;
      service.revenue += revenue;
      service.pieces += pieces;
    }
    if (!name) unnamed[r.is_current ? 'revenue' : 'previous_revenue'] += revenue;
  }

  const finish = ({ previous_express: previousExpress, ...a }) => ({
    ...a,
    revenue: round(a.revenue),
    regular: { ...a.regular, revenue: round(a.regular.revenue) },
    express: { ...a.express, revenue: round(a.express.revenue) },
    previous_revenue: round(a.previous_revenue),
    change_pct: changePct(a.revenue, a.previous_revenue),
  });
  return {
    start,
    end,
    prev_start: prevStart,
    prev_end: prevEnd,
    totals: {
      ...finish(totals),
      express_share_pct: pct(totals.express.revenue, totals.revenue),
      express_change_pct: changePct(totals.express.revenue, totals.previous_express),
    },
    previous: { revenue: round(totals.previous_revenue) },
    unnamed: { revenue: round(unnamed.revenue), previous_revenue: round(unnamed.previous_revenue) },
    items: [...items.values()]
      .filter((i) => i.pieces > 0)
      .map((i) => ({ ...finish(i), share_pct: pct(i.revenue, totals.revenue) }))
      .sort((a, b) => b.revenue - a.revenue),
  };
}

module.exports = {
  buildItemsReport,
  buildRetention,
  buildSummaryReport,
  addDays,
  weekStart,
  addMonths,
  monthEnd,
  monthOf,
  monthsEndingAt,
  daysBetweenInclusive,
  STOCK_BUCKETS,
  stockBucket,
  stockHealth,
  buildStockReport,
  creditSegment,
  buildCreditReport,
  EXPENSE_CLASSES,
  categoryKey,
  expenseClass,
  expenseTrend,
  buildExpenseReport,
  buildBankingReport,
};
