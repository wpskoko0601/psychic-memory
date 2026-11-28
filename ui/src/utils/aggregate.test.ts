import { describe, it, expect } from 'vitest';
import { aggregateYear } from './aggregate';
import type { KlineBar } from '../types';

const bar = (date: string, open: number, close: number, high: number, low: number, volume: number, amount: number): KlineBar => ({
  date,
  open,
  close,
  high,
  low,
  volume,
  amount
});

describe('aggregateYear（月线 → 年K）', () => {
  it('开=首月开、收=末月收、高=全年最高、低=全年最低、量额求和', () => {
    const months = [
      bar('2025-01-31', 10, 12, 13, 9, 100, 1000),
      bar('2025-06-30', 12, 11, 15, 10, 200, 2000),
      bar('2025-12-31', 11, 20, 22, 8, 300, 3000),
      bar('2026-03-31', 20, 18, 21, 17, 400, 4000)
    ];
    const years = aggregateYear(months);
    expect(years).toHaveLength(2);
    expect(years[0]).toEqual({ date: '2025', open: 10, close: 20, high: 22, low: 8, volume: 600, amount: 6000 });
    expect(years[1]).toEqual({ date: '2026', open: 20, close: 18, high: 21, low: 17, volume: 400, amount: 4000 });
  });

  it('单月构成的年线等于该月自身', () => {
    const one = [bar('2024-11-29', 8, 9, 9.5, 7.8, 50, 400)];
    expect(aggregateYear(one)).toEqual([{ date: '2024', open: 8, close: 9, high: 9.5, low: 7.8, volume: 50, amount: 400 }]);
  });

  it('空输入返回空数组（详情页年K tab 不崩）', () => {
    expect(aggregateYear([])).toEqual([]);
  });

  it('不修改入参（缓存里的月线必须原样）', () => {
    const first = bar('2025-02-28', 10, 11, 12, 9, 10, 100);
    const second = bar('2025-03-31', 11, 13, 14, 10, 20, 200);
    aggregateYear([first, second]);
    expect(first).toEqual({ date: '2025-02-28', open: 10, close: 11, high: 12, low: 9, volume: 10, amount: 100 });
    expect(second.close).toBe(13);
    expect(second.high).toBe(14);
  });
});
