import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import { basename, join, resolve } from 'node:path';
import { homeConfig } from '../home-config.mjs';
import { historyPath, recordHistory } from './systems.mjs';

const HOME = process.env.HOME || os.homedir();
const LAUNCH_AGENTS_DIR = join(HOME, 'Library/LaunchAgents');
const TAILSCALE_HOST = 'wilburs-mac-studio.tail9cd25b.ts.net';
const CURRENT_USER = os.userInfo().username;
const MAX_HISTORY = 90;

const run = (cmd, args, timeout = 3000, extraEnv = null) =>
  new Promise((res) => {
    execFile(
      cmd,
      args,
      { timeout, maxBuffer: 8 * 1024 * 1024, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
      (err, stdout) => {
        res(err ? null : stdout);
      }
    );
  });

const runWithStatus = (cmd, args, timeout = 5000) =>
  new Promise((res) => {
    execFile(cmd, args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      res({ ok: !err, stdout: stdout || '', stderr: stderr || '', code: err?.code ?? 0 });
    });
  });

/** Short display name for a Splash model id like `unsloth/Qwen4-35B-A3B-GGUF:UD-Q6_K_XL`. */
export function shortModelName(id) {
  if (!id) return '';
  const tail = id.includes('/') ? id.split('/').slice(1).join('/') : id;
  return tail.replace(/-GGUF(?=:|$)/i, '');
}

/** Parse `vm_stat` output into Activity Monitor memory buckets (bytes). */
export function parseVmStat(text, totalBytes) {
  const pageMatch = /page size of (\d+) bytes/i.exec(text || '');
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  const pages = (label) => {
    const m = new RegExp(`^${label}:\\s*(\\d+)`, 'im').exec(text || '');
    return m ? Number(m[1]) : 0;
  };
  const anon = pages('Anonymous pages');
  const purgeable = pages('Pages purgeable');
  const wired = pages('Pages wired down');
  const compressed = pages('Pages occupied by compressor');
  const fileBacked = pages('File-backed pages');
  const appBytes = Math.max(0, anon - purgeable) * pageSize;
  const wiredBytes = wired * pageSize;
  const compressedBytes = compressed * pageSize;
  const cachedBytes = (fileBacked + purgeable) * pageSize;
  const usedBytes = Math.min(totalBytes, appBytes + wiredBytes + compressedBytes);
  const freeBytes = Math.max(0, totalBytes - usedBytes - cachedBytes);
  const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return {
    pageSize,
    totalBytes,
    usedBytes,
    appBytes,
    wiredBytes,
    compressedBytes,
    cachedBytes,
    freeBytes,
    usedPct,
  };
}

/** Parse `sysctl -n vm.swapusage` output into bytes. */
export function parseSwapUsage(text) {
  const parseUnit = (m) => {
    if (!m) return 0;
    const val = Number(m[1]);
    const unit = (m[2] || 'M').toUpperCase();
    const mult = unit === 'G' ? 1024 ** 3 : unit === 'K' ? 1024 : 1024 ** 2;
    return Math.round(val * mult);
  };
  return {
    swapTotalBytes: parseUnit(/total\s*=\s*([\d.]+)\s*([KMG]?)/i.exec(text || '')),
    swapUsedBytes: parseUnit(/used\s*=\s*([\d.]+)\s*([KMG]?)/i.exec(text || '')),
  };
}

/** Parse `ioreg -r -d 1 -w 0 -c IOAccelerator` output for Apple Silicon GPU stats. */
export function parseGpuIoreg(text) {
  const raw = text || '';
  const num = (key) => {
    const m = new RegExp(`"${key}"=(\\d+)`).exec(raw);
    return m ? Number(m[1]) : 0;
  };
  const modelMatch = /"model"\s*=\s*"([^"]+)"/.exec(raw);
  const coresMatch = /"gpu-core-count"\s*=\s*(\d+)/.exec(raw);
  return {
    model: modelMatch ? modelMatch[1] : 'Apple Silicon GPU',
    cores: coresMatch ? Number(coresMatch[1]) : 0,
    devicePct: Math.min(100, num('Device Utilization %')),
    rendererPct: Math.min(100, num('Renderer Utilization %')),
    tilerPct: Math.min(100, num('Tiler Utilization %')),
    allocBytes: num('Alloc system memory'),
    inUseBytes: num('In use system memory'),
  };
}

/** Parse `netstat -ibn` output for en* Link-level byte counters. */
export function parseNetstat(text) {
  let totalRxBytes = 0;
  let totalTxBytes = 0;
  let primaryIface = 'en0';
  let maxBytes = -1;
  const seen = new Set();
  for (const line of (text || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    const [iface, , net] = parts;
    if (!/^en\d+$/.test(iface) || !net.startsWith('<Link#')) continue;
    if (seen.has(iface)) continue;
    seen.add(iface);
    // Columns with Address present: Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll (11 cols)
    // Columns without Address: Name Mtu Network Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll (10 cols)
    const hasAddr = parts.length >= 11 && !/^\d+$/.test(parts[3]);
    const ibytes = Number(parts[hasAddr ? 6 : 5]) || 0;
    const obytes = Number(parts[hasAddr ? 9 : 8]) || 0;
    totalRxBytes += ibytes;
    totalTxBytes += obytes;
    if (ibytes + obytes > maxBytes) {
      maxBytes = ibytes + obytes;
      primaryIface = iface;
    }
  }
  return { totalRxBytes, totalTxBytes, interface: primaryIface };
}

/** Parse `df -k` output into clean user-relevant volumes (Macintosh HD + external drives >= 8 GiB). */
export function parseDf(text) {
  const volumes = [];
  const seenMount = new Set();
  const minBytes = 8 * 1024 ** 3;
  for (const line of (text || '').split('\n').slice(1)) {
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+\d+\s+\d+\s+\S+\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const [, fs, blocksK, usedK, availK, , rawMount] = m;
    const mount = rawMount.trim();
    if (!fs.startsWith('/dev/')) continue;
    if (mount !== '/System/Volumes/Data' && !mount.startsWith('/Volumes/')) continue;
    if (seenMount.has(mount)) continue;
    seenMount.add(mount);
    const totalBytes = Number(blocksK) * 1024;
    const availBytes = Number(availK) * 1024;
    // On APFS /System/Volumes/Data, (total - avail) matches Finder/Disk Utility real allocated usage better than snapshot-only Used.
    const usedBytes = mount === '/System/Volumes/Data' ? Math.max(Number(usedK) * 1024, totalBytes - availBytes) : Number(usedK) * 1024;
    if (totalBytes < minBytes) continue;
    const usedPct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0;
    const internal = mount === '/System/Volumes/Data';
    const name = internal ? 'Macintosh HD' : mount.replace(/^\/Volumes\//, '');
    const state = usedPct >= 95 ? 'over' : usedPct >= 85 ? 'warn' : 'ok';
    volumes.push({ mount, name, internal, totalBytes, usedBytes, availBytes, usedPct, state });
  }
  return volumes.sort((a, b) => (a.internal === b.internal ? b.usedPct - a.usedPct : a.internal ? -1 : 1));
}

function classifyProcess(name, command, user) {
  const hay = `${name} ${command}`.toLowerCase();
  if (/(splash|ollama|omlx|llama|t3 code|antigravity|claude|codex|cursor|node|python|cargo|rustc|next-server|actual-server|home-relays|reel-review)/.test(hay)) {
    return 'ai';
  }
  if (user === 'root' || user.startsWith('_')) return 'system';
  return 'user';
}

function extractProcessName(command) {
  const trimmed = (command || '').trim();
  if (!trimmed) return 'unknown';
  // Prefer .app bundle name when present (e.g. /Applications/T3 Code (Nightly).app/Contents/MacOS/...)
  const appMatch = /\/([^/]+)\.app\/Contents\//.exec(trimmed);
  if (appMatch) return appMatch[1];
  const first = trimmed.split(/\s+/)[0];
  const base = basename(first);
  if (base === 'node' || /^python3(\.\d+)?$/.test(base) || base === 'Python') {
    const mMod = /\s-m\s+([\w.-]+)/.exec(trimmed);
    if (mMod) return `${base} (${mMod[1]})`;
    const toks = trimmed.split(/\s+/).slice(1);
    let skipNext = false;
    for (const tok of toks) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (/^-(e|c|p|r)$|^--(eval|print|require|input-type)$/.test(tok)) {
        skipNext = true;
        continue;
      }
      if (tok.startsWith('-')) continue;
      if (/^[\w./~@-]+\.(m?js|cjs|ts|py|sh)$/.test(tok) || /^\/[\w./~@-]+$/.test(tok)) {
        return `${base} · ${basename(tok)}`;
      }
      break;
    }
  }
  return base || trimmed.slice(0, 32);
}

/** Parse `ps -axo pid=,ppid=,pcpu=,rss=,etime=,state=,user=,command=` output. */
export function parsePs(text, totalMemBytes, currentUser = CURRENT_USER, selfPid = process.pid) {
  const all = [];
  for (const line of (text || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const cpuPct = Number(m[3]) || 0;
    const rssBytes = (Number(m[4]) || 0) * 1024;
    const uptime = m[5];
    const state = m[6];
    const user = m[7];
    const fullCommand = m[8].trim();
    const name = extractProcessName(fullCommand);
    const command = fullCommand.length > 280 ? `${fullCommand.slice(0, 277)}…` : fullCommand;
    const memPct = totalMemBytes > 0 ? Math.round((rssBytes / totalMemBytes) * 1000) / 10 : 0;
    const category = classifyProcess(name, fullCommand, user);
    const protectedProc = pid <= 1 || pid === selfPid || /(launchd|WindowServer|loginwindow|Tailscale|personal-dashboard\/scripts\/start\.mjs)/.test(fullCommand);
    const canSignal = user === currentUser && !protectedProc;
    all.push({ pid, ppid, name, command, user, cpuPct, rssBytes, memPct, uptime, state, category, canSignal });
  }
  return all;
}

/** Compute per-core and aggregate CPU utilization from two `os.cpus()` snapshots. */
export function computeCpuDelta(prevCpus, currCpus, coreGroups) {
  const groupForIndex = (i) => {
    let offset = 0;
    for (const g of coreGroups) {
      if (i < offset + g.count) return g.name;
      offset += g.count;
    }
    return 'Core';
  };
  let sumUser = 0;
  let sumSys = 0;
  let sumIdle = 0;
  const cores = currCpus.map((c, idx) => {
    const p = prevCpus?.[idx]?.times;
    const du = p ? Math.max(0, c.times.user - p.user + (c.times.nice - p.nice)) : c.times.user + c.times.nice;
    const ds = p ? Math.max(0, c.times.sys - p.sys + (c.times.irq - p.irq)) : c.times.sys + c.times.irq;
    const di = p ? Math.max(0, c.times.idle - p.idle) : c.times.idle;
    const tot = du + ds + di || 1;
    sumUser += du;
    sumSys += ds;
    sumIdle += di;
    const userPct = Math.round((du / tot) * 1000) / 10;
    const sysPct = Math.round((ds / tot) * 1000) / 10;
    const totalPct = Math.min(100, Math.round(((du + ds) / tot) * 1000) / 10);
    return { index: idx, group: groupForIndex(idx), totalPct, userPct, sysPct };
  });
  const total = sumUser + sumSys + sumIdle || 1;
  const userPct = Math.round((sumUser / total) * 1000) / 10;
  const sysPct = Math.round((sumSys / total) * 1000) / 10;
  const totalPct = Math.min(100, Math.round(((sumUser + sumSys) / total) * 1000) / 10);
  const idlePct = Math.max(0, Math.round((100 - totalPct) * 10) / 10);
  return { totalPct, userPct, sysPct, idlePct, cores };
}

/** Curated metadata for known Mac Studio services; unknown LaunchAgents are auto-discovered and appended. */
const STUDIO_CATALOG = [
  {
    id: 'splash',
    name: 'Splash',
    description: 'Local Metal LLM inference engine',
    category: 'ai',
    kind: 'daemon',
    launchdLabel: 'ai.inco.splash',
    port: 8000,
    healthUrl: 'http://127.0.0.1:8000/health',
    schedule: 'Always on',
    processMatch: /\/splash\b|server\.server.*Splash/,
    logPath: join(HOME, 'Library/Logs/splash.log'),
  },
  {
    id: 'splash-router',
    name: 'Splash Router',
    description: 'Auto-switching OpenAI/Anthropic model proxy',
    category: 'ai',
    kind: 'daemon',
    launchdLabel: 'ai.inco.splash-router',
    port: 8080,
    healthUrl: 'http://127.0.0.1:8080/v1/models',
    schedule: 'Always on',
    processMatch: /splash-router/,
    logPath: join(HOME, 'Library/Logs/splash-router.log'),
  },
  {
    id: 'home-dashboard',
    name: 'Home Dashboard',
    description: 'This dashboard (Next.js + HomeKit)',
    category: 'web',
    kind: 'daemon',
    launchdLabel: 'com.home-dashboard',
    port: 3000,
    tailscaleUrl: `https://${TAILSCALE_HOST}:9443`,
    schedule: 'Always on',
    self: true,
    processMatch: /personal-dashboard\/scripts\/start\.mjs/,
    logPath: join(HOME, 'Library/Application Support/Personal Dashboard/server.log'),
  },
  {
    id: 't3-code',
    name: 'T3 Code',
    description: 'Agentic coding workbench & remote bridge',
    category: 'ai',
    kind: 'app',
    port: 3773,
    healthUrl: 'http://127.0.0.1:3773/',
    tailscaleUrl: `https://${TAILSCALE_HOST}:8443`,
    schedule: 'Desktop app',
    processMatch: /T3 Code/,
  },
  {
    id: 'tailscale',
    name: 'Tailscale',
    description: 'Tailnet VPN, Serve & Funnel proxy',
    category: 'network',
    kind: 'app',
    schedule: 'Always on',
    processMatch: /Tailscale\.app\/Contents\/MacOS\/Tailscale/,
    special: 'tailscale',
  },
  {
    id: 'actual-budget',
    name: 'Actual Budget',
    description: 'Self-hosted budgeting sync server',
    category: 'web',
    kind: 'daemon',
    launchdLabel: 'com.wil.actual-server',
    port: 5006,
    healthUrl: 'http://127.0.0.1:5006/',
    tailscaleUrl: `https://${TAILSCALE_HOST}:5443`,
    schedule: 'Always on',
    processMatch: /actual-server/,
    logPath: join(HOME, 'Library/Logs/actual-server.log'),
  },
  {
    id: 'home-relays',
    name: 'Home Relays',
    description: 'Podcast feed (:8790) & TradingView alert relay (:8791)',
    category: 'network',
    kind: 'daemon',
    launchdLabel: 'com.wil.home-relays',
    port: 8790,
    healthUrl: 'http://127.0.0.1:8790/',
    tailscaleUrl: `https://${TAILSCALE_HOST}:7443`,
    schedule: 'Always on',
    processMatch: /home-relays\.mjs/,
    logPath: join(HOME, 'Library/Logs/home-relays.log'),
  },
  {
    id: 'reel-review',
    name: 'Reel Review',
    description: 'Video edit review page & webhook server',
    category: 'web',
    kind: 'daemon',
    launchdLabel: 'com.wil.reel-review',
    port: 4747,
    healthUrl: 'http://127.0.0.1:4747/',
    schedule: 'Always on',
    processMatch: /review-page\/server\.mjs/,
    logPath: join(HOME, 'Library/Logs/reel-review.log'),
  },
  {
    id: 'budget-sync',
    name: 'Budget Sync',
    description: 'Refreshes Actual Budget cache for dashboard',
    category: 'sync',
    kind: 'scheduled',
    launchdLabel: 'com.home-dashboard.budget-sync',
    schedule: 'Every 30 min',
    logPath: join(HOME, 'Library/Logs/home-dashboard-budget-sync.log'),
  },
  {
    id: 'vault-sync',
    name: 'Vault Sync',
    description: 'Git sync for Obsidian vaults',
    category: 'sync',
    kind: 'scheduled',
    launchdLabel: 'com.wil.vault-sync',
    schedule: 'Every 15 min',
    logPath: join(HOME, 'Library/Logs/vault-sync.err'),
  },
  {
    id: 'skills-sync',
    name: 'Skills Sync',
    description: 'Syncs shared agent skills across machines',
    category: 'sync',
    kind: 'scheduled',
    launchdLabel: 'com.wil.skills-sync',
    schedule: 'Every 10 min',
    logPath: join(HOME, 'Library/Logs/skills-sync.err'),
  },
  {
    id: 'personal-kb-ingest',
    name: 'Personal KB Ingest',
    description: 'Indexes chats & email into personal-kb',
    category: 'sync',
    kind: 'scheduled',
    launchdLabel: 'com.wil.personal-kb-ingest',
    schedule: 'Daily 2:15 AM',
    logPath: join(HOME, 'personal-kb/logs/launchd.out.log'),
  },
  {
    id: 'forged-publisher',
    name: 'Forged Publisher',
    description: 'Forged Construction publishing worker',
    category: 'sync',
    kind: 'scheduled',
    launchdLabel: 'com.forged.publisher',
    schedule: 'Every 5 min',
    logPath: join(HOME, 'Library/Logs/forged-publisher/launchd.out.log'),
  },
  {
    id: 'finance-reports',
    name: 'Finance Reports',
    description: 'Rebuilds finance reports on file changes',
    category: 'sync',
    kind: 'scheduled',
    launchdLabel: 'com.wil.finance-reports',
    schedule: 'Watch paths',
    logPath: join(HOME, 'finance-data/logs/build.log'),
  },
];

function formatScheduleFromPlist(plist) {
  if (plist.KeepAlive) return 'Always on';
  if (plist.StartInterval) {
    const s = Number(plist.StartInterval);
    if (s >= 3600) return `Every ${Math.round(s / 3600)} h`;
    if (s >= 60) return `Every ${Math.round(s / 60)} min`;
    return `Every ${s}s`;
  }
  if (plist.StartCalendarInterval) {
    const c = Array.isArray(plist.StartCalendarInterval) ? plist.StartCalendarInterval[0] : plist.StartCalendarInterval;
    if (c && c.Hour != null) return `Daily ${String(c.Hour).padStart(2, '0')}:${String(c.Minute ?? 0).padStart(2, '0')}`;
    return 'Calendar schedule';
  }
  if (plist.WatchPaths) return 'Watch paths';
  return 'On demand';
}

async function discoverLaunchAgents() {
  const discovered = new Map();
  let files = [];
  try {
    files = readdirSync(LAUNCH_AGENTS_DIR).filter((f) => f.endsWith('.plist'));
  } catch {
    return discovered;
  }
  await Promise.all(
    files.map(async (file) => {
      const full = join(LAUNCH_AGENTS_DIR, file);
      const raw = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', full], 1500);
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.Label) discovered.set(parsed.Label, { ...parsed, _file: full });
      } catch {}
    })
  );
  return discovered;
}

async function parseLaunchctlTable() {
  const out = await run('/bin/launchctl', ['list'], 2000);
  const map = new Map();
  if (!out) return map;
  for (const line of out.split('\n').slice(1)) {
    const m = /^(\S+)\s+(-?\d+)\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const pid = m[1] === '-' ? null : Number(m[1]);
    const lastExit = Number(m[2]);
    const label = m[3].trim();
    map.set(label, { pid, lastExit });
  }
  return map;
}

async function fetchJsonTimed(url, timeoutMs = 1500) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const latencyMs = Date.now() - t0;
    const ok = res.status < 500;
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { ok, status: res.status, latencyMs, json, error: null };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - t0,
      json: null,
      error: e?.name === 'TimeoutError' ? 'Timed out' : 'Connection refused',
    };
  }
}

async function probeTailscale() {
  const bin = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  const out = await run(bin, ['status', '--json'], 2500, { TAILSCALE_BE_CLI: '1' });
  if (!out) return { connected: false, ip: null, onlinePeers: 0, totalPeers: 0, selfName: null };
  try {
    const data = JSON.parse(out);
    const connected = data.BackendState === 'Running';
    const ip = data.TailscaleIPs?.[0] || null;
    const peers = Object.values(data.Peer || {});
    const onlinePeers = peers.filter((p) => p?.Online).length;
    return {
      connected,
      ip,
      onlinePeers,
      totalPeers: peers.length,
      selfName: data.Self?.DNSName?.replace(/\.$/, '') || TAILSCALE_HOST,
    };
  } catch {
    return { connected: false, ip: null, onlinePeers: 0, totalPeers: 0, selfName: null };
  }
}

function getState() {
  const g = globalThis;
  if (!g.__hdStudioMonitor) {
    g.__hdStudioMonitor = {
      staticHw: null,
      prevCpus: null,
      prevNet: null,
      prevNetAt: 0,
      tailscaleCache: { at: 0, data: null },
      plistsCache: { at: 0, data: null },
      history: [],
      lastSnapshot: null,
      lastSnapshotAt: 0,
      inflight: null,
    };
  }
  return g.__hdStudioMonitor;
}

async function loadStaticHardware() {
  const st = getState();
  if (st.staticHw) return st.staticHw;
  const [sysctlOut, swVer, gpuRaw] = await Promise.all([
    run('/usr/sbin/sysctl', [
      '-n',
      'machdep.cpu.brand_string',
      'hw.model',
      'hw.ncpu',
      'hw.perflevel0.name',
      'hw.perflevel0.physicalcpu',
      'hw.perflevel1.name',
      'hw.perflevel1.physicalcpu',
      'kern.boottime',
    ]),
    run('/usr/bin/sw_vers', ['-productVersion']),
    run('/usr/sbin/ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']),
  ]);
  const lines = (sysctlOut || '').split('\n').map((s) => s.trim());
  const chip = lines[0] || os.cpus()[0]?.model || 'Apple Silicon';
  const model = lines[1] || 'Mac Studio';
  const cpuTotal = Number(lines[2]) || os.cpus().length;
  const g0Name = lines[3] || 'Performance';
  const g0Count = Number(lines[4]) || 0;
  const g1Name = lines[5] || 'Efficiency';
  const g1Count = Number(lines[6]) || 0;
  const bootLine = lines[7] || '';
  const bootSec = /sec\s*=\s*(\d+)/.exec(bootLine)?.[1];
  const bootTimeMs = bootSec ? Number(bootSec) * 1000 : Date.now() - os.uptime() * 1000;
  const coreGroups = [];
  if (g0Count > 0) coreGroups.push({ name: g0Name, count: g0Count });
  if (g1Count > 0) coreGroups.push({ name: g1Name, count: g1Count });
  if (!coreGroups.length) coreGroups.push({ name: 'CPU', count: cpuTotal });
  const gpuInfo = parseGpuIoreg(gpuRaw || '');
  st.staticHw = {
    chip,
    model,
    hostname: os.hostname().replace(/\.local$/, ''),
    osVersion: swVer ? `macOS ${swVer.trim()}` : `macOS`,
    cpuTotal,
    coreGroups,
    gpuCores: gpuInfo.cores,
    memTotalBytes: os.totalmem(),
    bootTimeIso: new Date(bootTimeMs).toISOString(),
  };
  return st.staticHw;
}

function parseThermal(text) {
  const raw = (text || '').toLowerCase();
  if (/cpu_speed_limit\s*=\s*([0-9]+)/.test(raw)) {
    const lim = Number(/cpu_speed_limit\s*=\s*([0-9]+)/.exec(raw)[1]);
    if (lim < 60) return 'critical';
    if (lim < 85) return 'serious';
    if (lim < 100) return 'fair';
  }
  return 'nominal';
}

async function buildServiceDefs() {
  const st = getState();
  const now = Date.now();
  if (!st.plistsCache.data || now - st.plistsCache.at > 30000) {
    st.plistsCache = { at: now, data: await discoverLaunchAgents() };
  }
  const plists = st.plistsCache.data;
  const defs = STUDIO_CATALOG.map((item) => {
    const plist = item.launchdLabel ? plists.get(item.launchdLabel) : null;
    const logPath = item.logPath || plist?.StandardOutPath || plist?.StandardErrorPath || null;
    return {
      ...item,
      logPath,
      plistLoaded: !!plist,
      canRestart: !!item.launchdLabel && item.launchdLabel !== 'com.home-dashboard' && !!plist,
    };
  });
  const knownLabels = new Set(defs.map((d) => d.launchdLabel).filter(Boolean));
  for (const [label, plist] of plists.entries()) {
    if (knownLabels.has(label)) continue;
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    defs.push({
      id,
      name: label.split('.').slice(-1)[0].replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      description: `LaunchAgent (${label})`,
      category: 'other',
      kind: plist.KeepAlive ? 'daemon' : 'scheduled',
      launchdLabel: label,
      schedule: formatScheduleFromPlist(plist),
      logPath: plist.StandardOutPath || plist.StandardErrorPath || null,
      plistLoaded: true,
      canRestart: label !== 'com.home-dashboard',
    });
  }
  return defs;
}

/** Collect a complete live snapshot of the Mac Studio (supports SWR background refresh for nav/SSR). */
export async function collectStudioSnapshot({ force = false, maxAgeMs = 900, backgroundRefresh = false } = {}) {
  const st = getState();
  const now = Date.now();
  if (!force && st.lastSnapshot) {
    const age = now - st.lastSnapshotAt;
    if (age < maxAgeMs) return st.lastSnapshot;
    if (backgroundRefresh) {
      if (!st.inflight) collectStudioSnapshot({ force: true }).catch(() => {});
      return st.lastSnapshot;
    }
  }
  if (st.inflight) return st.inflight;

  st.inflight = (async () => {
    const hw = await loadStaticHardware();
    const currCpus = os.cpus();
    // If very first call has no baseline, pause 120ms so CPU delta is real (not boot-average)
    let cpu;
    if (!st.prevCpus) {
      st.prevCpus = currCpus;
      await new Promise((r) => setTimeout(r, 120));
      const nextCpus = os.cpus();
      cpu = computeCpuDelta(st.prevCpus, nextCpus, hw.coreGroups);
      st.prevCpus = nextCpus;
    } else {
      cpu = computeCpuDelta(st.prevCpus, currCpus, hw.coreGroups);
      st.prevCpus = currCpus;
    }

    const needTailscale = !st.tailscaleCache.data || now - st.tailscaleCache.at > 15000;

    const [
      vmOut,
      swapOut,
      pressureLvlOut,
      pressureQOut,
      gpuOut,
      netOut,
      dfOut,
      psOut,
      thermOut,
      launchctlMap,
      serviceDefs,
      splashHealth,
      splashModelsRes,
      routerModelsRes,
      tsData,
    ] = await Promise.all([
      run('/usr/bin/vm_stat', [], 1500),
      run('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], 1500),
      run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], 1500),
      run('/usr/bin/memory_pressure', ['-Q'], 1500),
      run('/usr/sbin/ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], 1500),
      run('/usr/sbin/netstat', ['-ibn'], 1500),
      run('/bin/df', ['-k'], 1500),
      run('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,etime=,state=,user=,command='], 2000),
      run('/usr/bin/pmset', ['-g', 'therm'], 1500),
      parseLaunchctlTable(),
      buildServiceDefs(),
      fetchJsonTimed('http://127.0.0.1:8000/health', 1200),
      fetchJsonTimed('http://127.0.0.1:8000/v1/models', 1500),
      fetchJsonTimed('http://127.0.0.1:8080/v1/models', 1500),
      needTailscale ? probeTailscale() : Promise.resolve(st.tailscaleCache.data),
    ]);

    if (needTailscale) st.tailscaleCache = { at: now, data: tsData };

    // Memory
    const mem = parseVmStat(vmOut || '', hw.memTotalBytes);
    const swap = parseSwapUsage(swapOut || '');
    const pLvlNum = Number((pressureLvlOut || '1').trim());
    const pressureLevel = pLvlNum >= 4 ? 'critical' : pLvlNum >= 2 ? 'warn' : 'normal';
    const freePctMatch = /free percentage:\s*(\d+)%/i.exec(pressureQOut || '');
    const pressurePct = freePctMatch ? Math.max(0, Math.min(100, 100 - Number(freePctMatch[1]))) : Math.round(mem.usedPct);
    const memory = { ...mem, ...swap, pressureLevel, pressurePct };

    // GPU
    const gpu = parseGpuIoreg(gpuOut || '');

    // Network rates
    const netRaw = parseNetstat(netOut || '');
    let rxBytesPerSec = 0;
    let txBytesPerSec = 0;
    if (st.prevNet && st.prevNetAt > 0) {
      const dt = Math.max(0.2, (now - st.prevNetAt) / 1000);
      rxBytesPerSec = Math.max(0, Math.round((netRaw.totalRxBytes - st.prevNet.totalRxBytes) / dt));
      txBytesPerSec = Math.max(0, Math.round((netRaw.totalTxBytes - st.prevNet.totalTxBytes) / dt));
    }
    st.prevNet = netRaw;
    st.prevNetAt = now;
    const network = {
      ...netRaw,
      rxBytesPerSec,
      txBytesPerSec,
      tailscale: tsData || { connected: false, ip: null, onlinePeers: 0, totalPeers: 0, selfName: TAILSCALE_HOST },
    };

    // Disks
    const disks = parseDf(dfOut || '');

    // Processes
    const allProcs = parsePs(psOut || '', hw.memTotalBytes);
    const byPid = new Map(allProcs.map((p) => [p.pid, p]));

    // Splash deep status
    const splashProcs = allProcs.filter((p) => /\/splash\b|server\.server.*Splash|serve-native/.test(p.command) && !/splash-router/.test(p.command));
    const splashRssBytes = splashProcs.reduce((a, p) => a + p.rssBytes, 0);
    const splashCpuPct = Math.round(splashProcs.reduce((a, p) => a + p.cpuPct, 0) * 10) / 10;
    const activeRaw = splashModelsRes.json?.data?.[0] || null;
    const routerModelsRaw = Array.isArray(routerModelsRes.json?.data) ? routerModelsRes.json.data : [];
    const activeModel = activeRaw
      ? {
          id: activeRaw.id,
          shortName: shortModelName(activeRaw.id),
          contextLength: activeRaw.context_length || activeRaw.max_model_len || 0,
          vision: !!activeRaw.vision,
          reasoning: !!activeRaw.reasoning?.thinks,
          efforts: Array.isArray(activeRaw.reasoning?.efforts) ? activeRaw.reasoning.efforts : [],
          defaultEffort: activeRaw.reasoning?.default || null,
        }
      : null;
    const splashModels = routerModelsRaw.map((m) => ({
      id: m.id,
      shortName: shortModelName(m.id),
      active: !!m.active || (activeModel && m.id === activeModel.id),
      contextLength: m.context_length || m.max_model_len || 0,
      vision: !!m.vision,
    }));
    const splash = {
      engineState: splashHealth.ok ? 'up' : splashProcs.length ? 'degraded' : 'down',
      routerState: routerModelsRes.ok ? 'up' : 'down',
      latencyMs: splashHealth.ok ? splashHealth.latencyMs : null,
      routerLatencyMs: routerModelsRes.ok ? routerModelsRes.latencyMs : null,
      activeModel,
      models: splashModels,
      rssBytes: splashRssBytes,
      cpuPct: splashCpuPct,
      pids: splashProcs.map((p) => p.pid),
      gpuAllocBytes: gpu.allocBytes,
      logPath: join(HOME, 'Library/Logs/splash.log'),
    };

    // Probe services in parallel (reuse splash/router HTTP results!)
    const checkedIso = new Date(now).toISOString();
    const probedServices = await Promise.all(
      serviceDefs.map(async (def) => {
        let state = 'unknown';
        let detail = '';
        let pid = null;
        let latencyMs = null;

        if (def.self) {
          state = 'up';
          detail = 'Serving this dashboard';
          pid = process.pid;
        } else if (def.id === 'splash') {
          state = splash.engineState;
          latencyMs = splash.latencyMs;
          detail = splash.activeModel
            ? `Serving ${splash.activeModel.shortName}${latencyMs != null ? ` · ${latencyMs} ms` : ''}`
            : splashHealth.ok
              ? `Healthy · ${latencyMs} ms`
              : splashHealth.error || 'Not responding on :8000';
          pid = launchctlMap.get(def.launchdLabel)?.pid || splashProcs[0]?.pid || null;
        } else if (def.id === 'splash-router') {
          state = splash.routerState;
          latencyMs = splash.routerLatencyMs;
          detail = routerModelsRes.ok
            ? `Routing ${splashModels.length} model${splashModels.length === 1 ? '' : 's'} · ${latencyMs} ms`
            : routerModelsRes.error || 'Not responding on :8080';
          pid = launchctlMap.get(def.launchdLabel)?.pid || null;
        } else if (def.special === 'tailscale') {
          if (network.tailscale.connected) {
            state = 'up';
            detail = `${network.tailscale.ip || 'Connected'} · ${network.tailscale.onlinePeers}/${network.tailscale.totalPeers} peers online`;
          } else {
            state = 'down';
            detail = 'Tailscale not running';
          }
        } else if (def.healthUrl) {
          const r = await fetchJsonTimed(def.healthUrl, 1300);
          latencyMs = r.latencyMs;
          if (r.ok) {
            state = 'up';
            detail = `HTTP ${r.status} · ${r.latencyMs} ms`;
          } else {
            const lc = def.launchdLabel ? launchctlMap.get(def.launchdLabel) : null;
            state = lc?.pid ? 'degraded' : 'down';
            detail = r.error || `HTTP ${r.status}`;
          }
          if (def.launchdLabel) pid = launchctlMap.get(def.launchdLabel)?.pid || null;
        } else if (def.launchdLabel) {
          const lc = launchctlMap.get(def.launchdLabel);
          if (!lc) {
            state = 'down';
            detail = 'Not loaded in launchd';
          } else if (lc.pid) {
            state = 'up';
            pid = lc.pid;
            detail = `Running (pid ${lc.pid})`;
          } else if (lc.lastExit === 0) {
            state = 'up';
            detail = def.kind === 'scheduled' ? `Idle (${def.schedule}) · last exit 0` : 'Loaded · last exit 0';
          } else if (lc.lastExit === -15) {
            state = 'up';
            detail = `Loaded (${def.schedule})`;
          } else {
            state = 'degraded';
            detail = `Last run exited ${lc.lastExit}`;
          }
        }

        // Gather process CPU / RAM / uptime for this service
        let matched = [];
        if (def.id === 'splash') {
          matched = splashProcs;
        } else if (def.processMatch) {
          matched = allProcs.filter((p) => def.processMatch.test(p.command));
        } else if (pid && byPid.has(pid)) {
          matched = [byPid.get(pid)];
        }
        const cpuPct = Math.round(matched.reduce((a, p) => a + p.cpuPct, 0) * 10) / 10;
        const rssBytes = matched.reduce((a, p) => a + p.rssBytes, 0);
        const primaryProc = (pid && byPid.get(pid)) || matched[0] || null;
        if (!pid && primaryProc) pid = primaryProc.pid;
        const uptime = primaryProc?.uptime || null;
        const hasLogs = !!(def.logPath && existsSync(def.logPath));

        return {
          id: def.id,
          name: def.name,
          description: def.description,
          category: def.category,
          kind: def.kind,
          state,
          detail,
          pid,
          cpuPct,
          rssBytes,
          uptime,
          latencyMs,
          port: def.port || null,
          tailscaleUrl: def.tailscaleUrl || null,
          launchdLabel: def.launchdLabel || null,
          schedule: def.schedule || 'Always on',
          canRestart: !!def.canRestart,
          hasLogs,
          checkedAt: checkedIso,
        };
      })
    );

    // Record 24h hourly worst-state history
    const probeMap = Object.fromEntries(probedServices.map((s) => [s.id, { state: s.state, detail: s.detail }]));
    const hist24 = recordHistory(historyPath(homeConfig.dataDir), probeMap, now);
    const sev = { down: 0, degraded: 1, unknown: 2, paused: 3, up: 4 };
    const catOrder = { ai: 0, web: 1, network: 2, sync: 3, other: 4 };
    const services = probedServices
      .map((s) => ({ ...s, history: hist24[s.id] || Array(24).fill(null) }))
      .sort((a, b) => sev[a.state] - sev[b.state] || (catOrder[a.category] ?? 9) - (catOrder[b.category] ?? 9) || a.name.localeCompare(b.name));

    const states = ['up', 'degraded', 'down', 'paused', 'unknown'];
    const counts = Object.fromEntries(states.map((k) => [k, services.filter((s) => s.state === k).length]));

    // Top processes: union of top 55 by CPU and top 55 by RSS (capped at 90 total)
    const topCpu = [...allProcs].sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 55);
    const topMem = [...allProcs].sort((a, b) => b.rssBytes - a.rssBytes).slice(0, 55);
    const procMap = new Map();
    for (const p of [...topCpu, ...topMem]) procMap.set(p.pid, p);
    const processes = [...procMap.values()].sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes).slice(0, 90);

    // Append to live rolling chart history
    const point = {
      t: now,
      cpuPct: cpu.totalPct,
      userPct: cpu.userPct,
      sysPct: cpu.sysPct,
      gpuPct: gpu.devicePct,
      gpuAllocGb: Math.round((gpu.allocBytes / 1024 ** 3) * 100) / 100,
      memUsedGb: Math.round((memory.usedBytes / 1024 ** 3) * 100) / 100,
      memPressurePct: memory.pressurePct,
      rxBps: rxBytesPerSec,
      txBps: txBytesPerSec,
    };
    st.history.push(point);
    if (st.history.length > MAX_HISTORY) st.history.splice(0, st.history.length - MAX_HISTORY);

    const snapshot = {
      capturedAt: checkedIso,
      hardware: {
        ...hw,
        uptimeSeconds: Math.round(os.uptime()),
        loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
        thermal: parseThermal(thermOut || ''),
        processCount: allProcs.length,
      },
      cpu,
      gpu,
      memory,
      network,
      disks,
      splash,
      services,
      counts,
      processes,
      history: [...st.history],
    };

    st.lastSnapshot = snapshot;
    st.lastSnapshotAt = now;
    return snapshot;
  })().finally(() => {
    st.inflight = null;
  });

  return st.inflight;
}

/** Read the last N lines of an allowlisted Studio service log file. */
export async function readServiceLogs(serviceId, lines = 80) {
  const defs = await buildServiceDefs();
  const def = defs.find((d) => d.id === serviceId);
  if (!def || !def.logPath) return { ok: false, error: 'No log file configured for this service' };
  const target = resolve(def.logPath);
  if (!target.startsWith(HOME)) return { ok: false, error: 'Log path outside user directory' };
  if (!existsSync(target)) return { ok: false, error: 'Log file does not exist yet' };
  try {
    const stat = statSync(target);
    // Read up to last 64 KiB so huge logs stay instant
    const raw = readFileSync(target, 'utf8');
    const tail = raw.length > 65536 ? raw.slice(-65536) : raw;
    const clamped = Math.max(10, Math.min(250, Number(lines) || 80));
    const arr = tail.replace(/\r\n/g, '\n').split('\n');
    const trimmed = arr.slice(-clamped).join('\n').trimEnd();
    return {
      ok: true,
      serviceId,
      path: target.replace(HOME, '~'),
      sizeBytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
      content: trimmed,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Unable to read log file' };
  }
}

/** Safely restart an allowlisted LaunchAgent via `launchctl kickstart -k`. */
export async function restartStudioService(serviceId) {
  const defs = await buildServiceDefs();
  const def = defs.find((d) => d.id === serviceId);
  if (!def || !def.launchdLabel) return { ok: false, error: 'Service is not managed by launchd' };
  if (!def.canRestart) return { ok: false, error: `${def.name} cannot be restarted from the dashboard` };
  const uid = process.getuid?.();
  if (uid == null) return { ok: false, error: 'Unable to determine user id' };
  const target = `gui/${uid}/${def.launchdLabel}`;
  const res = await runWithStatus('/bin/launchctl', ['kickstart', '-k', target], 6000);
  if (!res.ok) {
    return { ok: false, error: (res.stderr || res.stdout || 'launchctl kickstart failed').trim() };
  }
  return { ok: true, serviceId, label: def.launchdLabel, message: `Restarted ${def.name}` };
}

/** Safely send SIGTERM to a non-protected process owned by the current user. */
export async function signalStudioProcess(pid, signal = 'SIGTERM') {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 1 || numPid === process.pid) {
    return { ok: false, error: 'Refused to signal protected or invalid PID' };
  }
  if (signal !== 'SIGTERM') {
    return { ok: false, error: 'Only graceful SIGTERM is allowed' };
  }
  const psOut = await run('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,etime=,state=,user=,command='], 2000);
  const procs = parsePs(psOut || '', os.totalmem());
  const target = procs.find((p) => p.pid === numPid);
  if (!target) return { ok: false, error: `Process ${numPid} is no longer running` };
  if (!target.canSignal) return { ok: false, error: `Process ${target.name} (${numPid}) is protected` };
  try {
    process.kill(numPid, 'SIGTERM');
    return { ok: true, pid: numPid, name: target.name, message: `Sent SIGTERM to ${target.name} (pid ${numPid})` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Failed to signal process' };
  }
}
