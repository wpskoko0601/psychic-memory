/**
 * useRegime.ts —— 档位状态的**唯一入口**（2026-10-12 建 · 2026-10-13 抽成薄壳）
 *
 * 【这个文件现在的职责只有一个：把"行情 + 共享历史"接进 React】
 * 判定的**全部逻辑**都在 `regimeConfig.currentRegime()`（纯函数，可被探针直接测）；
 * 历史的**存放与广播**在 `regimeStore.ts`；本文件**不含任何判定规则**。
 *
 * ⚠️ 本文件**只许调用 `currentRegime()`** —— 不许在这里写阈值、防抖天数、映射表数字。
 *   守它的断言：`audit.mjs` **B40**（阈值链全项目只许一处）+ **B39**（两页只读一个入口）。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么必须是"薄壳"—— 甲方 2026-10-13 抓的「两页打架」】
 *
 * 甲方原话：「荐股页写『当前 ❄️冰点期 · 风险预算自动降为 8%』，风控页写『发酵期 · 5%』，
 *   **同一时刻**（上涨占比都是 21.9%）两个页面说的不一样。真金白银的事，两页必须同源。」
 *
 * 根因**不在判定逻辑**（阈值/防抖/重放都是对的纯函数、有断言），而在**状态住在哪里**：
 * 旧写法把生效档位存进 `useState(() => replayRegime(loadHist()))` —— **每个 hook 实例一份副本**，
 * 且"今天已记录且 raw 未变"那一支**直接 return、不 setState**：
 *   · 实例A（先挂载）先写盘 ⇒ 拿到 freeze，显示 ❄️冰点期 ✅
 *   · 实例B（后挂载）读到"今天已是 freeze"⇒ 命中短路 ⇒ **副本永远停在 warm** ⇒ 显示发酵期 ❌
 *   （谁先谁后看挂载顺序，所以"哪个页面错"都不确定 —— 更坏。）
 *
 * ⇒ 现在：`hist` 用 `useSyncExternalStore` 订阅**模块级共享历史**，
 *   `info = currentRegime(upRatio, hist)` —— **派生**，不是副本
 *   ⇒ 任何实例都不可能持有过期档位；`commitHist` 会广播，两页**必然同时翻档**。
 *
 * ⚠️ 改这个文件时**不要**把派生改回 `useState` 副本 —— 那就是把这只虫放回来。
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useMarket } from '../data/store';
import { currentRegime, upRatioOf, type CurrentRegime } from './regimeConfig';
import { commitHist, commitToday, getHist, subscribe, todayCst } from './regimeStore';
/* 卡2 情绪分位连续化：分位计算与宽度观测全部在这两个模块，本文件只接数据 —— 不写任何阈值 */
import { breadthHistBefore, commitBreadthToday } from './breadthStore';
import { hasEnoughHistory, percentileOfScore, sentimentScoreOf } from './sentimentCurve';

/**
 * 档位状态（= `currentRegime()` 的输出 + 行情订阅）。
 *
 * ⚠️ 返回对象**每一项都来自那一个纯函数** —— 页面拿到后**直接显示**，
 *   不许再做任何换算（自己算 = 又造一份副本 = 迟早打架）。
 */
export function useRegime(): CurrentRegime {
  const { stocks } = useMarket();

  /* 行情变动 → 上涨占比（每 10 秒重算一次，开销可忽略：一次 filter+count） */
  /* 上涨占比：全项目唯一计算点（regimeConfig.upRatioOf）
   * 样本不足返回 NaN，界面整项隐藏。 */
  const upRatio = useMemo(() => upRatioOf(stocks), [stocks]);

  /* 生效档位 = 共享历史的重放结果（在 `currentRegime` 内部完成）。
   * ⚠️ 必须是**订阅 + 派生**，不是 useState 副本 —— 副本会在"已记录就不写盘"的短路上过期。 */
  const hist = useSyncExternalStore(subscribe, getHist, getHist);

  /* 卡2：情绪分位（连续计算）—— 窗不足 3 年 ⇒ NaN ⇒ currentRegime 退回查档表（行为不变）。
   * ⚠️ 分位窗 = 「今天之前」的 trailing 序列（不跟自己比）；今天这条由下面的 effect 落盘，
   *    明天起自然进入窗口。 */
  const pctl = useMemo<number>(() => {
    if (!Number.isFinite(upRatio)) return NaN;
    const score = sentimentScoreOf(upRatio);
    const h = breadthHistBefore(todayCst());
    if (!hasEnoughHistory(h)) return NaN;
    return percentileOfScore(score, h);
  }, [upRatio]);

  const info = useMemo<CurrentRegime>(() => currentRegime(upRatio, hist, pctl), [upRatio, hist, pctl]);

  useEffect(() => {
    /* ⚠️ 行情没就绪就**别写历史** —— 否则会把"样本不足兜底出来的 warm"当成
     *   **今天的真实观测**存进去，第二天重放时那条假观测就成了锚点。 */
    if (!info.ready) return;
    /* 卡2：今天的宽度观测落盘（幂等，一天一条）—— 明天的分位窗要用 */
    commitBreadthToday(todayCst(), upRatio);
    /* 记的是**理论档**（今天实测到哪一档），不是生效档 ——
     * 防抖要数的是"连续几天观测到新档"，记错了天数就永远攒不够。 */
    const next = commitToday(getHist(), todayCst(), info.theoretical);
    if (next) commitHist(next); // 广播给所有实例（含另一个页面）—— 两页同源的关键
  }, [info.theoretical, info.ready, upRatio]);

  return info;
}
