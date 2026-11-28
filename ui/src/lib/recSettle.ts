/**
 * 荐股事后对账 —— 全项目唯一口径。
 *
 * 【为什么要有这个文件 · 2026-10-01 用户质询「如何做才能更完美更准确」】
 * 此前的对账（RecommendTab 里的 logStats）有三个毛病，导致「正确率」这个数字不可信：
 *   ① 用**此刻实时价**结算 → 盘中一直跳，同一个批次早上 60%、下午 40%，没有收盘定格；
 *   ② 拿「荐股当时记的参考价」当买入成本 → 那可能是「回踩买点」（低于现价）或「别追高」档，
 *      用户根本买不到那个价，却按它算浮盈浮亏 —— 系统性乐观偏差；
 *   ③ 不扣任何交易成本；当天刚推荐的也计入统计（必然约等于 0，纯噪声）。
 *
 * 【本文件的口径：写死、可解释、可对账】
 *   - 入场：推荐日 **次一个交易日开盘价** 买入（推荐发生在盘中/收盘后，最早也只能次日开盘成交）
 *   - 卖出：持有 HOLD_DAYS 个交易日后 **收盘价** 卖出
 *   - 成本：往返 0.202%（佣金 0.025×2 + 过户费 0.001×2 + 滑点 0.05×2 + 印花税 0.05 卖出单边），
 *          费率与 A 股现行规则一致；数字只在本文件出现一次。
 *   - 一字板买不到：次日开盘即封涨停（开盘=最高=最低 且 涨幅 ≥ limitDetectOf）→ 记「买不到」，
 *          不进胜率统计。这是真实存在的漏单，承认它比假装买到了更准确。
 *   - 未满持有窗口 → 记「持有中」，**不进胜率统计**（这正是数字不再盘中漂移的原因）。
 *   - 对照基准：同期上证指数（同日期区间，指数用开盘→收盘，无成本），算超额收益。
 *   - 价格一律取**不复权**日K（前复权会在每次除权时重算历史价，拿它对账会凭空算出涨跌）。
 *
 * ⚠️ 任何地方要显示「荐股准不准」，都必须走本函数，不许在组件里另写一套。
 */

import type { KlineBar } from '../types';
import { limitDetectOf } from '../utils/flags';
import { ymdLocal } from '../utils/format';

/** 持有交易日数：5 个交易日 ≈ 一周。改这里等于改整个产品对「短线」的定义。 */
export const HOLD_DAYS = 5;

/** 单边费率（%）。佣金按万 2.5、过户费按万 0.1、滑点按千 0.5 估。
 *  ⚠️ 唯一权威来源是 Python 侧 `src/quant/core/cost_profile.py` 的
 *  COMMISSION_BPS/TRANSFER_BPS/STAMP_BPS/DEFAULT_SLIPPAGE_BPS（2026-10-30 收口 P0-10）。
 *  改费率必须两处同步，且须经用户同意。 */
export const COST_SIDE = { commission: 0.025, transfer: 0.001, slippage: 0.05 };
/** 印花税：仅卖出单边 0.05%（2023-08-28 起减半后现行税率）。 */
export const STAMP_TAX = 0.05;
/** 往返总成本（%）= 买入(佣金+过户+滑点) + 卖出(佣金+过户+滑点+印花税) = 0.202
 *
 *  【外部佐证 2026-10-08】两份互相独立、来源不同的第三方口径都落在同一量级，且本项目在偏保守侧：
 *   · 「执行模型」（问财 SkillHub）：A股 round-trip ≈ 0.2%，并主张"回测宁可高估成本、不可低估"；
 *   · 「金融监管知识库」（同）：双边 ≈ 0.16%（佣金 0.025 单边 + 印花税 0.05 卖出 + 过户 0.001 + 规费 0.00687）。
 *  故 0.202% 维持不改。详见 FACTOR-REGISTRY.md 四j。⚠️ 改这里的数 = 改界面显示口径，须先经用户同意。 */
export const ROUND_TRIP_COST =
  COST_SIDE.commission * 2 + COST_SIDE.transfer * 2 + COST_SIDE.slippage * 2 + STAMP_TAX;

export interface SettleLogItem {
  code: string;
  name: string;
  price: number; // 荐股当时的参考价（仅供参考，不作为成本）
  tag: string;
  idx?: number;
}
export interface SettleLog {
  id: string;
  time: number;
  items: SettleLogItem[];
  /**
   * 随机对照组标记（2026-10-06 加）。
   *
   * 【为什么需要这个标记】对照组的票是"从候选池里闭眼随机抽"来的，**没有荐股参考价**
   * （`item.price` 会是 NaN）。若不跳过参考价校验，随机票会 100% 变成「参考价异常」，
   * 对照组永远算不出数 —— 而它恰恰是唯一能证伪"是不是运气"的尺子。
   *
   * ⚠️ 只跳过参考价校验这一件事；入场/出场/成本/一字板判定**一律不变**，
   *   所以对照组与真实组必然同口径（同一段代码算出来的）。
   */
  random?: boolean;
}

export type SettleState =
  | 'settled' // 已满持有窗口，有真实卖出价 —— 只有这一档进胜率
  | 'holding' // 未满窗口，仍在持有
  | 'missed' // 次日一字板，买不到
  | 'nodata'; // K线缺失或参考价异常

export interface SettleRow {
  code: string;
  name: string;
  tag: string;
  recTime: number;
  refPrice: number;
  buyDate: string | null;
  buyPrice: number | null;
  sellDate: string | null;
  sellPrice: number | null;
  ret: number; // 扣成本后净收益 %
  idxRet: number; // 同期上证 %
  excess: number; // 超额 %
  days: number; // 已持有交易日数
  state: SettleState;
  why: string; // 状态原因（人话，直接展示）
}

export interface SettleStats {
  rows: SettleRow[];
  byLog: { log: SettleLog; rows: SettleRow[] }[];
  settled: SettleRow[];
  holding: SettleRow[];
  missed: SettleRow[];
  nodata: number;
  win: number;
  loss: number;
  flat: number;
  /** 已结算胜率 %（仅 settled 样本，扣成本后） */
  rate: number;
  /** 已结算平均净收益 % */
  avgRet: number;
  /** 已结算平均超额 %（同期跑赢上证） */
  avgExcess: number;
  /** 已结算中跑赢大盘的只数 */
  beat: number;
  /** 总记录条数（批次） */
  logCount: number;
}

/** 北京时间 YYYY-MM-DD（不依赖运行环境时区，避免时区差一天导致对账错位） */
export function ymdOf(ts: number): string {
  /* 2026-11-04：委托 `ymdLocal`（全项目日期真源）——原先这里是第二份 +8h 副本，改一边忘一边就会分叉 */
  return ymdLocal(ts);
}

function avgOf(a: number[]): number {
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
}
function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : NaN;
}

/** 结算单条推荐
 *  @param noRef 对照组专用：该票没有"荐股参考价"，跳过参考价校验（refPrice 记 NaN）。
 *               —— 除这一项外全部口径与真实推荐逐字相同。 */
function settleOne(
  item: SettleLogItem,
  recTime: number,
  bars: KlineBar[] | undefined,
  idxByDate: Map<string, KlineBar>,
  holdDays: number,
  noRef = false
): SettleRow {
  const base: SettleRow = {
    code: item.code,
    name: item.name,
    tag: item.tag,
    recTime,
    refPrice: noRef ? NaN : item.price,
    buyDate: null,
    buyPrice: null,
    sellDate: null,
    sellPrice: null,
    ret: NaN,
    idxRet: NaN,
    excess: NaN,
    days: 0,
    state: 'nodata',
    why: ''
  };
  if (!bars || bars.length === 0) return { ...base, why: '日K数据缺失' };
  if (!noRef && (!Number.isFinite(item.price) || item.price <= 0)) return { ...base, why: '参考价异常' };

  const recDay = ymdOf(recTime);
  // 入场：推荐日之后第一个交易日（T+1）
  let buyIdx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date > recDay) {
      buyIdx = i;
      break;
    }
  }
  if (buyIdx < 0) {
    // 推荐日之后还没有任何交易日数据（今天推荐、次日未开盘）→ 持有中，不是"数据缺失"
    return { ...base, state: 'holding', why: '次日尚未开盘（最早次日开盘才有成交）' };
  }

  const buyBar = bars[buyIdx];
  const buyPrice = buyBar.open;
  if (!Number.isFinite(buyPrice) || buyPrice <= 0) return { ...base, why: '次日开盘价异常' };

  // 一字板买不到：开盘即封涨停（开=高=低 且 涨幅达判定阈值）
  const prev = buyIdx > 0 ? bars[buyIdx - 1] : null;
  if (prev && Number.isFinite(prev.close) && prev.close > 0) {
    const pct = (buyPrice / prev.close - 1) * 100;
    const oneWord = buyBar.open === buyBar.high && buyBar.high === buyBar.low;
    if (oneWord && pct >= limitDetectOf(item.code)) {
      return {
        ...base,
        buyDate: buyBar.date,
        buyPrice,
        state: 'missed',
        why: '次日一字板，买不到（不计入胜率）'
      };
    }
  }

  const heldBars = bars.length - 1 - buyIdx; // 已走完的持有交易日
  const idxBar = idxByDate.get(buyBar.date);
  const idxBuy = idxBar?.open;

  // 卖出：持有满 holdDays 个交易日后收盘
  const sellIdx = buyIdx + holdDays;
  if (sellIdx > bars.length - 1) {
    // 仍在持有：给一个浮动的参考收益（不进胜率）
    const lastBar = bars[bars.length - 1];
    const floatRet = (lastBar.close / buyPrice - 1) * 100;
    const idxSell = idxByDate.get(lastBar.date)?.close;
    const idxRet = Number.isFinite(idxBuy) && Number.isFinite(idxSell) ? (idxSell! / idxBuy! - 1) * 100 : NaN;
    return {
      ...base,
      buyDate: buyBar.date,
      buyPrice,
      sellDate: lastBar.date,
      sellPrice: lastBar.close,
      ret: floatRet,
      idxRet,
      excess: Number.isFinite(floatRet) && Number.isFinite(idxRet) ? floatRet - idxRet : NaN,
      days: heldBars,
      state: 'holding',
      why: `持有中（${heldBars}/${holdDays} 个交易日，未扣成本）`
    };
  }

  const sellBar = bars[sellIdx];
  const sellPrice = sellBar.close;
  const gross = (sellPrice / buyPrice - 1) * 100;
  const ret = gross - ROUND_TRIP_COST;
  const idxSell = idxByDate.get(sellBar.date)?.close;
  const idxRet = Number.isFinite(idxBuy) && Number.isFinite(idxSell) ? (idxSell! / idxBuy! - 1) * 100 : NaN;
  return {
    ...base,
    buyDate: buyBar.date,
    buyPrice,
    sellDate: sellBar.date,
    sellPrice,
    ret,
    idxRet,
    excess: Number.isFinite(idxRet) ? ret - idxRet : NaN,
    days: holdDays,
    state: 'settled',
    why: `已结算：${buyBar.date} 开盘买 → ${sellBar.date} 收盘卖（已扣成本 ${ROUND_TRIP_COST.toFixed(3)}%）`
  };
}

/** 对账全部荐股记录 */
export function settleRecLogs(
  logs: SettleLog[],
  barsMap: Map<string, KlineBar[]>,
  idxBars: KlineBar[],
  holdDays = HOLD_DAYS
): SettleStats {
  const idxByDate = new Map<string, KlineBar>();
  for (const b of idxBars) idxByDate.set(b.date, b);

  const byLog: { log: SettleLog; rows: SettleRow[] }[] = [];
  const rows: SettleRow[] = [];
  for (const log of logs) {
    const rs = log.items.map((it) =>
      settleOne(it, log.time, barsMap.get(it.code), idxByDate, holdDays, log.random === true)
    );
    byLog.push({ log, rows: rs });
    rows.push(...rs);
  }

  const settled = rows.filter((r) => r.state === 'settled');
  const holding = rows.filter((r) => r.state === 'holding');
  const missed = rows.filter((r) => r.state === 'missed');
  const nodata = rows.filter((r) => r.state === 'nodata').length;

  const rets = settled.map((r) => r.ret).filter((v) => Number.isFinite(v));
  const excess = settled.map((r) => r.excess).filter((v) => Number.isFinite(v));
  const win = rets.filter((v) => v > 0).length;
  const loss = rets.filter((v) => v < 0).length;
  const flat = rets.filter((v) => v === 0).length;

  return {
    rows,
    byLog,
    settled,
    holding,
    missed,
    nodata,
    win,
    loss,
    flat,
    rate: settled.length ? round1((win / settled.length) * 100) : NaN,
    avgRet: round1(avgOf(rets)),
    avgExcess: round1(avgOf(excess)),
    beat: excess.filter((v) => v > 0).length,
    logCount: logs.length
  };
}
