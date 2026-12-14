import test from 'node:test';
import assert from 'node:assert/strict';
import { cachedSwr, invalidateCache, peekCache } from '../lib/cache.mjs';

test('cachedSwr deduplicates concurrent calls, serves fresh, and refreshes stale in background', async () => {
  const key = `test:swr:${Date.now()}`;
  let calls = 0;
  const loader = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 15));
    return `v${calls}`;
  };

  // Concurrent cold calls share one inflight promise
  const [a, b] = await Promise.all([
    cachedSwr(key, { ttlMs: 40, staleMs: 500 }, loader),
    cachedSwr(key, { ttlMs: 40, staleMs: 500 }, loader),
  ]);
  assert.equal(a, 'v1');
  assert.equal(b, 'v1');
  assert.equal(calls, 1);
  assert.equal(peekCache(key), 'v1');

  // Fresh hit returns immediately without calling loader
  assert.equal(await cachedSwr(key, { ttlMs: 40, staleMs: 500 }, loader), 'v1');
  assert.equal(calls, 1);

  // Stale hit returns stale value immediately and refreshes in background
  await new Promise((r) => setTimeout(r, 50));
  const stale = await cachedSwr(key, { ttlMs: 40, staleMs: 500 }, loader);
  assert.equal(stale, 'v1');
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(calls, 2);
  assert.equal(peekCache(key), 'v2');

  // Prefix invalidation clears cache
  invalidateCache('test:swr:');
  assert.equal(peekCache(key), undefined);
});
