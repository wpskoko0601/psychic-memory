// 相对轮动（2026-12-01 · 吸收糖葫芦「相对轮动」）：纯函数、无 React 依赖、可单测
//
// 【口径】
//  RS(n) = 区间涨幅(板块) − 区间涨幅(基准指数)
//  分位   = 把所有板块的 RS(n) 归一到 [0, 100]，100 = 最强。
//  基准用上证指数（000001）；板块 code 是腾讯 pt 格式（pt01801769），走 fetchKline 的 txOverride。
//
// 【边界】
//  - 数据不足（bars.length < n+1）→ NaN，不画、不猜
//  - 板块与基准 K 线按**末尾 n+1 根**对齐（都是日线，交易日历一致）
import type { KlineBar } from '../types';

/** 一个窗口（n 日）下的全部读数 */
export interface RotationWindow {
  /** 板块区间涨幅 % */
  chg: number;
  /** 基准区间涨幅 % */
  benchChg: number;
  /** 相对强度 = chg − benchChg */
  rs: number;
  /** RS 分位 [0,100]，100 = 最强；NaN = 数据不足 */
  pct: number;
  /** 按 RS 降序名次，1 = 最强；NaN = 数据不足 */
  rank: number;
}

export interface RotationRow {
  code: string;
  /** 各窗口读数，键 = n（5 / 20 …） */
  windows: Record<number, RotationWindow>;
}

/** 末尾 n 根区间涨幅 %：需要 n+1 根（首尾各一根） */
export function rangeChange(bars: KlineBar[], n: number): number {
  if (!bars || bars.length < n + 1) return NaN;
  const a = bars[bars.length - 1 - n].close;
  const b = bars[bars.length - 1].close;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === 0) return NaN;
  return ((b - a) / a) * 100;
}

/** 相对强度：板块区间涨幅 − 基准区间涨幅。任一 NaN → NaN */
export function relativeStrength(sectorBars: KlineBar[], benchBars: KlineBar[], n: number): number {
  const s = rangeChange(sectorBars, n);
  const b = rangeChange(benchBars, n);
  if (!Number.isFinite(s) || !Number.isFinite(b)) return NaN;
  return s - b;
}

/** 归一分位：把一组数映射到 [0,100]，最大值=100，最小值=0；NaN 透传 */
export function percentileOf(values: number[]): number[] {
  const valid = values.filter((v) => Number.isFinite(v));
  if (valid.length === 0) return values.map(() => NaN);
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  return values.map((v) => {
    if (!Number.isFinite(v)) return NaN;
    if (max === min) return 50; // 全部相等：都在中位
    return ((v - min) / (max - min)) * 100;
  });
}

/** 降序排名，1 = 最大；NaN 透传 */
export function rankDesc(values: number[]): number[] {
  const idx = values
    .map((v, i) => ({ v, i }))
    .filter((x) => Number.isFinite(x.v))
    .sort((a, b) => b.v - a.v);
  const out = values.map(() => NaN);
  idx.forEach((x, k) => {
    out[x.i] = k + 1;
  });
  return out;
}

/** 一次算完所有窗口的 chg / benchChg / rs / 分位 / 名次 */
export function rotationMatrix(sectors: Record<string, KlineBar[]>, bench: KlineBar[], ns: number[] = [5, 20]): RotationRow[] {
  const codes = Object.keys(sectors);
  if (codes.length === 0) return [];
  const rows: RotationRow[] = codes.map((code) => ({ code, windows: {} }));
  for (const n of ns) {
    const chg = codes.map((c) => rangeChange(sectors[c], n));
    const benchChg = rangeChange(bench, n);
    const rs = codes.map((_, i) => (Number.isFinite(chg[i]) && Number.isFinite(benchChg) ? chg[i] - benchChg : NaN));
    const pct = percentileOf(rs);
    const rank = rankDesc(rs);
    codes.forEach((_, i) => {
      rows[i].windows[n] = { chg: chg[i], benchChg, rs: rs[i], pct: pct[i], rank: rank[i] };
    });
  }
  return rows;
}

/** 按某窗口排序（NaN 沉底），返回带名次的视图 */
export function sortedByWindow(rows: RotationRow[], n: number, asc = false): RotationRow[] {
  return rows.slice().sort((a, b) => {
    const va = a.windows[n]?.rs;
    const vb = b.windows[n]?.rs;
    const na = Number.isFinite(va);
    const nb = Number.isFinite(vb);
    if (!na && !nb) return 0;
    if (!na) return 1;
    if (!nb) return -1;
    return asc ? va! - vb! : vb! - va!;
  });
}

/** 强度阶梯：按**名次分位**切五档，每档固定装 20% 的板块（前 20% → 档4，最后 20% → 档0）。
 *  ⚠️ 不按 pct（线性归一分位）切：RS 分布是长尾的（头部密、尾部散），线性切会让前 11 名全挤进
 *  档4、相邻 0.24 个百分点的两个板块涂同一色 —— 用户实抓「行业全景为啥都是一个颜色」。
 *  名次分位保证五档各占 1/5，强弱视觉对比才出来。
 *  v2 规范：分位列用强度色，禁红绿。 */
export function strengthTier(rank: number, total: number): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(rank) || !Number.isFinite(total) || total <= 0) return 0;
  const pos = (rank - 1) / total; // 0 ≤ pos < 1
  return (4 - Math.min(4, Math.floor(pos * 5))) as 0 | 1 | 2 | 3 | 4;
}
