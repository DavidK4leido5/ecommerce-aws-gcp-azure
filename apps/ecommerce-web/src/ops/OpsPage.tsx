// Northstar Ops: live operations console for the AWS stack. Same-origin only: the route is
// served by the gateway behind HAProxy basic auth, so every API call is a relative /api/ops/*
// request. Header, KPIs, topology, metrics, autoscaling activity and logs compose below.

import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ActivityPanel } from './ActivityPanel';
import { MetricsSection } from './Charts';
import { LogsPanel } from './LogsPanel';
import { TopologySection } from './Topology';
import {
  buildKpis,
  formatAge,
  formatMetricValue,
  formatUpdatedLabel,
  plural,
} from './derive';
import { IconAlert, IconArrowLeft, IconLock, IconRefresh, IconSpark } from './Icons';
import { useOpsData, type OpsData } from './useOpsData';
import './ops.css';

export default function OpsPage() {
  const data = useOpsData();

  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Northstar Ops';
    document.body.classList.add('ops-body');
    return () => {
      document.title = previousTitle;
      document.body.classList.remove('ops-body');
    };
  }, []);

  return (
    <div className="ops-page">
      <a className="ops-skip" href="#ops-main">
        Skip to the ops dashboard
      </a>
      <Topbar data={data} />
      <main className="ops-main" id="ops-main" tabIndex={-1}>
        <Hero data={data} />
        <Banners data={data} />
        <KpiStrip data={data} />
        <TopologySection
          overview={data.overview}
          newNodes={data.newNodes}
          error={data.overviewError}
          authRequired={data.authRequired}
          cpuSamples={data.cpuSamples}
          onRetry={data.refresh}
        />
        <MetricsSection
          metrics={data.metrics}
          metricsError={data.metricsError}
          metricsUpdatedAt={data.metricsUpdatedAt}
          authRequired={data.authRequired}
          onRetry={data.retryMetrics}
        />
        <div className="ops-lower">
          <ActivityPanel overview={data.overview} events={data.events} />
          <LogsPanel
            activeService={data.activeService}
            onSelectService={data.selectService}
            data={data.logData}
            error={data.logError}
            updatedAt={data.logUpdatedAt}
            loading={data.logLoading}
            paused={data.logsPaused}
            onTogglePause={data.toggleLogsPaused}
            onRetry={data.retryLogs}
            authRequired={data.authRequired}
            now={data.now}
          />
        </div>
      </main>
      <Footer />
    </div>
  );
}

// --- top bar ------------------------------------------------------------------------------

function Topbar({ data }: { data: OpsData }) {
  const { status, authRequired, now, overviewUpdatedAt, refreshing, refresh } = data;
  const label = authRequired
    ? 'Sign in required'
    : status === 'live'
      ? 'Live'
      : status === 'stale'
        ? 'Stale'
        : status === 'error'
          ? 'Error'
          : 'Connecting';
  const updated =
    overviewUpdatedAt !== null
      ? formatUpdatedLabel(overviewUpdatedAt, now)
      : status === 'loading'
        ? 'Connecting'
        : 'No snapshot yet';

  return (
    <header className="ops-topbar">
      <div className="ops-topbar-inner">
        <Link to="/" className="ops-brand" aria-label="Northstar Ops, back to storefront">
          <span className="ops-brand-mark" aria-hidden="true">
            <IconSpark />
          </span>
          <span className="ops-brand-name">
            Northstar <em>Ops</em>
          </span>
        </Link>

        <div className="ops-topbar-right">
          <div
            className={`ops-status ops-status--${authRequired ? 'error' : status}`}
            title={
              authRequired
                ? 'The ops API returned HTTP 401. Reload and enter the basic-auth credentials.'
                : status === 'live'
                  ? 'The overview snapshot is fresh and the last poll succeeded.'
                  : status === 'stale'
                    ? 'The last overview poll failed or is delayed. Last good data stays on screen.'
                    : status === 'error'
                      ? 'The overview stream has no good snapshot yet.'
                      : 'Waiting for the first overview snapshot.'
            }
          >
            <span className="ops-status-dot" aria-hidden="true" />
            <span className="ops-status-label">{label}</span>
            <span className="ops-status-sep" aria-hidden="true">
              ·
            </span>
            <span className="ops-status-time">{updated}</span>
          </div>

          <button
            type="button"
            className={`ops-btn ops-btn--refresh${refreshing ? ' is-refreshing' : ''}`}
            onClick={refresh}
            disabled={refreshing}
            aria-label="Refresh snapshot, metrics and logs"
          >
            <IconRefresh />
            <span className="ops-refresh-label">{refreshing ? 'Refreshing' : 'Refresh'}</span>
          </button>

          <Link to="/" className="ops-btn ops-btn--store" aria-label="Back to the storefront">
            <IconArrowLeft />
            <span className="ops-store-label">Storefront</span>
          </Link>
        </div>
      </div>
    </header>
  );
}

// --- intro --------------------------------------------------------------------------------

function prometheusState(data: OpsData): { label: string; tone: 'ok' | 'warn' | 'muted' } {
  const { overview, metrics } = data;
  if (data.authRequired) return { label: 'Auth required', tone: 'warn' };
  if (!overview) return { label: 'Checking', tone: 'muted' };
  if (!overview.prometheus.configured) return { label: 'Not configured', tone: 'muted' };
  if (!overview.prometheus.reachable) return { label: 'Unreachable', tone: 'warn' };
  if (metrics && !metrics.available) return { label: 'Unavailable', tone: 'warn' };
  return { label: 'Reachable', tone: 'ok' };
}

function Hero({ data }: { data: OpsData }) {
  const prom = prometheusState(data);
  return (
    <section className="ops-hero" aria-labelledby="ops-title">
      <div className="ops-hero-copy">
        <p className="ops-eyebrow">
          <span className="ops-eyebrow-dot" aria-hidden="true" />
          AWS control room <span aria-hidden="true">·</span> live telemetry
        </p>
        <h1 id="ops-title">Northstar Ops</h1>
        <p className="ops-lede">
          The whole storefront path at a glance: GitHub Pages, the HAProxy edge, the workload cluster and RDS. Snapshots
          land every 2 seconds, metrics every 9, and the autoscaling feed remembers what changed.
        </p>
      </div>
      <dl className="ops-hero-meta" aria-label="Console context">
        <div>
          <dt>Namespace</dt>
          <dd>{data.overview?.namespace ?? '-'}</dd>
        </div>
        <div>
          <dt>Snapshot cadence</dt>
          <dd>2s</dd>
        </div>
        <div>
          <dt>Metrics window</dt>
          <dd>
            {data.metrics?.windowMinutes ?? 15}m <span className="ops-meta-sub">· {data.metrics?.stepSeconds ?? 15}s step</span>
          </dd>
        </div>
        <div>
          <dt>Prometheus</dt>
          <dd className={`ops-meta-${prom.tone}`}>{prom.label}</dd>
        </div>
      </dl>
    </section>
  );
}

// --- banners: auth, errors, staleness -----------------------------------------------------

function Banners({ data }: { data: OpsData }) {
  const { authRequired, overview, overviewError, overviewUpdatedAt, status, now, refresh } = data;

  if (authRequired) {
    return (
      <div className="ops-banner ops-banner--auth" role="alert">
        <span className="ops-banner-icon" aria-hidden="true">
          <IconLock />
        </span>
        <div className="ops-banner-body">
          <p className="ops-banner-title">Sign in required, reload to authenticate</p>
          <p>
            The ops API answered HTTP 401. HAProxy basic auth protects <code>/ops</code> and <code>/api/ops</code>. Reload
            the page and enter the credentials from <code>infra/aws/generated/ops-basic-auth.txt</code>, or accept the
            browser prompt.
          </p>
          <p className="ops-banner-note">Polling is paused so the browser does not keep prompting for credentials.</p>
        </div>
        <div className="ops-banner-actions">
          <button type="button" className="ops-btn ops-btn--solid-light" onClick={() => window.location.reload()}>
            Reload page
          </button>
          <button type="button" className="ops-btn ops-btn--ghost" onClick={refresh}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (overviewError) {
    const age = overviewUpdatedAt !== null ? formatAge(Math.max(0, now - overviewUpdatedAt)) : null;
    return (
      <div className="ops-banner ops-banner--error" role="alert">
        <span className="ops-banner-icon" aria-hidden="true">
          <IconAlert />
        </span>
        <div className="ops-banner-body">
          <p className="ops-banner-title">{overview ? 'Showing the last good snapshot' : "Can't load the cluster snapshot"}</p>
          <p>
            {overview ? `Refreshing failed: ${overviewError.message}` : overviewError.message}
            {overview && age !== null ? ` The last good read was ${age}.` : ''} Polling keeps retrying every 2 seconds.
          </p>
        </div>
        <div className="ops-banner-actions">
          <button type="button" className="ops-btn ops-btn--solid-light" onClick={refresh}>
            <IconRefresh /> Retry now
          </button>
        </div>
      </div>
    );
  }

  if (status === 'stale' && overview && overviewUpdatedAt !== null) {
    return (
      <div className="ops-banner ops-banner--warn" role="status">
        <span className="ops-banner-icon" aria-hidden="true">
          <IconAlert />
        </span>
        <div className="ops-banner-body">
          <p className="ops-banner-title">Live data is delayed</p>
          <p>
            The last good snapshot is {formatAge(Math.max(0, now - overviewUpdatedAt))}. Polling is still running, so this
            should clear on the next read. Topology and events below show that snapshot.
          </p>
        </div>
        <div className="ops-banner-actions">
          <button type="button" className="ops-btn ops-btn--outline" onClick={refresh}>
            <IconRefresh /> Refresh now
          </button>
        </div>
      </div>
    );
  }

  return null;
}

// --- KPI strip ----------------------------------------------------------------------------

function KpiStrip({ data }: { data: OpsData }) {
  const { overview, metrics } = data;
  const kpis = buildKpis(overview, metrics);
  const metricsNote = metrics?.available ? 'Latest sample · 15m window' : 'Awaiting Prometheus samples';

  let vpsDetail: string;
  if (!overview || kpis.serviceVps === null) {
    vpsDetail = `Baseline ${kpis.vpsBaseline} · cap ${kpis.vpsMax}`;
  } else if (kpis.serviceVps === kpis.vpsBaseline) {
    vpsDetail = `At baseline (${kpis.vpsBaseline})`;
  } else if (kpis.serviceVps > kpis.vpsBaseline) {
    vpsDetail = `+${kpis.serviceVps - kpis.vpsBaseline} above baseline`;
  } else {
    vpsDetail = `${kpis.vpsBaseline - kpis.serviceVps} below baseline`;
  }
  const vpsTicks = Array.from({ length: Math.min(Math.max(kpis.vpsMax, 0), 12) }, (_, index) => index < (kpis.serviceVps ?? 0));

  return (
    <section className="ops-kpis" aria-label="Key performance indicators">
      <article className="ops-kpi">
        <div className="ops-kpi-top">
          <p className="ops-kpi-label">Gateway RPS</p>
          <span className="ops-kpi-index" aria-hidden="true">
            01
          </span>
        </div>
        <p className="ops-kpi-value">
          {formatMetricValue(kpis.gatewayRps, 'req/s')}
          <span className="ops-kpi-unit">req/s</span>
        </p>
        <p className="ops-kpi-detail">{metricsNote}</p>
      </article>

      <article className="ops-kpi">
        <div className="ops-kpi-top">
          <p className="ops-kpi-label">Gateway 5xx</p>
          <span className="ops-kpi-index" aria-hidden="true">
            02
          </span>
        </div>
        <p className="ops-kpi-value">
          {formatMetricValue(kpis.gatewayErrorPct, '%')}
          <span className="ops-kpi-unit">%</span>
        </p>
        <p className="ops-kpi-detail">Share of gateway responses returning 5xx</p>
      </article>

      <article className="ops-kpi">
        <div className="ops-kpi-top">
          <p className="ops-kpi-label">Gateway p95 latency</p>
          <span className="ops-kpi-index" aria-hidden="true">
            03
          </span>
        </div>
        <p className="ops-kpi-value">
          {formatMetricValue(kpis.gatewayP95Ms, 'ms')}
          <span className="ops-kpi-unit">ms</span>
        </p>
        <p className="ops-kpi-detail">95th percentile over the metric window</p>
      </article>

      <article className="ops-kpi">
        <div className="ops-kpi-top">
          <p className="ops-kpi-label">Service VPS</p>
          <span className="ops-kpi-index" aria-hidden="true">
            04
          </span>
        </div>
        <p className="ops-kpi-value">
          {kpis.serviceVps === null ? '-' : kpis.serviceVps}
          <span className="ops-kpi-unit">of {kpis.vpsMax} max</span>
        </p>
        <div className="ops-kpi-ticks" aria-hidden="true">
          {vpsTicks.map((filled, index) => (
            <span key={index} className={`ops-kpi-tick${filled ? ' is-filled' : ''}`} />
          ))}
        </div>
        <p className="ops-kpi-detail">{vpsDetail}</p>
      </article>

      <article className="ops-kpi">
        <div className="ops-kpi-top">
          <p className="ops-kpi-label">Running app pods</p>
          <span className="ops-kpi-index" aria-hidden="true">
            05
          </span>
        </div>
        <p className="ops-kpi-value">
          {kpis.runningPods === null ? '-' : kpis.runningPods}
          <span className="ops-kpi-unit">
            ready {kpis.readyPods === null ? '-' : kpis.readyPods}/{kpis.totalAppPods === null ? '-' : kpis.totalAppPods}
          </span>
        </p>
        <p className="ops-kpi-detail">
          {overview
            ? `pending ${kpis.pendingPods ?? 0} · ${plural(kpis.restarts ?? 0, 'restart')}`
            : 'Awaiting the first snapshot'}
        </p>
      </article>

      <article className={`ops-kpi${kpis.scalingNow ? ' ops-kpi--scaling' : ''}`}>
        <div className="ops-kpi-top">
          <p className="ops-kpi-label">Replicas vs HPA desired</p>
          <span className="ops-kpi-index" aria-hidden="true">
            06
          </span>
        </div>
        <p className="ops-kpi-value">
          {kpis.hpaCount > 0 ? `${kpis.hpaCurrent ?? '-'} / ${kpis.hpaDesired ?? '-'}` : '-'}
          <span className="ops-kpi-unit">current / desired</span>
        </p>
        <p className="ops-kpi-detail">
          {kpis.scalingNow ? (
            <span className="ops-kpi-flag">
              <span className="ops-kpi-flag-dot" aria-hidden="true" />
              Autoscaling now
            </span>
          ) : overview ? (
            kpis.hpaCount > 0 ? (
              `Across ${plural(kpis.hpaCount, 'HPA')}`
            ) : (
              'No HPAs reported'
            )
          ) : (
            'Awaiting HPA status'
          )}
        </p>
      </article>
    </section>
  );
}

function Footer() {
  return (
    <footer className="ops-footer">
      <div className="ops-footer-inner">
        <div className="ops-footer-brand">
          <span className="ops-footer-mark" aria-hidden="true">
            <IconSpark />
          </span>
          <span className="ops-footer-name">Northstar Ops</span>
          <span className="ops-footer-sep" aria-hidden="true">
            /
          </span>
          <span>Read-only cluster view</span>
        </div>
        <p className="ops-footer-meta">
          gateway <code>/api/ops</code> <span aria-hidden="true">·</span> overview 2s <span aria-hidden="true">·</span>{' '}
          metrics 9s <span aria-hidden="true">·</span> logs 2s <span aria-hidden="true">·</span> nothing here mutates the
          cluster
        </p>
        <Link to="/" className="ops-footer-link">
          Back to storefront
          <IconArrowLeft />
        </Link>
      </div>
    </footer>
  );
}
