export function cachedSwr<T>(
  key: string,
  opts: { ttlMs: number; staleMs?: number },
  loader: () => Promise<T>
): Promise<T>;
export function invalidateCache(keyOrPrefix: string): void;
export function peekCache<T>(key: string): T | undefined;
