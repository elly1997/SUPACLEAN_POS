/**
 * Branch manager scorecard and sales records. Pure functions only, so the rules that
 * decide a suggested bonus can be unit tested.
 */
const { addDays, addMonths, monthEnd, monthOf, daysBetweenInclusive } = require('./reportInsights');

/** The page shows these rules to the admin, so it always describes what was really used. */
const RULES = {
  weights: { deposits: 70, mobile: 10, retention: 10, stock: 10 },
  /** % change that earns full marks. The same change the wrong way earns none; no change earns half. */
  spans: { deposits: 50, mobile: 50, retention: 25, stock: 25 },
  raise_at_pct: 50,
  cut_at_pct: -10,
  /** A branch is ranked once it was banking for this many open days in the earlier month. */
  min_previous_days: 14,
  /** No bonus is suggested until the month has this many open days behind it. */
  min_current_days: 7,
  /** Fewer customers than this makes a retention percentage meaningless. */
  min_retention_base: 30,
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round1 = (v) => Math.round(v * 10) / 10;
const change = (now, before) => (before > 0 ? round1(((now - before) / before) * 100) : null);

/** Points for a change. Unknown changes earn half, so missing history neither helps nor hurts. */
function points(changePct, weight, span, higherIsBetter = true) {
  if (changePct == null) return weight / 2;
  const signed = higherIsBetter ? changePct : -changePct;
  return round1(weight * Math.min(1, Math.max(0, 0.5 + signed / (2 * span))));
}

function suggestBonus(depositsChange) {
  if (depositsChange == null) return 'none';
  if (depositsChange >= RULES.raise_at_pct) return 'raise';
  return depositsChange <= RULES.cut_at_pct ? 'cut' : 'keep';
}

function retentionPct(retained, base) {
  return num(base) >= RULES.min_retention_base ? round1((num(retained) / num(base)) * 100) : null;
}

/** Compares a month with the best month before it. `forecast` is where a part-finished month is heading. */
function buildRecord(monthly, month, key, forecast = 0) {
  const current = monthly.find((m) => m.month === month)?.[key] || 0;
  const best = monthly
    .filter((m) => m.month < month && m[key] > 0)
    .reduce((top, m) => (!top || m[key] > top[key] ? m : top), null);
  const projected = Math.max(current, Math.round(forecast));
  let status = 'none';
  if (best) {
    if (current > best[key]) status = 'record';
    else if (projected > best[key]) status = 'on_pace';
    else status = 'behind';
  }
  return {
    current,
    projected,
    best: best ? best[key] : null,
    best_month: best ? best.month : null,
    gap: best ? current - best[key] : null,
    gap_pct: best ? change(current, best[key]) : null,
    status,
  };
}

/**
 * Rows are per branch and day unless noted. `deposits`, `money` and `sales` cover `months`;
 * `retention`, `stock`, `bankLike` and `unpaidCollected` hold one row per branch.
 */
function buildPerformanceReport({
  today, month, months, deposits, money, sales, cashExpenses, retention, stock, firstDeposits, bankLike, unpaidCollected, doubleDeposits, managers, branchNames,
}) {
  const isPartial = month === monthOf(today);
  const start = `${month}-01`;
  const end = isPartial ? today : monthEnd(month);
  const prevMonth = addMonths(month, -1);
  const prevStart = `${prevMonth}-01`;
  const prevEnd = monthEnd(prevMonth);
  // Today is still being banked, so averages stop at yesterday while the month is running.
  const measuredTo = isPartial ? addDays(today, -1) : end;
  const daysMeasured = measuredTo < start ? 0 : daysBetweenInclusive(start, measuredTo);
  const scale = daysMeasured ? daysBetweenInclusive(start, monthEnd(month)) / daysMeasured : 0;
  const cutoffDay = isPartial ? today.slice(8) : '31';
  // Days when no branch took an order were holidays, and must not drag the average down.
  const openDays = [...new Set(sales.filter((s) => num(s.amount) > 0).map((s) => s.day))].sort();
  const openDaysBetween = (from, to) => openDays.filter((d) => d >= from && d <= to).length;

  const byBranch = (rows) => new Map(rows.map((r) => [String(r.branch_id), r]));
  const lookups = {
    retention: byBranch(retention),
    stock: byBranch(stock),
    first: byBranch(firstDeposits),
    bankLike: byBranch(bankLike),
    unpaid: byBranch(unpaidCollected),
    managers: byBranch(managers),
  };
  const mobile = money.filter((m) => m.channel === 'mobile');

  const monthlyFor = (id) => {
    const blank = () => ({ deposits: 0, mobile: 0, sales: 0 });
    const totals = new Map(months.map((m) => [m, { month: m, ...blank(), sameDays: blank() }]));
    const measured = blank();
    for (const [key, rows] of [['deposits', deposits], ['mobile', mobile], ['sales', sales]]) {
      for (const r of rows) {
        const t = totals.get(monthOf(r.day));
        if (!t || r.day > end || (id != null && String(r.branch_id) !== id)) continue;
        t[key] += num(r.amount);
        if (r.day.slice(8) <= cutoffDay) t.sameDays[key] += num(r.amount);
        if (r.day >= start && r.day <= measuredTo) measured[key] += num(r.amount);
      }
    }
    const rounded = (t) => ({ deposits: Math.round(t.deposits), mobile: Math.round(t.mobile), sales: Math.round(t.sales) });
    // same_days stops each month at today's date, so the running month has a fair comparison.
    const list = [...totals.values()].map((t) => ({ month: t.month, ...rounded(t), same_days: rounded(t.sameDays) }));
    const firstUsed = list.findIndex((t) => t.deposits > 0 || t.mobile > 0 || t.sales > 0);
    const monthly = firstUsed < 0 ? [] : list.slice(firstUsed);
    const record = (key) => buildRecord(monthly, month, key, isPartial ? measured[key] * scale : 0);
    return { monthly, records: { deposits: record('deposits'), sales: record('sales'), mobile: record('mobile') } };
  };

  // Branches that took no orders in the month have no performance to judge.
  const ids = [...new Set(sales.filter((s) => s.branch_id != null && monthOf(s.day) === month).map((s) => String(s.branch_id)))];

  const branches = ids.map((id) => {
    const firstDay = lookups.first.get(id)?.day || null;
    /** Average per open day in a window, counting only days since the branch started banking. */
    const windowFor = (from, to) => {
      const since = firstDay && firstDay > from ? firstDay : from;
      const days = firstDay ? openDaysBetween(since, to) : 0;
      const total = (rows) => rows.reduce(
        (s, r) => (String(r.branch_id) === id && r.day >= since && r.day <= to ? s + num(r.amount) : s), 0
      );
      const perDay = (sum) => (days > 0 ? sum / days : 0);
      const banked = total(deposits);
      const spent = total(cashExpenses);
      return {
        days,
        banked,
        spent,
        cash: total(money.filter((m) => m.channel === 'cash')),
        depositsPerDay: perDay(banked),
        mobilePerDay: perDay(total(mobile)),
        cashOutPerDay: perDay(banked + spent),
      };
    };
    const now = windowFor(start, measuredTo);
    const before = windowFor(prevStart, prevEnd);
    const isNew = before.days < RULES.min_previous_days;
    const isEarly = isPartial && now.days < RULES.min_current_days;
    /** With no finished day yet there is no average, which is different from an average of zero. */
    const average = (w, key) => (w.days > 0 ? Math.round(w[key]) : null);

    const kept = lookups.retention.get(id) || {};
    const keptNow = retentionPct(kept.retained, kept.base);
    const keptBefore = retentionPct(kept.prev_retained, kept.prev_base);
    const stockRow = lookups.stock.get(id) || {};

    const metric = (key, current, previous, higherIsBetter = true) => {
      const changePct = current == null || previous == null ? null : change(current, previous);
      return {
        current,
        previous,
        change_pct: changePct,
        points: points(changePct, RULES.weights[key], RULES.spans[key], higherIsBetter),
        max: RULES.weights[key],
      };
    };
    const metrics = {
      deposits: metric('deposits', average(now, 'depositsPerDay'), average(before, 'depositsPerDay')),
      mobile: metric('mobile', average(now, 'mobilePerDay'), average(before, 'mobilePerDay')),
      retention: metric('retention', keptNow, keptBefore),
      stock: metric('stock', Math.round(num(stockRow.value)), Math.round(num(stockRow.prev_value)), false),
    };

    // Reasons to look closer before acting on the suggestion.
    const checks = [];
    const doubled = (m) => Math.round(num(doubleDeposits.find((d) => String(d.branch_id) === id && d.month === m)?.amount));
    if (doubled(month) || doubled(prevMonth)) {
      checks.push({ type: 'double_deposit', amount: doubled(month), previous: doubled(prevMonth) });
    }
    const moved = num(lookups.bankLike.get(id)?.amount);
    if (moved > 0) checks.push({ type: 'bank_as_expense', amount: Math.round(moved) });
    const outChange = change(now.cashOutPerDay, before.cashOutPerDay);
    if (metrics.deposits.change_pct != null && metrics.deposits.change_pct < 0 && outChange != null && outChange >= 0) {
      checks.push({ type: 'spent_not_banked', amount: Math.round(now.spent), previous: Math.round(before.spent) });
    }
    const available = now.cash - now.spent;
    if (now.banked > 0 && now.banked > available * 1.1) {
      checks.push({ type: 'banked_over_cash', amount: Math.round(now.banked - available) });
    }
    const unpaid = num(lookups.unpaid.get(id)?.amount);
    // Splitting a payment across receipt lines leaves shillings behind; ignore those.
    if (unpaid >= 1000) checks.push({ type: 'collected_unpaid', amount: Math.round(unpaid) });

    const suggestion = isEarly ? 'early' : suggestBonus(metrics.deposits.change_pct);
    return {
      branch_id: Number(id),
      branch_name: branchNames[id] || `Branch ${id}`,
      manager: lookups.managers.get(id)?.names || null,
      is_new: isNew,
      banking_since: firstDay,
      deposits_total: Math.round(now.banked),
      metrics,
      score: isNew ? null : round1(Object.values(metrics).reduce((s, m) => s + m.points, 0)),
      suggestion: isNew ? 'none' : suggestion,
      checks,
      ...monthlyFor(id),
    };
  });

  const ranked = branches.filter((b) => !b.is_new).sort((a, b) => b.score - a.score);
  ranked.forEach((b, i) => {
    b.rank = i > 0 && ranked[i - 1].score === b.score ? ranked[i - 1].rank : i + 1;
  });
  const fresh = branches.filter((b) => b.is_new).sort((a, b) => b.deposits_total - a.deposits_total);

  return {
    as_of: today,
    month,
    prev_month: prevMonth,
    is_partial: isPartial,
    end,
    open_days: openDaysBetween(start, measuredTo),
    prev_open_days: openDaysBetween(prevStart, prevEnd),
    rules: RULES,
    company: monthlyFor(null),
    branches: [...ranked, ...fresh],
  };
}

/** Two years of history is enough for a record without scanning everything. */
const RECORD_MONTHS = 24;

module.exports = { RULES, RECORD_MONTHS, points, suggestBonus, buildRecord, buildPerformanceReport };
