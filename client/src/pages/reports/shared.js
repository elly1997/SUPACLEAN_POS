import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Loader from '../../components/Loader';
import { Button } from '../../components/ui';
import { getBusinessTodayYmd } from '../../utils/businessDate';

const InsightChart = lazy(() => import(/* webpackChunkName: "reports-recharts" */ './InsightChart'));
const InsightDonut = lazy(() => import(/* webpackChunkName: "reports-recharts" */ './InsightDonut'));

export const formatTSh = (n) =>
  n != null && !Number.isNaN(Number(n))
    ? `TSh ${Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 })}`
    : 'TSh 0';

/** Short money for headline figures: TSh 48.3M, TSh 482k. */
export const formatShort = (n) => {
  const v = Number(n) || 0;
  const abs = Math.abs(v);
  if (abs >= 1e6) return `TSh ${(v / 1e6).toFixed(abs >= 1e8 ? 0 : 1)}M`;
  if (abs >= 1e4) return `TSh ${Math.round(v / 1e3)}k`;
  return formatTSh(v);
};

export const formatPct = (v) => (v == null ? '—' : `${v}%`);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const monthLabel = (month) => {
  const [y, m] = String(month || '').split('-').map(Number);
  return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${y}` : String(month || '');
};
export const dayLabel = (ymd) => {
  const [, m, d] = String(ymd || '').split('-').map(Number);
  return MONTHS[m - 1] ? `${d} ${MONTHS[m - 1]}` : String(ymd || '');
};

/** This month first, then the months before it. */
export const recentMonths = (count = 12) => {
  const [y, m] = getBusinessTodayYmd().split('-').map(Number);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
};

export const isValidYmd = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** First to last day of a month, stopping at today for the current one. */
export const monthRange = (month) => {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const today = getBusinessTodayYmd();
  return { start: `${month}-01`, end: last > today ? today : last };
};

export const addDays = (ymd, days) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

const presetRanges = () => {
  const today = getBusinessTodayYmd();
  const [thisMonth, lastMonth] = recentMonths(2);
  return [
    { label: 'This month', ...monthRange(thisMonth) },
    { label: 'Last month', ...monthRange(lastMonth) },
    { label: 'Last 7 days', start: addDays(today, -6), end: today },
    { label: 'Last 30 days', start: addDays(today, -29), end: today },
    { label: 'Last 90 days', start: addDays(today, -89), end: today },
  ];
};

/** Excel download. The spreadsheet library loads only when someone exports. */
export async function exportExcel(rows, columns, filename, branchLabel) {
  if (!rows || rows.length === 0) return;
  const { exportToExcel } = await import('../../utils/exportUtils');
  const title = String(filename || 'report').replace(/\.xlsx$/i, '');
  await exportToExcel(title, columns.map((c) => (typeof c === 'string' ? { key: c, label: c } : c)), rows, {
    branchName: branchLabel,
  });
}

export const exportCSV = (rows, columns, filename, branchLabel) => {
  if (!rows || rows.length === 0) return;
  const headers = columns.map((c) => (typeof c === 'string' ? c : c.label)).join(',');
  const lines = rows.map((row) =>
    columns.map((col) => {
      const key = typeof col === 'string' ? col : col.key;
      let val = row[key];
      if (val instanceof Date) val = val.toISOString().split('T')[0];
      if (typeof val === 'number') return val;
      return `"${String(val ?? '').replace(/"/g, '""')}"`;
    }).join(',')
  );
  const headerLine = branchLabel ? `Branch: ${branchLabel}\n` : '';
  const csv = headerLine + [headers, ...lines].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename || 'report.csv';
  link.click();
  URL.revokeObjectURL(link.href);
};

/**
 * Loads a report and reloads when `key` changes. The previous figures stay on screen
 * while new ones load, and a slow older response never replaces a newer one.
 */
export function useReport(load, key) {
  const loadRef = useRef(load);
  loadRef.current = load;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({ data: null, loading: true, error: null, syncedAt: null });

  useEffect(() => {
    let stale = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    loadRef
      .current()
      .then((res) => {
        if (!stale) setState({ data: res.data, loading: false, error: null, syncedAt: res.fromCache ? res.syncedAt : null });
      })
      .catch((err) => {
        if (stale) return;
        const message = err.response?.data?.error
          || (err.response ? 'The report could not be loaded.' : 'Cannot reach the server. Check the connection and try again.');
        setState({ data: null, loading: false, error: message, syncedAt: null });
      });
    return () => {
      stale = true;
    };
  }, [key, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, reload };
}

export function MonthPicker({ month, onChange }) {
  return (
    <label>
      Month{' '}
      <select value={month} onChange={(e) => onChange(e.target.value)}>
        {recentMonths().map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
      </select>
    </label>
  );
}

/** Date range controls. Typed dates only take effect on Apply, so half-typed dates never load. */
export function PeriodBar({ range, onChange, presets = presetRanges() }) {
  const [draft, setDraft] = useState(range);
  useEffect(() => setDraft(range), [range]);
  const today = getBusinessTodayYmd();
  const valid = isValidYmd(draft.start) && isValidYmd(draft.end) && draft.start <= draft.end;
  return (
    <div className="reports-filter-bar insight-toolbar">
      {presets.map(({ label, start, end }) => (
        <button
          type="button"
          key={label}
          className="reports-preset-pill"
          aria-pressed={range.start === start && range.end === end}
          onClick={() => onChange({ start, end })}
        >
          {label}
        </button>
      ))}
      <form
        className="insight-range"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onChange(draft);
        }}
      >
        <input type="date" aria-label="From" max={today} value={draft.start} onChange={(e) => setDraft((d) => ({ ...d, start: e.target.value }))} />
        <span>to</span>
        <input type="date" aria-label="To" max={today} value={draft.end} onChange={(e) => setDraft((d) => ({ ...d, end: e.target.value }))} />
        <Button type="submit" size="sm" disabled={!valid}>Apply</Button>
      </form>
    </div>
  );
}

/** Loading and error handling shared by every section. */
export function ReportBody({ report, name, children }) {
  if (report.error) {
    return (
      <div className="reports-error-state" role="alert">
        <p className="reports-error-message">{report.error}</p>
        <Button variant="primary" onClick={report.reload}>Try again</Button>
      </div>
    );
  }
  if (!report.data) return <Loader message={`Loading ${name}…`} fullPage={false} />;
  return (
    <div className={report.loading ? 'insight-body is-refreshing' : 'insight-body'} aria-busy={report.loading}>
      {report.syncedAt && (
        <div className="sync-cache-banner" role="status">Showing data from last sync — {new Date(report.syncedAt).toLocaleString()}</div>
      )}
      {children(report.data)}
    </div>
  );
}

/**
 * Change against a comparison period. `goodWhen` says which direction is good news,
 * so rising expenses show red while rising collections show green.
 */
export function Delta({ value, goodWhen = 'up', suffix = '' }) {
  if (value == null) return <span className="insight-delta">No earlier figure</span>;
  const direction = value > 0 ? 'up' : value < 0 ? 'down' : 'flat';
  const tone = direction === 'flat' || goodWhen === 'none' ? '' : direction === goodWhen ? 'is-good' : 'is-bad';
  // Growth from almost nothing gives percentages nobody can use.
  const text = value > 999 ? 'Over 10× higher' : `${value > 0 ? '+' : ''}${value}%`;
  return <span className={`insight-delta ${tone}`}>{text}{suffix && ` ${suffix}`}</span>;
}

export function Kpi({ label, value, title, tone = '', children }) {
  return (
    <div className={`reports-kpi ${tone ? `reports-kpi--${tone}` : ''}`} title={title}>
      <span className="reports-kpi-label">{label}</span>
      <span className="reports-kpi-value">{value}</span>
      <span className="reports-kpi-foot">{children}</span>
    </div>
  );
}

export function Panel({ title, lead, actions, children, innerRef }) {
  return (
    <section className="reports-panel insight-panel" ref={innerRef}>
      <div className="insight-panel-head">
        <h2>{title}</h2>
        {actions && <div className="insight-panel-actions">{actions}</div>}
      </div>
      {lead && <p className="insight-lead">{lead}</p>}
      {children}
    </section>
  );
}

export function TableScroll({ label, children }) {
  return (
    <div className="insight-table" tabIndex={0} role="region" aria-label={label}>
      <table className="reports-table-pro reports-table-pro--compact">{children}</table>
    </div>
  );
}

/** One horizontal bar split into shares, for ageing and channel mixes. */
export function ShareBar({ parts, label }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  if (total <= 0) return <span className="reports-cell-muted">—</span>;
  const text = parts.filter((p) => p.value > 0).map((p) => `${p.label}: ${formatTSh(p.value)}`).join(', ');
  return (
    <span className="insight-sharebar" role="img" aria-label={`${label}. ${text}`} title={text}>
      {parts.map((p) =>
        p.value > 0 ? <span key={p.key} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} /> : null
      )}
    </span>
  );
}

export function Legend({ items }) {
  return (
    <ul className="insight-legend">
      {items.map((i) => (
        <li key={i.key}><span style={{ background: i.color }} aria-hidden="true" />{i.label}</li>
      ))}
    </ul>
  );
}

class ChartBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error('Chart error:', error);
  }

  render() {
    return this.state.failed
      ? <p className="reports-empty-inline">The chart could not be shown. The tables still have the figures.</p>
      : this.props.children;
  }
}

export function Chart(props) {
  return (
    <ChartBoundary>
      <Suspense fallback={<div style={{ height: props.height || 280 }} role="status">Loading chart…</div>}>
        <InsightChart {...props} />
      </Suspense>
    </ChartBoundary>
  );
}

const DONUT_COLORS = ['#2f8f83', '#e0a03c', '#4c8fb0', '#cf5c4c', '#7fb069', '#8f6bb0', '#9a8c7a', '#d18aa8'];

/** Pie chart with its figures listed beside it, largest first. */
export function Donut({ rows, label }) {
  const total = rows.reduce((s, r) => s + r.value, 0);
  const data = rows.map((r, i) => ({ ...r, color: DONUT_COLORS[i % DONUT_COLORS.length] }));
  if (total <= 0) return <p className="reports-empty-inline">Nothing recorded for this month.</p>;
  return (
    <div className="insight-donut">
      <ChartBoundary>
        <Suspense fallback={<div style={{ height: 220 }} role="status">Loading chart…</div>}>
          <InsightDonut data={data.map(({ key, name, value, color }) => ({ key, name, value, color }))} valueFormat={formatTSh} label={label} />
        </Suspense>
      </ChartBoundary>
      <ol>
        {data.map((r) => (
          <li key={r.key}>
            <span className="insight-donut-swatch" style={{ background: r.color }} aria-hidden="true" />
            <span className="insight-donut-name">{r.name}</span>
            <strong title={formatTSh(r.value)}>{formatShort(r.value)}</strong>
            <span className="insight-donut-share">{Math.round((r.value / total) * 100)}%</span>
            {r.note && <span className="insight-donut-note">{r.note}</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Fresh to old, used for stock and debt ageing. */
export const AGE_COLORS = ['#2f8f83', '#7fb069', '#e0b64a', '#e08a3c', '#cf5c4c', '#8f2f3f'];
export const CHART_COLORS = {
  good: '#2f8f83',
  bad: '#cf5c4c',
  accent: '#e0a03c',
  info: '#4c8fb0',
};
