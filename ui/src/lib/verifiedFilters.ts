/**
 * verifiedFilters.ts —— **已验证过滤器注册表**（单一事实来源）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这个文件解决什么问题】
 *
 * 「因子台账」(`src/data/factorLedger.ts`) 与「荐股引擎」(`RecommendTab.tsx`)
 * 此前**各说各话**：
 *   · 台账页写着 `PB>8 剔除 —— 保留`（有实测支撑）
 *   · 荐股引擎里也确实写了 `if (s.pb > 8) continue`
 *   · 但**没有任何地方**记录「台账的这条判决，对应引擎里的哪一行」
 * ⇒ 后果：① 台账判「保留」，但引擎某条分支漏接，无人发现；
 *         ② 用户点开卡片看不到「这只票为什么没出现」，又变回黑箱。
 *
 * 本文件把「台账判决 → 引擎执行」连起来：
 *   · **台账页**：据 `since` 打「✅ 已接入引擎」徽章（`FactorLedgerPanel.tsx` 读本表）
 *   · **荐股页**：据 `describe()` 显示「本批已剔除 N 只（PB>8 剔除 ×N）」（`RecommendTab.tsx` 读本表）
 *   · **断言**：`audit.mjs` 守「本表每条规则的 `engine` 锚点在源码里真实存在」
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【收录纪律 —— 入口判据不是 `verdict`，别搞错】
 *
 * ⚠️ **不许用台账的 `verdict === 'pass'` 当入口**。
 *   实例：`pb` 的 `verdict` 是 **`insufficient`**（确认段样本不足），
 *   `factor` 是 `fail` —— 按 `verdict` 筛，`PB>8` 这条**永远进不来**。
 *   它能进来靠的是 `use` 字段里的**落地结论**（重放 +0.420pp > 成本 0.202%）。
 *
 * ⇒ 收录判据（三条，缺一不可）：
 *   ① 有**重放/回测实测**支撑（不是 IC 显著、不是直觉）
 *   ② 差值**超过往返成本**（`criteria.COST_ROUND_TRIP` = 0.202%）
 *   ③ 台账 `use` 字段写明「保留」或「已落地」
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【阈值纪律 —— 借来的数字必须标注】
 *
 * `pb > 8` 里的 **8** 是**沿用线上既有值**（不是本次新拍的）。
 * 回测口径（当时可知的财报 BPS）与线上口径（行情接口实时 PB）
 * **在财报披露日前后会不一致** ⇒ 报告自己写着「阈值 8 仍需单独标定」。
 * ⇒ 本轮**先把方向用上**（用现成的 8），标定另立一轮；
 *   标定完成后再回来改这里的 `threshold`，并同步更新台账 `use` 文字。
 */

import type { StockRow } from '../types';

/** 单条过滤的判决依据（全部来自台账 / 报告原文，不许自己新写数字） */
export interface VerifiedFilter {
  /** 稳定标识，用于 UI 计数与断言锚点 */
  id: string;
  /** 面向用户的短名（UI 直接显示这个，不要再另起文案） */
  label: string;
  /** 对应台账因子 id（`factorLedger.ts` 的 `id`） */
  factorId: string;
  /**
   * 判决原文（**从台账 `use` 字段照抄** —— 你自己的规矩：照抄，不重新判断）。
   * ⚠️ 断言会核对这段文字与台账 `use` 字段一致。
   */
  verdict: string;
  /** 判决日期（台账页据此打徽章） */
  since: string;
  /** 证据报告路径 */
  report: string;
  /**
   * 引擎执行点（在源码里真实存在的锚点字符串，audit 断言会核对）。
   * ⚠️ 写锚点而不是行号 —— 行号会随改动漂移，锚点是稳定的。
   */
  engine: string[];
  /**
   * 判定函数：返回 `'drop'` = 剔除；`'keep'` = 保留。
   *
   * ⚠️ **缺值一律 `'keep'`（不许误杀）**：
   *   `StockRow.pb` 缺值形态是 **`NaN`**（`api.ts` 写 `q?.pb ?? NaN`），
   *   **不是 `null`、更不是 `0`** —— 若写成 `s.pb > 8` 而不判 `Number.isFinite`，
   *   `NaN > 8` 恰好为 `false` 侥幸不误杀，但**语义上仍是错的**（见 `probe` 断言）。
   *   ⇒ 一律显式 `Number.isFinite` 前置判断，与线上既有写法保持一致。
   */
  judge: (s: StockRow) => 'drop' | 'keep';
}

/**
 * 已验证过滤器清单。
 *
 * ⚠️ **加新规则前先读文件头的「收录纪律」** —— 三条判据缺一不可。
 * ⚠️ **本表改动必须同步三处**：① 台账 `use` 文字；② 引擎锚点；③ `audit.mjs` 断言。
 */
export const VERIFIED_FILTERS: VerifiedFilter[] = [
  {
    id: 'pb_exclude_high',
    label: '估值过高（PB>8）',
    factorId: 'pb',
    // ↓ 照抄 `factorLedger.ts` 中 pb 的 `use` 字段
    verdict: 'PB>8 剔除（落地结论：重放平均差 +0.420pp，远大于往返成本 0.202%，保留）',
    since: '2026-10-11',
    report: 'reports/filter-verdict-20261011190148.md',
    engine: [
      // 荐股主路径（`buildOut` 正常分支）
      'if (Number.isFinite(s.pb) && s.pb > 8) continue;',
      // 兜底分支（`buildOut(fb, true)`）—— 与主路径同一条闸，不许放宽
      'applyVerifiedFilters'
    ],
    judge: (s) => (Number.isFinite(s.pb) && s.pb > 8 ? 'drop' : 'keep')
  }
  // 以后每个过审因子在这里排队入场：
  // ⚠️ 下一批候选（台账已登记但**尚未**满足收录纪律，别提前放进来）：
  //   · `pe`：`use` 写「未使用（亏损股 PE 为负，必须裁掉；不能单独用）」
  //     ⇒ PE<=0 那道重放只有 +0.150pp，**在成本线以内** ⇒ 不满足②
  //   · `ps` / `pcf`：`nodata`，分母缺失 ⇒ 连值都没有
];

/** 一次过滤判定的结果（带原因，供 UI 展开） */
export interface FilterDecision {
  filterId: string;
  label: string;
  verdict: string;
}

/**
 * 对单只股票跑全部已验证过滤器。
 * @returns 被剔除的过滤器清单；**空数组 = 保留**
 */
export function applyVerifiedFilters(s: StockRow): FilterDecision[] {
  const out: FilterDecision[] = [];
  for (const f of VERIFIED_FILTERS) {
    if (f.judge(s) === 'drop') {
      out.push({ filterId: f.id, label: f.label, verdict: f.verdict });
    }
  }
  return out;
}

/** 按过滤器 id 汇总剔除只数（UI 显示「PB>8 剔除 ×N」用） */
export function countByFilter(
  dropped: { code: string; by: FilterDecision[] }[]
): { label: string; count: number; verdict: string }[] {
  const m = new Map<string, { label: string; count: number; verdict: string }>();
  for (const d of dropped) {
    for (const b of d.by) {
      const cur = m.get(b.filterId);
      if (cur) cur.count++;
      else m.set(b.filterId, { label: b.label, count: 1, verdict: b.verdict });
    }
  }
  return [...m.values()];
}

/** 供 UI 显示的一句话摘要（无剔除时返回空串，UI 不渲染） */
export function summarizeDropped(dropped: { code: string; by: FilterDecision[] }[]): string {
  if (dropped.length === 0) return '';
  const parts = countByFilter(dropped).map((x) => `${x.label} ×${x.count}`);
  return `本批按已验证规则挡下 ${dropped.length} 只（${parts.join('、')}）`;
}
