// Hand-rolled SVG charts. No chart library: a measured viewBox keeps tick labels crisp at
// every width, null points break the line, and each panel exposes a role="img" summary plus a
// collapsible data table. Also contains the metrics section and the small browser-local CPU
// sparkline sampled from consecutive overview snapshots.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { METRICS_WINDOW_MINUTES, type OpsErrorInfo } from './api';
import {
  MAX_CPU_SAMPLES,
  clampPct,
  formatClock,
  formatMetricValue,
  latestValue,
  PODS_PER_VPS,
} from './derive';
import type { CpuSample, MetricPoint, OpsMetricSeries, OpsMetricsResponse, ServiceName } from './types';

export type ChartAccent = 'amber' | 'teal' | 'blue' | 'rose';

export interface ChartSpec {
  key: string;
  title: string;
  unit: string;
  accent: ChartAccent;
  wide?: boolean;
}

export const CHART_SPECS: readonly ChartSpec[] = [
  { key: 'gatewayRps', title: 'Gateway requests/s', unit: 'req/s', accent: 'amber', wide: true },
  { key: 'gatewayP95Ms', title: 'Gateway p95 latency', unit: 'ms', accent: 'amber' },
  { key: 'gatewayErrorPct', title: 'Gateway 5xx rate', unit: '%', accent: 'rose' },
  { key: 'inventoryRps', title: 'Inventory gRPC calls/s', unit: 'req/s', accent: 'teal' },
  { key: 'inventoryErrorPct', title: 'Inventory gRPC error rate', unit: '%', accent: 'rose' },
  { key: 'paymentsRps', title: 'Payments gRPC calls/s', unit: 'req/s', accent: 'blue' },
  { key: 'paymentsErrorPct', title: 'Payments gRPC error rate', unit: '%', accent: 'rose' },
];

const ACCENT_HEX: Record<ChartAccent, string> = {
  amber: '#f2b35e',
  teal: '#58d6c4',
  blue: '#85b8ff',
  rose: '#ff8d91',
};

function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setWidth(Math.round(node.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const fraction = raw / 10 ** exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * 10 ** exponent;
}

function stepDecimals(step: number): number {
  for (let decimals = 0; decimals <= 4; decimals += 1) {
    const scaled = step * 10 ** decimals;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9) return decimals;
  }
  return 4;
}

function formatAxisTick(value: number, step: number): string {
  if (Math.abs(value) >= 1000) {
    const thousands = value / 1000;
    return `${Number(thousands.toFixed(2))}k`;
  }
  const decimals = stepDecimals(step);
  const fixed = value.toFixed(decimals);
  return decimals > 0 ? fixed : value.toFixed(0);
}

interface XY {
  x: number;
  y: number;
}

interface MetricChartProps {
  spec: ChartSpec;
  series: OpsMetricSeries | null;
  windowMinutes: number;
  stepSeconds: number;
}

function MetricChart({ spec, series, windowMinutes, stepSeconds }: MetricChartProps) {
  const titleId = useId();
  const gradientId = `ops-area-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [plotRef, measuredWidth] = useElementWidth<HTMLDivElement>();

  const points: MetricPoint[] = series?.points ?? [];
  const label = series?.label?.trim() || spec.title;
  const unit = series?.unit?.trim() || spec.unit;
  const accent = ACCENT_HEX[spec.accent];
  const width = measuredWidth > 0 ? Math.max(measuredWidth, 220) : 560;
  const height = 196;

  const valid = points.filter(
    (point): point is [number, number] => Number.isFinite(point[0]) && typeof point[1] === 'number' && Number.isFinite(point[1]),
  );
  const current = latestValue(points);
  const peak = valid.length > 0 ? Math.max(...valid.map((point) => point[1])) : null;

  const times = points.map((point) => point[0]).filter((value) => Number.isFinite(value));
  const minTime = times.length > 0 ? Math.min(...times) : 0;
  const maxTime = times.length > 0 ? Math.max(...times) : minTime;
  const singleTime = times.length <= 1 || maxTime === minTime;

  const left = width < 380 ? 36 : 46;
  const right = width < 380 ? 10 : 14;
  const top = 16;
  const bottom = 28;
  const plotWidth = Math.max(40, width - left - right);
  const plotHeight = height - top - bottom;
  const baseline = top + plotHeight;

  const rawMax = peak !== null ? Math.max(0, peak) : 0;
  const step = rawMax > 0 ? niceStep(rawMax / 4) : unit === '%' ? 0.25 : 1;
  const yMax = step * 4;
  const ticks = [0, 1, 2, 3, 4].map((index) => index * step);

  const xFor = (time: number): number => {
    if (singleTime) return left + plotWidth / 2;
    return left + plotWidth * ((time - minTime) / (maxTime - minTime));
  };
  const yFor = (value: number): number => top + plotHeight * (1 - clampPct((value / yMax) * 100) / 100);

  const segments: XY[][] = [];
  let currentSegment: XY[] = [];
  for (const point of points) {
    const value = typeof point[1] === 'number' && Number.isFinite(point[1]) ? point[1] : null;
    if (value === null || !Number.isFinite(point[0])) {
      if (currentSegment.length > 0) {
        segments.push(currentSegment);
        currentSegment = [];
      }
      continue;
    }
    currentSegment.push({ x: xFor(point[0]), y: yFor(value) });
  }
  if (currentSegment.length > 0) segments.push(currentSegment);

  const linePaths = segments
    .map((segment) => segment.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' '))
    .join(' ');
  const areaPaths = segments
    .filter((segment) => segment.length >= 2)
    .map((segment) => {
      const line = segment.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ');
      const last = segment[segment.length - 1];
      const first = segment[0];
      return `${line} L${last.x.toFixed(2)},${baseline.toFixed(2)} L${first.x.toFixed(2)},${baseline.toFixed(2)} Z`;
    })
    .join(' ');

  const dotPoints = valid.length === 0
    ? []
    : valid.length <= 18
      ? valid.map(([time, value]) => ({ x: xFor(time), y: yFor(value) }))
      : [{ x: xFor(valid[valid.length - 1][0]), y: yFor(valid[valid.length - 1][1]) }];

  const tickCount = width < 340 ? 3 : 4;
  const xTicks = singleTime
    ? [{ x: left + plotWidth / 2, label: formatClock(minTime).slice(0, 5), anchor: 'middle' as const }]
    : Array.from({ length: tickCount }, (_, index) => {
        const fraction = index / (tickCount - 1);
        const time = minTime + (maxTime - minTime) * fraction;
        return {
          x: left + plotWidth * fraction,
          label: formatClock(time).slice(0, 5),
          anchor: (index === 0 ? 'start' : index === tickCount - 1 ? 'end' : 'middle') as 'start' | 'middle' | 'end',
        };
      });

  const latestLabel = formatMetricValue(current, unit);
  const peakLabel = formatMetricValue(peak, unit);
  const ariaSummary =
    current === null
      ? `${label}. No samples yet in the ${windowMinutes} minute window.`
      : `${label}. Latest ${latestLabel} ${unit}. Peak ${peakLabel} ${unit} over the last ${windowMinutes} minutes, in ${stepSeconds} second steps.`;

  return (
    <figure
      className={`ops-chart ops-chart--${spec.accent}${spec.wide ? ' ops-chart--wide' : ''}`}
      data-series={spec.key}
      aria-labelledby={titleId}
    >
      <figcaption className="ops-chart-head">
        <div className="ops-chart-heading">
          <span className="ops-chart-dot" aria-hidden="true" />
          <h3 id={titleId}>{label}</h3>
        </div>
        <p className="ops-chart-current">
          <span className="ops-chart-value">{latestLabel}</span>
          <span className="ops-chart-unit">{unit}</span>
        </p>
      </figcaption>

      <div className="ops-chart-plot" ref={plotRef}>
        {valid.length === 0 ? (
          <p className="ops-chart-empty-msg">No samples in this window.</p>
        ) : (
          <svg
            className="ops-chart-svg"
            width="100%"
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={ariaSummary}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={accent} stopOpacity={0.32} />
                <stop offset="100%" stopColor={accent} stopOpacity={0} />
              </linearGradient>
            </defs>

            {ticks.map((tick) => {
              const y = yFor(tick);
              return (
                <g key={tick}>
                  <line x1={left} x2={left + plotWidth} y1={y} y2={y} stroke="rgba(160, 184, 208, 0.12)" strokeWidth={1} />
                  <text className="ops-chart-tick" x={left - 8} y={y + 3.5} textAnchor="end">
                    {formatAxisTick(tick, step)}
                  </text>
                </g>
              );
            })}

            {areaPaths !== '' && <path className="ops-chart-area" d={areaPaths} fill={`url(#${gradientId})`} />}
            {linePaths !== '' && (
              <path
                className="ops-chart-line"
                d={linePaths}
                fill="none"
                stroke={accent}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {dotPoints.map((point, index) => (
              <circle key={`${point.x}-${index}`} cx={point.x} cy={point.y} r={valid.length <= 18 ? 2.6 : 3.4} fill={accent} stroke="#0b1016" strokeWidth={1.4} />
            ))}
            {dotPoints.length > 0 && (
              <circle
                cx={dotPoints[dotPoints.length - 1].x}
                cy={dotPoints[dotPoints.length - 1].y}
                r={7}
                fill={accent}
                fillOpacity={0.18}
              />
            )}

            <line x1={left} x2={left + plotWidth} y1={baseline} y2={baseline} stroke="rgba(160, 184, 208, 0.25)" strokeWidth={1} />

            {xTicks.map((tick) => (
              <text key={tick.label + tick.x} className="ops-chart-tick" x={tick.x} y={height - 8} textAnchor={tick.anchor}>
                {tick.label}
              </text>
            ))}
          </svg>
        )}
      </div>

      <div className="ops-chart-foot">
        <span className="ops-chart-peak">
          Peak <strong>{peakLabel}</strong> {unit}
        </span>
        {valid.length > 0 && (
          <details className="ops-chart-data">
            <summary>Data table</summary>
            <div className="ops-chart-table-wrap">
              <table className="ops-chart-table">
                <caption className="ops-sr-only">{label} samples for the last {windowMinutes} minutes</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {valid.map(([time, value], index) => (
                    <tr key={`${time}-${index}`}>
                      <td>{formatClock(time)}</td>
                      <td>
                        {formatMetricValue(value, unit)} {unit}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>
    </figure>
  );
}

/** Small LOCAL sparkline: the browser samples the latest HPA average CPU% per overview snapshot. */
export function CpuSparkline({
  samples,
  target,
  service,
}: {
  samples: readonly CpuSample[];
  target: number | null;
  service: ServiceName;
}) {
  const recent = samples.slice(-MAX_CPU_SAMPLES);
  const valid = recent.filter((sample): sample is { t: number; v: number } => typeof sample.v === 'number' && Number.isFinite(sample.v));
  const lastValue = valid.length > 0 ? valid[valid.length - 1].v : null;

  const width = 320;
  const height = 40;
  const padX = 8;
  const padY = 6;
  const totalSlots = MAX_CPU_SAMPLES;
  const startSlot = totalSlots - recent.length;
  const xForSlot = (slot: number): number => padX + (slot / (totalSlots - 1)) * (width - padX * 2);
  const yFor = (value: number): number => padY + (1 - clampPct(value) / 100) * (height - padY * 2);
  const targetY = target !== null && target > 0 && target <= 100 ? yFor(target) : null;

  const segments: XY[][] = [];
  let segment: XY[] = [];
  recent.forEach((sample, index) => {
    if (sample.v === null || !Number.isFinite(sample.v)) {
      if (segment.length > 0) {
        segments.push(segment);
        segment = [];
      }
      return;
    }
    segment.push({ x: xForSlot(startSlot + index), y: yFor(sample.v) });
  });
  if (segment.length > 0) segments.push(segment);
  const linePath = segments
    .map((points) => points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' '))
    .join(' ');
  const lastPoint = segment.length > 0 ? segment[segment.length - 1] : null;

  let summary = `${service} HPA average CPU trail: mean of each pod's CPU usage divided by its CPU request, ${recent.length} of ${totalSlots} samples`;
  if (lastValue !== null) summary += `, latest ${Math.round(lastValue)} percent`;
  if (target !== null) summary += `, target ${target} percent`;
  summary += `. Up to ${PODS_PER_VPS} pods per VPS; a 3rd replica triggers a new VPS.`;

  return (
    <div className={`ops-spark ops-spark--${service}`}>
      <div className="ops-spark-head">
        <span>HPA avg CPU trail</span>
        <span>
          {recent.length}/{MAX_CPU_SAMPLES} samples
        </span>
      </div>
      {lastValue === null ? (
        <p className="ops-spark-empty">{recent.length === 0 ? 'Waiting for the first CPU sample.' : 'CPU samples pending from metrics-server.'}</p>
      ) : (
        <svg className="ops-spark-svg" width="100%" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={summary}>
          {targetY !== null && (
            <line
              x1={padX}
              x2={width - padX}
              y1={targetY}
              y2={targetY}
              stroke="rgba(233, 238, 244, 0.3)"
              strokeWidth={1}
              strokeDasharray="3 4"
            />
          )}
          {linePath !== '' && (
            <path d={linePath} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
          )}
          {lastPoint && <circle cx={lastPoint.x} cy={lastPoint.y} r={2.6} fill="currentColor" />}
        </svg>
      )}
    </div>
  );
}

interface MetricsSectionProps {
  metrics: OpsMetricsResponse | null;
  metricsError: OpsErrorInfo | null;
  metricsUpdatedAt: number | null;
  authRequired: boolean;
  onRetry: () => void;
}

export function MetricsSection({ metrics, metricsError, metricsUpdatedAt, authRequired, onRetry }: MetricsSectionProps) {
  const windowMinutes = metrics?.windowMinutes ?? METRICS_WINDOW_MINUTES;
  const stepSeconds = metrics?.stepSeconds ?? 15;
  const seriesByKey = new Map((metrics?.series ?? []).map((series) => [series.key, series]));
  const hasUsableMetrics = Boolean(metrics?.available);
  const reason = authRequired && !hasUsableMetrics
    ? 'Sign in required. Reload to authenticate.'
    : metrics && !metrics.available
      ? metrics.reason?.trim() || 'Prometheus did not return a reason.'
      : metricsError
        ? metricsError.message
        : null;

  let promState: 'live' | 'down' | 'pending' | 'stale';
  if (hasUsableMetrics) promState = metricsError ? 'stale' : 'live';
  else if (reason) promState = 'down';
  else promState = 'pending';
  const promLabel =
    promState === 'live'
      ? 'Prometheus live'
      : promState === 'stale'
        ? 'Prometheus stale'
        : promState === 'down'
          ? 'Prometheus unavailable'
          : 'Prometheus connecting';

  let body: ReactNode;
  if (hasUsableMetrics && metrics) {
    body = (
      <>
        {metricsError && (
          <div className="ops-inline-alert" role="status">
            <span>
              Metrics refresh failed: {metricsError.message}. Showing the last good series from {formatClock(metricsUpdatedAt)}.
            </span>
            <button type="button" className="ops-btn ops-btn--tiny" onClick={onRetry}>
              Retry metrics
            </button>
          </div>
        )}
        <div className="ops-charts-grid">
          {CHART_SPECS.map((spec) => (
            <MetricChart
              key={spec.key}
              spec={spec}
              series={seriesByKey.get(spec.key) ?? null}
              windowMinutes={windowMinutes}
              stepSeconds={stepSeconds}
            />
          ))}
        </div>
      </>
    );
  } else if (reason !== null) {
    body = (
      <div className="ops-metrics-state" role="status">
        <span className="ops-metrics-state-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false">
            <path d="M3 17l5-5 4 3 6-8 3 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M3 21h18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity=".45" />
          </svg>
        </span>
        <div className="ops-metrics-state-copy">
          <h3>Prometheus data unavailable</h3>
          <p className="ops-metrics-state-reason">{reason}</p>
          <p className="ops-metrics-state-note">Topology, autoscaling events and logs keep updating. The charts return as soon as Prometheus answers.</p>
        </div>
        <button type="button" className="ops-btn ops-btn--outline" onClick={onRetry}>
          <RefreshGlyph />
          Retry metrics
        </button>
      </div>
    );
  } else {
    body = (
      <div className="ops-metrics-state ops-metrics-state--loading" role="status">
        <span className="ops-spinner" aria-hidden="true" />
        <div className="ops-metrics-state-copy">
          <h3>Loading Prometheus series</h3>
          <p className="ops-metrics-state-note">Seven range queries across the gateway and gRPC services.</p>
        </div>
      </div>
    );
  }

  return (
    <section className="ops-section ops-metrics" aria-labelledby="ops-metrics-title">
      <header className="ops-section-head">
        <div>
          <p className="ops-kicker">02 / Service metrics</p>
          <h2 id="ops-metrics-title">Service metrics</h2>
          <p className="ops-section-sub">
            Prometheus range queries <span aria-hidden="true">·</span> {windowMinutes}m window <span aria-hidden="true">·</span>{' '}
            {stepSeconds}s step. Latest sample sits at the top of each panel. Error rates read 0% when no errors
            are recorded; payments stays at 0 during a products-only load test.
          </p>
        </div>
        <div className="ops-section-side">
          <span className={`ops-prom-pill ops-prom-pill--${promState}`}>
            <span className="ops-prom-dot" aria-hidden="true" />
            {promLabel}
          </span>
        </div>
      </header>
      {body}
    </section>
  );
}

function RefreshGlyph() {
  return (
    <svg className="ops-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M20 12a8 8 0 1 1-2.4-5.7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M20 4.5V10h-5.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
