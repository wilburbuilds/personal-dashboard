import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCpuDelta,
  parseDf,
  parseGpuIoreg,
  parseNetstat,
  parsePs,
  parseSwapUsage,
  parseVmStat,
  shortModelName,
} from '../lib/sources/studio-monitor.mjs';

test('parseVmStat computes Activity Monitor memory buckets accurately', () => {
  const sample = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    10000.
Pages wired down:                             200000.
Pages purgeable:                               25000.
File-backed pages:                           4000000.
Anonymous pages:                             1500000.
Pages occupied by compressor:                  50000.`;
  const total = 96 * 1024 ** 3;
  const m = parseVmStat(sample, total);
  assert.equal(m.pageSize, 16384);
  assert.equal(m.appBytes, (1500000 - 25000) * 16384);
  assert.equal(m.wiredBytes, 200000 * 16384);
  assert.equal(m.compressedBytes, 50000 * 16384);
  assert.equal(m.cachedBytes, (4000000 + 25000) * 16384);
  assert.equal(m.usedBytes, m.appBytes + m.wiredBytes + m.compressedBytes);
  assert.ok(m.usedPct > 25 && m.usedPct < 30);
});

test('parseSwapUsage handles M and G units', () => {
  assert.deepEqual(parseSwapUsage('total = 1024.00M  used = 1.50M  free = 1022.50M  (encrypted)'), {
    swapTotalBytes: 1024 * 1024 ** 2,
    swapUsedBytes: Math.round(1.5 * 1024 ** 2),
  });
  assert.deepEqual(parseSwapUsage('total = 2.00G  used = 512.00M  free = 1.50G'), {
    swapTotalBytes: 2 * 1024 ** 3,
    swapUsedBytes: 512 * 1024 ** 2,
  });
});

test('parseGpuIoreg extracts Apple Silicon GPU utilization and Metal memory', () => {
  const sample = `
    "PerformanceStatistics" = {"Alloc system memory"=5932810240,"Tiler Utilization %"=3,"Renderer Utilization %"=14,"Device Utilization %"=19,"In use system memory"=22069248}
    "model" = "Apple M5 Ultra"
    "gpu-core-count" = 64
  `;
  const g = parseGpuIoreg(sample);
  assert.equal(g.model, 'Apple M5 Ultra');
  assert.equal(g.cores, 64);
  assert.equal(g.devicePct, 19);
  assert.equal(g.rendererPct, 14);
  assert.equal(g.tilerPct, 3);
  assert.equal(g.allocBytes, 5932810240);
  assert.equal(g.inUseBytes, 22069248);
});

test('parseNetstat sums en* link counters and picks primary interface', () => {
  const sample = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                        10000     0    9999999    10000     0    9999999     0
en0        1500  <Link#14>     aa:bb:cc:dd:ee:ff  1000     0  500000000      500     0  100000000     0
en1        1500  <Link#15>     11:22:33:44:55:66   100     0    2000000       50     0    1000000     0`;
  const n = parseNetstat(sample);
  assert.equal(n.interface, 'en0');
  assert.equal(n.totalRxBytes, 502000000);
  assert.equal(n.totalTxBytes, 101000000);
});

test('parseDf filters utility partitions, names Macintosh HD, and flags critical drives', () => {
  const sample = `Filesystem     1024-blocks      Used Available Capacity iused ifree %iused  Mounted on
/dev/disk3s1s1   971298980  13750692 625354104     3%  486809 4294130749    0%   /
/dev/disk3s5     971298980 306046100 625354104    33% 1351810 6253541040    0%   /System/Volumes/Data
/dev/disk7s3       4076000     33000   4043000     1%       0          0    -    /Volumes/G-UTILITIES
/dev/disk10s1   7677000000 7630000000 46000000   100%   11000  454000000    0%   /Volumes/Forged Construction 1
/dev/disk12s1   7677000000 7000000000 677000000   91%    9300 4500000000    0%   /Volumes/Forged Construction 2`;
  const disks = parseDf(sample);
  assert.equal(disks.length, 3);
  assert.equal(disks[0].name, 'Macintosh HD');
  assert.equal(disks[0].internal, true);
  assert.equal(disks[1].name, 'Forged Construction 1');
  assert.equal(disks[1].state, 'over');
  assert.equal(disks[2].name, 'Forged Construction 2');
  assert.equal(disks[2].state, 'warn');
});

test('parsePs extracts friendly names, categories, and protects critical processes', () => {
  const sample = `    1     0   0.2   28000 02-10:00:00 Ss   root          /sbin/launchd
 3513     1   0.1   90000 01-02:00:00 S    wilbursensing /opt/homebrew/bin/node /Users/wilbursensing/personal-dashboard/scripts/start.mjs
 3639  3617  42.5 1048576 01-01:00:00 R    wilbursensing /opt/homebrew/Cellar/splash/1.8.1/libexec/engine/splash serve-native
28930     1   3.4  300000 00:45:00    S    wilbursensing /Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)`;
  const procs = parsePs(sample, 96 * 1024 ** 3, 'wilbursensing', 99999);
  assert.equal(procs.length, 4);
  assert.equal(procs[0].canSignal, false);
  assert.equal(procs[1].canSignal, false); // personal-dashboard start.mjs protected
  assert.equal(procs[2].name, 'splash');
  assert.equal(procs[2].category, 'ai');
  assert.equal(procs[2].canSignal, true);
  assert.equal(procs[3].name, 'T3 Code (Nightly)');
  assert.equal(procs[3].category, 'ai');
});

test('computeCpuDelta calculates per-core and aggregate percentages accurately', () => {
  const prev = [
    { times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } },
    { times: { user: 200, nice: 0, sys: 100, idle: 700, irq: 0 } },
  ];
  const curr = [
    { times: { user: 150, nice: 0, sys: 60, idle: 890, irq: 0 } }, // +50 usr, +10 sys, +40 idle -> 60%
    { times: { user: 210, nice: 0, sys: 110, idle: 780, irq: 0 } }, // +10 usr, +10 sys, +80 idle -> 20%
  ];
  const res = computeCpuDelta(prev, curr, [
    { name: 'Super', count: 1 },
    { name: 'Performance', count: 1 },
  ]);
  assert.equal(res.totalPct, 40);
  assert.equal(res.userPct, 30);
  assert.equal(res.sysPct, 10);
  assert.equal(res.cores[0].group, 'Super');
  assert.equal(res.cores[0].totalPct, 60);
  assert.equal(res.cores[1].group, 'Performance');
  assert.equal(res.cores[1].totalPct, 20);
});

test('shortModelName strips owner prefix and -GGUF suffix cleanly', () => {
  assert.equal(shortModelName('unsloth/Qwen4-35B-A3B-GGUF:UD-Q6_K_XL'), 'Qwen4-35B-A3B:UD-Q6_K_XL');
  assert.equal(shortModelName('thinkingmachines/Inkling-2-Mini'), 'Inkling-2-Mini');
});
