// 全局共享类型定义

export type Market = 'SH' | 'SZ' | 'BJ';

/** 单只股票实时行情（来自新浪行情快照 + 腾讯报价补充；无来源字段为 NaN） */
export interface StockRow {
  code: string;
  name: string;
  price: number;       // 最新价
  pct: number;         // 涨跌幅 %
  chg: number;         // 涨跌额
  volume: number;      // 成交量（手）
  amount: number;      // 成交额（元）
  amplitude: number;   // 振幅 %
  turnover: number;    // 换手率 %
  volumeRatio: number; // 量比（腾讯报价或K线计算，快照可能为 NaN）
  pe: number;          // 市盈率（动）
  pb: number;          // 市净率
  high: number;
  low: number;
  open: number;
  prevClose: number;
  totalMv: number;     // 总市值（元）
  floatMv: number;     // 流通市值（元）
  chg60d: number;      // 60日涨跌幅 %（K线计算）
  chgYtd: number;      // 年初至今涨跌幅 %（暂缺）
  mainInflow: number;  // 主力净流入（元，新浪资金流按日接口）
  mainInflowRatio?: number; // 主力净流入/成交额 %（资金强度，可选：资金流接口非必得）
  bid1Vol?: number;    // 买一量（手，竞价/盘口快照）
  ask1Vol?: number;    // 卖一量（手，竞价/盘口快照）
  industry: string;    // 所属行业（证监会行业大类，来自内置静态映射 industryMap.ts；非板块名）
  market: Market;
}

/** 指数行情 */
export interface IndexQuote {
  code: string;
  name: string;
  price: number;
  pct: number;
  chg: number;
  amount: number;     // 成交额（元）
  open: number;       // 今开
  high: number;       // 最高
  low: number;        // 最低
  prevClose: number;  // 昨收
  amplitude: number;  // 振幅 %
  volume: number;     // 成交量（手）
  /** 这几个数字**所属的交易日**（YYYY-MM-DD，取自报价时间戳）。
   *  盘前 / 休市 / 接口没刷新时，拿到的其实是上一交易日的收盘数 ——
   *  卡片上写的是「今开 / 最高 / 最低」，不标日期就等于把昨天的数说成今天的（2026-10-20 巡检）。
   *  取不到就留空串，界面按「不显示」处理（不摆占位符）。 */
  date?: string;
}

/** 指数当日分时（迷你图用）：价格序列 + 昨收基准 + 交易日
 *  【卡101 第2项】`date` 是数据自身所属交易日（腾讯 minute 接口的 date 字段）——
 *  休市日/盘前取到的是**最近一个交易日**的分时，卡片必须把这个日期标出来，
 *  不能让人误以为画的是今天。 */
export interface IndexMinute {
  prices: number[];
  preClose: number;
  /** YYYY-MM-DD（数据所属交易日）；取不到时为空串 */
  date: string;
}

/** K线柱 */
export interface KlineBar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number; // 手
  amount: number; // 元
}

/** 分时数据点 */
export interface MinutePoint {
  time: string; // 0930
  price: number;
  volume: number; // 手
  amount: number; // 元
}

export type KlinePeriod = 'day' | 'week' | 'month';

/** 数据来源。**2026-10-10 起只剩 live** —— 「演示/mock」模式已整体删除，
 *  行情不可用就是 error，不给假数据。 */
export type DataMode = 'live' | 'error';

/** 市场统计（涨跌家数等） */
export interface MarketStats {
  up: number;
  down: number;
  flat: number;
  limitUp: number;
  limitDown: number;
  total: number;
}

/** 行业板块统计 */
export interface IndustryStat {
  name: string;
  avgPct: number;
  upCount: number;
  totalCount: number;
}

/** 龙虎榜个股（东方财富数据中心，按交易日；金额单位元） */
export interface LhbRow {
  code: string;
  name: string;
  close: number;       // 上榜日收盘价
  pct: number;         // 上榜日涨跌幅 %
  turnover: number;    // 换手率 %
  reason: string;      // 上榜原因
  buyAmt: number;      // 龙虎榜买入额
  sellAmt: number;     // 龙虎榜卖出额
  netAmt: number;      // 龙虎榜净买额
  dealAmt: number;     // 龙虎榜成交额
  explain: string;     // 机构/游资行为说明
  d1: number | null;   // 上榜后1日涨幅 %
  d5: number | null;   // 上榜后5日涨幅 %
  d10: number | null;  // 上榜后10日涨幅 %
  freeMv: number;      // 流通市值
  amtRatio: number;    // 净买额占流通市值比 %
}
