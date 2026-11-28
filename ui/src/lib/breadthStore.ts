/**
 * breadthStore.ts —— 市场宽度观测的**前向增量**（2026-10-17 任务卡2 建）
 *
 * 【职责只有一个】
 * 内嵌基准 `src/data/breadthHistory.ts`（2012-01-10 → 构建日，只读）只到构建那天为止；
 * 「3 年滚动分位」要**每天往前长** ⇒ 上线后的每日观测（日期 + 上涨占比）追加到
 * localStorage（键 `ss_breadth_hist_v1`），本文件负责合并两段、给出**不含今天的
 * trailing 分位窗**（卡2②的输入）。
 *
 * ⚠️ 写入纪律（与 `regimeStore` 同款）：
 *   · **一天只记一条**（同日重复调用不重复写、不覆盖已有值）
 *   · 只在行情就绪（`upRatioOf` 给出有限值）时写 —— 不把兜底值当事实
 *   · 只存最近 400 条（> 756 交易日窗用不到那么多自然日？⚠️ 400 个**自然日** ≈ 270 交易日
 *     不够！改存 1200 条自然日 ≈ 820 交易日 > 756，留余量）
 *
 * ⚠️ 本文件零 React 依赖（纯 JS + localStorage），探针可直接 import 真源码断言。
 */
import { BREADTH_DATES, BREADTH_UP } from '../data/breadthHistory';
import { PCTL_WINDOW, sentimentScoreOf } from './sentimentCurve';

export const BREADTH_KEY = 'ss_breadth_hist_v1';

/** localStorage 里的一条观测 */
export interface BreadthRec {
  date: string;
  /** 当日上涨占比（%，`upRatioOf` 的输出） */
  up: number;
}

const KEEP_MAX = 1200;

/** 基准表的天数（内嵌，只读） */
export const BASE_DAYS = BREADTH_DATES.length;

function loadExtra(): BreadthRec[] {
  try {
    const v = JSON.parse(localStorage.getItem(BREADTH_KEY) || '[]');
    return Array.isArray(v)
      ? v.filter((r) => r && typeof r.date === 'string' && Number.isFinite(r.up))
      : [];
  } catch {
    return [];
  }
}

/**
 * 合并基准 + 增量，返回**按日期升序、去重**的完整序列。
 * 增量与基准同日冲突时**以增量为准**（增量来自实时行情，比构建时快照新）。
 */
export function mergedBreadth(): BreadthRec[] {
  const out: BreadthRec[] = [];
  const idx = new Map<string, number>();
  for (let i = 0; i < BREADTH_DATES.length; i++) {
    idx.set(BREADTH_DATES[i], out.length);
    out.push({ date: BREADTH_DATES[i], up: BREADTH_UP[i] });
  }
  for (const r of loadExtra()) {
    const at = idx.get(r.date);
    if (at !== undefined) out[at] = r;
    else {
      idx.set(r.date, out.length);
      out.push(r);
    }
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

/**
 * 「今天之前」的 trailing 合成分序列（卡2② 的 `hist` 参数）。
 * ⚠️ 窗口语义 = **不含今天**（今天不该跟自己比）。取最后 `PCTL_WINDOW` 条。
 */
export function breadthHistBefore(today: string): number[] {
  const all = mergedBreadth().filter((r) => r.date < today);
  return all.slice(-PCTL_WINDOW).map((r) => sentimentScoreOf(r.up));
}

/** 记录今天的观测（幂等：同日已有则不覆盖）。返回 true = 实际写入了。 */
export function commitBreadthToday(today: string, upRatio: number): boolean {
  if (!Number.isFinite(upRatio)) return false;
  const extra = loadExtra();
  if (extra.some((r) => r.date === today)) return false;
  extra.push({ date: today, up: upRatio });
  try {
    localStorage.setItem(BREADTH_KEY, JSON.stringify(extra.slice(-KEEP_MAX)));
    return true;
  } catch {
    return false; /* 隐私模式 / 配额满：分位照算（用内嵌基准），只是明天起没有增量 */
  }
}
