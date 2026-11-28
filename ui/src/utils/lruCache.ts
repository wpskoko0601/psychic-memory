/**
 * 有界 LRU + TTL 缓存：防止 K 线 / 分时客户端缓存随浏览股票数量无限增长。
 */
export class LruTtlCache<K, V> {
  private readonly store = new Map<K, { ts: number; value: V }>();

  constructor(
    private readonly maxSize: number,
    private readonly ttlMs: number
  ) {}

  get(key: K, now: number = Date.now()): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (now - entry.ts >= this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }
    // 刷新 LRU 顺序（删后重插移至队尾）
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, now: number = Date.now()): void {
    if (this.maxSize <= 0) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxSize) {
      // 优先淘汰已过期项，否则淘汰最久未使用的队头项
      for (const [k, v] of this.store) {
        if (now - v.ts >= this.ttlMs) {
          this.store.delete(k);
        }
      }
      while (this.store.size >= this.maxSize) {
        const oldest = this.store.keys().next();
        if (oldest.done) break;
        this.store.delete(oldest.value);
      }
    }
    this.store.set(key, { ts: now, value });
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}
