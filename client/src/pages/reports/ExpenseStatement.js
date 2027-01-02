import React, { Fragment, useEffect, useState } from 'react';
import { getExpenseStatement } from '../../api/api';
import { Button } from '../../components/ui';
import {
  Kpi, Panel, ReportBody, TableScroll, exportExcel, formatShort, formatTSh, monthLabel, recentMonths, useReport,
} from './shared';

const PAGE_SIZE = 10;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayText = (ymd) => `${WEEKDAYS[new Date(`${ymd}T00:00:00Z`).getUTCDay()]} ${Number(ymd.slice(8, 10))}`;
const paidBy = (e) => {
  if (e.payment_source === 'bank') return e.account_name ? `Bank · ${e.account_name}` : 'Bank';
  if (e.payment_source === 'mpesa') return e.account_name ? `M-Pesa · ${e.account_name}` : 'M-Pesa';
  return 'Cash';
};
const describe = (e) => [e.employee, e.description].filter(Boolean).join(' · ');

const COLUMNS = [
  { key: 'date', label: 'Date' }, { key: 'branch_name', label: 'Branch' }, { key: 'what', label: 'Description' },
  { key: 'paid', label: 'Paid by' }, { key: 'reference', label: 'Reference' }, { key: 'recorded_by', label: 'Recorded by' },
  { key: 'status', label: 'Day' }, { key: 'amount', label: 'Amount' }, { key: 'running_total', label: 'Running total for the month' },
];

function Entries({ data, name, scopeLabel, onMore, exporting, onExport }) {
  const period = data.month ? monthLabel(data.month) : 'all months';
  const monthTotals = data.month_totals || {};
  if (data.total_entries === 0) {
    return <p className="reports-empty-inline">No {name} expenses were recorded for {period}.</p>;
  }

  return (
    <>
      <div className="reports-kpi-strip insight-kpis-4">
        <Kpi label={`Spent on ${name}`} value={formatShort(data.amount)} title={formatTSh(data.amount)} tone="expense">{period}</Kpi>
        <Kpi label="Entries" value={data.total_entries.toLocaleString()}>
          {data.total_entries ? `${formatShort(data.amount / data.total_entries)} each on average` : 'None match'}
        </Kpi>
        <Kpi label="Days recorded" value={data.days.toLocaleString()} tone="bank">
          {data.days ? `${formatShort(data.amount / data.days)} per day recorded` : '—'}
        </Kpi>
        <Kpi label="On days not reconciled" value={data.unreconciled_count.toLocaleString()}>
          {data.unreconciled_count ? `${formatShort(data.unreconciled_amount)} of this statement` : 'Every day is reconciled'}
        </Kpi>
      </div>

      {data.branches.length > 1 && (
        <div className="insight-branch-chips" role="group" aria-label="Spent by branch">
          {data.branches.map((b) => (
            <button type="button" key={b.key} aria-pressed={scopeLabel.branch === b.key} onClick={() => scopeLabel.setBranch(scopeLabel.branch === b.key ? '' : b.key)}>
              <span>{b.name}</span>
              <strong>{formatShort(b.amount)}</strong>
              <small>{b.entries} {b.entries === 1 ? 'entry' : 'entries'}</small>
            </button>
          ))}
        </div>
      )}

      <div className="insight-statement">
        <TableScroll label={`${name} statement`}>
          <thead>
            <tr>
              <th scope="col">Day</th><th scope="col">Branch</th><th scope="col">Description</th>
              <th scope="col" className="num">Amount</th><th scope="col" className="num">Running total</th>
            </tr>
          </thead>
          <tbody>
            {data.entries.map((e, i) => (
              <Fragment key={e.id}>
                {!data.month && data.entries[i - 1]?.month !== e.month && (
                  <tr className="insight-statement-month">
                    <th scope="rowgroup" colSpan={3}>{monthLabel(e.month)}</th>
                    <td className="num" colSpan={2}>{formatTSh(monthTotals[e.month])}</td>
                  </tr>
                )}
                <tr>
                  <td className="insight-nowrap">
                    {dayText(e.date)}
                    {!e.reconciled && e.branch_id != null && <small className="insight-sub insight-warn">Not reconciled</small>}
                  </td>
                  <td>{e.branch_name}</td>
                  <td className="insight-statement-what">
                    {describe(e) || <span className="reports-cell-muted">No description</span>}
                    <small className="insight-sub">
                      {[e.payment_source !== 'cash' && paidBy(e), e.reference && `Ref ${e.reference}`, e.recorded_by && `By ${e.recorded_by}`].filter(Boolean).join(' · ')}
                    </small>
                  </td>
                  <td className="num"><strong>{formatTSh(e.amount)}</strong></td>
                  <td className="num">{formatTSh(e.running_total)}</td>
                </tr>
              </Fragment>
            ))}
          </tbody>
          {data.month && (
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>Total for {period}</th>
                <td className="num" colSpan={2}>{formatTSh(data.amount)}</td>
              </tr>
            </tfoot>
          )}
        </TableScroll>
      </div>
      {data.has_more && (
        <div className="insight-more">
          <Button onClick={onMore}>View more lines</Button>
        </div>
      )}
      <p className="reports-table-cap">
        Showing {data.entries.length.toLocaleString()} of {data.total_entries.toLocaleString()}.{' '}
        <button type="button" className="reports-inline-link" disabled={exporting} onClick={onExport}>
          {exporting ? 'Preparing Excel…' : 'Export Excel'}
        </button>
        {' '}for every matching entry.
      </p>
    </>
  );
}

function Loaded({ category, month, name, scopeLabel, filters }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [exporting, setExporting] = useState(false);
  useEffect(() => { setLimit(PAGE_SIZE); }, [category, month, filters.branch, filters.search, filters.reconciledOnly]);
  const report = useReport(
    () => getExpenseStatement(category, month, {
      limit,
      branch: filters.branch || undefined,
      q: filters.search.trim() || undefined,
      reconciled: filters.reconciledOnly ? '1' : undefined,
    }),
    `${category}|${month}|${filters.branch}|${filters.search}|${filters.reconciledOnly}|${limit}`
  );

  const exportAll = async () => {
    setExporting(true);
    try {
      const res = await getExpenseStatement(category, month, {
        all: '1',
        branch: filters.branch || undefined,
        q: filters.search.trim() || undefined,
        reconciled: filters.reconciledOnly ? '1' : undefined,
      });
      const rows = (res.data.entries || []).map((e) => ({
        ...e,
        what: describe(e),
        paid: paidBy(e),
        status: e.reconciled ? 'Reconciled' : 'Not reconciled',
      }));
      await exportExcel(
        rows,
        COLUMNS,
        `${name.replace(/\W+/g, '-').toLowerCase()}-statement-${month || 'all-months'}`,
        scopeLabel
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <ReportBody report={report} name="statement">
      {(data) => (
        <Entries
          data={data}
          name={name}
          scopeLabel={{ branch: filters.branch, setBranch: filters.setBranch }}
          onMore={() => setLimit((n) => n + PAGE_SIZE)}
          exporting={exporting}
          onExport={exportAll}
        />
      )}
    </ReportBody>
  );
}

/** Every entry of one expense, ten lines at a time. The Excel sheet has the rest. */
export default function ExpenseStatement({ categories, months, category, month, onChange, scopeLabel, innerRef }) {
  const [branch, setBranch] = useState('');
  const [search, setSearch] = useState('');
  const [reconciledOnly, setReconciledOnly] = useState(false);
  const options = [...categories].sort((a, b) => a.category.localeCompare(b.category, undefined, { sensitivity: 'base' }));
  if (category && !options.some((c) => c.key === category)) options.push({ key: category, category });
  const name = options.find((c) => c.key === category)?.category || category;
  const monthOptions = [...new Set([...(months.length ? [...months].reverse() : recentMonths()), ...(month === 'all' ? [] : [month])])].sort().reverse();

  return (
    <Panel
      innerRef={innerRef}
      title={category ? `${name} statement` : 'Expense statement'}
      lead="Each time an expense was recorded, with the day and the branch that recorded it. The screen shows ten lines. Export Excel for the full statement."
    >
      <div className="reports-filter-bar insight-filters insight-toolbar">
        <label>
          Expense{' '}
          <select value={category} onChange={(e) => onChange({ category: e.target.value, month })}>
            <option value="">Choose an expense…</option>
            {options.map((c) => <option key={c.key} value={c.key}>{c.category}</option>)}
          </select>
        </label>
        <label>
          Month{' '}
          <select value={month} onChange={(e) => onChange({ category, month: e.target.value })}>
            <option value="all">All months</option>
            {monthOptions.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        </label>
      </div>
      {category ? (
        <>
          <div className="reports-filter-bar insight-filters">
            <input
              type="search"
              aria-label="Search this statement"
              placeholder="Search description or staff"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <label className="insight-check">
              <input type="checkbox" checked={reconciledOnly} onChange={(e) => setReconciledOnly(e.target.checked)} />
              Reconciled days only
            </label>
          </div>
          <Loaded
            category={category}
            month={month}
            name={name}
            scopeLabel={scopeLabel}
            filters={{ branch, setBranch, search, reconciledOnly }}
          />
        </>
      ) : <p className="reports-empty-inline">Choose an expense above to see its statement.</p>}
    </Panel>
  );
}
