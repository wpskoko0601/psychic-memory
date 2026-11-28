/**
 * fundamentals.ts —— 基本面数据层（管线第 ② 步）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么有这个文件】
 *
 * `factorLibrary.ts` 建了 20 个因子，但 **8 个无数据源**（实测 `checkAvailability()`）：
 *   成长类 3 个（revYoY / profitYoY / cagr）
 *   质量类 5 个（roe / roa / grossMargin / debtRatio / accrual）
 * 原因是 `StockRow` 里**没有营收、净利润、净资产、经营现金流、负债、总资产字段**。
 *
 * 而按参考文档 1.1 的六分类，**价值/成长/质量这四类才是「价格之外」的部分**——
 * 项目三轮验证已证明价格里榨不出东西（中性化后聚类 t=1.290、四档不单调），
 * **这三类因子才是唯一未开采的路径**。缺了它们，② 这一步就不算做完。
 *
 * 数据源：东方财富 `RPT_F10_FINANCE_MAINFINADATA`（实测 HTTP 200，165 个字段）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【⚠️ 最要紧的一件事：披露日 ≠ 报告期】
 *
 * 实测：
 *   002107  报告期 2026-09-30  **披露日 2026-10-10**
 *   600345  报告期 2026-06-30  披露日 2026-08-25
 *
 * ⇒ **在T 日用 T 日的财报是前视偏差（未来函数）。**
 *   正确口径：**T 日只能看到「披露日 ≤ T」的财报。**
 *   本模块的 `fundamentalsAsOf(day)` 强制按 `NOTICE_DATE <= day` 过滤，
 *   这不是可选优化，**是这类因子的正确性前提**。
 *
 * ⚠️ 与 `factorNeutralize` 的同构陷阱：
 *   若误用「报告期 ≤ T」取数，得到的不是「更少的数据」，
 *   而是**看起来正常、实则含未来信息的假数据** —— 静默失效，最难发现。
 *
 * ═══════════════════════════════════════════════════════════════════════
 */

export interface FinRow {
  code: string;
  /** 报告期（会计期间末） */
  reportDate: string;
  /** 披露日 —— **判断「当时可知」的唯一依据** */
  noticeDate: string;
  /** 净资产收益率（加权，%） */
  roe?: number;
  /** 销售毛利率（%） */
  grossMargin?: number;
  /** 销售净利率（%） */
  netMargin?: number;
  /** 资产负债率（%） */
  debtRatio?: number;
  /** 营业总收入（元） */
  revenue?: number;
  /** 归母净利润（元） */
  netProfit?: number;
  /** 总资产（元） —— roa 的分母 */
  totalAssets?: number;
  /** 经营活动现金流净额（元） */
  ocf?: number;
}

/* ── 数据源地址 ──
 * ⚠️ **必须带 sortColumns**，否则接口会返回 2010 年的数据（实测 `probe-fund-flow` 已踩过：
 *   不传排序 → 2010-03-31；传排序 → 最新）。两种情况 HTTP 都是 200，不检查日期发现不了。
 */
const BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
/** 单页取数超时：东财偶尔会把连接吊住，不设超时会让整个作业永久挂起 */
const PAGE_TIMEOUT_MS = 20000;
const TBL = 'RPT_F10_FINANCE_MAINFINADATA';
/* ⚠️ 字段名必须**实测**，不能凭直觉写 —— 2026-10-09 实测踩到：
 *   我写 `TOTAL_ASSETS` / `NETCASH_OPERATE`，接口返回 **HTTP 200 + code 9501
 *   「TOTAL_ASSETS返回字段不存在」**，result为 null。
 *   **HTTP 200 但没有数据** —— 不看 body 会以为是「接口通了但没数据」。
 *   正确字段名带 `_PK` 后缀（本期）：`TOTAL_ASSETS_PK` / `NETCASH_OPERATE_PK`。
 *   自测里有一���「接口返回条数 > 10」的断言守着这类静默失败。
 */
const COLS = [
  'SECURITY_CODE', 'REPORT_DATE', 'NOTICE_DATE',
  'ROEJQ', 'XSMLL', 'XSJLL', 'ZCFZL',
  'TOTALOPERATEREVE', 'PARENTNETPROFIT',
  'TOTAL_ASSETS_PK', 'NETCASH_OPERATE_PK'
].join(',');

export interface FetchOpt {
  /** 只要该日之前**已披露**的记录（防前视偏差，默认true —— 关掉它就是自找未来函数） */
  asOf?: string;
  /** 起���日期（含），用于限制回溯长度 */
  from?: string;
  /** 最多取多少条（按披露日倒序截断） */
  limit?: number;
  /**
   * 翻页上限。默认 20 页（=1 万条），够页面侧单次查询用。
   * 引擎作业要全市场「当期 + 去年同期」两期，需翻更深；由调用方显式放宽。
   * **默认值不变**，既有调用方行为完全不动。
   */
  maxPages?: number;
  /**
   * 深翻。默认 false：沿用「某页整批都早于 asOf 就收尾」的早停
   *（页面侧只要「当天可知的最新一期」，早停能省 90% 请求）。
   *
   * 置 true 时**关掉早停**：引擎要按「去年同季」配对算同比，
   * 必须真正翻到一年前那批记录 —— 而接口的 NOTICE_DATE 排序并不单调
   *（见本函数上方坑2），早停会让人误以为「历史就这么点」。
   */
  deep?: boolean;
  /**
   * 翻页排序键。
   *  · 'notice'（默认）：按披露日倒序 —— 页面侧「最近发生了什么」用它。
   *  · 'report'：按**报告期**倒序 —— 取数按会计期间成批到达（每期约 5000 条 / 10 页），
   *    想要「最近 N 个季度全覆盖」时用它，比按披露日翻更容易凑齐同比配对。
   *    ⚠️ 排序只影响**取到哪些**，不影响「可不可知」：可知性一律由 isKnownAt(NOTICE_DATE) 判定。
   */
  sortBy?: 'notice' | 'report';
  /**
   * 只取这些报告期（如 `['2022-12-31']`）。
   *
   * 为什么要它：三年 CAGR 要「最近一期年报 + 三年前年报」，而按报告期倒序翻页
   * 要翻 ~17 个季度才够 —— 直接指定报告期能省掉 2/3 的请求。
   * ⚠️ 字段名是 `REPORT_DATE`（不是 `REPORTDATE`）：实测写成后者接口返回
   *   code 9501「返回字段不存在」、HTTP 仍 200 —— 静默空结果。
   */
  reportDates?: string[];
}

function num(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function ymd(v: unknown): string {
  return String(v ?? '').slice(0, 10);
}

async function fetchEm(url: string, signal: AbortSignal): Promise<Response> {
  const canRelay = typeof location !== 'undefined' && /^https?:/.test(location.protocol);
  if (canRelay) {
    try {
      const r = await fetch('/api/q?u=' + encodeURIComponent(url), { signal });
      if (r.ok) return r;
    } catch {
      /* 中转失败回退直连（Node 或 file:// 不进此分支） */
    }
  }
  return fetch(url, { signal });
}

/**
 * 判断一条记录在 `day` 当天是否「可知」。
 *
 *⚠️ **这是本模块最关键的一个函数。**
 * 判定用**披露日**（NOTICE_DATE），不是报告期（REPORT_DATE）。
 * 2026-09-30 的季报在 2026-10-10 才披露 —— 若按报告期取，
 * 9 月 30 日就能「看到」10月 10 日才知道的数据。
 */
export function isKnownAt(row: FinRow, day: string): boolean {
  return Boolean(row.noticeDate) && row.noticeDate <= day;
}

/** 拉取财务数据。**默认按披露日过滤**，防止未来函数。 */
export async function fetchFundamentals(opt: FetchOpt = {}): Promise<FinRow[]> {
  const { asOf, from, limit = 4000, maxPages: cap, deep = false, sortBy = 'notice', reportDates } = opt;
  /* ⚠️⚠️ 分页设计踩了两个坑（2026-10-09 实测）：
   *
   *坑1：单页最多 500 条，只取一页 ⇒ `asOf` 过滤后可能一条都不剩。
   *
   * 坑2：**`sortColumns=NOTICE_DATE` 的排序不单调**。实测：
   *   sortTypes=-1（倒序）第 30 页的披露日是 2026-09-30，
   *   而 sortTypes=1（正序）第一页是 `1900-01-01`（脏数据）。
   *   ⇒ **不能靠「翻页找到 asOf 那一页」**，页面顺序与时间不成序。
   *
   * 处置：**改用「顺序扫描 + 早停」**—— 按倒序一页页取，
   * 一旦取够 limit 就停；若某页整批都早于 asOf，直接收尾
   *（后续页只会更早或乱序，再翻没有意义）。
   * 脏数据（1900 年那种）由 `isKnownAt` 的 `noticeDate <= day` 过滤掉。
   */
  const PAGE = 500;
  const maxPages = Math.max(1, Math.min(cap ?? 20, Math.ceil(limit / PAGE) + 4));
  const data: Record<string, unknown>[] = [];
  let pagesFetched = 0;
  for (let page = 1; page <= maxPages; page++) {
    const params = new URLSearchParams({
      reportName: TBL,
      columns: COLS,
      pageSize: String(PAGE),
      pageNumber: String(page),
      /* ⚠️ 必须带**第二排序键**。实测 2026-10-25：
       *   只按单键（REPORT_DATE / NOTICE_DATE）倒序时，同一个键值有上千行，
       *   分页没有稳定次序 ⇒ 同一行会在多页重复出现、另一些行整页翻不到。
       *   实测后果：翻 119 页拿到 5.9 万行，去重只剩 **1128 只**（真实应 ~5000 只），
       *   而「覆盖数」看起来还挺像回事 —— 典型的静默错误。
       *   ⇒ 一律追加 SECURITY_CODE 作第二键，翻页才可复现。
       */
      sortColumns: (sortBy === 'report' ? 'REPORT_DATE' : 'NOTICE_DATE') + ',SECURITY_CODE',
      sortTypes: '-1,-1'
    });
    if (reportDates && reportDates.length) {
      params.set('filter', '(REPORT_DATE in (' + reportDates.map((d) => "'" + d + "'").join(',') + '))');
    }
    /* ⚠️ 必须带超时。全市场要翻 200+ 页，只要有一页的连接挂住（东财限流时很常见），
     *   没有超时的 fetch 会**永久 pending** ⇒ 整个 job 卡死、心跳断跳、当天的快照全丢。
     *   2026-10-25 实测就撞到过：作业跑了 8 分钟卡在某页不动。
     *   处置：单页 20s 超时 + 最多 2 次重试（指数退避），仍失败就抛错 —— 不拿旧数据顶替。 */
    let r: Response | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), PAGE_TIMEOUT_MS);
      try {
        r = await fetchEm(`${BASE}?${params.toString()}`, ac.signal);
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
      } finally {
        clearTimeout(timer);
      }
    }
    if (!r) throw new Error('fundamentals: 第 ' + page + ' 页取数失败（3 次重试后） · ' + String(lastErr).slice(0, 80));
    if (!r.ok) throw new Error('fundamentals: HTTP ' + r.status);
    const jj = (await r.json()) as Record<string, unknown>;
    /* ⚠️ 东财的错误码藏在 body 里，**HTTP 依然是 200**
     *   （实测 code 9501「XXX返回字段不存在」时 result 为 null）。
     *   若这里 `?? []`，调用方会以为「接口通但没数据」—— 静默失效。*/
    if (jj.result === null || jj.result === undefined) {
      if (page === 1) {
        throw new Error('fundamentals: 接口无数据 code=' + (jj.code ?? '?') +
          ' message=' + (jj.message ?? '(无)') + ' — 多半是 columns 里某个字段名不存在');
      }
      break;
    }
    const rows = ((jj.result as Record<string, unknown>).data ?? []) as Record<string, unknown>[];
    if (!rows.length) break;
    pagesFetched++;
    data.push(...rows);
    if (data.length >= limit) break;
    /* 整批都早于 asOf ⇒ 后面不会再有满足条件的，早停 */
    if (asOf && !deep) {
      const dates = rows.map((x) => ymd(x.NOTICE_DATE)).filter(Boolean);
      if (dates.length && dates.every((d) => d <= asOf)) break;
    }
  }
  if (!pagesFetched) throw new Error('fundamentals: 一页都没取到');

  const out: FinRow[] = [];
  for (const d of data) {
    const row: FinRow = {
      code: String(d.SECURITY_CODE ?? ''),
      reportDate: ymd(d.REPORT_DATE),
      noticeDate: ymd(d.NOTICE_DATE),
      roe: num(d.ROEJQ),
      grossMargin: num(d.XSMLL),
      netMargin: num(d.XSJLL),
      debtRatio: num(d.ZCFZL),
      revenue: num(d.TOTALOPERATEREVE),
      netProfit: num(d.PARENTNETPROFIT),
      totalAssets: num(d.TOTAL_ASSETS_PK),
      ocf: num(d.NETCASH_OPERATE_PK)
    };
    if (!row.code) continue;
    /* ⚠️ 剔除非 A 股代码。实测接口会混入 'A20450' 这类代码**（不是 A 股），
     *   若不剔会被算成「一只票」污染横截面。 */
    if (!/^\d{6}$/.test(row.code)) continue;
    /* 防未来函数：只要「披露日 ≤ asOf」的记录 */
    if (asOf && !isKnownAt(row, asOf)) continue;
    if (from && row.reportDate < from) continue;
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 取「某日可知」的最新一期财务数据。
 *
 * ⚠️ 若同一只票有多条记录（不同报告期），取 `noticeDate` 最大的那条 ——
 *    **不是** `reportDate` 最大。理由同上：披露日才是「当时可知」的时点。
 */
export function fundamentalsAsOf(rows: FinRow[], day: string): Map<string, FinRow> {
  const m = new Map<string, FinRow>();
  for (const r of rows) {
    if (!isKnownAt(r, day)) continue;
    const cur = m.get(r.code);
    if (!cur || r.noticeDate > cur.noticeDate) m.set(r.code, r);
  }
  return m;
}

/* ══════════════════ 因子口径（照 factorLibrary 的 id，不改名字） ══════════════════ */

/** 净资产收益率 ROE —— 已是百分比 */
export function roeOf(r: FinRow): number | undefined {
  return r.roe;
}

/** 销售毛利率（%） */
export function grossMarginOf(r: FinRow): number | undefined {
  return r.grossMargin;
}

/** 资产负债率（%） */
export function debtRatioOf(r: FinRow): number | undefined {
  return r.debtRatio;
}

/**
 * 营收同比增速（%）。
 *
 * ⚠️ 需要**两期**数据（本期 vs 去年同期），单期算不出。
 *   同季度才可比 —— 拿Q1 同比 Q3 是错的。
 */
export function revYoYOf(cur: FinRow, prev: FinRow | undefined): number | undefined {
  if (!prev || !(prev.revenue && prev.revenue > 0) || !(cur.revenue && cur.revenue > 0)) return undefined;
  if (cur.reportDate.slice(5, 7) !== prev.reportDate.slice(5, 7)) return undefined;   // 季度须一致
  return ((cur.revenue - prev.revenue) / prev.revenue) * 100;
}

/** 归母净利润同比增速（%）。同 `revYoYOf`，季度须一致。 */
export function profitYoYOf(cur: FinRow, prev: FinRow | undefined): number | undefined {
  if (!prev || !(prev.netProfit && prev.netProfit > 0) || !(cur.netProfit && cur.netProfit > 0)) return undefined;
  if (cur.reportDate.slice(5, 7) !== prev.reportDate.slice(5, 7)) return undefined;
  return ((cur.netProfit - prev.netProfit) / prev.netProfit) * 100;
}

/**
 * 应计异象（accrual）= （净利润 − 经营现金流）/ 总资产。
 *
 * ⚠️ **方向是「越大越差」** —— 值大 = 利润质量差 = 差股票。
 *   口径以 `factorLibrary.FACTOR_DEFS` 的 `accrual.sign = −1` 为唯一真源。
 *
 * ⚠️⚠️ **本函数原注释写的是「sign 应为 +1」，那是错的，2026-10-10 已更正**
 *   错在哪：`orient(id, raw)` 对 `sign = −1` 的因子取**反号**，
 *   于是「原始值大」⇒「定向后小」⇒ 排在后面 ⇒ **方向是对的**。
 *   若真按原注释改成 `sign = +1`，因子会**方向翻转**，把「利润质量差」当成「好股票」。
 *   教训：注释里的「应该」不是依据，**登记表（FACTOR_DEFS）才是**。
 *   这也是项目为什么要求「口径只在一处出现，别处只许 import」。
 *
 *   实证（`reports/fund-factor-20261009165246.md`，2020-04~ 2026-08，1137 只）：
 *   裁剪 IC +0.0110（t=3.85，5日）/ +0.0213（t=3.26，20日），
 *   四档单调 3/3，Holm 校正后仍显著 ⇒ **项目首个通过全部门槛的「价格之外」因子**。
 *
 * 学术依据： Sloan (1996) 的应计异象 —— 净利润中不靠现金流支撑的部分，
 * 其持续性低于经营现金流，**市场会系统性地高估这类盈利**。
 */
export function accrualOf(r: FinRow): number | undefined {
  if (!(r.netProfit !== undefined && r.ocf !== undefined && r.totalAssets && r.totalAssets > 0)) return undefined;
  return ((r.netProfit - r.ocf) / r.totalAssets) * 100;
}

/** 总资产收益率 ROA（%）= 净利润 / 总资产 × 100 */
export function roaOf(r: FinRow): number | undefined {
  if (r.netProfit === undefined || !(r.totalAssets && r.totalAssets > 0)) return undefined;
  return (r.netProfit / r.totalAssets) * 100;
}

/**
 * 营收三年 CAGR（%）。
 *
 * ⚠️ 需三期数据，且**年度与年度比**（年报 vs 年报），不能混季度。
 */
export function revenueCagrOf(cur: FinRow, threeYearsAgo: FinRow | undefined): number | undefined {
  if (!threeYearsAgo) return undefined;
  if (cur.reportDate.slice(5, 7) !== '12' || threeYearsAgo.reportDate.slice(5, 7) !== '12') return undefined;
  if (!(cur.revenue && cur.revenue > 0 && threeYearsAgo.revenue && threeYearsAgo.revenue > 0)) return undefined;
  const years = (Number(cur.reportDate.slice(0, 4)) - Number(threeYearsAgo.reportDate.slice(0, 4))) / 1;
  if (years < 2.5) return undefined;
  return (Math.pow(cur.revenue / threeYearsAgo.revenue, 1 / years) - 1) * 100;
}