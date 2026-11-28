/**
 * regimeStore.ts —— 档位历史的**文档级唯一来源**（2026-10-13 建）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么必须单独一个模块级 store —— 甲方 2026-10-13 实抓「两页打架」】
 *
 * 甲方原话：「荐股页：当前 冰点期 · 风险预算自动降为 8%，指针 ◀ 指在 ❄️冰点期；
 *   风控页：发酵期 · 5% + 防抖说明"仍按发酵期取值"。**同一时刻**（上涨占比都是 21.9%）
 *   两个页面说的不一样。真金白银的事，两页必须同源。」
 *
 * 根因**不在判定逻辑**（`regimeConfig.ts` 的阈值/防抖/重放都是对的、纯函数、有断言），
 * 而在**状态住在哪里**：旧 `useRegime` 把生效档位存进 `useState` —— **每个 hook 实例一份副本**，
 * 只在"需要写盘"时才 `setState`；而"今天已记录且 `raw` 未变"这一支**直接 return（不 setState）**。
 *
 * ⇒ 两个页面（同一文档里两个 hook 实例）的时序：
 *   ① 实例A 先跑：历史空 ⇒ `replayRegime([])` = warm ⇒ 写盘 ⇒ `setState(freeze)` ⇒ 显示 ❄️冰点期 ✅
 *   ② 实例B 后跑：读到历史里"今天已是 freeze"，命中短路 ⇒ **不 setState** ⇒ 它的副本**永远停在 warm**
 *      ⇒ 显示 发酵期（还带着"仍按发酵期取值"的防抖说明）❌
 *   （谁先谁后取决于挂载顺序/行情到达时刻，所以"哪个页面错"是不确定的 —— 更坏。）
 *
 * ⇒ 修法：**生效档位不许是每实例副本，必须派生自一份共享历史**。这份历史就是本文件。
 *   `useRegime` 通过 `useSyncExternalStore` 订阅它，所有实例**读到的必然是同一份**。
 *
 * ⚠️ 本文件**零 React 依赖**（纯 JS + localStorage）—— 这样探针能直接 import 它做真断言，
 *   不必复刻逻辑（本项目吃过"复刻版探针"的亏）。
 */
import { type Regime, type RegimeHistRec } from './regimeConfig';

/** localStorage 键（与旧版一致，**不换键** —— 换了等于丢掉用户已有的防抖天数） */
export const HIST_KEY = 'ss_regime_hist_v1';

/**
 * 只存最近 30 天。
 * ⚠️ 重放的**锚点是 `hist[0]`**（见 `replayRegime`）⇒ 历史被截断时锚点会前移；
 *   30 天远大于最长确认窗（转冷 3 天），漂移概率可忽略。
 */
const HIST_MAX = 30;

/** CST 当天 YYYY-MM-DD —— ⚠️ 不能用 toISOString（那是 UTC，晚上 8 点后会串到第二天） */
export function todayCst(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function loadHist(): RegimeHistRec[] {
  try {
    const v = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
    return Array.isArray(v)
      ? v.filter((r) => r && typeof r.date === 'string' && typeof r.raw === 'string')
      : [];
  } catch {
    return [];
  }
}

function saveHist(h: RegimeHistRec[]) {
  try {
    localStorage.setItem(HIST_KEY, JSON.stringify(h));
  } catch {
    /* 隐私模式静默 */
  }
}

/* ------------------------------------------------------------------ *
 * 模块级单例：文档内唯一的一份历史
 * ------------------------------------------------------------------ */

/** `null` = 还没从 localStorage 读过（**懒加载**：模块导入时浏览器环境未必就绪） */
let HIST: RegimeHistRec[] | null = null;
const SUBS = new Set<() => void>();

/**
 * 当前历史（引用稳定 —— `useSyncExternalStore` 的 getSnapshot 必须返回同一引用，
 * 直到真的发生变更；所以 `commitHist` 必须**换新数组**，不许原地改）。
 */
export function getHist(): RegimeHistRec[] {
  if (HIST === null) HIST = loadHist();
  return HIST;
}

/**
 * 纯函数：算出「今天该记成什么历史」。返回 `null` = **无需改动**（今天已记录且观测一致）。
 *
 * 语义（与旧版一致，别改）：
 *   · 今天没记录 ⇒ 追加一条
 *   · 今天已记录但观测变了（盘中占比漂到另一档）⇒ **覆盖最后一条**，不新增
 *   · 今天已记录且观测一致 ⇒ 什么都不做
 */
export function commitToday(
  hist: RegimeHistRec[],
  today: string,
  raw: Regime
): RegimeHistRec[] | null {
  const last = hist[hist.length - 1];
  if (last && last.date === today && last.raw === raw) return null;
  const next =
    last && last.date === today
      ? [...hist.slice(0, -1), { date: today, raw }]
      : [...hist, { date: today, raw }];
  return next.length > HIST_MAX ? next.slice(-HIST_MAX) : next;
}

/** 落盘 + **通知所有订阅者**（含另一个页面里的那个实例）—— 这是"两页同源"的关键一步 */
export function commitHist(next: RegimeHistRec[]) {
  HIST = next;
  saveHist(next);
  for (const fn of SUBS) fn();
}

/** 订阅变更。返回退订函数（直接喂给 `useSyncExternalStore`）。 */
export function subscribe(fn: () => void): () => void {
  SUBS.add(fn);
  return () => {
    SUBS.delete(fn);
  };
}

/* ------------------------------------------------------------------ *
 * 跨标签页收敛
 * ------------------------------------------------------------------ */
/**
 * `storage` 事件**只在"其他文档"写入时触发**（同文档内不触发）——
 * 所以它治的正是「开了两个标签页」那种打架：
 * 另一个标签写了历史 ⇒ 本页立刻重读并通知订阅者，两页跟上同一个档位。
 */
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (!e || e.key !== HIST_KEY) return;
    HIST = loadHist();
    for (const fn of SUBS) fn();
  });
}
