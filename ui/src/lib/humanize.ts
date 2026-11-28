/**
 * humanize.ts —— 数字的「人话翻译」层（任务卡107 · M2）
 *
 * 【这一层只做翻译，不做计算】
 *   输入永远是**页面上已经在显示的那个数字**（预算比例 / 盈亏金额 / 距止损百分比），
 *   输出是一句人能直接读懂的补充说明。
 *   ⚠️ **不许在这里推预算、不许重算风控、不许改任何原数字** —— 引擎（regimeConfig /
 *      risk / portfolio / paperAccount）一个字节都不碰；本文件只读它们的既有输出。
 *
 * 【资金基数裁定（卡面 M2）】
 *   · 可配置键 `ss_capital_base`，默认 **200,000**（模拟资金 20 万；2026-11-02 甲方「所有资金统一 20 万」，
 *     替换 2026-10-22 的 30 万口径）；
 *   · 页面上凡出现「≈最多亏 X 元」，必须同时标注「按模拟资金 20 万折算」；
 *   · **禁止引入真金数字** —— 用户填了别的值，标注就跟着换，且始终写明"模拟资金"。
 *
 * 【公式（交付报告里逐条可核对）】
 *   本轮最多亏（元） = 总风险预算比例 × 资金基数
 *   浮盈/浮亏（元）   = 既有 stats.pnl（原样，只换写法：正 → +¥，负 → −¥）
 *   保护垫（%）      = 既有 toStopPct（距止损百分比，负值 = 已跌破）
 *
 * 【任务卡111 · P0-1】资金基数从「两套数」收成**一个来源**：
 *   旧版结论卡读 `ss_capital_base`（30 万），风控页读 `ss_risk_rules.capital`（10-01 写的 20 万）
 *   ⇒ 同一屏两个本金，用户直接抓到。现在：**`ss_capital_base` 是唯一真源**，
 *   `DEFAULT_RISK_RULES.capital` 直接引用本文件的默认值，风控页改本金时同步写这个键并广播，
 *   「恢复默认」也回 20 万。全站读本金只有一个函数：`capitalBase()`。
 */
import { useSyncExternalStore } from 'react';

/** 资金基数默认值：模拟资金 **20 万**（2026-11-02 甲方：所有资金统一改 20 万；
 *  此前 2026-10-22 定的 30 万作废。仍是模拟资金，不许换成真金） */
export const DEFAULT_CAPITAL_BASE = 200_000;

/** localStorage 键（可配置；非法值一律回落默认） */
export const CAPITAL_BASE_KEY = 'ss_capital_base';

/** 一次性重置标记（2026-11-02）。旧浏览器里 `ss_capital_base` 存着 30 万，
 *  只改 DEFAULT_* 是没用的 —— `capitalBase()` 读到存储值就原样返回，
 *  页面上还是 30 万。所以这里做一次性的覆盖：老值 ≠ 新默认值就改写成 20 万，
 *  然后落标记，之后用户自己在风控页改多少都不会再被覆盖。 */
const CAPITAL_RESET_KEY = 'ss_capital_base_reset_20261102';

function resetLegacyCapitalOnce() {
  try {
    if (localStorage.getItem(CAPITAL_RESET_KEY) === '1') return;
    const cur = localStorage.getItem(CAPITAL_BASE_KEY);
    if (cur != null && Number(cur) !== DEFAULT_CAPITAL_BASE) {
      localStorage.setItem(CAPITAL_BASE_KEY, String(DEFAULT_CAPITAL_BASE));
    }
    localStorage.setItem(CAPITAL_RESET_KEY, '1');
  } catch {
    /* 隐私模式读不到存储：反正走默认值，不影响 */
  }
}
resetLegacyCapitalOnce();

/** 基数变更广播（同页多组件联动）+ `storage` 事件（跨标签页） */
const CAPITAL_EVENT = 'ss:capital-base';
const capitalListeners = new Set<() => void>();

/** 读资金基数。非数字 / ≤0 / 读不到 ⇒ 默认 20 万（**永不返回 NaN**，避免界面出现 ¥NaN） */
export function capitalBase(): number {
  try {
    const raw = localStorage.getItem(CAPITAL_BASE_KEY);
    if (raw == null || raw.trim() === '') return DEFAULT_CAPITAL_BASE;
    const v = Number(raw.replace(/[,，\s]/g, ''));
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_CAPITAL_BASE;
  } catch {
    return DEFAULT_CAPITAL_BASE;
  }
}

/** 写资金基数（唯一写入口）。非法值 = 恢复默认，不写坏数据。 */
export function setCapitalBase(v: number): number {
  const next = Number.isFinite(v) && v > 0 ? v : DEFAULT_CAPITAL_BASE;
  try {
    localStorage.setItem(CAPITAL_BASE_KEY, String(next));
  } catch {
    /* 隐私模式下静默：内存态仍按 next 走，页面不会显示旧数 */
  }
  for (const fn of capitalListeners) fn();
  return next;
}

function subscribeCapitalBase(fn: () => void): () => void {
  capitalListeners.add(fn);
  /* 跨标签页：另一个标签改了本金，这一页也要跟着变（同一个键，不许两页两个数） */
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key === CAPITAL_BASE_KEY) fn();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    capitalListeners.delete(fn);
    window.removeEventListener('storage', onStorage);
  };
}

/** React 侧入口：本金变了自动重渲染（结论卡的「≈最多亏」跟手） */
export function useCapitalBase(): number {
  return useSyncExternalStore(subscribeCapitalBase, capitalBase, capitalBase);
}

/** 基数的人话名：20 万 → 「20 万」，25 万 → 「25 万」，73.5 万 → 「73.5 万」 */
export function capitalBaseText(base = capitalBase()): string {
  const w = base / 10000;
  const s = Number.isInteger(w) ? String(w) : w.toFixed(1);
  return s + ' 万';
}

/** 金额：¥1,234 / ¥1,234.56。v 非有限值返回空串（本仓口径：缺值留空，不摆占位符） */
export function cny(v: number, digits = 0): string {
  if (!Number.isFinite(v)) return '';
  const neg = v < 0;
  const s = Math.abs(v).toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
  return (neg ? '−¥' : '¥') + s;
}

/** 带符号金额：+¥1,234 / −¥1,234（0 不带符号） */
export function cnySigned(v: number, digits = 0): string {
  if (!Number.isFinite(v)) return '';
  if (v > 0) return '+' + cny(v, digits);
  if (v < 0) return cny(v, digits); // cny 内部已带 −
  return cny(0, digits);
}

/**
 * 预算 → 本轮最多亏。
 * @param budget 总风险预算比例（0~1，直接取 regime.budget.maxTotalRisk，不重算）
 * @returns 「≈本轮最多亏 ¥10,000 · 按模拟资金 20 万折算」；budget 非有限值返回空串
 */
export function maxLossText(budget: number, base = capitalBase()): string {
  if (!Number.isFinite(budget) || budget <= 0) return '';
  return '≈本轮最多亏 ' + cny(budget * base) + ' · 按模拟资金 ' + capitalBaseText(base) + '折算';
}

/** 盈亏人话：正 → 「浮盈 +¥1,234」；负 → 「浮亏 −¥1,234」；0 → 「持平」 */
export function pnlText(pnl: number): string {
  if (!Number.isFinite(pnl)) return '';
  if (pnl > 0) return '浮盈 ' + cnySigned(pnl);
  if (pnl < 0) return '浮亏 ' + cnySigned(pnl);
  return '持平';
}

/**
 * 距止损 → 保护垫人话。
 * @param toStopPct 距止损百分比（正 = 还有缓冲；负 = 已跌破止损价）
 */
export function cushionText(toStopPct: number): string {
  if (!Number.isFinite(toStopPct)) return '';
  if (toStopPct < 0) return '已跌破止损 ' + Math.abs(toStopPct).toFixed(2) + '%';
  return '保护垫还剩 ' + toStopPct.toFixed(2) + '%';
}

/** 档位 → 一句操作纪律（措辞与 `docs/风控预算_regime.md` 的「越冷越敢拿、越热越收手」同向） */
export const REGIME_ADVICE: Record<string, string> = {
  freeze: '越冷越敢拿',
  repair: '冷修复，敢下手',
  warm: '常温区，按纪律做',
  hot: '越热越收手',
  /* 【2026-10-24 甲方截图拍板】froth 档后半句「收着做」撤除：这半句与 hot 档「越热越收手」
     重复且含糊 ⇒ 只留「过热」，副句由后面的出票与跨档说明承接。 */
  froth: '过热'
};
