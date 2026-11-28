/**
 * 纸上模拟账户（影子跟踪仓）—— **零真钱**，只为「纪律如何执行」做可见示范。
 *
 * 【预注册】规则写死在 `reports/paper-account-prereg-20261016.md`（阶段一立、同日经甲方 7 条裁定修订生效）。
 *   本文件**只实现**那份文档，不重新定义任何阈值。文档改一次，这里跟着改一次。
 *
 * 【为什么单独一个文件、不塞进 RecommendTab】
 *   模拟仓要能**离线复算**（补记自测、停机恢复）⇒ 逻辑必须是**无 DOM、无 React 的纯函数**。
 *   组件只负责「拉日K → 调用本文件 → 渲染」。
 *
 * 【架构：落盘只存「决策」，其余一律重算】
 *   · **落盘**（`PaperSnapshot`）= 只在开仓那一刻成立、之后无法复原的东西：
 *     开仓当刻的 `RiskRules` 快照、次日开盘成交价/股数、冻结的三档止盈、8% 止损线、ATR 止损参考。
 *   · **重算**（`advancePaper`）= 从「快照 + 日K」推出全部平仓腿与浮盈 —— **纯函数**。
 *   ⇒ 同一份快照无论跑一次还是跑十次、间隔一天还是一周，结果**逐字节相同**。
 *   ⇒ 「补记」不需要单独的补账分支：**重跑即补账**（预注册 §七.6）。
 *
 * 【不碰计算真源（红线）】
 *   `recommend.ts` / `risk.ts` / `indicators.ts` 一律**只读不写**；本文件的每一次「算」
 *   都是**调用**它们的导出函数（`planBuys` / `decideEntry` / `buildSellPlan` / `techAt` /
 *   `limitDetectOf` / `ROUND_TRIP_COST`），不在本文件重写第二套。
 *
 * 【纪律红线】模拟仓数据**只作对照展示** —— 不得以任何形式反向哺育引擎
 *   （不调参、不加因子、不改阈值、不写进 FACTOR-REGISTRY / TRIAL-LEDGER / SELECTION-CRITERIA）。
 *   它是**温度计，不是油门**。
 */
import type { KlineBar, StockRow } from '../types';
import { limitDetectOf } from '../utils/flags';
import { computeTechSeries, techAt, type TechSeries, type TechSignals } from '../utils/indicators';
import { ymdLocal } from '../utils/format';
import { buildSellPlan, decideEntry, type EntryPlan, type SellPlan } from './recommend';
import { planBuys, type RiskRules } from './risk';
import { ROUND_TRIP_COST } from './recSettle';

/* ══════════ 一、常量（全部有出处，不许就地改） ══════════ */

/** 上线日（预注册 §九）：本日**之前**的荐股信号一律不补建仓 —— 补建仓 = 已知结果后挑起点，是后见之明。 */
export const PAPER_START_DATE = '2026-10-16';

/**
 * 判定日锚点（预注册 §五，裁定 #6）。
 * 口径 = 「本日**起**第一个有日K的交易日」⇒ 顺延方向**向后**，不依赖 2027 交易日历表是否已发布
 * （`scripts/watch-external.mjs` W1 常态提示「2027 未覆盖」）。
 */
export const PAPER_DEADLINE_SEED = '2027-01-14';

/** 台账存储键。与 `ss_positions` / `ss_recommend_logs` 同一套本机惯例；**不进云同步白名单**（预注册 §七.2）。 */
export const PAPER_DB_KEY = 'ss_paper_account';

/** 展示层每一处都要带这句（预注册 §六.2）。 */
export const PAPER_DISCLAIMER = '模拟仓，非投资建议';

/** 台账格式版本：将来结构变了靠它做迁移，而不是靠"读得出来就读"。 */
export const PAPER_SCHEMA_VERSION = 1;

/* ══════════ 二、类型 ══════════ */

/** 荐股日志（`ss_recommend_logs` 的最小只读投影——本文件不依赖组件的 RecLog 定义） */
export interface PaperLogItem {
  code: string;
  name: string;
  /** 信号价 = `entry.entryRef`（页面「买入价」那一格），**不是**成交价 */
  price: number;
  tag: string;
}
export interface PaperLog {
  id: string;
  time: number;
  items: PaperLogItem[];
  /** ⚠️ 随机对照组是研究数据，**不进模拟仓**（它不是"推过的票"） */
  random?: boolean;
}

/** 单次平仓（分批减仓的每一腿） */
export interface PaperLeg {
  /** 触发日（收盘判定日） */
  date: string;
  /** 平仓价：止损 = 触发日**次一交易日开盘**；止盈/离场/判定日 = 触发日**收盘** */
  price: number;
  shares: number;
  reason: PaperExitReason;
  /** 该腿毛收益率 %（未扣成本；成本在整笔层面扣一次往返） */
  grossPct: number;
}
/** 平仓原因 —— **只含「可执行的三类」**（§4.2.4 裁定③ 2026-10-16 收窄后的全集）。
 *  ⚠️ 「在产离场提示」**不是**平仓原因：它只展示（见 `PaperTrade.exitHint`），不驱动交易。 */
export type PaperExitReason = 'stop' | 'stopUp' | 'target' | 'target2' | 'deadline';

export type PaperState =
  | 'pending' // 已定仓，但次日尚未开盘（最早次日开盘才有成交）
  | 'open' // 持有中
  | 'closed' // 已清仓
  | 'skipped' // 按纪律未开仓（被 planBuys 预算闸门挡下）
  | 'missed' // 次日一字板买不到（照前向台账口径剔除）
  | 'nodata'; // 日K取不到 ⇒ 不建仓（不许用估算价建仓）

/** 开仓时冻结的止盈三档（照抄在产 `buildSellPlan`） */
export interface PaperPlan {
  stopUp: number;
  target: number;
  target2: number;
  advice: string;
  /** 离场信号文本（在产 `SellPlan.signal` 原文，仅供展示） */
  signal: string;
}

/** 开仓快照（落盘的那部分；平仓腿与估值**不落盘**，每次重算） */
export interface PaperSnapshotTrade {
  id: string;
  logId: string;
  code: string;
  name: string;
  tag: string;
  /** 信号日 YYYY-MM-DD */
  recDay: string;
  /** 信号价（`entryRef`） */
  refPrice: number;
  /** 开仓当刻生效的风控规则快照（历史仓不随之后改参重算 —— 预注册 §2.2） */
  rules: RiskRules;
  /** 补记标记：本机未曾开仓、事后从日志补出 ⇒ 规则快照取自**补记当刻**（预注册 §2.2 例外） */
  inferred?: boolean;
  state: PaperState;
  why: string;
  /* ── 建仓明细（未建仓的档位为 null） ── */
  buyDate: string | null;
  buyPrice: number | null;
  shares: number;
  amount: number;
  riskAmount: number;
  /** 记账止损幅度（开仓当刻规则快照的 `stopLossPct`，默认 0.08） */
  stopPct: number;
  /** 记账止损线 = 买入价 × (1 − stopPct) */
  stopLine: number;
  /** ATR 展示止损（在产 `entry.stopLoss`，**仅对照，不参与判定**） */
  stopAtr: number;
  plan: PaperPlan | null;
}

export interface PaperSnapshot {
  version: number;
  startDate: string;
  deadlineSeed: string;
  /** 最近一次开仓推进到的信号日（只为界面显示"台账到哪了"） */
  builtAt: string;
  trades: PaperSnapshotTrade[];
}

/** 推进后的完整一笔（快照 + 重算出的平仓腿与估值） */
export interface PaperTrade extends PaperSnapshotTrade {
  legs: PaperLeg[];
  sharesLeft: number;
  /** 最新一根 bar 的日期与收盘价（未清仓时用于市值重估） */
  markDate: string | null;
  markPrice: number | null;
  /** 整笔净收益率 %（含未平仓浮盈，已扣一次往返成本） */
  netPct: number;
  /** 整笔盈亏金额（元） */
  profit: number;
  /** 平仓原因（人话；未清仓为空） */
  exitText: string;
  /**
   * **在产离场提示**（命中的条件名，如「MACD 死叉 / 跌破 MA20」；'' = 未命中或已清仓）。
   * ⚠️ **只展示，不驱动交易**（§4.2.4 裁定③）：退出判定只有 8% 止损 / 三档止盈 / 判定日三类。
   * 取「当前持仓对应的那一根 bar」复查在产四条件；已清仓的笔不再提示。
   */
  exitHint: string;
  /** 在产离场提示是否命中（展示用；与 `exitHint !== ''` 同义，单独给出便于页面着色） */
  exitHintHit: boolean;
}

export interface PaperStats {
  /** 已建仓笔数（含持有中） */
  opened: number;
  open: number;
  closed: number;
  skipped: number;
  missed: number;
  nodata: number;
  pending: number;
  /** 已清仓笔中净收益 > 0 的笔数 */
  win: number;
  loss: number;
  /** 已清仓胜率 %（未清仓不计入分母 —— 与 recSettle「未满窗口不进胜率」同一姿势） */
  winRate: number;
  /** 已清仓平均净收益 % */
  avgNetPct: number;
  /** 期初权益（元） */
  capital: number;
  /** 期末权益（元）= 期初 + 全部已实现/浮动盈亏 */
  equity: number;
  /** 账户总收益率 % */
  totalPct: number;
  /** 全仓已实现 + 浮盈（元） */
  pnl: number;
  /** 最新一根 bar 的日期（全部票里最晚的） */
  asOf: string | null;
}

/* ══════════ 三、小工具 ══════════ */

/** 北京时间 YYYY-MM-DD（与 `recSettle.ymdOf` 同一口径，不依赖运行环境时区） */
export function ymdOf(ts: number): string {
  /* 2026-11-04：委托 `ymdLocal`（全项目日期真源）——原先这里是第二份 +8h 副本，改一边忘一边就会分叉 */
  return ymdLocal(ts);
}

/** 整手向下取整（A 股 1 手 = 100 股） */
function lotOf(shares: number): number {
  return Math.floor(shares / 100) * 100;
}

/**
 * 构造一个「只够决定进场计划」的最小行情壳。
 *
 * 【为什么需要它】预注册 §4.2 要求「三档止盈与 ATR 止损**在开仓时用信号日及之前的数据复算一次并冻结**」，
 *   而在产 `decideEntry` / `buildSellPlan` 的入参是 `StockRow`。本账户**只读荐股日志**（预注册 §七.2），
 *   日志里没有当时的完整行情行 ⇒ 用「信号价 + 代码 + 名称」拼一个壳。
 *   ⚠️ 用到 `stock` 的只有 `price`（两个函数都只读它）与 `code`/`name`（`limitDetectOf` 判涨跌停带，
 *   只在 `computeTech` 里走）—— 其余字段填 NaN/0 不会被读到。
 */
function entryStockShim(code: string, name: string, price: number): StockRow {
  return {
    code,
    name,
    price,
    pct: 0,
    chg: 0,
    volume: 0,
    amount: 0,
    amplitude: 0,
    turnover: 0,
    volumeRatio: NaN,
    pe: NaN,
    pb: NaN,
    high: NaN,
    low: NaN,
    open: NaN,
    prevClose: NaN,
    totalMv: NaN,
    floatMv: NaN,
    chg60d: NaN,
    chgYtd: NaN,
    mainInflow: NaN,
    industry: '',
    market: 'SZ'
  };
}

/** 在「信号日及之前」的 bars 上复算出进场计划（ATR 止损）与卖出计划（三档止盈） */
function plansAtSignalDay(
  code: string,
  name: string,
  refPrice: number,
  barsUpTo: KlineBar[]
): { entry: EntryPlan; sell: SellPlan } | null {
  if (barsUpTo.length < 60) return null; // 指标需要足够窗口（MA60 / 120 日高点），不够就不硬算
  const stock = entryStockShim(code, name, refPrice);
  const series = computeTechSeries(barsUpTo);
  const t: TechSignals = techAt(series, barsUpTo.length - 1);
  const entry = decideEntry(stock, t, barsUpTo);
  const sell = buildSellPlan(barsUpTo, stock, t, entry);
  return { entry, sell };
}

/**
 * 「在产离场提示」的逐条判据 —— **逐字照抄**在产 `buildSellPlan` 的四条件（`recommend.ts:906-914`）。
 *   返回**命中的条件名**（未命中 ⇒ 空数组）。唯一改动：在产比较的是「当前现价」，
 *   这里逐 bar 复算，故用**该 bar 的收盘价**。
 *
 * ⚠️ 本条**只展示、不驱动交易**（预注册 §4.2.4 · 裁定③，2026-10-16 收窄）。
 *   本账户的退出判定 = **8% 止损 + 三档止盈 + 判定日**，**不含**本提示。
 *
 * 【为什么收窄（实测数字，不是口味）】`macdCross` 是**状态量**（"最近一次交叉的方向"），
 *   不是"当日事件" ⇒ 「死叉」状态会连续多日成立。用同一份判据跑 60 只真实日K
 *   （130,564 个交易日）实测 **61.1% 的交易日四条件任一成立**（证据：`_cache/_paper-selftest.mjs` T7）。
 *   ⇒ 若照原口径让它驱动清仓，**多数笔会在买入次日即清仓**，8% 止损与三档止盈几乎永不生效 ——
 *     判据退化成噪音，"纪律示范"这件事本身就不成立了。
 *   ⇒ 甲方裁定：**判据收窄到三类可执行事件**，本提示降为页面展示列。lineage 见预注册 §十二。
 */
export function signalHintsAt(s: TechSeries, i: number, close: number): string[] {
  const hits: string[] = [];
  const r = s.rsi[i];
  if (Number.isFinite(r) && r > 80) hits.push('RSI > 80');
  if (s.macdCross[i] === 'death') hits.push('MACD 死叉');
  if (s.breakHigh[i] === false && Number.isFinite(s.ma20[i]) && close < s.ma20[i]) hits.push('跌破 MA20');
  const c60 = s.chg60d[i];
  if (Number.isFinite(c60) && c60 > 60) hits.push('60 日涨幅 > 60%');
  return hits;
}

/** 是否命中「在产离场提示」（**展示用；不驱动本账户交易**，理由见 `signalHintsAt`） */
export function signalHitAt(s: TechSeries, i: number, close: number): boolean {
  return signalHintsAt(s, i, close).length > 0;
}

/* ══════════ 四、开仓（幂等：快照一旦落盘即冻结） ══════════ */

export interface BuildSnapshotOpts {
  /** 当前生效的风控规则（**只用于首次开仓**；已落盘的笔一律沿用自己快照） */
  rules: RiskRules;
  startDate?: string;
  deadlineSeed?: string;
  /** 日K取数（同步回调；调用方负责预取缓存） */
  barsOf: (code: string) => KlineBar[] | undefined;
}

/** 由荐股日志推出「应有哪些模拟仓」——**不建仓的也留档**（skipped/missed/nodata 都要计数，§七.4） */
export function buildSnapshot(
  logs: PaperLog[],
  prev: PaperSnapshot | null,
  opts: BuildSnapshotOpts
): PaperSnapshot {
  const startDate = opts.startDate ?? prev?.startDate ?? PAPER_START_DATE;
  const deadlineSeed = opts.deadlineSeed ?? prev?.deadlineSeed ?? PAPER_DEADLINE_SEED;
  const prevById = new Map<string, PaperSnapshotTrade>();
  for (const t of prev?.trades ?? []) prevById.set(t.id, t);
  /** 该批已冻结的规则快照（同一条 log 的多个 item 必须用同一套规则，否则同批仓位不自洽） */
  const ruleByLog = new Map<string, RiskRules>();
  for (const t of prev?.trades ?? []) if (!ruleByLog.has(t.logId)) ruleByLog.set(t.logId, t.rules);

  const trades: PaperSnapshotTrade[] = [];
  /* 日志按时间**正序**处理：批内顺序 = 在产荐股排序，批间顺序 = 时间。
   * ⚠️ 顺序直接影响 planBuys 的逐笔扣减结果 ⇒ 必须稳定（这是"同一次运行两次结果一致"的前提）。 */
  const ordered = logs.slice().sort((a, b) => a.time - b.time);

  for (const log of ordered) {
    if (log.random) continue; // 随机对照组不是"推过的票"
    const recDay = ymdOf(log.time);
    if (recDay < startDate) continue; // 上线日前的历史信号一律不补建仓（§九）

    const batchRules = ruleByLog.get(log.id) ?? opts.rules;
    /* ── 仓位：唯一真源 `planBuys`，禁另算（§2.2）──
     * 候选的止损价**取本账户的记账止损同源**（`已冻结幅度`），使 planBuys 的 riskAmount 恰好等于
     * "打到记账止损亏多少钱"，与 §4.1 完全自洽。 */
    const candles = log.items.map((it) => ({
      code: it.code,
      name: it.name,
      price: it.price,
      stopLoss: Number.isFinite(it.price) && it.price > 0 ? it.price * (1 - batchRules.stopLossPct) : NaN
    }));
    const { plans } = planBuys(candles, batchRules);

    for (let k = 0; k < log.items.length; k++) {
      const it = log.items[k];
      const p = plans[k];
      const id = log.id + ':' + it.code;
      const kept = prevById.get(id);
      if (kept) {
        trades.push(kept); // 已冻结 ⇒ 原样沿用（规则快照 / 成交价 / 冻结档位都不重算）
        continue;
      }
      const base = {
        id,
        logId: log.id,
        code: it.code,
        name: it.name,
        tag: it.tag,
        recDay,
        refPrice: it.price,
        rules: batchRules,
        inferred: true, // 走到这里 = 本机没有它的开仓记录（首次运行 or 停机期间从日志补出）
        buyDate: null,
        buyPrice: null,
        shares: 0,
        amount: 0,
        riskAmount: 0,
        stopPct: batchRules.stopLossPct,
        stopLine: NaN,
        stopAtr: NaN,
        plan: null
      } as PaperSnapshotTrade;

      /* ① 预算闸门（裁定 #7）：被挡下的信号**不开仓**，原因照抄在产 note */
      if (!p || !p.affordable) {
        trades.push({
          ...base,
          state: 'skipped',
          why: '按纪律未开仓：' + ((p && p.note) || '单笔仓位算不出来（价格缺失）')
        });
        continue;
      }
      /* ② 日K取不到 ⇒ 不建仓（不许用估算价建仓，§七.4） */
      const bars = opts.barsOf(it.code);
      if (!bars || bars.length === 0) {
        trades.push({ ...base, state: 'nodata', why: '日K取不到 ⇒ 数据不足，未建仓' });
        continue;
      }
      /* ③ 成交：信号日之后第一个交易日**开盘**（与 recSettle / S1~S4 同口径，裁定 #3） */
      let buyIdx = -1;
      for (let i = 0; i < bars.length; i++) {
        if (bars[i].date > recDay) {
          buyIdx = i;
          break;
        }
      }
      if (buyIdx < 0) {
        trades.push({ ...base, state: 'pending', why: '次日尚未开盘（最早次日开盘才有成交）' });
        continue;
      }
      const buyBar = bars[buyIdx];
      const buyPrice = buyBar.open;
      if (!Number.isFinite(buyPrice) || buyPrice <= 0) {
        trades.push({ ...base, state: 'nodata', why: '次日开盘价异常 ⇒ 数据不足，未建仓' });
        continue;
      }
      /* ④ 一字板买不到（照 §4.3），不计入战绩 */
      const prevBar = buyIdx > 0 ? bars[buyIdx - 1] : null;
      if (prevBar && Number.isFinite(prevBar.close) && prevBar.close > 0) {
        const pct = (buyPrice / prevBar.close - 1) * 100;
        const oneWord = buyBar.open === buyBar.high && buyBar.high === buyBar.low;
        if (oneWord && pct >= limitDetectOf(it.code, it.name)) {
          trades.push({ ...base, buyDate: buyBar.date, buyPrice, state: 'missed', why: '次日一字板，买不到（不计入战绩）' });
          continue;
        }
      }
      /* ⑤ 冻结三档止盈 + ATR 展示止损（§4.1 / §4.2.1）：用**信号日及之前**的 bars 复算，从此不变 */
      const upTo = bars.filter((b) => b.date <= recDay);
      const pl = plansAtSignalDay(it.code, it.name, it.price, upTo);
      const stopPct = batchRules.stopLossPct;
      trades.push({
        ...base,
        state: 'open',
        why: '',
        buyDate: buyBar.date,
        buyPrice,
        shares: p.shares,
        amount: p.amount,
        riskAmount: p.riskAmount,
        stopPct,
        stopLine: Math.round(buyPrice * (1 - stopPct) * 100) / 100,
        stopAtr: pl && Number.isFinite(pl.entry.stopLoss) ? pl.entry.stopLoss : NaN,
        plan: pl
          ? { stopUp: pl.sell.stopUp, target: pl.sell.target, target2: pl.sell.target2, advice: pl.sell.advice, signal: pl.sell.signal }
          : null
      });
    }
  }

  return {
    version: PAPER_SCHEMA_VERSION,
    startDate,
    deadlineSeed,
    builtAt: ymdLocal(),
    trades
  };
}

/* ══════════ 五、推进平仓（纯函数 · 补记与实时同一代码路径） ══════════ */

export interface AdvanceOpts {
  barsOf: (code: string) => KlineBar[] | undefined;
}

/**
 * 把快照推进到「日K所能到达的最新交易日」，并算出每笔的平仓腿与浮盈。
 *
 * 【为什么整段重算而不是"增量推进"】增量式必然要存"上次推进到哪"，一旦那一步没跑成
 *   （页面没开、机器关机、写盘失败），后续就会永久错位；而重算是**幂等**的 ——
 *   停机三天后重跑一次，就等价于这三天每天都跑过。这就是预注册 §七.6「重跑即补账」。
 */
export function advancePaper(snap: PaperSnapshot, opts: AdvanceOpts): { trades: PaperTrade[]; stats: PaperStats } {
  const trades: PaperTrade[] = [];

  for (const t of snap.trades) {
    /* 未建仓的档位：原样带过（不参与估值） */
    if (t.state === 'skipped' || t.state === 'missed' || t.state === 'nodata' || t.state === 'pending') {
      trades.push({ ...t, legs: [], sharesLeft: 0, markDate: null, markPrice: null, netPct: NaN, profit: 0, exitText: t.why, exitHint: '', exitHintHit: false });
      continue;
    }
    const bars = opts.barsOf(t.code);
    if (!bars || bars.length === 0) {
      trades.push({ ...t, legs: [], sharesLeft: t.shares, markDate: null, markPrice: null, netPct: NaN, profit: 0, exitText: '日K取不到', exitHint: '', exitHintHit: false });
      continue;
    }
    trades.push(advanceOne(t, bars, snap.deadlineSeed));
  }

  return { trades, stats: statsOf(trades, snap) };
}

/** 推进单笔（导出**仅为自测**：验证停机补账时可直接喂构造好的 bars，不必走网络） */
export function advanceOne(t: PaperSnapshotTrade, bars: KlineBar[], deadlineSeed = PAPER_DEADLINE_SEED): PaperTrade {
  const legs: PaperLeg[] = [];
  let sharesLeft = t.shares;
  const buyPrice = t.buyPrice as number;
  const stopLine = t.stopLine;
  let buyIdx = bars.findIndex((b) => b.date === t.buyDate);
  if (buyIdx < 0) {
    return { ...t, legs, sharesLeft, markDate: null, markPrice: null, netPct: NaN, profit: 0, exitText: '买入日不在日K里', exitHint: '', exitHintHit: false };
  }
  /* 判定日 = 种子日起第一个有 bar 的交易日（裁定 #6） */
  const dlIdx = bars.findIndex((b) => b.date >= deadlineSeed);
  const series = computeTechSeries(bars);
  const done = { stopUp: false, target: false, target2: false };
  let open = true;
  let markIdx = buyIdx;

  /* 首个可平仓日 = 买入日的**次一**交易日（A 股 T+1，§4.2.6） */
  for (let i = buyIdx + 1; i < bars.length && open; i++) {
    const bar = bars[i];
    markIdx = i;
    /* ① 判定日到了 ⇒ 余量按当日收盘结清（§五） */
    if (dlIdx >= 0 && i >= dlIdx) {
      if (sharesLeft > 0) legs.push(leg(bars[i], sharesLeft, buyPrice, 'deadline'));
      sharesLeft = 0;
      open = false;
      break;
    }
    /* ② 止损优先（§4.2.5）：任一交易日最低价 ≤ 止损线 ⇒ 以**次一交易日开盘**平仓 */
    if (Number.isFinite(stopLine) && bar.low <= stopLine) {
      const nb = bars[i + 1];
      if (nb && Number.isFinite(nb.open) && nb.open > 0) {
        legs.push(leg(nb, sharesLeft, buyPrice, 'stop', true));
        sharesLeft = 0;
        open = false;
        break;
      }
      /* 次一交易日还没到 ⇒ 尚未成交，保持持有（下次再判） */
      continue;
    }
    if (!t.plan) continue;
    /* ③ 止盈三档：按价位**从低到高**、以**收盘价**判定（§4.2.2 / §4.2.3） */
    if (!done.stopUp && bar.close >= t.plan.stopUp) {
      const cut = cutShares(sharesLeft, 1 / 3);
      legs.push(leg(bar, cut, buyPrice, 'stopUp'));
      sharesLeft -= cut;
      done.stopUp = true;
    }
    if (!done.target && bar.close >= t.plan.target && sharesLeft > 0) {
      const cut = cutShares(sharesLeft, 1 / 2);
      legs.push(leg(bar, cut, buyPrice, 'target'));
      sharesLeft -= cut;
      done.target = true;
    }
    if (!done.target2 && bar.close >= t.plan.target2 && sharesLeft > 0) {
      legs.push(leg(bar, sharesLeft, buyPrice, 'target2'));
      sharesLeft = 0;
      done.target2 = true;
      open = false;
      break;
    }
    /* ④ ⚠️ 「在产离场提示」**不再驱动平仓**（§4.2.4 裁定③，2026-10-16 收窄）：
     *    原口径「四条件任一成立 ⇒ 清仓」实测 61.1% 的交易日成立（判据退化为噪音，见 `signalHintsAt`），
     *    已收窄为「8% 止损 + 三档止盈 + 判定日」。提示改为在循环后取当前 bar 复查、**只展示**。 */
  }

  const markPrice = sharesLeft > 0 ? bars[markIdx].close : null;
  const markDate = sharesLeft > 0 ? bars[markIdx].date : null;
  /* 「在产离场提示」（§4.2.4 裁定③，2026-10-16 收窄）：**只算、只展示，绝不驱动交易**。
   * 取「当前持仓对应的那一根 bar」（markIdx）逐条复查在产四条件，命中就把条件名带出去给页面看。
   * 已清仓的笔不再提示 —— 人都走了，提示没有意义，反而会被误读成"该走没走"。 */
  const exitHints = sharesLeft > 0 ? signalHintsAt(series, markIdx, bars[markIdx].close) : [];

  /* 整笔净收益率：各腿毛收益按股数加权 + 未平仓部分按最新收盘计浮盈，最后**扣一次**往返成本。
   * （成本在整笔层面扣一次，而不是每腿扣一次 —— 分批减仓只是同一笔往返的分次执行。） */
  let wsum = 0;
  for (const g of legs) wsum += g.grossPct * g.shares;
  if (sharesLeft > 0 && markPrice && buyPrice > 0) wsum += (markPrice / buyPrice - 1) * 100 * sharesLeft;
  const netPct = t.shares > 0 ? wsum / t.shares - ROUND_TRIP_COST : NaN;
  const profit = Number.isFinite(netPct) ? (netPct / 100) * t.shares * buyPrice : 0;

  return {
    ...t,
    state: open ? 'open' : 'closed',
    legs,
    sharesLeft,
    markDate,
    markPrice,
    netPct,
    profit,
    exitText: open ? '' : exitTextOf(legs),
    exitHint: exitHints.join(' / '),
    exitHintHit: exitHints.length > 0
  };
}

/** 一腿平仓（毛收益，不扣成本）
 *  @param atOpen `true` = 以该 bar 的**开盘价**成交（止损口径：触发日次一交易日开盘），
 *                否则以**收盘价**成交（止盈/离场/判定日口径）。
 *  ⚠️ 这两个口径**不许互换** —— 预注册 §4.1（止损）与 §4.2.3（止盈）写的就是两套价。 */
function leg(bar: KlineBar, shares: number, buyPrice: number, reason: PaperExitReason, atOpen = false): PaperLeg {
  const px = atOpen ? bar.open : bar.close;
  return {
    date: bar.date,
    price: px,
    shares,
    reason,
    grossPct: buyPrice > 0 ? (px / buyPrice - 1) * 100 : NaN
  };
}

/** 按比例减仓的股数：整手向下取整；不足 1 手（或算出 0）⇒ 一次性清掉余量（A 股现实里零股也是一次卖完） */
function cutShares(sharesLeft: number, frac: number): number {
  const raw = lotOf(sharesLeft * frac);
  if (raw < 100 || raw >= sharesLeft) return sharesLeft;
  return raw;
}

/** 平仓原因人话 */
export function exitTextOf(legs: PaperLeg[]): string {
  const names: Record<PaperExitReason, string> = {
    stop: '触发 8% 止损',
    stopUp: '到止盈参考，减 1/3',
    target: '到第一目标，再减一半',
    target2: '到第二目标，清仓',
    deadline: '到判定日，按当日收盘结清'
  };
  return legs.map((g) => names[g.reason] + '（' + g.date + '）').join('；');
}

/* ══════════ 六、账户层汇总（P1 / P2 / P3 的实时版） ══════════ */

export function statsOf(trades: PaperTrade[], snap: Pick<PaperSnapshot, 'startDate'>): PaperStats {
  const openedT = trades.filter((t) => t.state === 'open' || t.state === 'closed');
  const closed = trades.filter((t) => t.state === 'closed');
  const open = trades.filter((t) => t.state === 'open');
  const rets = closed.map((t) => t.netPct).filter((v) => Number.isFinite(v));
  const win = rets.filter((v) => v > 0).length;
  const loss = rets.filter((v) => v < 0).length;
  /* 期初权益：上线日起始资金 = 首次开仓时生效的 `RiskRules.capital`（§五 P1 口径）。
   * 一笔都没开 ⇒ 用当前规则的资金（只是为了让"空账户"显示一个基数，不参与任何判定）。 */
  const first = trades.find((t) => t.state === 'open' || t.state === 'closed');
  const capital = first ? first.rules.capital : NaN;
  const pnl = openedT.reduce((a, t) => a + (Number.isFinite(t.profit) ? t.profit : 0), 0);
  const equity = Number.isFinite(capital) ? capital + pnl : NaN;
  return {
    opened: openedT.length,
    open: open.length,
    closed: closed.length,
    skipped: trades.filter((t) => t.state === 'skipped').length,
    missed: trades.filter((t) => t.state === 'missed').length,
    nodata: trades.filter((t) => t.state === 'nodata' || t.state === 'pending').length,
    pending: trades.filter((t) => t.state === 'pending').length,
    win,
    loss,
    winRate: rets.length ? Math.round((win / rets.length) * 1000) / 10 : NaN,
    avgNetPct: rets.length ? Math.round((rets.reduce((a, v) => a + v, 0) / rets.length) * 100) / 100 : NaN,
    capital,
    equity,
    totalPct: Number.isFinite(equity) && capital > 0 ? Math.round((equity / capital - 1) * 10000) / 100 : NaN,
    pnl,
    asOf: trades.reduce<string | null>((a, t) => {
      const d = t.markDate ?? (t.legs.length ? t.legs[t.legs.length - 1].date : null);
      return d && (!a || d > a) ? d : a;
    }, null)
  };
}

/* ══════════ 七、本机读写（localStorage，与 ss_positions 同一套惯例） ══════════ */

export function loadSnapshot(): PaperSnapshot | null {
  try {
    const raw = localStorage.getItem(PAPER_DB_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as PaperSnapshot;
    if (!v || !Array.isArray(v.trades)) return null;
    return v;
  } catch {
    return null;
  }
}

export function saveSnapshot(snap: PaperSnapshot, opts: { force?: boolean } = {}): boolean {
  /* 【2026-10-27 事故防护】台账腰斩的写入一律拒绝，除非显式 force。
   * 事故现场：荐股记录被覆盖成空后，本文件从 logs 重算出的 trades 也随之归零，
   *   于是「62 笔 → 0 笔」被原样写回，持仓记录一起消失。
   * 兜底口径：trades 只会随荐股批次累积；新值不到旧值一半（且旧值不少于 5 笔）
   *   判为上游数据异常，拒绝写入并告警。页面上的「重置」走 clearSnapshot（删 key），
   *   不经过这里，不受影响。 */
  if (!opts.force) {
    try {
      const raw = localStorage.getItem(PAPER_DB_KEY);
      if (raw) {
        const prev = JSON.parse(raw) as PaperSnapshot | null;
        const pn = prev && Array.isArray(prev.trades) ? prev.trades.length : 0;
        const nn = Array.isArray(snap.trades) ? snap.trades.length : 0;
        if (pn >= 5 && nn < pn / 2) {
          try {
            console.warn(
              '[paperAccount] 拒绝腰斩写入：现有 ' + pn + ' 笔 → 新 ' + nn + ' 笔（疑似上游荐股记录异常，原台账保留）'
            );
          } catch {
            /* 静默 */
          }
          return false;
        }
      }
    } catch {
      /* 读旧值失败就放行，不因防护本身挡住正常保存 */
    }
  }
  try {
    localStorage.setItem(PAPER_DB_KEY, JSON.stringify(snap));
    return true;
  } catch {
    /* 隐私模式 / 配额不足：静默（与项目既有惯例一致），但**不静默"看起来保存成功了"**——
     * 调用方据返回值决定是否提示"本次没能存下"。 */
    return false;
  }
}

/** 清空本机模拟仓台账（页面上的"重置"用；只删自己的 key） */
export function clearSnapshot(): void {
  try {
    localStorage.removeItem(PAPER_DB_KEY);
  } catch {
    /* 静默 */
  }
}

/** 从 `ss_recommend_logs` 原始 JSON 投影出本文件需要的日志（**只读**，不认识的结构一律丢弃） */
export function logsFromRaw(raw: unknown): PaperLog[] {
  if (!Array.isArray(raw)) return [];
  const out: PaperLog[] = [];
  for (const l of raw) {
    if (!l || typeof l !== 'object') continue;
    const o = l as { id?: unknown; time?: unknown; items?: unknown; random?: unknown };
    if (typeof o.id !== 'string' || !Number.isFinite(o.time) || !Array.isArray(o.items)) continue;
    const items: PaperLogItem[] = [];
    for (const it of o.items as unknown[]) {
      if (!it || typeof it !== 'object') continue;
      const q = it as { code?: unknown; name?: unknown; price?: unknown; tag?: unknown };
      if (typeof q.code !== 'string' || !/^\d{6}$/.test(q.code)) continue;
      if (!Number.isFinite(q.price)) continue;
      items.push({
        code: q.code,
        name: typeof q.name === 'string' ? q.name : q.code,
        price: q.price as number,
        tag: typeof q.tag === 'string' ? q.tag : ''
      });
    }
    if (items.length === 0) continue;
    out.push({ id: o.id, time: o.time as number, items, random: o.random === true });
  }
  return out;
}
