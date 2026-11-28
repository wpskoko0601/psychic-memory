/* 风控页子组件：数字输入框 + 买卖计划表 —— 自 RiskPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useState } from 'react';
import { singleTradeShares, type BuyPlan, type RiskRules } from '../../lib/risk';
import { fmtPct, trendClass } from '../../utils/format';
import { yuan } from './riskRules';

export function NumField({
  label,
  hint,
  value,
  onChange,
  suffix
}: {
  label: string;
  hint: string;
  value: number;
  onChange: (v: number) => void;
  step: number;
  min: number;
  max: number;
  suffix: string;
}) {
  const [text, setText] = useState(String(value));
  // 外部值变化（恢复默认、规则联动等）时同步；用户正在输入的那串字符不动
  useEffect(() => {
    setText((cur) => (Number(cur) === value ? cur : String(value)));
  }, [value]);

  const commit = (s: string) => {
    setText(s);
    if (s.trim() === '') return; // 允许清空：此刻不回填，等用户继续输
    const v = Number(s);
    if (Number.isFinite(v)) onChange(v);
  };

  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span style={{ fontSize: 12, color: 'var(--text-dim)' }} title={hint}>
        {label}
      </span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
        <input
          type="text"
          inputMode="decimal"
          value={text}
          onChange={(e) => commit(e.target.value)}
          onBlur={() => {
            // 失焦时仍为空/非法 → 回退到生效值（避免留一个空框让人以为"设置没了"）
            if (text.trim() === '' || !Number.isFinite(Number(text))) setText(String(value));
          }}
          style={{
            width: 92,
            background: 'var(--bg-soft)',
            color: 'var(--text)',
            border: '1px solid var(--border-light)',
            borderRadius: 6,
            padding: '5px 8px',
            fontSize: 13,
            fontVariantNumeric: 'tabular-nums',
            fontFamily: 'inherit'
          }}
        />
        <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>{suffix}</span>
      </div>
    </label>
  );
}

/** 一张下单表（荐股名单 / 我的名单共用同一套渲染 —— 两份名单长得一样，用户不用重新学） */
export function PlanTable({
  title,
  desc,
  plans,
  tagOf,
  rules,
  emptyText,
  onOpen,
  headerExtra
}: {
  title: string;
  desc: string;
  plans: BuyPlan[];
  tagOf: (code: string) => string | undefined;
  rules: RiskRules;
  emptyText: string;
  onOpen: (code: string) => void;
  headerExtra?: React.ReactNode;
}) {
  const buyable = plans.filter((p) => p.affordable);
  const skipped = plans.filter((p) => !p.affordable);
  /* 「单笔建议股数」两个约束谁说了算的临界止损距离（2026-10-15 实测结论，留在界面上）：
   *   · 止损距离 > 总风险预算 ÷ 单只上限 → 股数由「止损距离」决定（这笔止损亏得不超预算）
   *   · 否则                              → 股数由「单只上限」决定（押注不过度）
   * 必须运行时算：用户一改「单只上限 / 总风险预算」，这个临界值就跟着变（写死即名实不符）。 */
  const criticalStopPct =
    rules.maxPerStock > 0 ? Math.round((rules.maxTotalRisk / rules.maxPerStock) * 1000) / 10 : NaN;
  return (
    <div className="panel">
      <div className="panel-title">
        <span className="bar" />
        {title}
        <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-dim)', fontWeight: 400 }}>
          {plans.length > 0 ? '共 ' + plans.length + ' 只 · 能开 ' + buyable.length + ' 只' : ''}
        </span>
        {headerExtra}
      </div>
      {plans.length === 0 ? (
        <div className="empty">
          <div className="big">◉</div>
          {emptyText}
        </div>
      ) : (
        <>
          <div className="panel-desc" style={{ marginBottom: 8 }}>
            {desc}
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ color: 'var(--text-dim)', fontSize: 12 }}>
                  <th style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>股票</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>买入价</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>止损价</th>
                  <th
                    style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}
                    title={
                      '单看这一只该买多少股（不看同批其它票）：单只上限×总资金÷现价 与 总风险预算÷每股止损亏损，取小后向下取整到 100 股。' +
                      '两个约束谁说了算：止损距离超过「总风险预算÷单只上限」时，股数由止损距离决定；否则由单只上限决定' +
                      (Number.isFinite(criticalStopPct) ? '（按你当前规则 = ' + criticalStopPct + '%）' : '') +
                      '。'
                    }
                  >
                    单笔建议股数
                  </th>
                  <th
                    style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}
                    title="按上面的「单笔建议股数」买入，打到止损价一共亏多少元（只看这一只）"
                  >
                    单笔风险额
                  </th>
                  <th
                    style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}
                    title="这批票一起买时，这只实际能开多少股：受总资金与总风险预算的累计约束，预算被前面的票用掉后可能开不出来"
                  >
                    本次可买股数
                  </th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>要花多少钱</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }} title="按「本次可买股数」算，打到止损价时亏多少">
                    亏到止损亏多少
                  </th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>占总资金</th>
                </tr>
              </thead>
              <tbody>
                {plans.map((p) => {
                  const tag = tagOf(p.code);
                  /* 单笔口径：只看这一只，不受同批其它票消耗影响（见 lib/risk.ts singleTradeShares） */
                  const single = singleTradeShares(p.price, p.stopLoss, rules);
                  const singleShares = single && single.shares > 0 ? single.shares : 0;
                  return (
                    <tr
                      key={p.code}
                      style={{
                        borderTop: '1px solid var(--border)',
                        opacity: p.affordable ? 1 : 0.45
                      }}
                    >
                      <td style={{ padding: '7px 8px' }}>
                        <b
                          style={{ cursor: 'pointer' }}
                          title="点开看这只的详细行情"
                          onClick={() => onOpen(p.code)}
                        >
                          {p.name}
                        </b>{' '}
                        <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{p.code}</span>
                        {tag ? (
                          <span className="chip" style={{ marginLeft: 6, fontSize: 12, padding: '1px 6px' }}>
                            {tag}
                          </span>
                        ) : null}
                        {!p.affordable && (
                          <div style={{ fontSize: 12, color: 'var(--warn)', marginTop: 2 }}>{p.note}</div>
                        )}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {Number.isFinite(p.price) && p.price > 0 ? p.price.toFixed(2) : ''}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--down)' }}>
                        {/* 同一张表两套口径不行：现价缺值已经留空（上一列），止损缺值也留空，
                            摆「—」等于把"没数据"画成一个值（项目口径：空值整项隐藏） */}
                        {Number.isFinite(p.stopLoss) && p.stopLoss > 0 ? p.stopLoss.toFixed(2) : ''}
                        {p.note && p.note.includes('止损价缺失') && (
                          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}> 估</span>
                        )}
                      </td>
                      {/* ── 单笔口径两列：每只有候选的票都给数（不看同批别的票） ──
                          只有"价格无效"或"按规则连 1 手都买不起"时才留空；
                          后者行内 note 已写明原因，这里不再摆 0 误导。 */}
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                        {singleShares > 0 ? singleShares : ''}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {singleShares > 0 && single ? yuan(single.riskAmount) : ''}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                        {/* 本次口径：买不起/超预算的行 —— 这一行上方已经用 note 写清原因，
                            数字格留空即可（注意与上面「单笔建议股数」区分：单笔有值、本次可能为空） */}
                        {p.affordable ? p.shares : ''}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {p.affordable ? yuan(p.amount) : ''}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {p.affordable ? yuan(p.riskAmount) : ''}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--text-dim)' }}>
                        {p.affordable ? p.riskPct.toFixed(2) + '%' : ''}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {skipped.length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-dim)', lineHeight: 1.7, marginTop: 6 }}>
              被挡下的 {skipped.length} 只：
              {skipped.map((p) => (
                <div key={p.code}>
                  · {p.name} —— {p.note}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

