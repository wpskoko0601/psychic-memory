import { describe, it, expect } from 'vitest';
import { LruTtlCache } from './lruCache';

describe('LruTtlCache', () => {
  it('evicts least recently used entry when exceeding maxSize', () => {
    const cache = new LruTtlCache<string, number>(2, 60_000);
    cache.set('a', 1, 1000);
    cache.set('b', 2, 1000);
    // 访问 a 使其成为最近使用
    expect(cache.get('a', 1500)).toBe(1);
    cache.set('c', 3, 2000);
    expect(cache.size).toBe(2);
    expect(cache.get('b', 2500)).toBeUndefined();
    expect(cache.get('a', 2500)).toBe(1);
    expect(cache.get('c', 2500)).toBe(3);
  });

  it('expires entries after ttlMs', () => {
    const cache = new LruTtlCache<string, string>(5, 5000);
    cache.set('k1', 'v1', 10_000);
    expect(cache.get('k1', 14_999)).toBe('v1');
    expect(cache.get('k1', 15_000)).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});
