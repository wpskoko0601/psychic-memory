/* 相对轮动单测（2026-12-01）
 *   ① 板块与基准同涨同跌 → RS ≈ 0
 *   ② 板块独涨 / 独跌 → RS 符号正确
 *   ③ 数据不足 → NaN 透传，不参与分位、不占名次、排序沉底
 *   ④ 分位 [0,100]、名次从 1 起、强度阶梯五档边界
 */
import { describe, expect, it } from 'vitest';
import { percentileOf, rangeChange, rankDesc, relativeStrength, rotationMatrix, sortedByWindow, strengthTier } from './rotation';
import type { KlineBar } from '../types';

function bars(closes: number[]): KlineBar[] {
  return closes.map((c, i) => ({ date: 'D' + String(i).padStart(3, '0'), open: c, close: c, high: c, low: c, volume: 1, amount: 1 }));
}
/** 从 start 按 daily 涨/跌 n+1 根：末尾 n 根区间涨幅 ≈ (1+daily)^n − 1 */
function trend(start: number, daily: number, n: number): KlineBar[] {
  const out: number[] = [];
  let p = start;
  for (let i = 0; i <= n; i++) {
    out.push(p);
    p *= 1 + daily;
  }
  return bars(out);
}

describe('rotation · rangeChange / relativeStrength', () => {
  it('末尾 n 根区间涨幅：10→11 = +10%', () => {
    expect(rangeChange(bars([9, 9, 10, 11]), 1)).toBeCloseTo(10, 6);
  });
  it('bars 不足 n+1 → NaN', () => {
    expect(rangeChange(bars([10, 11]), 5)).toBeNaN();
    expect(rangeChange([], 1)).toBeNaN();
  });
  it('板块与基准同涨同跌 → RS ≈ 0', () => {
    const s = trend(10, 0.01, 5);
    const b = trend(3000, 0.01, 5);
    expect(relativeStrength(s, b, 5)).toBeCloseTo(0, 6);
  });
  it('板块独涨 → RS > 0；板块独跌 → RS < 0', () => {
    const flat = trend(10, 0, 5);
    const up = trend(10, 0.02, 5);
    const down = trend(10, -0.02, 5);
    expect(relativeStrength(up, flat, 5)).toBeGreaterThan(0);
    expect(relativeStrength(down, flat, 5)).toBeLessThan(0);
  });
  it('基准数据不足 → RS NaN（即使板块够）', () => {
    expect(relativeStrength(trend(10, 0.01, 20), trend(3000, 0.01, 5), 20)).toBeNaN();
  });
});

describe('rotation · percentileOf / rankDesc', () => {
  it('分位：最大 100、最小 0、中间线性', () => {
    expect(percentileOf([1, 2, 3])).toEqual([0, 50, 100]);
  });
  it('全相等 → 都 50', () => {
    expect(percentileOf([5, 5, 5])).toEqual([50, 50, 50]);
  });
  it('NaN 透传且不参与 min/max', () => {
    expect(percentileOf([NaN, 0, 10])).toEqual([NaN, 0, 100]);
    expect(percentileOf([NaN])).toEqual([NaN]);
  });
  it('名次：1 = 最大，NaN 透传', () => {
    expect(rankDesc([3, 1, 2])).toEqual([1, 3, 2]);
    expect(rankDesc([NaN, 5, 1])).toEqual([NaN, 1, 2]);
  });
});

describe('rotation · rotationMatrix', () => {
  it('三板块一强一弱一平：RS、分位、名次全对', () => {
    const sectors = {
      strong: trend(10, 0.03, 5),
      flat: trend(10, 0.005, 5),
      weak: trend(10, -0.02, 5)
    };
    const bench = trend(3000, 0.005, 5); // 基准与 flat 同速
    const rows = rotationMatrix(sectors, bench, [5]);
    const by = Object.fromEntries(rows.map((r) => [r.code, r.windows[5]]));
    expect(by.strong.rs).toBeGreaterThan(0);
    expect(by.flat.rs).toBeCloseTo(0, 6);
    expect(by.weak.rs).toBeLessThan(0);
    expect(by.strong.rank).toBe(1);
    expect(by.flat.rank).toBe(2);
    expect(by.weak.rank).toBe(3);
    expect(by.strong.pct).toBe(100);
    expect(by.weak.pct).toBe(0);
    // flat 的 RS≈0，但分位是线性归一：强弱幅度不对称（+3%/日 vs −2%/日），0 不在中点，
    // 只能断言它落在开区间内，不能断言 =50。
    expect(by.flat.pct).toBeGreaterThan(0);
    expect(by.flat.pct).toBeLessThan(100);
  });
  it('一个板块数据不足：它 NaN，其余两个分位仍 0/100、名次 1/2', () => {
    const sectors = {
      a: trend(10, 0.02, 20),
      b: trend(10, 0, 20),
      short: trend(10, 0.01, 5) // 只有 6 根，不够 20 日窗口
    };
    const bench = trend(3000, 0, 20);
    const rows = rotationMatrix(sectors, bench, [20]);
    const by = Object.fromEntries(rows.map((r) => [r.code, r.windows[20]]));
    expect(by.a.rs).toBeGreaterThan(0);
    expect(by.a.pct).toBe(100);
    expect(by.a.rank).toBe(1);
    expect(by.b.rank).toBe(2);
    expect(by.short.rs).toBeNaN();
    expect(by.short.pct).toBeNaN();
    expect(by.short.rank).toBeNaN();
  });
  it('多窗口 [5,20]：每个板块两个窗口各有一套读数', () => {
    const sectors = { a: trend(10, 0.01, 20) };
    const bench = trend(3000, 0, 20);
    const rows = rotationMatrix(sectors, bench, [5, 20]);
    expect(Object.keys(rows[0].windows).sort()).toEqual(['20', '5']);
    expect(rows[0].windows[5].rs).toBeGreaterThan(0);
    expect(rows[0].windows[20].rs).toBeGreaterThan(rows[0].windows[5].rs); // 持续涨，窗口越长累计越大
  });
  it('空输入 → []', () => {
    expect(rotationMatrix({}, trend(1, 0, 5))).toEqual([]);
  });
});

describe('rotation · sortedByWindow / strengthTier', () => {
  const rows = rotationMatrix(
    { a: trend(10, 0.02, 5), b: trend(10, 0, 5), c: trend(10, -0.02, 5), s: trend(10, 0.01, 1) },
    trend(3000, 0, 5),
    [5]
  );
  it('降序：强在前，NaN 沉底', () => {
    const order = sortedByWindow(rows, 5).map((r) => r.code);
    expect(order[0]).toBe('a');
    expect(order[1]).toBe('b');
    expect(order[2]).toBe('c');
    expect(order[3]).toBe('s'); // NaN 沉底
  });
  it('升序：弱在前，NaN 仍沉底', () => {
    const order = sortedByWindow(rows, 5, true).map((r) => r.code);
    expect(order[0]).toBe('c');
    expect(order[order.length - 1]).toBe('s');
  });
  it('强度阶梯按名次分位切五档，每档固定 20%（30 个板块 → 每档 6 个）', () => {
    const total = 30;
    const tiers = Array.from({ length: total }, (_, i) => strengthTier(i + 1, total));
    const count = [0, 0, 0, 0, 0];
    tiers.forEach((t) => count[t]++);
    expect(count).toEqual([6, 6, 6, 6, 6]); // 档0..档4 各 6 个
    expect(tiers[0]).toBe(4); // 第 1 名 → 档4
    expect(tiers[29]).toBe(0); // 第 30 名 → 档0
  });
  it('10 个板块 → 每档 2 个', () => {
    const tiers = Array.from({ length: 10 }, (_, i) => strengthTier(i + 1, 10));
    const count = [0, 0, 0, 0, 0];
    tiers.forEach((t) => count[t]++);
    expect(count).toEqual([2, 2, 2, 2, 2]);
  });
  it('NaN 名次 / total≤0 → 档0（不画假条）', () => {
    expect(strengthTier(NaN, 30)).toBe(0);
    expect(strengthTier(1, 0)).toBe(0);
    expect(strengthTier(1, NaN)).toBe(0);
  });
  it('只有 1 个板块 → 档4（唯一有效即最强）', () => {
    expect(strengthTier(1, 1)).toBe(4);
  });
});
