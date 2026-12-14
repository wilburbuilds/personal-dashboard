'use client';
import { useState, type PointerEvent } from 'react';
import type { StudioCore, StudioHistoryPoint } from '@/lib/sources/studio-monitor.mjs';

export function fmtBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let v = bytes;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx++;
  }
  const d = idx <= 1 ? 0 : v >= 100 ? 0 : decimals;
  return `${v.toFixed(d)} ${units[idx]}`;
}

export function fmtRate(bps: number): string {
  if (!Number.isFinite(bps) || bps < 1024) return `${Math.max(0, Math.round(bps))} B/s`;
  if (bps < 1024 ** 2) return `${(bps / 1024).toFixed(bps >= 100 * 1024 ? 0 : 1)} KB/s`;
  if (bps < 1024 ** 3) return `${(bps / 1024 ** 2).toFixed(1)} MB/s`;
  return `${(bps / 1024 ** 3).toFixed(2)} GB/s`;
}

export function fmtUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0m';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function fmtCtx(n: number): string {
  if (!n) return '';
  if (n >= 1000000) return `${(n / 1048576).toFixed(n % 1048576 === 0 ? 0 : 1)}M ctx`;
  if (n >= 1000) return `${Math.round(n / 1024)}K ctx`;
  return `${n} ctx`;
}

/** Compact live sparkline inside the 4 top telemetry cards. */
export function SparkArea({
  values,
  max = 100,
  color = 'var(--viz-1)',
  secondary,
  secondaryColor = 'var(--c5)',
  W = 160,
  H = 38,
}: {
  values: number[];
  max?: number;
  color?: string;
  secondary?: number[];
  secondaryColor?: string;
  W?: number;
  H?: number;
}) {
  const safeMax = Math.max(max, ...values, ...(secondary || [0]), 1);
  const n = values.length;
  const pad = 2;
  const plotH = H - pad * 2;
  const pts = (arr: number[]) => {
    if (arr.length === 0) return '';
    if (arr.length === 1) {
      const y = H - pad - (Math.min(safeMax, arr[0]) / safeMax) * plotH;
      return `0,${y.toFixed(1)} ${W},${y.toFixed(1)}`;
    }
    return arr
      .map((v, i) => {
        const x = (i / (arr.length - 1)) * W;
        const y = H - pad - (Math.min(safeMax, Math.max(0, v)) / safeMax) * plotH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  };
  const line = pts(values);
  const area = line ? `0,${H} ${line} ${W},${H}` : '';
  const secLine = secondary ? pts(secondary) : '';
  const lastVal = n ? values[n - 1] : 0;
  const lastY = H - pad - (Math.min(safeMax, Math.max(0, lastVal)) / safeMax) * plotH;

  return (
    <svg className="sy-spark" viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" aria-hidden="true">
      {area ? <polygon points={area} fill={color} opacity="0.14" /> : null}
      {secLine ? <polyline points={secLine} fill="none" stroke={secondaryColor} strokeWidth="1.25" strokeLinejoin="round" opacity="0.8" /> : null}
      {line ? <polyline points={line} fill="none" stroke={color} strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" /> : null}
      {n > 0 ? <circle cx={W - 1.5} cy={lastY} r="2.2" fill={color} /> : null}
    </svg>
  );
}

export type TelemetryMetric = 'cpu' | 'gpu' | 'memory' | 'network';

/** High-precision interactive SVG chart with pointer scrub tooltip. */
export function LiveTelemetryChart({
  history,
  metric,
  memTotalGb,
}: {
  history: StudioHistoryPoint[];
  metric: TelemetryMetric;
  memTotalGb: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const W = 680;
  const H = 196;
  const L = 44;
  const R = 12;
  const T = 12;
  const B = 24;
  const pw = W - L - R;
  const ph = H - T - B;

  const series = (() => {
    if (metric === 'cpu') {
      const peak = Math.max(25, ...history.map((h) => h.cpuPct));
      const yMax = peak <= 30 ? 40 : peak <= 60 ? 75 : 100;
      return {
        yMax,
        yFmt: (v: number) => `${Math.round(v)}%`,
        primary: history.map((h) => h.cpuPct),
        secondary: history.map((h) => h.sysPct),
        pLabel: 'Total CPU',
        sLabel: 'System',
        pColor: 'var(--viz-1)',
        sColor: 'var(--c5)',
        valFmt: (h: StudioHistoryPoint) => `${h.cpuPct.toFixed(1)}% (user ${h.userPct.toFixed(1)}%, sys ${h.sysPct.toFixed(1)}%)`,
      };
    }
    if (metric === 'gpu') {
      const peak = Math.max(25, ...history.map((h) => h.gpuPct));
      const yMax = peak <= 30 ? 40 : peak <= 60 ? 75 : 100;
      return {
        yMax,
        yFmt: (v: number) => `${Math.round(v)}%`,
        primary: history.map((h) => h.gpuPct),
        secondary: null as number[] | null,
        pLabel: 'GPU Device',
        sLabel: '',
        pColor: 'var(--c3)',
        sColor: 'var(--c4)',
        valFmt: (h: StudioHistoryPoint) => `${h.gpuPct}% · ${h.gpuAllocGb.toFixed(2)} GB Metal`,
      };
    }
    if (metric === 'memory') {
      const yMax = Math.max(16, Math.ceil(memTotalGb));
      return {
        yMax,
        yFmt: (v: number) => `${Math.round(v)}G`,
        primary: history.map((h) => h.memUsedGb),
        secondary: null as number[] | null,
        pLabel: 'Memory Used',
        sLabel: '',
        pColor: 'var(--c4)',
        sColor: 'var(--viz-warn)',
        valFmt: (h: StudioHistoryPoint) => `${h.memUsedGb.toFixed(1)} / ${memTotalGb.toFixed(0)} GB · pressure ${h.memPressurePct}%`,
      };
    }
    const maxBps = Math.max(1024 * 64, ...history.map((h) => Math.max(h.rxBps, h.txBps))) * 1.15;
    return {
      yMax: maxBps,
      yFmt: (v: number) => fmtRate(v),
      primary: history.map((h) => h.rxBps),
      secondary: history.map((h) => h.txBps),
      pLabel: 'Download (Rx)',
      sLabel: 'Upload (Tx)',
      pColor: 'var(--viz-1)',
      sColor: 'var(--c4)',
      valFmt: (h: StudioHistoryPoint) => `↓ ${fmtRate(h.rxBps)}  ↑ ${fmtRate(h.txBps)}`,
    };
  })();

  const count = history.length;
  const xAt = (i: number) => (count <= 1 ? L + pw : L + (i / (count - 1)) * pw);
  const yAt = (v: number) => T + ph - (Math.min(series.yMax, Math.max(0, v)) / (series.yMax || 1)) * ph;

  const toPolyline = (arr: number[]) =>
    arr.length === 1
      ? `${L},${yAt(arr[0]).toFixed(1)} ${L + pw},${yAt(arr[0]).toFixed(1)}`
      : arr.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');

  const pLine = toPolyline(series.primary);
  const pArea = pLine ? `${L},${T + ph} ${pLine} ${L + pw},${T + ph}` : '';
  const sLine = series.secondary ? toPolyline(series.secondary) : '';
  const sArea = sLine && metric === 'cpu' ? `${L},${T + ph} ${sLine} ${L + pw},${T + ph}` : '';

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => series.yMax * f);

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    if (count === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const clamped = Math.max(L, Math.min(L + pw, relX));
    const idx = count === 1 ? 0 : Math.round(((clamped - L) / pw) * (count - 1));
    setHoverIdx(Math.max(0, Math.min(count - 1, idx)));
  };

  const activePoint = hoverIdx !== null ? history[hoverIdx] : history[count - 1] ?? null;
  const activeIdx = hoverIdx !== null ? hoverIdx : count - 1;
  const timeFmt = (t: number) =>
    new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(t));

  return (
    <div className="sy-chart-wrap">
      <div className="sy-chart-legend">
        <span className="sy-leg-item">
          <i style={{ background: series.pColor }} />
          {series.pLabel}
        </span>
        {series.sLabel ? (
          <span className="sy-leg-item">
            <i style={{ background: series.sColor }} />
            {series.sLabel}
          </span>
        ) : null}
        <span className="hd-spacer" />
        {activePoint ? (
          <span className="sy-scrub-readout num">
            <strong>{series.valFmt(activePoint)}</strong>
            <small>{timeFmt(activePoint.t)}</small>
          </span>
        ) : null}
      </div>

      <svg
        className="sy-svg"
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        role="img"
        aria-label={`Live ${metric} chart`}
        onPointerMove={onMove}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {ticks.map((tv, i) => {
          const y = yAt(tv);
          return (
            <g key={i}>
              <line x1={L} x2={W - R} y1={y} y2={y} className="gl" opacity={i === 0 ? 0.8 : 0.45} />
              <text x={L - 7} y={y + 3.5} textAnchor="end" className="ax">
                {series.yFmt(tv)}
              </text>
            </g>
          );
        })}

        {pArea ? <polygon points={pArea} fill={series.pColor} opacity="0.14" /> : null}
        {sArea ? <polygon points={sArea} fill={series.sColor} opacity="0.22" /> : null}
        {sLine ? <polyline points={sLine} fill="none" stroke={series.sColor} strokeWidth="1.6" strokeLinejoin="round" /> : null}
        {pLine ? <polyline points={pLine} fill="none" stroke={series.pColor} strokeWidth="2.1" strokeLinejoin="round" strokeLinecap="round" /> : null}

        {activePoint && activeIdx >= 0 ? (
          <g>
            <line
              x1={xAt(activeIdx)}
              x2={xAt(activeIdx)}
              y1={T}
              y2={T + ph}
              stroke="var(--border-strong)"
              strokeDasharray="2 3"
              strokeWidth="1"
            />
            <circle
              cx={xAt(activeIdx)}
              cy={yAt(series.primary[activeIdx] ?? 0)}
              r="3.8"
              fill={series.pColor}
              stroke="var(--surface)"
              strokeWidth="2"
            />
            {series.secondary ? (
              <circle
                cx={xAt(activeIdx)}
                cy={yAt(series.secondary[activeIdx] ?? 0)}
                r="3"
                fill={series.sColor}
                stroke="var(--surface)"
                strokeWidth="1.5"
              />
            ) : null}
          </g>
        ) : null}

        {count > 0 ? (
          <>
            <text x={L} y={H - 5} className="ax" textAnchor="start">
              {timeFmt(history[0].t)}
            </text>
            {count > 2 ? (
              <text x={L + pw / 2} y={H - 5} className="ax" textAnchor="middle">
                {timeFmt(history[Math.floor(count / 2)].t)}
              </text>
            ) : null}
            <text x={L + pw} y={H - 5} className="ax strong" textAnchor="end">
              now
            </text>
          </>
        ) : null}
      </svg>
    </div>
  );
}

/** 30-core Apple Silicon per-core live utilization visualizer grouped by Super / Performance cores. */
export function CoreMatrix({ cores }: { cores: StudioCore[] }) {
  const [hovered, setHovered] = useState<StudioCore | null>(null);
  const groups: { name: string; items: StudioCore[] }[] = [];
  for (const c of cores) {
    let g = groups.find((x) => x.name === c.group);
    if (!g) {
      g = { name: c.group, items: [] };
      groups.push(g);
    }
    g.items.push(c);
  }

  return (
    <div className="sy-cores">
      <div className="sy-cores-head">
        <span className="k">Per-core activity ({cores.length} cores)</span>
        <span className="sy-cores-info num">
          {hovered
            ? `${hovered.group} #${hovered.index + 1} · ${hovered.totalPct.toFixed(0)}% (user ${hovered.userPct.toFixed(0)}%, sys ${hovered.sysPct.toFixed(0)}%)`
            : 'Hover a core bar to inspect'}
        </span>
      </div>
      <div className="sy-core-groups">
        {groups.map((g) => (
          <div key={g.name} className="sy-core-group">
            <div className="sy-core-glabel">
              <span>{g.name}</span>
              <small className="num">{g.items.length}</small>
            </div>
            <div className="sy-core-bars" style={{ gridTemplateColumns: `repeat(${g.items.length}, minmax(0, 1fr))` }}>
              {g.items.map((c) => {
                const sysH = Math.min(100, c.sysPct);
                const usrH = Math.min(100 - sysH, c.userPct);
                const hot = c.totalPct >= 75;
                return (
                  <button
                    key={c.index}
                    type="button"
                    className={`sy-core-col${hot ? ' hot' : ''}${hovered?.index === c.index ? ' active' : ''}`}
                    onMouseEnter={() => setHovered(c)}
                    onFocus={() => setHovered(c)}
                    onMouseLeave={() => setHovered(null)}
                    aria-label={`${c.group} core ${c.index + 1}: ${c.totalPct.toFixed(0)}%`}
                  >
                    <span className="sy-core-track">
                      <span className="sy-core-usr" style={{ height: `${Math.max(c.totalPct > 0.5 ? 4 : 0, usrH + sysH)}%` }} />
                      <span className="sy-core-sys" style={{ height: `${sysH}%` }} />
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Unified Memory 4-bucket stacked bar matching macOS Activity Monitor. */
export function MemorySegmentBar({
  totalBytes,
  appBytes,
  wiredBytes,
  compressedBytes,
  cachedBytes,
}: {
  totalBytes: number;
  appBytes: number;
  wiredBytes: number;
  compressedBytes: number;
  cachedBytes: number;
}) {
  const pct = (b: number) => (totalBytes > 0 ? Math.max(0, Math.min(100, (b / totalBytes) * 100)) : 0);
  const segs = [
    { id: 'app', label: 'App', pct: pct(appBytes), color: 'var(--c4)', bytes: appBytes },
    { id: 'wired', label: 'Wired', pct: pct(wiredBytes), color: 'var(--c5)', bytes: wiredBytes },
    { id: 'comp', label: 'Compressed', pct: pct(compressedBytes), color: 'var(--viz-over)', bytes: compressedBytes },
    { id: 'cache', label: 'Cached', pct: pct(cachedBytes), color: 'var(--viz-1)', bytes: cachedBytes, muted: true },
  ];
  return (
    <div className="sy-membar" role="img" aria-label={`Memory used ${fmtBytes(appBytes + wiredBytes + compressedBytes)} of ${fmtBytes(totalBytes)}`}>
      {segs.map((s) =>
        s.pct > 0.3 ? (
          <span
            key={s.id}
            style={{ width: `${s.pct.toFixed(2)}%`, background: s.color, opacity: s.muted ? 0.34 : 0.92 }}
            title={`${s.label}: ${fmtBytes(s.bytes)} (${s.pct.toFixed(1)}%)`}
          />
        ) : null
      )}
    </div>
  );
}
