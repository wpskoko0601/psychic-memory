/* 模拟账户「同期沪深300」对照的口径判据（2026-12-11）
 *
 * 为什么要有这个文件：
 *   这一行要回答的是「照纪律做，比什么都不做强不强」。口径一旦被悄悄改掉
 *   （比如起算点挪到指数低点、截止日多算一天、指数取不到时拿别的指数顶替），
 *   页面上的「账户 − 指数」就会悄悄变好看，而且不会报错。
 *   ⇒ 把口径写成机器判据。
 *
 * 口径：
 *   ① 指数 = 起算日（或之前最近一根）收盘 → 账户数据日收盘，裸指数、零成本；
 *   ② 数据日那天没有指数日线 ⇒ 不给数（不拿更早/更晚的根凑）；
 *   ③ 指数取不到 ⇒ indexPct / diffPct / usedPct 都是 NaN，不估算、不顶替；
 *   ④ 一笔都没建过仓 ⇒ 返回 null；
 *   ⑤ 本金平均占用 = Σ(买入金额 × 持有交易日数) ÷ (本金 × 期间交易日数)。
 */
import { describe, expect, it } from 'vitest';
import { benchmarkOf } from './paperBenchmark';
import type { PaperStats, PaperTrade } from './paperAccount';
import type { KlineBar } from '../types';

function bar(date: string, close: number): KlineBar {
  return { date, open: close, close, high: close, low: close, volume: 0, amount: 0 };
}

/** 6 根日线：100 → 110（+10%） */
const BARS = [
  bar('2026-10-15', 100),
  bar('2026-10-16', 100),
  bar('2026-10-19', 101),
  bar('2026-10-20', 103),
  bar('2026-10-21', 106),
  bar('2026-10-22', 110)
];

function stats(over: Partial<PaperStats> = {}): PaperStats {
  return {
    opened: 1, open: 1, closed: 0, skipped: 0, missed: 0, nodata: 0, pending: 0,
    win: 0, loss: 0, winRate: NaN, avgNetPct: NaN,
    capital: 100000, equity: 102000, totalPct: 2, pnl: 2000, asOf: '2026-10-22',
    ...over
  } as PaperStats;
}

/** 一笔持有中的仓：10-19 开盘买入 5 万元，一直拿到数据日 */
function openTrade(buyDate: string, amount: number): PaperTrade {
  return {
    state: 'open', buyDate, buyPrice: 10, shares: amount / 10, amount,
    sharesLeft: amount / 10, legs: []
  } as unknown as PaperTrade;
}

describe('benchmarkOf · 同期沪深300对照', () => {
  it('指数 = 起算日收盘 → 数据日收盘', () => {
    const b = benchmarkOf(stats(), [openTrade('2026-10-19', 50000)], BARS, '2026-10-16');
    expect(b).not.toBeNull();
    expect(b!.fromDate).toBe('2026-10-16');
    expect(b!.toDate).toBe('2026-10-22');
    expect(b!.indexPct).toBeCloseTo(10, 6);
  });

  it('账户 − 指数 = 2% − 10% = −8%（正负号不许反）', () => {
    const b = benchmarkOf(stats(), [openTrade('2026-10-19', 50000)], BARS, '2026-10-16');
    expect(b!.diffPct).toBeCloseTo(-8, 6);
  });

  it('本金平均占用：5 万持有 3 个交易日 / 10 万 × 4 个交易日 = 37.5%', () => {
    const b = benchmarkOf(stats(), [openTrade('2026-10-19', 50000)], BARS, '2026-10-16');
    expect(b!.usedPct).toBeCloseTo(37.5, 6);
  });

  it('起算日不是交易日 → 用它之前最近的一根，不让起点漂到之后', () => {
    const b = benchmarkOf(stats(), [openTrade('2026-10-19', 50000)], BARS, '2026-10-18');
    expect(b!.fromDate).toBe('2026-10-16');
    expect(b!.indexPct).toBeCloseTo(10, 6);
  });

  it('数据日没有指数日线 ⇒ 不给数（不拿别的根凑、不顶替）', () => {
    const b = benchmarkOf(stats({ asOf: '2026-10-23' }), [openTrade('2026-10-19', 50000)], BARS, '2026-10-16');
    expect(b!.indexPct).toBeNaN();
    expect(b!.diffPct).toBeNaN();
    expect(b!.usedPct).toBeNaN();
    expect(b!.toDate).toBeNull();
  });

  it('指数日线为空 ⇒ 全部 NaN，账户自身的数不受影响', () => {
    const b = benchmarkOf(stats(), [openTrade('2026-10-19', 50000)], [], '2026-10-16');
    expect(b).not.toBeNull();
    expect(b!.indexPct).toBeNaN();
    expect(b!.diffPct).toBeNaN();
  });

  it('一笔都没建过仓 ⇒ null（空账户没有可比的期间）', () => {
    const s = stats({ opened: 0, open: 0, closed: 0, totalPct: NaN, pnl: 0 });
    expect(benchmarkOf(s, [], BARS, '2026-10-16')).toBeNull();
  });

  it('已清仓的笔只算到清仓那一天为止', () => {
    const t = {
      ...openTrade('2026-10-19', 50000),
      state: 'closed', sharesLeft: 0,
      legs: [{ date: '2026-10-20', price: 11, shares: 5000, reason: 'target', grossPct: 10 }]
    } as unknown as PaperTrade;
    const b = benchmarkOf(stats({ closed: 1, open: 0 }), [t], BARS, '2026-10-16');
    // 5 万 × 1 个交易日 / 10 万 × 4 个交易日
    expect(b!.usedPct).toBeCloseTo(12.5, 6);
  });
});
