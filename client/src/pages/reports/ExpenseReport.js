import React, { useState } from 'react';
import { getExpenseInsight, setExpenseClass } from '../../api/api';
import { Button, StatusBadge } from '../../components/ui';
import {
  CHART_COLORS, Chart, Delta, Kpi, MonthPicker, Panel, ReportBody, TableScroll,
  exportCSV, formatPct, formatShort, formatTSh, monthLabel, useReport,
} from './shared';

const CLASSES = [
  { key: 'pause', label: 'Pause', hint: 'Can stop for now without affecting service.' },
  { key: 'reduce', label: 'Reduce', hint: 'Needed, but the amount can come down.' },
  { key: 'protect', label: 'Protect', hint: 'Cutting this would hurt the service, staff or premises.' },
  { key: 'exclude', label: 'Not a cost', hint: 'Money moved, not spent. Left out of every expense total here.' },
];
const TRENDS = {
  over: { label: 'Above normal', tone: 'danger' },
  new: { label: 'New cost', tone: 'warning' },
  down: { label: 'Below normal', tone: 'success' },
  steady: { label: 'Normal', tone: 'neutral' },
};

function SavingsPlanner({ data, isAdmin, onClassChange, saving }) {
  const [cut, setCut] = useState(20);
  // One-off costs have no typical month, so they never inflate the monthly saving.
  const savingFor = (c) => (c.class === 'pause' ? c.typical_month : c.class === 'reduce' ? (c.typical_month * cut) / 100 : 0);
  const rows = data.categories.filter((c) => c.typical_month > 0 || c.amount > 0);
  const total = rows.reduce((s, c) => s + savingFor(c), 0);
  const typical = rows.reduce((s, c) => s + (c.class === 'exclude' ? 0 : c.typical_month), 0);

  return (
    <Panel
      title="What to cut when containing costs"
      lead="Savings are worked out from a typical month: the average of the three months before the one selected."
    >
      <div className="insight-planner">
        <div>
          <span className="reports-kpi-label">Possible saving each month</span>
          <strong className="insight-planner-total">{formatTSh(total)}</strong>
          <span className="reports-kpi-foot">
            {typical > 0 ? `${Math.round((total / typical) * 100)}% of a typical month's ${formatShort(typical)}` : 'No earlier months to compare'}
          </span>
        </div>
        <label>
          Cut &ldquo;Reduce&rdquo; costs by <strong>{cut}%</strong>
          <input type="range" min="5" max="50" step="5" value={cut} onChange={(e) => setCut(Number(e.target.value))} />
        </label>
      </div>
      {CLASSES.map((group) => {
        const items = rows
          .filter((c) => c.class === group.key)
          .sort((a, b) => savingFor(b) - savingFor(a) || b.typical_month - a.typical_month);
        if (items.length === 0) return null;
        return (
          <div key={group.key} className="insight-plan-group">
            <h3>{group.label} <small>{group.hint}</small></h3>
            <TableScroll label={`${group.label} expenses`}>
              <thead>
                <tr>
                  <th scope="col">Expense</th><th scope="col" className="num">Typical month</th>
                  <th scope="col" className="num">{monthLabel(data.month)}</th><th scope="col" className="num">Monthly saving</th>
                  {isAdmin && <th scope="col">Treat as</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.key}>
                    <td>{c.category}</td>
                    <td className="num">{c.typical_month ? formatTSh(c.typical_month) : '—'}</td>
                    <td className="num">{formatTSh(c.amount)}</td>
                    <td className="num">{savingFor(c) > 0 ? <strong>{formatTSh(savingFor(c))}</strong> : '—'}</td>
                    {isAdmin && (
                      <td>
                        <select
                          aria-label={`How to treat ${c.category}`}
                          value={c.class}
                          disabled={saving}
                          onChange={(e) => onClassChange(c, e.target.value)}
                        >
                          {CLASSES.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
                        </select>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </TableScroll>
          </div>
        );
      })}
      <p className="reports-table-cap">
        {isAdmin
          ? 'The starting groups are suggestions. Your choices are saved and apply to all branches.'
          : 'An admin decides how each expense is grouped.'}
      </p>
    </Panel>
  );
}

export default function ExpenseReport({ month, onMonthChange, scopeLabel, isAdmin, showToast }) {
  const [saving, setSaving] = useState(false);
  const report = useReport(() => getExpenseInsight(month), month);

  const changeClass = async (category, cls) => {
    setSaving(true);
    try {
      await setExpenseClass(category.category, cls);
      report.reload();
    } catch (err) {
      showToast(err.response?.data?.error || 'Could not save the change', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="reports-filter-bar insight-toolbar">
        <MonthPicker month={month} onChange={onMonthChange} />
      </div>
      <ReportBody report={report} name="expenses report">
        {(data) => {
          const t = data.totals;
          const spent = data.categories.filter((c) => c.class !== 'exclude');
          const flagged = spent
            .filter((c) => c.trend === 'over' || c.trend === 'new')
            .sort((a, b) => b.change - a.change);
          const extra = flagged.reduce((s, c) => s + c.change, 0);
          const base = data.baseline_months;
          const normal = base.length === 0
            ? 'No earlier months to compare with'
            : `Normal is the ${base.length === 1 ? 'figure for' : 'average of'} ${base.map(monthLabel).join(', ')}${data.is_partial ? `, up to day ${data.cutoff_day}` : ''}`;
          const bankInOther = data.other_items.filter((o) => /\bbank\b/i.test(o.item));
          const bankInOtherTotal = bankInOther.reduce((s, o) => s + o.amount, 0);

          if (spent.length === 0) return <p className="reports-empty-inline">No expenses recorded for {monthLabel(data.month)}.</p>;

          return (
            <>
              <div className={`insight-verdict insight-verdict--${flagged.length > 0 ? 'watch' : 'healthy'}`}>
                <p>
                  <strong>
                    {flagged.length > 0
                      ? `${flagged.length} ${flagged.length === 1 ? 'expense is' : 'expenses are'} above normal, adding ${formatShort(extra)}.`
                      : 'No expense is running above normal.'}
                  </strong>
                  {' '}{normal}.
                </p>
              </div>

              <div className="reports-kpi-strip">
                <Kpi label="Spent" value={formatShort(t.amount)} title={formatTSh(t.amount)} tone="expense">
                  <Delta value={t.change_pct} goodWhen="down" suffix="vs normal" />
                </Kpi>
                <Kpi label="Normal for this point" value={formatShort(t.baseline)} title={formatTSh(t.baseline)}>
                  {base.length}-month average
                </Kpi>
                <Kpi label="Spent of every TSh 100 received" value={t.ratio_pct == null ? '—' : `TSh ${Math.round(t.ratio_pct)}`} tone="bank">
                  {t.ratio_baseline_pct == null ? 'No earlier figure' : `Normally TSh ${Math.round(t.ratio_baseline_pct)}`}
                </Kpi>
                <Kpi label="Money received" value={formatShort(t.revenue)} title={formatTSh(t.revenue)} tone="profit">
                  <Delta value={t.revenue_change_pct} suffix="vs normal" />
                </Kpi>
              </div>

              {bankInOtherTotal > 0 && (
                <div className="reports-alert reports-alert--warning insight-alert">
                  {formatTSh(bankInOtherTotal)} under &ldquo;Other&rdquo; has a description mentioning a bank ({bankInOther.map((o) => o.item).join(', ')}).
                  If these were deposits, record them as bank deposits so they stop counting as expenses.
                </div>
              )}

              {flagged.length > 0 && (
                <Panel
                  title="Getting out of hand"
                  lead={`More than 20% and at least ${formatTSh(data.min_rise)} above normal, largest increase first.`}
                >
                  <div className="insight-flags">
                    {flagged.map((c) => (
                      <div key={c.key} className="insight-flag">
                        <span>{c.category}</span>
                        <strong>+{formatShort(c.change)}</strong>
                        <small>
                          {formatTSh(c.amount)} this month,{' '}
                          {c.trend === 'new' ? 'nothing normally' : `normally ${formatTSh(c.baseline)}`}
                        </small>
                      </div>
                    ))}
                  </div>
                </Panel>
              )}

              <Panel title="Expenses against money received">
                <Chart
                  label="Expenses and money received by month"
                  data={data.monthly}
                  xKey="month"
                  xFormat={monthLabel}
                  valueFormat={formatTSh}
                  series={[
                    { key: 'revenue', name: 'Money received', color: CHART_COLORS.good },
                    { key: 'expenses', name: 'Expenses', color: CHART_COLORS.bad },
                  ]}
                />
              </Panel>

              <SavingsPlanner data={data} isAdmin={isAdmin} onClassChange={changeClass} saving={saving || report.loading} />

              <Panel
                title={`All expenses in ${monthLabel(data.month)}`}
                lead={t.excluded > 0 ? `${formatTSh(t.excluded)} marked "Not a cost" is left out.` : null}
                actions={
                  <Button
                    size="sm"
                    onClick={() => exportCSV(
                      spent.map((c) => ({ ...c, trend: TRENDS[c.trend].label, class: CLASSES.find((x) => x.key === c.class).label })),
                      [
                        { key: 'category', label: 'Expense' }, { key: 'entries', label: 'Entries' }, { key: 'amount', label: 'Spent' },
                        { key: 'baseline', label: 'Normal' }, { key: 'change', label: 'Difference' }, { key: 'share_pct', label: 'Share %' },
                        { key: 'trend', label: 'Status' }, { key: 'class', label: 'Cost containment' },
                      ],
                      `expenses-${data.month}.csv`,
                      scopeLabel
                    )}
                  >
                    Export CSV
                  </Button>
                }
              >
                <TableScroll label="Expenses by category">
                  <thead>
                    <tr>
                      <th scope="col">Expense</th><th scope="col">Status</th><th scope="col" className="num">Entries</th>
                      <th scope="col" className="num">Spent</th><th scope="col" className="num">Normal</th>
                      <th scope="col" className="num">Difference</th><th scope="col" className="num">Share of total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {spent.map((c) => (
                      <tr key={c.key}>
                        <td>{c.category}</td>
                        <td><StatusBadge tone={TRENDS[c.trend].tone}>{TRENDS[c.trend].label}</StatusBadge></td>
                        <td className="num">{c.entries}</td>
                        <td className="num"><strong>{formatTSh(c.amount)}</strong></td>
                        <td className="num">{formatTSh(c.baseline)}</td>
                        <td className="num">{c.change > 0 ? '+' : ''}{c.change.toLocaleString()}</td>
                        <td className="num">{formatPct(c.share_pct)}</td>
                      </tr>
                    ))}
                  </tbody>
                </TableScroll>
              </Panel>

              <div className="reports-split-layout insight-split">
                <Panel title="By branch">
                  <TableScroll label="Expenses by branch">
                    <thead>
                      <tr>
                        <th scope="col">Branch</th><th scope="col" className="num">Spent</th>
                        <th scope="col" className="num">Of money received</th><th scope="col">Largest expense</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.branches.map((b) => (
                        <tr key={b.branch_id ?? 'none'}>
                          <td>{b.branch_name}</td>
                          <td className="num"><strong>{formatTSh(b.amount)}</strong></td>
                          <td className="num">{formatPct(b.ratio_pct)}</td>
                          <td>{b.top_category ? `${b.top_category}, ${formatShort(b.top_category_amount)}` : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </TableScroll>
                  <p className="reports-table-cap">
                    Costs count where they were recorded. If one branch buys for the others, its share will look high.
                  </p>
                </Panel>

                <Panel title="What is inside “Other”">
                  {data.other_items.length === 0 ? (
                    <p className="reports-empty-inline">Nothing was recorded under Other this month.</p>
                  ) : (
                    <TableScroll label="Expenses recorded as Other">
                      <thead>
                        <tr><th scope="col">Description</th><th scope="col" className="num">Entries</th><th scope="col" className="num">Spent</th></tr>
                      </thead>
                      <tbody>
                        {data.other_items.map((o) => (
                          <tr key={o.item}><td>{o.item}</td><td className="num">{o.entries}</td><td className="num">{formatTSh(o.amount)}</td></tr>
                        ))}
                      </tbody>
                    </TableScroll>
                  )}
                </Panel>
              </div>
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
