import { LRUCache } from "lru-cache";
import { CACHE_MAX_BYTES, CACHE_MAX_ENTRY_BYTES, CACHE_TTL_MS } from "./limits";

export type CacheStats = {
  hits: number;
  misses: number;
  coalesced: number;
  evictions: number;
};

export type CacheValue =
  | { kind: "bytes"; value: Uint8Array<ArrayBuffer> }
  | { kind: "text"; value: string }
  | { kind: "json"; value: unknown };

type Entry = CacheValue & { size: number; expiresAt: number };

const encoder = new TextEncoder();
const fingerprints = new Map<string, Promise<string>>();
const objects = new Map<string, Promise<ObjectCache>>();

/**
 * Repository content is cached only inside the Worker isolate, keyed by a
 * one-way fingerprint of the configured GitHub credential plus the canonical
 * repository name and an immutable Git object SHA. Nothing is written to KV,
 * R2, Durable Object storage or logs. A cache hit never skips the connector's
 * Bearer-token check because caching happens after that check; the short TTL
 * bounds how long a revoked GitHub permission can still be served.
 */
export function tokenFingerprint(token: string): Promise<string> {
  let pending = fingerprints.get(token);
  if (!pending) {
    pending = crypto.subtle
      .digest("SHA-256", encoder.encode(token))
      .then((digest) =>
        [...new Uint8Array(digest).subarray(0, 12)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
      );
    fingerprints.set(token, pending);
  }
  return pending;
}

export function objectCache(token: string): Promise<ObjectCache> {
  let pending = objects.get(token);
  if (!pending) {
    pending = tokenFingerprint(token).then(
      (fingerprint) => new ObjectCache(fingerprint),
    );
    objects.set(token, pending);
  }
  return pending;
}

export class ObjectCache {
  private readonly store = new LRUCache<string, Entry>({
    maxSize: CACHE_MAX_BYTES,
    sizeCalculation: (entry) => entry.size + 128,
    dispose: (_value, _key, reason) => {
      if (reason === "evict") this.counters.evictions += 1;
    },
  });
  private readonly inflight = new Map<string, Promise<unknown>>();
  private counters: CacheStats = { hits: 0, misses: 0, coalesced: 0, evictions: 0 };

  constructor(readonly fingerprint: string) {}

  key(repository: string, kind: string, id: string): string {
    return `${this.fingerprint}|${repository.toLowerCase()}|${kind}|${id}`;
  }

  snapshot(): CacheStats {
    return { ...this.counters };
  }

  delta(before: CacheStats | undefined): CacheStats {
    const base = before ?? { hits: 0, misses: 0, coalesced: 0, evictions: 0 };
    return {
      hits: this.counters.hits - base.hits,
      misses: this.counters.misses - base.misses,
      coalesced: this.counters.coalesced - base.coalesced,
      evictions: this.counters.evictions - base.evictions,
    };
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    this.counters.hits += 1;
    return entry.value as T;
  }

  async load<T>(
    key: string,
    loader: () => Promise<T>,
    make: (value: T) => CacheValue & { size: number },
    ttlMs = CACHE_TTL_MS,
  ): Promise<T> {
    const fast = this.store.get(key);
    if (fast) {
      if (fast.expiresAt > Date.now()) {
        this.counters.hits += 1;
        return fast.value as T;
      }
      this.store.delete(key);
    }
    const pending = this.inflight.get(key);
    if (pending) {
      this.counters.coalesced += 1;
      return pending as Promise<T>;
    }
    this.counters.misses += 1;
    const request = loader()
      .then((value) => {
        const entry = make(value);
        if (entry.size <= CACHE_MAX_ENTRY_BYTES) {
          this.store.set(key, { ...entry, expiresAt: Date.now() + ttlMs });
        }
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, request);
    return request;
  }
}
