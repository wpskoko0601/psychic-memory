/* 风控规则持久化 + 数字展示小工具 —— 自 RiskPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import type { RiskRules } from '../../lib/risk';
import { DEFAULT_RISK_RULES } from '../../lib/risk';
import { capitalBase } from '../../lib/humanize';

export const RULES_KEY = 'ss_risk_rules';
/** 手动覆盖档位默认值的痕迹（键 `ss_regime_override`） */
export const OVERRIDE_KEY = 'ss_regime_override';

/** 读规则：坏数据一律回落到默认（风控参数被污染比没有风控更危险） */
export function loadRules(): RiskRules {
  try {
    const raw = localStorage.getItem(RULES_KEY);
    if (!raw) return { ...DEFAULT_RISK_RULES, capital: capitalBase() };
    const v = JSON.parse(raw) as Partial<RiskRules>;
    const num = (x: unknown, fb: number) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : fb);
    return {
      /* 【卡111 P0-1】本金只认 `ss_capital_base`（capitalBase()）——
       *   `ss_risk_rules.capital` 是旧版本的镜像字段，读它就会出现「风控页 20 万 / 结论卡 30 万」。 */
      capital: capitalBase(),
      maxPerStock: num(v.maxPerStock, DEFAULT_RISK_RULES.maxPerStock),
      maxPositions: Math.max(1, Math.round(num(v.maxPositions, DEFAULT_RISK_RULES.maxPositions))),
      stopLossPct: num(v.stopLossPct, DEFAULT_RISK_RULES.stopLossPct),
      maxTotalRisk: num(v.maxTotalRisk, DEFAULT_RISK_RULES.maxTotalRisk)
    };
  } catch {
    return { ...DEFAULT_RISK_RULES, capital: capitalBase() };
  }
}
export function saveRules(r: RiskRules) {
  try {
    localStorage.setItem(RULES_KEY, JSON.stringify(r));
  } catch {
    /* 隐私模式下静默 */
  }
}

export const yuan = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString('zh-CN') : '');
export const wan = (n: number) => (Number.isFinite(n) ? (n / 10000).toFixed(1) + ' 万' : '');

/** 一个可调的百分比/数字输入（改完立刻重算，不用点"保存"）。
 *
 *  【为什么用字符串草稿而不是受控 type="number"】（2026-10-05 用户实抓：手机上数字删不干净）
 *  受控 number 输入把 value 直接写成数字：用户清空输入框时 e.target.value === ''，
 *  而 Number('') === 0 且 isFinite(0) 为真 → 状态被写回 0 → 输入框立刻又显示 "0"。
 *  手机上没有全选删除，只能一个个退格，于是**最后一个数字怎么按都删不掉**。
 *  改为本地字符串草稿：允许空串存在，只在解析得出数字时才回填，失焦时若仍为空则回退原值。
 *  另：type="text" + inputMode="decimal" 在手机上弹数字键盘，但删除不再受浏览器数字框规则干扰。 */
