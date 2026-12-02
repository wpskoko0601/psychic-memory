/**
 * 前端荐股结果共享 store —— 2026-11-12 统一口径（甲方「去统一去」）。
 *
 * 【问题】页面上有多处「今日荐股」：
 *   · MarketOverview 心跳行（「今日出票 / 今日名单未出」）
 *   · DataPipeline 右栏「今日荐股」+ 中心「行情 → 名单」圆环
 *   · 荐股页 RecommendTab（前端引擎现算）
 * 此前前三处读后端引擎权威名单（`useAuthorityPicks` → `/api/pick/authority`，每天 15:35 才生成，
 * 盘中显示「今日名单未出」），只有荐股页读前端现算 ⇒ 数字永远对不上。
 *
 * 【方案】荐股页 `useRecommendRun` 在浏览器里用盘中实时行情现算名单（开盘自动跑）；
 *   把它的结果**广播**到这个模块级 store，让心跳行 / 数据管道 / 圆环都读同一份
 *   ⇒ 全站「今日荐股」只有一个数，且与荐股页完全一致。
 *   引擎权威名单不再作为头条口径，只保留在「引擎昨日名单（候选）」与荐股页「与引擎名单对照」。
 *
 * 用 `useSyncExternalStore`：getSnapshot 返回稳定的模块引用（仅 publish 时换引用），
 * 避免无限重渲染；publish 在值未变时直接跳过通知。
 */
import { useSyncExternalStore } from 'react';
import type { RecommendResult } from '../lib/recommend';
import { REGIME_TOPN } from '../lib/regimeConfig';

export type FrontPickSnapshot = {
  results: RecommendResult[] | null;
  running: boolean;
  topN: number;
  ranAt: number | null;
};

const EMPTY: FrontPickSnapshot = { results: null, running: false, topN: REGIME_TOPN.freeze, ranAt: null };
let snap: FrontPickSnapshot = EMPTY;
const subs = new Set<() => void>();

/** 荐股页每轮运行后调用，把前端现算结果广播给其它面板。 */
export function publishPicks(next: Partial<FrontPickSnapshot>): void {
  const merged: FrontPickSnapshot = { ...snap, ...next };
  if (
    merged.results === snap.results &&
    merged.running === snap.running &&
    merged.topN === snap.topN &&
    merged.ranAt === snap.ranAt
  ) {
    return; // 值未变，不通知，避免无谓重渲染
  }
  snap = merged;
  for (const s of subs) s();
}

/** 任意面板读取当前前端荐股快照（与荐股页同一份）。 */
export function useFrontPicks(): FrontPickSnapshot {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
    () => snap
  );
}
