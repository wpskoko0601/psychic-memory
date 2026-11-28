/**
 * 随机对照组 —— 回答「这套信号是不是运气」。
 *
 * 【为什么要有这个文件 · 2026-10-06，机制移植自 JEVBRAIN 的随机买入基线】
 * JEVBRAIN 用「真实策略 +26.31% vs 随机买入 −6.32%」来证伪"是不是运气"。
 * 智选股此前只有两把尺子：① 同期上证（大盘基准）② `benchAvg`（同池什么都不挑）。
 * 缺的正是第三把：**从同一个候选池里闭眼随机抽同样只数**。
 *   - 跑赢上证，可能只是"票池本身好"（beta）；
 *   - 跑赢"同池全买"，可能只是"抽到的票少、波动大"；
 *   - **只有跑赢"同池随机抽"，才说明"挑"这个动作本身带来了东西。**
 *
 * 【口径铁律：与真实组必须逐字同口径】
 *   ✅ 复用 `recSettle.settleRecLogs()` 结算（不在这里另写一套买卖/成本/一字板逻辑）
 *   ✅ 同一推荐日、同一候选池、同样只数、同样持有 HOLD_DAYS、同样扣 ROUND_TRIP_COST
 *   ✅ 对照组同样会「买不到」（一字板）与「持有中」，且同样不计入胜率
 *   ⚠️ 唯一的差异 = 对照组没有"荐股参考价"（`random: true` 跳过这一项校验）——
 *      参考价本来就不参与任何收益计算，只用于展示。
 *
 * 【为什么对照票在"荐股当时"就抽好、写进记录里】
 *   事后抽会留出作弊空间（看着结果去挑对照票）。荐股那一刻同时抽、同时落盘
 *   = 对照组**在结果出来之前就已固定**，事后谁也改不了。抽签用的种子 = 该批次的记录时间。
 *
 * 守卫：audit C22；探针 `scripts/probe-paramlock-rand.mjs`。
 */

import type { KlineBar } from '../types';
import { HOLD_DAYS, settleRecLogs, type SettleLog, type SettleStats } from './recSettle';

/** 确定性伪随机（mulberry32）—— 同一颗种子永远产出同一串数，便于复现与测试。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 从候选池里随机抽 n 只（Fisher–Yates 取前 n，不重复）。
 * ⚠️ **不排除**已推荐的票 —— "闭眼抽"就该允许撞上真实推荐，排除它反而会人为拉开差距。
 */
export function pickRandomFromPool(codes: string[], n: number, seed: number): string[] {
  const pool = [...new Set((codes || []).filter((c) => !!c))];
  const take = Math.max(0, Math.min(Math.floor(n) || 0, pool.length));
  const rnd = mulberry32(seed);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(rnd() * (pool.length - i));
    const t = pool[i];
    pool[i] = pool[j];
    pool[j] = t;
  }
  return pool.slice(0, take);
}

/** 随机对照所需的最小输入（与 RecommendTab 的 RecLog 结构兼容） */
export interface CtrlLogLike {
  id: string;
  time: number;
  /** 荐股当时抽好的对照票（老记录没有这一项，无法回溯对照） */
  ctrl?: string[];
}

export interface RandomControlResult {
  /** 与真实组**同一个函数**算出来的统计（结构完全一致，可直接横向比） */
  stats: SettleStats;
  /** 有对照票、参与对照的批次数 */
  logsUsed: number;
  /** 没存对照票、无法对照的批次数（老记录） */
  logsSkipped: number;
  /** 覆盖说明（人话） */
  note: string;
}

/** 把对照票套进「与真实组完全同口径」的结算流程。 */
export function randomControlOf(
  logs: CtrlLogLike[],
  barsMap: Map<string, KlineBar[]>,
  idxBars: KlineBar[],
  holdDays = HOLD_DAYS
): RandomControlResult {
  const synth: SettleLog[] = [];
  let skipped = 0;
  for (const l of logs) {
    const ctrl = l.ctrl;
    if (!ctrl || ctrl.length === 0) {
      skipped++;
      continue;
    }
    synth.push({
      id: l.id + ':ctrl',
      time: l.time,
      random: true, // ← 唯一的口径差异：跳过"参考价"校验，其余逐字相同
      items: ctrl.map((code) => ({ code, name: '', price: NaN, tag: '随机对照' }))
    });
  }
  const stats = settleRecLogs(synth, barsMap, idxBars, holdDays);
  const note =
    synth.length === 0
      ? '暂无可对照的批次（对照票从 2026-10-06 起才随荐股记录一起保存）'
      : '覆盖 ' + synth.length + ' 批 · 已结算 ' + stats.settled.length + ' 笔 · 持有中 ' + stats.holding.length + ' 笔' +
        (skipped > 0 ? ' · 另有 ' + skipped + ' 批是 10-06 之前的旧记录，未存对照票' : '');
  return { stats, logsUsed: synth.length, logsSkipped: skipped, note };
}

/** 对照票的抽签种子 = 该批次的记录时间（荐股那一刻定死，事后不可改）。 */
export function ctrlSeedOf(logTime: number): number {
  return Math.floor(logTime) >>> 0;
}
