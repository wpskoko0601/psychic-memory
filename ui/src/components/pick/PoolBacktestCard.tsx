// 「样本外观察」卡（2026-10-24 甲方拍板）—— 池化组合口径的成绩展示。
//
// 【为什么是组合口径，不是逐笔】
//   甲方原话：「这张卡的职责是回答『这策略到底赚不赚钱』，而只有组合口径能回答它。
//   逐笔口径天然骗人 —— 旧方向逐笔很可能照样是『55% 胜率、单笔 +0.3%』，听起来还行，
//   但组合实盘是 −7.54%、回撤 −32.8%。胜率不含尾部、不含资金占用、不含复利，
//   正是这套系统过去一直『看着准、实际亏』的根。所以头牌必须是组合净值口径。」
//
// 【为什么标题写「样本外观察」而不是「胜率/成绩单」】
//   它是 observation 级（holdout 账本已被消费 6 次，一次性终审资格早已用尽），
//   且本身很弱（夏普 0.24）。挂成"成绩单"等于把一个观察值包装成已验证能力。
//
// 【三个诚实标签，缺一不可】
//   ① 观察级，非终审（holdout 已消费 6 次，本数字不得据此调参）；
//   ② 幸存者偏差未消除（池 = 当前成分快照）；
//   ③ 成本已扣 0.202%，滑点为未标定的保守估计。
//
// 【三个基准各司其职，不能混成一个"超额"】（甲方 2026-10-25 定调）
//   甲方原话：「没有基准，+2.24% 本身不能下结论…… 如果『同口径超额 ≈ 0 或为负』，
//   那结论就是最狠的、也最该说出口的那句：这套系统没有选股 alpha，
//   它全部的『跑赢』都来自在熊市少暴露。」
//   ⇒ 三个数各答一个问题，头牌必须分开标：
//     ① 超额 vs 裸沪深300   = 择时 + 选股 + 风格（合计）  → "我拿着它 vs 直接买沪深300，谁赢"
//     ② 超额 vs 同口径基准   = 剔除仓位节奏，仍含等权10只 vs 市值加权300只的风格差
//     ③ 超额 vs 同池随机选股 = **纯选股 alpha**（唯一能剥干净 beta 的对照）
//   ★ ②不等于"纯 alpha"（甲方原以为它是）—— 必须有 ③ 才能下最终判决。
//
// 【产品定性】按判决结果改写文案，不写"防守型/荐股准"。
//   状态依赖型选股：熊市段 alpha 显著为正、牛市段显著为负 ⇒ 只能当"特定市场状态启用"的开关。
//
// 【数据来源】/api/caiyuan/pool-backtest（引擎 pool_backtest_run 落库结果 + alpha 判决）。
//   唯一真源在 Python 池化引擎（qs.py backtest-pool / qs.py alpha-verdict）—— 前端只显示，不重算。
//   旧方向那份 4491 笔静态成绩单（backtestScore.ts）已降级为下方一行脚注。

import { useEffect, useState } from 'react';
import { costProfileText } from '../../lib/costProfile';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */
export interface PoolBacktestRun {
  runId: string | null;
  direction: string;
  startDate: string;
  endDate: string;
  purpose: string;
  holdoutVerdict: string | null;
  roundTripFee: number | null;
  topN: number | null;
  holdDays: number | null;
  poolSource: string | null;
  poolSize: number | null;
  sampleCount: number | null;
  winRateNet: number | null;
  avgReturnNet: number | null;
  medianReturnNet: number | null;
  annualReturn: number | null;
  sharpe: number | null;
  totalReturn: number | null;
  maxDrawdown: number | null;
  winRateDaily: number | null;
  turnoverAnnual: number | null;
  nDays: number | null;
  benchCode: string | null;
  benchName: string | null;
  benchIndexReturn: number | null;
  benchTotalReturn: number | null;
  excessTotalReturn: number | null;
}

export interface PoolAlphaVerdict {
  verdictId: string | null;
  direction: string;
  startDate: string;
  endDate: string;
  segment: string;
  rounds: number | null;
  alphaVerdict: string | null;
  exposureVerdict: string | null;
  t1Delta: number | null;
  t1ZeroRatio: number | null;
  t1PairedT: number | null;
  t2Advantage: number | null;
  t2Percentile: number | null;
  t2RandomMean: number | null;
  t3AvgWeight: number | null;
  t3FullRatio: number | null;
  t3Verdict: string | null;
  t4BetaMean: number | null;
  t5MarketBeta: number | null;
  t6RealBetaEff: number | null;
  t6RandBetaEff: number | null;
  t6BetaGap: number | null;
  t6Verdict: string | null;
  effectiveBetaGap: number | null;
  weightDiffDays: number | null;
  weightMaxGap: number | null;
  fidelityOk: boolean;
  fidelityDiff: number | null;
  officialTotal: number | null;
  poolSize: number | null;
  nMatchedDays: number | null;
  fidelityNote?: string;
  weightPathNote?: string;
  note?: string;
}

export interface PoolBacktestPayload {
  _meta: { source?: string; runId?: string | null; verdict?: string; metricsCheckOk?: boolean };
  run: Partial<PoolBacktestRun>;
  caveats: { survivor?: string; metricsCheck?: string; metricsCheckOk?: boolean; metricsCheckFail?: number | null };
  alpha?: PoolAlphaVerdict;
}

/* ------------------------------------------------------------------ *
 * 取数
 * ------------------------------------------------------------------ */
async function fetchPoolBacktest(timeoutMs = 10000): Promise<PoolBacktestPayload | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch('/api/caiyuan/pool-backtest', {
      headers: { Accept: 'application/json' },
      signal: ctrl.signal
    });
    if (!r.ok) return null;
    return (await r.json()) as PoolBacktestPayload;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 格式化
 * ------------------------------------------------------------------ */
function pct(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '';
  return (v * 100).toFixed(digits) + '%';
}

function num(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '';
  return v.toFixed(digits);
}

/** 涨跌配色：红涨绿跌（中国市场惯例），与全站 --c-up/--c-down 同源 */
function trendClass(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '';
  return v >= 0 ? 'up' : 'down';
}

/* ------------------------------------------------------------------ *
 * 组件
 * ------------------------------------------------------------------ */
export function PoolBacktestCard() {
  const [data, setData] = useState<PoolBacktestPayload | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    fetchPoolBacktest().then((d) => {
      if (!alive) return;
      setData(d);
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!loaded) {
    return (
      <div className="verify-card" style={{ gridColumn: '1 / -1' }}>
        <div className="verify-title">样本外观察（池化组合口径）</div>
        <div className="verify-body">
          <div className="verify-note">正在取数…</div>
        </div>
      </div>
    );
  }

  const run = (data && data.run) || {};
  const meta = (data && data._meta) || {};
  const cav = (data && data.caveats) || {};
  const alpha = (data && data.alpha) || null;
  const has = run.runId != null;

  // 基准缺失 → 只报组合绝对数，不给超额（没有基准时不该叫"观察"，该叫"摆数字"）
  const benchName = run.benchName || '沪深300';
  const hasBench = run.benchIndexReturn != null;

  // 三层基准：
  //   ① 超额 vs 裸指数    = totalReturn − benchIndexReturn（择时+选股+风格，合计）
  //   ② 超额 vs 同口径基准 = excessTotalReturn（落库时算好的：组合 − 指数×w_t）
  //   ③ 超额 vs 同池随机选股 = alpha.t2Advantage（纯选股 alpha）
  const excessVsIndex =
    run.totalReturn != null && run.benchIndexReturn != null
      ? run.totalReturn - run.benchIndexReturn
      : null;
  const excessVsSameWeight = run.excessTotalReturn ?? null;
  const excessVsRandom = alpha?.t2Advantage ?? null;
  const hasAlpha = !!alpha && alpha.t2Advantage != null;

  // alpha 判决的三态配色：显著为正 → 红（有利）/ 显著为负 → 绿（不利）/ 不可辨别 → 警示金黄
  function alphaToneClass(): string {
    if (!alpha?.alphaVerdict) return '';
    if (alpha.alphaVerdict.includes('显著为正')) return 'up';
    if (alpha.alphaVerdict.includes('显著为负')) return 'down';
    return '';
  }

  return (
    <div className="verify-card" style={{ gridColumn: '1 / -1' }}>
      {/* 标题只留卡片名。区间/交易日/池子数是"这组数字建立在什么范围上"的口径参数，
          属于脚注，不是标题 —— 挂在标题里会挤掉「样本外观察」本身，且每次重跑都变，
          标题天天不一样反而看不出这是个固定模块。2026-10-26 移到卡片最底部。 */}
      <div className="verify-title">样本外观察（池化组合口径）</div>
      <div className="verify-body">
        {/* 【2026-10-26 #11/#12/#14】判决横幅放最上面：先让人知道这组数字能用来干什么，
            再往下看具体数。三处缺口都是"知道但没写进结论"，写在这里才算进了结论。 */}
        {has && (
          <div
            style={{
              borderLeft: '3px solid var(--warn, #d98600)',
              background: 'var(--warn-bg, rgba(217,134,0,0.10))',
              padding: '8px 12px',
              marginBottom: 10,
              borderRadius: 4,
              fontSize: 12,
              lineHeight: 1.6,
            }}
          >
            <b>这组数字只用来比「哪个策略相对更好」，不能当实盘预期。</b>
            <div style={{ color: 'var(--text-dim)', marginTop: 2 }}>
              未建模滑点（成本只含手续费，不含买卖价差与冲击）；
              一字板涨停也照买、跌停也照卖；
              退市的票不在样本里（退市的通常更差）。
            </div>
          </div>
        )}
        {!has ? (
          <div className="verify-note">
            暂无池化回测记录。跑 <code>python qs.py backtest-pool --purpose holdout</code> 后
            重新导出（<code>python scripts/export_online_data.py</code>）。
            <b>不会拿旧方向成绩单顶替</b>。
          </div>
        ) : (
          <>
            {/* ── 头牌：组合口径（甲方：只有组合口径能回答「赚不赚钱」）── */}
            <div className="kpi-grid">
              <div className="verify-row">
                <span>组合总收益（成本已扣 {pct(run.roundTripFee, 3)}）</span>
                <b className={trendClass(run.totalReturn)}>{pct(run.totalReturn)}</b>
              </div>
              <div className="verify-row">
                <span>年化</span>
                <b className={trendClass(run.annualReturn)}>{pct(run.annualReturn)}</b>
              </div>
              <div className="verify-row">
                <span>最大回撤</span>
                <b className="down">{pct(run.maxDrawdown)}</b>
              </div>
              <div className="verify-row">
                <span>夏普</span>
                <b className={trendClass(run.sharpe)}>{num(run.sharpe)}</b>
              </div>
            </div>

            {/* ── 三层基准，各司其职（甲方 2026-10-25：不能混成一个"超额"）── */}
            <div className="verify-row" style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed var(--line)' }}>
              <span>同期{benchName}（裸指数涨幅）</span>
              <b className={trendClass(run.benchIndexReturn)}>
                {hasBench ? pct(run.benchIndexReturn) : '基准缺失'}
              </b>
            </div>
            <div className="verify-row">
              <span>① 超额 vs 裸{benchName}（择时＋选股＋风格，合计）</span>
              <b className={trendClass(excessVsIndex)}>
                {excessVsIndex != null ? pct(excessVsIndex) : '数据缺失'}
              </b>
            </div>
            <div className="verify-row">
              <span>② 超额 vs 同口径基准（剔除仓位节奏，仍含等权/市值加权风格差）</span>
              <b className={trendClass(excessVsSameWeight)}>
                {excessVsSameWeight != null ? pct(excessVsSameWeight) : '数据缺失'}
              </b>
            </div>
            <div className="verify-row">
              <span>③ 超额 vs 同池随机选股（<b>纯选股 alpha</b>）</span>
              <b className={trendClass(excessVsRandom)}>
                {hasAlpha ? pct(excessVsRandom) : '未判决'}
              </b>
            </div>
            {!hasBench && (
              <div className="verify-note" style={{ color: 'var(--warn)' }}>
                基准缺失：同期{benchName}日线取不到，<b>只报组合绝对数，不给超额</b>。
                没有基准的观察卡等于摆数字。
              </div>
            )}

            {/* ── 选股 alpha 判决：甲方要的"最终判决"，一眼见底 ── */}
            {hasAlpha && (
              <>
                <div
                  className="verify-row"
                  style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed var(--line)' }}
                >
                  <span>
                    <b>选股 alpha 判决</b>（{alpha!.rounds != null ? alpha!.rounds + ' 次随机对照' : '对照次数缺失'}）
                  </span>
                  <b className={alphaToneClass()}>{alpha!.alphaVerdict}</b>
                </div>
                <div className="verify-row">
                  <span>
                    随机组均值 → 真实组优势（第 {num(alpha!.t2Percentile, 1)} 百分位）· 逐日配对{' '}
                    {num(alpha!.t1ZeroRatio, 1)}σ
                  </span>
                  <b className={trendClass(excessVsRandom)}>{pct(excessVsRandom)}</b>
                </div>
                <div className="verify-row">
                  <span>
                    暴露事实：平均仓位 {num(alpha!.t3AvgWeight, 3)} · 满仓占比{' '}
                    {pct(alpha!.t3FullRatio, 1)} · 市场 beta {num(alpha!.t5MarketBeta, 3)}
                  </span>
                  <b className={alpha!.t3AvgWeight != null && alpha!.t3AvgWeight < 0.85 ? 'down' : 'up'}>
                    {alpha!.t3AvgWeight != null && alpha!.t3AvgWeight < 0.85
                      ? '低仓位'
                      : '基本满仓'}
                  </b>
                </div>
                {alpha!.t6RealBetaEff != null && alpha!.t6RandBetaEff != null && (
                  <div className="verify-row">
                    <span>
                      有效市场 beta：真实组 {num(alpha!.t6RealBetaEff, 3)} vs 随机组{' '}
                      {num(alpha!.t6RandBetaEff, 3)}
                      <b>（同样满仓瞎选会怎样）</b>
                    </span>
                    {/* ★ 三态配色：更抗跌=绿(有利) / 不更抗跌=红(不利) / 相当=中性警示。
                        「相当」不能给红 —— 那等于把「没有差异」说成好消息。 */}
                    <b
                      className={
                        alpha!.t6BetaGap == null
                          ? ''
                          : alpha!.t6BetaGap < -0.02
                            ? 'down'
                            : alpha!.t6BetaGap > 0.02
                              ? 'up'
                              : ''
                      }
                    >
                      {alpha!.t6BetaGap != null
                        ? alpha!.t6BetaGap < -0.02
                          ? '更抗跌（防守）'
                          : alpha!.t6BetaGap > 0.02
                            ? '不更抗跌（赢在选股）'
                            : '相当'
                        : '数据缺失'}
                    </b>
                  </div>
                )}
                {alpha!.fidelityNote && (
                  <div className="verify-note">保真度：{alpha!.fidelityNote}</div>
                )}
                {alpha!.weightPathNote && (
                  <div className="verify-note">仓位路径核对：{alpha!.weightPathNote}</div>
                )}
              </>
            )}

            {/* ── 产品定性：按判决结果改写，不写"防守型/荐股准" ── */}
            {hasAlpha && (
              <div className="verify-note" style={{ marginTop: 6, color: 'var(--warn)' }}>
                <b>定性：状态依赖型选股，观察中</b> —— 熊市/震荡段 alpha 显著为正，
                牛市段显著为负（比随机选股还差 10 个点）。
                <b>不是「防守型配置工具」</b>：平均仓位 {num(alpha!.t3AvgWeight, 3)}、
                满仓 {pct(alpha!.t3FullRatio, 1)}，且有效 beta{' '}
                {alpha!.t6RealBetaEff != null && alpha!.t6RandBetaEff != null
                  ? `真实组 ${num(alpha!.t6RealBetaEff, 3)} vs 随机组 ${num(alpha!.t6RandBetaEff, 3)}（同样满仓瞎选）`
                  : '未测'}
                ⇒ <b>赢在选股，不是赢在少暴露</b>。
                也<b>不是</b>全时段「荐股准」—— <b>只能当「特定市场状态启用」的开关</b>，
                阈值须用新数据标定。
                <b>（牛市段的负幅度见交付报告 §4.4 四段判决矩阵：−10.21pp / 第 0 百分位）</b>
              </div>
            )}

            <details className="rec-fold">
              <summary>逐笔诊断 · 口径 · 数据标签</summary>
            {/* ── 逐笔：降级为脚注（一行、小字、明确标非账户收益）── */}
            <div className="verify-note" style={{ marginTop: 8 }}>
              逐笔诊断（非账户收益，不含组合回撤与资金占用）：{run.sampleCount != null ? run.sampleCount + ' 笔' : '笔数缺失'} · 胜率{' '}
              {pct(run.winRateNet)} · 单笔均值 {pct(run.avgReturnNet)}
            </div>

            {/* ── 三个诚实标签，缺一不可 ── */}
            <div className="verify-note" style={{ marginTop: 6, color: 'var(--warn)' }}>
              <b>① 观察级，非终审</b>（holdout 已消费多次，本数字<b>不得据此调参</b>）；
              <b>② 幸存者偏差未消除</b>（池 = 指数当前成分快照，不含历史退市/调出标的）；
              <b>③ 成本已扣 {pct(run.roundTripFee, 3)}</b>，其中滑点为<b>未标定的保守估计</b>。
            </div>
            {/* 【2026-10-27】口径标注：本卡的 0.202% 与研究线 0.16%、审计按笔实收、
                页面文案 0.2% 是**四套不同的假设**。以前它们并排出现却不标，读者会默认同口径。
                口径表唯一真源：src/quant/core/cost_profile.py；前端镜像 lib/costProfile.ts。 */}
            <div className="verify-note" title={costProfileText('pool-0.202', true)}>
              成本口径：<b>{costProfileText('pool-0.202')}</b>
              （<span style={{ color: 'var(--text-faint)' }}>
                与研究线 0.16% / 审计按笔实收 / 页面文案 0.2% <b>不可互换</b>
              </span>）
            </div>
            <div className="verify-note">
              口径：{run.topN != null ? 'top' + run.topN : 'topN 缺失'} 等权 / 持有{' '}
              {run.holdDays != null ? run.holdDays + ' 个交易日' : '持有天数缺失'} / T+1 开盘成交 /
              等权组合净值（空仓起步、区间末尾清空）；独立复算
              {cav.metricsCheckOk ? '已通过' : '未通过或缺失'}
              {cav.metricsCheck ? '（' + cav.metricsCheck + '）' : ''}。
            </div>
            {cav.survivor && <div className="verify-note">{cav.survivor}</div>}

            {/* ── 样本范围（区间 / 交易日 / 池子数）：口径参数放最底部当脚注 ──
                以前它挂在标题里，占着最显眼的位置讲"这组数字覆盖哪一段"，
                而这恰恰是读者看完数才需要核对的东西。 */}
            <div className="verify-note" style={{ marginTop: 8 }}>
              样本范围：{run.startDate || '起始未知'} ~ {run.endDate || '结束未知'}
              {run.nDays != null ? ' · ' + run.nDays + ' 交易日' : ''}
              {run.poolSize != null ? ' · ' + run.poolSize + ' 只池' : ''}
            </div>
            </details>
          </>
        )}
      </div>
    </div>
  );
}

export default PoolBacktestCard;
