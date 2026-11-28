// 冰点期自选股盘点与优选（空仓期的替代动作）
//
// 设计前提：冰点期（全市场上涨占比 < 30%）不出全市场新票 —— 这是纪律。
// 但自选股里存的是"我们自己选出来的票"，空仓期不该空转：
//   A 面（现在）：用与荐股引擎同一套因子（技术/公司/政策/资金/位置）在自选池内排序，
//                回答"现在还强不强、谁最值得关注和推荐"
//   B 面（当初）：以加入价/荐股进场价为基准，回答"我们当初选得对不对"
//
// 口径纪律：所有打分函数全部从 recommend.ts 复用，绝不另写一套（避免界面与回测口径分裂）。
import type { IndustryStat, KlineBar, StockRow } from '../types';
import type { MoneyFlowItem } from '../data/api';
import type { TechSignals } from '../utils/indicators';
import { computeTech } from '../utils/indicators';
// 【2026-10-12】已验证过滤器：与荐股引擎走**同一份**注册表，防止两页各放各的
import { applyVerifiedFilters, type FilterDecision } from './verifiedFilters';
// 【2026-10-13】全市场选股池准入判据：只用来回答「这只票为什么不在池里」，**不改任何门**
import { poolDropReasons } from './stockPool';
import {
  buildSellPlan,
  buildVerdict,
  companyScoreOf,
  decideEntry,
  moneyScoreOf,
  policyScoreOfStock,
  positionScoreOf,
  techScoreOf,
  type EntryPlan,
  type MoneyScore,
  type SellPlan,
  type Verdict
} from './recommend';

/** 自选股元数据（加入时间/加入价），来自 localStorage `ss_watch_meta` */
export interface WatchMetaEntry {
  addedAt: number;
  addedPrice: number;
  targetPct: number;
}

/** 荐股记录里的"当初"：最近一次被推荐时的进场价、触发信号、指数点位 */
export interface OriginRecord {
  time: number;
  price: number;
  tag: string;
  idx?: number;
}

export type WatchTier = 'focus' | 'watch' | 'broken';

export interface WatchReviewRow {
  code: string;
  name: string;
  industry: string;
  price: number;
  pct: number;
  amount: number;
  turnover: number;
  volumeRatio: number;
  pe: number;
  pb: number;
  totalMv: number;
  /** 综合关注分（与荐股引擎同一公式：四层加权因子之和，位置分不参与；范围 0~100） */
  score: number;
  techScore: number;
  policyScore: number;
  companyScore: number;
  /** 250 日位置分（0-100，NaN=K线不足） */
  positionScore: number;
  /** 250 日价格分位 %（NaN=K线不足） */
  positionPct: number;
  moneyScore: number;
  money: MoneyScore;
  policyTheme: string;
  policyNote: string;
  entry: EntryPlan;
  sell: SellPlan | null;
  verdict: Verdict;
  tech: TechSignals | null;
  /** 当初的信号是否仍成立：true=仍在 / false=已切换 / null=无当初记录或K线不足 */
  signalOk: boolean | null;
  tier: WatchTier;
  reasons: string[];
  note: string;
  blurb: string;
  // ---- B 面：当初选得对不对 ----
  hasOrigin: boolean;
  addedPrice: number | null;
  addedAt: number | null;
  heldDays: number | null;
  /** 相对加入价的涨跌幅 % */
  retFromAdded: number | null;
  /** 同期跑赢/跑输上证指数 %（需要记录时指数点位） */
  excess: number | null;
  originTag: string | null;
  originAt: number | null;
  /* ---- 已验证过滤器（2026-10-12）----
   * 这只票是否被「已验证过滤器」挡下（如 PB>8）⇒ 不进 `focus` 档。
   * ⚠️ 空数组 = 没被挡。有值 = 被挡，且 `filterLabels` 给出依据（UI 直接显示，不另起文案）。
   * 产品灵魂：**被挡的票不能无声消失** —— 它照样出现在盘点里，只是标出来「因 X 不推荐」。 */
  blockedBy: FilterDecision[];
  /** 被挡原因的可读短名（如 ['PB>8 剔除']），供 UI 一句显示 */
  filterLabels: string[];
  /* ---- 是否在全市场选股池内（2026-10-13）----
   * 「不在池里」= ST/板块/资源/金融/高价 里命中了一条以上，`market.stocks` 根本不会包含它。
   * ⚠️ 判据来自 `lib/stockPool.ts`（唯一一处把规则翻成人话的地方），本文件不另判。
   * ⚠️ 空数组 = 在池内。有值 = **照样盘点**（用户自己加的票不许无声消失），
   *   但**不许挂 `focus`/当"优先推荐"**：荐股引擎永远不会选它们（池外），
   *   盘点页若推荐 = 同一个工具两页说法相反。 */
  outOfPool: string[];
}

export interface WatchReview {
  rows: WatchReviewRow[];
  focus: WatchReviewRow[];
  watch: WatchReviewRow[];
  broken: WatchReviewRow[];
  /** 最值得关注/推荐的那只 */
  pick: WatchReviewRow | null;
  /** pick 是否达到推荐标准（false = 仅相对最强，未达标，只作观察） */
  pickQualified: boolean;
  up: number;
  down: number;
  flat: number;
  avgPct: number;
  /** B 面汇总：有加入价的只数 / 其中盈利只数 / 平均收益 % / 平均超额 % */
  reviewed: number;
  correct: number;
  avgRet: number;
  avgExcess: number;
  excessN: number;
  indexPct: number;
  generatedAt: number;
  noData: string[];
}

export interface BuildWatchReviewInput {
  rows: StockRow[];
  barsMap: Map<string, KlineBar[]>;
  moneyMap: Map<string, MoneyFlowItem>;
  industries: IndustryStat[];
  meta: Record<string, WatchMetaEntry>;
  origins: Map<string, OriginRecord>;
  /** 当前上证指数点位（用于 B 面跑赢大盘对照） */
  idxNow: number | null;
  /** 因行情未匹配到而未纳入盘点的代码 */
  noData?: string[];
  cfg?: { wTech: number; wCompany: number; wPolicy: number; wMoney: number };
  now?: number;
}

const DEFAULT_CFG = { wTech: 0.32, wCompany: 0.28, wPolicy: 0.2, wMoney: 0.2 };

/** 250 日价格分位（%）：现价在近 250 个收盘价中的百分位 */
function positionPctOf(bars: KlineBar[], price: number): number {
  const closes = bars.map((b) => b.close).slice(-250);
  if (closes.length < 60 || !Number.isFinite(price) || price <= 0) return NaN;
  let rank = 0;
  for (const v of closes) if (v <= price) rank++;
  return Math.round((rank / closes.length) * 1000) / 10;
}

/** 位置分位 → 人话 */
function positionWord(pct: number): string {
  if (!Number.isFinite(pct)) return '数据不足';
  if (pct < 20) return '超跌区（易成价值陷阱）';
  if (pct <= 40) return '主升起涨区';
  if (pct <= 60) return '中位区';
  if (pct <= 80) return '偏高区';
  return '高位区（追高风险）';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 构建冰点期自选股盘点。
 * 全部为纯计算（K线/资金流/行业统计由调用方拉好后传入），便于用 Node 探针断言。
 */
export function buildWatchReview(input: BuildWatchReviewInput): WatchReview {
  const cfg = input.cfg ?? DEFAULT_CFG;
  const now = input.now ?? Date.now();
  const rows: WatchReviewRow[] = [];

  for (const s of input.rows) {
    const bars = input.barsMap.get(s.code) ?? null;
    const tech = bars ? computeTech(bars, s) : null;
    const money = moneyScoreOf(input.moneyMap.get(s.code) ?? null, s);
    const pol = policyScoreOfStock(s, input.industries);
    const techScore = tech ? techScoreOf(tech, s) : 50;
    const companyScore = companyScoreOf(s);
    const positionScore = bars ? positionScoreOf(bars, s.price) : NaN;
    const positionPct = bars ? positionPctOf(bars, s.price) : NaN;
    // 【2026-10-01 与荐股引擎同步移除位置分】位置分只有 5 个离散取值、五档后段收益全为负（无区分度），
    // 拿掉后甜区口径下「每天取前 5 只」每笔 +0.315% → +0.397%、后段 +0.006%（≈0，不成立）→ +0.207%（成立）。
    // 证据：scripts/probe-timing.mjs → reports/timing-*.md。位置分仍作为展示信息保留（见下方 reasons 的"位置"）。
    //
    // 【2026-10-01 与荐股引擎同步移除未验证三层权重】公司分/政策分/资金分从未被验证过
    //   （外部独立复现报告：无公开逐日历史；本机 probe-unverified.mjs：用活跃度代理复刻 0.32/0.68 权重，
    //   前段 −0.115% / 后段 −0.098% 两段同向为负，比什么都不挑还差；拿掉后两段同向改善 +0.108%）。
    //   ⚠️ 两处必须同改 —— 曾经出现过"荐股页改了、盘点页没改，同一只票两页两个分数"，
    //   所以本文件与 RecommendTab.tsx 的打分公式必须逐字对应。
    //   公司分/政策分/资金分仍计算并在 reasons 里展示，但不再参与 score。
    const score = Math.round(Math.max(0, Math.min(100, techScore * 1.0)));

    // 进场计划与卖出计划：与荐股卡片同一引擎（"推荐"要给得出买入价/止损价）
    const entry = decideEntry(s, tech ?? fallbackTech(s), bars ?? undefined);
    const sell = tech && bars ? buildSellPlan(bars, s, tech, entry) : null;
    const verdict = buildVerdict(s, tech ?? fallbackTech(s));

    // ---- B 面：加入价 + 当初的荐股记录 ----
    const m = input.meta[s.code];
    const origin = input.origins.get(s.code) ?? null;
    const addedPriceRaw = m && Number.isFinite(m.addedPrice) && m.addedPrice > 0 ? m.addedPrice : null;
    const addedPrice = addedPriceRaw ?? (origin && Number.isFinite(origin.price) && origin.price > 0 ? origin.price : null);
    const addedAt = m && Number.isFinite(m.addedAt) ? m.addedAt : origin ? origin.time : null;
    const retFromAdded =
      addedPrice && Number.isFinite(s.price) && s.price > 0 ? (s.price / addedPrice - 1) * 100 : null;
    const heldDays = addedAt ? Math.floor((now - addedAt) / DAY_MS) : null;
    // 超额收益基准：优先用记录时的指数点位；没有则退化用"当前指数近5日涨跌"不可得 → 不做对照
    const idxPnl = origin?.idx && input.idxNow ? (input.idxNow / origin.idx - 1) * 100 : NaN;
    const excess =
      retFromAdded !== null && Number.isFinite(idxPnl) ? retFromAdded - idxPnl : null;
    const signalOk = origin && tech ? origin.tag === entry.tag : null;

    // ---- 分档：已走坏（硬规则）/ 可继续关注 / 观察 ----
    const belowAll = tech ? !tech.aboveMa20 && !tech.aboveMa60 : false;
    const dead = tech ? tech.macdCross === 'death' : false;
    const brokeStop = retFromAdded !== null && retFromAdded <= -10; // 跌破 -10% 止损纪律
    let tier: WatchTier;
    if (brokeStop || (tech !== null && belowAll && dead)) {
      tier = 'broken';
    } else if (
      score >= 60 &&
      tech !== null &&
      (tech.aboveMa20 || tech.macdCross === 'gold') &&
      entry.mode !== 'watch'
    ) {
      tier = 'focus';
    } else {
      tier = 'watch';
    }

    /* 【2026-10-12】已验证过滤器闸 —— 与荐股引擎走**同一份**注册表（`verifiedFilters.ts`）。
     * ⚠️ 此前自选盘点**完全没有这道闸**（它不走 `buildOut`），
     *   与荐股主路径不一致 ⇒ 同一只 PB>8 的票，荐股页挡、盘点页放行，两页自相矛盾。
     * 处置：命中即**降档到 `watch`**（观察），**不降 `broken`** ——
     *   「走坏」（均线破位+死叉）与「估值贵」是两件事，混在一起会让用户误判。
     * ⚠️ 仍保留在清单里（不删除）—— 用户自己加的票，不该被系统悄悄抹掉。 */
    const blockedBy = applyVerifiedFilters(s);
    /* 【2026-10-13】池外标记：这只票在全市场选股池之外（金融/高价/ST/板块/资源类）。
     * 处置与 `blockedBy` 同形：**降档到 `watch`（观察），不降 `broken`、也不删除** ——
     *   「不在选股池」（我们不会选它）与「走坏」（趋势破了）是两件事，混在一起用户会误判。
     * ⚠️ 必须降档：荐股引擎永远选不到池外票，盘点页若把它标成"优先推荐"，
     *   用户会以为引擎改了口径 —— 同一个工具两页说法必须一致。 */
    const outOfPool = poolDropReasons(s.code, s.name, s.industry, s.price);
    if ((blockedBy.length > 0 || outOfPool.length > 0) && tier === 'focus') {
      tier = 'watch';
    }
    const filterLabels = blockedBy.map((b) => b.label);

    // ---- 理由与人话 ----
    const reasons: string[] = [];
    if (tech) {
      const bits: string[] = [];
      if (tech.macdCross === 'gold') bits.push('MACD金叉');
      if (tech.kdjCross === 'gold') bits.push('KDJ金叉');
      if (tech.maAlign) bits.push('均线多头');
      if (tech.breakHigh) bits.push('放量突破20日高');
      if (tech.aboveMa60) bits.push('站上MA60');
      else if (tech.aboveMa20) bits.push('站上MA20');
      if (tech.macdCross === 'death') bits.push('MACD死叉');
      if (!tech.aboveMa20) bits.push('跌破MA20');
      if (Number.isFinite(tech.rsi)) bits.push('RSI ' + tech.rsi.toFixed(0));
      reasons.push('技术：' + (bits.join('·') || '中性'));
    } else {
      reasons.push('技术：历史K线不足（约需 60 根以上），本次不参与打分');
    }
    reasons.push('资金：' + money.note);
    reasons.push('政策：' + (pol.score >= 60 ? pol.theme : '政策直接催化有限（按行业景气与公司面评估）'));
    reasons.push('位置：' + (Number.isFinite(positionPct) ? positionPct + '%（' + positionWord(positionPct) + '）' : '数据不足'));
    /* 池外原因也进 reasons：只挂在 chip 上不够 —— 被选成 `pick` 时那块面板只渲染 reasons，
     * 用户看不到 chip 就不知道"为什么它不在池里"。 */
    if (outOfPool.length > 0) reasons.push('不在全市场选股池：' + outOfPool.join('、') + '（荐股引擎不会选它，仅作自选盘点）');
    reasons.push('信号：' + entry.tag + '（' + entry.advice + '）');
    if (retFromAdded !== null) {
      reasons.push(
        '加入以来：' + (retFromAdded >= 0 ? '+' : '') + retFromAdded.toFixed(1) + '%' +
          (excess !== null ? '，' + (excess >= 0 ? '跑赢' : '跑输') + '上证 ' + Math.abs(excess).toFixed(1) + '%' : '')
      );
    }

    const note =
      tier === 'broken'
        ? brokeStop
          ? '已跌破 -10% 止损纪律，逻辑证伪，建议从自选池清出'
          : '均线下方且 MACD 死叉，趋势走坏，不再符合选股逻辑'
        : tier === 'focus'
          ? '现价仍在均线上方、资金与位置配合，是这批自选里优先关注/推荐的标的'
          : '暂不符合推荐条件，留在池中观察';

    const blurb =
      s.name +
      '：' +
      (tech ? (tech.macdCross === 'gold' ? 'MACD金叉' : dead ? 'MACD死叉' : 'MACD中性') : 'K线不足') +
      '，' +
      (tech && tech.aboveMa20 ? '站上MA20' : 'MA20下方') +
      '，资金' +
      (Number.isFinite(money.mainRatio) ? (money.mainRatio >= 0 ? '净流入 ' : '净流出 ') + Math.abs(money.mainRatio).toFixed(1) + '%' : '未获取');

    rows.push({
      code: s.code,
      name: s.name,
      industry: s.industry || '未知行业',
      price: s.price,
      pct: s.pct,
      amount: s.amount,
      turnover: s.turnover,
      volumeRatio: s.volumeRatio,
      pe: s.pe,
      pb: s.pb,
      totalMv: s.totalMv,
      score,
      techScore,
      policyScore: pol.score,
      companyScore,
      positionScore,
      positionPct,
      moneyScore: money.score,
      money,
      policyTheme: pol.theme,
      policyNote: pol.note,
      entry,
      sell,
      verdict,
      tech,
      signalOk,
      tier,
      reasons,
      note,
      blurb,
      hasOrigin: origin !== null,
      addedPrice,
      addedAt,
      heldDays,
      retFromAdded,
      excess,
      originTag: origin?.tag ?? null,
      originAt: origin?.time ?? null,
      blockedBy,
      filterLabels,
      outOfPool
    });
  }

  // 排序：关注分降序（同分按成交额，保证大白马优先出现在前面）
  rows.sort((a, b) => b.score - a.score || b.amount - a.amount);

  return summarize(rows, input.noData ?? [], now);
}

/** 汇总：由分档后的 rows 算出三档清单、pick 与全部统计。
 *  buildWatchReview 与 pruneWatchReview 共用这同一套口径，防止两处各算各的。 */
function summarize(rows: WatchReviewRow[], noData: string[], now: number): WatchReview {
  const focus = rows.filter((r) => r.tier === 'focus');
  const watch = rows.filter((r) => r.tier === 'watch');
  const broken = rows.filter((r) => r.tier === 'broken');
  const pick = focus[0] ?? watch[0] ?? null;

  const up = rows.filter((r) => r.pct > 0).length;
  const down = rows.filter((r) => r.pct < 0).length;
  const flat = rows.length - up - down;
  const avgPct = rows.length ? rows.reduce((s, r) => s + (Number.isFinite(r.pct) ? r.pct : 0), 0) / rows.length : NaN;

  const settled = rows.filter((r) => r.retFromAdded !== null);
  const correct = settled.filter((r) => (r.retFromAdded ?? 0) > 0).length;
  const avgRet = settled.length ? settled.reduce((s, r) => s + (r.retFromAdded ?? 0), 0) / settled.length : NaN;
  const withExcess = rows.filter((r) => r.excess !== null);
  const avgExcess = withExcess.length ? withExcess.reduce((s, r) => s + (r.excess ?? 0), 0) / withExcess.length : NaN;

  return {
    rows,
    focus,
    watch,
    broken,
    pick,
    pickQualified: focus.length > 0,
    up,
    down,
    flat,
    avgPct,
    reviewed: settled.length,
    correct,
    avgRet,
    avgExcess,
    excessN: withExcess.length,
    indexPct: NaN,
    generatedAt: now,
    noData
  };
}

/** 从已有盘点快照中移除某只票：用户点「移出自选」后同步修剪，
 *  已走坏/观察/可关注清单与"最值得关注"立即同步，不必重新盘点。
 *  纯函数：返回新快照，不改入参；票本来就不在时原样返回。 */
export function pruneWatchReview(review: WatchReview, code: string): WatchReview {
  const rows = review.rows.filter((r) => r.code !== code);
  if (rows.length === review.rows.length) return review;
  return summarize(rows, review.noData.filter((c) => c !== code), review.generatedAt);
}

/** K线缺失时的占位技术信号：只用于让 decideEntry/buildVerdict 不崩，不参与打分 */
function fallbackTech(s: StockRow): TechSignals {
  const p = Number.isFinite(s.price) ? s.price : 0;
  return {
    macdCross: null,
    kdjCross: null,
    rsi: NaN,
    ma5: p,
    ma10: p,
    ma20: p,
    ma60: p,
    dif: NaN,
    dea: NaN,
    hist: NaN,
    kVal: NaN,
    dVal: NaN,
    jVal: NaN,
    maAlign: false,
    aboveMa20: false,
    aboveMa60: false,
    breakHigh: false,
    limitState: 'none',
    chg60d: NaN,
    volumeSurge: NaN
  };
}
