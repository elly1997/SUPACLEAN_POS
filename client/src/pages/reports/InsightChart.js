import React from 'react';
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

const axisMoney = (v) => {
  if (Math.abs(v) >= 1e6) return `${Math.round(v / 1e5) / 10}M`;
  if (Math.abs(v) >= 1e4) return `${Math.round(v / 1e3)}k`;
  if (Math.abs(v) >= 1e3) return v.toLocaleString();
  return v;
};

const tick = { fontSize: 11, fill: 'var(--text-secondary)' };

/** Bars and lines on one shared money axis. Loaded lazily so recharts stays out of the main bundle. */
export default function InsightChart({ data, xKey, xFormat, series, valueFormat, height = 280, label, horizontal = false }) {
  return (
    <div role="img" aria-label={label}>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={data} layout={horizontal ? 'vertical' : 'horizontal'} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border-color)" vertical={horizontal} horizontal={!horizontal} />
          {horizontal ? (
            <XAxis type="number" tickFormatter={axisMoney} tick={tick} />
          ) : (
            <XAxis dataKey={xKey} tickFormatter={xFormat} tick={tick} minTickGap={16} />
          )}
          {horizontal ? (
            <YAxis type="category" dataKey={xKey} tick={tick} width={120} interval={0} />
          ) : (
            <YAxis tickFormatter={axisMoney} tick={tick} width={48} />
          )}
          <Tooltip
            formatter={(value, name) => [valueFormat(value), name]}
            labelFormatter={xFormat}
            cursor={{ fill: 'var(--bg-hover)', opacity: 0.5 }}
            contentStyle={{
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border-color)',
              borderRadius: 10,
              color: 'var(--text-primary)',
            }}
          />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          {series.map((s) =>
            s.type === 'line' ? (
              <Line key={s.key} type="monotone" dataKey={s.key} name={s.name} stroke={s.color} strokeWidth={2.5} dot={data.length <= 12} />
            ) : (
              <Bar key={s.key} dataKey={s.key} name={s.name} fill={s.color} stackId={s.stack} radius={s.stack ? 0 : [4, 4, 0, 0]} maxBarSize={36} />
            )
          )}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
