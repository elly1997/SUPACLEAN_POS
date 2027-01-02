import React, { useState } from 'react';
import { getBankDeposits, getDailyProfitReport, getFinancialReport, unreconcileDailyCash } from '../../api/api';
import { Button } from '../../components/ui';
import { getBusinessTodayYmd } from '../../utils/businessDate';
import {
  CHART_COLORS, Chart, Kpi, Panel, PeriodBar, ReportBody, TableScroll,
  addDays, dayLabel, exportCSV, formatTSh, monthLabel, monthRange, recentMonths, useReport,
} from './shared';

const WEEK = 7;
/** Longer periods are listed by month: a year of days would be slow to load and hard to read. */
const MAX_DAILY_DAYS = 92;
const MAX_DEPOSITS = 100;

const isReconciled = (row) => [true, 1, '1', 'true'].includes(row.is_reconciled);
const amount = (v) => parseFloat(v) || 0;
const weekday = (ymd) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
const daysIn = ({ start, end }) => Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;

const lastWeek = () => {
  const today = getBusinessTodayYmd();
  return { start: addDays(today, 1 - WEEK), end: today };
};

const closingPresets = () => {
  const today = getBusinessTodayYmd();
  const year = Number(today.slice(0, 4));
  const [thisMonth, previousMonth] = recentMonths(2);
  return [
    { label: 'Last 7 days', ...lastWeek() },
    { label: 'This month', ...monthRange(thisMonth) },
    { label: 'Last month', ...monthRange(previousMonth) },
    { label: 'This year', start: `${year}-01-01`, end: today },
    { label: `Last year (${year - 1})`, start: `${year - 1}-01-01`, end: `${year - 1}-12-31` },
  ];
};

function Profit({ value }) {
  return <span className={amount(value) >= 0 ? 'reports-num-pos' : 'reports-num-neg'}>{formatTSh(value)}</span>;
}

function ReverseDialog({ row, onClose, onDone, showToast }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await unreconcileDailyCash(row.date, { branch_id: Number(row.branch_id), reason: reason.trim() || undefined });
      showToast('Reconciliation reversed. The branch can correct entries and reconcile again in Cash Management.', 'success');
      onDone();
    } catch (e) {
      showToast(e.response?.data?.error || e.message || 'Could not reverse reconciliation', 'error');
      setBusy(false);
    }
  };
  return (
    <div className="reports-modal-overlay" onClick={() => !busy && onClose()} role="dialog" aria-modal="true" aria-labelledby="unreconcile-title">
      <div className="reports-modal" onClick={(e) => e.stopPropagation()}>
        <h3 id="unreconcile-title">Reverse reconciliation?</h3>
        <p className="reports-modal-body">
          Unlock <strong>{row.date}</strong> for <strong>{row.branch_name}</strong> so managers can add missing expenses,
          payments, or book sales, then reconcile again. An audit line is added to the daily summary notes.
        </p>
        <label htmlFor="unreconcile-reason" className="reports-modal-label">Reason (optional)</label>
        <textarea
          id="unreconcile-reason"
          className="reports-modal-textarea"
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Branch forgot to record an expense for this date"
          disabled={busy}
        />
        <div className="reports-modal-actions">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={busy}>{busy ? 'Working…' : 'Reverse reconciliation'}</Button>
        </div>
      </div>
    </div>
  );
}

/** The branches behind one day, loaded only when that day is opened. */
function DayBranches({ date, isAdmin, onReverse }) {
  const report = useReport(() => getDailyProfitReport(date, date), date);
  return (
    <ReportBody report={report} name="branches">
      {(rows) => (
        <TableScroll label={`Branches on ${date}`}>
          <thead>
            <tr>
              <th scope="col">Branch</th><th scope="col">Status</th><th scope="col" className="num">Revenue</th>
              <th scope="col" className="num">Expenses</th><th scope="col" className="num">Profit</th>
              {isAdmin && <th scope="col">Action</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={row.branch_id ?? `none-${i}`}>
                <td>{row.branch_name || '—'}</td>
                <td><span className={isReconciled(row) ? 'reports-reconciled-pill' : 'reports-pending-pill'}>{isReconciled(row) ? 'Reconciled' : 'Open'}</span></td>
                <td className="num">{formatTSh(row.revenue)}</td>
                <td className="num">{formatTSh(row.expenses)}</td>
                <td className="num"><Profit value={row.profit} /></td>
                {isAdmin && (
                  <td>{isReconciled(row) && row.branch_id != null ? <Button size="sm" onClick={() => onReverse(row)}>Reverse</Button> : '—'}</td>
                )}
              </tr>
            ))}
          </tbody>
        </TableScroll>
      )}
    </ReportBody>
  );
}

function Deposits({ range }) {
  const report = useReport(() => getBankDeposits({ start_date: range.start, end_date: range.end }), `${range.start}:${range.end}`);
  return (
    <ReportBody report={report} name="bank deposits">
      {(payload) => {
        const deposits = Array.isArray(payload) ? payload : [];
        if (deposits.length === 0) return <p className="reports-empty-inline">No bank deposits in this period.</p>;
        return (
          <div className="insight-limited">
            <p className="insight-lead">
              {formatTSh(deposits.reduce((s, d) => s + amount(d.amount), 0))} in {deposits.length.toLocaleString()} deposits.
              {deposits.length > MAX_DEPOSITS && ` The latest ${MAX_DEPOSITS} are listed.`}
            </p>
            <TableScroll label="Bank deposits">
              <thead>
                <tr><th scope="col">Date</th><th scope="col">Account</th><th scope="col" className="num">Amount</th><th scope="col">Reference</th></tr>
              </thead>
              <tbody>
                {deposits.slice(0, MAX_DEPOSITS).map((d) => (
                  <tr key={d.id}>
                    <td>{d.date}</td>
                    <td>{d.bank_account_name || d.bank_name || '—'}</td>
                    <td className="num">{formatTSh(d.amount)}</td>
                    <td>{d.reference_number || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </TableScroll>
          </div>
        );
      }}
    </ReportBody>
  );
}

/**
 * Opens on the last week. Only one row per day (or month) is loaded; the branches of a day
 * and the bank deposits are fetched when someone asks for them.
 */
export default function ClosingsReport({ withDeposits, isAdmin, scopeLabel, showToast }) {
  const [range, setRange] = useState(lastWeek);
  const [extraWeeks, setExtraWeeks] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [openDay, setOpenDay] = useState(null);
  const [dayVersion, setDayVersion] = useState(0);
  const [showDeposits, setShowDeposits] = useState(false);
  const [reversing, setReversing] = useState(null);

  const week = lastWeek();
  const isRecent = range.start === week.start && range.end === week.end;
  const period = isRecent ? { start: addDays(range.start, -WEEK * extraWeeks), end: range.end } : range;
  const byMonth = !isRecent && daysIn(range) > MAX_DAILY_DAYS;
  const report = useReport(
    () => getFinancialReport(period.start, period.end, byMonth ? 'month' : 'day'),
    `${period.start}:${period.end}:${byMonth}`
  );

  const changeRange = (next) => {
    setRange({ start: next.start, end: next.end });
    setExtraWeeks(0);
    setShowAll(false);
    setOpenDay(null);
  };

  return (
    <>
      {reversing && (
        <ReverseDialog
          row={reversing}
          showToast={showToast}
          onClose={() => setReversing(null)}
          onDone={() => {
            setReversing(null);
            setDayVersion((v) => v + 1);
            report.reload();
          }}
        />
      )}
      <PeriodBar range={range} onChange={changeRange} presets={closingPresets()} />
      <ReportBody report={report} name="daily closings">
        {(data) => {
          const rows = data.data || [];
          const totals = data.totals || {};
          const monthly = data.period === 'month';
          const open = amount(totals.days_count) - amount(totals.reconciled_days);
          const limited = !isRecent && !monthly && !showAll;
          const visible = limited ? rows.slice(0, WEEK) : rows;
          const hidden = rows.length - visible.length;
          // Stop offering earlier weeks once the oldest one loaded turns out to be empty.
          const mayHaveEarlier = isRecent && (extraWeeks === 0 || rows.some((r) => r.period < addDays(period.start, WEEK)));
          const chartRows = rows.filter((r) => amount(r.reconciled_days) > 0).reverse().map((r) => ({
            period: r.period, revenue: amount(r.total_revenue), expenses: amount(r.total_expenses),
          }));

          if (rows.length === 0 && !isRecent) {
            return <p className="reports-empty-inline">No daily closings were recorded in this period.</p>;
          }
          return (
            <>
              <div className="reports-kpi-strip">
                <Kpi label="Revenue" value={formatTSh(totals.total_revenue)} tone="revenue">
                  Cash {formatTSh(totals.cash_revenue)} · Book {formatTSh(totals.book_revenue)} · Card and M-Pesa {formatTSh(totals.digital_revenue)}
                </Kpi>
                <Kpi label="Expenses" value={formatTSh(totals.total_expenses)} tone="expense">{totals.expense_ratio_pct ?? 0}% of revenue</Kpi>
                <Kpi label="Profit" value={formatTSh(totals.total_profit)} tone="profit">{totals.profit_margin_pct ?? 0}% margin</Kpi>
                <Kpi label="Still to reconcile" value={open.toLocaleString()} tone="bank">of {amount(totals.days_count).toLocaleString()} branch closings</Kpi>
              </div>

              <Panel
                title={monthly ? 'Closings by month' : 'Closings by day'}
                lead={`${dayLabel(period.start)} – ${dayLabel(period.end)} ${period.end.slice(0, 4)}. Only reconciled closings are counted, so figures can be lower than in the other reports. Company-wide bank payments such as payroll belong to no branch and are left out. ${monthly ? 'Open a month to see its days.' : 'Open a day to see its branches.'}`}
                actions={
                  <Button
                    size="sm"
                    disabled={rows.length === 0}
                    onClick={() => exportCSV(
                      rows,
                      [
                        { key: 'period', label: 'Period' }, { key: 'total_revenue', label: 'Revenue' }, { key: 'total_expenses', label: 'Expenses' },
                        { key: 'profit', label: 'Profit' }, { key: 'reconciled_days', label: 'Reconciled' }, { key: 'days_count', label: 'Closings' },
                      ],
                      `closings-${period.start}-${period.end}.csv`,
                      scopeLabel
                    )}
                  >
                    Export CSV
                  </Button>
                }
              >
                {chartRows.length > 1 && (
                  <Chart
                    label="Reconciled revenue and expenses"
                    data={chartRows}
                    xKey="period"
                    xFormat={monthly ? monthLabel : dayLabel}
                    valueFormat={formatTSh}
                    height={220}
                    series={[
                      { key: 'revenue', name: 'Revenue', color: CHART_COLORS.good },
                      { key: 'expenses', name: 'Expenses', color: CHART_COLORS.bad },
                    ]}
                  />
                )}
                {rows.length === 0 ? (
                  <p className="reports-empty-inline">No daily closings in the last {WEEK * (extraWeeks + 1)} days.</p>
                ) : (
                  <TableScroll label={monthly ? 'Closings by month' : 'Closings by day'}>
                    <thead>
                      <tr>
                        <th scope="col">{monthly ? 'Month' : 'Day'}</th>
                        <th scope="col" className="num">Revenue</th><th scope="col" className="num">Expenses</th>
                        <th scope="col" className="num">Profit</th><th scope="col" className="num">Reconciled</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((r) => {
                        const isOpen = !monthly && openDay === r.period;
                        const pending = amount(r.reconciled_days) === 0;
                        return (
                          <React.Fragment key={r.period}>
                            <tr>
                              <td>
                                <button
                                  type="button"
                                  className="reports-inline-link"
                                  aria-expanded={monthly ? undefined : isOpen}
                                  onClick={() => (monthly ? changeRange(monthRange(r.period)) : setOpenDay(isOpen ? null : r.period))}
                                >
                                  {monthly ? monthLabel(r.period) : `${isOpen ? '▾' : '▸'} ${weekday(r.period)} ${dayLabel(r.period)}`}
                                </button>
                              </td>
                              <td className="num">{pending ? '—' : formatTSh(r.total_revenue)}</td>
                              <td className="num">{pending ? '—' : formatTSh(r.total_expenses)}</td>
                              <td className="num">{pending ? '—' : <Profit value={r.profit} />}</td>
                              <td className="num">{pending ? 'None yet' : `${r.reconciled_days} of ${r.days_count}`}</td>
                            </tr>
                            {isOpen && (
                              <tr className="insight-nested">
                                <td colSpan={5}><DayBranches key={dayVersion} date={r.period} isAdmin={isAdmin} onReverse={setReversing} /></td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </TableScroll>
                )}
                {mayHaveEarlier && (
                  <div className="insight-more">
                    <Button disabled={report.loading} onClick={() => setExtraWeeks((n) => n + 1)}>
                      {report.loading ? 'Loading…' : 'Show 7 more days'}
                    </Button>
                  </div>
                )}
                {hidden > 0 && (
                  <div className="insight-more">
                    <Button onClick={() => setShowAll(true)}>Show the other {hidden} days</Button>
                  </div>
                )}
              </Panel>

              {withDeposits && (
                <Panel
                  title="Bank deposits"
                  actions={
                    <Button size="sm" aria-expanded={showDeposits} onClick={() => setShowDeposits((v) => !v)}>
                      {showDeposits ? 'Hide deposits' : 'Show deposits'}
                    </Button>
                  }
                >
                  {showDeposits && <Deposits range={period} />}
                </Panel>
              )}
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
