/**
 * src/engine-core/index.ts —— 引擎与页面**共用的同一份判据**（卡103 · P0）
 *
 * 【这一层只做两件事，不做第三件】
 *   ① 把现有纯函数原样 re-export（**不复制实现、不改阈值、不另立一套**）；
 *   ② 登记哪些能进 Node、哪些必须留在页面侧（补丁①：拆得动就拆，拆不动就留，禁硬搬）。
 *
 * 【为什么用 re-export 而不是把代码搬过来】
 *   搬一份 = 两个真源。页面改阈值、引擎没跟上，就是卡101 修过的「同一数字两处打架」。
 *   这里所有符号都指向 `src/lib/*` 原位实现，引擎（esbuild 打包）和页面（vite 打包）
 *   引用的是同一个源文件 —— 改一处，两边同时变。
 *
 * 【Node 侧红线】
 *   本文件及其 import 链在 **import 时不许碰** window / document / localStorage / sessionStorage。
 *   `scripts/engine/smoke.mjs` 在 Node 里空跑一遍就是为了钉死这条：
 *   谁哪天在模块顶层加了一句 localStorage，冒烟立刻红。
 */

/* ── 交易日历（引擎的"该不该跑"与页面完全同源） ── */
export { ymdLocal, isMarketHoliday, isTradingDay } from '../utils/tradingCalendar';

/* ── 竞价快照：计数与快照构造（纯函数，无 I/O） ── */
export { computeAuctionCounts, buildSnapshot } from '../lib/callAuction';
export type { AuctionQuote, AuctionCounts, CallAuctionSnapshot } from '../lib/callAuction';

/* ── 档位（竞价预判 / 情绪分位都靠它） ── */
export { regimeOfUpRatio } from '../lib/regimeConfig';

/* ── 影子仓推进（纯函数；读写函数**不在**这里，见 PAGE_ONLY） ── */
export { advancePaper } from '../lib/paperAccount';
export type { PaperSnapshot, PaperSnapshotTrade, PaperTrade, PaperStats } from '../lib/paperAccount';

/* ── 健康探头三类判据（阈值集中在 PROBE_FROZEN，只有一处） ── */
export {
  worstLevel,
  groupLevelOf,
  probeSignalDecay,
  probeDataHealth,
  probeDeviation,
  buildHealthReport,
  PROBE_FROZEN,
  PROBE_VERSION
} from '../lib/healthProbes';
export type { HealthLevel, ProbeGroup, HealthReport } from '../lib/healthProbes';

/* ── 【卡103 P1】行情取数用到的**解析口径**与代码表（同一份，引擎不另抄字段索引） ──
 *   解析函数本身是纯文本处理（不碰 DOM/存储），Node 可直接跑；
 *   真正的网络 I/O 由 `scripts/engine/lib/quotes.mjs` 适配（fetch 在 Node 与浏览器签名一致，
 *   但 UA/超时/批量中转策略不同，所以只在适配层分叉，解析与判据不分叉）。 */
export { parseTencentQuote, parseQuoteInto, toTxCode, marketOf } from '../data/api';
export { ALL_STOCKS } from '../data/stockList';

/* ── 【巡检】财务层（基本面因子的唯一取数口径）──
 *   纯 HTTP + 纯计算，无 DOM/存储 ⇒ NODE_SAFE。
 *   引擎作业 `scripts/engine/jobs/fundamentals.mjs` 用它产出每日快照；
 *   页面侧若要做基本面展示，也从这里 import，**不许再写第二份取数逻辑**。
 *   ⚠️ 只取数、只算，不下判决 —— 判决仍在 factorLedger / FACTOR-REGISTRY。 */
export {
  fetchFundamentals,
  fundamentalsAsOf,
  isKnownAt,
  roeOf,
  roaOf,
  grossMarginOf,
  debtRatioOf,
  accrualOf,
  revYoYOf,
  profitYoYOf,
  revenueCagrOf
} from '../lib/fundamentals';
export type { FinRow, FetchOpt } from '../lib/fundamentals';

/* ── 【巡检】资金层（北向持股 / 融资融券的唯一取数口径）──
 *   纯 HTTP + 纯计算，无 DOM/存储 ⇒ NODE_SAFE。
 *   引擎作业 `scripts/engine/jobs/fundflow.mjs` 用它产出每日快照；
 *   页面侧读快照（`src/lib/fundFlowSnapshot.ts`），**不许再写第二份取数逻辑**。
 *   ⚠️ 完整性校验 `latestCompleteMarginDate` 是这条链路的关键：
 *      两融「最新日」可能只入库了一部分（实测 2026-10-23 只有 2017 只 vs 4484 只），
 *      绕过它直接按最新日期取，拿到的就是残缺截面。 */
export {
  fetchNorthbound,
  fetchNorthboundFor,
  fetchNorthboundWithPrev,
  latestNorthboundDate,
  fetchMarginBalance,
  fetchMarginFor,
  latestCompleteMarginDate,
  marginCountOf,
  northboundChange,
  marginChange,
  marginAddsOnDip
} from '../lib/fundFlow';
export type { NorthboundHolding, MarginBalance } from '../lib/fundFlow';

/**
 * 必须留在页面侧的（补丁①「拆不动就留页面侧」的登记簿）
 *
 * 判据：函数体自身直接读写浏览器存储 / 依赖 DOM。这些**不进引擎**，
 * 引擎侧改用 `engine-data/` 里的磁盘件（P3 影子仓迁移时落地）。
 * 谁要把它们硬搬进 Node，冒烟会报 `page-only-imported`。
 */
export const PAGE_ONLY: { name: string; file: string; why: string }[] = [
  { name: 'loadCalls / saveAll / upsertSnapshot', file: 'src/lib/callAuctionStore.ts', why: 'localStorage（ss_call_auction_v1）' },
  { name: 'loadPaper / savePaper / clearPaper', file: 'src/lib/paperAccount.ts', why: 'localStorage（ss_paper_v1），由页面侧适配为磁盘读写' },
  { name: 'loadRegimeHist / saveRegimeHist', file: 'src/lib/regimeStore.ts', why: 'localStorage + 订阅' },
  { name: 'fetchWatchDay 的浏览器分支', file: 'src/lib/hotMoneyWatch.ts', why: '浏览器 fetch/CORS 与缓存策略；Node 侧另写取数适配，解析与判据仍共用' }
];

/** 引擎自检用：Node 侧允许的符号清单（smoke 逐个 import 并调用） */
export const NODE_SAFE: string[] = [
  'isTradingDay',
  'isMarketHoliday',
  'computeAuctionCounts',
  'buildSnapshot',
  'regimeOfUpRatio',
  'advancePaper',
  'worstLevel',
  'probeDataHealth',
  'probeSignalDecay',
  'probeDeviation',
  'fetchFundamentals',
  'fundamentalsAsOf',
  'isKnownAt',
  'roeOf',
  'roaOf',
  'grossMarginOf',
  'debtRatioOf',
  'accrualOf',
  'revYoYOf',
  'profitYoYOf',
  'fetchNorthbound',
  'fetchNorthboundWithPrev',
  'latestNorthboundDate',
  'fetchMarginBalance',
  'latestCompleteMarginDate',
  'marginCountOf',
  'northboundChange',
  'marginChange',
  'marginAddsOnDip'
];
