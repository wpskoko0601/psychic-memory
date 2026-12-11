/**
 * 纸上模拟账户 · 同期基准对照（2026-12-11）—— 纯函数，只读，不碰台账。
 *
 * 【这一块要回答的问题】
 *   模拟账户原来的总账只有「自己的收益」，没有和「什么都不做」比。
 *   这里补上同期沪深300：起算日收盘买入、一直拿到数据日（裸指数，不含股息、零成本）。
 *   口径与回测侧 `backtest_bench.py` / `canonical_backtest.py` 的基准一致（纯买入持有，收盘进收盘出）。
 *
 * 【必须一起展示的两件事（不许只给「账户 − 指数」一个数）】
 *   账户收益 `stats.totalPct` 是按**全部本金**算的 —— 没买股票的闲钱也算在分母里。
 *   指数那一边是**满仓**买入持有。所以账户平均占用资金越低，这一对比对账户越严。
 *   ⇒ 同时给出「本金平均占用」，让人知道账户实际拿出几成本金在干活。
 *
 * 【诚实线】
 *   ① 指数取不到 ⇒ `indexPct = NaN`，界面显示「暂无」，**不用别的指数顶替、不估算**；
 *   ② 一笔都没建过仓 ⇒ 返回 null（空账户没有可比的期间）；
 *   ③ 本文件**不写任何存储、不发请求** —— 行情由调用方拉好传进来，便于离线复算。
 */
import type { KlineBar } from '../types';
import type { PaperStats, PaperTrade } from './paperAccount';

/* 基准指数（与回测侧 BENCH_CODE / BENCH_NAME 同源：sh000300 = 沪深300） */
export const BENCH_TX = 'sh000300';
export const BENCH_NAME = '沪深300';

export interface PaperBench {
  name: string;
  /** 指数起算日（≤ 账户起算日的最后一根日线）；取不到为 null */
  fromDate: string | null;
  /** 指数截止日（= 账户数据日；取不到为 null） */
  toDate: string | null;
  /** 同期裸指数涨幅 %；取不到为 NaN */
  indexPct: number;
  /** 账户收益 − 同期指数 %；任一侧取不到为 NaN */
  diffPct: number;
  /** 本金平均占用 %（期间每一天持仓市值之和 ÷ (本金 × 交易日数)）；算不出为 NaN */
  usedPct: number;
}

/** 该日期在 bars 里的下标：优先精确命中，否则取它之前最近的一根；都没有返回 -1 */
function idxAtOrBefore(bars: KlineBar[], date: string): number {
  let hit = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date <= date) hit = i;
    else break;
  }
  return hit;
}

/** 区间 (from, to] 内的交易日根数（两侧下标，含 to、不含 from） */
function barsBetween(fromIdx: number, toIdx: number): number {
  return toIdx > fromIdx ? toIdx - fromIdx : 0;
}

/**
 * 任意「起点日 → 截止日」的裸指数涨幅（服务器模拟账户对照用；口径同 benchmarkOf 的指数段）。
 * 截止日当天没有指数日线 ⇒ indexPct = NaN（不拿别的根凑）。
 */
export function indexReturnOf(
  bars: KlineBar[],
  startDate: string,
  asOf: string | null
): { fromDate: string | null; toDate: string | null; indexPct: number } {
  const none = { fromDate: null, toDate: null, indexPct: NaN };
  if (!asOf) return none;
  const fromIdx = idxAtOrBefore(bars, startDate);
  const toIdx = idxAtOrBefore(bars, asOf);
  if (fromIdx < 0 || toIdx <= fromIdx) return none;
  const a = bars[fromIdx];
  const b = bars[toIdx];
  if (b.date !== asOf || !(a.close > 0) || !(b.close > 0)) return none;
  return { fromDate: a.date, toDate: b.date, indexPct: (b.close / a.close - 1) * 100 };
}

/**
 * 由「账户汇总 + 逐笔 + 指数日线」算同期对照。
 * @param bars 沪深300 日线，**须按日期升序**，且要覆盖账户起算日之前至少一根
 */
export function benchmarkOf(
  stats: PaperStats,
  trades: PaperTrade[],
  bars: KlineBar[],
  startDate: string
): PaperBench | null {
  if (stats.opened + stats.closed === 0) return null;

  /* ── ① 指数：起算日收盘 → 数据日收盘 ── */
  let fromDate: string | null = null;
  let toDate: string | null = null;
  let indexPct = NaN;
  let days = 0;
  const fromIdx = idxAtOrBefore(bars, startDate);
  const toIdx = stats.asOf ? idxAtOrBefore(bars, stats.asOf) : -1;
  if (fromIdx >= 0 && toIdx > fromIdx) {
    const a = bars[fromIdx];
    const b = bars[toIdx];
    // 截止日只认「与账户数据日同一天」的那根 —— 账户还没推进到的日子，指数也不能多算
    if (stats.asOf && b.date === stats.asOf && a.close > 0 && b.close > 0) {
      fromDate = a.date;
      toDate = b.date;
      indexPct = (b.close / a.close - 1) * 100;
      days = barsBetween(fromIdx, toIdx);
    }
  }

  /* ── ② 本金平均占用：Σ(每笔买入金额 × 持有交易日数) ÷ (本金 × 期间交易日数) ── */
  let usedPct = NaN;
  if (days > 0 && Number.isFinite(stats.capital) && stats.capital > 0) {
    let weighted = 0;
    for (const t of trades) {
      if (t.state !== 'open' && t.state !== 'closed') continue;
      if (!(t.buyDate && t.buyPrice !== null && t.buyPrice > 0 && t.amount > 0)) continue;
      const bi = idxAtOrBefore(bars, t.buyDate);
      // 持有到「清仓那一天」或「数据日」（持有中），取较早者；买入日当天不计
      const endDay = t.sharesLeft > 0 || !t.legs.length ? (toDate ?? '') : t.legs[t.legs.length - 1].date;
      const ei = endDay ? idxAtOrBefore(bars, endDay) : -1;
      if (bi < 0 || ei < 0) continue;
      weighted += t.amount * barsBetween(bi, ei);
    }
    usedPct = (weighted / (stats.capital * days)) * 100;
  }

  return {
    name: BENCH_NAME,
    fromDate,
    toDate,
    indexPct,
    diffPct: Number.isFinite(indexPct) && Number.isFinite(stats.totalPct) ? stats.totalPct - indexPct : NaN,
    usedPct
  };
}
