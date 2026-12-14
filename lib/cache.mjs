/**
 * Minimal in-process Stale-While-Revalidate (SWR) & mtime cache.
 * Stored on globalThis so Next.js route bundles share one cache per server process.
 */
function store() {
  const g = globalThis;
  return (g.__hdCache ??= new Map());
}

/**
 * Stale-while-revalidate async cache.
 * - Fresh (< ttlMs): returns immediately.
 * - Stale (< staleMs): returns stale value immediately and refreshes in background (deduplicated).
 * - Cold / expired: awaits loader (deduplicated across concurrent callers).
 */
export async function cachedSwr(key, { ttlMs, staleMs = ttlMs * 5 }, loader) {
  const map = store();
  const now = Date.now();
  const entry = map.get(key);

  if (entry?.hasValue) {
    const age = now - entry.at;
    if (age < ttlMs) return entry.value;
    if (age < staleMs) {
      if (!entry.inflight) {
        entry.inflight = Promise.resolve()
          .then(loader)
          .then((val) => {
            map.set(key, { hasValue: true, value: val, at: Date.now(), inflight: null });
            return val;
          })
          .catch(() => {
            entry.inflight = null;
            return entry.value;
          });
      }
      return entry.value;
    }
  }

  if (entry?.inflight) return entry.inflight;

  const inflight = Promise.resolve()
    .then(loader)
    .then((val) => {
      map.set(key, { hasValue: true, value: val, at: Date.now(), inflight: null });
      return val;
    })
    .catch((err) => {
      const cur = map.get(key);
      if (cur) cur.inflight = null;
      throw err;
    });

  map.set(key, { hasValue: entry?.hasValue ?? false, value: entry?.value, at: entry?.at ?? 0, inflight });
  return inflight;
}

/** Invalidate one cache key (or all keys matching a prefix). */
export function invalidateCache(keyOrPrefix) {
  const map = store();
  if (map.has(keyOrPrefix)) {
    map.delete(keyOrPrefix);
    return;
  }
  for (const k of map.keys()) {
    if (k.startsWith(keyOrPrefix)) map.delete(k);
  }
}

/** Read a value already in cache without triggering a load. */
export function peekCache(key) {
  const entry = store().get(key);
  return entry?.hasValue ? entry.value : undefined;
}
