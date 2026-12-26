import React from 'react';
import { getBankingReport } from '../../api/api';
import { Button } from '../../components/ui';
import {
  CHART_COLORS, Chart, Delta, Kpi, Legend, Panel, PeriodBar, ReportBody, ShareBar, TableScroll,
  dayLabel, exportCSV, formatPct, formatShort, formatTSh, useReport,
} from './shared';

const CHANNELS = [
  { key: 'cash', label: 'Cash', color: CHART_COLORS.good },
  { key: 'mobile', label: 'Mobile money', color: CHART_COLORS.accent },
  { key: 'bank_transfer', label: 'Bank transfer or card', color: CHART_COLORS.info },
];

export default function BankingReport({ range, onRangeChange, scopeLabel }) {
  const report = useReport(() => getBankingReport(range.start, range.end), `${range.start}:${range.end}`);

  return (
    <>
      <PeriodBar range={range} onChange={onRangeChange} />
      <ReportBody report={report} name="banking report">
        {(data) => {
          const t = data.totals;
          const p = data.previous;
          const versus = `vs ${dayLabel(data.prev_start)} – ${dayLabel(data.prev_end)}`;
          const received = t.cash + t.mobile + t.bank_transfer;

          return (
            <>
              <div className="reports-kpi-strip insight-kpis--lead">
                <Kpi label={`Average banked per day, ${scopeLabel.toLowerCase() === 'all branches' ? 'all branches' : scopeLabel}`} value={formatTSh(t.deposits_per_day)} tone="bank">
                  <Delta value={t.deposits_change_pct} suffix={versus} />
                </Kpi>
                <Kpi label="Average mobile money per day" value={formatTSh(t.mobile_per_day)} tone="income">
                  <Delta value={t.mobile_change_pct} suffix={versus} />
                </Kpi>
                <Kpi label="Average cash received per day" value={formatTSh(t.cash_per_day)} tone="profit">
                  <Delta value={t.cash_change_pct} suffix={versus} />
                </Kpi>
                <Kpi label="Share of available cash banked" value={formatPct(t.banked_pct)} tone="revenue">
                  Previously {formatPct(p.banked_pct)}
                </Kpi>
              </div>
              <p className="insight-lead">
                {formatTSh(t.deposits)} banked in {t.deposit_count} deposits over {data.days} days ({dayLabel(data.start)} – {dayLabel(data.end)}).
                Money reached the bank on {t.deposit_days} of those days, averaging {formatTSh(t.deposits_per_banking_day)} each time.
                Daily averages count every day, including days with no banking.
              </p>

              <Panel title="Banked and received each day">
                <Chart
                  label="Daily bank deposits, cash received and mobile money"
                  data={data.daily}
                  xKey="day"
                  xFormat={dayLabel}
                  valueFormat={formatTSh}
                  height={300}
                  series={[
                    { key: 'deposits', name: 'Banked', color: CHART_COLORS.info },
                    { key: 'cash', name: 'Cash received', color: CHART_COLORS.good, type: 'line' },
                    { key: 'mobile', name: 'Mobile money', color: CHART_COLORS.accent, type: 'line' },
                  ]}
                />
              </Panel>

              <Panel title="How customers paid">
                <div className="insight-channels">
                  {CHANNELS.map((c) => (
                    <div key={c.key}>
                      <span className="reports-kpi-label">{c.label}</span>
                      <strong>{formatTSh(t[c.key])}</strong>
                      <small>
                        {received > 0 ? `${Math.round((t[c.key] / received) * 100)}% of money received` : 'Nothing received'} · {formatShort(t[c.key] / data.days)} a day
                      </small>
                    </div>
                  ))}
                </div>
                <ShareBar label="Money received by channel" parts={CHANNELS.map((c) => ({ ...c, value: t[c.key] }))} />
                <Legend items={CHANNELS} />
              </Panel>

              <Panel
                title="Branches"
                actions={
                  <Button
                    size="sm"
                    disabled={data.branches.length === 0}
                    onClick={() => exportCSV(
                      data.branches,
                      [
                        { key: 'branch_name', label: 'Branch' }, { key: 'deposits', label: 'Banked' }, { key: 'deposits_per_day', label: 'Banked per day' },
                        { key: 'deposit_days', label: 'Days banked' }, { key: 'mobile', label: 'Mobile money' }, { key: 'mobile_per_day', label: 'Mobile money per day' },
                        { key: 'cash', label: 'Cash received' }, { key: 'cash_expenses', label: 'Cash expenses' },
                        { key: 'bankable_cash', label: 'Cash available to bank' }, { key: 'not_banked', label: 'Not banked' },
                      ],
                      `banking-${data.start}-to-${data.end}.csv`,
                      scopeLabel
                    )}
                  >
                    Export CSV
                  </Button>
                }
              >
                {data.branches.length === 0 ? (
                  <p className="reports-empty-inline">No banking or payments in this period.</p>
                ) : (
                  <TableScroll label="Banking by branch">
                    <thead>
                      <tr>
                        <th scope="col">Branch</th><th scope="col" className="num">Banked per day</th><th scope="col" className="num">Mobile per day</th>
                        <th scope="col" className="num">Total banked</th><th scope="col" className="num">Days banked</th>
                        <th scope="col" className="num">Cash received</th><th scope="col" className="num">Cash expenses</th>
                        <th scope="col" className="num">Not banked</th><th scope="col" className="num">Share banked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...data.branches, { ...t, branch_id: 'total', branch_name: 'All shown' }].map((b) => (
                        <tr key={b.branch_id ?? 'none'} className={b.branch_id === 'total' ? 'insight-total-row' : undefined}>
                          <td>{b.branch_name}</td>
                          <td className="num"><strong>{formatTSh(b.deposits_per_day)}</strong></td>
                          <td className="num">{formatTSh(b.mobile_per_day)}</td>
                          <td className="num">{formatTSh(b.deposits)}</td>
                          <td className="num">{b.deposit_days} of {data.days}</td>
                          <td className="num">{formatTSh(b.cash)}</td>
                          <td className="num">{formatTSh(b.cash_expenses)}</td>
                          <td className="num">{formatTSh(b.not_banked)}</td>
                          <td className="num">{formatPct(b.banked_pct)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </TableScroll>
                )}
                <p className="reports-table-cap">
                  Not banked is cash received, less cash expenses, less deposits. A minus figure, or more than 100% banked,
                  means cash from before this period was banked too. Mobile money goes straight to the branch wallet, so it is not part of this.
                </p>
              </Panel>
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
