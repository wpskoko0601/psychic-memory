/**
 * capitalDefaults.ts —— 模拟资金基数的纯常量真源（无 DOM / 无 localStorage / 无 React）
 *
 * 【为什么从 humanize.ts 拆出这 2 个常量】
 *   `risk.ts` 被 `paperAccount.ts` → `src/engine-core/index.ts` 引入 Node 自动化引擎。
 *   若直接从 `humanize.ts` 引常量，会把 React 与顶层 `localStorage` 重置代码一起拖进 Node 产物
 *   (`engine-runtime/core.mjs`)。拆成零依赖纯常量文件后，Node 与浏览器共用同一真源，互不污染。
 */

/** 资金基数默认值：模拟资金 20 万（2026-11-02：所有资金统一 20 万） */
export const DEFAULT_CAPITAL_BASE = 200_000;

/** localStorage 键（可配置；非法值一律回落默认） */
export const CAPITAL_BASE_KEY = 'ss_capital_base';
