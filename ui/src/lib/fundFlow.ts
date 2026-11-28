/**
 * 资金与情绪量化数据（文档 1.3 的四类信号）
 *
 * ✅ **状态：已接入（2026-10-26）**
 *   本文件是整个仓库里「北向持股 / 融资融券余额」的**唯一实现**（无第二份）。
 *   · 引擎侧：`scripts/engine/jobs/fundflow.mjs` 每交易日 18:20 抓全市场快照
 *   · 产物：`engine/jobs/fundflow/latest.json`（scheduler 的 syncTargets 复制过来）
 *   · 页面侧：`src/lib/fundFlowSnapshot.ts` 读快照，展示位在
 *     个股详情「资金动向」面板（两融余额 / 北向持股两个 chip）
 *     与「因子台账」的资金层状态行
 *   ⚠️ **页面不许直接调本文件的 fetch** —— 那会绕过 `latestCompleteMarginDate`
 *      的截面完整性校验，拿到一天只入库了 45% 标的的残缺数据（实测 2026-10-23
 *      只有 2017 只，而前一交易日 4484 只）。要数据请读快照。
 *
 *   【2026-10-26 巡检修掉的两个静默 bug】
 *   ① `holdRatio` 一直返回 NaN，注释还写着「接口未直接给」——**接口给了**，
 *      字段叫 `FREE_SHARES_RATIO`（占流通股 %）。自己臆断接口没有、宁留 NaN，
 *      结果是这一列全市场没有一个数。已改为直接取该字段。
 *   ② `chg3d` 写的是 `numOf(r.RZRQYECZ) ? numOf(r.RCHANGE3DCP) : NaN` ——
 *      拿一个跟三日涨跌无关的字段做开关，那字段为 0 时三日变动就成了「无数据」。
 *      已改为直接取 `RCHANGE3DCP`。
 *
 * 【为什么有这个文件】
 * 参考文档 1.3 列了四类资金情绪信号。项目原有 2 类：
 *   ✅ 主力大单净流入（`fetchMoneyFlow`，含超大单/大单分档 —— 正合文档口径）
 *   ✅ 龙虎榜（`fetchLhb`，席位净买卖额 —— 正合文档口径）
 *   ❌ **北向持股变动**（沪股通/深股通持股占流通股比例的环比变化）—— 本文件补
 *   ❌ **融资融券余额**（融资余额、融券余量及其日度变动）—— 本文件补
 *
 * 【数据源与口径说明 —— 每条都有实测记录，不是照抄文档】
 * 两个接口都在 2026-10-09 实测过，**但都发现了必须知道的坑**：
 *
 * ① **融资融券（东财 RPTA_WEB_RZRQ_GGMX）**
 *    · 最新数据实测到 **2026-10-08**（T+1，符合两融每日披露的惯例）
 *    · ⚠️⚠️ **坑：不传 `sortColumns=DATE&sortTypes=-1` 时，返回的是 2024-06-07**
 *    （实测：不排序 → 2024-06-07；排序 → 2026-10-08）。
 *    **这意味着忘记传排序参数会静默拿到两年前的数据 —— 而接口返回 HTTP 200，
 *    不检查日期根本发现不了。** 本文件强制补上排序参数，并在 `fetchMarginBalance`
 *    里校验返回日期，不对就抛错而不是默默返回。
 *
 * ② **北向持股（东财 RPT_MUTUAL_HOLDSTOCKNORTH_STA）**
 *    · 滞后实测（两个时点，用来说明它**在动**，不是死的）：
 *        2026-10-09 查 → 2026-06-30（滞后约 3 个月）
 *        2026-10-26 查 → 2026-09-30（滞后约 3.5 周）
 *      说明该数据按月更新，月末入库。所以「最新一天」永远不是今天，
 *      **界面必须显示 `asOf`**，否则用户会当当天数据看。
 *    · ⚠️ 另有 2024-08 后北向实时额度数据已停止更新的问题（大盘归因），
 *      所以本接口是**持股口径**而非流量口径 —— 用它算「持股比例环比变化」而非「当日买入额」。
 *
 * 【绝不做的事】
 *   · **不把滞后数据当实时数据用**。北向滞后 3 个月，界面若不标注会让用户以为是当天的。
 *     所以 `NorthboundHolding.asOf` 必填，界面必须显示。
 *   · **不用未来函数**。两融的 `DATE` 是数据日期不是披露日期 ——
 *     实际上两融是 T+1 披露，用 T 日的值等于用了未来信息。
 *     回测里**必须用 T-1 的值**，本文件在注释里写明，取数方负责遵守。
 *
 * 【因子口径照文档 1.3】
 *   · 北向：沪股通/深股通持股市值或**占流通股比例**的**环比变化**
 *   · 两融：融资余额、融券余量及其**日度变动**
 */

// ═══════════════════════════════════════════════════════════════════
// 一、北向持股（沪股通 / 深股通）
// ═══════════════════════════════════════════════════════════════════

/** 单只票的北向持股记录 */
export interface NorthboundHolding {
  code: string;
  name: string;
  /** 数据日期（接口按月更新，滞后 3~4 周，界面必须显示这个） */
  asOf: string;
  /** 持股数量（股） */
  holdShares: number;
  /** 持股市值（元） */
  holdMarketCap: number;
  /** 占流通股比例 %（接口字段 FREE_SHARES_RATIO，直接给，不用自己算） */
  holdRatio: number;
  /** 当日收盘价 */
  closePrice: number;
  /** 持股数量环比变化 %（接口自带字段 CHANGE_RATE） */
  changeRate: number;
  /** 沪股通 / 深股通（接口字段 MUTUAL_TYPE：001=沪，003=深） */
  mutualType: string;
}

/** 北向持股的整体汇总（接口另有一个 kamt 实时接口，但 2024-08 后已停更） */
export interface NorthboundFlow {
  /** 数据日期 */
  asOf: string;
  /** 北向合计净流入（元）；⚠️ 该口径 2024-08 后停更，仅作存档参考 */
  netFlow: number;
  /** 沪股通 */
  sh: number;
  /** 深股通 */
  sz: number;
}

import { ymdLocal } from '../utils/format';

const EM_PUSHDATA = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function emJson(url: string): Promise<unknown> {
  const ctrl = AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined;
  const canRelay = typeof location !== 'undefined' && /^https?:/.test(location.protocol);
  let res: Response | null = null;
  if (canRelay) {
    try {
      const proxied = await fetch('/api/q?u=' + encodeURIComponent(url), { signal: ctrl });
      if (proxied.ok) res = proxied;
    } catch {
      /* 中转失败回退直连 */
    }
  }
  if (!res) {
    res = await fetch(url, { signal: ctrl });
  }
  const txt = await res.text();
  return JSON.parse(txt);
}

const numOf = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

/** 东财 datacenter 的响应壳（只声明用得到的字段） */
interface EmResp {
  code?: number;
  message?: string;
  result?: { data?: unknown[]; count?: number };
}

/**
 * 东财 datacenter 通用分页抓取。
 *
 * 【为什么抽出来】
 *   两个接口（北向 / 两融）都要翻页，而翻页有三个必须一起做对的坑：
 *   ① **必须双排序键**。只按 `DATE` 排序时，同一天有几千行、次序不稳定，
 *      翻页会出现「同一行跨页重复 + 另一批行整页翻不到」。实测（fundamentals）
 *      单键翻 119 页拿到 5.9 万条，去重只剩 1128 只。
 *   ② **必须检查 `code`**。字段名写错时 HTTP 仍 200，但 body 里是
 *      `{code:9501}`，`result` 为 null —— 不检查就是静默空数据。
 *   ③ **必须带超时 + 重试**。单页卡死会让作业永久挂起（心跳断跳后被回收）。
 */
async function emPages(
  reportName: string,
  opts: {
    pageSize?: number;
    maxPages?: number;
    sortColumns: string;
    sortTypes: string;
    filter?: string;
    /**
     * 何时停止翻页。
     *   'untilShort'（默认）：某页不满就停 —— 适合「一次只取某一天」的场景。
     *   'untilEmpty'：某页为空才停 —— 适合「一路翻到更早的日期」的场景。
     * ⚠️ 2026-10-26 纪：北向按月更新，当月 3953 只、第 8 页只有 453 条，
     *   用 'untilShort' 会在**当期末尾**就停，永远看不到上一期 ⇒ 环比恒为 null。
     */
    paginate?: 'untilShort' | 'untilEmpty';
  }
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const pageSize = opts.pageSize ?? 500;
  const maxPages = opts.maxPages ?? 20;
  const out: Record<string, unknown>[] = [];
  let total = 0;

  for (let p = 1; p <= maxPages; p++) {
    const params = new URLSearchParams({
      reportName,
      columns: 'ALL',
      pageSize: String(pageSize),
      pageNumber: String(p),
      sortColumns: opts.sortColumns,
      sortTypes: opts.sortTypes,
      source: 'WEB',
      client: 'WEB'
    });
    if (opts.filter) params.set('filter', opts.filter);

    let j: EmResp | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        j = (await emJson(`${EM_PUSHDATA}?${params.toString()}`)) as EmResp;
        break;
      } catch (e) {
        lastErr = e;
        await sleep(400 * (attempt + 1));
      }
    }
    if (!j) {
      throw new Error(
        `${reportName} 第 ${p} 页取数失败：${String((lastErr as Error)?.message ?? lastErr)}`
      );
    }
    if (j.code !== undefined && j.code !== 0) {
      /* 9201 = 查询结果为空。这是**正常情况**：非交易日、该日期尚未入库都会走到这里。
         不能当错误抛 —— 探 12 个自然日必然撞上周末。
         （9501 是字段名不存在，那才是真错误，见文件头）*/
      if (j.code === 9201) return { rows: out, total };
      throw new Error(
        `${reportName} 返回 code=${j.code}（${j.message ?? '字段名或参数不被识别'}）—— 见文件头 9501 说明`
      );
    }
    const data = (j.result?.data ?? []) as Record<string, unknown>[];
    total = Number(j.result?.count) || total;
    if (!data.length) break;
    out.push(...data);
    if (total && out.length >= total) break;
    if ((opts.paginate ?? 'untilShort') === 'untilShort' && data.length < pageSize) break;
  }
  return { rows: out, total };
}

/** 北向最新数据日期。接口按月更新（实测滞后 3~4 周），所以「今天」不是数据日期。 */
export async function latestNorthboundDate(): Promise<string> {
  const { rows } = await emPages('RPT_MUTUAL_HOLDSTOCKNORTH_STA', {
    pageSize: 5,
    maxPages: 1,
    sortColumns: 'TRADE_DATE,SECURITY_CODE',
    sortTypes: '-1,-1'
  });
  /* 双键倒序 ⇒ 首行即最新日；不取 max() 是怕排序参数被接口忽略时静默算错 */
  return String(rows[0]?.TRADE_DATE ?? '').slice(0, 10);
}

/** 单行 → 结构化（主趟与逐票查询共用，避免两处解析分叉） */
function northboundOf(r: Record<string, unknown>): NorthboundHolding {
  /* 【2026-10-26 修正】占流通股比例接口**直接给**：FREE_SHARES_RATIO（%）。
     旧版注释写着「接口未直接给 ⇒ 返回 NaN」，导致这一列全市场一个数都没有。
     `HOLD_SHARES_RATIO` 是同口径的四舍五入版，只作兜底。 */
  const free = numOf(r.FREE_SHARES_RATIO);
  return {
    code: String(r.SECURITY_CODE ?? '').trim(),
    name: String(r.SECURITY_NAME ?? ''),
    asOf: String(r.TRADE_DATE ?? '').slice(0, 10),
    holdShares: numOf(r.HOLD_SHARES),
    holdMarketCap: numOf(r.HOLD_MARKET_CAP),
    holdRatio: Number.isFinite(free) ? free : numOf(r.HOLD_SHARES_RATIO),
    closePrice: numOf(r.CLOSE_PRICE),
    changeRate: numOf(r.CHANGE_RATE),
    mutualType: String(r.MUTUAL_TYPE ?? '')
  };
}

/**
 * 取北向持股（某一天的全市场，翻页取全）。
 *
 * ⚠️ 实测滞后（说明它在动，不是死的）：
 *     2026-10-09 查 → 2026-06-30（滞后约 3 个月）
 *     2026-10-26 查 → 2026-09-30（滞后约 3.5 周，全市场 3953 只）
 * **返回的 `date` 必须透传给界面**，否则用户会以为是当天数据。
 *
 * @param date 指定数据日期；不传则自动探最新
 */
export async function fetchNorthbound(
  opts: { date?: string; maxPages?: number } = {}
): Promise<{ date: string; rows: Map<string, NorthboundHolding> }> {
  const date = opts.date || (await latestNorthboundDate());
  if (!date) return { date: '', rows: new Map() };

  const { rows } = await emPages('RPT_MUTUAL_HOLDSTOCKNORTH_STA', {
    sortColumns: 'TRADE_DATE,SECURITY_CODE', // ⚠️ 双键，理由见 emPages
    sortTypes: '-1,-1',
    filter: `(TRADE_DATE='${date}')`,
    maxPages: opts.maxPages ?? 20
  });

  const map = new Map<string, NorthboundHolding>();
  for (const r of rows) {
    const h = northboundOf(r);
    if (h.code) map.set(h.code, h);
  }
  return { date, rows: map };
}

/**
 * 取北向最近**两期**（当月 + 上一月）—— 环比因子必须有两期才算得出来。
 *
 * ⚠️⚠️ **实测结论（2026-10-26）：这个接口只给最新一期，翻不出历史。**
 *   · 无 filter 时 `result.count = 3953 / pages = 8`，正好等于当期只数 ——
 *     说明接口的默认视图就是「最新一期」，第 8 页之后没有下一页。
 *   · 点名查历史日期 `(TRADE_DATE='2026-08-31')` / '2026-07-31' 等一律 `code:9201`（无数据）。
 *   · 而 2026-10-09 查到的是 2026-06-30、2026-10-26 查到的是 2026-09-30 ——
 *     同一个接口不同时间给不同月份 ⇒ 它**每次只保留一期**，不是历史库。
 *   ⇒ 因此 `prev` 实际恒为空，`northboundChange` 拿不到两期、环比**当前算不出来**。
 *     这是数据源的限制，不是本函数的 bug。函数保留两期结构，是为了将来接口
 *     真开放历史时不用重写；作业侧会把「环比不可得」明确写进 meta。
 *
 * @returns `prevComplete=false` 表示上一期拿不到（当前恒为 false）
 */
export async function fetchNorthboundWithPrev(maxPages = 10): Promise<{
  date: string;
  rows: Map<string, NorthboundHolding>;
  prevDate: string;
  prev: Map<string, NorthboundHolding>;
  prevComplete: boolean;
}> {
  const { rows: raw } = await emPages('RPT_MUTUAL_HOLDSTOCKNORTH_STA', {
    sortColumns: 'TRADE_DATE,SECURITY_CODE',
    sortTypes: '-1,-1',
    maxPages,
    /* ⚠️ 必须 'untilEmpty'：当月末页只有 453 条，用默认的「不满即停」
       会在当期末尾结束，永远翻不到上一期（实测上期一直是 0 只）。 */
    paginate: 'untilEmpty'
  });

  const byDate = new Map<string, Record<string, unknown>[]>();
  for (const r of raw) {
    const d = String(r.TRADE_DATE ?? '').slice(0, 10);
    if (!d) continue;
    let arr = byDate.get(d);
    if (!arr) { arr = []; byDate.set(d, arr); }
    arr.push(r);
  }
  const dates = [...byDate.keys()].sort().reverse();
  const curDate = dates[0] ?? '';
  const prevDate = dates[1] ?? '';
  if (!curDate) return { date: '', rows: new Map(), prevDate: '', prev: new Map(), prevComplete: false };

  const toMap = (list: Record<string, unknown>[]) => {
    const m = new Map<string, NorthboundHolding>();
    for (const r of list) {
      const h = northboundOf(r);
      if (h.code) m.set(h.code, h);
    }
    return m;
  };
  const cur = toMap(byDate.get(curDate) ?? []);
  const prev = toMap(byDate.get(prevDate) ?? []);
  /* 上一期翻全了吗：条数达到当期的 90% 才算（月度间标的数变化极小） */
  const prevComplete = !!prevDate && prev.size >= cur.size * 0.9;

  return { date: curDate, rows: cur, prevDate, prev, prevComplete };
}

/**
 * 取指定若干只票的北向持股。
 *
 * 【2026-10-26 改法】旧版是「只拉单页 500 条再筛」，靠市值倒序碰运气 ——
 * 小市值票根本不在前 500 名里，于是「查不到」被当成「北向没持有」。
 * 现在改成拉全量再筛（一天约 8 页、2 秒），语义才是对的。
 */
export async function fetchNorthboundFor(codes: string[]): Promise<Map<string, NorthboundHolding>> {
  const want = new Set(codes.map((c) => String(c).trim()).filter(Boolean));
  if (!want.size) return new Map();
  const { rows } = await fetchNorthbound();
  const out = new Map<string, NorthboundHolding>();
  for (const [code, h] of rows) if (want.has(code)) out.set(code, h);
  return out;
}

/** 北向合计净流入（⚠️ 该口径 2024-08 后停更，仅作存档） */
export async function fetchNorthboundFlow(): Promise<NorthboundFlow | null> {
  try {
    const res = await fetch('https://push2.eastmoney.com/api/qt/kamt/get?fields1=f1,f3&fields2=f51,f52', {
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
    });
    const j = JSON.parse(await res.text()) as { data?: Record<string, Record<string, string>> };
    const d = j?.data;
    if (!d || !d.hk2sh) return null;
    return {
      asOf: ymdLocal(),
      netFlow: Number(d.hkss?.netBuyAmt ?? d.hk2sh.netBuyAmt ?? NaN),
      sh: Number(d.hk2sh.netBuyAmt ?? NaN),
      sz: Number(d.hk2sz?.netBuyAmt ?? NaN)
    };
  } catch {
    return null; // 停更就返回 null，不假装有数据
  }
}

// ═══════════════════════════════════════════════════════════════════
// 二、融资融券
// ═══════════════════════════════════════════════════════════════════

export interface MarginBalance {
  code: string;
  name: string;
  /** 数据日期（实测 T+1） */
  asOf: string;
  /** 融资余额（元） */
  finBalance: number;
  /** 融资买额（元） */
  finBuy: number;
  /** 融资偿还额（元） */
  finRepay: number;
  /** 融券余量（股） */
  shortVolume: number;
  /** 融券余额（元） */
  shortBalance: number;
  /** 融资融券余额（元） */
  totalBalance: number;
  /** 融资余额较 3 日前变化 %（接口自带） */
  chg3d: number;
  chg5d: number;
  chg10d: number;
  /** 融资买入占成交额比（接口自带 SPJ 字段，单位 %） */
  finBuyRatio: number;
  /** 涨跌幅 %（接口自带，用于判断两融变化是不是追涨） */
  pct: number;
}

/** 单行 → 结构化 */
function marginOf(r: Record<string, unknown>): MarginBalance {
  return {
    code: String(r.SCODE ?? '').trim(),
    name: String(r.SECNAME ?? ''),
    asOf: String(r.DATE ?? '').slice(0, 10),
    finBalance: numOf(r.RZYE),
    finBuy: numOf(r.RZMRE),
    finRepay: numOf(r.RZCHE),
    shortVolume: numOf(r.RQYL),
    shortBalance: numOf(r.RQYE),
    totalBalance: numOf(r.RZRQYE),
    /* 【2026-10-26 修正】旧版写成 `numOf(r.RZRQYECZ) ? numOf(r.RCHANGE3DCP) : NaN`
       —— 拿「两融余额差值」这个与本指标无关的字段做开关，它为 0 时三日变动
       就被判成「无数据」。三日变动就该直接取 RCHANGE3DCP。 */
    chg3d: numOf(r.RCHANGE3DCP),
    chg5d: numOf(r.RCHANGE5DCP),
    chg10d: numOf(r.RCHANGE10DCP),
    finBuyRatio: numOf(r.SPJ),
    pct: numOf(r.ZDF)
  };
}

/** 单个日期的两融标的数（只取 count，pageSize=1，很轻） */
export async function marginCountOf(date: string): Promise<number> {
  const { total } = await emPages('RPTA_WEB_RZRQ_GGMX', {
    pageSize: 1,
    maxPages: 1,
    sortColumns: 'DATE,SCODE',
    sortTypes: '-1,-1',
    filter: `(DATE='${date}')`
  });
  return total;
}

/** 最近 N 个自然日里，两融有数据的日期及其标的数（倒序）。
 *
 * 【2026-10-26 改法】旧版是「翻 2 页 800 条再收集日期」—— 全在最新一天里，
 * 一个日期都收集不全，`peak` 直接等于残缺日的条数，完整性校验形同虚设
 * （实测只探到 `2026-10-23=2017`，然后判定「这就是峰值，完整」）。
 * 改成逐自然日点名查 count：每次只取 1 条，12 天 = 12 个轻请求（约 4 秒），
 * 但每个日期的真值都拿得到，校验才成立。
 */
async function recentMarginDatesWithCount(
  lookbackDays = 12
): Promise<{ date: string; count: number }[]> {
  const out: { date: string; count: number }[] = [];
  const now = Date.now();
  for (let i = 0; i < lookbackDays; i++) {
    const d = new Date(now - i * 86400_000);
    const ds =
      d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const count = await marginCountOf(ds);
    /* count=0 = 非交易日 / 未入库，不参与峰值也不进候选 */
    if (count > 0) out.push({ date: ds, count });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * 取「最近一个**入库完整**的交易日」的两融数据日期。
 *
 * ⚠️⚠️ **为什么不能直接取最新日期** —— 2026-10-26 实测：
 *     2026-10-23 → 2017 只   ← 周末只入库了一部分！
 *     2026-10-22 → 4484 只
 *     2026-10-21 → 4482 只
 *   如果按「最新日期」取，拿到的是一天而已入库 45% 的残缺截面，
 *   而它看起来完全正常（有代码、有余额、HTTP 200）—— 又一个静默脏数据。
 *   判据：标的最多的那一天算完整；最新日期只要达到完整量的 95% 才采用，
 *   否则退到上一个完整日。**宁可晚一天，不要脏一天。**
 *
 * @returns `{ date, count, complete }`；一个日期都没查到则返回 null
 */
export async function latestCompleteMarginDate(lookbackDays = 12): Promise<{
  date: string;
  count: number;
  complete: boolean;
  scanned: { date: string; count: number }[];
} | null> {
  const scanned = await recentMarginDatesWithCount(lookbackDays);
  if (!scanned.length) return null;

  const peak = Math.max(...scanned.map((s) => s.count));
  /* 完整个的标准：达到近 12 日峰值的 95%（两融标的数逐日变化很小，差 5% 只可能是没入库完） */
  const ok = (c: number) => c >= peak * 0.95;
  const chosen = scanned.find((s) => ok(s.count)) ?? scanned[0];
  return { date: chosen.date, count: chosen.count, complete: ok(chosen.count), scanned };
}

/**
 * 取融资融券余额（某一天的全市场，翻页取全）。
 *
 * ⚠️⚠️ **必须传排序参数** —— 实测：
 *   不传排序 → 返回 **2024-06-07**（两年前）
 *   传排序   → 返回最新
 * **两种情况 HTTP 都是 200，不检查日期就发现不了。**
 *
 * @param opts.date   指定数据日期；不传则自动挑「最近一个入库完整的交易日」
 * @param opts.asOfMax 若返回日期早于此值则抛错（宁可不返回，也不要拿过期数据）
 */
export async function fetchMarginBalance(
  opts: { date?: string; asOfMax?: string; maxPages?: number } = {}
): Promise<{ date: string; rows: Map<string, MarginBalance> }> {
  let date = opts.date || '';
  if (!date) {
    const pick = await latestCompleteMarginDate();
    if (!pick) return { date: '', rows: new Map() };
    date = pick.date;
  }

  const { rows } = await emPages('RPTA_WEB_RZRQ_GGMX', {
    sortColumns: 'DATE,SCODE', // ⚠️ 双键，单键分页会重复/漏页
    sortTypes: '-1,-1',
    filter: `(DATE='${date}')`,
    maxPages: opts.maxPages ?? 20
  });

  const map = new Map<string, MarginBalance>();
  for (const r of rows) {
    const m = marginOf(r);
    if (m.code) map.set(m.code, m);
  }

  if (opts.asOfMax && date && date < opts.asOfMax) {
    throw new Error(
      `融资融券数据过期：返回 ${date}，要求不早于 ${opts.asOfMax}。` +
      '（检查是否漏传排序参数，见本函数注释）'
    );
  }
  return { date, rows: map };
}

/** 取指定若干只票的融资融券余额（拉全量再筛，语义正确：查不到 = 不是两融标的） */
export async function fetchMarginFor(codes: string[]): Promise<Map<string, MarginBalance>> {
  const want = new Set(codes.map((c) => String(c).trim()).filter(Boolean));
  if (!want.size) return new Map();
  const { rows } = await fetchMarginBalance();
  const out = new Map<string, MarginBalance>();
  for (const [code, m] of rows) if (want.has(code)) out.set(code, m);
  return out;
}

// ═══════════════════════════════════════════════════════════════════
// 三、因子口径（文档 1.3 的「量化口径」列）
// ═══════════════════════════════════════════════════════════════════

/**
 * 北向持股比例的**环比变化**（文档口径：「持股市值或占流通股比例的环比变化」）。
 *
 * ⚠️ 需要两期数据才算环比。单期只能拿到「当前值」，**环比要靠历史**。
 * 本函数接受两期快照做差；调用方负责保存上一期的快照。
 *
 * @param cur 本期
 * @param prev 上一期（通常是上一次抓取或落盘的快照）
 * @returns 环比变化 %；任一期缺数据则返回 NaN
 */
export function northboundChange(cur: NorthboundHolding, prev: NorthboundHolding | undefined): number {
  if (!prev || !Number.isFinite(prev.holdMarketCap) || prev.holdMarketCap <= 0) return NaN;
  if (!Number.isFinite(cur.holdMarketCap)) return NaN;
  return ((cur.holdMarketCap / prev.holdMarketCap) - 1) * 100;
}

/**
 * 融资余额日度变动（文档口径：「融资余额及其日度变动」）。
 *
 * ⚠️⚠️ **未来函数警告（写在函数里，防止日后被忽略）**：
 * 两融数据是 **T+1 披露**的 —— 2026-10-09 能查到的最新是 2026-10-08。
 * 因此在 **T 日**用 T-1 的融资余额是**合法**的，但用 T 日的值就是**未来函数**。
 * 本函数只做算术，**取哪一期由调用方决定**；回测里必须取 T-1。
 */
export function marginChange(cur: MarginBalance, prev: MarginBalance | undefined): number {
  if (!prev || !Number.isFinite(prev.finBalance) || prev.finBalance <= 0) return NaN;
  if (!Number.isFinite(cur.finBalance)) return NaN;
  return ((cur.finBalance / prev.finBalance) - 1) * 100;
}

/**
 * 两融「追涨」判定：融资余额上升但股价没涨 ⇒ 杠杆资金在加仓，通常是看多信号。
 * 反之（融资余额上升 + 股价大涨）⇒ 可能是追高，反向解读。
 *
 * ⚠️ 这是**假设**，不是结论。本项目未验证过它的预测力，
 *    按`FACTOR-REGISTRY.md` 纪律，**未经两段同向验证不得进排序**。
 */
export function marginAddsOnDip(m: MarginBalance, chg: number): boolean {
  if (!Number.isFinite(chg) || chg <= 0) return false;
  return Number.isFinite(m.pct) && m.pct < 0; // 融资余额增、股价跌 ⇒ 加仓
}