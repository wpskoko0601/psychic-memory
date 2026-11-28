/* 组合级回测 —— 把逐笔信号样本聚合成组合层面的净值/回撤/年化/夏普。
 *
 * 【为什么要有它 · 2026-10-11 补齐缺口】
 *   信号级回测（backtestSignal）只回答"这一笔赚不赚"，回答不了交易系统级问题：
 *   组合最大回撤多少、年化收益多少、波动多大、能不能稳定跑赢基准。
 *   本模块把 collectSignalTrades 的逐笔样本（与实盘对账同源：次日开盘买、持5日收盘卖、扣成本、
 *   一字板剔除）按卖出日对齐成组合收益序列，给出组合层面指标。
 *
 * 【口径与近似（必须说清，不是掩盖）】
 *   - 年化 = (1+平均5日净收益)^(252/5) − 1：近似"满仓滚动"持有，未模拟资金分批/空仓期；
 *   - 夏普 = 年化净收益 / 年化波动（无风险利率按 0 简化）；
 *   - 净值/回撤 = 按卖出日分桶、同日结算样本等权平均后逐日累计（cunprod），
 *     只覆盖"有结算"的交易日，未结算期净值持平（保守近似）。
 *   - 最大回撤是组合净值回撤，不是单笔最大亏损。
 *
 * 【诚实线】样本不足（<5 笔）返回 null，不输出倾向性数字。
 */
import type { SignalTrade } from './recommend';

export interface PortfolioPoint {
  date: string;
  portRet: number; // 当日结算样本等权平均净收益 %
  idxRet: number; // 同期基准平均收益 %
  cumPort: number; // 组合累计净值变化 %
  cumIdx: number; // 基准累计变化 %
}

export interface PortfolioStat {
  samples: number; // 有效样本数
  avgRet: number; // 平均 5 日净收益 %
  avgExcess: number; // 平均超额 %
  winRate: number; // 净收益>0 占比 %
  positiveExcessRate: number; // 跑赢基准占比 %
  annualRet: number; // 年化净收益 %（满仓滚动近似）
  annualVol: number; // 年化波动 %（净收益）
  sharpe: number; // 夏普（无风险=0）
  maxDrawdown: number; // 组合净值最大回撤 %
  beatDays: number; // 跑赢基准的结算日数
  timeline: PortfolioPoint[];
}

function avgOf(a: number[]): number {
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
}

export function portfolioBacktest(trades: SignalTrade[]): PortfolioStat | null {
  const valid = trades.filter((t) => Number.isFinite(t.netRet));
  if (valid.length < 5) return null; // 样本不足：不给倾向性结论

  const rets = valid.map((t) => t.netRet);
  const excess = valid
    .map((t) => (Number.isFinite(t.excess) ? t.excess : NaN))
    .filter((v) => Number.isFinite(v)) as number[];
  const avgRet = avgOf(rets);
  // 样本标准差（除以 n，组合回测属描述统计口径，与指标库 BOLL 一致）
  const std = Math.sqrt(avgOf(rets.map((v) => (v - avgRet) ** 2)));
  // 年化：持有 HOLD_DAYS=5 个交易日、满仓滚动
  const annualRet = (Math.pow(1 + avgRet / 100, 252 / 5) - 1) * 100;
  const annualVol = std * Math.sqrt(252 / 5);
  const sharpe = annualVol > 0 ? annualRet / annualVol : NaN;

  // 净值与回撤：按卖出日分桶（同日结算样本等权平均），逐日滚动
  const byDate = new Map<string, { pr: number[]; ir: number[] }>();
  for (const t of valid) {
    const b = byDate.get(t.sellDate) ?? { pr: [], ir: [] };
    b.pr.push(t.netRet);
    if (Number.isFinite(t.idxRet)) b.ir.push(t.idxRet);
    byDate.set(t.sellDate, b);
  }
  const dates = [...byDate.keys()].sort();
  let cumPort = 1;
  let cumIdx = 1;
  let peak = 1;
  let maxDD = 0;
  const timeline: PortfolioPoint[] = [];
  for (const d of dates) {
    const b = byDate.get(d)!;
    const pr = avgOf(b.pr);
    const ir = b.ir.length ? avgOf(b.ir) : NaN;
    cumPort *= 1 + pr / 100;
    if (Number.isFinite(ir)) cumIdx *= 1 + ir / 100;
    if (cumPort > peak) peak = cumPort;
    const dd = (cumPort / peak - 1) * 100;
    if (dd < maxDD) maxDD = dd;
    timeline.push({
      date: d,
      portRet: Math.round(pr * 100) / 100,
      idxRet: Number.isFinite(ir) ? Math.round(ir * 100) / 100 : NaN,
      cumPort: Math.round((cumPort - 1) * 1000) / 10,
      cumIdx: Math.round((cumIdx - 1) * 1000) / 10
    });
  }

  return {
    samples: valid.length,
    avgRet: Math.round(avgRet * 100) / 100,
    avgExcess: excess.length ? Math.round(avgOf(excess) * 100) / 100 : NaN,
    winRate: Math.round((rets.filter((v) => v > 0).length / rets.length) * 1000) / 10,
    positiveExcessRate: excess.length ? Math.round((excess.filter((v) => v > 0).length / excess.length) * 1000) / 10 : NaN,
    annualRet: Math.round(annualRet * 10) / 10,
    annualVol: Math.round(annualVol * 10) / 10,
    sharpe: Math.round(sharpe * 100) / 100,
    maxDrawdown: Math.round(maxDD * 100) / 100,
    beatDays: excess.filter((v) => v > 0).length,
    timeline
  };
}
