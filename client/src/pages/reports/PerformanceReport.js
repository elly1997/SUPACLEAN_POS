import React, { useState } from 'react';
import { getPerformanceReport } from '../../api/api';
import { Button } from '../../components/ui';
import {
  CHART_COLORS, Chart, Delta, Kpi, MonthPicker, Panel, ReportBody, TableScroll,
  dayLabel, exportCSV, formatPct, formatShort, formatTSh, monthLabel, useReport,
} from './shared';

/** `running` is the wording while the month can still change. */
const SUGGESTIONS = {
  raise: { label: 'Suggest bonus raise', running: 'Heading for a bonus raise', tone: 'good' },
  keep: { label: 'No bonus change', running: 'No bonus change so far', tone: 'level' },
  cut: { label: 'Suggest bonus cut', running: 'Heading for a bonus cut', tone: 'bad' },
  early: { label: 'Too early to suggest a bonus', running: 'Too early to suggest a bonus', tone: 'level' },
};
const suggestionText = (key, isPartial) => SUGGESTIONS[key]?.[isPartial ? 'running' : 'label'];
const STATUSES = {
  record: { label: 'New record', tone: 'good' },
  on_pace: { label: 'On pace for a record', tone: 'good' },
  behind: { label: 'Behind record', tone: 'bad' },
};
const MEASURES = [['deposits', 'Banked'], ['sales', 'Sales'], ['mobile', 'Mobile money']];

const perDay = (v) => `${formatShort(v)} per open day`;
const METRICS = [
  { key: 'deposits', label: 'Bank deposits', format: perDay },
  { key: 'mobile', label: 'Mobile money', format: perDay },
  { key: 'retention', label: 'Customers who came back', format: formatPct },
  { key: 'stock', label: 'Stock in shop', format: formatShort, goodWhen: 'down' },
];

/** What to look at before acting on a suggestion. */
const checkText = (c, { month, prevMonth }) => ({
  double_deposit: `Some deposits look entered twice, with the same amount saved again within two minutes: ${[
    c.amount > 0 && `${formatTSh(c.amount)} in ${month}`, c.previous > 0 && `${formatTSh(c.previous)} in ${prevMonth}`,
  ].filter(Boolean).join(' and ')}. They are still counted here. Compare with the bank slips.`,
  bank_as_expense: `${formatTSh(c.amount)} was recorded as an expense but its note says bank. If it was banked, deposits are understated.`,
  spent_not_banked: `It paid ${formatShort(c.amount)} of expenses from cash in ${month} (${formatShort(c.previous)} in ${prevMonth}). Banking and cash expenses together did not fall, so the drop comes from spending, not from taking less money.`,
  banked_over_cash: `It banked ${formatTSh(c.amount)} more than the cash it had left after expenses. Check for money carried over or entered twice.`,
  collected_unpaid: `${formatTSh(c.amount)} of clothes were marked collected this month but not paid for.`,
}[c.type]);

function Badge({ tone, children }) {
  return <span className={`insight-badge insight-badge--${tone}`}>{children}</span>;
}

function ScoreCard({ branch, labels, isPartial }) {
  const suggestion = SUGGESTIONS[branch.suggestion];
  return (
    <article className="insight-score">
      <header>
        {branch.rank && <span className="insight-score-rank" aria-label={`Rank ${branch.rank}`}>{branch.rank}</span>}
        <div>
          <h3>{branch.branch_name}</h3>
          <small>{branch.manager || 'No manager account'}</small>
        </div>
        {branch.score != null && <strong className="insight-score-total">{Math.round(branch.score)}<small>/100</small></strong>}
      </header>
      {suggestion ? <Badge tone={suggestion.tone}>{suggestionText(branch.suggestion, isPartial)}</Badge> : (
        <Badge tone="level">{branch.banking_since ? `New: banking since ${dayLabel(branch.banking_since)}` : 'No bank deposits yet'}</Badge>
      )}
      <dl>
        {METRICS.map(({ key, label, format, goodWhen }) => {
          const m = branch.metrics[key];
          return (
            <div key={key}>
              <dt>{label}{branch.score != null && <span>{Math.round(m.points)} of {m.max}</span>}</dt>
              {branch.score != null && (
                <span className="insight-bucket-track" aria-hidden="true">
                  <span style={{ width: `${(m.points / m.max) * 100}%`, background: m.points >= m.max / 2 ? CHART_COLORS.good : CHART_COLORS.bad }} />
                </span>
              )}
              <dd>
                {m.current == null ? 'Not enough data yet' : format(m.current)}
                {branch.score != null && m.change_pct != null && <> · <Delta value={m.change_pct} goodWhen={goodWhen} /> from {format(m.previous)}</>}
                {branch.score != null && m.change_pct == null && ' · No fair comparison yet, so half points'}
              </dd>
            </div>
          );
        })}
      </dl>
      {branch.checks.length > 0 && (
        <div className="insight-score-checks">
          <strong>Check first</strong>
          <ul>{branch.checks.map((c) => <li key={c.type}>{checkText(c, labels)}</li>)}</ul>
        </div>
      )}
    </article>
  );
}

function RecordCell({ record, isNew }) {
  if (isNew || record.status === 'none') return <span className="reports-cell-muted">{isNew ? 'Too new' : 'No earlier month'}</span>;
  const status = STATUSES[record.status];
  return (
    <div className="insight-record">
      <Badge tone={status.tone}>{status.label}</Badge>
      <span>{formatShort(record.current)} · best {formatShort(record.best)} in {monthLabel(record.best_month)}</span>
      <small>
        {record.gap > 0 ? `${formatShort(record.gap)} above` : `${formatShort(-record.gap)} to go`}
        {record.projected > record.current && ` · heading for ${formatShort(record.projected)}`}
      </small>
    </div>
  );
}

const changePct = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 1000) / 10 : null);

function YearToDate({ data, scopeLabel = 'All branches' }) {
  const [branchId, setBranchId] = useState('all');
  const [measure, setMeasure] = useState('deposits');
  const [year, setYear] = useState(data.month.slice(0, 4));
  const branch = data.branches.find((b) => String(b.branch_id) === branchId);
  const { monthly } = branch || data.company;
  const label = MEASURES.find(([key]) => key === measure)[1];

  const history = monthly.slice(Math.max(0, monthly.findIndex((m) => m[measure] > 0)));
  let best = null;
  const months = history.map((m, i) => {
    const running = data.is_partial && m.month === data.month;
    const before = history[i - 1];
    // A running month is compared with the same days of the month before, not with all of it.
    const base = before && (running ? before.same_days[measure] : before[measure]);
    const row = { month: m.month, value: m[measure], running, base, change: changePct(m[measure], base), record: best };
    if (!best || m[measure] > best.value) best = { month: m.month, value: m[measure] };
    return row;
  });
  const years = [...new Set(history.map((m) => m.month.slice(0, 4)))].reverse();
  const rows = months.filter((m) => m.month.startsWith(year));
  const total = rows.reduce((s, r) => s + r.value, 0);
  const finished = rows.filter((r) => !r.running);
  const top = rows.reduce((t, r) => (!t || r.value > t.value ? r : t), null);
  const last = rows[rows.length - 1];
  const sameDays = `the same days of ${monthLabel(data.prev_month)}`;

  return (
    <Panel
      title="Year to date, month by month"
      actions={
        <>
          <select className="insight-select" aria-label="Branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            <option value="all">All branches</option>
            {data.branches.map((b) => <option key={b.branch_id} value={b.branch_id}>{b.branch_name}</option>)}
          </select>
          {years.length > 1 && (
            <select className="insight-select" aria-label="Year" value={year} onChange={(e) => setYear(e.target.value)}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          )}
          <div className="insight-toggle" role="group" aria-label="Measure">
            {MEASURES.map(([key, text]) => (
              <button type="button" key={key} aria-pressed={measure === key} onClick={() => setMeasure(key)}>{text}</button>
            ))}
          </div>
          <Button
            size="sm"
            disabled={rows.length === 0}
            onClick={() => exportCSV(
              rows.map((r) => ({ month: r.month, value: r.value, change: r.change ?? '', record: r.record?.value ?? '', note: r.running ? `So far, compared with ${sameDays}` : '' })),
              [
                { key: 'month', label: 'Month' }, { key: 'value', label }, { key: 'change', label: 'Change %' },
                { key: 'record', label: 'Best month before' }, { key: 'note', label: 'Note' },
              ],
              `performance-${measure}-${year}.csv`,
              branch?.branch_name || scopeLabel
            )}
          >
            Export CSV
          </Button>
        </>
      }
    >
      {rows.length === 0 || total === 0 ? <p className="reports-empty-inline">Nothing recorded in {year}.</p> : (
        <>
          <div className="reports-kpi-strip">
            <Kpi label={`${label}, ${year} so far`} value={formatTSh(total)} tone="revenue">{monthLabel(rows[0].month)} to {monthLabel(last.month)}</Kpi>
            <Kpi label="Average month" value={finished.length ? formatTSh(finished.reduce((s, r) => s + r.value, 0) / finished.length) : '—'} tone="income">
              over {finished.length} finished {finished.length === 1 ? 'month' : 'months'}
            </Kpi>
            <Kpi label="Best month" value={formatTSh(top.value)} tone="profit">{monthLabel(top.month)}{top.running && ', not over yet'}</Kpi>
            <Kpi label={last.running ? `${monthLabel(last.month)} so far` : monthLabel(last.month)} value={formatTSh(last.value)} tone="bank">
              <Delta value={last.change} suffix={last.change == null ? '' : `against ${last.running ? sameDays : 'the month before'}`} />
            </Kpi>
          </div>
          <Chart
            label={`${label} by month in ${year}`}
            data={rows}
            xKey="month"
            xFormat={monthLabel}
            valueFormat={formatTSh}
            height={260}
            series={[{ key: 'value', name: label, color: CHART_COLORS.good }]}
          />
          <TableScroll label={`${label} by month`}>
            <thead>
              <tr>
                <th scope="col">Month</th><th scope="col" className="num">{label}</th>
                <th scope="col" className="num">Against the month before</th><th scope="col" className="num">Against the best month before it</th>
              </tr>
            </thead>
            <tbody>
              {[...rows].reverse().map((r) => (
                <tr key={r.month}>
                  <td>{monthLabel(r.month)}{r.running && ' (so far)'}</td>
                  <td className="num">{formatTSh(r.value)}</td>
                  <td className="num"><Delta value={r.change} />{r.running && r.change != null && <small> same days</small>}</td>
                  <td className="num">
                    {!r.record && <span className="reports-cell-muted">First month</span>}
                    {r.record && (r.value > r.record.value
                      ? <Badge tone="good">New record</Badge>
                      : `${formatShort(r.record.value - r.value)} below ${monthLabel(r.record.month)}`)}
                  </td>
                </tr>
              ))}
            </tbody>
          </TableScroll>
        </>
      )}
    </Panel>
  );
}

function Rules({ rules }) {
  const { weights: w, spans: s } = rules;
  return (
    <Panel title="How the score works">
      <ul className="insight-rules">
        <li><strong>{w.deposits} points, bank deposits:</strong> average banked per open day against the month before.</li>
        <li><strong>{w.mobile} points, mobile money:</strong> average received per open day against the month before.</li>
        <li><strong>Open days:</strong> days when no branch took an order, such as holidays, are left out of the averages. While a month is running they stop at yesterday, because today is still being banked.</li>
        <li><strong>{w.retention} points, customers:</strong> share of last month&apos;s customers who came back, against the same days a month earlier.</li>
        <li><strong>{w.stock} points, stock:</strong> value of uncollected clothes against the end of last month. Growth loses points.</li>
        <li>Staying level earns half the points, so 50 means the same as last month. Full points need a {s.deposits}% improvement in deposits or mobile money, or {s.retention}% in customers or stock.</li>
        <li><strong>Bonus raise:</strong> average deposits up {rules.raise_at_pct}% or more. <strong>Bonus cut:</strong> down {Math.abs(rules.cut_at_pct)}% or more. Nothing is suggested in the first {rules.min_current_days} open days of a month.</li>
        <li>A branch is ranked once it was banking for at least {rules.min_previous_days} open days in the month before, so opening a branch does not count as growth.</li>
      </ul>
    </Panel>
  );
}

export default function PerformanceReport({ month, onMonthChange }) {
  const report = useReport(() => getPerformanceReport(month), month);
  return (
    <>
      <div className="reports-filter-bar insight-toolbar">
        <MonthPicker month={month} onChange={onMonthChange} />
        <span>Always compares every branch. Only admins can see this page.</span>
      </div>
      <ReportBody report={report} name="performance">
        {(data) => {
          const ranked = data.branches.filter((b) => !b.is_new);
          const fresh = data.branches.filter((b) => b.is_new);
          const labels = { month: monthLabel(data.month), prevMonth: monthLabel(data.prev_month) };
          const leader = ranked[0];
          const banked = data.company.records.deposits;
          if (data.branches.length === 0) return <p className="reports-empty-inline">No branch took orders in {labels.month}.</p>;
          return (
            <>
              <div className={`insight-verdict insight-verdict--${banked.status === 'behind' ? 'watch' : 'healthy'}`}>
                <p>
                  {banked.best != null && (
                    <strong>
                      {banked.status === 'record' && `${labels.month} is a record month for banking: ${formatShort(banked.current)}, ${formatShort(banked.gap)} above ${monthLabel(banked.best_month)}. `}
                      {banked.status === 'on_pace' && `Banking is on pace to beat the ${monthLabel(banked.best_month)} record. `}
                      {banked.status === 'behind' && `Banking is ${formatShort(-banked.gap)} short of the ${monthLabel(banked.best_month)} record. `}
                    </strong>
                  )}
                  {leader && `${leader.branch_name} ranks first with ${Math.round(leader.score)} points.`}
                  {data.is_partial && ` The month is not over, so scores and suggestions can still change.`}
                </p>
              </div>

              <Panel
                title={`Manager ranking for ${labels.month}`}
                lead={`${data.is_partial ? `The ${data.open_days} open days up to yesterday` : `${data.open_days} open days`} against ${data.prev_open_days} open days in ${labels.prevMonth}. A score of 50 means the same as last month.`}
                actions={
                  <Button
                    size="sm"
                    onClick={() => exportCSV(
                      data.branches.map((b) => ({
                        rank: b.rank ?? 'New',
                        branch: b.branch_name,
                        manager: b.manager || '',
                        score: b.score ?? '',
                        suggestion: suggestionText(b.suggestion, data.is_partial) || 'Too new',
                        per_day: b.metrics.deposits.current,
                        per_day_before: b.metrics.deposits.previous,
                        change: b.metrics.deposits.change_pct ?? '',
                        checks: b.checks.map((c) => checkText(c, labels)).join(' '),
                      })),
                      [
                        { key: 'rank', label: 'Rank' }, { key: 'branch', label: 'Branch' }, { key: 'manager', label: 'Manager' },
                        { key: 'score', label: 'Score' }, { key: 'suggestion', label: 'Suggestion' },
                        { key: 'per_day', label: 'Banked per open day' }, { key: 'per_day_before', label: `Banked per open day ${labels.prevMonth}` },
                        { key: 'change', label: 'Change %' }, { key: 'checks', label: 'Check first' },
                      ],
                      `performance-${data.month}.csv`,
                      'All branches'
                    )}
                  >
                    Export CSV
                  </Button>
                }
              >
                {ranked.length === 0
                  ? <p className="reports-empty-inline">No branch has enough earlier history to be ranked this month.</p>
                  : <div className="insight-scores">{ranked.map((b) => <ScoreCard key={b.branch_id} branch={b} labels={labels} isPartial={data.is_partial} />)}</div>}
              </Panel>

              {fresh.length > 0 && (
                <Panel title="New branches, not ranked yet" lead={`These were banking for under ${data.rules.min_previous_days} open days in ${labels.prevMonth}, so a comparison would mislead.`}>
                  <div className="insight-scores">{fresh.map((b) => <ScoreCard key={b.branch_id} branch={b} labels={labels} isPartial={data.is_partial} />)}</div>
                </Panel>
              )}

              <YearToDate key={data.month} data={data} />

              <Panel title="Are we beating our records?" lead="Each branch against its own best month.">
                <TableScroll label="Records by branch">
                  <thead>
                    <tr><th scope="col">Branch</th>{MEASURES.map(([key, label]) => <th scope="col" key={key}>{label}</th>)}</tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td><strong>All branches</strong></td>
                      {MEASURES.map(([key]) => <td key={key}><RecordCell record={data.company.records[key]} /></td>)}
                    </tr>
                    {data.branches.map((b) => (
                      <tr key={b.branch_id}>
                        <td>{b.branch_name}</td>
                        {MEASURES.map(([key]) => <td key={key}><RecordCell record={b.records[key]} isNew={b.is_new} /></td>)}
                      </tr>
                    ))}
                  </tbody>
                </TableScroll>
              </Panel>

              <Rules rules={data.rules} />
            </>
          );
        }}
      </ReportBody>
    </>
  );
}
