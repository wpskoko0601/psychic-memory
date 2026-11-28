// AI 助手「看得见什么」—— 把应用此刻的真实状态压成一段文本，随每次提问一起喂给模型
//
// 【为什么每问一次就现算一次】行情每秒在变。把一次快照缓存下来复用，模型就会拿
//   半小时前的价格回答"现在多少钱" —— 这比不回答更糟。所以是"问一次、算一次"。
//
// 【为什么要压成文本而不是让模型自己调工具取】快照覆盖的是"每个问题都可能用到"的
//   底数（大盘、自选股现状、当前页面）。让模型为了知道"我的自选股有哪些"而先调一次
//   工具，既慢又容易漏。工具留给"需要才取"的细节（K线、排行榜、行业）。
//
// 【体积控制】自选股最多列 60 只、行业最多列 8 个方向。链接是公开的，用户可能加几百只，
//   不设上限会让每次提问都烧掉大量 token。
import type { IndustryStat, MarketStats } from '../types';
import type { PickRow } from '../context';

export type TabKey =
  | 'overview'
  | 'system'
  | 'market'
  | 'sector'
  | 'watch'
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

export const TAB_KEYS = Object.keys(TAB_LABELS) as TabKey[];

/** 自选股一行（已带上此刻行情） */
export interface SnapshotWatch {
  code: string;
  name: string;
  price: number;
  pct: number;
}

export interface AssistantSnapshot {
  /** 当前时间（含星期），让模型知道"今天"是什么时候、是不是交易日 */
  now: string;
  /** 用户此刻正在看的页面 */
  tab: TabKey;
  /** 行情数据源状态：live=实时，mock=演示数据（必须告诉模型，否则它会拿假数据当真话说） */
  marketStatus: string;
  updatedAt: string;
  indices: { name: string; price: number; pct: number }[];
  stats: MarketStats | null;
  industries: IndustryStat[];
  watchlist: SnapshotWatch[];
  /** 今日荐股名单（内存态，可能为空） */
  picks: PickRow[];
  riskCodes: string[];
  /** 用户正打开的个股（若有），格式 "名称(代码)" */
  openStock?: string;
  /** 行情里未匹配到报价的自选股代码（提醒模型这些查不到） */
  missingWatch?: string[];
}

const MAX_WATCH = 60;
const MAX_IND = 8;

function pct(v: number): string {
  const s = v >= 0 ? '+' : '';
  return s + v.toFixed(2) + '%';
}

/** 数字保留 n 位，非有限数一律给 "—"（避免把 NaN 当 0 讲给模型） */
function num(v: number | undefined | null, n = 2): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(n) : '—';
}

/** 成交额/市值：元 → 亿 */
export function toYi(v: number | undefined | null): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '—';
  return (v / 1e8).toFixed(2) + '亿';
}

/**
 * 把快照渲染成给模型看的文本。
 * 字段名用中文、每行一个主题 —— 模型对结构化中文的抓取最稳。
 */
export function renderSnapshot(s: AssistantSnapshot): string {
  const L: string[] = [];
  L.push('【此刻的应用状态】（回答里凡是引用数字，只能引用这里或工具返回的数字）');
  L.push('时间：' + s.now + '；用户正在看：' + TAB_LABELS[s.tab] + '；行情源：' + s.marketStatus + '（更新于 ' + s.updatedAt + '）');

  if (s.indices.length) {
    L.push(
      '大盘：' +
        s.indices.map((i) => i.name + ' ' + num(i.price) + ' ' + pct(i.pct)).join(' ｜ ')
    );
  } else {
    L.push('大盘：暂未取到指数数据');
  }

  if (s.stats) {
    L.push(
      '涨跌家数：上涨 ' + s.stats.up + ' / 下跌 ' + s.stats.down + ' / 平 ' + s.stats.flat +
        '；涨停 ' + s.stats.limitUp + ' / 跌停 ' + s.stats.limitDown + '（共 ' + s.stats.total + ' 只）'
    );
  }

  if (s.industries.length) {
    const up = s.industries
      .slice()
      .sort((a, b) => b.avgPct - a.avgPct)
      .slice(0, MAX_IND)
      .map((i) => i.name + ' ' + pct(i.avgPct))
      .join('、');
    const down = s.industries
      .slice()
      .sort((a, b) => a.avgPct - b.avgPct)
      .slice(0, MAX_IND)
      .map((i) => i.name + ' ' + pct(i.avgPct))
      .join('、');
    L.push('行业最强：' + up);
    L.push('行业最弱：' + down);
  }

  if (s.watchlist.length) {
    const shown = s.watchlist.slice(0, MAX_WATCH);
    L.push(
      '自选股（' + s.watchlist.length + ' 只' + (s.watchlist.length > MAX_WATCH ? '，仅列前 ' + MAX_WATCH : '') + '）：' +
        shown.map((w) => w.name + '(' + w.code + ') ' + num(w.price) + ' ' + pct(w.pct)).join(' ｜ ')
    );
  } else {
    L.push('自选股：空');
  }
  if (s.missingWatch && s.missingWatch.length) {
    L.push('（这些自选股本次没取到行情，不知道价格：' + s.missingWatch.join('、') + '，不许编价）');
  }

  if (s.picks.length) {
    L.push(
      '今日荐股名单（' + s.picks.length + ' 只，系统算的，不是你的判断）：' +
        s.picks
          .map((p) => p.name + '(' + p.code + ') 参考买入 ' + num(p.price) + ' 止损 ' + num(p.stopLoss) + ' 理由「' + p.tag + '」')
          .join(' ｜ ')
    );
  } else {
    L.push('今日荐股名单：还没跑（用户没打开荐股页，或跑了还没出结果）');
  }

  L.push(s.riskCodes.length ? '风控名单：' + s.riskCodes.join('、') : '风控名单：空');
  if (s.openStock) L.push('用户正打开着个股详情：' + s.openStock);

  return L.join('\n');
}
