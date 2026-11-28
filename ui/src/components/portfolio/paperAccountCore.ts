/* 纸上模拟账户 · 模块级工具 —— 自 PaperAccountPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import { DEFAULT_RISK_RULES, type RiskRules } from '../../lib/risk';
import { logsFromRaw, type PaperLog } from '../../lib/paperAccount';

export const LOG_KEY = 'ss_recommend_logs';
export const LOG_BAK_KEY = 'ss_recommend_logs_bak';
export const RULES_KEY = 'ss_risk_rules';

/** 涨跌配色（A 股口径：正=红 up、负=绿 down） */
export const tone = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
export const pct = (n: number) => (Number.isFinite(n) ? (n >= 0 ? '+' : '') + n.toFixed(2) + '%' : '');
export const money = (n: number) =>
  Number.isFinite(n) ? (n >= 0 ? '+' : '') + Math.round(n).toLocaleString('zh-CN') : '';
export const price = (n: number | null | undefined) => (Number.isFinite(n as number) && (n as number) > 0 ? (n as number).toFixed(2) : '');

/** 只读荐股记录（与荐股页 `loadLogs` 同一套双存储回退：主 key 空则用备份） */
export function readLogs(): PaperLog[] {
  const read = (k: string): unknown => {
    try {
      const raw = localStorage.getItem(k);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const main = logsFromRaw(read(LOG_KEY));
  if (main.length > 0) return main;
  return logsFromRaw(read(LOG_BAK_KEY));
}

/** 读风控规则（与风控页/持仓页同一个 key；本页**只读**，绝不写回） */
export function readRules(): RiskRules {
  try {
    const raw = localStorage.getItem(RULES_KEY);
    if (!raw) return DEFAULT_RISK_RULES;
    const v = JSON.parse(raw) as Partial<RiskRules>;
    return {
      capital: Number.isFinite(v.capital) ? (v.capital as number) : DEFAULT_RISK_RULES.capital,
      maxPerStock: Number.isFinite(v.maxPerStock) ? (v.maxPerStock as number) : DEFAULT_RISK_RULES.maxPerStock,
      maxPositions: Number.isFinite(v.maxPositions) ? (v.maxPositions as number) : DEFAULT_RISK_RULES.maxPositions,
      stopLossPct: Number.isFinite(v.stopLossPct) ? (v.stopLossPct as number) : DEFAULT_RISK_RULES.stopLossPct,
      maxTotalRisk: Number.isFinite(v.maxTotalRisk) ? (v.maxTotalRisk as number) : DEFAULT_RISK_RULES.maxTotalRisk
    };
  } catch {
    return DEFAULT_RISK_RULES;
  }
}

/** 简单并发池：日K逐只拉，最多同时 6 条（避免把行情源打到限流） */
export async function pool<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (i < items.length) {
      const k = i++;
      await fn(items[k]);
    }
  });
  await Promise.all(workers);
}
