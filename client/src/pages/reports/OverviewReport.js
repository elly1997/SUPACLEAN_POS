import React, { useState } from 'react';
import { getSummaryReport, setReportsMonthlyTarget } from '../../api/api';
import { Button } from '../../components/ui';
import {
  CHART_COLORS, Chart, Delta, Donut, MonthPicker, Panel, ReportBody,
  formatShort, formatTSh, monthLabel, useReport,
} from './shared';

/** Changes smaller than this are treated as no real change in the headline. */
const NOTABLE_PCT = 5;

function Tile({ label, value, title, tone, onClick, action, children }) {
  return (
    <button type="button" className={`reports-kpi reports-kpi--${tone} insight-tile`} title={title} onClick={onClick}>
      <span className="reports-kpi-label">{label}</span>
      <span className="reports-kpi-value">{value}</span>
      <span className="reports-kpi-foot">{children}</span>
      <span className="insight-tile-action">{action}</span>
    </button>
  );
}

/** One sentence on growth, then what is going well and what needs attention. */
function Headline({ data }) {
  const { changes, customers } = data;
  const comparedWith = `${data.is_partial ? 'the same days of ' : ''}${monthLabel(data.prev_month)}`;
  const sales = changes.sales;
  const items = [
    { name: 'money received', change: changes.money, goodWhen: 1 },
    { name: 'banking', change: changes.deposits, goodWhen: 1 },
    { name: 'expenses', change: changes.expenses, goodWhen: -1 },
    { name: 'uncollected stock', change: changes.stock, goodWhen: -1 },
  ].filter((i) => i.change != null && Math.abs(i.change) >= NOTABLE_PCT);
  const describe = (i) => `${i.name} ${i.change > 0 ? 'up' : 'down'} ${Math.abs(i.change)}%`;
  const good = items.filter((i) => i.change * i.goodWhen > 0).map(describe);
  const bad = items.filter((i) => i.change * i.goodWhen < 0).map(describe);

  const now = customers.current.retention_pct;
  const before = customers.previous.retention_pct;
  if (now != null && before != null && Math.abs(now - before) >= 2) {
    (now > before ? good : bad).push(`${now > before ? 'more' : 'fewer'} customers coming back (${now}% against ${before}%)`);
  }

  const tone = sales == null ? 'watch' : sales >= NOTABLE_PCT ? 'healthy' : sales <= -NOTABLE_PCT ? 'critical' : 'watch';
  return (
    <div className={`insight-verdict insight-verdict--${tone}`}>
      <p>
        <strong>
          {sales == null
            ? `Sales were ${formatShort(data.current.sales)} in ${monthLabel(data.month)}.`
            : Math.abs(sales) < NOTABLE_PCT
              ? `Sales are level with ${comparedWith}.`
              : `Sales are ${sales > 0 ? 'up' : 'down'} ${Math.abs(sales)}% on ${comparedWith}.`}
        </strong>
        {good.length > 0 && <> Going well: {good.join(', ')}.</>}
        {bad.length > 0 && <> Needs attention: {bad.join(', ')}.</>}
      </p>
    </div>
  );
}

/** Judges by the share that came back: the number who did not also grows when the month before was busier. */
function retentionLead({ customers, month, prev_month: prevMonth, is_partial: isPartial }) {
  const now = customers.current.retention_pct;
  const earlier = customers.monthly.filter((m) => m.month !== month && m.retention_pct != null);
  if (now == null || earlier.length === 0) return 'Bars show who came each month. The line shows customers from the month before who did not come back.';
  const usual = Math.round((earlier.reduce((s, m) => s + m.retention_pct, 0) / earlier.length) * 10) / 10;
  const verdict = Math.abs(now - usual) < 2 ? 'about the same as usual' : now > usual ? 'better than usual' : 'fewer than usual';
  return `${now}% of ${monthLabel(prevMonth)} customers came back in ${monthLabel(month)}${isPartial ? ' so far' : ''}, ${verdict} (${usual}% on average). The line counts those who did not.`;
}

function BranchShare({ data }) {
  const [measure, setMeasure] = useState('sales');
  const rows = [...data.branches].filter((b) => b[measure] > 0).sort((a, b) => b[measure] - a[measure]);
  const total = rows.reduce((s, b) => s + b[measure], 0);
  const best = rows[0];
  return (
    <Panel
      title="Best performing branches"
      lead={best ? `${best.branch_name} leads with ${Math.round((best[measure] / total) * 100)}% of ${measure === 'sales' ? 'sales' : 'money received'} in ${monthLabel(data.month)}.` : null}
      actions={
        <div className="insight-toggle" role="group" aria-label="Rank branches by">
          {[['sales', 'Sales'], ['money', 'Money received']].map(([key, label]) => (
            <button type="button" key={key} aria-pressed={measure === key} onClick={() => setMeasure(key)}>{label}</button>
          ))}
        </div>
      }
    >
      <Donut
        label={`Share of ${measure === 'sales' ? 'sales' : 'money received'} by branch`}
        rows={rows.map((b) => ({
          key: String(b.branch_id ?? 'none'),
          name: b.branch_name,
          value: b[measure],
          note: <Delta value={b[`${measure}_change_pct`]} />,
        }))}
      />
    </Panel>
  );
}

export default function OverviewReport({ month, onMonthChange, onOpen, canOpen, showToast }) {
  const report = useReport(() => getSummaryReport(month), month);

  const editTarget = async (currentTarget) => {
    const raw = window.prompt('Monthly target for money received (TSh):', currentTarget ?? '');
    if (raw === null) return;
    const amount = parseFloat(String(raw).replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount < 0) {
      showToast('Enter a valid amount, zero or more.', 'error');
      return;
    }
    try {
      await setReportsMonthlyTarget(amount);
      showToast('Monthly target saved.', 'success');
      report.reload();
    } catch (err) {
      showToast(err.response?.data?.error || 'Could not save the target', 'error');
    }
  };
  const details = (tab, label) => canOpen(tab) && <Button size="sm" onClick={() => onOpen(tab)}>{label}</Button>;

  return (
    <>
      <div className="reports-filter-bar insight-toolbar">
        <MonthPicker month={month} onChange={onMonthChange} />
        <span>Select any figure to open its full report.</span>
      </div>
      <ReportBody report={report} name="overview">
        {(data) => {
          const { current: c, changes, customers } = data;
          const versus = `vs ${monthLabel(data.prev_month)}${data.is_partial ? ` to day ${data.cutoff_day}` : ''}`;
          const last = data.monthly[data.monthly.length - 1];
          const creditShare = c.sales > 0 ? Math.round((c.credit_sales / c.sales) * 100) : 0;
          const customerMonths = customers.monthly;

          return (
            <>
              <Headline data={data} />

              <div className="insight-tiles">
                <Tile label="Sales" value={formatShort(c.sales)} title={formatTSh(c.sales)} tone="revenue" onClick={() => onOpen('sales')} action="Sales">
                  <Delta value={changes.sales} suffix={versus} />
                </Tile>
                <Tile label="Money received" value={formatShort(c.money)} title={formatTSh(c.money)} tone="profit" onClick={() => onOpen(canOpen('banking') ? 'banking' : 'sales')} action={canOpen('banking') ? 'Banking' : 'Sales'}>
                  <Delta value={changes.money} suffix={versus} />
                </Tile>
                {c.expenses != null && (
                  <Tile label="Expenses" value={formatShort(c.expenses)} title={formatTSh(c.expenses)} tone="expense" onClick={() => onOpen('expenses')} action="Expenses">
                    <Delta value={changes.expenses} goodWhen="down" suffix={versus} />
                  </Tile>
                )}
                {c.deposits != null && (
                  <Tile label="Banked" value={formatShort(c.deposits)} title={formatTSh(c.deposits)} tone="bank" onClick={() => onOpen('banking')} action="Banking">
                    <Delta value={changes.deposits} suffix={versus} />
                  </Tile>
                )}
                <Tile label="Credit sales" value={formatShort(c.credit_sales)} title={formatTSh(c.credit_sales)} tone="income" onClick={() => onOpen('credit')} action="Customer credit">
                  {creditShare}% of sales · {formatShort(c.credit_collected)} collected
                </Tile>
                <Tile label={data.is_partial ? 'Stock in shop' : 'Stock at month end'} value={formatShort(c.stock)} title={formatTSh(c.stock)} tone="expense" onClick={() => onOpen('stock')} action="Stock">
                  <Delta value={changes.stock} goodWhen="down" suffix={versus} />
                </Tile>
                <Tile label="Customers who came back" value={customers.current.retention_pct == null ? '—' : `${customers.current.retention_pct}%`} tone="profit" onClick={() => onOpen('customers')} action="Loyalty">
                  {customers.current.retained.toLocaleString()} of {customers.current.previous_customers.toLocaleString()} from {monthLabel(data.prev_month)}
                  {customers.previous.retention_pct != null && ` · was ${customers.previous.retention_pct}%`}
                </Tile>
                <Tile label="Monthly target" value={data.target ? `${Math.round(data.target_pct || 0)}%` : 'Not set'} tone="revenue" onClick={() => editTarget(data.target)} action={data.target ? 'Change target' : 'Set target'}>
                  {data.target ? `${formatShort(c.money)} received of ${formatShort(data.target)}` : 'Compare money received with a goal'}
                </Tile>
              </div>

              <div className="insight-pair">
                {data.branches.length > 1 && <BranchShare data={data} />}
                {data.top_expenses.length > 0 && (
                  <Panel
                    title="Where money was spent"
                    lead={`${data.top_expenses[0].name} was the largest expense in ${monthLabel(data.month)}.`}
                    actions={details('expenses', 'Open Expenses')}
                  >
                    <Donut
                      label="Share of expenses by category"
                      rows={data.top_expenses.map((e) => ({ key: e.key, name: e.name, value: e.amount }))}
                    />
                  </Panel>
                )}
              </div>

              <div className="insight-pair">
                <Panel
                  title="Cash and credit sales"
                  lead="Cash sales were paid when the clothes came in, by any method. Credit sales were left to pay later."
                  actions={details('credit', 'Open Customer credit')}
                >
                  <Chart
                    label="Cash and credit sales by month"
                    data={data.monthly}
                    xKey="month"
                    xFormat={monthLabel}
                    valueFormat={formatTSh}
                    height={260}
                    series={[
                      { key: 'cash_sales', name: 'Cash sales', color: CHART_COLORS.good, stack: 'sales' },
                      { key: 'credit_sales', name: 'Credit sales', color: CHART_COLORS.accent, stack: 'sales' },
                    ]}
                  />
                </Panel>

                <Panel
                  title={last.deposits == null ? 'Money in and out' : 'Money in, spent and banked'}
                  lead="Money received counts every payment, including old credit being cleared."
                  actions={details('banking', 'Open Banking')}
                >
                  <Chart
                    label="Money received, expenses and deposits by month"
                    data={data.monthly}
                    xKey="month"
                    xFormat={monthLabel}
                    valueFormat={formatTSh}
                    height={260}
                    series={[
                      { key: 'money', name: 'Money received', color: CHART_COLORS.good },
                      last.expenses != null && { key: 'expenses', name: 'Expenses', color: CHART_COLORS.bad },
                      last.deposits != null && { key: 'deposits', name: 'Banked', color: CHART_COLORS.info },
                    ].filter(Boolean)}
                  />
                </Panel>
              </div>

              <Panel
                title="Are we keeping our customers?"
                lead={retentionLead(data)}
                actions={details('customers', 'Open Loyalty')}
              >
                <Chart
                  label="Customers by month: retained, returning, new and not back"
                  data={customerMonths}
                  xKey="month"
                  xFormat={monthLabel}
                  valueFormat={(v) => Number(v).toLocaleString()}
                  series={[
                    { key: 'retained', name: 'Also came last month', color: CHART_COLORS.good, stack: 'customers' },
                    { key: 'returning', name: 'Back after a gap', color: CHART_COLORS.info, stack: 'customers' },
                    { key: 'new_customers', name: 'First visit', color: CHART_COLORS.accent, stack: 'customers' },
                    { key: 'missing', name: 'Did not come back', color: CHART_COLORS.bad, type: 'line' },
                  ]}
                />
              </Panel>
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
