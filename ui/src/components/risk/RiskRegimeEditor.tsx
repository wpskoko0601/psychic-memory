/* 风控页：档位条 + 规则调整编辑器 —— 自 RiskPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import type { Dispatch, SetStateAction } from 'react';
import {
  REGIME_CN,
  REGIME_ICON,
  budgetAdjustNote,
  regimeSummary,
  confirmBadge,
  type RegimeOverride
} from '../../lib/regimeConfig';
import { useRegime } from '../../lib/useRegime';
import { setCapitalBase, capitalBaseText, DEFAULT_CAPITAL_BASE } from '../../lib/humanize';
import { DEFAULT_RISK_RULES, type RiskRules } from '../../lib/risk';
import { OVERRIDE_KEY, saveRules } from './riskRules';
import { NumField } from './PlanTable';

type RegimeInfo = ReturnType<typeof useRegime>;

export function RiskRegimeEditor({
  regimeInfo, regime, budget, overrideKeys, followRegime, update, warnings,
  rules, setOverride, setRules
}: {
  regimeInfo: RegimeInfo;
  regime: RegimeInfo['effective'];
  budget: RegimeInfo['budget'];
  overrideKeys: string[];
  followRegime: () => void;
  update: (patch: Partial<RiskRules>) => void;
  warnings: string[];
  rules: RiskRules;
  setOverride: Dispatch<SetStateAction<RegimeOverride | null>>;
  setRules: Dispatch<SetStateAction<RiskRules>>;
}) {
  return (
    <>
        {/* ── 档位（2026-10-12 加）：市场档位 → 下面三个参数自动取值 ── */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            padding: '8px 12px',
            marginBottom: 10,
            background: 'var(--bg-soft)',
            border: '1px solid var(--border-light)',
            borderRadius: 8
          }}
        >
          <span
            className="chip"
            style={{ fontSize: 12, padding: '3px 11px' }}
            title={'按全市场上涨占比判档（与荐股页同一套判定与防抖记忆）'}
          >
            {/* ⚠️ 行情样本不足时**不许报档位** —— 那时档位是"样本不足兜底"的 warm，
                不是判定结果（与 2026-10-12 锚点 bug 同一类：显示没有依据的档位）。 */}
            {regimeInfo.ready ? (
              <>
                {REGIME_ICON[regime]} {REGIME_CN[regime]}
                <span style={{ color: 'var(--text-dim)' }}> · 上涨占比 {regimeInfo.upRatio.toFixed(1)}%</span>
              </>
            ) : (
              <>档位待判定 · 行情样本不足</>
            )}
          </span>
          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            {regimeInfo.ready
              ? `三个参数按本档位自动取值 · ${regimeSummary(regimeInfo)}${
                  budgetAdjustNote(regimeInfo) ? '，' + budgetAdjustNote(regimeInfo) : ''
                }`
              : '行情到齐后才开始按档位取值'}
          </span>
          {regimeInfo.confirming && (
            /* ⚠️ 防抖中间态**必须写清三件事**（2026-10-12 甲方实抓）：
             *   ① 今日按占比**应为**哪一档（否则用户以为档位判错了）
             *   ② 还差几天（不给天数 ⇒ 用户不知道要等多久）
             *   ③ 未满之前**暂按**哪一档取值（否则下面三个参数"看着像错的"）
             * 这一支不许简写成「当前 XX」—— 那是"还没生效"被说成了"已生效"。
             * ⚠️ 2026-10-13：**「生效档 + 降级确认中（第N天/需M天）」这句由 `confirmBadge()`
             *   统一产出**（荐股页的档位条用同一个函数）—— 两页拼法不同就又成"两页打架"。 */
            <span className="chip chip-warn" style={{ fontSize: 12, padding: '2px 9px' }}>
              <b>{confirmBadge(regimeInfo)}</b>
              {' '}今日按占比应为 {REGIME_ICON[regimeInfo.theoretical]} {REGIME_CN[regimeInfo.theoretical]}
              （{Math.round(regimeInfo.theoryBudget.maxTotalRisk * 1000) / 10}%）· 防抖需连续{' '}
              {regimeInfo.daysNeeded} 天，现在第 {regimeInfo.pendingDays} 天 ⇒{' '}
              <b>未满之前仍按 {REGIME_CN[regime]}（{Math.round(budget.maxTotalRisk * 1000) / 10}%）取值</b>
            </span>
          )}
          {overrideKeys.length > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span className="chip" style={{ fontSize: 12, padding: '2px 9px', background: '#5b3a00' }}>
                已手动改过 {overrideKeys.length} 项
              </span>
              <button className="btn btn-sm" onClick={followRegime} title="放弃手动值，三个参数回到当前档位的默认">
                跟随档位
              </button>
            </span>
          )}
        </div>

        {/* ── 规则调整 ── */}
        <div className="risk-params" style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <NumField
            label="总资金"
            hint="你打算投入股市的总钱数"
            value={rules.capital}
            onChange={(v) => update({ capital: v })}
            step={10000}
            min={10000}
            max={100000000}
            suffix="元"
          />
          <NumField
            label={'单只上限' + (overrideKeys.includes('maxPerStock') ? '（已手动覆盖）' : '')}
            hint={
              '一只票最多占多少仓位。设太大 → 一只票出事就伤筋动骨。' +
              '本项跟随市场档位自动取值（' + REGIME_CN[regime] + ' = ' + Math.round(budget.maxPerStock * 100) + '%）；你一改就记为该档位下的手动值。'
            }
            value={Math.round(rules.maxPerStock * 100)}
            onChange={(v) => update({ maxPerStock: v / 100 })}
            step={1}
            min={1}
            max={100}
            suffix="% 总资金"
          />
          <NumField
            label={'最多持有' + (overrideKeys.includes('maxPositions') ? '（已手动覆盖）' : '')}
            hint={
              '同时最多拿几只。注意：真正卡住只数的往往是下面的「总风险预算」，不是这个数。' +
              '本项跟随市场档位自动取值（' + REGIME_CN[regime] + ' = ' + budget.maxPositions + ' 只）。'
            }
            value={rules.maxPositions}
            onChange={(v) => update({ maxPositions: Math.round(v) })}
            step={1}
            min={1}
            max={50}
            suffix="只"
          />
          <NumField
            label="单笔止损"
            hint="买入价往下多少就走人。数字越小 → 越容易被正常波动扫出去。本项不跟随档位 —— 止损幅度是你的风险偏好，不该由市场替你决定"
            value={Math.round(rules.stopLossPct * 100)}
            onChange={(v) => update({ stopLossPct: v / 100 })}
            step={1}
            min={1}
            max={30}
            suffix="%"
          />
          <NumField
            label={'总风险预算' + (overrideKeys.includes('maxTotalRisk') ? '（已手动覆盖）' : '')}
            hint={
              '全部持仓同时打止损，最多亏总资金的百分之几。这是保命线，它会先于「最多持有」生效。' +
              '本项跟随市场档位自动取值（' + REGIME_CN[regime] + ' = ' + Math.round(budget.maxTotalRisk * 100) + '%）：市场越热收得越紧。'
            }
            value={Math.round(rules.maxTotalRisk * 100)}
            onChange={(v) => update({ maxTotalRisk: v / 100 })}
            step={1}
            min={1}
            max={50}
            suffix="% 总资金"
          />
          <button
            className="btn btn-sm"
            onClick={() => {
              setOverride(null);
              try { localStorage.removeItem(OVERRIDE_KEY); } catch { /* 静默 */ }
              const b = budget;
              const cap = setCapitalBase(DEFAULT_CAPITAL_BASE);
              const next = {
                ...rules,
                capital: cap,
                stopLossPct: DEFAULT_RISK_RULES.stopLossPct,
                maxPerStock: b.maxPerStock,
                maxPositions: b.maxPositions,
                maxTotalRisk: b.maxTotalRisk
              };
              setRules(next);
              saveRules(next);
            }}
            title={
              '恢复默认（模拟资金 ' + capitalBaseText(DEFAULT_CAPITAL_BASE) + ' / 止损 8%），并把三个档位参数重置为当前档位的值（' +
              REGIME_CN[regime] + '：单只 ' + Math.round(budget.maxPerStock * 100) + '% / 最多 ' +
              budget.maxPositions + ' 只 / 总风险 ' + Math.round(budget.maxTotalRisk * 100) + '%）'
            }
          >
            恢复默认
          </button>
        </div>

        {/* 规则不合理时的提示（auditRules 出）——不是阻止，是让用户知道后果 */}
        {warnings.length > 0 && (
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--warn)', lineHeight: 1.7 }}>
            {warnings.map((w, i) => (
              <div key={i}>· {w}</div>
            ))}
          </div>
        )}
    </>
  );
}
