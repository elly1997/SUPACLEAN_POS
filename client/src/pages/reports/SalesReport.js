import React from 'react';
import { getCouponSummary, getSalesReport } from '../../api/api';
import { Button } from '../../components/ui';
import { CHART_COLORS, Chart, Kpi, Panel, PeriodBar, ReportBody, TableScroll, dayLabel, exportCSV, formatTSh, useReport } from './shared';

const number = (v) => Number(v) || 0;

/** Coupons are extra detail, and only some roles may see them, so a failure there never blocks sales. */
async function loadSales(range) {
  const [sales, coupons] = await Promise.all([
    getSalesReport(range.start, range.end),
    getCouponSummary({ start_date: range.start, end_date: range.end }).catch(() => ({ data: null })),
  ]);
  return { ...sales, data: { days: sales.data || [], coupons: coupons.data } };
}

export default function SalesReport({ range, onRangeChange, scopeLabel }) {
  const report = useReport(() => loadSales(range), `${range.start}:${range.end}`);
  return (
    <>
      <PeriodBar range={range} onChange={onRangeChange} />
      <ReportBody report={report} name="sales">
        {({ days, coupons }) => {
          const total = (key) => days.reduce((s, d) => s + number(d[key]), 0);
          const revenue = total('total_revenue');
          const orders = total('total_orders');
          const usedCoupons = number(coupons?.summary?.orders_with_coupon);
          if (days.length === 0) return <p className="reports-empty-inline">No sales in this period.</p>;
          return (
            <>
              <div className="reports-kpi-strip">
                <Kpi label="Sales" value={formatTSh(revenue)} tone="revenue">over {days.length} days with sales</Kpi>
                <Kpi label="Orders" value={orders.toLocaleString()} tone="income">Each line on a receipt counts as one</Kpi>
                <Kpi label="Average order" value={formatTSh(revenue / orders)} tone="profit">{formatTSh(revenue / days.length)} a day</Kpi>
                <Kpi label="Already collected" value={formatTSh(total('collected_revenue'))} tone="bank">by value of clothes</Kpi>
              </div>
              <Panel
                title="Sales by date"
                actions={
                  <Button
                    size="sm"
                    onClick={() => exportCSV(
                      days,
                      [
                        { key: 'date', label: 'Date' }, { key: 'total_orders', label: 'Orders' }, { key: 'total_revenue', label: 'Total Revenue' },
                        { key: 'collected_revenue', label: 'Collected' }, { key: 'pending_orders', label: 'Pending' }, { key: 'ready_orders', label: 'Ready' },
                      ],
                      `sales-${range.start}-${range.end}.csv`,
                      scopeLabel
                    )}
                  >
                    Export CSV
                  </Button>
                }
              >
                <Chart
                  label="Sales by date"
                  data={[...days].reverse().map((d) => ({ date: d.date, revenue: number(d.total_revenue) }))}
                  xKey="date"
                  xFormat={dayLabel}
                  valueFormat={formatTSh}
                  height={260}
                  series={[{ key: 'revenue', name: 'Sales', color: CHART_COLORS.good }]}
                />
                <TableScroll label="Sales by date">
                  <thead>
                    <tr>
                      <th scope="col">Date</th><th scope="col" className="num">Orders</th><th scope="col" className="num">Sales</th>
                      <th scope="col" className="num">Collected</th><th scope="col" className="num">Pending</th><th scope="col" className="num">Ready</th>
                    </tr>
                  </thead>
                  <tbody>
                    {days.map((d) => (
                      <tr key={d.date}>
                        <td>{d.date}</td>
                        <td className="num">{d.total_orders}</td>
                        <td className="num">{formatTSh(d.total_revenue)}</td>
                        <td className="num">{formatTSh(d.collected_revenue)}</td>
                        <td className="num">{d.pending_orders}</td>
                        <td className="num">{d.ready_orders}</td>
                      </tr>
                    ))}
                  </tbody>
                </TableScroll>
              </Panel>
              {coupons && (
                <Panel
                  title="Coupons"
                  lead={usedCoupons > 0
                    ? `${usedCoupons.toLocaleString()} orders used a coupon, for ${formatTSh(coupons.summary.total_discount)} in discounts.`
                    : 'No coupons were used in this period.'}
                >
                  {coupons.top_coupons?.length > 0 && (
                    <TableScroll label="Coupons used">
                      <thead>
                        <tr><th scope="col">Coupon</th><th scope="col">Worth</th><th scope="col" className="num">Times used</th><th scope="col" className="num">Discount given</th></tr>
                      </thead>
                      <tbody>
                        {coupons.top_coupons.map((c) => (
                          <tr key={c.code}>
                            <td>{c.code}</td>
                            <td>{c.type === 'percent' ? `${number(c.value)}%` : formatTSh(c.value)}</td>
                            <td className="num">{number(c.times_applied).toLocaleString()}</td>
                            <td className="num">{formatTSh(c.discount_given)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </TableScroll>
                  )}
                </Panel>
              )}
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
