/**
 * 体系总览页 · 纯计算层（任务卡 089）
 *
 * 三条时间线的**对齐与指标**全在这里，组件只负责画。规矩：
 *   1. **纯函数**：不读 localStorage、不发请求、不写任何存储（读写都在组件里显式做）。
 *   2. 三条线口径不同，**不合并成一条"综合净值"**，也不做任何加权 —— 它们不是可加的量。
 *   3. 缺数据就如实缺：`null` 表示「该日无此线」，绝不前向填充后当成真实点（图上会断线）。
 *   4. 区间归一化：窗口内第一个点 = 0%，这样三条线才同轴可比；归一化基准日写进图注。
 */
import type { KlineBar } from '../types';
import { ROUND_TRIP_COST } from './recSettle';
import { SHADOW_START } from '../data/systemLines';
import type { PaperTrade } from './paperAccount';

/** 已还原成 20YY-MM-DD 的一点 */
export interface LinePoint {
  /** 完整日期 YYYY-MM-DD（源里存的是 YY-MM-DD，这里统一还原） */
  d: string;
  /** 净值（1.0 = 起点）；未归一化 */
  nav: number;
}

/** 一条线的窗口视图（已归一化到窗口起点 = 1.0） */
export interface WindowLine {
  key: LineKey;
  points: LinePoint[];
  /** 窗口内第一个真实点（= 归一化基准日） */
  base: string | null;
  last: { d: string; nav: number } | null;
  /** 窗口内累计 % */
  totalPct: number | null;
  /** 窗口内最大回撤（0~1），按 running peak */
  mdd: number;
  mddAt: string | null;
  n: number;
  /** 该线在**窗口内**是否根本没有点 */
  empty: boolean;
}

export type LineKey = 'shadow' | 'tractor' | 'backtest';

export const LINE_META: Record<LineKey, { label: string; color: string; desc: string }> = {
  /* 色值全部沿用本仓语义：红=涨、绿=跌这里不适用（三条线是并列主体，不是涨跌），
     故用三条中性/品牌色区分。三条都写死在这里，样式表不重复定义。 */
  shadow: { label: '影子仓（合纵量化）', color: '#5ea7f2', desc: '本机模拟仓 · 逐日盯市' },
  tractor: { label: '研究线模拟盘', color: '#E0B64C', desc: '跨仓只读转述 · 逐日盯市' },
  backtest: { label: '回测基准', color: '#b07cf0', desc: '同一策略历史回测 · 止于 2025-12-31' }
};

/** '26-10-16' → '2026-10-16'（源数据压缩存储，展示前一次性还原） */
export function fullDate(d: string): string {
  return d.length === 8 ? '20' + d : d;
}

/** 静态模块里的 [YY-MM-DD, nav] → LinePoint[] */
export function fromPacked(packed: readonly (readonly [string, number])[]): LinePoint[] {
  return packed.map(([d, nav]) => ({ d: fullDate(d), nav }));
}

/**
 * 窗口切片 + 归一化。
 * @param start 窗口起点（含）。传 null = 全历史。
 * @returns 归一化后的点（首点 = 1.0）；窗口内无点 ⇒ points 为空、base = null
 */
export function windowSlice(series: LinePoint[], start: string | null): WindowLine['points'] {
  const inWin = start ? series.filter((p) => p.d >= start) : series.slice();
  if (!inWin.length) return [];
  const b = inWin[0].nav;
  if (!Number.isFinite(b) || b <= 0) return [];
  return inWin.map((p) => ({ d: p.d, nav: Math.round((p.nav / b) * 1e6) / 1e6 }));
}

/**
 * **原值口径**指标（卡片用，不归一化）。
 *
 * 三条线的 nav 都以 1.0 = 本金为基准（研究线/回测 CSV 除以 100 万、影子仓按 capital 折算），
 * 所以全期累计 = 末点 nav − 1，回撤 = 从历史最高点算 —— 这才是「这条线从生下来到现在如何」。
 *
 * ⚠️ 为什么不能拿 `lineStats(series, null)` 顶替：那个函数会把**首点**归一成 1.0，
 *    而影子仓首点（上线日收盘）本身就可能已经有盈亏（当天就成交了）⇒
 *    首点被拉回 1.0 会把首日的亏/赚抹掉，出现「权益少了 691 元、累计却 0.00%」的自相矛盾。
 */
export function rawStats(series: LinePoint[]): { totalPct: number | null; mdd: number; mddAt: string | null; n: number; last: LinePoint | null } {
  if (!series.length) return { totalPct: null, mdd: 0, mddAt: null, n: 0, last: null };
  let peak = -Infinity;
  let mdd = 0;
  let mddAt: string | null = null;
  for (const p of series) {
    if (p.nav > peak) peak = p.nav;
    const dd = peak > 0 ? (peak - p.nav) / peak : 0;
    if (dd > mdd) {
      mdd = dd;
      mddAt = p.d;
    }
  }
  const last = series[series.length - 1];
  return {
    totalPct: Math.round((last.nav - 1) * 10000) / 100,
    mdd: Math.round(mdd * 1e6) / 1e6,
    mddAt,
    n: series.length,
    last
  };
}

/** 一条线在窗口内的全部指标（回撤按窗口内 running peak，与行业惯例一致） */export function lineStats(key: LineKey, series: LinePoint[], start: string | null): WindowLine {
  const points = windowSlice(series, start);
  if (!points.length) {
    return { key, points: [], base: null, last: null, totalPct: null, mdd: 0, mddAt: null, n: 0, empty: true };
  }
  let peak = -Infinity;
  let mdd = 0;
  let mddAt: string | null = null;
  for (const p of points) {
    if (p.nav > peak) peak = p.nav;
    const dd = peak > 0 ? (peak - p.nav) / peak : 0;
    if (dd > mdd) {
      mdd = dd;
      mddAt = p.d;
    }
  }
  const last = points[points.length - 1];
  return {
    key,
    points,
    base: points[0].d,
    last,
    totalPct: Math.round((last.nav - 1) * 10000) / 100,
    mdd: Math.round(mdd * 1e6) / 1e6,
    mddAt,
    n: points.length,
    empty: false
  };
}

/**
 * 影子仓逐日盯市净值。
 *
 * 口径（与持仓页 `advancePaper` 同一套算式，此处只做**按日切片**，不改任何规则）：
 *   某笔在 d 日的净收益率 = (Σ已平腿毛收益×股数 + 未平部分按 d 日收盘的浮盈) / 总股数 − 一次往返成本
 *   ⇒ 最后一个点必然等于 `statsOf().equity`（同一算式、同一 mark），不是另算一套。
 *
 * ⚠️ 未买入（d < buyDate）的笔贡献 0，且**不计成本** —— 成本只在真正持有后发生。
 * ⚠️ 日K取不到的票：该笔只在买入日之后按 0 贡献（不估算、不拿别的票代替）。
 */
export function shadowDaily(trades: PaperTrade[], barsOf: (code: string) => KlineBar[] | undefined, startDate = SHADOW_START): LinePoint[] {
  const held = trades.filter((t) => (t.state === 'open' || t.state === 'closed') && t.buyDate && t.shares > 0);
  const first = held[0];
  const capital = first && Number.isFinite(first.rules?.capital) && first.rules.capital > 0 ? first.rules.capital : NaN;

  /* 交易日轴：各笔日K日期的并集（影子仓自己没有独立日历，只能取它实际持有的票的并集）。
   * 一笔都没建 ⇒ 只有起点一个点，图上是一条平线（这是事实，不是占位）。 */
  const dateSet = new Set<string>();
  for (const t of held) {
    const bars = barsOf(t.code) || [];
    for (const b of bars) if (b.date >= startDate) dateSet.add(b.date);
    if (t.buyDate && t.buyDate >= startDate) dateSet.add(t.buyDate);
  }
  const dates = [...dateSet].sort();
  if (!dates.length) return [{ d: startDate, nav: 1 }];

  const out: LinePoint[] = [];
  for (const d of dates) {
    let pnl = 0;
    for (const t of held) {
      const buy = t.buyDate as string;
      if (d < buy) continue;
      const bars = barsOf(t.code) || [];
      const buyIdx = bars.findIndex((b) => b.date === buy);
      if (buyIdx < 0) continue;
      /* 已实现腿：日期 <= d 的平仓腿（腿的日期就是成交日） */
      let wsum = 0;
      let doneShares = 0;
      for (const g of t.legs) {
        if (g.date <= d) {
          wsum += (Number.isFinite(g.grossPct) ? g.grossPct : 0) * g.shares;
          doneShares += g.shares;
        }
      }
      const left = t.shares - doneShares;
      if (left > 0) {
        /* 取 d 当日收盘；d 超过该票最后一根 bar ⇒ 用最后一根（停牌/退市：价格事实,不猜） */
        let bar = bars.find((b) => b.date === d);
        if (!bar) {
          const later = bars.filter((b) => b.date <= d);
          bar = later[later.length - 1];
        }
        if (bar && bar.close > 0 && t.buyPrice && t.buyPrice > 0) {
          wsum += (bar.close / t.buyPrice - 1) * 100 * left;
        }
      }
      const netPct = wsum / t.shares - ROUND_TRIP_COST;
      pnl += (netPct / 100) * t.shares * (t.buyPrice as number);
    }
    const nav = Number.isFinite(capital) && capital > 0 ? (capital + pnl) / capital : 1;
    out.push({ d, nav: Math.round(nav * 1e6) / 1e6 });
  }
  /* 起点必须有一点（上线日 = 1.0），否则窗口归一化会把"第一个成交日"当基准，
     看起来像影子仓上线就亏/赚了 —— 那是口径错误，不是事实。 */
  if (out.length && out[0].d > startDate) out.unshift({ d: startDate, nav: 1 });
  return out;
}

/** 某日在某条线上的值（当日没有 ⇒ 取该日之前最近一点，并标记 asOf=实际日期） */
export function valueAt(line: WindowLine, date: string): { nav: number; asOf: string } | null {
  let hit: LinePoint | null = null;
  for (const p of line.points) {
    if (p.d <= date) hit = p;
    else break;
  }
  if (!hit) {
    /* 该日早于本线起点：允许看后一天吗？不允许 —— 那会把未来当现在。 */
    return null;
  }
  return { nav: hit.nav, asOf: hit.d };
}

/** 工具：数字格式化（组件里也用，但保持纯） */
export function pctText(v: number | null, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '';
  const s = v.toFixed(digits);
  return (v > 0 ? '+' : '') + s + '%';
}

export function moneyText(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return '';
  return Math.round(v).toLocaleString('zh-CN') + ' 元';
}

/** 交易日数（窗口内真实点数，卡片脚注用） */
export function spanText(line: WindowLine): string {
  if (line.empty) return '本区间无数据';
  return line.base + ' ~ ' + (line.last ? line.last.d : '') + ' · ' + line.n + ' 个点';
}
