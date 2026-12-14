import type { State } from '@/components/home/ui';

export type CoreGroup = { name: string; count: number };

export type StudioHardware = {
  chip: string;
  model: string;
  hostname: string;
  osVersion: string;
  cpuTotal: number;
  coreGroups: CoreGroup[];
  gpuCores: number;
  memTotalBytes: number;
  bootTimeIso: string;
  uptimeSeconds: number;
  loadAvg: [number, number, number];
  thermal: 'nominal' | 'fair' | 'serious' | 'critical';
  processCount: number;
};

export type StudioCore = {
  index: number;
  group: string;
  totalPct: number;
  userPct: number;
  sysPct: number;
};

export type StudioCpu = {
  totalPct: number;
  userPct: number;
  sysPct: number;
  idlePct: number;
  cores: StudioCore[];
};

export type StudioGpu = {
  model: string;
  cores: number;
  devicePct: number;
  rendererPct: number;
  tilerPct: number;
  allocBytes: number;
  inUseBytes: number;
};

export type StudioMemory = {
  pageSize: number;
  totalBytes: number;
  usedBytes: number;
  appBytes: number;
  wiredBytes: number;
  compressedBytes: number;
  cachedBytes: number;
  freeBytes: number;
  usedPct: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  pressureLevel: 'normal' | 'warn' | 'critical';
  pressurePct: number;
};

export type StudioTailscale = {
  connected: boolean;
  ip: string | null;
  onlinePeers: number;
  totalPeers: number;
  selfName: string | null;
};

export type StudioNetwork = {
  totalRxBytes: number;
  totalTxBytes: number;
  interface: string;
  rxBytesPerSec: number;
  txBytesPerSec: number;
  tailscale: StudioTailscale;
};

export type StudioDisk = {
  mount: string;
  name: string;
  internal: boolean;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPct: number;
  state: 'ok' | 'warn' | 'over';
};

export type SplashModelInfo = {
  id: string;
  shortName: string;
  active: boolean;
  contextLength: number;
  vision: boolean;
};

export type StudioSplash = {
  engineState: State;
  routerState: State;
  latencyMs: number | null;
  routerLatencyMs: number | null;
  activeModel: {
    id: string;
    shortName: string;
    contextLength: number;
    vision: boolean;
    reasoning: boolean;
    efforts: string[];
    defaultEffort: string | null;
  } | null;
  models: SplashModelInfo[];
  rssBytes: number;
  cpuPct: number;
  pids: number[];
  gpuAllocBytes: number;
  logPath: string;
};

export type StudioService = {
  id: string;
  name: string;
  description: string;
  category: 'ai' | 'web' | 'network' | 'sync' | 'other';
  kind: 'daemon' | 'scheduled' | 'app';
  state: State;
  detail: string;
  pid: number | null;
  cpuPct: number;
  rssBytes: number;
  uptime: string | null;
  latencyMs: number | null;
  port: number | null;
  tailscaleUrl: string | null;
  launchdLabel: string | null;
  schedule: string;
  canRestart: boolean;
  hasLogs: boolean;
  checkedAt: string;
  history: (string | null)[];
};

export type StudioProcess = {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  user: string;
  cpuPct: number;
  rssBytes: number;
  memPct: number;
  uptime: string;
  state: string;
  category: 'ai' | 'user' | 'system';
  canSignal: boolean;
};

export type StudioHistoryPoint = {
  t: number;
  cpuPct: number;
  userPct: number;
  sysPct: number;
  gpuPct: number;
  gpuAllocGb: number;
  memUsedGb: number;
  memPressurePct: number;
  rxBps: number;
  txBps: number;
};

export type StudioSnapshot = {
  capturedAt: string;
  hardware: StudioHardware;
  cpu: StudioCpu;
  gpu: StudioGpu;
  memory: StudioMemory;
  network: StudioNetwork;
  disks: StudioDisk[];
  splash: StudioSplash;
  services: StudioService[];
  counts: Record<State, number>;
  processes: StudioProcess[];
  history: StudioHistoryPoint[];
};

export function shortModelName(id: string): string;
export function collectStudioSnapshot(opts?: { force?: boolean; maxAgeMs?: number; backgroundRefresh?: boolean }): Promise<StudioSnapshot>;
export function readServiceLogs(
  serviceId: string,
  lines?: number
): Promise<{ ok: true; serviceId: string; path: string; sizeBytes: number; updatedAt: string; content: string } | { ok: false; error: string }>;
export function restartStudioService(
  serviceId: string
): Promise<{ ok: true; serviceId: string; label: string; message: string } | { ok: false; error: string }>;
export function signalStudioProcess(
  pid: number,
  signal?: 'SIGTERM'
): Promise<{ ok: true; pid: number; name: string; message: string } | { ok: false; error: string }>;
