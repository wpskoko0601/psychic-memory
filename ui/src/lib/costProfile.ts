// lib/costProfile.ts —— 前端侧的成本口径表（2026-10-27 立）
//
// 【为什么前端也要有一份】
//   同一个「收益」在这个项目里有四套成本假设，各说各的：
//     research-0.16  研究线双边 0.16%   （Python 侧 alpha_* / factor_screening 默认值）
//     pool-0.202     池化回测 0.202%    （pool_backtest_run.round_trip_fee，库里落的值）
//     audit-per-trade 按笔实收          （佣金 max(万三,5元) + 卖出印花税 0.05%）
//     ui-label-0.2   页面文案 0.2%      （口语表述，不参与计算）
//   页面把「+14.49% 超额」和「−0.118% / 5 天」并排摆，读者默认同一口径，
//   而实际成本假设相差约 26% —— 这不是算法 bug，是**口径没标**的沟通 bug。
//
// 【唯一真源在 Python】src/quant/core/cost_profile.py。本文件是它的前端镜像，
//   audit 的 B45 会比对两边的数字是否一致（改一边忘另一边 ⇒ 红）。
//   ⚠️ 本文件只做"标注"，**不参与任何计算**：真正算收益的地方仍用 recSettle.ts 的
//   ROUND_TRIP_COST（= 0.202，与 pool-0.202 同值，来源是分项相加而不是抄常数）。

export type CostProfileKey = 'research-0.16' | 'pool-0.202' | 'audit-per-trade' | 'ui-label-0.2';

export interface CostProfile {
  key: CostProfileKey;
  label: string;
  /** 往返费率；「按笔实收」那条没有单一费率，故为 null */
  roundTrip: number | null;
  source: string;
  note: string;
}

export const COST_PROFILES: Record<CostProfileKey, CostProfile> = {
  'research-0.16': {
    key: 'research-0.16',
    label: '研究线双边 0.16%',
    roundTrip: 0.0016,
    source: 'config「信号.回测双边费率」默认值',
    note: '含粗估滑点；不是按笔最低佣金模型，小资金单笔会被低估。'
  },
  'pool-0.202': {
    key: 'pool-0.202',
    label: '池化回测往返 0.202%',
    roundTrip: 0.00202,
    source: 'pool_backtest_run.round_trip_fee（随 /api/caiyuan/pool-backtest 下发）',
    note: '池化回测与 alpha 判决（t1~t6）用它；滑点为未标定的保守估计。'
  },
  'audit-per-trade': {
    key: 'audit-per-trade',
    label: '审计/模拟按笔实收',
    roundTrip: null,
    source: 'audit_replay：佣金 max(成交额×0.0003, 5) + 卖出印花税 0.0005',
    note: '账本里写的是实收 fee，重放照抄；与任何"费率"都不可互换。'
  },
  'ui-label-0.2': {
    key: 'ui-label-0.2',
    label: '页面文案 0.2%',
    roundTrip: 0.002,
    source: '风控页 / 影子仓说明的口语值（四舍五入）',
    note: '只用于文案，不参与计算。'
  }
};

/** 取口径；未知 key 返回 undefined（调用方自己决定要不要兜底文字，别静默当成某个默认口径） */
export function costProfile(key: string): CostProfile | undefined {
  return COST_PROFILES[key as CostProfileKey];
}

/** 一句可直接印在页面角标上的话，如「池化回测往返 0.202% · 与其它口径不可互换」 */
export function costProfileText(key: CostProfileKey, withNote = false): string {
  const p = COST_PROFILES[key];
  if (!p) return '';
  const pct = p.roundTrip == null ? '按笔实收' : (p.roundTrip * 100).toFixed(3) + '%';
  return p.label + '（' + pct + '）' + (withNote ? ' · ' + p.note : '');
}
