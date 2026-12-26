import React, { useState } from 'react';
import { getCustomerReport, getRetentionReport } from '../../api/api';
import { Button } from '../../components/ui';
import { POINT_EARN_SPEND_TSH, POINT_VALUE_TSH } from '../../utils/loyaltyPoints';
import {
  CHART_COLORS, Chart, Kpi, MonthPicker, Panel, ReportBody, TableScroll,
  exportCSV, formatPct, formatTSh, monthLabel, useReport,
} from './shared';

const PAGE_SIZE = 25;

function Retention({ month, scopeLabel }) {
  const report = useReport(() => getRetentionReport(month), month);
  const [visible, setVisible] = useState(PAGE_SIZE);
  return (
    <ReportBody report={report} name="customer retention">
      {(data) => {
        const c = data.current;
        const p = data.previous;
        const prev = monthLabel(data.prev_month);
        return (
          <>
            <div className="reports-kpi-strip">
              <Kpi label="Customers this month" value={c.customers.toLocaleString()} tone="revenue">
                {p.customers.toLocaleString()} in {prev}{data.is_partial && ` to day ${data.cutoff_day}`}
              </Kpi>
              <Kpi label="Came back" value={formatPct(c.retention_pct)} tone="profit">
                {c.retained.toLocaleString()} of {c.previous_customers.toLocaleString()} from {prev} · was {formatPct(p.retention_pct)}
              </Kpi>
              <Kpi label={data.is_partial ? 'Not back yet' : 'Did not come back'} value={c.missing.toLocaleString()} tone="expense">
                customers from {prev}
              </Kpi>
              <Kpi label="First visit" value={c.new_customers.toLocaleString()} tone="income">
                {p.new_customers.toLocaleString()} in {prev}{data.is_partial && ` to day ${data.cutoff_day}`}
              </Kpi>
            </div>
            <Panel title="Share of customers who came back" lead="Of everyone who came in one month, how many came again the next month.">
              <Chart
                label="Retention by month"
                data={data.monthly}
                xKey="month"
                xFormat={monthLabel}
                valueFormat={(v) => `${v}%`}
                height={220}
                series={[{ key: 'retention_pct', name: 'Came back', color: CHART_COLORS.good, type: 'line' }]}
              />
            </Panel>
            <Panel
              title={data.is_partial ? `${prev} customers not back yet` : `${prev} customers who did not come back in ${monthLabel(data.month)}`}
              lead={`Biggest spenders first${c.missing > data.missing.length ? `; the list covers the top ${data.missing.length} of ${c.missing.toLocaleString()}` : ''}. Many customers do not come every month, so treat this as a list to check on.`}
              actions={
                <Button
                  size="sm"
                  disabled={data.missing.length === 0}
                  onClick={() => exportCSV(
                    data.missing,
                    [
                      { key: 'name', label: 'Customer' }, { key: 'phone', label: 'Phone' }, { key: 'receipts', label: `Receipts in ${prev}` },
                      { key: 'spent', label: `Spent in ${prev}` }, { key: 'last_visit', label: 'Last visit' },
                    ],
                    `customers-not-back-${data.month}.csv`,
                    scopeLabel
                  )}
                >
                  Export CSV
                </Button>
              }
            >
              {data.missing.length === 0 ? (
                <p className="reports-empty-inline">Everyone from {prev} came back.</p>
              ) : (
                <TableScroll label="Customers not back">
                  <thead>
                    <tr>
                      <th scope="col">Customer</th><th scope="col">Phone</th><th scope="col" className="num">Receipts in {prev}</th>
                      <th scope="col" className="num">Spent in {prev}</th><th scope="col">Last visit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.missing.slice(0, visible).map((m) => (
                      <tr key={m.id}>
                        <td>{m.name}</td>
                        <td>{m.phone ? <a href={`tel:${m.phone}`}>{m.phone}</a> : '—'}</td>
                        <td className="num">{m.receipts}</td>
                        <td className="num">{formatTSh(m.spent)}</td>
                        <td>{m.last_visit}</td>
                      </tr>
                    ))}
                  </tbody>
                </TableScroll>
              )}
              {data.missing.length > visible && (
                <div className="insight-more">
                  <Button onClick={() => setVisible((v) => v + PAGE_SIZE)}>Show {Math.min(PAGE_SIZE, data.missing.length - visible)} more</Button>
                </div>
              )}
            </Panel>
          </>
        );
      }}
    </ReportBody>
  );
}

function TopCustomers({ month, scopeLabel }) {
  const [year, monthNumber] = month.split('-');
  const report = useReport(() => getCustomerReport({ month: String(Number(monthNumber)), year }), month);
  return (
    <ReportBody report={report} name="loyalty points">
      {(payload) => {
        const customers = Array.isArray(payload) ? payload : payload.customers || [];
        const summary = payload.summary;
        return (
          <Panel
            title="Top customers by loyalty points"
            lead={`1 point for every TSh ${POINT_EARN_SPEND_TSH.toLocaleString()} collected per receipt, plus tier bonuses. Each point is worth TSh ${POINT_VALUE_TSH.toLocaleString()}. Points reset every 1 January.`}
            actions={
              <Button
                size="sm"
                disabled={customers.length === 0}
                onClick={() => exportCSV(
                  customers,
                  [
                    { key: 'name', label: 'Customer' }, { key: 'phone', label: 'Phone' }, { key: 'total_orders', label: 'Orders' }, { key: 'total_spent', label: 'Spent' },
                    { key: 'current_points', label: 'Points' }, { key: 'tier', label: 'Tier' }, { key: 'last_order_date', label: 'Last Order' },
                  ],
                  `customers-${month}.csv`,
                  scopeLabel
                )}
              >
                Export CSV
              </Button>
            }
          >
            {summary && (
              <p className="insight-lead">
                {Number(summary.customers_with_balance || 0).toLocaleString()} of this month&apos;s customers hold {Number(summary.liability_points || 0).toLocaleString()} points,
                worth about {formatTSh(summary.liability_tsh_estimate)} if redeemed. Points are shared across branches.
              </p>
            )}
            {customers.length === 0 ? (
              <p className="reports-empty-inline">No loyalty activity in {monthLabel(month)}.</p>
            ) : (
              <TableScroll label="Top customers by loyalty points">
                <thead>
                  <tr>
                    <th scope="col">Customer</th><th scope="col" className="num">Orders</th><th scope="col" className="num">Spent</th>
                    <th scope="col" className="num">Earned</th><th scope="col" className="num">Redeemed</th><th scope="col" className="num">Available</th>
                    <th scope="col">Tier</th><th scope="col">Last order</th>
                  </tr>
                </thead>
                <tbody>
                  {customers.slice(0, 20).map((c) => (
                    <tr key={c.id}>
                      <td><div className="customer-cell"><strong>{c.name}</strong><small>{c.phone}</small></div></td>
                      <td className="num">{c.total_orders ?? 0}</td>
                      <td className="num">{formatTSh(c.total_spent)}</td>
                      <td className="num">{c.monthly_points_earned ?? 0}</td>
                      <td className="num">{c.monthly_points_redeemed ?? 0}</td>
                      <td className="num"><strong>{c.current_points ?? 0}</strong></td>
                      <td><span className={`badge-compact badge-tier-${(c.tier || 'bronze').toLowerCase()}`}>{c.tier || 'Bronze'}</span></td>
                      <td>{c.last_order_date ? new Date(c.last_order_date).toLocaleDateString('en-GB') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </TableScroll>
            )}
          </Panel>
        );
      }}
    </ReportBody>
  );
}

export default function LoyaltyReport({ month, onMonthChange, scopeLabel }) {
  return (
    <>
      <div className="reports-filter-bar insight-toolbar">
        <MonthPicker month={month} onChange={onMonthChange} />
      </div>
      <Retention key={month} month={month} scopeLabel={scopeLabel} />
      <TopCustomers month={month} scopeLabel={scopeLabel} />
    </>
  );
}
