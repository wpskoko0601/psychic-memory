/**
 * callAuction.ts —— **竞价情绪快照 · 开盘档位预判**（2026-10-15 任务卡）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这个文件做什么】
 *
 * 集合竞价 9:25 落地后，全市场每只票的 `open` / `prevClose` / `amount` / `pct`
 * 都已就位（来自现有行情通道 `fetchMarketList`，本文件**不新开抓取**）。
 * 从这里拼出一张「竞价快照」：
 *   ① 高开 / 低开 / 平开家数（全市场）
 *   ② 竞价成交额（各票 `amount` 求和）+ 相对近 5 日同时点放量倍数
 *   ③ 竞价封板家数（涨停 / 跌停分开计，板块阈值主板 10% / 创业板 20%）
 *   ④ 由「高开占比」喂进现有四档阈值链 `regimeOfUpRatio` → **开盘档位预判**
 *
 * ⚠️ **不新造体系**：开盘档位预判直接复用 `regimeConfig.regimeOfUpRatio`，
 *   阈值链与 `recommend.ts:sentimentOf` 逐字一致（见 regimeConfig.ts 头部约定）。
 * ⚠️ **不动荐股引擎、不动风控参数**：本文件只读行情、只算展示数，零副作用。
 * ⚠️ **拉不到的如实缺省**：竞价额在 9:25~9:30 窗口外不是纯竞价额、
 *   历史基线不足 5 日时，对应字段返回 NaN，由 UI 标注「样本不足 / 非竞价窗口」。
 * ═══════════════════════════════════════════════════════════════════════
 */

import type { Regime } from './regimeConfig';
import { regimeOfUpRatio } from './regimeConfig';

/** 计算所需的最小行情字段（结构等价于 `StockRow` 的子集，便于解耦与单测） */
export interface AuctionQuote {
  code: string;
  /** 涨跌幅 %（= (price - prevClose) / prevClose * 100） */
  pct: number;
  /** 开盘价 */
  open: number;
  /** 昨收 */
  prevClose: number;
  /** 当日成交额（元）；竞价窗口内即竞价额 */
  amount: number;
}

/** 平开判定阈值：|涨跌幅| 小于此值视为平开（A 股最小 tick 0.01 元，平开通常精确相等） */
const FLAT_PCT_EPS = 0.05;

/** 板块涨跌停阈值：创业板(300/301) 20%，其余（主板）10%。ST 已移除故无 5%。 */
export function limitPctOf(code: string): number {
  const n = String(code).replace(/\D/g, '');
  return /^30/.test(n) ? 20 : 10;
}

/** 竞价封板（涨停）判定：pct 达到板块上限（留 0.25% 容差吸收四舍五入） */
export function isLimitUp(q: AuctionQuote): boolean {
  return Number.isFinite(q.pct) && q.pct >= limitPctOf(q.code) - 0.25;
}
/** 竞价封板（跌停）判定 */
export function isLimitDown(q: AuctionQuote): boolean {
  return Number.isFinite(q.pct) && q.pct <= -limitPctOf(q.code) + 0.25;
}

/** 单只票的「开」分类 */
export type OpenSide = 'up' | 'down' | 'flat' | 'na';

export function openSideOf(q: AuctionQuote): OpenSide {
  if (!Number.isFinite(q.pct)) return 'na';
  if (Math.abs(q.pct) < FLAT_PCT_EPS) return 'flat';
  return q.pct > 0 ? 'up' : 'down';
}

/** 一张竞价快照的原始计数（不含档位预判与放量倍数） */
export interface AuctionCounts {
  /** 高开家数 */
  upCount: number;
  /** 低开家数 */
  downCount: number;
  /** 平开家数 */
  flatCount: number;
  /** 有效样本（高+低+平，剔除无报价票） */
  totalCount: number;
  /** 涨停竞价封板家数 */
  limitUpCount: number;
  /** 跌停竞价封板家数 */
  limitDownCount: number;
  /** 竞价成交额（元，全市场求和）；无成交额票求和后仍为 0 ⇒ NaN 表示未取到 */
  callAmount: number;
  /** 高开占比 %（= 高开 / 有效样本 * 100）；样本不足 NaN */
  upRatio: number;
}

/**
 * 从全市场行情算原始计数。**纯函数**，不读存储、不取时间。
 * 对 `amount` 为 NaN 的票：不计入竞价额（累加跳过），但仍计入开分类别与家数
 * （开分类别只看 `pct`，与 `amount` 是否取到无关）。
 */
export function computeAuctionCounts(stocks: readonly AuctionQuote[]): AuctionCounts {
  let upCount = 0;
  let downCount = 0;
  let flatCount = 0;
  let limitUpCount = 0;
  let limitDownCount = 0;
  let callAmount = 0;
  let amountSeen = false;

  for (const q of stocks) {
    const side = openSideOf(q);
    if (side === 'up') upCount++;
    else if (side === 'down') downCount++;
    else if (side === 'flat') flatCount++;
    // 'na'（无 pct）不计入任何开分类别，也不计入 totalCount

    if (isLimitUp(q)) limitUpCount++;
    if (isLimitDown(q)) limitDownCount++;

    if (Number.isFinite(q.amount) && q.amount > 0) {
      callAmount += q.amount;
      amountSeen = true;
    }
  }

  const totalCount = upCount + downCount + flatCount;
  const upRatio = totalCount > 0 ? (upCount / totalCount) * 100 : NaN;
  return {
    upCount,
    downCount,
    flatCount,
    totalCount,
    limitUpCount,
    limitDownCount,
    callAmount: amountSeen ? callAmount : NaN,
    upRatio
  };
}

/** 一张完整竞价快照（落库单元） */
export interface CallAuctionSnapshot extends AuctionCounts {
  /** CST 日期 YYYY-MM-DD */
  date: string;
  /** 抓取时刻 epoch ms */
  capturedAt: number;
  /** 开盘档位预判（复用 regimeOfUpRatio） */
  regime: Regime;
  /** 近 5 日竞价额放量倍数；基线不足时 NaN（如实缺省） */
  callAmountRatio: number;
  /** 放量倍数基线用了几个历史交易日（0 = 缺省） */
  ratioBaseDays: number;
  /** 来源：auto（页面打开即算，卡103 P1 起退役）/ manual（页面手动刷新）/ engine（本机引擎 09:26 抓）
   *  —— 加 'engine' 是为了让卡面能说清"这张是谁抓的"：引擎抓的关页面也在，页面抓的关页面就不在了。 */
  source: 'auto' | 'manual' | 'engine';
  /** 是否抓在纯竞价窗口（09:25~09:30:10）：否则 `amount` 含连续竞价成交，UI 须标注 */
  pureAuction: boolean;
}

/**
 * 组装完整快照：把原始计数 + 档位预判 + 放量倍数合到一起。
 * @param counts     `computeAuctionCounts` 结果
 * @param date       CST 日期
 * @param capturedAt 抓取时刻
 * @param historyAmounts 历史竞价额（按日期升序，不含今日）；用于算放量倍数
 * @param source     来源
 */
export function buildSnapshot(
  counts: AuctionCounts,
  date: string,
  capturedAt: number,
  historyAmounts: readonly number[],
  source: 'auto' | 'manual' | 'engine'
): CallAuctionSnapshot {
  const regime: Regime = regimeOfUpRatio(counts.upRatio);

  // 放量倍数：今日竞价额 / 近 5 日历史均值；基线取最近最多 5 个交易日
  const base = historyAmounts.slice(-5);
  let callAmountRatio = NaN;
  let ratioBaseDays = 0;
  if (base.length > 0 && Number.isFinite(counts.callAmount) && counts.callAmount > 0) {
    const avg = base.reduce((a, b) => a + b, 0) / base.length;
    if (avg > 0) {
      callAmountRatio = counts.callAmount / avg;
      ratioBaseDays = base.length;
    }
  }

  // 纯竞价窗口：09:25:00 ~ 09:30:10（CST）。窗口外抓到的 amount 含连续竞价成交。
  const t = new Date(capturedAt);
  const secOfDay = t.getHours() * 3600 + t.getMinutes() * 60 + t.getSeconds();
  const pureAuction = secOfDay >= 9 * 3600 + 25 * 60 && secOfDay <= 9 * 3600 + 30 * 60 + 10;

  return {
    ...counts,
    date,
    capturedAt,
    regime,
    callAmountRatio,
    ratioBaseDays,
    source,
    pureAuction
  };
}
