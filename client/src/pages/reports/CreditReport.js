import React, { useState } from 'react';
import { getCreditReport } from '../../api/api';
import { Button } from '../../components/ui';
import {
  AGE_COLORS, CHART_COLORS, Chart, Delta, Kpi, Legend, MonthPicker, Panel, ReportBody, ShareBar, TableScroll,
  exportCSV, formatPct, formatShort, formatTSh, monthLabel, useReport,
} from './shared';

const SEGMENTS = [
  { key: 'rising', label: 'Buying more on credit', hint: 'Credit went up from last month. Check they are also paying.' },
  { key: 'falling', label: 'Buying less on credit', hint: 'Credit went down from last month. A regular customer here may be leaving.' },
  { key: 'new', label: 'None last month', hint: 'Credit this month but none in the month before: first-time or returning customers.' },
  { key: 'inactive_debt', label: 'Owing, not buying', hint: 'No credit in either month but money still owed. Collect from these first.' },
  { key: 'steady', label: 'No change', hint: 'The same credit in both months.' },
];
const PAGE_SIZE = 25;
const DEBT_COLORS = [AGE_COLORS[0], AGE_COLORS[2], AGE_COLORS[3], AGE_COLORS[5]];

function CustomerSegments({ data, scopeLabel, versus }) {
  const [active, setActive] = useState('rising');
  const [visible, setVisible] = useState(PAGE_SIZE);
  const segment = data.segments[active];
  const meta = SEGMENTS.find((s) => s.key === active);

  return (
    <Panel
      title="Customers by change in credit"
      actions={
        <Button
          size="sm"
          disabled={!segment}
          onClick={() => exportCSV(
            segment.customers,
            [
              { key: 'name', label: 'Customer' }, { key: 'phone', label: 'Phone' },
              { key: 'given_prev', label: `Credit ${monthLabel(data.prev_month)}` }, { key: 'given', label: `Credit ${monthLabel(data.month)}` },
              { key: 'change', label: 'Change' }, { key: 'collected', label: 'Paid this month' },
              { key: 'outstanding', label: 'Owed now' }, { key: 'oldest_debt', label: 'Oldest unpaid receipt' },
            ],
            `credit-customers-${active}-${data.month}.csv`,
            scopeLabel
          )}
        >
          Export CSV
        </Button>
      }
    >
      <div className="insight-segments" role="group" aria-label="Customer group">
        {SEGMENTS.map((s) => {
          const seg = data.segments[s.key];
          return (
            <button type="button" key={s.key} aria-pressed={active === s.key} className="insight-segment" onClick={() => { setActive(s.key); setVisible(PAGE_SIZE); }}>
              <span>{s.label}</span>
              <strong>{(seg?.count || 0).toLocaleString()}</strong>
              <small>{formatShort(seg?.outstanding)} owed</small>
            </button>
          );
        })}
      </div>
      <p className="insight-lead">
        {meta.hint}
        {segment && segment.count > segment.customers.length && ` The list covers the top ${segment.customers.length} of ${segment.count.toLocaleString()}.`}
      </p>
      {!segment ? (
        <p className="reports-empty-inline">No customers in this group.</p>
      ) : (
        <TableScroll label={meta.label}>
          <thead>
            <tr>
              <th scope="col">Customer</th><th scope="col" className="num">{monthLabel(data.prev_month)}{versus}</th>
              <th scope="col" className="num">{monthLabel(data.month)}</th><th scope="col" className="num">Change</th>
              <th scope="col" className="num">Paid this month</th><th scope="col" className="num">Owed now</th><th scope="col">Oldest unpaid</th>
            </tr>
          </thead>
          <tbody>
            {segment.customers.slice(0, visible).map((c) => (
              <tr key={c.id}>
                <td>
                  <div className="customer-cell">
                    <span>{c.name}</span>
                    {c.phone && <small><a href={`tel:${c.phone}`}>{c.phone}</a></small>}
                  </div>
                </td>
                <td className="num">{formatTSh(c.given_prev)}</td>
                <td className="num">{formatTSh(c.given)}</td>
                <td className="num">{c.change > 0 ? '+' : ''}{c.change.toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                <td className="num">{formatTSh(c.collected)}</td>
                <td className="num"><strong>{formatTSh(c.outstanding)}</strong></td>
                <td>{c.oldest_debt || '—'}</td>
              </tr>
            ))}
          </tbody>
        </TableScroll>
      )}
      {segment && segment.customers.length > visible && (
        <div className="insight-more">
          <Button onClick={() => setVisible((v) => v + PAGE_SIZE)}>
            Show {Math.min(PAGE_SIZE, segment.customers.length - visible)} more
          </Button>
        </div>
      )}
    </Panel>
  );
}

export default function CreditReport({ month, onMonthChange, scopeLabel }) {
  const [matrix, setMatrix] = useState('collected');
  const report = useReport(() => getCreditReport(month), month);

  return (
    <>
      <div className="reports-filter-bar insight-toolbar">
        <MonthPicker month={month} onChange={onMonthChange} />
        <span>Credit is anything left unpaid on the day clothes are received, including clothes to be paid for at pickup.</span>
      </div>
      <ReportBody report={report} name="credit report">
        {(data) => {
          const t = data.totals;
          const versus = data.is_partial ? ` (to day ${data.cutoff_day})` : '';
          const comparison = `vs ${monthLabel(data.prev_month)}${versus}`;
          const buckets = data.debt_buckets.map((b, i) => ({ ...b, color: DEBT_COLORS[i] }));
          const gap = t.given - t.collected;

          return (
            <>
              <div className={`insight-verdict insight-verdict--${gap > 0 ? 'watch' : 'healthy'}`}>
                <p>
                  <strong>
                    {gap > 0
                      ? `Customers took ${formatShort(gap)} more credit than they paid back in ${monthLabel(data.month)}.`
                      : `Customers paid back ${formatShort(-gap)} more than they took in ${monthLabel(data.month)}.`}
                  </strong>
                  {' '}Over 90 days old: {formatShort(t.aging.d90_plus)} of the {formatShort(t.outstanding)} owed today.
                </p>
              </div>

              <div className="reports-kpi-strip">
                <Kpi label="Credit given" value={formatShort(t.given)} title={formatTSh(t.given)} tone="bank">
                  <Delta value={t.given_change_pct} goodWhen="none" suffix={comparison} />
                </Kpi>
                <Kpi label="Credit collected" value={formatShort(t.collected)} title={formatTSh(t.collected)} tone="profit">
                  <Delta value={t.collected_change_pct} suffix={comparison} />
                </Kpi>
                <Kpi label="Collected for each TSh 100 given" value={t.collection_rate_pct == null ? '—' : `TSh ${Math.round(t.collection_rate_pct)}`} tone="revenue">
                  Below 100 means debt is growing
                </Kpi>
                <Kpi label="Owed today" value={formatShort(t.outstanding)} title={formatTSh(t.outstanding)} tone="expense">
                  {formatShort(t.collected_unpaid)} is on clothes already taken
                </Kpi>
              </div>

              <Panel title="Credit by month" lead="Bars show credit given and collected. The line shows what customers owed when each month closed.">
                <Chart
                  label="Credit given, credit collected and balance owed by month"
                  data={data.monthly}
                  xKey="month"
                  xFormat={monthLabel}
                  valueFormat={formatTSh}
                  series={[
                    { key: 'given', name: 'Credit given', color: CHART_COLORS.info },
                    { key: 'collected', name: 'Credit collected', color: CHART_COLORS.good },
                    { key: 'balance', name: 'Owed at month end', color: CHART_COLORS.accent, type: 'line' },
                  ]}
                />
              </Panel>

              <Panel
                title={`Branches in ${monthLabel(data.month)}`}
                lead={`Changes are ${comparison}.`}
                actions={
                  <Button
                    size="sm"
                    disabled={data.branches.length === 0}
                    onClick={() => exportCSV(
                      data.branches,
                      [
                        { key: 'branch_name', label: 'Branch' }, { key: 'given', label: 'Credit given' }, { key: 'given_prev', label: 'Given, previous month' },
                        { key: 'collected', label: 'Credit collected' }, { key: 'collected_prev', label: 'Collected, previous month' },
                        { key: 'collection_rate_pct', label: 'Collection rate %' }, { key: 'outstanding', label: 'Owed now' },
                      ],
                      `credit-branches-${data.month}.csv`,
                      scopeLabel
                    )}
                  >
                    Export CSV
                  </Button>
                }
              >
                <TableScroll label="Credit by branch">
                  <thead>
                    <tr>
                      <th scope="col">Branch</th><th scope="col" className="num">Given</th><th scope="col" className="num">Change</th>
                      <th scope="col" className="num">Collected</th><th scope="col" className="num">Change</th><th scope="col" className="num">Collected vs given</th>
                      <th scope="col" className="num">Owed now</th><th scope="col">Age of debt</th><th scope="col" className="num">Over 90 days</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.branches.map((b) => (
                      <tr key={b.branch_id ?? 'none'}>
                        <td>{b.branch_name}</td>
                        <td className="num">{formatTSh(b.given)}</td>
                        <td className="num"><Delta value={b.given_change_pct} goodWhen="none" /></td>
                        <td className="num">{formatTSh(b.collected)}</td>
                        <td className="num"><Delta value={b.collected_change_pct} /></td>
                        <td className="num">{formatPct(b.collection_rate_pct)}</td>
                        <td className="num"><strong>{formatTSh(b.outstanding)}</strong></td>
                        <td><ShareBar label={`${b.branch_name} debt by age`} parts={buckets.map((x) => ({ ...x, value: b.aging[x.key] }))} /></td>
                        <td className="num">{formatTSh(b.aging.d90_plus)}</td>
                      </tr>
                    ))}
                  </tbody>
                </TableScroll>
                <Legend items={buckets} />
              </Panel>

              <Panel
                title="Six months by branch"
                actions={
                  <div className="insight-toggle" role="group" aria-label="Figure to show">
                    {[['collected', 'Collected'], ['given', 'Given']].map(([key, label]) => (
                      <button type="button" key={key} aria-pressed={matrix === key} onClick={() => setMatrix(key)}>{label}</button>
                    ))}
                  </div>
                }
              >
                <TableScroll label={`Credit ${matrix} by branch and month`}>
                  <thead>
                    <tr>
                      <th scope="col">Branch</th>
                      {data.months.map((m) => <th scope="col" key={m} className="num">{monthLabel(m)}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {data.branches.map((b) => (
                      <tr key={b.branch_id ?? 'none'}>
                        <td>{b.branch_name}</td>
                        {data.months.map((m) => <td key={m} className="num">{b.by_month[m][matrix] ? formatTSh(b.by_month[m][matrix]) : '—'}</td>)}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th scope="row">Total</th>
                      {data.months.map((m) => <td key={m} className="num">{formatTSh(t.by_month[m][matrix])}</td>)}
                    </tr>
                  </tfoot>
                </TableScroll>
              </Panel>

              <CustomerSegments data={data} scopeLabel={scopeLabel} versus={versus} />
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
