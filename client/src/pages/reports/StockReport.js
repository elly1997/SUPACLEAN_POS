import React, { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getStockReport, getUncollectedReceipts } from '../../api/api';
import { Button, StatusBadge } from '../../components/ui';
import {
  AGE_COLORS, CHART_COLORS, Chart, Kpi, Legend, Panel, ReportBody, ShareBar, TableScroll,
  dayLabel, exportCSV, formatPct, formatShort, formatTSh, monthLabel, useReport,
} from './shared';

const HEALTH = {
  healthy: { label: 'Healthy', tone: 'success' },
  watch: { label: 'Watch', tone: 'warning' },
  critical: { label: 'Critical', tone: 'danger' },
};
const PAGE_SIZE = 25;
const branchKey = (id) => (id == null ? 'none' : String(id));

function HealthBadge({ health }) {
  const h = HEALTH[health] || HEALTH.healthy;
  return <StatusBadge tone={h.tone}>{h.label}</StatusBadge>;
}

function FollowUpList({ filters, setFilters, buckets, scopeLabel, innerRef }) {
  const list = useReport(getUncollectedReceipts, 'all');
  const [visible, setVisible] = useState(PAGE_SIZE);
  const receipts = list.data?.receipts;

  const branches = useMemo(() => {
    const map = new Map();
    for (const r of receipts || []) map.set(branchKey(r.branch_id), r.branch_name || 'No branch recorded');
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [receipts]);

  const matches = useMemo(() => {
    const text = filters.search.trim().toLowerCase();
    return (receipts || []).filter((r) =>
      (!filters.branch || branchKey(r.branch_id) === filters.branch)
      && (!filters.bucket || r.bucket === filters.bucket)
      && (!filters.stage || r.stage === filters.stage)
      && (!text || [r.receipt_number, r.customer_name, r.customer_phone].some((v) => String(v || '').toLowerCase().includes(text)))
    );
  }, [receipts, filters]);

  const change = (patch) => {
    setFilters((f) => ({ ...f, ...patch }));
    setVisible(PAGE_SIZE);
  };
  const totals = matches.reduce((t, r) => ({ value: t.value + r.value, unpaid: t.unpaid + r.unpaid }), { value: 0, unpaid: 0 });

  return (
    <Panel
      innerRef={innerRef}
      title="Uncollected clothes to follow up"
      lead="Every receipt still in the shop, oldest first."
      actions={
        <Button
          size="sm"
          disabled={matches.length === 0}
          onClick={() => exportCSV(
            matches.map((r) => ({ ...r, stage: r.stage === 'ready' ? 'Ready' : 'In process' })),
            [
              { key: 'receipt_number', label: 'Receipt' }, { key: 'customer_name', label: 'Customer' },
              { key: 'customer_phone', label: 'Phone' }, { key: 'branch_name', label: 'Branch' },
              { key: 'order_date', label: 'Received' }, { key: 'age_days', label: 'Days in shop' },
              { key: 'stage', label: 'Stage' }, { key: 'pieces', label: 'Pieces' },
              { key: 'value', label: 'Value' }, { key: 'unpaid', label: 'Unpaid' },
            ],
            `uncollected-stock-${list.data?.as_of}.csv`,
            scopeLabel
          )}
        >
          Export CSV
        </Button>
      }
    >
      <ReportBody report={list} name="receipts">
        {() => (
          <>
            <div className="reports-filter-bar insight-filters">
              {branches.length > 1 && (
                <select aria-label="Branch" value={filters.branch} onChange={(e) => change({ branch: e.target.value })}>
                  <option value="">All branches</option>
                  {branches.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
              )}
              <select aria-label="Time in shop" value={filters.bucket} onChange={(e) => change({ bucket: e.target.value })}>
                <option value="">Any age</option>
                {buckets.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
              </select>
              <select aria-label="Stage" value={filters.stage} onChange={(e) => change({ stage: e.target.value })}>
                <option value="">Any stage</option>
                <option value="ready">Ready for pickup</option>
                <option value="in_process">In process</option>
              </select>
              <input
                type="search"
                aria-label="Search receipts"
                placeholder="Receipt, customer or phone"
                value={filters.search}
                onChange={(e) => change({ search: e.target.value })}
              />
            </div>
            <p className="insight-lead" aria-live="polite">
              {matches.length.toLocaleString()} receipts · {formatTSh(totals.value)} in value · {formatTSh(totals.unpaid)} unpaid
            </p>
            {matches.length === 0 ? (
              <p className="reports-empty-inline">No receipts match these filters.</p>
            ) : (
              <TableScroll label="Uncollected receipts">
                <thead>
                  <tr>
                    <th scope="col">Receipt</th><th scope="col">Customer</th><th scope="col">Branch</th>
                    <th scope="col">Received</th><th scope="col" className="num">Days</th><th scope="col">Stage</th>
                    <th scope="col" className="num">Pieces</th><th scope="col" className="num">Value</th><th scope="col" className="num">Unpaid</th>
                  </tr>
                </thead>
                <tbody>
                  {matches.slice(0, visible).map((r) => (
                    <tr key={r.order_id}>
                      <td><Link to={`/orders?receipt=${encodeURIComponent(r.receipt_number)}`}>{r.receipt_number}</Link></td>
                      <td>
                        <div className="customer-cell">
                          <span>{r.customer_name || 'Unknown'}</span>
                          {r.customer_phone && <small><a href={`tel:${r.customer_phone}`}>{r.customer_phone}</a></small>}
                        </div>
                      </td>
                      <td>{r.branch_name || 'No branch recorded'}</td>
                      <td>{r.order_date}</td>
                      <td className="num">{r.age_days}</td>
                      <td>{r.stage === 'ready' ? 'Ready' : 'In process'}</td>
                      <td className="num">{r.pieces}</td>
                      <td className="num">{formatTSh(r.value)}</td>
                      <td className="num"><strong>{formatTSh(r.unpaid)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </TableScroll>
            )}
            {matches.length > visible && (
              <div className="insight-more">
                <Button onClick={() => setVisible((v) => v + PAGE_SIZE)}>
                  Show {Math.min(PAGE_SIZE, matches.length - visible)} more
                </Button>
              </div>
            )}
          </>
        )}
      </ReportBody>
    </Panel>
  );
}

export default function StockReport({ scopeLabel }) {
  const report = useReport(getStockReport, 'stock');
  const [filters, setFilters] = useState({ branch: '', bucket: '', stage: '', search: '' });
  const listRef = useRef(null);

  const openList = (patch) => {
    setFilters({ branch: '', bucket: '', stage: '', search: '', ...patch });
    listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <ReportBody report={report} name="stock report">
      {(data) => {
        const t = data.totals;
        if (t.receipts === 0) return <p className="reports-empty-inline">No clothes are waiting in this branch.</p>;
        const colors = data.buckets.map((b, i) => ({ ...b, color: AGE_COLORS[i] }));
        const maxBucket = Math.max(...colors.map((b) => t.buckets[b.key].value), 1);
        const first = data.monthly[0];
        const last = data.monthly[data.monthly.length - 1];

        return (
          <>
            <div className={`insight-verdict insight-verdict--${t.health}`}>
              <HealthBadge health={t.health} />
              <p>
                <strong>{formatShort(t.unpaid)} is still to be paid on clothes in the shop</strong>
                {t.cash_days != null && <>, equal to about {Math.round(t.cash_days)} days of income</>}.
                {' '}{formatPct(t.aged_share_pct)} of the stock by value is older than 30 days.
              </p>
            </div>

            <div className="reports-kpi-strip">
              <Kpi label="Stock in shop" value={formatShort(t.value)} title={formatTSh(t.value)} tone="revenue">
                {t.receipts.toLocaleString()} receipts · {t.pieces.toLocaleString()} pieces
              </Kpi>
              <Kpi label="Unpaid on stock" value={formatShort(t.unpaid)} title={formatTSh(t.unpaid)} tone="expense">
                Paid when customers collect
              </Kpi>
              <Kpi label="Older than 30 days" value={formatShort(t.aged_value)} title={formatTSh(t.aged_value)} tone="bank">
                {formatPct(t.aged_share_pct)} of stock value
              </Kpi>
              <Kpi label="Cleared, last 30 days" value={formatPct(t.clearance_pct)} tone="profit">
                {formatShort(t.collected_30d)} out · {formatShort(t.intake_30d)} in
              </Kpi>
            </div>

            <Panel
              title="Stock against cash flow"
              lead={`Stock went from ${formatShort(first.stock_value)} at the end of ${monthLabel(first.month)} to ${formatShort(last.stock_value)} now. When the line climbs faster than money received, work is being done but not paid for.`}
            >
              <Chart
                label="Monthly money received, expenses and stock value"
                data={data.monthly}
                xKey="month"
                xFormat={monthLabel}
                valueFormat={formatTSh}
                series={[
                  { key: 'money_received', name: 'Money received', color: CHART_COLORS.good },
                  { key: 'expenses', name: 'Expenses', color: CHART_COLORS.bad },
                  { key: 'stock_value', name: 'Stock at month end', color: CHART_COLORS.accent, type: 'line' },
                ]}
              />
            </Panel>

            <Panel title="How long clothes have been waiting" lead="Select an age to see its receipts.">
              <div className="insight-buckets">
                {colors.map((b) => {
                  const bucket = t.buckets[b.key];
                  return (
                    <button type="button" key={b.key} className="insight-bucket" onClick={() => openList({ bucket: b.key })}>
                      <span className="insight-bucket-label">{b.label}</span>
                      <strong>{formatShort(bucket.value)}</strong>
                      <span className="insight-bucket-track" aria-hidden="true">
                        <span style={{ width: `${(bucket.value / maxBucket) * 100}%`, background: b.color }} />
                      </span>
                      <small>{bucket.receipts.toLocaleString()} receipts · {formatShort(bucket.unpaid)} unpaid</small>
                    </button>
                  );
                })}
              </div>
            </Panel>

            <Panel title="Stock by branch" lead="Select a branch to see its receipts.">
              <TableScroll label="Stock by branch">
                <thead>
                  <tr>
                    <th scope="col">Branch</th><th scope="col">Status</th><th scope="col" className="num">Receipts</th>
                    <th scope="col" className="num">Value</th><th scope="col" className="num">Unpaid</th>
                    <th scope="col">Age of stock</th><th scope="col" className="num">Over 30 days</th>
                    <th scope="col" className="num">Days of income</th><th scope="col" className="num">Cleared, 30 days</th>
                  </tr>
                </thead>
                <tbody>
                  {data.branches.map((b) => (
                    <tr key={branchKey(b.branch_id)}>
                      <td>
                        <button type="button" className="reports-inline-link" onClick={() => openList({ branch: branchKey(b.branch_id) })}>
                          {b.branch_name}
                        </button>
                      </td>
                      <td><HealthBadge health={b.health} /></td>
                      <td className="num">{b.receipts.toLocaleString()}</td>
                      <td className="num">{formatTSh(b.value)}</td>
                      <td className="num">{formatTSh(b.unpaid)}</td>
                      <td>
                        <ShareBar label={`${b.branch_name} stock by age`} parts={colors.map((c) => ({ ...c, value: b.buckets[c.key].value }))} />
                      </td>
                      <td className="num">{formatPct(b.aged_share_pct)}</td>
                      <td className="num">{b.cash_days == null ? '—' : Math.round(b.cash_days)}</td>
                      <td className="num">{formatPct(b.clearance_pct)}</td>
                    </tr>
                  ))}
                </tbody>
              </TableScroll>
              <Legend items={colors} />
              <p className="reports-table-cap">
                Critical: at least 50% of stock value is over 30 days old, or the unpaid amount equals 30 or more days of income.
                Watch: at least 25%, or 14 days. Income is the branch&apos;s average over the last 30 days, so a new branch can look worse than it is.
              </p>
            </Panel>

            <Panel title="Clothes in and out each week" lead="When more comes in than goes out, stock is piling up. The latest week is still running.">
              <Chart
                label="Weekly value of clothes received and collected"
                data={data.weekly_flow}
                xKey="week"
                xFormat={(w) => `Week of ${dayLabel(w)}`}
                valueFormat={formatTSh}
                height={240}
                series={[
                  { key: 'intake', name: 'Received', color: CHART_COLORS.info },
                  { key: 'collected', name: 'Collected', color: CHART_COLORS.good },
                ]}
              />
            </Panel>

            <FollowUpList innerRef={listRef} filters={filters} setFilters={setFilters} buckets={data.buckets} scopeLabel={scopeLabel} />
          </>
        );
      }}
    </ReportBody>
  );
}
