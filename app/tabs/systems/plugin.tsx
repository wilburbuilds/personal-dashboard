import { Activity } from 'lucide-react';
import type { TabPlugin } from '../types';
import { ok } from '../types';
import { collectStudioSnapshot, type StudioSnapshot } from '@/lib/sources/studio-monitor.mjs';
import SystemsView from './view';

export type Systems = StudioSnapshot;

const systems: TabPlugin<Systems> = {
  id: 'systems',
  title: 'Systems',
  icon: Activity,
  order: 3,
  status: 'live',
  // Client view owns high-frequency live polling via /api/systems/live without resetting local UI state.
  refreshSeconds: 0,
  async load() {
    const snap = await collectStudioSnapshot({ maxAgeMs: 15_000, backgroundRefresh: true });
    // Keep initial SSR payload lean; client live polling populates the full process table immediately.
    return ok({ ...snap, processes: snap.processes.slice(0, 25) });
  },
  View: SystemsView,
  attention: (d) => {
    const svcIssues = d.counts.down + d.counts.degraded;
    const diskCritical = d.disks.filter((x) => x.state === 'over').length;
    const n = svcIssues + diskCritical;
    if (!n) return null;
    const tone = d.counts.down > 0 || diskCritical > 0 ? 'over' : 'warn';
    return { count: n, tone };
  },
  summary: (d) => {
    const parts = [
      d.counts.down && `${d.counts.down} down`,
      d.counts.degraded && `${d.counts.degraded} degraded`,
    ].filter(Boolean);
    if (parts.length) return parts.join(', ');
    return `${d.hardware.chip} · CPU ${Math.round(d.cpu.totalPct)}%`;
  },
};

export default systems;
