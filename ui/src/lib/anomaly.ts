/* 自选股/持仓异动标记（2026-10-18 任务卡082）——「打开页面时的高亮」，不是推送。
 *
 * 【纪律边界】
 *   ① 零推送零通知零自动操作：只在页面渲染时按现抓行情算一遍，不落盘、不轮询报警、不碰任何引擎决策；
 *   ② 阈值**冻结**在下方常量（可改代码调，但不进引擎决策、不随规则页参数联动）；
 *   ③ 数据源**全部复用现抓行情管线**（`fetchQuote` 腾讯实时报价 + `paperAccount` 影子仓快照），零新增外部依赖。
 *
 * 【三类口径（冻结，申报于任务卡082）】
 *   ① swing  日内大幅波动：|实时涨跌幅| ≥ 5%。口径 = 腾讯报价 `pct`（相对昨收，f[32]）。
 *   ② stop   触及/跌破影子仓止损线：实时价 ≤ 记账止损线。口径 = `paperAccount` 快照 `stopLine`
 *            （买入价 × (1 − stopPct)，默认 8%，开仓当刻冻结；同票多笔取**最低**止损线=最敏感）。
 *   ③ gap    竞价跳空：|今开/昨收 − 1| ≥ 3%。口径 = 腾讯报价 `open`/`prevClose`
 *            （9:25 集合竞价撮合后 `open` 即竞价结果；盘中看仍是「今开 vs 昨收」的当日跳空）。
 */

import { loadSnapshot } from './paperAccount';

/** 异动类型：swing=日内±5% / stop=触止损线 / gap=跳空±3% */
export type AnomalyType = 'swing' | 'stop' | 'gap';

/** 阈值冻结（2026-10-18 任务卡082；后续可改这里调，但不进引擎决策） */
export const ANOMALY_THRESHOLDS = Object.freeze({
  /** ① 日内涨跌幅阈值（%，绝对值） */
  swingPct: 5,
  /** ③ 竞价跳空阈值（%，绝对值） */
  gapPct: 3
} as const);

/** 判别输入：一次实时报价的最小字段集（来自 fetchQuote 的 Partial<StockRow>） */
export interface AnomalyQuote {
  price: number;
  pct: number;
  open: number;
  prevClose: number;
}

/** ③ 跳空幅度（%）：今开 vs 昨收；任一分母缺失/非正返回 NaN（不猜） */
export function gapPctOf(q: Pick<AnomalyQuote, 'open' | 'prevClose'>): number {
  if (!Number.isFinite(q.open) || !Number.isFinite(q.prevClose) || q.prevClose <= 0) return NaN;
  return (q.open / q.prevClose - 1) * 100;
}

/**
 * 判别一只票当前命中哪些异动类型（纯函数，UI 与探针共用同一实现）。
 * @param stopLine 影子仓记账止损线；不传/非法 = 该票无影子仓，②恒不命中
 */
export function detectAnomalies(q: AnomalyQuote, stopLine?: number): AnomalyType[] {
  const hits: AnomalyType[] = [];
  if (Number.isFinite(q.pct) && Math.abs(q.pct) >= ANOMALY_THRESHOLDS.swingPct) hits.push('swing');
  if (
    Number.isFinite(stopLine) &&
    (stopLine as number) > 0 &&
    Number.isFinite(q.price) &&
    q.price > 0 &&
    q.price <= (stopLine as number)
  ) {
    hits.push('stop');
  }
  const gap = gapPctOf(q);
  if (Number.isFinite(gap) && Math.abs(gap) >= ANOMALY_THRESHOLDS.gapPct) hits.push('gap');
  return hits;
}

/** 徽章短标（语义色由 CSS 按类型给：swing/gap 随方向、stop 恒警示色） */
export const ANOMALY_LABEL: Record<AnomalyType, string> = {
  swing: '日内±5%',
  stop: '触止损',
  gap: '跳空±3%'
};

/**
 * 读影子仓快照里**持有中**各票的记账止损线（同票多笔取最低=最敏感）。
 * 只读 `ss_paper_account`，不写、不推进 —— 推进仍由持仓页 PaperAccountPanel 独占。
 * 读不到快照 ⇒ 空 Map（②整类静默不命中，页面汇总条照常出「无」）。
 */
export function shadowStopLines(): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const snap = loadSnapshot();
    if (!snap) return out;
    for (const t of snap.trades) {
      if (t.state !== 'open') continue;
      if (!Number.isFinite(t.stopLine) || t.stopLine <= 0) continue;
      const prev = out.get(t.code);
      out.set(t.code, prev === undefined ? t.stopLine : Math.min(prev, t.stopLine));
    }
  } catch {
    /* 快照损坏 ⇒ 空（②静默不命中） */
  }
  return out;
}
