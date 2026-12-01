// 导航页签的真源（原 AI 助手的「上下文快照」已在 2026-11-28 随 AI 助手一并删除）
//
// 【历史】本文件原先是 AI 助手的快照渲染器（把大盘/自选股/荐股压成文本喂模型）。
//   2026-10-09 AI 助手下线，2026-11-28 按用户要求把 AI 相关代码整体删干净，
//   只保留导航需要的 TabKey / TAB_LABELS —— App.tsx 的导航与 NavIcons 都从这里取，
//   避免「同一个页面两处写出不同名字」。

export type TabKey =
  | 'overview'
  | 'system'
  | 'market'
  | 'sector'
  | 'watch'
  | 'rotation'
  | 'multigrid'
  | 'library'
  | 'recommend'
  | 'risk'
  | 'position'
  | 'screener'
  | 'ledger'
  | 'hotmoney'
  | 'ensemble';

/** 页面标识 → 中文名。**唯一来源**：App.tsx 的导航也用它，避免两处写出不同的名字。 */
export const TAB_LABELS: Record<TabKey, string> = {
  overview: '行情总览',
  /* 任务卡 089：三条时间线（影子仓 / 研究线模拟盘 / 回测基准）合并一张总览图。
     命名用「体系总览」而不是「业绩对比」—— 它不做排名、不给结论，只把三条线摆在一起。 */
  system: '体系总览',
  market: '全市场',
  sector: '行业全景',
  watch: '自选股',
  /* 2026-12-01 相对轮动独立页签：RS(n)=板块 n 日涨幅 − 上证 n 日涨幅，
     五档名次分位强度条，5/20 日窗口切换。完全独立于行业全景。 */
  rotation: '相对轮动',
  /* 2026-12-01 吸收糖葫芦「多图 K 线窗口」：一组代码铺成 K 线网格一屏盯。
     命名「多窗盯盘」而不是「多窗口」—— 说清用途（盯），不说形态（窗）。 */
  multigrid: '多窗盯盘',
  /* 2026-10-24 合并：原「全市场」+「条件选股」合一（自选股独立保留） */
  library: '选股库',
  recommend: 'AI 荐股',
  risk: '风控',
  position: '持仓',
  screener: '条件选股',
  ledger: '因子台账',
  /* 任务卡 088：龙虎榜游资围观（只看不判）。命名刻意用「围观」而不是「游资动向」——
     避免助手把它当成一个可以据此推荐的分析页面。 */
  hotmoney: '游资围观',
  ensemble: '集成荐股'
};
