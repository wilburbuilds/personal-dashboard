'use client';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Cpu,
  ExternalLink,
  FileText,
  Gauge,
  HardDrive,
  MemoryStick,
  Network,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { StatusLabel, timeLabel, type State } from '@/components/home/ui';
import type { StudioProcess, StudioService, StudioSnapshot } from '@/lib/sources/studio-monitor.mjs';
import {
  CoreMatrix,
  LiveTelemetryChart,
  MemorySegmentBar,
  SparkArea,
  fmtBytes,
  fmtCtx,
  fmtRate,
  fmtUptime,
  type TelemetryMetric,
} from './charts';

const STATE_ORDER: State[] = ['down', 'degraded', 'paused', 'unknown', 'up'];
const SVC_CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'ai', label: 'AI' },
  { id: 'web', label: 'Web' },
  { id: 'network', label: 'Network' },
  { id: 'sync', label: 'Sync' },
  { id: 'issues', label: 'Issues' },
] as const;

type SvcFilter = (typeof SVC_CATEGORIES)[number]['id'];
type ProcFilter = 'all' | 'ai' | 'user' | 'system';
type ProcSortKey = 'cpu' | 'mem' | 'pid' | 'name' | 'uptime';

type LogState = {
  loading: boolean;
  error: string | null;
  path: string | null;
  content: string;
  updatedAt: string | null;
};

function HistoryBars({ h }: { h: (string | null)[] }) {
  const issues = h.filter((x) => x && x !== 'up').length;
  return (
    <span className="sy-hist" role="img" aria-label={`Last 24 hours: ${issues} problem hours`}>
      {h.map((s, i) => (
        <i key={i} className={s ? `h-${s}` : 'h-none'} title={`${24 - i}h ago: ${s ?? 'no data'}`} />
      ))}
    </span>
  );
}

export default function SystemsView({ data: initial }: { data: StudioSnapshot; fetchedAt: Date }) {
  const [snap, setSnap] = useState<StudioSnapshot>(initial);
  const [live, setLive] = useState(true);
  const [intervalMs, setIntervalMs] = useState<1000 | 2000 | 5000>(2000);
  const [refreshing, setRefreshing] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);

  const [focusMetric, setFocusMetric] = useState<TelemetryMetric>('cpu');

  // Services UI state
  const [svcFilter, setSvcFilter] = useState<SvcFilter>('all');
  const [expandedSvc, setExpandedSvc] = useState<string | null>(null);
  const [logsBySvc, setLogsBySvc] = useState<Record<string, LogState>>({});
  const [confirmRestart, setConfirmRestart] = useState<string | null>(null);
  const [restartingSvc, setRestartingSvc] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Process Explorer state
  const [procFilter, setProcFilter] = useState<ProcFilter>('all');
  const [procQuery, setProcQuery] = useState('');
  const [procSort, setProcSort] = useState<{ key: ProcSortKey; dir: 'asc' | 'desc' }>({ key: 'cpu', dir: 'desc' });
  const [expandedPid, setExpandedPid] = useState<number | null>(null);
  const [confirmKillPid, setConfirmKillPid] = useState<number | null>(null);
  const [killingPid, setKillingPid] = useState<number | null>(null);

  const servicesRef = useRef<HTMLElement | null>(null);

  const fetchSnapshot = useCallback(async (force = false) => {
    try {
      if (force) setRefreshing(true);
      const res = await fetch(force ? '/api/systems/live?force=1' : '/api/systems/live', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = (await res.json()) as StudioSnapshot;
      setSnap(next);
      setPollError(null);
    } catch (e) {
      setPollError(e instanceof Error ? e.message : 'Lost connection to Studio');
    } finally {
      if (force) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!live) return;
    if (snap.processes.length <= 25) fetchSnapshot(false);
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') fetchSnapshot(false);
    }, intervalMs);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, intervalMs, fetchSnapshot]);

  // Clear action notice automatically
  useEffect(() => {
    if (!actionNotice) return;
    const id = setTimeout(() => setActionNotice(null), 5000);
    return () => clearTimeout(id);
  }, [actionNotice]);

  const loadLogs = useCallback(async (serviceId: string) => {
    setLogsBySvc((prev) => ({
      ...prev,
      [serviceId]: {
        loading: true,
        error: null,
        path: prev[serviceId]?.path ?? null,
        content: prev[serviceId]?.content ?? '',
        updatedAt: prev[serviceId]?.updatedAt ?? null,
      },
    }));
    try {
      const res = await fetch(`/api/systems/logs?service=${encodeURIComponent(serviceId)}&lines=80`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setLogsBySvc((prev) => ({
          ...prev,
          [serviceId]: { loading: false, error: data.error || 'Could not read log', path: null, content: '', updatedAt: null },
        }));
        return;
      }
      setLogsBySvc((prev) => ({
        ...prev,
        [serviceId]: { loading: false, error: null, path: data.path, content: data.content, updatedAt: data.updatedAt },
      }));
    } catch (e) {
      setLogsBySvc((prev) => ({
        ...prev,
        [serviceId]: { loading: false, error: e instanceof Error ? e.message : 'Failed to load logs', path: null, content: '', updatedAt: null },
      }));
    }
  }, []);

  const toggleService = useCallback(
    (svc: StudioService) => {
      setConfirmRestart(null);
      setExpandedSvc((cur) => {
        const next = cur === svc.id ? null : svc.id;
        if (next && svc.hasLogs) loadLogs(svc.id);
        return next;
      });
    },
    [loadLogs]
  );

  const openSplashLogs = useCallback(() => {
    setSvcFilter('all');
    setExpandedSvc('splash');
    loadLogs('splash');
    servicesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [loadLogs]);

  const handleRestart = useCallback(
    async (svc: StudioService) => {
      setRestartingSvc(svc.id);
      setConfirmRestart(null);
      try {
        const res = await fetch('/api/systems/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'restart-service', serviceId: svc.id }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setActionNotice({ tone: 'err', text: data.error || `Failed to restart ${svc.name}` });
        } else {
          setActionNotice({ tone: 'ok', text: data.message || `Restarted ${svc.name}` });
          setTimeout(() => fetchSnapshot(true), 800);
        }
      } catch (e) {
        setActionNotice({ tone: 'err', text: e instanceof Error ? e.message : 'Restart request failed' });
      } finally {
        setRestartingSvc(null);
      }
    },
    [fetchSnapshot]
  );

  const handleSignalProcess = useCallback(
    async (proc: StudioProcess) => {
      setKillingPid(proc.pid);
      setConfirmKillPid(null);
      try {
        const res = await fetch('/api/systems/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'signal-process', pid: proc.pid, signal: 'SIGTERM' }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setActionNotice({ tone: 'err', text: data.error || `Could not quit ${proc.name}` });
        } else {
          setActionNotice({ tone: 'ok', text: data.message || `Sent SIGTERM to ${proc.name}` });
          setExpandedPid(null);
          setTimeout(() => fetchSnapshot(true), 600);
        }
      } catch (e) {
        setActionNotice({ tone: 'err', text: e instanceof Error ? e.message : 'Signal failed' });
      } finally {
        setKillingPid(null);
      }
    },
    [fetchSnapshot]
  );

  // Derived data
  const { hardware, cpu, gpu, memory, network, disks, splash, services, counts, processes, history } = snap;
  const memTotalGb = memory.totalBytes / 1024 ** 3;
  const memUsedGb = memory.usedBytes / 1024 ** 3;
  const coreSummary = hardware.coreGroups.map((g) => `${g.count} ${g.name}`).join(' + ');
  const worstDisk = useMemo(() => disks.reduce((w, d) => (d.usedPct > (w?.usedPct ?? -1) ? d : w), disks[0] ?? null), [disks]);

  const filteredServices = useMemo(() => {
    return services.filter((s) => {
      if (svcFilter === 'all') return true;
      if (svcFilter === 'issues') return s.state === 'down' || s.state === 'degraded';
      return s.category === svcFilter;
    });
  }, [services, svcFilter]);

  const filteredProcesses = useMemo(() => {
    const q = procQuery.trim().toLowerCase();
    const list = processes.filter((p) => {
      if (procFilter !== 'all' && p.category !== procFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q) || String(p.pid).includes(q) || p.user.toLowerCase().includes(q);
    });
    const dir = procSort.dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      switch (procSort.key) {
        case 'cpu':
          return (a.cpuPct - b.cpuPct) * dir || b.rssBytes - a.rssBytes;
        case 'mem':
          return (a.rssBytes - b.rssBytes) * dir || b.cpuPct - a.cpuPct;
        case 'pid':
          return (a.pid - b.pid) * dir;
        case 'name':
          return a.name.localeCompare(b.name) * dir;
        case 'uptime':
          return a.uptime.localeCompare(b.uptime) * dir;
      }
    });
  }, [processes, procFilter, procQuery, procSort]);

  const maxProcCpu = useMemo(() => Math.max(100, ...processes.map((p) => p.cpuPct)), [processes]);
  const maxProcMem = useMemo(() => Math.max(512 * 1024 ** 2, ...processes.map((p) => p.rssBytes)), [processes]);

  const toggleSort = (key: ProcSortKey) => {
    setProcSort((prev) =>
      prev.key === key ? { key, dir: prev.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: key === 'name' || key === 'pid' ? 'asc' : 'desc' }
    );
  };

  const issueCount = counts.down + counts.degraded;
  const splashSvc = services.find((s) => s.id === 'splash');

  return (
    <main className="hd-page sy">
      {/* Header */}
      <header className="hd-top sy-top">
        <div className="sy-title-block">
          <h1>Studio Monitor</h1>
          <p className="sy-hwline num">
            <span>{hardware.chip}</span>
            <i aria-hidden>·</i>
            <span>{hardware.cpuTotal} CPU ({coreSummary})</span>
            {hardware.gpuCores ? (
              <>
                <i aria-hidden>·</i>
                <span>{hardware.gpuCores}-core GPU</span>
              </>
            ) : null}
            <i aria-hidden>·</i>
            <span>{Math.round(memTotalGb)} GB</span>
            <i aria-hidden>·</i>
            <span>up {fmtUptime(hardware.uptimeSeconds)}</span>
            <i aria-hidden>·</i>
            <span>load {hardware.loadAvg.join(' ')}</span>
          </p>
        </div>
        <span className="hd-spacer" />
        <div className="sy-controls">
          <button
            type="button"
            className={`hd-chip sy-live-chip${live ? ' on' : ''}`}
            aria-pressed={live}
            onClick={() => setLive((v) => !v)}
            title={live ? 'Pause live updates' : 'Resume live updates'}
          >
            <span className={`sy-dot${live ? ' pulse' : ''}`} aria-hidden />
            {live ? <Pause className="sy-ci" aria-hidden /> : <Play className="sy-ci" aria-hidden />}
            <span>{live ? 'Live' : 'Paused'}</span>
          </button>
          <div className="hd-seg sy-rate" role="group" aria-label="Refresh interval">
            {([1000, 2000, 5000] as const).map((ms) => (
              <button key={ms} type="button" aria-pressed={intervalMs === ms} onClick={() => setIntervalMs(ms)}>
                {ms / 1000}s
              </button>
            ))}
          </div>
          <button
            type="button"
            className="hd-btn small"
            onClick={() => fetchSnapshot(true)}
            disabled={refreshing}
            aria-label="Refresh Studio metrics now"
          >
            <RefreshCw className={`hd-i${refreshing ? ' sy-spin' : ''}`} aria-hidden />
            <span className="sy-btn-lbl">Refresh</span>
          </button>
        </div>
      </header>

      {pollError ? (
        <div className="sy-banner warn" role="status">
          <span>Connection hiccup ({pollError}). Retrying automatically…</span>
        </div>
      ) : null}

      {actionNotice ? (
        <div className={`sy-banner ${actionNotice.tone}`} role="status">
          <span>{actionNotice.text}</span>
          <button type="button" className="hd-iconbtn" onClick={() => setActionNotice(null)} aria-label="Dismiss notice">
            <X />
          </button>
        </div>
      ) : null}

      {/* 4 Interactive Vital Tiles — click any tile to focus the Live Inspector */}
      <section className="sy-vitals" aria-label="Live system telemetry">
        <button
          type="button"
          className={`sy-vital${focusMetric === 'cpu' ? ' active' : ''}`}
          aria-pressed={focusMetric === 'cpu'}
          onClick={() => setFocusMetric('cpu')}
        >
          <div className="sy-vital-top">
            <span className="sy-vital-lbl">
              <Cpu className="hd-i" aria-hidden /> CPU
            </span>
            <span className="sy-vital-meta num">
              {cpu.userPct.toFixed(0)}% usr · {cpu.sysPct.toFixed(0)}% sys
            </span>
          </div>
          <div className="sy-vital-val num">
            {cpu.totalPct.toFixed(1)}
            <small>%</small>
          </div>
          <SparkArea
            values={history.map((h) => h.cpuPct)}
            secondary={history.map((h) => h.sysPct)}
            max={100}
            color="var(--viz-1)"
            secondaryColor="var(--c5)"
          />
        </button>

        <button
          type="button"
          className={`sy-vital${focusMetric === 'gpu' ? ' active' : ''}`}
          aria-pressed={focusMetric === 'gpu'}
          onClick={() => setFocusMetric('gpu')}
        >
          <div className="sy-vital-top">
            <span className="sy-vital-lbl">
              <Gauge className="hd-i" aria-hidden /> GPU
            </span>
            <span className="sy-vital-meta num">{fmtBytes(gpu.allocBytes)} Metal</span>
          </div>
          <div className="sy-vital-val num">
            {gpu.devicePct}
            <small>%</small>
          </div>
          <SparkArea values={history.map((h) => h.gpuPct)} max={100} color="var(--c3)" />
        </button>

        <button
          type="button"
          className={`sy-vital${focusMetric === 'memory' ? ' active' : ''}`}
          aria-pressed={focusMetric === 'memory'}
          onClick={() => setFocusMetric('memory')}
        >
          <div className="sy-vital-top">
            <span className="sy-vital-lbl">
              <MemoryStick className="hd-i" aria-hidden /> Memory
            </span>
            <span className={`sy-pill p-${memory.pressureLevel} num`}>
              {memory.pressureLevel === 'normal' ? 'Normal' : memory.pressureLevel === 'warn' ? 'Warn' : 'Critical'} · {memory.pressurePct}%
            </span>
          </div>
          <div className="sy-vital-val num">
            {memUsedGb.toFixed(1)}
            <small>/ {Math.round(memTotalGb)} GB</small>
          </div>
          <MemorySegmentBar
            totalBytes={memory.totalBytes}
            appBytes={memory.appBytes}
            wiredBytes={memory.wiredBytes}
            compressedBytes={memory.compressedBytes}
            cachedBytes={memory.cachedBytes}
          />
          <div className="sy-vital-foot num">
            <span>Cached {fmtBytes(memory.cachedBytes)}</span>
            <span>Swap {fmtBytes(memory.swapUsedBytes)}</span>
          </div>
        </button>

        <button
          type="button"
          className={`sy-vital${focusMetric === 'network' ? ' active' : ''}`}
          aria-pressed={focusMetric === 'network'}
          onClick={() => setFocusMetric('network')}
        >
          <div className="sy-vital-top">
            <span className="sy-vital-lbl">
              <Network className="hd-i" aria-hidden /> Network
            </span>
            <span className={`sy-pill ${network.tailscale.connected ? 'p-normal' : 'p-critical'} num`}>
              {network.tailscale.connected ? `${network.tailscale.onlinePeers} peers` : 'Tailscale off'}
            </span>
          </div>
          <div className="sy-vital-net num">
            <span>
              <ArrowDown className="sy-ni rx" aria-hidden /> {fmtRate(network.rxBytesPerSec)}
            </span>
            <span>
              <ArrowUp className="sy-ni tx" aria-hidden /> {fmtRate(network.txBytesPerSec)}
            </span>
          </div>
          <SparkArea
            values={history.map((h) => h.rxBps)}
            secondary={history.map((h) => h.txBps)}
            max={65536}
            color="var(--viz-1)"
            secondaryColor="var(--c4)"
          />
          {worstDisk && worstDisk.state !== 'ok' ? (
            <div className={`sy-vital-foot num t-${worstDisk.state}`}>
              <span>{worstDisk.name}</span>
              <span>{worstDisk.usedPct.toFixed(0)}% full</span>
            </div>
          ) : (
            <div className="sy-vital-foot num">
              <span>{network.interface}</span>
              <span>{hardware.processCount} procs</span>
            </div>
          )}
        </button>
      </section>

      {/* Main Telemetry Stage + Splash AI & Storage Deck */}
      <section className="sy-stage">
        {/* Left: Live Telemetry Inspector */}
        <div className="hd-panel sy-inspector">
          <div className="hd-ph">
            <h2>
              {focusMetric === 'cpu'
                ? 'CPU & Core Activity'
                : focusMetric === 'gpu'
                  ? 'Apple Silicon GPU & Metal'
                  : focusMetric === 'memory'
                    ? 'Unified Memory & Pressure'
                    : 'Network & Tailnet'}
            </h2>
            <div className="hd-seg" role="tablist" aria-label="Telemetry chart">
              {(['cpu', 'gpu', 'memory', 'network'] as TelemetryMetric[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={focusMetric === m}
                  aria-pressed={focusMetric === m}
                  onClick={() => setFocusMetric(m)}
                >
                  {m === 'cpu' ? 'CPU' : m === 'gpu' ? 'GPU' : m === 'memory' ? 'Memory' : 'Network'}
                </button>
              ))}
            </div>
            <span className="hd-meta num">Updated {timeLabel(snap.capturedAt)}</span>
          </div>

          <LiveTelemetryChart history={history} metric={focusMetric} memTotalGb={memTotalGb} />

          {focusMetric === 'cpu' ? <CoreMatrix cores={cpu.cores} /> : null}

          {focusMetric === 'gpu' ? (
            <div className="sy-detail-grid num">
              <div className="sy-stat-cell">
                <span className="k">Device Utilization</span>
                <strong>{gpu.devicePct}%</strong>
                <div className="sy-bar">
                  <i style={{ width: `${gpu.devicePct}%`, background: 'var(--c3)' }} />
                </div>
              </div>
              <div className="sy-stat-cell">
                <span className="k">Renderer / Tiler</span>
                <strong>
                  {gpu.rendererPct}% / {gpu.tilerPct}%
                </strong>
                <div className="sy-bar">
                  <i style={{ width: `${Math.max(gpu.rendererPct, gpu.tilerPct)}%`, background: 'var(--viz-1)' }} />
                </div>
              </div>
              <div className="sy-stat-cell">
                <span className="k">Metal Allocated</span>
                <strong>{fmtBytes(gpu.allocBytes)}</strong>
                <small className="hd-faint">In use {fmtBytes(gpu.inUseBytes)}</small>
              </div>
              <div className="sy-stat-cell">
                <span className="k">GPU Hardware</span>
                <strong>{gpu.cores || '—'} cores</strong>
                <small className="hd-faint">{gpu.model}</small>
              </div>
            </div>
          ) : null}

          {focusMetric === 'memory' ? (
            <div className="sy-mem-detail">
              <MemorySegmentBar
                totalBytes={memory.totalBytes}
                appBytes={memory.appBytes}
                wiredBytes={memory.wiredBytes}
                compressedBytes={memory.compressedBytes}
                cachedBytes={memory.cachedBytes}
              />
              <dl className="sy-detail-grid num">
                <div className="sy-stat-cell">
                  <dt>
                    <i className="sy-sw" style={{ background: 'var(--c4)' }} /> App Memory
                  </dt>
                  <dd>{fmtBytes(memory.appBytes)}</dd>
                </div>
                <div className="sy-stat-cell">
                  <dt>
                    <i className="sy-sw" style={{ background: 'var(--c5)' }} /> Wired Memory
                  </dt>
                  <dd>{fmtBytes(memory.wiredBytes)}</dd>
                </div>
                <div className="sy-stat-cell">
                  <dt>
                    <i className="sy-sw" style={{ background: 'var(--viz-over)' }} /> Compressed
                  </dt>
                  <dd>{fmtBytes(memory.compressedBytes)}</dd>
                </div>
                <div className="sy-stat-cell">
                  <dt>
                    <i className="sy-sw" style={{ background: 'var(--viz-1)', opacity: 0.55 }} /> Cached Files
                  </dt>
                  <dd>{fmtBytes(memory.cachedBytes)}</dd>
                </div>
                <div className="sy-stat-cell">
                  <dt>Free / Instant</dt>
                  <dd>{fmtBytes(memory.freeBytes)}</dd>
                </div>
                <div className="sy-stat-cell">
                  <dt>Swap Used</dt>
                  <dd>
                    {fmtBytes(memory.swapUsedBytes)} <small className="hd-faint">/ {fmtBytes(memory.swapTotalBytes)}</small>
                  </dd>
                </div>
              </dl>
            </div>
          ) : null}

          {focusMetric === 'network' ? (
            <dl className="sy-detail-grid num">
              <div className="sy-stat-cell">
                <dt>Download ({network.interface})</dt>
                <dd>{fmtRate(network.rxBytesPerSec)}</dd>
                <small className="hd-faint">Total {fmtBytes(network.totalRxBytes)}</small>
              </div>
              <div className="sy-stat-cell">
                <dt>Upload ({network.interface})</dt>
                <dd>{fmtRate(network.txBytesPerSec)}</dd>
                <small className="hd-faint">Total {fmtBytes(network.totalTxBytes)}</small>
              </div>
              <div className="sy-stat-cell">
                <dt>Tailscale IP</dt>
                <dd>{network.tailscale.ip || 'Disconnected'}</dd>
                <small className="hd-faint">{network.tailscale.selfName || hardware.hostname}</small>
              </div>
              <div className="sy-stat-cell">
                <dt>Tailnet Peers</dt>
                <dd>
                  {network.tailscale.onlinePeers} <small className="hd-faint">/ {network.tailscale.totalPeers} online</small>
                </dd>
                <small className="hd-faint">Thermal: {hardware.thermal}</small>
              </div>
            </dl>
          ) : null}
        </div>

        {/* Right Column: Splash Local AI + Storage Drives */}
        <div className="hd-col sy-side">
          {/* Splash AI Spotlight */}
          <section className="hd-panel sy-splash" aria-labelledby="sy-splash-h">
            <div className="hd-ph">
              <h2 id="sy-splash-h" className="sy-hicon">
                <Sparkles className="hd-i" aria-hidden /> Splash AI
              </h2>
              <span className="hd-spacer" />
              <StatusLabel state={splash.engineState} />
            </div>

            {splash.activeModel ? (
              <div className="sy-splash-active">
                <div className="sy-splash-model" title={splash.activeModel.id}>
                  <strong>{splash.activeModel.shortName}</strong>
                  <span className="sy-splash-tags">
                    {splash.activeModel.contextLength ? <span className="sy-tag num">{fmtCtx(splash.activeModel.contextLength)}</span> : null}
                    {splash.activeModel.vision ? <span className="sy-tag">Vision</span> : null}
                    {splash.activeModel.reasoning ? (
                      <span className="sy-tag">Reasoning{splash.activeModel.defaultEffort ? ` · ${splash.activeModel.defaultEffort}` : ''}</span>
                    ) : null}
                  </span>
                </div>
                <div className="sy-splash-stats num">
                  <span>
                    <small>RAM</small> {fmtBytes(splash.rssBytes)}
                  </span>
                  <span>
                    <small>Metal</small> {fmtBytes(splash.gpuAllocBytes)}
                  </span>
                  <span>
                    <small>Latency</small> {splash.latencyMs != null ? `${splash.latencyMs} ms` : '—'}
                  </span>
                  <span>
                    <small>Router</small>{' '}
                    <b className={`st-${splash.routerState}`}>{splash.routerState}</b>
                  </span>
                </div>
              </div>
            ) : (
              <p className="hd-muted sy-splash-empty">No resident Splash model answering on :8000.</p>
            )}

            {splash.models.length > 0 ? (
              <div className="sy-model-list">
                <span className="k">Installed models (Router :8080)</span>
                <ul>
                  {splash.models.map((m) => (
                    <li key={m.id} className={m.active ? 'active' : ''}>
                      <span className={`sy-mdot${m.active ? ' on' : ''}`} aria-hidden />
                      <span className="sy-mname" title={m.id}>
                        {m.shortName}
                      </span>
                      <small className="num">{m.active ? 'Loaded' : fmtCtx(m.contextLength)}</small>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="sy-splash-actions">
              <button type="button" className="hd-btn small" onClick={openSplashLogs}>
                <FileText className="hd-i" aria-hidden /> Logs
              </button>
              {splashSvc?.canRestart ? (
                confirmRestart === 'splash' ? (
                  <>
                    <button
                      type="button"
                      className="hd-btn small sy-danger"
                      disabled={restartingSvc === 'splash'}
                      onClick={() => handleRestart(splashSvc)}
                    >
                      Confirm restart
                    </button>
                    <button type="button" className="hd-btn small ghost" onClick={() => setConfirmRestart(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="hd-btn small ghost"
                    disabled={restartingSvc === 'splash'}
                    onClick={() => setConfirmRestart('splash')}
                  >
                    <RotateCw className={`hd-i${restartingSvc === 'splash' ? ' sy-spin' : ''}`} aria-hidden /> Restart
                  </button>
                )
              ) : null}
            </div>
          </section>

          {/* Storage Volumes */}
          <section className="hd-panel sy-disks" aria-labelledby="sy-disks-h">
            <div className="hd-ph">
              <h2 id="sy-disks-h" className="sy-hicon">
                <HardDrive className="hd-i" aria-hidden /> Storage
              </h2>
              <span className="hd-meta num">{disks.length} volumes</span>
            </div>
            <ul className="sy-disk-list">
              {disks.map((d) => (
                <li key={d.mount} className={`sy-disk st-${d.state}`}>
                  <div className="sy-disk-top">
                    <strong title={d.mount}>{d.name}</strong>
                    <span className="num">
                      <b className={d.state === 'over' ? 't-over' : d.state === 'warn' ? 't-warn' : ''}>{d.usedPct.toFixed(0)}%</b>
                      <small> · {fmtBytes(d.availBytes)} free</small>
                    </span>
                  </div>
                  <div className="sy-bar">
                    <i
                      style={{
                        width: `${Math.min(100, d.usedPct)}%`,
                        background: d.state === 'over' ? 'var(--viz-over)' : d.state === 'warn' ? 'var(--viz-warn)' : 'var(--viz-1)',
                      }}
                    />
                  </div>
                  <div className="sy-disk-sub num">
                    <span>
                      {fmtBytes(d.usedBytes)} / {fmtBytes(d.totalBytes)}
                    </span>
                    <span>{d.internal ? 'Internal' : 'External'}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </section>

      {/* Studio Services Table (Splash, Router, T3 Code, Tailscale, Actual, Relays, Sync jobs...) */}
      <section className="hd-panel sy-panel" ref={servicesRef} aria-labelledby="sy-services-h">
        <div className="hd-ph sy-svc-ph">
          <h2 id="sy-services-h" className="sy-hicon">
            <Activity className="hd-i" aria-hidden /> Services
          </h2>
          <div className="sy-counts">
            {STATE_ORDER.filter((s) => counts[s]).map((s) => (
              <span key={s} className="sy-cnt">
                <StatusLabel state={s} /> <b className="num">{counts[s]}</b>
              </span>
            ))}
          </div>
          <span className="hd-spacer" />
          <div className="sy-chips" role="group" aria-label="Filter services">
            {SVC_CATEGORIES.map((c) => {
              const count = c.id === 'issues' ? issueCount : null;
              return (
                <button
                  key={c.id}
                  type="button"
                  className="hd-chip"
                  aria-pressed={svcFilter === c.id}
                  onClick={() => setSvcFilter(c.id)}
                >
                  {c.label}
                  {count ? <b className="num">{count}</b> : null}
                </button>
              );
            })}
          </div>
        </div>

        <table className="sy-table sy-svc-table">
          <thead>
            <tr>
              <th>Service</th>
              <th>State</th>
              <th>Status</th>
              <th className="r">CPU / RAM</th>
              <th>24 h</th>
              <th className="r">
                <span className="hd-sr">Inspect</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredServices.length === 0 ? (
              <tr>
                <td colSpan={6} className="hd-empty">
                  No services match this filter.
                </td>
              </tr>
            ) : (
              filteredServices.map((s) => {
                const open = expandedSvc === s.id;
                const log = logsBySvc[s.id];
                return (
                  <Fragment key={s.id}>
                    <tr
                      className={`sy-row sy-${s.state}${open ? ' open' : ''}`}
                      data-row
                      onClick={() => toggleService(s)}
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleService(s);
                        }
                      }}
                    >
                      <td>
                        <div className="sy-svc-name">
                          <strong>{s.name}</strong>
                          {s.port ? <span className="sy-port num">:{s.port}</span> : null}
                          {s.tailscaleUrl ? (
                            <a
                              href={s.tailscaleUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="sy-ext"
                              title={`Open ${s.tailscaleUrl}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <ExternalLink aria-hidden />
                            </a>
                          ) : null}
                        </div>
                        <small>{s.description}</small>
                      </td>
                      <td>
                        <StatusLabel state={s.state as State} />
                      </td>
                      <td className="sy-detail">{s.detail}</td>
                      <td className="r num sy-res">
                        {s.rssBytes > 0 || s.cpuPct > 0 ? (
                          <>
                            <span>{s.cpuPct.toFixed(1)}%</span>
                            <small>{fmtBytes(s.rssBytes)}</small>
                          </>
                        ) : (
                          <span className="hd-faint">{s.schedule}</span>
                        )}
                      </td>
                      <td>
                        <HistoryBars h={s.history} />
                      </td>
                      <td className="r">
                        <ChevronDown className={`sy-chev${open ? ' open' : ''}`} aria-hidden />
                      </td>
                    </tr>
                    {open ? (
                      <tr className="sy-expand-row">
                        <td colSpan={6}>
                          <div className="sy-drawer">
                            <div className="sy-drawer-meta num">
                              {s.launchdLabel ? (
                                <span>
                                  <small>Label</small> <code>{s.launchdLabel}</code>
                                </span>
                              ) : null}
                              <span>
                                <small>Schedule</small> {s.schedule}
                              </span>
                              {s.pid ? (
                                <span>
                                  <small>PID</small> {s.pid}
                                </span>
                              ) : null}
                              {s.uptime ? (
                                <span>
                                  <small>Uptime</small> {s.uptime}
                                </span>
                              ) : null}
                              {s.tailscaleUrl ? (
                                <span>
                                  <small>Tailnet</small>{' '}
                                  <a href={s.tailscaleUrl} target="_blank" rel="noreferrer" className="t2-link">
                                    {s.tailscaleUrl.replace(/^https:\/\//, '')}
                                  </a>
                                </span>
                              ) : null}
                              <span className="hd-spacer" />
                              {s.hasLogs ? (
                                <button
                                  type="button"
                                  className="hd-btn small ghost"
                                  onClick={() => loadLogs(s.id)}
                                  disabled={log?.loading}
                                >
                                  <RefreshCw className={`hd-i${log?.loading ? ' sy-spin' : ''}`} aria-hidden /> Reload logs
                                </button>
                              ) : null}
                              {s.canRestart ? (
                                confirmRestart === s.id ? (
                                  <span className="sy-confirm">
                                    <button
                                      type="button"
                                      className="hd-btn small sy-danger"
                                      disabled={restartingSvc === s.id}
                                      onClick={() => handleRestart(s)}
                                    >
                                      Confirm restart
                                    </button>
                                    <button type="button" className="hd-btn small ghost" onClick={() => setConfirmRestart(null)}>
                                      Cancel
                                    </button>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    className="hd-btn small"
                                    disabled={restartingSvc === s.id}
                                    onClick={() => setConfirmRestart(s.id)}
                                  >
                                    <RotateCw className={`hd-i${restartingSvc === s.id ? ' sy-spin' : ''}`} aria-hidden /> Restart
                                  </button>
                                )
                              ) : null}
                            </div>

                            {s.hasLogs ? (
                              <div className="sy-logbox">
                                <div className="sy-logbar">
                                  <span>
                                    <Terminal className="sy-ci" aria-hidden /> {log?.path || 'Service log'}
                                  </span>
                                  {log?.updatedAt ? <span className="hd-meta num">modified {timeLabel(log.updatedAt)}</span> : null}
                                </div>
                                {log?.loading && !log.content ? (
                                  <p className="sy-log-empty">Loading log tail…</p>
                                ) : log?.error ? (
                                  <p className="sy-log-empty t-over">{log.error}</p>
                                ) : (
                                  <pre>{log?.content || '(log file is empty)'}</pre>
                                )}
                              </div>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </section>

      {/* Activity Monitor Process Explorer */}
      <section className="hd-panel sy-panel sy-procs" aria-labelledby="sy-procs-h">
        <div className="hd-ph sy-svc-ph">
          <h2 id="sy-procs-h" className="sy-hicon">
            <Terminal className="hd-i" aria-hidden /> Activity Monitor
          </h2>
          <span className="hd-meta num">
            {filteredProcesses.length} shown · {hardware.processCount} total
          </span>
          <span className="hd-spacer" />
          <div className="sy-chips" role="group" aria-label="Filter processes">
            {(
              [
                ['all', 'All'],
                ['ai', 'AI & Dev'],
                ['user', 'User'],
                ['system', 'System'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="hd-chip"
                aria-pressed={procFilter === id}
                onClick={() => setProcFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="sy-search">
            <Search aria-hidden />
            <input
              type="search"
              data-search
              value={procQuery}
              onChange={(e) => setProcQuery(e.target.value)}
              placeholder="Filter process, PID, command…"
              aria-label="Filter processes"
            />
            {procQuery ? (
              <button type="button" onClick={() => setProcQuery('')} aria-label="Clear filter">
                <X />
              </button>
            ) : null}
          </label>
        </div>

        <div className="sy-proc-wrap">
          <table className="sy-table sy-proc-table">
            <thead>
              <tr>
                <th>
                  <button type="button" className="sy-sort" onClick={() => toggleSort('name')}>
                    Process {procSort.key === 'name' ? (procSort.dir === 'asc' ? '↑' : '↓') : ''}
                  </button>
                </th>
                <th className="r">
                  <button type="button" className="sy-sort" onClick={() => toggleSort('cpu')}>
                    CPU % {procSort.key === 'cpu' ? (procSort.dir === 'asc' ? '↑' : '↓') : ''}
                  </button>
                </th>
                <th className="r">
                  <button type="button" className="sy-sort" onClick={() => toggleSort('mem')}>
                    Memory {procSort.key === 'mem' ? (procSort.dir === 'asc' ? '↑' : '↓') : ''}
                  </button>
                </th>
                <th className="r sy-col-pid">
                  <button type="button" className="sy-sort" onClick={() => toggleSort('pid')}>
                    PID {procSort.key === 'pid' ? (procSort.dir === 'asc' ? '↑' : '↓') : ''}
                  </button>
                </th>
                <th className="r sy-col-up">
                  <button type="button" className="sy-sort" onClick={() => toggleSort('uptime')}>
                    Uptime {procSort.key === 'uptime' ? (procSort.dir === 'asc' ? '↑' : '↓') : ''}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredProcesses.length === 0 ? (
                <tr>
                  <td colSpan={5} className="hd-empty">
                    No running processes match “{procQuery}”.
                  </td>
                </tr>
              ) : (
                filteredProcesses.slice(0, 60).map((p) => {
                  const open = expandedPid === p.pid;
                  const cpuW = Math.min(100, (p.cpuPct / maxProcCpu) * 100);
                  const memW = Math.min(100, (p.rssBytes / maxProcMem) * 100);
                  return (
                    <Fragment key={p.pid}>
                      <tr
                        className={`sy-row${open ? ' open' : ''}`}
                        data-row
                        onClick={() => {
                          setConfirmKillPid(null);
                          setExpandedPid((cur) => (cur === p.pid ? null : p.pid));
                        }}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setConfirmKillPid(null);
                            setExpandedPid((cur) => (cur === p.pid ? null : p.pid));
                          }
                        }}
                      >
                        <td>
                          <div className="sy-pname">
                            <span className={`sy-catdot c-${p.category}`} title={p.category} aria-hidden />
                            <strong title={p.command}>{p.name}</strong>
                            <small className="sy-puser">{p.user}</small>
                          </div>
                        </td>
                        <td className="r num sy-metric-cell">
                          <span className="sy-mbar">
                            <i style={{ width: `${cpuW.toFixed(1)}%`, background: p.cpuPct >= 50 ? 'var(--viz-warn)' : 'var(--viz-1)' }} />
                          </span>
                          <span className={p.cpuPct >= 50 ? 't-warn' : ''}>{p.cpuPct.toFixed(1)}%</span>
                        </td>
                        <td className="r num sy-metric-cell">
                          <span className="sy-mbar">
                            <i style={{ width: `${memW.toFixed(1)}%`, background: 'var(--c4)' }} />
                          </span>
                          <span>{fmtBytes(p.rssBytes)}</span>
                        </td>
                        <td className="r num hd-faint sy-col-pid">{p.pid}</td>
                        <td className="r num hd-faint sy-col-up">{p.uptime}</td>
                      </tr>
                      {open ? (
                        <tr className="sy-expand-row">
                          <td colSpan={5}>
                            <div className="sy-pdrawer">
                              <code className="sy-cmdline">{p.command}</code>
                              <div className="sy-pdrawer-foot num">
                                <span>PID {p.pid}</span>
                                <span>PPID {p.ppid}</span>
                                <span>State {p.state}</span>
                                <span>{p.memPct.toFixed(1)}% RAM</span>
                                <span>User {p.user}</span>
                                <span className="hd-spacer" />
                                {p.canSignal ? (
                                  confirmKillPid === p.pid ? (
                                    <span className="sy-confirm">
                                      <button
                                        type="button"
                                        className="hd-btn small sy-danger"
                                        disabled={killingPid === p.pid}
                                        onClick={() => handleSignalProcess(p)}
                                      >
                                        Confirm Quit (SIGTERM)
                                      </button>
                                      <button type="button" className="hd-btn small ghost" onClick={() => setConfirmKillPid(null)}>
                                        Cancel
                                      </button>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="hd-btn small ghost"
                                      disabled={killingPid === p.pid}
                                      onClick={() => setConfirmKillPid(p.pid)}
                                    >
                                      <Square className="hd-i" aria-hidden /> Quit process
                                    </button>
                                  )
                                ) : (
                                  <span className="hd-faint">Protected process</span>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
