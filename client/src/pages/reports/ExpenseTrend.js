import React, { useState } from 'react';
import { Button } from '../../components/ui';
import {
  CHART_COLORS, Chart, Delta, Kpi, Panel, TableScroll,
  exportExcel, formatPct, formatShort, formatTSh, monthLabel,
} from './shared';

const PERIODS = [
  { key: 'month', label: 'Monthly', size: 1, unit: 'month' },
  { key: 'quarter', label: 'Quarterly', size: 3, unit: 'quarter' },
  { key: 'half', label: 'Half-yearly', size: 6, unit: 'half-year' },
  { key: 'year', label: 'Yearly', size: 12, unit: 'year' },
];

const changePct = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 1000) / 10 : null);
const share = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
const monthIndex = (month) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

function periodLabel(key, start) {
  const year = Math.floor(start / 12);
  const m = start % 12;
  if (key === 'quarter') return `Q${m / 3 + 1} ${year}`;
  if (key === 'half') return `${m === 0 ? 'Jan–Jun' : 'Jul–Dec'} ${year}`;
  if (key === 'year') return String(year);
  return monthLabel(`${year}-${String(m + 1).padStart(2, '0')}`);
}

/** Groups the monthly figures into calendar periods. */
function groupPeriods(history, series, period, offset) {
  const origin = monthIndex(history.months[0]);
  const first = origin + offset;
  const last = origin + history.months.length - 1;
  const at = (s, i, field = 'amount') => (i < first ? 0 : s[field][i - origin] || 0);
  const rows = [];
  for (let start = first - (first % period.size); start <= last; start += period.size) {
    const end = Math.min(start + period.size - 1, last);
    let amount = 0;
    let revenue = 0;
    for (let i = Math.max(start, first); i <= end; i += 1) {
      amount += at(series, i);
      revenue += at(history.revenue, i);
    }
    const running = start + period.size - 1 >= last;
    const before = start - period.size;
    let base = null;
    if (before + period.size - 1 >= first) {
      // An unfinished period is compared with the same stretch of the one before.
      base = 0;
      const span = running ? end - start : period.size - 1;
      for (let k = 0; k <= span; k += 1) {
        base += at(series, before + k, running && k === span ? 'to_date' : 'amount');
      }
    }
    const covered = end - Math.max(start, first) + 1;
    rows.push({
      start,
      label: periodLabel(period.key, start),
      amount,
      revenue,
      running,
      startedLate: start < first,
      perMonth: amount / covered,
      change: base == null ? null : changePct(amount, base),
      ratio: share(amount, revenue),
    });
  }
  return rows;
}

function Trend({ history, scopeLabel, onOpen }) {
  const [periodKey, setPeriodKey] = useState('month');
  const [category, setCategory] = useState('');
  const [withRevenue, setWithRevenue] = useState(false);
  const [visible, setVisible] = useState(10);
  const period = PERIODS.find((p) => p.key === periodKey);
  const chosen = history.categories.find((c) => c.key === category);
  const name = chosen ? chosen.category : 'All expenses';
  const offset = chosen ? Math.max(0, chosen.amount.findIndex((v) => v > 0)) : 0;
  const since = monthLabel(history.months[offset]);
  const rows = groupPeriods(history, chosen || history.total, period, offset);
  const total = rows.reduce((s, r) => s + r.amount, 0);
  const finished = rows.filter((r) => !r.running && !r.startedLate);
  const average = finished.length ? finished.reduce((s, r) => s + r.amount, 0) / finished.length : null;
  const top = rows.reduce((t, r) => (!t || r.amount > t.amount ? r : t), null);
  const latest = rows[rows.length - 1];
  const showRevenue = withRevenue && !chosen;

  return (
    <>
      <div className="reports-filter-bar insight-filters">
        <select aria-label="Expense to chart" value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="">All expenses</option>
          {history.categories.map((c) => (
            <option key={c.key} value={c.key}>{c.category}{c.excluded ? ' (not a cost)' : ''}</option>
          ))}
        </select>
        <div className="insight-toggle" role="group" aria-label="Group expenses by">
          {PERIODS.map((p) => (
            <button type="button" key={p.key} aria-pressed={periodKey === p.key} onClick={() => setPeriodKey(p.key)}>{p.label}</button>
          ))}
        </div>
        {!chosen && (
          <label className="insight-check">
            <input type="checkbox" checked={withRevenue} onChange={(e) => setWithRevenue(e.target.checked)} /> Show money received
          </label>
        )}
        {chosen && <Button size="sm" onClick={() => onOpen(chosen.key)}>View statement</Button>}
        <Button
          size="sm"
          className="insight-push"
          onClick={() => exportExcel(
            rows.map((r) => ({ ...r, perMonth: Math.round(r.perMonth), change: r.change ?? '', ratio: r.ratio ?? '', note: r.running ? 'So far' : '' })),
            [
              { key: 'label', label: 'Period' }, { key: 'amount', label: name },
              ...(period.size > 1 ? [{ key: 'perMonth', label: 'Per month' }] : []),
              { key: 'change', label: `Change % against the ${period.unit} before` },
              ...(chosen ? [] : [{ key: 'revenue', label: 'Money received' }, { key: 'ratio', label: 'Expenses % of money received' }]),
              { key: 'note', label: 'Note' },
            ],
            `expense-trend-${period.key}-${chosen ? chosen.key.replace(/\W+/g, '-') : 'all'}`,
            scopeLabel
          )}
        >
          Export Excel
        </Button>
      </div>

      <div className="reports-kpi-strip insight-kpis-4">
        <Kpi label={`${name} in total`} value={formatShort(total)} title={formatTSh(total)} tone="expense">
          Since {since}
        </Kpi>
        <Kpi label={`Average ${period.unit}`} value={average == null ? '—' : formatShort(average)} title={average == null ? undefined : formatTSh(average)}>
          {finished.length ? `Over ${finished.length} full ${finished.length === 1 ? period.unit : `${period.unit}s`}` : `No full ${period.unit} yet`}
        </Kpi>
        <Kpi label={`Highest ${period.unit}`} value={formatShort(top.amount)} title={formatTSh(top.amount)} tone="bank">
          {top.label}{top.running && ', so far'}
        </Kpi>
        <Kpi label={`${latest.label} so far`} value={formatShort(latest.amount)} title={formatTSh(latest.amount)}>
          <Delta value={latest.change} goodWhen="down" suffix={latest.change == null ? '' : `vs same days last ${period.unit}`} />
        </Kpi>
      </div>

      <Chart
        label={`${name}, ${period.label.toLowerCase()}`}
        data={rows}
        xKey="label"
        xFormat={(v) => v}
        valueFormat={formatTSh}
        series={[
          ...(showRevenue ? [{ key: 'revenue', name: 'Money received', color: CHART_COLORS.good }] : []),
          { key: 'amount', name: chosen ? chosen.category : 'Expenses', color: CHART_COLORS.bad },
        ]}
      />
      <div className="insight-trend-table">
        <TableScroll label={`${name} by ${period.unit}`}>
          <thead>
            <tr>
              <th scope="col">Period</th>
              <th scope="col" className="num">Spent</th>
              <th scope="col" className="num">Against the {period.unit} before</th>
              {!chosen && <th scope="col" className="num">Of money received</th>}
            </tr>
          </thead>
          <tbody>
            {[...rows].reverse().slice(0, visible).map((r) => (
              <tr key={r.start}>
                <td>
                  {r.label}{r.running && ' (so far)'}
                  {r.startedLate && <small className="insight-sub">Records start in {since}</small>}
                </td>
                <td className="num">
                  <strong>{formatTSh(r.amount)}</strong>
                  {period.size > 1 && <small className="insight-sub">{formatShort(r.perMonth)} a month</small>}
                </td>
                <td className="num"><Delta value={r.change} goodWhen="down" />{r.running && r.change != null && <small> same days</small>}</td>
                {!chosen && <td className="num">{formatPct(r.ratio)}</td>}
              </tr>
            ))}
          </tbody>
        </TableScroll>
        {rows.length > visible && (
          <div className="insight-more">
            <Button onClick={() => setVisible((n) => n + 10)}>View more lines</Button>
          </div>
        )}
      </div>
    </>
  );
}

export default function ExpenseTrend({ history, scopeLabel, onOpen }) {
  return (
    <Panel
      title="How expenses are trending"
      lead="Every month since expenses were first recorded. Choose one expense to follow it on its own."
    >
      {history.months.length === 0
        ? <p className="reports-empty-inline">No expenses have been recorded yet.</p>
        : <Trend history={history} scopeLabel={scopeLabel} onOpen={onOpen} />}
    </Panel>
  );
}
