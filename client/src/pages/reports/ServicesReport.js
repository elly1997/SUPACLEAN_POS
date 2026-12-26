import React, { useState } from 'react';
import { getItemsReport } from '../../api/api';
import { Button } from '../../components/ui';
import {
  CHART_COLORS, Chart, Delta, Kpi, Panel, PeriodBar, ReportBody, TableScroll,
  dayLabel, exportCSV, formatPct, formatShort, formatTSh, useReport,
} from './shared';

const TOP_ON_CHART = 10;
const PAGE_SIZE = 15;
/** Too few pieces make the price per piece meaningless. */
const MIN_PIECES = 10;

const SERVICES = [['all', 'All'], ['regular', 'Regular'], ['express', 'Express']];
const MEASURES = [['revenue', 'Revenue'], ['pieces', 'Pieces']];
const count = (n) => Number(n || 0).toLocaleString();
/** Lets names such as "Duvet/Conforter" wrap after the slash on narrow cards. */
const wrappable = (item) => (item ? item.name.replace(/\//g, '/\u200b') : '—');

function Toggle({ label, options, value, onChange }) {
  return (
    <div className="insight-toggle" role="group" aria-label={label}>
      {options.map(([key, text]) => (
        <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>
      ))}
    </div>
  );
}

function Items({ data, scopeLabel }) {
  const [service, setService] = useState('all');
  const [measure, setMeasure] = useState('revenue');
  const [showAll, setShowAll] = useState(false);
  const { totals, unnamed, items } = data;

  // Every column below follows the chosen service, so the share is of that service's revenue.
  const pick = (item) => (service === 'all' ? item : item[service]);
  const serviceRevenue = pick(totals).revenue;
  const ranked = items.filter((i) => pick(i).pieces > 0).sort((a, b) => pick(b)[measure] - pick(a)[measure]);
  const chartRows = ranked.slice(0, TOP_ON_CHART).map((i) => ({ name: i.name, regular: i.regular[measure], express: i.express[measure] }));
  const visible = showAll ? ranked : ranked.slice(0, PAGE_SIZE);

  const topEarner = items[0];
  const mostWashed = [...items].sort((a, b) => b.pieces - a.pieces)[0];
  const perPiece = (i) => i.revenue / i.pieces;
  const bestPrice = items.filter((i) => i.pieces >= MIN_PIECES).sort((a, b) => perPiece(b) - perPiece(a))[0];
  const previous = `${dayLabel(data.prev_start)} – ${dayLabel(data.prev_end)}`;
  // Sales without an item name in the earlier period make every item look as if it grew.
  const patchyComparison = data.previous.revenue > 0 && unnamed.previous_revenue / data.previous.revenue > 0.05;

  return (
    <>
      <div className="reports-kpi-strip">
        <Kpi label="Top earner" value={wrappable(topEarner)} tone="revenue">
          {topEarner && `${formatShort(topEarner.revenue)} · ${formatPct(topEarner.share_pct)} of sales`}
        </Kpi>
        <Kpi label="Washed most" value={wrappable(mostWashed)} tone="income">
          {mostWashed && `${count(mostWashed.pieces)} pieces · ${formatShort(mostWashed.revenue)}`}
        </Kpi>
        <Kpi label="Earns most per piece" value={wrappable(bestPrice)} tone="profit">
          {bestPrice ? `${formatTSh(perPiece(bestPrice))} each · ${count(bestPrice.pieces)} pieces` : `Needs at least ${MIN_PIECES} pieces`}
        </Kpi>
        <Kpi label="Express service" value={formatShort(totals.express.revenue)} title={formatTSh(totals.express.revenue)} tone="bank">
          {formatPct(totals.express_share_pct)} of sales · <Delta value={totals.express_change_pct} suffix={`vs ${previous}`} />
        </Kpi>
      </div>

      <Panel
        title={`Top items by ${measure === 'revenue' ? 'revenue' : 'pieces washed'}`}
        actions={
          <>
            <Toggle label="Service" options={SERVICES} value={service} onChange={setService} />
            <Toggle label="Rank by" options={MEASURES} value={measure} onChange={setMeasure} />
          </>
        }
      >
        {chartRows.length === 0 ? (
          <p className="reports-empty-inline">No {service} items in this period.</p>
        ) : (
          <Chart
            horizontal
            label={`Top items by ${measure}`}
            data={chartRows}
            xKey="name"
            height={60 + chartRows.length * 34}
            valueFormat={measure === 'revenue' ? formatTSh : count}
            series={[
              service !== 'express' && { key: 'regular', name: 'Regular service', color: CHART_COLORS.good, stack: 'service' },
              service !== 'regular' && { key: 'express', name: 'Express service', color: CHART_COLORS.accent, stack: 'service' },
            ].filter(Boolean)}
          />
        )}
      </Panel>

      <Panel
        title="Every item"
        lead={
          <>
            Change compares revenue with {previous}.
            {patchyComparison && ` ${formatShort(unnamed.previous_revenue)} of sales then had no item recorded, so growth looks higher than it was.`}
            {unnamed.revenue > 0 && ` ${formatShort(unnamed.revenue)} of sales in this period have no item recorded and are not ranked.`}
          </>
        }
        actions={
          <Button
            size="sm"
            disabled={ranked.length === 0}
            onClick={() => exportCSV(
              ranked.map((i) => ({
                name: i.name,
                pieces: i.pieces,
                revenue: i.revenue,
                regular: i.regular.revenue,
                express: i.express.revenue,
                previous: i.previous_revenue,
              })),
              [
                { key: 'name', label: 'Item' }, { key: 'pieces', label: 'Pieces' }, { key: 'revenue', label: 'Revenue' },
                { key: 'regular', label: 'Regular revenue' }, { key: 'express', label: 'Express revenue' },
                { key: 'previous', label: `Revenue ${data.prev_start} to ${data.prev_end}` },
              ],
              `items-${data.start}-${data.end}.csv`,
              scopeLabel
            )}
          >
            Export CSV
          </Button>
        }
      >
        <TableScroll label="Items washed">
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col" className="num">Pieces</th>
              <th scope="col" className="num">Revenue</th>
              <th scope="col" className="num">Share</th>
              <th scope="col" className="num">Per piece</th>
              {service === 'all' && <th scope="col" className="num">Express revenue</th>}
              {service === 'all' && <th scope="col" className="num">Change</th>}
            </tr>
          </thead>
          <tbody>
            {visible.map((i) => {
              const row = pick(i);
              return (
                <tr key={i.key}>
                  <td>{i.name}</td>
                  <td className="num">{count(row.pieces)}</td>
                  <td className="num">{formatTSh(row.revenue)}</td>
                  <td className="num">{serviceRevenue > 0 ? `${Math.round((row.revenue / serviceRevenue) * 1000) / 10}%` : '—'}</td>
                  <td className="num">{formatTSh(row.revenue / row.pieces)}</td>
                  {service === 'all' && <td className="num">{i.express.revenue > 0 ? formatTSh(i.express.revenue) : '—'}</td>}
                  {service === 'all' && <td className="num"><Delta value={i.change_pct} /></td>}
                </tr>
              );
            })}
          </tbody>
        </TableScroll>
        {ranked.length > PAGE_SIZE && (
          <div className="insight-more">
            <Button onClick={() => setShowAll((v) => !v)}>{showAll ? 'Show fewer' : `Show all ${ranked.length} items`}</Button>
          </div>
        )}
      </Panel>
    </>
  );
}

export default function ServicesReport({ range, onRangeChange, scopeLabel }) {
  const report = useReport(() => getItemsReport(range.start, range.end), `${range.start}:${range.end}`);
  return (
    <>
      <PeriodBar range={range} onChange={onRangeChange} />
      <ReportBody report={report} name="items">
        {(data) => (data.totals.revenue > 0
          ? <Items data={data} scopeLabel={scopeLabel} />
          : <p className="reports-empty-inline">Nothing was received for washing in this period.</p>)}
      </ReportBody>
    </>
  );
}
