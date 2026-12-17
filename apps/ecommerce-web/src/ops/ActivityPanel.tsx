// Autoscaling activity: an explicit "Autoscaling now" state plus a newest-first, bounded feed
// that merges live snapshot diffs with Kubernetes scaling events from the same snapshot.

import { autoscalingSummary, formatClock, isAutoscalingNow, plural } from './derive';
import { IconActivity } from './Icons';
import type { ActivityDirection, ActivityEvent, OpsOverview } from './types';

const DIRECTION_LABEL: Record<ActivityDirection, string> = {
  up: 'Scale up',
  down: 'Scale down',
  info: 'Info',
  warn: 'Warning',
};

const DIRECTION_GLYPH: Record<ActivityDirection, string> = {
  up: '↑',
  down: '↓',
  info: '·',
  warn: '!',
};

interface ActivityPanelProps {
  overview: OpsOverview | null;
  events: readonly ActivityEvent[];
}

export function ActivityPanel({ overview, events }: ActivityPanelProps) {
  const active = isAutoscalingNow(overview);
  const parts = autoscalingSummary(overview);
  const summary = !overview
    ? 'Waiting for the first snapshot before any autoscaling state can be read.'
    : active
      ? parts.join(' · ') || 'Autoscaling conditions are present.'
      : 'All HPA targets are met and every service pool holds its baseline VPS count.';

  return (
    <section className="ops-section ops-activity" aria-labelledby="ops-activity-title">
      <header className="ops-section-head ops-section-head--compact">
        <div>
          <p className="ops-kicker">03 / Autoscaling</p>
          <h2 id="ops-activity-title">Autoscaling activity</h2>
          <p className="ops-section-sub">Newest first. Snapshot diffs merged with Kubernetes events from the same read.</p>
        </div>
      </header>

      <div className="ops-panel ops-activity-panel">
        <div className={`ops-autoscale-banner ${active ? 'is-active' : 'is-steady'}`}>
          <span className="ops-autoscale-pulse" aria-hidden="true" />
          <div className="ops-autoscale-body">
            <p className="ops-autoscale-title">{!overview ? 'Awaiting first snapshot' : active ? 'Autoscaling now' : 'Steady state'}</p>
            <p className="ops-autoscale-copy">{summary}</p>
          </div>
          {overview && active && <span className="ops-autoscale-tag">live</span>}
        </div>

        <ol className="ops-events" aria-live="polite" aria-relevant="additions" aria-label="Autoscaling activity, newest first">
          {events.map((event) => (
            <ActivityRow key={event.id} event={event} />
          ))}
        </ol>

        {events.length === 0 && (
          <div className="ops-activity-empty" role="status">
            <span className="ops-activity-empty-icon" aria-hidden="true">
              <IconActivity />
            </span>
            <div>
              <p className="ops-activity-empty-title">{overview ? 'No autoscaling activity yet' : 'Waiting for the first snapshot'}</p>
              <p>
                {overview
                  ? 'VPS, pod and readiness changes land here as consecutive snapshots are compared. Kubernetes scaling events show up alongside them.'
                  : 'The initial snapshot seeds the diff silently. Anything that changes after that appears here.'}
              </p>
            </div>
          </div>
        )}

        <footer className="ops-activity-foot">
          <div className="ops-event-legend" aria-label="Event color legend">
            <span>
              <span className="ops-event-legend-dot ops-event-legend-dot--up" aria-hidden="true" />
              scale up
            </span>
            <span>
              <span className="ops-event-legend-dot ops-event-legend-dot--down" aria-hidden="true" />
              scale down
            </span>
            <span>
              <span className="ops-event-legend-dot ops-event-legend-dot--info" aria-hidden="true" />
              info
            </span>
            <span>
              <span className="ops-event-legend-dot ops-event-legend-dot--warn" aria-hidden="true" />
              warning
            </span>
          </div>
          <span className="ops-activity-count">{plural(events.length, 'event')} in memory</span>
        </footer>
      </div>
    </section>
  );
}

function ActivityRow({ event }: { event: ActivityEvent }) {
  const directionLabel = DIRECTION_LABEL[event.direction];
  return (
    <li className={`ops-event ops-event--${event.direction}`} data-source={event.source}>
      <span className="ops-event-rail" aria-hidden="true">
        <span className="ops-event-node">{DIRECTION_GLYPH[event.direction]}</span>
      </span>
      <div className="ops-event-main">
        <div className="ops-event-top">
          <time
            className="ops-event-time"
            dateTime={event.at !== null ? new Date(event.at).toISOString() : undefined}
            title={event.at !== null ? new Date(event.at).toLocaleString() : 'Timestamp unavailable'}
          >
            {formatClock(event.at)}
          </time>
          <span className={`ops-svc-chip ops-svc-chip--${event.service ?? 'cluster'}`}>{event.service ?? 'cluster'}</span>
          <span className="ops-event-source" title={event.source === 'cluster' ? 'Kubernetes event from the snapshot' : 'Derived by diffing consecutive overview snapshots'}>
            {event.source === 'cluster' ? 'k8s event' : 'snapshot diff'}
          </span>
        </div>
        <p className="ops-event-title">
          <span className="ops-sr-only">{directionLabel}: </span>
          {event.title}
        </p>
        {event.detail && <p className="ops-event-detail">{event.detail}</p>}
      </div>
    </li>
  );
}
