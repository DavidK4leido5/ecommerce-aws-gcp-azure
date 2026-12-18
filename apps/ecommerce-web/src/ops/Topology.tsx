// Live topology: static architecture (Clients, Manager EC2, RDS) around a cluster box built
// from the latest overview snapshot. Every VPS card, meter, HPA readout and pod chip below the
// cluster header is live data; only the labelled "static" cards and pinned add-on names are fixed.

import type { ReactNode } from 'react';
import { CpuSparkline } from './Charts';
import {
  buildPools,
  clampPct,
  formatClock,
  formatCpuMilli,
  formatMemoryMi,
  nodeMeterPct,
  PODS_PER_VPS,
  podsOnNode,
  shortPodName,
  type PoolView,
} from './derive';
import {
  IconAlert,
  IconDatabase,
  IconGlobe,
  IconRefresh,
  IconServer,
  IconShield,
} from './Icons';
import type { OpsErrorInfo } from './api';
import type { CpuSample, OpsNode, OpsOverview, OpsPod, ServiceName } from './types';

const PLATFORM_ADDONS = ['NGF', 'CoreDNS', 'metrics-server', 'Prometheus'];

interface TopologySectionProps {
  overview: OpsOverview | null;
  newNodes: ReadonlySet<string>;
  error: OpsErrorInfo | null;
  authRequired: boolean;
  cpuSamples: Record<ServiceName, CpuSample[]>;
  onRetry: () => void;
}

export function TopologySection({ overview, newNodes, error, authRequired, cpuSamples, onRetry }: TopologySectionProps) {
  return (
    <section className="ops-section ops-topology" aria-labelledby="ops-topology-title">
      <header className="ops-section-head">
        <div>
          <p className="ops-kicker">01 / Live topology</p>
          <h2 id="ops-topology-title">Request path &amp; workload cluster</h2>
          <p className="ops-section-sub">
            From GitHub Pages to RDS, with every VPS, HPA and pod in between. The dark cluster panel is rebuilt from each
            snapshot; the outer architecture cards are fixed reference points.
          </p>
        </div>
        <div className="ops-section-side">
          <div className="ops-legend" aria-label="Topology legend">
            <span className="ops-legend-item">
              <span className="ops-legend-swatch ops-legend-swatch--live" aria-hidden="true" /> live snapshot
            </span>
            <span className="ops-legend-item">
              <span className="ops-legend-swatch ops-legend-swatch--static" aria-hidden="true" /> static architecture
            </span>
            <span className="ops-legend-item">
              <span className="ops-legend-swatch ops-legend-swatch--scaling" aria-hidden="true" /> scaling
            </span>
          </div>
        </div>
      </header>

      {overview ? (
        <TopologyBoard overview={overview} newNodes={newNodes} cpuSamples={cpuSamples} />
      ) : (
        <TopologyFallback error={error} authRequired={authRequired} onRetry={onRetry} />
      )}
    </section>
  );
}

function TopologyFallback({ error, authRequired, onRetry }: { error: OpsErrorInfo | null; authRequired: boolean; onRetry: () => void }) {
  if (authRequired) {
    return (
      <div className="ops-topology-state" role="status">
        <span className="ops-topology-state-icon" aria-hidden="true">
          <IconShield />
        </span>
        <div>
          <h3>Topology needs credentials</h3>
          <p>Sign in required, reload to authenticate. The topology appears once the gateway accepts the ops credentials.</p>
        </div>
      </div>
    );
  }
  if (error) {
    return (
      <div className="ops-topology-state ops-topology-state--error" role="alert">
        <span className="ops-topology-state-icon" aria-hidden="true">
          <IconAlert />
        </span>
        <div>
          <h3>The cluster snapshot did not load</h3>
          <p>{error.message}</p>
          <p className="ops-topology-state-note">Polling keeps retrying every 2 seconds. You can also try again now.</p>
        </div>
        <button type="button" className="ops-btn ops-btn--outline" onClick={onRetry}>
          <IconRefresh /> Retry snapshot
        </button>
      </div>
    );
  }
  return (
    <div className="ops-topology-state ops-topology-state--loading" role="status">
      <span className="ops-radar" aria-hidden="true">
        <span />
      </span>
      <div>
        <h3>Reading the first cluster snapshot</h3>
        <p>Nodes, pods, HPAs and Kubernetes events arrive together. The first read stays silent in the event feed.</p>
      </div>
    </div>
  );
}

function TopologyBoard({
  overview,
  newNodes,
  cpuSamples,
}: {
  overview: OpsOverview;
  newNodes: ReadonlySet<string>;
  cpuSamples: Record<ServiceName, CpuSample[]>;
}) {
  const pools = buildPools(overview);
  const controlNodes = overview.nodes.filter((node) => node.pool === 'control-plane');
  const platformNodes = overview.nodes.filter((node) => node.pool === 'platform');
  const controlNames = new Set(controlNodes.map((node) => node.name));
  const platformNames = new Set(platformNodes.map((node) => node.name));
  const ingressPods = overview.pods.filter((pod) => pod.service === 'ingress');
  const ingressPodNames = new Set(ingressPods.map((pod) => pod.name));
  const controlPods = overview.pods.filter((pod) => pod.node !== null && controlNames.has(pod.node));
  const platformPods = overview.pods.filter(
    (pod) => pod.node !== null && platformNames.has(pod.node) && !ingressPodNames.has(pod.name),
  );
  const snapshotMs = Date.parse(overview.timestamp);
  const snapshotClock = Number.isFinite(snapshotMs) ? formatClock(snapshotMs) : '--:--:--';

  return (
    <div className="ops-topology-board">
      <div className="ops-top-row">
        <article className="ops-arch-card ops-arch-card--client" aria-labelledby="ops-arch-clients">
          <ArchHead kind="Entry" icon={<IconGlobe />} tag="static" />
          <h3 id="ops-arch-clients" className="ops-arch-title">
            Clients
          </h3>
          <p className="ops-arch-sub">GitHub Pages &middot; React storefront</p>
          <ul className="ops-arch-list">
            <li>Static SPA bundle</li>
            <li>Calls the API host over HTTPS</li>
          </ul>
          <p className="ops-arch-note">The storefront is a static build. All live state comes from the API hostname below.</p>
        </article>

        <Connector direction="right" label="HTTPS :443" />

        <article className="ops-arch-card ops-arch-card--control" aria-labelledby="ops-arch-manager">
          <ArchHead kind="Edge + control" icon={<IconShield />} tag="static" control />
          <h3 id="ops-arch-manager" className="ops-arch-title">
            Manager EC2 <span className="ops-arch-type">t4g.small</span>
          </h3>
          <p className="ops-arch-sub">HAProxy TLS, HAProxy basic auth and the cluster API</p>
          <ul className="ops-arch-pills" aria-label="Manager responsibilities">
            <li>HAProxy TLS</li>
            <li>Basic auth /ops</li>
            <li title="Cluster API">CAPI</li>
            <li title="Cluster API Provider AWS">CAPA</li>
            <li title="Cluster Autoscaler">CA</li>
          </ul>
          <p className="ops-arch-note">
            Terminates TLS, gates /ops and /api/ops, forwards to the NGF NodePort, and manages the workload cluster.
          </p>
        </article>
      </div>

      <Connector direction="down" label="HAProxy :443 → NGF / NodePort :30080" />

      <div className="ops-cluster">
        <header className="ops-cluster-head">
          <div className="ops-cluster-heading">
            <div className="ops-cluster-title-row">
              <span className="ops-cluster-mark" aria-hidden="true">
                <IconServer />
              </span>
              <h3>Workload cluster</h3>
              <span className="ops-tag ops-tag--live">
                <span className="ops-live-dot" aria-hidden="true" /> live
              </span>
            </div>
            <p className="ops-cluster-meta">
              namespace <code>{overview.namespace}</code>
              <span aria-hidden="true"> · </span>
              {overview.nodes.length} nodes
              <span aria-hidden="true"> · </span>
              {overview.pods.length} pods
              <span aria-hidden="true"> · </span>
              snapshot {snapshotClock}
            </p>
          </div>
          <p className="ops-cluster-hint">
            Control plane stays off the request path <span aria-hidden="true">·</span> up to {PODS_PER_VPS} app pods per VPS
          </p>
        </header>

        <RequestPath />

        <div className="ops-platform-row">
          <SystemPoolCard
            role="control-plane"
            nodes={controlNodes}
            pods={controlPods}
            newNodes={newNodes}
            addons={[]}
          />
          <SystemPoolCard role="platform" nodes={platformNodes} pods={platformPods} newNodes={newNodes} addons={PLATFORM_ADDONS} ingressPods={ingressPods} />
        </div>

        <div className="ops-pools">
          {pools.map((pool) => (
            <ServicePoolCard key={pool.service} pool={pool} newNodes={newNodes} cpuSamples={cpuSamples[pool.service]} />
          ))}
        </div>
      </div>

      <Connector direction="down" label="gRPC → RDS · TLS :5432" />

      <article className="ops-arch-card ops-arch-card--data" aria-labelledby="ops-arch-rds">
        <ArchHead kind="Data layer" icon={<IconDatabase />} tag="static" />
        <div className="ops-arch-data-row">
          <div>
            <h3 id="ops-arch-rds" className="ops-arch-title">
              RDS for PostgreSQL <span className="ops-arch-version">17.12</span>
            </h3>
            <p className="ops-arch-sub">Managed database in private DB subnets</p>
          </div>
          <ul className="ops-arch-pills" aria-label="Database properties">
            <li>Private DB subnets</li>
            <li>TLS :5432</li>
            <li>No public access</li>
          </ul>
        </div>
        <p className="ops-arch-note">
          Only the gateway, inventory and payments services reach it over TLS. The storefront never talks to the database
          directly.
        </p>
      </article>
    </div>
  );
}

function ArchHead({ kind, icon, tag, control }: { kind: string; icon: ReactNode; tag: string; control?: boolean }) {
  return (
    <div className="ops-arch-head">
      <span className="ops-arch-kind">
        <span className="ops-arch-kind-icon" aria-hidden="true">
          {icon}
        </span>
        {kind}
      </span>
      <span className={`ops-tag ops-tag--${control ? 'control' : 'static'}`}>{tag}</span>
    </div>
  );
}

function Connector({ direction, label }: { direction: 'right' | 'down'; label: string }) {
  return (
    <div className={`ops-connector ops-connector--${direction}`}>
      <span className="ops-connector-track" aria-hidden="true">
        <span className="ops-connector-pulse" />
        <span className="ops-connector-arrow" />
      </span>
      <span className="ops-connector-label">{label}</span>
    </div>
  );
}

const PATH_STEPS: { label: string; tone?: ServiceName | 'rds' }[] = [
  { label: 'HTTPS' },
  { label: 'HAProxy :443' },
  { label: 'NGF / NodePort :30080' },
  { label: 'gateway', tone: 'gateway' },
  { label: 'inventory', tone: 'inventory' },
  { label: 'payments', tone: 'payments' },
  { label: 'RDS PostgreSQL', tone: 'rds' },
];

function RequestPath() {
  return (
    <div
      className="ops-path-strip"
      role="group"
      aria-label="Request path: HTTPS to HAProxy port 443, to NGF NodePort 30080, to gateway, then inventory and payments over gRPC, then RDS PostgreSQL on TLS port 5432."
    >
      <span className="ops-path-title" aria-hidden="true">
        Request path
      </span>
      <div className="ops-path-flow" aria-hidden="true">
        {PATH_STEPS.map((step, index) => (
          <span key={step.label} className="ops-path-piece">
            {index > 0 && <span className="ops-path-arrow">→</span>}
            {step.label === 'inventory' && <span className="ops-path-hint">gRPC</span>}
            <span className={`ops-path-node${step.tone ? ` ops-path-node--${step.tone}` : ''}`}>{step.label}</span>
            {step.label === 'inventory' && <span className="ops-path-plus">+</span>}
          </span>
        ))}
      </div>
    </div>
  );
}

// --- node / pod building blocks ---------------------------------------------------------

function ReadyBadge({ ready }: { ready: boolean }) {
  return (
    <span className={`ops-ready ${ready ? 'ops-ready--on' : 'ops-ready--off'}`}>
      <span className="ops-ready-dot" aria-hidden="true" />
      {ready ? 'Ready' : 'Not ready'}
    </span>
  );
}

function Meter({ label, value, max, pct }: { label: string; value: string; max?: string; pct: number | null }) {
  const rounded = pct === null ? null : Math.round(pct);
  return (
    <div className="ops-meter">
      <div className="ops-meter-head">
        <span className="ops-meter-label">{label}</span>
        <span className="ops-meter-value">
          {value}
          {max ? <span> / {max}</span> : null}
        </span>
      </div>
      {rounded === null ? (
        <div className="ops-meter-track ops-meter-track--empty" role="img" aria-label={`${label} usage unavailable`} />
      ) : (
        <div
          className="ops-meter-track"
          role="meter"
          aria-label={`${label} usage`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={rounded}
          aria-valuetext={`${rounded} percent of allocatable`}
        >
          <span className={`ops-meter-fill${rounded >= 85 ? ' is-hot' : ''}`} style={{ width: `${Math.max(2, Math.min(100, rounded))}%` }} />
        </div>
      )}
    </div>
  );
}

function percentOf(value: number | null, base: number | null | undefined): number | null {
  return value !== null && typeof base === 'number' && Number.isFinite(base) && base > 0 ? (value / base) * 100 : null;
}

function podCpuPercent(pod: OpsPod): number | null {
  return percentOf(pod.cpuMilli, pod.requests?.cpuMilli);
}

function podMemoryPercent(pod: OpsPod): number | null {
  return percentOf(pod.memoryMi, pod.limits?.memoryMi ?? pod.requests?.memoryMi);
}

function PodUsageRows({ pods }: { pods: readonly OpsPod[] }) {
  const rows = pods.filter((pod) => pod.service !== 'ingress' && pod.service !== 'other');
  if (rows.length === 0) return null;
  return (
    <div className="ops-pod-usage" aria-label={`Per-pod CPU and memory, up to ${PODS_PER_VPS} pods per VPS`}>
      <div className="ops-pod-usage-head">
        <span>Per-pod CPU / memory</span>
        <span>up to {PODS_PER_VPS} pods / VPS</span>
      </div>
      {rows.map((pod) => {
        const cpuPct = podCpuPercent(pod);
        const memPct = podMemoryPercent(pod);
        const cpuBase = pod.requests?.cpuMilli ?? null;
        const memBase = pod.limits?.memoryMi ?? pod.requests?.memoryMi ?? null;
        return (
          <div key={pod.name} className={`ops-pod-usage-row${pod.ready ? '' : ' is-pending'}`}>
            <div className="ops-pod-usage-top">
              <code>{shortPodName(pod.name)}</code>
              <span>{pod.node ? pod.node.split('.')[0] : pod.phase}</span>
            </div>
            <div className="ops-pod-usage-metrics">
              <span>
                CPU {pod.cpuMilli === null ? 'n/a' : formatCpuMilli(pod.cpuMilli)}
                {cpuBase !== null && cpuBase > 0 ? ` / ${formatCpuMilli(cpuBase)}` : ''}
                {cpuPct === null ? '' : ` (${Math.round(cpuPct)}%)`}
              </span>
              <span>
                MEM {pod.memoryMi === null ? 'n/a' : formatMemoryMi(pod.memoryMi)}
                {memBase !== null && memBase > 0 ? ` / ${formatMemoryMi(memBase)}` : ''}
                {memPct === null ? '' : ` (${Math.round(memPct)}%)`}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function NodeFacts({ node }: { node: OpsNode }) {
  const pct = nodeMeterPct(node);
  const cpuUsed = node.usage?.cpuMilli ?? null;
  const memUsed = node.usage?.memoryMi ?? null;
  const cpuText = cpuUsed === null ? 'n/a' : `${formatCpuMilli(cpuUsed)}${pct.cpu === null ? '' : ` (${Math.round(pct.cpu)}%)`}`;
  const memText = memUsed === null ? 'n/a' : `${formatMemoryMi(memUsed)}${pct.memory === null ? '' : ` (${Math.round(pct.memory)}%)`}`;
  return (
    <>
      <p className="ops-node-meta">
        <span className="ops-node-type">{node.instanceType ?? 'instance type n/a'}</span>
        <span aria-hidden="true"> · </span>
        <span>{node.zone ?? 'zone n/a'}</span>
        <span aria-hidden="true"> · </span>
        <span className="ops-node-ip">{node.internalIp ?? 'IP n/a'}</span>
      </p>
      <div className="ops-meters">
        <Meter
          label="CPU"
          value={cpuText}
          max={cpuUsed === null ? undefined : formatCpuMilli(node.allocatable.cpuMilli)}
          pct={pct.cpu}
        />
        <Meter
          label="MEM"
          value={memText}
          max={memUsed === null ? undefined : formatMemoryMi(node.allocatable.memoryMi)}
          pct={pct.memory}
        />
      </div>
    </>
  );
}

function AppPodChip({ pod }: { pod: OpsPod }) {
  const cpuPct = podCpuPercent(pod);
  const memPct = podMemoryPercent(pod);
  const cpu = pod.cpuMilli === null ? 'n/a' : `${formatCpuMilli(pod.cpuMilli)}${cpuPct === null ? '' : ` (${Math.round(cpuPct)}%)`}`;
  const mem = pod.memoryMi === null ? 'n/a' : `${formatMemoryMi(pod.memoryMi)}${memPct === null ? '' : ` (${Math.round(memPct)}%)`}`;
  const detail = [
    `${pod.name} · ${pod.phase} · ${pod.ready ? 'ready' : 'not ready'}`,
    cpuPct === null ? null : `CPU ${Math.round(cpuPct)}% of ${formatCpuMilli(pod.requests?.cpuMilli ?? 0)} request`,
    memPct === null ? null : `MEM ${Math.round(memPct)}% of ${formatMemoryMi(pod.limits?.memoryMi ?? pod.requests?.memoryMi ?? 0)} ${pod.limits?.memoryMi ? 'limit' : 'request'}`,
  ].filter((part): part is string => part !== null).join(' · ');
  return (
    <div
      className={`ops-pod ${pod.ready ? 'ops-pod--ready' : 'ops-pod--not-ready'}`}
      title={detail}
    >
      <div className="ops-pod-top">
        <span className="ops-pod-dot" aria-hidden="true" />
        <code className="ops-pod-name">{shortPodName(pod.name)}</code>
        <span className="ops-pod-phase">{pod.phase}</span>
        <span className={`ops-pod-ready`}>{pod.ready ? 'ready' : 'not ready'}</span>
      </div>
      <div className="ops-pod-metrics">
        <span>CPU {cpu}</span>
        <span>MEM {mem}</span>
        <span className={pod.restarts > 0 ? 'is-warn' : undefined}>
          {pod.restarts} {pod.restarts === 1 ? 'restart' : 'restarts'}
        </span>
      </div>
      <span className="ops-sr-only">
        Pod {pod.name}, {pod.phase}, {pod.ready ? 'ready' : 'not ready'}
      </span>
    </div>
  );
}

function SystemPodChip({ pod }: { pod: OpsPod }) {
  const cpu = pod.cpuMilli === null ? 'n/a' : formatCpuMilli(pod.cpuMilli);
  const mem = pod.memoryMi === null ? 'n/a' : formatMemoryMi(pod.memoryMi);
  const kind = pod.service === 'ingress' ? 'ingress' : pod.service === 'other' ? 'system' : pod.service;
  return (
    <span className={`ops-syspod ${pod.ready ? 'ops-syspod--ready' : 'ops-syspod--not-ready'}`} title={pod.name}>
      <span className="ops-syspod-dot" aria-hidden="true" />
      <span className="ops-syspod-kind">{kind}</span>
      <code>{shortPodName(pod.name)}</code>
      <span>{pod.phase}</span>
      <span>{pod.ready ? 'ready' : 'not ready'}</span>
      <span>CPU {cpu}</span>
      <span>MEM {mem}</span>
      <span>
        {pod.restarts} {pod.restarts === 1 ? 'restart' : 'restarts'}
      </span>
    </span>
  );
}

function ServiceNodeCard({
  node,
  pods,
  isNew,
  service,
}: {
  node: OpsNode;
  pods: OpsPod[];
  isNew: boolean;
  service: ServiceName;
}) {
  const appPods = pods.filter((pod) => pod.service === service);
  const otherPods = pods.filter((pod) => pod.service !== service);
  return (
    <article className={`ops-node${isNew ? ' ops-node--new' : ''}`} data-node={node.name}>
      <header className="ops-node-head">
        <div className="ops-node-id">
          <span className="ops-node-kind">VPS</span>
          <h5 className="ops-node-name">{node.name}</h5>
        </div>
        <div className="ops-node-badges">
          {isNew && <span className="ops-new-badge">new VPS</span>}
          <ReadyBadge ready={node.ready} />
        </div>
      </header>
      <NodeFacts node={node} />
      <div className="ops-node-pods">
        {appPods.length > 0 ? (
          <>
            <p className="ops-node-pods-label">
              App pods <span>{appPods.length}</span>
            </p>
            <div className="ops-pod-list">
              {appPods.map((pod) => (
                <AppPodChip key={pod.name} pod={pod} />
              ))}
            </div>
          </>
        ) : (
          <p className="ops-node-empty">No {service} pod scheduled on this VPS yet.</p>
        )}
        {otherPods.length > 0 && (
          <div className="ops-syspod-list">
            <p className="ops-node-pods-label">System pods on this node</p>
            {otherPods.map((pod) => (
              <SystemPodChip key={pod.name} pod={pod} />
            ))}
          </div>
        )}
      </div>
    </article>
  );
}

function SystemPoolCard({
  role,
  nodes,
  pods,
  newNodes,
  addons,
  ingressPods = [],
}: {
  role: 'control-plane' | 'platform';
  nodes: OpsNode[];
  pods: OpsPod[];
  newNodes: ReadonlySet<string>;
  addons: string[];
  ingressPods?: OpsPod[];
}) {
  const isPlatform = role === 'platform';
  return (
    <article className={`ops-syscard ops-syscard--${role}`} data-pool={role} aria-label={isPlatform ? 'Platform node pool' : 'Control-plane node pool'}>
      <header className="ops-syscard-head">
        <div>
          <p className="ops-syscard-pool">pool &middot; {role}</p>
          <h4 className="ops-syscard-title">{isPlatform ? 'Platform node' : 'Control-plane node'}</h4>
        </div>
        <span className={`ops-tag ${isPlatform ? 'ops-tag--addons' : 'ops-tag--control'}`}>{isPlatform ? 'pinned add-ons' : 'control'}</span>
      </header>

      {isPlatform && (
        <div className="ops-addons">
          <p className="ops-addons-label">Pinned to this pool</p>
          <ul className="ops-addon-list" aria-label="Pinned platform add-ons">
            {addons.map((addon) => (
              <li key={addon} className="ops-addon">
                {addon}
              </li>
            ))}
          </ul>
        </div>
      )}

      {nodes.length === 0 ? (
        <p className="ops-empty-mini">
          {isPlatform ? 'No platform node reported in this snapshot.' : 'No control-plane node reported in this snapshot.'}
        </p>
      ) : (
        <div className="ops-sysnode-list">
          {nodes.map((node) => {
            const isNew = newNodes.has(node.name);
            const nodePods = pods.filter((pod) => pod.node === node.name);
            return (
              <div key={node.name} className={`ops-sysnode${isNew ? ' ops-sysnode--new' : ''}`} data-node={node.name}>
                <div className="ops-node-head">
                  <div className="ops-node-id">
                    <span className="ops-node-kind">VPS</span>
                    <h5 className="ops-node-name">{node.name}</h5>
                  </div>
                  <div className="ops-node-badges">
                    {isNew && <span className="ops-new-badge">new VPS</span>}
                    <ReadyBadge ready={node.ready} />
                  </div>
                </div>
                <NodeFacts node={node} />
                {nodePods.length > 0 && (
                  <div className="ops-sysnode-pods">
                    <p className="ops-node-pods-label">Ecommerce pods here</p>
                    {nodePods.map((pod) => (
                      <SystemPodChip key={pod.name} pod={pod} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {isPlatform && (
        <div className="ops-ingress-slots">
          <p className="ops-node-pods-label">
            Ingress data plane <span>{ingressPods.length}</span>
          </p>
          {ingressPods.length > 0 ? (
            <div className="ops-syspod-list">
              {ingressPods.map((pod) => (
                <SystemPodChip key={pod.name} pod={pod} />
              ))}
            </div>
          ) : (
            <p className="ops-node-empty">No ingress pod in this snapshot.</p>
          )}
        </div>
      )}

      <p className="ops-syscard-note">
        {isPlatform
          ? 'NGF, CoreDNS, metrics-server and Prometheus are pinned to the platform pool. Ingress pods appear above from the live snapshot when present.'
          : 'Runs the Kubernetes API, scheduler and etcd for the workload cluster. This pool is never part of the storefront request path.'}
      </p>
    </article>
  );
}

function ServicePoolCard({
  pool,
  newNodes,
  cpuSamples,
}: {
  pool: PoolView;
  newNodes: ReadonlySet<string>;
  cpuSamples: CpuSample[];
}) {
  const { service, hpa, nodes, pods } = pool;
  const poolNodeNames = new Set(nodes.map((node) => node.name));
  const loosePods = pods.filter((pod) => pod.node === null || !poolNodeNames.has(pod.node));
  const hpaCpu = hpa?.currentCpuUtilization ?? null;
  const target = hpa?.targetCpuUtilization ?? null;
  const targetPct = target !== null && target > 0 ? clampPct(target) : null;
  const podCpuRequest = pods.find((pod) => (pod.requests?.cpuMilli ?? 0) > 0)?.requests?.cpuMilli ?? null;

  return (
    <article
      className={`ops-pool ops-pool--${service}${pool.scaling ? ' is-scaling' : ''}`}
      aria-labelledby={`ops-pool-${service}`}
      data-service={service}
    >
      <header className="ops-pool-head">
        <div className="ops-pool-title-row">
          <span className="ops-pool-dot" aria-hidden="true" />
          <h4 id={`ops-pool-${service}`}>{service}</h4>
          <span className="ops-pill ops-pill--vps">{nodes.length} VPS</span>
          {pool.scalingLabel !== null && (
            <span className="ops-scale-badge">
              <span className="ops-scale-dot" aria-hidden="true" />
              {pool.scalingLabel}
            </span>
          )}
        </div>
        <p className="ops-pool-sub">
          Up to {PODS_PER_VPS} app pods per VPS <span aria-hidden="true">·</span> {hpa ? `HPA ${hpa.name}` : 'no HPA reported'}
        </p>
      </header>

      {hpa ? (
        <div className="ops-hpa">
          <div className="ops-hpa-grid">
            <div className="ops-hpa-cell">
              <span className="ops-hpa-cell-label">Replicas</span>
              <span
                className="ops-hpa-cell-value"
                aria-label={`${hpa.currentReplicas} current replicas, ${hpa.desiredReplicas} desired replicas`}
              >
                {hpa.currentReplicas}
                <span className="ops-hpa-arrow" aria-hidden="true">
                  →
                </span>
                {hpa.desiredReplicas}
              </span>
              <span className="ops-hpa-cell-sub">
                current → desired <span aria-hidden="true">·</span> min {hpa.minReplicas} &middot; max {hpa.maxReplicas}
              </span>
            </div>
            <div className="ops-hpa-cell">
              <span className="ops-hpa-cell-label">HPA avg CPU</span>
              <span className="ops-hpa-cell-value">
                {hpaCpu === null ? '-' : Math.round(hpaCpu)}
                <span className="ops-hpa-unit">%</span>
              </span>
              <span className="ops-hpa-cell-sub">
                avg across {pods.filter((pod) => pod.service === service && pod.ready).length || 0} ready pod(s){' '}
                <span aria-hidden="true">·</span> target {target === null ? '-' : `${Math.round(target)}%`}
              </span>
            </div>
          </div>
          {hpaCpu !== null && (
            <div
              className="ops-hpa-bar"
              role="meter"
              aria-label={`${service} HPA average CPU across pods`}
              aria-describedby={`ops-hpa-note-${service}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(clampPct(hpaCpu))}
              aria-valuetext={`${Math.round(hpaCpu)} percent${target !== null ? `, target ${Math.round(target)} percent` : ''}`}
            >
              <span className="ops-hpa-bar-fill" style={{ width: `${clampPct(hpaCpu)}%` }} />
              {targetPct !== null && <span className="ops-hpa-bar-target" style={{ left: `${targetPct}%` }} />}
            </div>
          )}
          <p className="ops-hpa-note" id={`ops-hpa-note-${service}`}>
            HPA avg CPU = mean of each pod&apos;s CPU usage divided by its CPU request
            {podCpuRequest === null ? '' : ` (${formatCpuMilli(podCpuRequest)} per pod)`}, target{' '}
            {target === null ? '-' : `${Math.round(target)}%`}.{' '}
            {hpa.minReplicas === 2 ? 'Two' : hpa.minReplicas === 1 ? 'One' : hpa.minReplicas} baseline{' '}
            {hpa.minReplicas === 1 ? 'replica shares' : 'replicas share'} the existing VPS; a 3rd replica (Pending)
            triggers a new VPS, and max {hpa.maxReplicas}{' '}
            replicas = {Math.ceil(hpa.maxReplicas / PODS_PER_VPS)} VPS.
          </p>
          <PodUsageRows pods={pods} />
          <CpuSparkline samples={cpuSamples} target={target} service={service} />
        </div>
      ) : (
        <div className="ops-hpa ops-hpa--empty">
          <p>No HorizontalPodAutoscaler reported for {service}.</p>
          <p>Pods and VPS state below still come from the live snapshot.</p>
        </div>
      )}

      <div className="ops-pool-nodes">
        {nodes.length > 0 ? (
          nodes.map((node) => (
            <ServiceNodeCard
              key={node.name}
              node={node}
              pods={podsOnNode(pods, node.name)}
              isNew={newNodes.has(node.name)}
              service={service}
            />
          ))
        ) : (
          <p className="ops-node-empty">No {service} VPS nodes in this snapshot.</p>
        )}

        {loosePods.length > 0 && (
          <div className="ops-pool-loose">
            <p className="ops-node-pods-label">
              Not yet on a {service} VPS <span>{loosePods.length}</span>
            </p>
            <div className="ops-pod-list">
              {loosePods.map((pod) => (
                <AppPodChip key={pod.name} pod={pod} />
              ))}
            </div>
          </div>
        )}
      </div>

      <footer className="ops-pool-foot">
        <span className="ops-pool-policy">{pool.perVpsLabel}</span>
        <span>
          {pool.readyPods}/{pods.length} ready <span aria-hidden="true">·</span> {pool.runningPods} running
        </span>
      </footer>
    </article>
  );
}
