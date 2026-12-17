// Live logs panel. Tabs pick the one active service; the hook fetches only that service and
// stops while paused. Lines are rendered as returned (capped at 120), oldest first, with
// auto-follow that yields to manual scrolling.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { APP_SERVICES, formatAge, formatClock, plural, shortPodName } from './derive';
import { IconPause, IconPlay, IconRefresh } from './Icons';
import type { OpsErrorInfo } from './api';
import type { OpsLogsResponse, ServiceName } from './types';

const POD_TAG_CLASSES = ['ops-podtag--0', 'ops-podtag--1', 'ops-podtag--2', 'ops-podtag--3'];
const MAX_RENDERED_LINES = 120;

interface LogsPanelProps {
  activeService: ServiceName;
  onSelectService: (service: ServiceName) => void;
  data: OpsLogsResponse | null;
  error: OpsErrorInfo | null;
  updatedAt: number | null;
  loading: boolean;
  paused: boolean;
  onTogglePause: () => void;
  onRetry: () => void;
  authRequired: boolean;
  now: number;
}

function hashPod(podName: string, pods: readonly string[]): number {
  const index = pods.indexOf(podName);
  if (index >= 0) return index % POD_TAG_CLASSES.length;
  let hash = 0;
  for (let position = 0; position < podName.length; position += 1) {
    hash = (hash * 31 + podName.charCodeAt(position)) >>> 0;
  }
  return hash % POD_TAG_CLASSES.length;
}

function podTagClass(podName: string, pods: readonly string[]): string {
  return POD_TAG_CLASSES[hashPod(podName, pods)];
}

export function LogsPanel({
  activeService,
  onSelectService,
  data,
  error,
  updatedAt,
  loading,
  paused,
  onTogglePause,
  onRetry,
  authRequired,
  now,
}: LogsPanelProps) {
  const [follow, setFollow] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);

  const pods = data?.pods ?? [];
  const lines = (data?.lines ?? []).slice(-MAX_RENDERED_LINES);
  const hasData = data !== null;

  // Switching services returns to auto-follow, with a fresh scroll container.
  useEffect(() => {
    setFollow(true);
  }, [activeService]);

  // Auto-follow: after every poll, keep the newest line in view while follow is on. Manual
  // scrolling up turns follow off in handleScroll, so this effect never fights the user.
  useEffect(() => {
    if (!follow) return;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [follow, paused, data, activeService]);

  const handleScroll = () => {
    const node = bodyRef.current;
    if (!node) return;
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
    if (!atBottom && follow) setFollow(false);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const currentIndex = APP_SERVICES.indexOf(activeService);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % APP_SERVICES.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + APP_SERVICES.length) % APP_SERVICES.length;
    else if (event.key === 'Home') nextIndex = 0;
    else nextIndex = APP_SERVICES.length - 1;
    const next = APP_SERVICES[nextIndex];
    onSelectService(next);
    tabsRef.current?.querySelector<HTMLButtonElement>(`[data-service="${next}"]`)?.focus();
  };

  const logNote =
    activeService === 'gateway' ? (
      <>
        <strong>Gateway access lines are sampled</strong> at roughly 5 per second, plus every 5xx, with app output mixed in.
      </>
    ) : (
      <>
        <strong>Pod stdout</strong> from every {activeService} replica, merged and sorted oldest first.
      </>
    );

  let bodyContent: ReactNode;
  if (error && !hasData) {
    bodyContent = (
      <div className="ops-log-state ops-log-state--error" role="alert">
        <p className="ops-log-state-title">{authRequired ? 'Sign in required' : `Can't load ${activeService} logs`}</p>
        <p>{authRequired ? 'Reload the page to authenticate, then the log stream resumes on its own.' : error.message}</p>
        <button type="button" className="ops-btn ops-btn--tiny" onClick={onRetry}>
          <IconRefresh /> Retry logs
        </button>
      </div>
    );
  } else if (paused && !hasData) {
    bodyContent = (
      <div className="ops-log-state">
        <p className="ops-log-state-title">Log polling is paused</p>
        <p>Resume to fetch {activeService} lines. Other panels keep updating while logs wait.</p>
        <button type="button" className="ops-btn ops-btn--tiny" onClick={onTogglePause}>
          <IconPlay /> Resume logs
        </button>
      </div>
    );
  } else if (loading && !hasData) {
    bodyContent = (
      <div className="ops-log-state ops-log-state--loading" role="status">
        <span className="ops-spinner" aria-hidden="true" />
        <div>
          <p className="ops-log-state-title">Reading {activeService} logs</p>
          <p>Fetching the tail of each replica and merging by timestamp.</p>
        </div>
      </div>
    );
  } else if (!hasData) {
    bodyContent = (
      <div className="ops-log-state">
        <p className="ops-log-state-title">Waiting for {activeService} logs</p>
        <p>The stream starts on the next poll.</p>
      </div>
    );
  } else if (lines.length === 0) {
    bodyContent = (
      <div className="ops-log-state">
        <p className="ops-log-state-title">No {activeService} log lines yet</p>
        <p>
          {activeService === 'gateway'
            ? 'Sampled access lines and app output will appear here as traffic reaches the gateway.'
            : `Pod stdout from ${activeService} replicas will appear here as they handle requests.`}
        </p>
      </div>
    );
  } else {
    bodyContent = (
      <div className="ops-log-lines" role="log" aria-live="off" aria-label={`${activeService} log lines, oldest first`}>
        {lines.map((line, index) => {
          const parsed = line.timestamp !== null ? Date.parse(line.timestamp) : Number.NaN;
          const time = Number.isFinite(parsed) ? formatClock(parsed) : '--:--:--';
          const tag = podTagClass(line.pod, pods);
          return (
            <div className="ops-log-line" key={`${index}-${line.pod}-${line.timestamp ?? ''}`}>
              <time className="ops-log-time" dateTime={line.timestamp ?? undefined} title={line.timestamp ?? undefined}>
                {time}
              </time>
              <span className={`ops-log-pod ops-podtag ${tag}`} title={line.pod}>
                {shortPodName(line.pod)}
              </span>
              <span className="ops-log-text">{line.line.length > 0 ? line.line : ' '}</span>
            </div>
          );
        })}
      </div>
    );
  }

  const footerStatus = paused
    ? 'Paused · polling stopped'
    : loading && !hasData
      ? 'Connecting'
      : updatedAt !== null
        ? `Updated ${formatAge(Math.max(0, now - updatedAt))}`
        : 'Awaiting logs';

  return (
    <section className="ops-section ops-logs" aria-labelledby="ops-logs-title">
      <header className="ops-section-head ops-section-head--compact">
        <div>
          <p className="ops-kicker">04 / Live logs</p>
          <h2 id="ops-logs-title">Pod logs</h2>
          <p className="ops-section-sub">One active service at a time, repolled every 2 seconds while visible and unpaused.</p>
        </div>
      </header>

      <div className="ops-panel ops-logs-panel">
        <div className="ops-log-toolbar">
          <div
            className="ops-log-tabs"
            role="tablist"
            aria-label="Log source service"
            ref={tabsRef}
            onKeyDown={handleTabKeyDown}
          >
            {APP_SERVICES.map((service) => {
              const selected = service === activeService;
              return (
                <button
                  key={service}
                  type="button"
                  role="tab"
                  id={`ops-log-tab-${service}`}
                  aria-selected={selected}
                  aria-controls="ops-log-panel"
                  tabIndex={selected ? 0 : -1}
                  data-service={service}
                  className={`ops-log-tab ops-log-tab--${service}${selected ? ' is-active' : ''}`}
                  onClick={() => onSelectService(service)}
                >
                  <span className="ops-log-tab-dot" aria-hidden="true" />
                  {service}
                </button>
              );
            })}
          </div>

          <div className="ops-log-pods" aria-label={hasData ? `${plural(pods.length, 'pod')} reporting` : 'Pods loading'}>
            <span className="ops-log-pods-count">{hasData ? plural(pods.length, 'pod') : 'pods -'}</span>
            {pods.map((pod) => (
              <span key={pod} className={`ops-podtag ${podTagClass(pod, pods)}`} title={pod}>
                {shortPodName(pod)}
              </span>
            ))}
          </div>

          <div className="ops-log-controls">
            <button type="button" className={`ops-control-btn${paused ? ' is-resume' : ''}`} onClick={onTogglePause}>
              {paused ? <IconPlay /> : <IconPause />}
              {paused ? 'Resume logs' : 'Pause logs'}
            </button>
            <button
              type="button"
              className="ops-control-btn"
              aria-pressed={follow}
              title="Auto-scroll to the newest line; scrolling up turns this off"
              onClick={() => setFollow((value) => !value)}
            >
              <span className={`ops-follow-dot${follow ? ' is-on' : ''}`} aria-hidden="true" />
              Follow newest
            </button>
          </div>
        </div>

        <p className="ops-log-note">{logNote}</p>

        {error && hasData && (
          <div className="ops-log-alert" role="status">
            <span>
              Log refresh failed: {error.message}. Showing lines from {updatedAt !== null ? formatClock(updatedAt) : 'the last good poll'}.
            </span>
            <button type="button" className="ops-btn ops-btn--tiny" onClick={onRetry}>
              Retry logs
            </button>
          </div>
        )}

        <div
          className="ops-log-body"
          id="ops-log-panel"
          role="tabpanel"
          aria-labelledby={`ops-log-tab-${activeService}`}
          tabIndex={0}
          ref={bodyRef}
          onScroll={handleScroll}
        >
          {bodyContent}
        </div>

        <footer className="ops-log-foot">
          <span>{footerStatus}</span>
          <span className="ops-log-foot-meta">
            {lines.length} {lines.length === 1 ? 'line' : 'lines'} <span aria-hidden="true">·</span> oldest first, newest last
            {paused && data ? ' · frozen' : ''}
          </span>
          {!follow && lines.length > 0 && (
            <button type="button" className="ops-btn ops-btn--tiny ops-jump-btn" onClick={() => setFollow(true)}>
              Jump to newest ↓
            </button>
          )}
        </footer>
      </div>
    </section>
  );
}
