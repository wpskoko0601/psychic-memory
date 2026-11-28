#!/usr/bin/env node
/**
 * scripts/forward-log.mjs —— 红萝卜 第五步：前向记录（真实跟踪，非回测）
 *
 * 【干什么】
 *   定死一个口径，从「提交日下一个交易日」起记满 60 个交易日（约三个月），
 *   用真实未来行情结算，三个月后拿真实结果判断是否有效。绝不用回测数字替代真实结果。
 *
 * 【口径 —— 2026-10-12 修正：从「写死字面量」改为「取自唯一真源」，与线上一字不差】
 *   - 池子：当日候选池（由 `scripts/forward-auto.mjs` 从线上页面采集，每只带 tech 信号）。
 *   - 取样：**取综合分第 P20~40 百分位**（`pickBand`，**不是取最高分**）；
 *           只数 `TOP_N`(5) · 持有 `HOLD_DAYS`(5) · 技术分区间 `TECH_BAND_MIN~MAX`(50~999)。
 *           ⚠️ 原口径「取最高分前 10 名 / 持有 10 日」与线上不一致、且已被本项目自己证伪 ⇒ 已修正。
 *   - 卖出：持有满 HOLD_DAYS 个交易日收盘卖；期间触及 −8% 止损的，次日开盘价卖。
 *   - 成本：ROUND_TRIP_COST（0.202% 往返，唯一真源）。
 *   - 剔除：次日（买入日）一字板不计入（口径同 2.5）。
 *   - 不许改前四步已定符号/权重（除非触 §7.3.2 重估周期）。
 *   - 上述常量**全部取自** `src/lib/paramLock.ts` / `recSettle.ts` / `recommend.ts`，本脚本不写字面量。
 *
 * 【落盘格式（§7.3.3 写死）】
 *   _cache/forward/YYYY-MM-DD.json —— 单日记录：
 *     { date, pool_size, picks:[{code,name,score,rank}], buy_date, sell_due_date,
 *       buy_price, sell_price, net_return, excess_vs_pool, stopped_out, excluded? }
 *   _cache/forward/index.csv —— 汇总（追加一行 / 结算时改写该行）：
 *     date, picks_n, avg_net_return, pool_avg_net_return, excess
 *   _cache/forward/YYYY-MM-DD.pool.json —— 侧车：当日完整池（结算算基准 pool_avg 用，不计入 check 校验对象）。
 *
 * 【命令】
 *   init                                  建 _cache/forward/ 与 index.csv 表头
 *   gen <YYYY-MM-DD> --pool <pool.json>   生成某交易日的前 10 名记录（买入日字段填，结算字段留 null）
 *   settle [<YYYY-MM-DD>] [--kline <dir>] 结算所有到期（sell_due_date<=日期）且未结算的记录
 *   check                                 校验所有 JSON 字段完整 + index.csv 行数一致（退出码 0/1）
 *   status                                打印进度（已生成/已结算/剩余交易日）
 *   schedule [--commit <YYYY-MM-DD>]      打印起算日 / 结束日（判定日）
 *
 * 【gen 的 pool.json 契约（生产路径）】
 *   数组，每元素 { code, name, pct?, tech }，tech 为 TechSignals（与 src/utils/indicators 同构）。
 *   由当日实盘推荐导出（即 RecommendTab 当前池的 code/name/pct/tech）。
 *
 *   另提供 --from-kline <dir> [--asof <date>] 模式：从日K缓存算 tech（仅用于 mechanics 自检，不进真实台账）。
 *
 * 【说明】本脚本全部只读 src/、不写 dist/publish；是第五步的台账工具，不是选股算法本身。
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

/* ESM 里没有 require —— node:sqlite 只能用 CJS require 载入，故造一个（同一进程内建） */
const requireCjs = createRequire(import.meta.url);

const ROOT = path.resolve(import.meta.dirname, '..');
const FWD_DIR = path.join(ROOT, '_cache', 'forward');
const INDEX_CSV = path.join(FWD_DIR, 'index.csv');
const DEFAULT_KLINE = path.join(ROOT, '_cache', 'long-kline');
/* ⚠️⚠️ 2026-10-12 口径修正（原为字面量 `HOLD_TD=10` / `TOP_N=10`，取样 = 取最高分前 10 名）
 *
 *   原口径与本项目**线上实际用的方法不一致** —— 线上走 `src/lib/paramLock.ts`：
 *     · 取样 = `pickBand` 取 **P20~40 百分位**（**不是取最高分**；「取最高分」实测落在随机分布的 0.0 百分位，是最差选择）
 *     · 只数 = `TOP_N`(5) · 持有 = `HOLD_DAYS`(5) · 技术分区间 = `TECH_BAND_MIN`(50) ~ `TECH_BAND_MAX`(999)
 *   ⇒ 继续按原口径记，等于**天天跟踪一个本项目自己已证伪、且线上早已不用的方法**，白跑。
 *   ⇒ 现全部**从唯一真源取值**（`paramLock` / `recSettle` / `recommend`），不写字面量 —— 与 audit C21 同一纪律。
 *   留痕：`FACTOR-REGISTRY.md` §四o 口径修正 + `INSPECTOR-LOG.md`。 */
const STOP_PCT = -0.08;             // §7.3.1 触及 −8% 止损（不变）
const RECORD_TD = 60;               // §7.3.5 记满 60 个交易日（不变）
const COMMIT_DEFAULT = '2026-10-08'; // 本步提交日（用于推算起算日）
/* index.csv 表头（2026-10-12 加 `kind` 列）——
 *   `rec`     = 非采集模式（按真实流程跑）的那一天 —— 进成绩单；
 *              ⚠️ **picks 不是页面实际出票名单**：`cmdGen` 从当日全池按技术分带 + P20~40
 *                 复算出来（见本文件 268 行起）。页面真实写下的是 `ss_recommend_logs`，
 *                 两者 11-09 实测票完全不同（5 只 vs 3 只）。差异由 probe-forward ⑧ 逐日对拍可见。
 *              改这个血缘 = 改成绩单数据源，属预注册范围，**不许在巡检里悄悄改**；
 *   `collect` = **未出票日**（冰点期等）的对照记录：记的是"**若按同一规则出票会买什么**"。
 * ⚠️ 两者**必须分开统计**：`collect` 是研究对照，**不是战绩**，
 *   绝不许混进成绩单 / 判定口径（甲方 2026-10-12 明确要求「未出票日的票 ≠ 推荐战绩」）。
 * 【为什么要记 collect】冰点期按纪律不出票 ⇒ 早 return ⇒ 池子不构造 ⇒ 台账在冷市里**永远是空的**，
 *   白等 60 个交易日。而「冰点期到底该不该出票」（`REGIME_MAP.emitStocks` 悬置）缺的正是这段数据。 */
const INDEX_HEADER = 'date,kind,picks_n,avg_net_return,pool_avg_net_return,excess';

async function bundle(entrySrc, name) {
  const res = await build({
    stdin: { contents: entrySrc, resolveDir: ROOT, loader: 'ts' },
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent'
  });
  const f = path.join(os.tmpdir(), '_ss_fwd_' + name + '_' + process.pid + '.cjs');
  fs.writeFileSync(f, res.outputFiles[0].text, 'utf8');
  const mod = (await import('file:///' + f.replace(/\\/g, '/'))).default ?? {};
  try { fs.unlinkSync(f); } catch { /* */ }
  return mod;
}

const rec = await bundle(
  "export { techCompositeIC, techActsIC, TECH_IC_WEIGHTS, TECH_BAND_MIN, TECH_BAND_MAX } from './src/lib/recommend';\n" +
  "export { ROUND_TRIP_COST, HOLD_DAYS } from './src/lib/recSettle';\n" +
  "export { TOP_N, PICK_BAND_LO, PICK_BAND_HI, pickBand } from './src/lib/paramLock';\n" +
  "export { isTradingDay, ymdLocal } from './src/utils/tradingCalendar';\n" +
  "export { limitDetectOf } from './src/utils/flags';\n" +
  "export { computeTechSeries, techAt } from './src/utils/indicators';\n",
  'fwd'
);
const {
  techCompositeIC, techActsIC, TECH_IC_WEIGHTS, TECH_BAND_MIN, TECH_BAND_MAX,
  ROUND_TRIP_COST, HOLD_DAYS,
  TOP_N: PK_TOP_N, PICK_BAND_LO, PICK_BAND_HI, pickBand,
  isTradingDay, ymdLocal, limitDetectOf, computeTechSeries, techAt
} = rec;

/* ---- 与线上一字不差的口径（唯一真源：`src/lib/paramLock.ts` / `recSettle.ts` / `recommend.ts`）---- */
const HOLD_TD = HOLD_DAYS;              // 持有交易日数
const TOP_N = PK_TOP_N;                 // 只数
const BAND = { lo: PICK_BAND_LO, hi: PICK_BAND_HI, min: TECH_BAND_MIN, max: TECH_BAND_MAX };
if (
  !Number.isFinite(HOLD_TD) || !Number.isFinite(TOP_N) || typeof pickBand !== 'function' ||
  !Number.isFinite(BAND.lo) || !Number.isFinite(BAND.hi) ||
  !Number.isFinite(BAND.min) || !Number.isFinite(BAND.max)
) {
  console.error('[forward-log] 口径常量未取到 —— paramLock/recSettle/recommend 的导出是否变了？');
  process.exit(2);
}
console.log(`[forward-log] 口径（取自唯一真源）：取样 P${BAND.lo}~${BAND.hi} · 只数 ${TOP_N} · 持有 ${HOLD_TD} 日 · 技术分 ${BAND.min}~${BAND.max} · 往返成本 ${ROUND_TRIP_COST}%`);

// ---------- 日期工具（基于项目交易日历） ----------
function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function nextTradingDay(d) { let x = addDays(d, 1); while (!isTradingDay(x)) x = addDays(x, 1); return x; }
function prevTradingDay(d) { let x = addDays(d, -1); while (!isTradingDay(x)) x = addDays(x, -1); return x; }
function addTradingDays(d, n) { let x = d; for (let i = 0; i < n; i++) x = nextTradingDay(x); return x; }
function ymd(d) { return ymdLocal(d); }
function codeToKlineName(code) {
  // 池里可能是 sh600519 / 600519；缓存文件名是裸 6 位
  const m = String(code).match(/\d{6}/);
  return m ? m[0] + '.json' : code + '.json';
}

// ---------- 读取 kline 缓存 ----------
/* ⚠️ 2026-11-03 加数据库回退（成绩单断档真因，别再改回去）：
 *   `_cache/long-kline/` 只剩 53 个**旧格式**文件（{t,src,fqt,pages}，没有 bars 字段），
 *   而 `loadKline` 只认 `d.bars` ⇒ 前向台账每笔都判 `no-kline`，
 *   10-26 那批 5 只全被标 `unsettleable` ⇒ `eff=0` ⇒ 成绩单永远是空的。
 *   项目真正的日K早已迁进 `data/quant_data.db`（signal_quote 4955 只 / 1993~2026，
 *   另 adj_factor 4716 只）⇒ 缓存读不到时**回退查库**，用不复权价 × 当日复权因子还原后复权序列
 *   （与旧 hfq 缓存同口径：只算「买入日开盘 → 到期日收盘」的比值，因子同日约掉）。
 *   ⚠️ 只读打开，绝不写库；node:sqlite 为内置实验特性，取不到就返回 null（不抛）。 */
let _dbCache = null;
function openDb() {
  if (_dbCache !== null) return _dbCache;
  try {
    const { DatabaseSync } = requireCjs('node:sqlite');
    _dbCache = new DatabaseSync(path.join(ROOT, '..', 'data', 'quant_data.db'), { readOnly: true });
  } catch { _dbCache = false; }
  return _dbCache || null;
}
function loadKlineFromDb(code) {
  const db = openDb();
  if (!db) return null;
  const m = String(code).match(/\d{6}/);
  if (!m) return null;
  const c = m[0];
  try {
    const rows = db.prepare(
      'select q.trade_date d, q.open o, q.high h, q.low l, q.close c, ' +
      '(select a.factor from adj_factor a where a.code=q.code and a.date<=q.trade_date order by a.date desc limit 1) f ' +
      'from signal_quote q where q.code=? order by q.trade_date'
    ).all(c);
    if (!rows.length) return null;
    const map = new Map();
    for (const r of rows) {
      const f = Number.isFinite(r.f) && r.f > 0 ? r.f : 1;
      map.set(r.d, { date: r.d, open: r.o * f, high: r.h * f, low: r.l * f, close: r.c * f });
    }
    return map;
  } catch { return null; }
}
function loadKline(code, klineDir) {
  const fp = path.join(klineDir, codeToKlineName(code));
  if (fs.existsSync(fp)) {
    try {
      const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const bars = Array.isArray(d) ? d : (d.bars || []);
      if (bars.length) {
        const map = new Map();
        for (const b of bars) map.set(b.date, b);
        return map; // date -> bar
      }
    } catch { /* 落到库回退 */ }
  }
  return loadKlineFromDb(code);
}

// ---------- 一字板判定（买入日剔除，口径同 2.5） ----------
// 缓存 bar 无 preClose → 用「前一根 bar 的 close」当昨收。
function isOneLimitBoard(bar, prevBar, code, name) {
  if (!bar || !Number.isFinite(bar.open) || !Number.isFinite(bar.close)) return false;
  if (!prevBar || !Number.isFinite(prevBar.close)) return false;
  const lim = (typeof limitDetectOf === 'function') ? limitDetectOf(code, name) : NaN;
  if (!Number.isFinite(lim)) return false;
  const pct = (bar.close / prevBar.close - 1) * 100;
  const locked = (pct >= Math.abs(lim) - 0.01);          // 一字板通常为涨停；跌停不构成本口径的"买不到"
  return locked && bar.open === bar.close && bar.high === bar.low; // 开=收=高=低 → 封死
}

// ---------- 单笔净收益（买入日 open → 卖出价，扣往返成本） ----------
// ⚠️ ROUND_TRIP_COST 在 recSettle 里是以 **%** 表达的（0.202 = 0.202%），故此处 /100。
//    （与 weight-ic / dataset-ab 同源：均先 /100 再扣。）
const COST_FRAC = ROUND_TRIP_COST / 100;
function netReturnOf(buyBar, sellBar) {
  if (!buyBar || !sellBar || !Number.isFinite(buyBar.open) || !Number.isFinite(sellBar.close)) return null;
  return sellBar.close / buyBar.open - 1 - COST_FRAC;
}

// 计算某 code 在 [buyDate, sellDueDate] 窗口的净收益 + 是否止损 + 是否被一字板剔除
function settleOnePosition(code, name, buyDateStr, sellDueDateStr, klineDir) {
  const km = loadKline(code, klineDir);
  if (!km) return { ok: false, reason: 'no-kline' };
  const buyBar = km.get(buyDateStr);
  if (!buyBar) return { ok: false, reason: 'no-buy-date' };
  const prevBuyDate = ymd(prevTradingDay(parseYmd(buyDateStr)));
  const prevBuyBar = km.get(prevBuyDate);
  if (isOneLimitBoard(buyBar, prevBuyBar, code, name)) return { ok: true, excluded: true };
  // 收集窗口内交易日 bar（含买入日与到期日）
  const seq = [];
  let cur = parseYmd(buyDateStr);
  const end = parseYmd(sellDueDateStr);
  while (cur <= end) {
    if (isTradingDay(cur)) {
      const b = km.get(ymd(cur));
      if (b) seq.push(b);
    }
    cur = addDays(cur, 1);
  }
  if (seq.length === 0) return { ok: false, reason: 'no-window-bars' };
  const buyOpen = buyBar.open;
  const stopLine = buyOpen * (1 + STOP_PCT);
  let stopped = false;
  let sellBar = km.get(sellDueDateStr);
  // 止损扫描：从买入日次日起到到期日，任一 low <= 止损线 → 次日开盘卖
  for (let i = 1; i < seq.length; i++) {
    if (seq[i].low <= stopLine) {
      stopped = true;
      const sellDate = parseYmd(seq[i].date);
      const nextOpenDate = nextTradingDay(sellDate);
      const nb = km.get(ymd(nextOpenDate));
      sellBar = nb || km.get(sellDueDateStr);
      break;
    }
  }
  const nr = netReturnOf(buyBar, sellBar);
  if (nr === null) return { ok: false, reason: 'no-sell-price' };
  /* 次日涨跌（成绩单 §6.1 口径）：荐股日（= 买入日的前一交易日）收盘 → 次日（买入日）收盘，**不复权、未扣费**。
   * 与前端「历史荐股记录」同一口径（前端用不复权日K；此处用 hfq 日K，除权日会有极小差异，已在预注册里写明）。
   * 仅作过程观测（S2），**不进通过条件**。 */
  const nextDayReturn = (prevBuyBar && Number.isFinite(prevBuyBar.close) && prevBuyBar.close > 0)
    ? (buyBar.close / prevBuyBar.close - 1) * 100
    : null;
  return { ok: true, excluded: false, stopped_out: stopped, buy_price: buyBar.open, sell_price: sellBar.close, net_return: nr, next_day_return: nextDayReturn };
}

// ---------- init ----------
function cmdInit() {
  fs.mkdirSync(FWD_DIR, { recursive: true });
  if (!fs.existsSync(INDEX_CSV)) {
    fs.writeFileSync(INDEX_CSV, INDEX_HEADER + '\n', 'utf8');
    console.log('created', INDEX_CSV);
  } else {
    console.log('exists', INDEX_CSV);
  }
}

// ---------- gen ----------
function cmdGen(dateStr, poolPath, klineDir, fromKline, kind = 'rec') {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) { console.error('bad date', dateStr); process.exit(2); }
  if (kind !== 'rec' && kind !== 'collect') { console.error('bad kind (rec|collect):', kind); process.exit(2); }
  const dateD = parseYmd(dateStr);
  if (!isTradingDay(dateD)) { console.error('not a trading day:', dateStr); process.exit(2); }

  let pool;
  if (fromKline) {
    pool = poolFromKline(klineDir, dateStr);
  } else {
    if (!poolPath) { console.error('gen requires --pool <pool.json> (or --from-kline <dir>)'); process.exit(2); }
    pool = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
  }
  if (!Array.isArray(pool) || pool.length === 0) { console.error('empty pool'); process.exit(2); }

  // 池内触发比例 poolPrev（与 RecommendTab 同口径）
  const prev = new Array(TECH_IC_WEIGHTS.length).fill(0);
  let n = 0;
  for (const s of pool) {
    const tech = s.tech || {};
    const acts = techActsIC(tech, { code: s.code, name: s.name, pct: s.pct });
    for (let i = 0; i < acts.length; i++) prev[i] += acts[i];
    n++;
  }
  const poolPrev = prev.map((c) => (n ? c / n : 0));

  // 评分 + 排名
  const scored = pool.map((s) => {
    const stock = { code: s.code, name: s.name, pct: s.pct };
    const score = techCompositeIC(s.tech || {}, stock, poolPrev);
    return { code: s.code, name: s.name, score };
  }).sort((a, b) => (b.score - a.score) || (a.code < b.code ? -1 : 1));

  /* ① 技术分区间过滤 —— 与线上同源。`score` 就是线上的 `factors.tech`，
   *    线上在 RecommendTab 634/637 行做同一件事（`factors.tech < c.minTech` / `>= c.maxTech`）。 */
  const inBand = scored.filter((s) => s.score >= BAND.min && s.score <= BAND.max);
  /* ② 取样 = 取第 P20~40 百分位（**不是取最高分**，理由见 `paramLock.pickBand` 注释）。
   *    ⚠️ 池子太小装不下 TOP_N 时 pickBand 会少取 —— 与线上"宁可少推也不退回取最高分"同一语义。 */
  const { picked } = pickBand(inBand, TOP_N);
  const picks = picked.map((s, i) => ({
    code: s.code, name: s.name, score: s.score, rank: i + 1,
    // 结算字段一律显式置位（买入日：null / false），保证 check 永不因「字段缺失」误判
    buy_price: null, sell_price: null, net_return: null, excess_vs_pool: null,
    // 成绩单（§6.1）：次日涨跌（荐股日收盘→次日收盘，%）；结算时填
    next_day_return: null,
    stopped_out: false, excluded: false
  }));

  const buyDate = ymd(nextTradingDay(dateD));
  const sellDue = ymd(addTradingDays(parseYmd(buyDate), HOLD_TD));

  // 全池记账快照（含未进技术分带的票，才能算全池 IC）
  const universe = scored.map((s) => ({ code: s.code, name: s.name, score: s.score }));

  const rec = {
    date: dateStr,
    /* ⚠️ 「这是什么性质的一天」——`rec`=真实推荐 / `collect`=未出票日的对照记录。
     *   结算、统计、判定**一律按它分流**，不许只看 date。 */
    kind,
    pool_size: pool.length,
    picks,
    /* 【2026-11-27 1.1.170】全池记账：把当日池内每只票的 score 存下来。
     * 目的不是展示，而是拿到「每日 N 只 × 未来 H 日收益」的完整样本，才算得出真 IC。
     * 此前只记 5 只 → 一周只有 5 个 IC 样本，任何结论都不可信（实测 15 条台账、
     * 10 条已结算，均值 +0.78% 完全无法判定策略好坏）。 */
    universe,
    buy_date: buyDate,
    sell_due_date: sellDue,
    buy_price: null,
    sell_price: null,
    net_return: null,
    excess_vs_pool: null,
    /* 成绩单 §6.1：当日同池基准（全池等权）。5 日与次日各一个，结算时填 —— 
     * 存进记录是为了让健康日报不必重读全池日K（口径单源，见 forward-log settle）。 */
    pool_net_avg: null,
    pool_next_day_avg: null,
    stopped_out: false
  };
  const recPath = path.join(FWD_DIR, dateStr + '.json');
  fs.mkdirSync(FWD_DIR, { recursive: true });
  fs.writeFileSync(recPath, JSON.stringify(rec, null, 2) + '\n', 'utf8');
  // 侧车：完整池（结算算基准用）
  fs.writeFileSync(path.join(FWD_DIR, dateStr + '.pool.json'), JSON.stringify(pool, null, 2) + '\n', 'utf8');

  // index.csv 追加一行（买入日：收益字段留空）
  appendIndexRow([dateStr, kind, String(picks.length), '', '', '']);
  console.log(`gen ${dateStr} [${kind}]: pool=${pool.length} picks=${picks.length} buy=${buyDate} due=${sellDue}`);
}

// 从 kline 缓存算 tech（mechanics 自检用；需要 indicators 可用）
function poolFromKline(klineDir, asof) {
  if (typeof computeTechSeries !== 'function' || typeof techAt !== 'function') {
    console.error('indicators not available for --from-kline'); process.exit(2);
  }
  const files = fs.readdirSync(klineDir).filter((f) => f.endsWith('.json'));
  const pool = [];
  for (const f of files) {
    const code = f.replace(/\.json$/, '');
    const d = JSON.parse(fs.readFileSync(path.join(klineDir, f), 'utf8'));
    const bars = Array.isArray(d) ? d : (d.bars || []);
    const idx = bars.findIndex((b) => b.date === asof);
    if (idx < 0) continue;                      // 该股在 asof 无 bar → 不入池
    const series = computeTechSeries(bars);      // 与 weight-ic 同源：仅传 bars
    const t = techAt(series, idx);               // techAt 收「bar 下标」，不是日期
    const asofBar = bars[idx];
    const prevBar = idx > 0 ? bars[idx - 1] : null;
    pool.push({
      code, name: code,
      pct: (asofBar && prevBar && prevBar.close) ? (asofBar.close / prevBar.close - 1) * 100 : NaN,
      tech: t
    });
  }
  return pool;
}

// ---------- 台账目录读取（2026-10-26 补）----------
/* ⚠️ 首次跑必然没有 `_cache/forward`（前向台账是逐日攒出来的）。
 *   原来 settle/status 直接 readdirSync ⇒ 一个还没开始的台账会把脚本打成 ENOENT 崩栈，
 *   看起来像「采集链断了」，其实只是「还没开始」。⇒ 统一走 fwdFiles()：没有目录 = 0 条。 */
function fwdFiles() {
  if (!fs.existsSync(FWD_DIR)) return [];
  return fs.readdirSync(FWD_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
}

// ---------- settle ----------
function cmdSettle(settleDateStr, klineDir) {
  const files = fwdFiles();
  let settled = 0, skipped = 0;
  for (const f of files.sort()) {
    const dateStr = f.replace(/\.json$/, '');
    const recPath = path.join(FWD_DIR, f);
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    if (rec.net_return !== null && rec.net_return !== undefined) { skipped++; continue; }
    if (rec.sell_due_date > settleDateStr) { skipped++; continue; }
    // 读侧车池
    const poolPath = path.join(FWD_DIR, dateStr + '.pool.json');
    let fullPool = [];
    if (fs.existsSync(poolPath)) fullPool = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
    // 结算每个候选（含全部池成员用于基准）
    const memberReturns = [];
    const memberNextReturns = [];   // 成绩单 §6.1：同池「次日」基准（与 5 日基准同时算，零额外读盘）
    const pickResults = new Map();
    const settleMember = (code, name) => {
      const r = settleOnePosition(code, name, rec.buy_date, rec.sell_due_date, klineDir);
      if (r.ok && !r.excluded && Number.isFinite(r.net_return)) memberReturns.push(r.net_return);
      if (r.ok && !r.excluded && Number.isFinite(r.next_day_return)) memberNextReturns.push(r.next_day_return);
      return r;
    };
    for (const m of fullPool) {
      const r = settleMember(m.code, m.name);
      // 仅记录 picks 的结果到 rec
      const pk = rec.picks.find((p) => p.code === m.code);
      if (pk) {
        if (!r.ok) {
          // 无 kline / 无买入日 bar → 明确标注不可结算，字段一律置 null（不留 undefined）
          pk.excluded = true; pk.note = 'unsettleable:' + r.reason;
          pk.buy_price = null; pk.sell_price = null; pk.net_return = null; pk.excess_vs_pool = null; pk.next_day_return = null; pk.stopped_out = false;
        } else if (r.excluded) {
          pk.excluded = true;
          pk.buy_price = null; pk.sell_price = null; pk.net_return = null; pk.excess_vs_pool = null; pk.next_day_return = null; pk.stopped_out = false;
        } else {
          pk.excluded = false;
          pk.buy_price = r.buy_price; pk.sell_price = r.sell_price; pk.net_return = r.net_return;
          pk.next_day_return = (typeof r.next_day_return === 'number') ? r.next_day_return : null;
          pk.stopped_out = r.stopped_out;
        }
        pickResults.set(m.code, r);
      }
    }
    const poolAvg = memberReturns.length ? memberReturns.reduce((a, b) => a + b, 0) / memberReturns.length : NaN;
    const poolNextAvg = memberNextReturns.length ? memberNextReturns.reduce((a, b) => a + b, 0) / memberNextReturns.length : NaN;
    const effPicks = rec.picks.filter((p) => p.net_return !== null && Number.isFinite(p.net_return));
    const avg = effPicks.length ? effPicks.reduce((a, p) => a + p.net_return, 0) / effPicks.length : NaN;
    const excess = (Number.isFinite(avg) && Number.isFinite(poolAvg)) ? avg - poolAvg : NaN;
    for (const p of rec.picks) {
      if (p.net_return !== null && Number.isFinite(p.net_return) && Number.isFinite(poolAvg)) p.excess_vs_pool = p.net_return - poolAvg;
    }
    /* 成绩单 §6.1：把当日同池基准落进记录（5 日 + 次日），供健康日报聚合时免于重读全池日K */
    rec.pool_net_avg = Number.isFinite(poolAvg) ? poolAvg : null;
    rec.pool_next_day_avg = Number.isFinite(poolNextAvg) ? poolNextAvg : null;
    /* 记录级结算字段（2026-11-27 修：此前只写 picks[]，`rec.net_return` 永远为空，
       导致 `check` 认为"未结算"、`status` 恒报 settled=0，且每天重复结算同一批记录）。
       口径 = 等权 5 只的均价/平均净收益；任一票触及止损则整笔标 stopped_out。 */
    const r6 = (x) => Math.round(x * 1e6) / 1e6;
    const effP = rec.picks.filter((p) => typeof p.net_return === 'number' && typeof p.buy_price === 'number' && typeof p.sell_price === 'number');
    if (effP.length) {
      rec.buy_price = r6(effP.reduce((a, p) => a + p.buy_price, 0) / effP.length);
      rec.sell_price = r6(effP.reduce((a, p) => a + p.sell_price, 0) / effP.length);
      rec.net_return = r6(avg);
      rec.excess_vs_pool = Number.isFinite(excess) ? r6(excess) : null;
      rec.stopped_out = rec.picks.some((p) => p.stopped_out === true);
      rec.eff_picks = effP.length;
    } else {
      rec.buy_price = null; rec.sell_price = null; rec.net_return = null;
      rec.excess_vs_pool = null; rec.stopped_out = false; rec.eff_picks = 0;
    }
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 2) + '\n', 'utf8');
    // 改写 index.csv 对应行（kind 原样带过去 —— 采集日与推荐日绝不许在结算这一步被抹平）
    const k = rec.kind === 'collect' ? 'collect' : 'rec';
    rewriteIndexRow(dateStr, [dateStr, k, String(rec.picks.length), fmt(avg), fmt(poolAvg), fmt(excess)]);
    settled++;
    console.log(`settle ${dateStr} [${k}]: picks=${rec.picks.length} eff=${effPicks.length} avg=${fmt(avg)} poolAvg=${fmt(poolAvg)} excess=${fmt(excess)}`);
  }
  console.log(`settled=${settled} skipped=${skipped}`);
}

// ---------- ic（全池记账 → 每日横截面 IC）----------
/* 为什么要有这一步：策略有没有效，唯一可判的是「每日全池 score 与未来 H 日收益的
 * 秩相关」。只记 5 只的话每天只有 1 个数字，样本永远不够（台账 15 条已结算 10 条
 * 就是现实）。全池记账后每天 200~340 个样本，20 个交易日就有 4000+，才能判。
 *
 * 口径与 settle 同源：score vs (买入日 open → 到期日 close) 毛收益。
 * 并列值用平均秩；n<30 的日子不出 IC（太小的截面没有意义）。
 */
function _rankOf(arr) {
  const idx = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const r = new Array(arr.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k].i] = avg;
    i = j + 1;
  }
  return r;
}
function _spearman(x, y) {
  const n = x.length;
  if (n < 3) return NaN;
  const rx = _rankOf(x), ry = _rankOf(y);
  const mx = rx.reduce((a, b) => a + b, 0) / n;
  const my = ry.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let k = 0; k < n; k++) {
    const dx = rx[k] - mx, dy = ry[k] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return (sxx > 0 && syy > 0) ? sxy / Math.sqrt(sxx * syy) : NaN;
}

function _icOne(dateStr, klineDir, todayStr) {
  const recPath = path.join(FWD_DIR, dateStr + '.json');
  if (!fs.existsSync(recPath)) return { ok: false, soft: true, reason: 'no-record' };
  let rec;
  try { rec = JSON.parse(fs.readFileSync(recPath, 'utf8')); } catch { return { ok: false, soft: false, reason: 'json-parse' }; }
  const uni = Array.isArray(rec.universe) ? rec.universe : [];
  if (uni.length < 30) return { ok: false, soft: true, reason: `no-universe(${uni.length})` };
  if (todayStr && rec.sell_due_date > todayStr) return { ok: false, soft: true, reason: 'not-due' };

  const rows = [];
  for (const u of uni) {
    const km = loadKline(u.code, klineDir);
    if (!km) continue;
    const buyBar = km.get(rec.buy_date);
    const sellBar = km.get(rec.sell_due_date);
    if (!buyBar || !sellBar) continue;
    if (!Number.isFinite(buyBar.open) || !Number.isFinite(sellBar.close) || buyBar.open <= 0) continue;
    rows.push({ code: u.code, score: Number(u.score), ret: sellBar.close / buyBar.open - 1 });
  }
  const valid = rows.filter((r) => Number.isFinite(r.score) && Number.isFinite(r.ret));
  if (valid.length < 30) return { ok: false, soft: true, reason: `few-samples(${valid.length})` };

  const ic = _spearman(valid.map((r) => r.score), valid.map((r) => r.ret));
  const mean = valid.reduce((a, r) => a + r.ret, 0) / valid.length;
  const pickSet = new Set((rec.picks || []).map((p) => p.code));
  const topRows = valid.filter((r) => pickSet.has(r.code));
  const topMean = topRows.length ? topRows.reduce((a, r) => a + r.ret, 0) / topRows.length : NaN;

  const icDir = path.join(FWD_DIR, 'ic');
  fs.mkdirSync(icDir, { recursive: true });
  const detail = {
    date: dateStr, buy_date: rec.buy_date, sell_due_date: rec.sell_due_date,
    n: valid.length, ic: Number.isFinite(ic) ? Math.round(ic * 1e6) / 1e6 : null,
    pool_mean: Math.round(mean * 1e6) / 1e6,
    top5_mean: Number.isFinite(topMean) ? Math.round(topMean * 1e6) / 1e6 : null,
    top5_excess: (Number.isFinite(topMean) && Number.isFinite(mean)) ? Math.round((topMean - mean) * 1e6) / 1e6 : null,
    rows: valid
  };
  fs.writeFileSync(path.join(icDir, dateStr + '.json'), JSON.stringify(detail) + '\n', 'utf8');

  // history.csv（幂等，同日覆盖）
  const HDR = 'date,n,ic,pool_mean,top5_mean,top5_excess';
  const histPath = path.join(icDir, 'history.csv');
  let lines = [];
  if (fs.existsSync(histPath)) lines = fs.readFileSync(histPath, 'utf8').trim().split('\n').filter(Boolean);
  const rest = lines.slice(1).filter((l) => l.split(',')[0] !== dateStr);
  rest.push([dateStr, valid.length, detail.ic ?? '', detail.pool_mean, detail.top5_mean ?? '', detail.top5_excess ?? ''].join(','));
  fs.writeFileSync(histPath, [HDR, ...rest].join('\n') + '\n', 'utf8');

  return { ok: true, n: valid.length, ic: detail.ic, pool: detail.pool_mean, top5_ex: detail.top5_excess };
}

function cmdIc(dateStr, klineDir) {
  /* 批量模式（不带日期）= 日更链调用的形态：把「已到期、有 universe」的记录全部补算一遍，
     幂等。单日模式供人工核对：日期格式不对才报错，未到期/样本不足都只提示。 */
  if (dateStr && !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) { console.error('bad date', dateStr); process.exit(2); }
  const todayStr = ymd(new Date());
  const targets = dateStr ? [dateStr] : fwdFiles()
    .map((f) => f.replace(/\.json$/, ''))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  let done = 0, skipped = 0;
  const hardFail = [];
  for (const d of targets) {
    const r = _icOne(d, klineDir, todayStr);
    if (r.ok) {
      done++;
      console.log(`ic ${d}: n=${r.n} ic=${r.ic} pool=${r.pool} top5_excess=${r.top5_ex}`);
    } else {
      skipped++;
      if (!r.soft) hardFail.push(`${d}:${r.reason}`);
    }
  }
  console.log(`ic: done=${done} skipped=${skipped}${hardFail.length ? ' | 硬失败: ' + hardFail.join(', ') : ''}`);
  process.exit(hardFail.length ? 1 : 0);
}

// ---------- check ----------
function cmdCheck() {
  /* 没有台账目录 ≠ 台账坏了：那是「一天都还没采」（新机器 / 刚迁入）。
     真要看的是「有记录之后还一致不一致」⇒ 空台账报 OK，并说明为什么是 0。 */
  if (!fs.existsSync(FWD_DIR)) {
    console.log('CHECK OK: 0 records（_cache/forward 尚未生成 —— 前向采集还没跑过一天）');
    process.exit(0);
  }
  const files = fwdFiles();
  const errors = [];
  const required = ['date', 'kind', 'pool_size', 'picks', 'buy_date', 'sell_due_date', 'buy_price', 'sell_price', 'net_return', 'excess_vs_pool', 'pool_net_avg', 'pool_next_day_avg', 'stopped_out'];
  const fileKind = new Map();   // 日期 → 'rec' | 'collect'（index.csv 的一致性靠它核对）
  for (const f of files) {
    const p = path.join(FWD_DIR, f);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { errors.push(`${f}: JSON parse error`); continue; }
    for (const k of required) if (!(k in rec)) errors.push(`${f}: missing field ${k}`);
    /* kind 是分流开关：结算 / 统计 / 判定**全按它走**。值不对 ⇒ 所有统计都错，必须当场拦。 */
    if (rec.kind !== 'rec' && rec.kind !== 'collect') {
      errors.push(`${f}: kind must be rec|collect (got ${JSON.stringify(rec.kind)})`);
    }
    fileKind.set(rec.date, rec.kind === 'collect' ? 'collect' : 'rec');
    /* 语义约束：`rec` = 真出票日 ⇒ 不该一只都没推（没出票的日子必须记 `collect`，
     * 否则「空仓日」混进战绩栏，等于把不存在的票算成我们推的 —— 2026-10-12 立）。 */
    if (rec.kind === 'rec' && Array.isArray(rec.picks) && rec.picks.length === 0) {
      errors.push(`${f}: kind=rec 但 picks 为空 —— 推荐日不该是空的（未出票日应记 collect）`);
    }
    if (!Array.isArray(rec.picks)) errors.push(`${f}: picks not array`);
    else {
      if (rec.picks.length > TOP_N) errors.push(`${f}: picks>${TOP_N}`);
      const ranks = new Set();
      for (const pk of rec.picks) {
        for (const k of ['code', 'name', 'score', 'rank']) if (!(k in pk)) errors.push(`${f}: pick missing ${k}`);
        if (typeof pk.rank !== 'number') errors.push(`${f}: pick.rank not number`);
        else ranks.add(pk.rank);
        // 每个 pick 的结算字段必须「显式存在」且类型正确（不许 undefined 蒙混过关）
        for (const k of ['buy_price', 'sell_price', 'net_return', 'excess_vs_pool', 'next_day_return', 'stopped_out', 'excluded']) {
          if (!(k in pk)) errors.push(`${f}: pick ${pk.code} missing ${k}`);
        }
        if ('excluded' in pk && typeof pk.excluded !== 'boolean') errors.push(`${f}: pick ${pk.code} excluded not boolean`);
        if ('stopped_out' in pk && typeof pk.stopped_out !== 'boolean') errors.push(`${f}: pick ${pk.code} stopped_out not boolean`);
      }
      const exp = Array.from({ length: rec.picks.length }, (_, i) => i + 1);
      if (ranks.size !== rec.picks.length || exp.some((r) => !ranks.has(r))) errors.push(`${f}: ranks not 1..n contiguous`);
    }
    if (rec.date !== f.replace(/\.json$/, '')) errors.push(`${f}: date mismatch filename`);
    if (rec.buy_date <= rec.date) errors.push(`${f}: buy_date must be after date`);
    if (rec.sell_due_date <= rec.buy_date) errors.push(`${f}: sell_due_date must be after buy_date`);
    // 结算一致性
    const settled = rec.net_return !== null && rec.net_return !== undefined;
    if (settled) {
      if (typeof rec.buy_price !== 'number' || typeof rec.sell_price !== 'number') errors.push(`${f}: settled but prices not number`);
      if (typeof rec.stopped_out !== 'boolean') errors.push(`${f}: stopped_out not boolean`);
    } else {
      if (rec.buy_price !== null || rec.sell_price !== null) errors.push(`${f}: unsettled but prices not null`);
    }
    // 逐 pick 结算一致性：net_return 为数字 → 价格必须为数字；否则价格必须为 null
    for (const pk of (rec.picks || [])) {
      const s = typeof pk.net_return === 'number';
      if (s) {
        if (typeof pk.buy_price !== 'number' || typeof pk.sell_price !== 'number') errors.push(`${f}: pick ${pk.code} settled but price not number`);
      } else {
        if (pk.buy_price !== null || pk.sell_price !== null) errors.push(`${f}: pick ${pk.code} unsettled but price not null`);
      }
      if (settled && pk.net_return === undefined) errors.push(`${f}: pick ${pk.code} net_return undefined after settle`);
    }
  }
  // index.csv 行数一致性
  if (!fs.existsSync(INDEX_CSV)) errors.push('index.csv missing');
  else {
    const rows = fs.readFileSync(INDEX_CSV, 'utf8').trim().split('\n').filter((l) => l.trim() !== '');
    const header = rows.shift();
    if (header !== INDEX_HEADER) errors.push('index.csv header mismatch');
    if (rows.length !== files.length) errors.push(`index.csv rows(${rows.length}) != JSON files(${files.length})`);
    const dates = new Set(rows.map((r) => r.split(',')[0]));
    if (dates.size !== rows.length) errors.push('index.csv duplicate dates');
    const rowKind = new Map(rows.map((r) => { const c = r.split(','); return [c[0], c[1]]; }));
    for (const f of files) {
      const d = f.replace(/\.json$/, '');
      if (!dates.has(d)) errors.push(`index.csv missing row for ${d}`);
      /* kind 两边必须一致 —— 否则统计会按错的那份走（采集日被算进战绩，或反之） */
      else if (rowKind.get(d) !== fileKind.get(d)) errors.push(`index.csv kind mismatch for ${d}: ${rowKind.get(d)} != ${fileKind.get(d)}`);
    }
  }
  if (errors.length) {
    console.error('CHECK FAILED:');
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
  }
  console.log(`CHECK OK: ${files.length} records, index rows consistent.`);
  process.exit(0);
}

// ---------- status ----------
function cmdStatus() {
  const files = fwdFiles();
  let settled = 0, open = 0, recN = 0, collectN = 0;
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(FWD_DIR, f), 'utf8'));
    if (rec.kind === 'collect') collectN++; else recN++;
    if (rec.net_return !== null && rec.net_return !== undefined) settled++; else open++;
  }
  /* ⚠️ `collect`（未出票日的对照）与 `rec`（真推荐）**分开报** —— 判定看的是 rec，
   *   只报总数会让"采了一堆冰点期对照"看上去像"已有战绩"（2026-10-12 立）。 */
  console.log(`generated rec=${recN} collect=${collectN} (窗口 ${RECORD_TD}) settled=${settled} open=${open}`);
  if (!files.length) console.log('（台账为空：`_cache/forward` 下有 0 份记录 —— 前向采集还没跑过一天，或跑过但当日按纪律不出票）');
}

// ---------- schedule ----------
function cmdSchedule(commitStr) {
  const commit = parseYmd(commitStr);
  const start = ymd(nextTradingDay(commit));          // 起算日 = 提交日下一交易日
  const lastGen = ymd(addTradingDays(parseYmd(start), RECORD_TD - 1)); // 第60个生成日
  const finalSettle = ymd(addTradingDays(parseYmd(lastGen), HOLD_TD));  // 最后一笔结算
  console.log('commit        =', commitStr);
  console.log('起算日(首生成) =', start);
  console.log('记录窗口末日   =', lastGen, '(共', RECORD_TD, '个生成交易日)');
  console.log('结束日(判定日) =', finalSettle, '(最后一笔结算，需 ≥30 笔**真实推荐**已结算 —— kind=collect 的对照记录不计入)');
}

// ---------- index.csv helpers ----------
function readIndex() {
  if (!fs.existsSync(INDEX_CSV)) return [];
  return fs.readFileSync(INDEX_CSV, 'utf8').trim().split('\n').filter((l) => l.trim() !== '');
}
function writeIndex(rows) { fs.writeFileSync(INDEX_CSV, rows.join('\n') + '\n', 'utf8'); }
function appendIndexRow(cols) {
  const rows = readIndex();
  if (rows.length === 0) rows.push(INDEX_HEADER);
  /* ⚠️ 幂等：同日重复 gen（重跑/补跑）时先摘掉旧行，否则 index.csv 会多出一行 →
   *    `check` 立刻报 `index.csv rows != JSON files`。2026-10-12 加。 */
  const dateStr = cols[0];
  const kept = [rows[0], ...rows.slice(1).filter((l) => l.split(',')[0] !== dateStr)];
  kept.push(cols.join(','));
  writeIndex(kept);
}
function rewriteIndexRow(dateStr, cols) {
  const rows = readIndex();
  const header = rows.length && rows[0].startsWith('date,') ? rows[0] : INDEX_HEADER;
  const out = [header];
  let found = false;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].split(',')[0] === dateStr) { out.push(cols.join(',')); found = true; }
    else out.push(rows[i]);
  }
  if (!found) out.push(cols.join(','));
  writeIndex(out);
}
function fmt(x) { return (x === null || x === undefined || !Number.isFinite(x)) ? '' : (Math.round(x * 1e6) / 1e6).toString(); }

// ---------- CLI ----------
const argv = process.argv.slice(2);
const cmd = argv[0];
function arg(name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

switch (cmd) {
  case 'init': cmdInit(); break;
  case 'gen': cmdGen(arg('<date>') || argv[1], arg('--pool'), arg('--kline') || DEFAULT_KLINE, !!arg('--from-kline') || argv.includes('--from-kline'), arg('--kind') || 'rec'); break;
  case 'settle': cmdSettle(arg('<date>') || argv[1] || ymd(new Date()), arg('--kline') || DEFAULT_KLINE); break;
  case 'ic': cmdIc((argv[1] && !argv[1].startsWith('--')) ? argv[1] : null, arg('--kline') || DEFAULT_KLINE); break;
  case 'check': cmdCheck(); break;
  case 'status': cmdStatus(); break;
  case 'schedule': cmdSchedule(arg('--commit') || COMMIT_DEFAULT); break;
  default:
    console.log('usage:');
    console.log('  node scripts/forward-log.mjs init');
    console.log('  node scripts/forward-log.mjs gen <YYYY-MM-DD> --pool <pool.json> [--kind rec|collect]   (or --from-kline <dir> [--asof <date>])');
    console.log('  node scripts/forward-log.mjs settle [<YYYY-MM-DD>] [--kline <dir>]');
    console.log('  node scripts/forward-log.mjs ic <YYYY-MM-DD> [--kline <dir>]      (全池记账 → 当日横截面 IC)');
    console.log('  node scripts/forward-log.mjs check');
    console.log('  node scripts/forward-log.mjs status');
    console.log('  node scripts/forward-log.mjs schedule [--commit <YYYY-MM-DD>]');
    process.exit(2);
}
