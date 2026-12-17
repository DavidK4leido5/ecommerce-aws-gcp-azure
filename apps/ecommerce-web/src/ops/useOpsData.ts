// Polling and state for the live ops console. One hook owns all three read-only streams:
//   overview every 2s, metrics every 9s, active-service logs every 2s.
// Polling stops while the tab is hidden, while logs are paused (logs only), or after a 401 so
// the browser is not hammered with basic-auth prompts. Overview and metrics keep their last
// good payload when a later request fails, and every stream aborts in-flight work on cleanup.
//
// Snapshot diffs and Kubernetes events are merged here into a bounded in-memory activity feed.

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchLogs, fetchMetrics, fetchOverview, toOpsErrorInfo, OPS_INTERVALS, type OpsErrorInfo } from './api';
import {
  MAX_ACTIVITY_EVENTS,
  NEW_NODE_HIGHLIGHT_MS,
  STALE_AFTER_MS,
  appendCpuSamples,
  backendEventKey,
  backendEventToActivity,
  diffOverviews,
  isActivityEvent,
  mergeActivity,
} from './derive';
import type {
  ActivityEvent,
  CpuSample,
  OpsLogsResponse,
  OpsMetricsResponse,
  OpsOverview,
  ServiceName,
} from './types';

export type LiveStatus = 'loading' | 'live' | 'stale' | 'error';

export interface OpsData {
  overview: OpsOverview | null;
  overviewError: OpsErrorInfo | null;
  overviewUpdatedAt: number | null;
  metrics: OpsMetricsResponse | null;
  metricsError: OpsErrorInfo | null;
  metricsUpdatedAt: number | null;
  logData: OpsLogsResponse | null;
  logError: OpsErrorInfo | null;
  logUpdatedAt: number | null;
  logLoading: boolean;
  activeService: ServiceName;
  selectService: (service: ServiceName) => void;
  logsPaused: boolean;
  toggleLogsPaused: () => void;
  events: ActivityEvent[];
  newNodes: ReadonlySet<string>;
  cpuSamples: Record<ServiceName, CpuSample[]>;
  status: LiveStatus;
  authRequired: boolean;
  refreshing: boolean;
  now: number;
  refresh: () => void;
  retryMetrics: () => void;
  retryLogs: () => void;
}

const EMPTY_CPU_SAMPLES: Record<ServiceName, CpuSample[]> = { gateway: [], inventory: [], payments: [] };

export function useOpsData(): OpsData {
  const [overview, setOverview] = useState<OpsOverview | null>(null);
  const [overviewError, setOverviewError] = useState<OpsErrorInfo | null>(null);
  const [overviewUpdatedAt, setOverviewUpdatedAt] = useState<number | null>(null);

  const [metrics, setMetrics] = useState<OpsMetricsResponse | null>(null);
  const [metricsError, setMetricsError] = useState<OpsErrorInfo | null>(null);
  const [metricsUpdatedAt, setMetricsUpdatedAt] = useState<number | null>(null);

  const [logData, setLogData] = useState<OpsLogsResponse | null>(null);
  const [logError, setLogError] = useState<OpsErrorInfo | null>(null);
  const [logUpdatedAt, setLogUpdatedAt] = useState<number | null>(null);
  const [logLoading, setLogLoading] = useState(true);
  const [activeService, setActiveService] = useState<ServiceName>('gateway');
  const [logsPaused, setLogsPaused] = useState(false);

  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [newNodes, setNewNodes] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [cpuSamples, setCpuSamples] = useState<Record<ServiceName, CpuSample[]>>(EMPTY_CPU_SAMPLES);

  const [authBlocked, setAuthBlocked] = useState(false);
  const [hidden, setHidden] = useState(() => (typeof document !== 'undefined' ? document.hidden : false));
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [metricsNonce, setMetricsNonce] = useState(0);
  const [logsNonce, setLogsNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const activeServiceRef = useRef<ServiceName>('gateway');
  const prevOverviewRef = useRef<OpsOverview | null>(null);
  const prevBackendKeysRef = useRef<Set<string> | null>(null);
  const eventSeqRef = useRef(0);
  const newNodeTimersRef = useRef<number[]>([]);
  const refreshTimerRef = useRef<number | null>(null);

  // Track tab visibility: polling pauses while hidden and resumes with an immediate fetch.
  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    onVisibility();
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // A one-second clock drives the "updated Ns ago" labels.
  useEffect(() => {
    if (hidden) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hidden]);

  useEffect(() => {
    return () => {
      for (const timer of newNodeTimersRef.current) window.clearTimeout(timer);
      newNodeTimersRef.current = [];
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, []);

  // Applies one good snapshot: CPU trail, backend events, live diff events, new-node highlight.
  const applyOverview = useCallback((next: OpsOverview) => {
    const receivedAt = Date.now();
    const additions: ActivityEvent[] = [];

    // Kubernetes events: first snapshot seeds the feed; later snapshots add only new keys.
    const backendKeys = new Set<string>();
    const previousBackendKeys = prevBackendKeysRef.current;
    for (const event of next.events) {
      const key = backendEventKey(event);
      backendKeys.add(key);
      if ((previousBackendKeys === null || !previousBackendKeys.has(key)) && isActivityEvent(event)) {
        const seq = ++eventSeqRef.current;
        additions.push(backendEventToActivity(event, seq));
      }
    }
    prevBackendKeysRef.current = backendKeys;

    // Consecutive snapshot diff. The first snapshot only seeds, so it stays silent.
    const previous = prevOverviewRef.current;
    let addedNodes: string[] = [];
    if (previous) {
      const diff = diffOverviews(previous, next, receivedAt);
      addedNodes = diff.addedNodes;
      for (const draft of diff.events) {
        const seq = ++eventSeqRef.current;
        additions.push({ ...draft, seq, id: `live-${seq}`, source: 'live' });
      }
    }
    prevOverviewRef.current = next;

    if (additions.length > 0) setEvents((current) => mergeActivity(current, additions, MAX_ACTIVITY_EVENTS));

    if (addedNodes.length > 0) {
      setNewNodes((current) => {
        const updated = new Set(current);
        for (const name of addedNodes) updated.add(name);
        return updated;
      });
      const timer = window.setTimeout(() => {
        setNewNodes((current) => {
          const updated = new Set(current);
          for (const name of addedNodes) updated.delete(name);
          return updated;
        });
        newNodeTimersRef.current = newNodeTimersRef.current.filter((id) => id !== timer);
      }, NEW_NODE_HIGHLIGHT_MS);
      newNodeTimersRef.current.push(timer);
    }

    setCpuSamples((current) => appendCpuSamples(current, next, receivedAt));
    setOverview(next);
    setOverviewUpdatedAt(receivedAt);
    setOverviewError(null);
  }, []);

  // Overview stream: 2s. Keeps the last good snapshot across errors.
  useEffect(() => {
    if (hidden || authBlocked) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    let timer: number | undefined;

    const tick = async () => {
      controller = new AbortController();
      try {
        const data = await fetchOverview(controller.signal);
        if (cancelled) return;
        applyOverview(data);
      } catch (error) {
        if (cancelled) return;
        const info = toOpsErrorInfo(error);
        if (info.aborted) return;
        setOverviewError(info);
        if (info.authRequired) setAuthBlocked(true);
      } finally {
        if (!cancelled) {
          timer = window.setTimeout(() => {
            void tick();
          }, OPS_INTERVALS.overviewMs);
        }
      }
    };

    void tick();
    return () => {
      cancelled = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [hidden, authBlocked, refreshNonce, applyOverview]);

  // Metrics stream: 9s. A 200 with available:false is a valid "Prometheus unavailable" state.
  useEffect(() => {
    if (hidden || authBlocked) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    let timer: number | undefined;

    const tick = async () => {
      controller = new AbortController();
      try {
        const data = await fetchMetrics(controller.signal);
        if (cancelled) return;
        setMetrics(data);
        setMetricsUpdatedAt(Date.now());
        setMetricsError(null);
      } catch (error) {
        if (cancelled) return;
        const info = toOpsErrorInfo(error);
        if (info.aborted) return;
        setMetricsError(info);
        if (info.authRequired) setAuthBlocked(true);
      } finally {
        if (!cancelled) {
          timer = window.setTimeout(() => {
            void tick();
          }, OPS_INTERVALS.metricsMs);
        }
      }
    };

    void tick();
    return () => {
      cancelled = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [hidden, authBlocked, refreshNonce, metricsNonce]);

  // Logs stream: 2s for the active service only. Paused, hidden and auth-blocked all stop it.
  useEffect(() => {
    if (hidden || logsPaused || authBlocked) {
      setLogLoading(false);
      return;
    }
    let cancelled = false;
    let controller: AbortController | null = null;
    let timer: number | undefined;
    setLogLoading(true);

    const tick = async () => {
      controller = new AbortController();
      const requestedService = activeServiceRef.current;
      try {
        const data = await fetchLogs(requestedService, controller.signal);
        if (cancelled || activeServiceRef.current !== requestedService) return;
        setLogData(data);
        setLogUpdatedAt(Date.now());
        setLogError(null);
      } catch (error) {
        if (cancelled) return;
        const info = toOpsErrorInfo(error);
        if (info.aborted) return;
        setLogError(info);
        if (info.authRequired) setAuthBlocked(true);
      } finally {
        if (!cancelled) {
          setLogLoading(false);
          timer = window.setTimeout(() => {
            void tick();
          }, OPS_INTERVALS.logsMs);
        }
      }
    };

    void tick();
    return () => {
      cancelled = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeService, logsPaused, hidden, authBlocked, refreshNonce, logsNonce]);

  const selectService = useCallback((service: ServiceName) => {
    if (activeServiceRef.current === service) return;
    activeServiceRef.current = service;
    setActiveService(service);
    // Never show one service's lines under another service's tab.
    setLogData(null);
    setLogError(null);
    setLogUpdatedAt(null);
    setLogLoading(true);
  }, []);

  const toggleLogsPaused = useCallback(() => {
    setLogsPaused((paused) => !paused);
  }, []);

  const refresh = useCallback(() => {
    // Retrying after a 401 clears the gate so the polling effects can start again.
    setAuthBlocked(false);
    setRefreshNonce((value) => value + 1);
    setRefreshing(true);
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      setRefreshing(false);
      refreshTimerRef.current = null;
    }, 900);
  }, []);

  const retryMetrics = useCallback(() => {
    setAuthBlocked(false);
    setMetricsNonce((value) => value + 1);
  }, []);

  const retryLogs = useCallback(() => {
    setAuthBlocked(false);
    setLogsNonce((value) => value + 1);
  }, []);

  const authRequired =
    authBlocked || Boolean(overviewError?.authRequired) || Boolean(metricsError?.authRequired) || Boolean(logError?.authRequired);

  let status: LiveStatus;
  if (authRequired) {
    status = 'error';
  } else if (!overview) {
    status = overviewError ? 'error' : 'loading';
  } else if (overviewError || (overviewUpdatedAt !== null && now - overviewUpdatedAt > STALE_AFTER_MS)) {
    status = 'stale';
  } else {
    status = 'live';
  }

  return {
    overview,
    overviewError,
    overviewUpdatedAt,
    metrics,
    metricsError,
    metricsUpdatedAt,
    logData,
    logError,
    logUpdatedAt,
    logLoading,
    activeService,
    selectService,
    logsPaused,
    toggleLogsPaused,
    events,
    newNodes,
    cpuSamples,
    status,
    authRequired,
    refreshing,
    now,
    refresh,
    retryMetrics,
    retryLogs,
  };
}
