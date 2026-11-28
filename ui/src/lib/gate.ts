/**
 * 「这套信号到底管不管用」的判定门槛 —— **事先写死、唯一真源**。
 *
 * 【为什么会有这个文件 · 2026-10-05 用户质询「如何验证这套东西管用？不能你说了算吧」】
 * 此前的处境是：用户只能看到几个汇总数字（胜率 / 平均收益），既没有逐笔凭据（看不到某笔哪天买、
 * 什么价、哪天卖），也没有事先约定的判定线 —— 于是「管不管用」实际上由我在事后解释，
 * 即谁掌握解释权谁说了算。三条纪律：
 *   ① 判据必须在样本攒够**之前**写死，到点自动出结论；不允许事后调整阈值、不允许人工覆盖结论；
 *   ② 只看**超额**（扣费后净收益 − 同期上证），不看胜率 —— 胜率只数对错次数，
 *      跑不赢大盘时「高胜率」照样是白忙（还多付手续费）；
 *   ③ 样本不够时明确说「还在攒」，**不许给倾向性结论**（不许拿 5 笔说"初步有效"）。
 *
 * ⚠️ 阈值与规则原文只在本文件出现一次，别处一律 import（与 flags.ts / recSettle.ts 同规矩）。
 * 审计守卫：audit C20。
 */

/** 判定所需的最小已结算样本数。改这里 = 改「多久能出结论」。
 *  30 笔的来历：一天最多 5 只、持 5 个交易日，约 6 周；再少则分不清运气与本事。 */
export const GATE_MIN_SAMPLES = 30;

/** 判定规则原文（必须原样显示给用户 —— 让人知道自己是按什么标准被评判的）。 */
export const GATE_RULE_TEXT =
  '攒够 ' + GATE_MIN_SAMPLES + ' 笔已结算样本后，平均超额 > 0 判定为「有效」；≤ 0 判定为「无效」。';

export type GateState = 'collecting' | 'pass' | 'fail' | 'nodata';

export interface GateResult {
  state: GateState;
  /** 已结算样本数 */
  n: number;
  /** 需要多少笔 */
  need: number;
  /** 还差多少笔 */
  left: number;
  /** 已结算平均超额 %（不够样本时也返回，仅作参考） */
  avgExcess: number;
  /** 给用户看的一句话（人话，无术语） */
  text: string;
}

export function gateOf(settledCount: number, avgExcess: number): GateResult {
  const n = Number.isFinite(settledCount) && settledCount > 0 ? Math.floor(settledCount) : 0;
  const need = GATE_MIN_SAMPLES;
  const left = Math.max(0, need - n);
  if (n < need) {
    return {
      state: 'collecting',
      n,
      need,
      left,
      avgExcess,
      text: '判定进度 ' + n + '/' + need + ' 笔 · 还差 ' + left + ' 笔'
    };
  }
  if (!Number.isFinite(avgExcess)) {
    return {
      state: 'nodata',
      n,
      need,
      left: 0,
      avgExcess,
      text: '样本已够（' + n + ' 笔），但超额算不出来（指数数据缺失），不给结论'
    };
  }
  const v = (avgExcess > 0 ? '+' : '') + avgExcess.toFixed(2) + '%';
  return {
    state: avgExcess > 0 ? 'pass' : 'fail',
    n,
    need,
    left: 0,
    avgExcess,
    text:
      avgExcess > 0
        ? '判定：有效（' + n + ' 笔平均超额 ' + v + '）'
        : '判定：无效（' + n + ' 笔平均超额 ' + v + '）—— 按事先写死的规则，这套信号不成立'
  };
}
