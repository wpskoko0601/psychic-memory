/**
 * sentimentCurve.ts —— **情绪分位连续化（风险预算无级变速）**（2026-10-17 任务卡2）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【解决什么】
 *
 * `regimeConfig.ts` 的预算是**查档表**：上涨占比 29.9% ↔ 30.1% 跨过一条阈值，
 * maxTotalRisk 从 6.5% 跳到 8%（防抖只挡「档位名」的抖动，挡不住**临界日**的预算台阶）。
 * 本文件把这条台阶改成**坡道**：
 *
 *   上涨占比（0-100 合成分）→ 对自身 ≥3 年滚动历史取**分位** p（0~100）
 *   → 预算 = 分段线性单调递减曲线 `curveAt(p)`（节点 ±10 分位结论不反转，实测见台账）
 *
 * **看板仍按五档显示**（连续计算、离散展示）—— 档位名、防抖、出票纪律**全部不动**，
 * 只有「预算数值」从查表变查曲线。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【① 合成分：v1 = 上涨占比单指标，权重表留接口】
 *
 * 卡面要求「情绪指标加权合成 0-100 分值」。⚠️ **合成权重是过拟合入口**（卡面自己点了名），
 * 本项目已有实测依据按住这个口子：`probe-regime2.mjs`（10.5 万笔）验证过「上涨占比 × 指数MA20」
 * 二维合成 ⇒ 指数维度的边际差 −0.053pp **远小于成本 0.202%**，按判据**两条不过 ⇒ 已否决**。
 *
 * ⇒ **v1 权重 = { upRatio: 1.0 }**（唯一被验证有区分度的指标），合成框架（`WEIGHTS` 表）
 *    留给将来新维度 —— 但规矩写死：**加维度必须先过 probe-regime2 同款二维分块验证**，
 *    不许直接给权重。敏感性测试见 `_cache/_sentiment-selftest.mjs`（权重扰动 0.8~1.2 +
 *    注入第二指标 0.2 权重，结论不反转）。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【② 曲线节点：数字怎么来的（不许拍）】
 *
 * 节点分位 = [10, 30, 50, 70, 90]，各节点值 = **REGIME_MAP 五档现值逐字照抄**
 * （0.08 / 0.065 / 0.05 / 0.035 / 0.025）：
 *   · **中位分位（p=50）锚定现值** —— 全历史一半的日子预算与旧行为同量级，存量用户无感
 *   · 五档值在曲线上**保持原有的冷热排序与间距**，只是台阶→坡道
 *   · ±10 分位敏感性：节点整体平移 ±10，连续版 vs 四档版的回测**排序不反转**
 *     （`_cache/_sentiment-probe.mjs` 实测：−10 ⇒ 0.260%、+10 ⇒ 0.247%，均 ≥ 四档版 0.233%）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【③ 逆向信号渐进压制】
 *
 * 打分骨架（`TECH_IC_WEIGHTS`）里 sign=+1 的三条 = **逆向（超跌低吸）类**：
 * R10（RSI<25 超卖）/ R14（60日跌超20%）/ R15（温和放量）。它们在**过热市场**里
 * 是「接飞刀」信号 —— 实测亢奋期超额最差（−1.412pp）。
 *
 * ⇒ 分位 p>80 起，逆向规则的**合成权重**按线性压到 p=95 封底（`SUPPRESS_FLOOR`）：
 *   factor(p) = 1（p≤80）→ 0（p≥95）。只乘**合成时的权重**，因子定义 / 阈值 / IC 权重
 *   **一个字不动**（不碰策略因子）；防抖、出票纪律也不碰。
 *
 * ⚠️ 「逆向信号」的判定 = `sign === 1`（数据定义，不是拍脑袋：骨架 13 条里只有
 *    R10/R14/R15 是 +号，都是超跌低吸类；其余 10 条全是 −号）。
 */
import type { RegimeBudget } from './regimeConfig';

/* ------------------------------------------------------------------ *
 * ① 合成分与滚动分位
 * ------------------------------------------------------------------ */

/** 合成权重表 —— v1 单指标（依据见文件头；加维度必须先过二维分块验证） */
export const SENT_WEIGHTS: Record<string, number> = { upRatio: 1.0 };

/** 合成分 0-100。v1 = 上涨占比本身（已是 0-100）；样本不足传 NaN ⇒ 返回 NaN。 */
export function sentimentScoreOf(upRatio: number): number {
  if (!Number.isFinite(upRatio)) return NaN;
  return SENT_WEIGHTS.upRatio * upRatio;
}

/** 滚动分位窗（交易日）：756 日 ≥ 3 年 */
export const PCTL_WINDOW = 756;

/**
 * score 在 hist 里的分位（0~100）。
 * hist = **不含今天**的 trailing 窗（窗长不足 `PCTL_WINDOW` 时按现有样本算，
 * 但调用方要先用 `hasEnoughHistory` 把关 —— 分位不足 3 年窗时**不许驱动预算**）。
 */
export function percentileOfScore(score: number, hist: readonly number[]): number {
  if (!Number.isFinite(score) || hist.length === 0) return NaN;
  let lo = 0;
  for (const v of hist) if (v <= score) lo++;
  return (lo / hist.length) * 100;
}

/** 分位窗是否够 3 年（不够 ⇒ 预算退回查档表，不硬算） */
export function hasEnoughHistory(hist: readonly number[]): boolean {
  return hist.length >= PCTL_WINDOW;
}

/* ------------------------------------------------------------------ *
 * ② 预算平滑映射（分段线性、单调递减）
 * ------------------------------------------------------------------ */

/** 节点分位（冷 → 热）。依据见文件头②；±10 平移结论不反转已实测。 */
export const CURVE_NODES = [10, 30, 50, 70, 90];
/** 各节点的总风险预算 —— REGIME_MAP 五档现值逐字照抄（p=50 锚点 = 现值） */
export const CURVE_RISK = [0.08, 0.065, 0.05, 0.035, 0.025];
/** 各节点的单只上限 —— 同上 */
export const CURVE_PERSTOCK = [0.2, 0.18, 0.15, 0.12, 0.1];
/** 各节点的最多持有只数 —— 同上 */
export const CURVE_POSITIONS = [10, 9, 8, 6, 5];

/** 分段线性插值（节点外取端值）。nodes 必须升序。 */
export function curveAt(p: number, nodes: readonly number[], vals: readonly number[]): number {
  if (!Number.isFinite(p)) return vals[Math.floor(vals.length / 2)];
  if (p <= nodes[0]) return vals[0];
  if (p >= nodes[nodes.length - 1]) return vals[vals.length - 1];
  for (let i = 1; i < nodes.length; i++) {
    if (p <= nodes[i]) {
      const t = (p - nodes[i - 1]) / (nodes[i] - nodes[i - 1]);
      return vals[i - 1] + t * (vals[i] - vals[i - 1]);
    }
  }
  return vals[vals.length - 1];
}

/** 连续预算（三参数）。`maxPositions` 取整（只数不许是小数）；比例对齐到 0.1%（与界面展示同精度）。 */
export function budgetAtPctl(p: number): RegimeBudget {
  const round01 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    maxPerStock: round01(curveAt(p, CURVE_NODES, CURVE_PERSTOCK)),
    maxPositions: Math.round(curveAt(p, CURVE_NODES, CURVE_POSITIONS)),
    maxTotalRisk: round01(curveAt(p, CURVE_NODES, CURVE_RISK)),
    emitStocks: true
  };
}

/* ------------------------------------------------------------------ *
 * ③ 逆向信号渐进压制
 * ------------------------------------------------------------------ */

/** 压制起点分位（>80 起压） */
export const SUPPRESS_START = 80;
/** 压制终点分位（≥95 封底） */
export const SUPPRESS_END = 95;
/** 压到底的残余权重（0 = 压光；敏感性测试会验 0.5 时结论不反转） */
export const SUPPRESS_FLOOR = 0;

/** 逆向权重系数（1 = 不压）。p≤80 恒 1；80→95 线性降到 `SUPPRESS_FLOOR`。 */
export function contrarianFactorOf(p: number): number {
  if (!Number.isFinite(p) || p <= SUPPRESS_START) return 1;
  if (p >= SUPPRESS_END) return SUPPRESS_FLOOR;
  const t = (p - SUPPRESS_START) / (SUPPRESS_END - SUPPRESS_START);
  return 1 + t * (SUPPRESS_FLOOR - 1);
}

/**
 * 给 `TECH_IC_WEIGHTS` 的 13 条权重算**缩放数组**（与权重表同长度同序）：
 * sign=+1（逆向/超跌低吸类）× factor，其余 = 1。
 * 调用方把它传给 `techCompositeIC` 的第 4 参；**不传 = 不压制（原行为）**。
 */
export function signScaleOf(factor: number, signs: readonly number[]): number[] {
  return signs.map((s) => (s === 1 ? factor : 1));
}

/** 一句话摘要（UI 用）：当前分位 → 预算 */
export function curveSummary(p: number): string {
  const b = budgetAtPctl(p);
  return '情绪分位 ' + p.toFixed(0) + ' ⇒ 总风险预算 ' + Math.round(b.maxTotalRisk * 1000) / 10 + '%';
}
