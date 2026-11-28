/**
 * scripts/engine/lib/quotes.mjs —— 引擎侧行情取数适配器（卡103 · P1）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么这层必须单独存在，而且只做"取数"】
 *   浏览器侧（`src/data/api.ts`）的取数是三条腿：直连腾讯 + 同域中转 `/api/q` + 缓存/重试策略，
 *   还夹着 JSONP 兜底；这些在 Node 里全都不适用（没有 /api/q、没有 document）。
 *   但**字段索引**（f[3]=价、f[4]=昨收、f[5]=今开、f[32]=涨跌幅、f[37]=成交额万元）
 *   必须两边一致 —— 所以解析不在这里写第二份：`core.parseQuoteInto` 就是页面那一个函数。
 *
 *   ⇒ 本文件只负责：**把 URL 拼对、把 GBK 解对、把批次并发管住、把失败如实报出来**。
 *      一个数字都不算。
 *
 * 【红线】
 *   · 失败不装没事：整批失败会重试 1 次，仍失败就计入 failedBatches；
 *     有效票数不到下限直接抛错（job 记 error ⇒ 页面红字），绝不返回半张快照。
 *   · 不换源拼接：只用腾讯主源。东财那条是页面侧的交叉校验，不在引擎里混进来。
 * ═══════════════════════════════════════════════════════════════════════
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 竞价时段（09:25~09:30）腾讯单批 60 只实测最慢约 0.6s；8s 是"慢但不至于误判为挂掉"的折中 */
const DEFAULT_TIMEOUT = 8000;
/** 全市场约 4900 只 → 82 批。并发 4 在竞价时段不会触发限流（页面侧同样口径） */
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_BATCH = 60;

/**
 * 全市场有效报价的最低比例。
 * 【为什么是这个数】竞价时段停牌 + 当日新增/退市会让少数票没有报价（实测 3~5%）；
 * 60% 是"源基本可用"的下限 —— 低于它说明大面积超时/被限流，此时宁可报错也不能拿残表算家数。
 */
const MIN_COVERAGE_RATIO = 0.6;

const gbk = new TextDecoder('gbk');

async function fetchBatch(txCodes, timeoutMs) {
  const url = 'https://qt.gtimg.cn/q=' + txCodes.join(',');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    return gbk.decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓全市场行情。
 * @param core  engine-runtime/core.mjs（提供 ALL_STOCKS / toTxCode / parseQuoteInto）
 * @param opts  { batch, concurrency, timeoutMs, log }
 * @returns {{ map: Map<string, object>, stats: object }}
 */
export async function fetchAllQuotes(core, opts = {}) {
  const batch = opts.batch || DEFAULT_BATCH;
  const concurrency = opts.concurrency || DEFAULT_CONCURRENCY;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT;
  const log = opts.log || (() => {});

  const stocks = core.ALL_STOCKS;
  if (!Array.isArray(stocks) || stocks.length === 0) throw new Error('代码表为空（ALL_STOCKS 没打进 core.mjs）');

  const chunks = [];
  for (let i = 0; i < stocks.length; i += batch) chunks.push(stocks.slice(i, i + batch));

  const map = new Map();
  let failedBatches = 0;
  let retried = 0;
  let next = 0;

  async function worker() {
    for (;;) {
      const idx = next++;
      if (idx >= chunks.length) return;
      const txCodes = chunks[idx].map((s) => core.toTxCode(String(s[0])));
      let txt = '';
      try {
        txt = await fetchBatch(txCodes, timeoutMs);
      } catch (e) {
        /* 批级重试一次：竞价时段偶发单批超时很常见，整批丢掉会让家数偏低 */
        retried++;
        try {
          txt = await fetchBatch(txCodes, timeoutMs);
        } catch (e2) {
          failedBatches++;
          log('批 ' + idx + ' 失败：' + (e2 && e2.message ? e2.message : e2));
          continue;
        }
      }
      core.parseQuoteInto(txt, map);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));

  const total = stocks.length;
  const quoted = [...map.values()].filter((q) => Number.isFinite(q.price) && q.price > 0).length;
  const stats = {
    total,
    batches: chunks.length,
    failedBatches,
    retried,
    quoted,
    coverage: total > 0 ? +(quoted / total).toFixed(3) : 0
  };

  if (quoted < total * MIN_COVERAGE_RATIO) {
    throw new Error(
      '行情不完整：有效报价 ' + quoted + '/' + total + '（' + (stats.coverage * 100).toFixed(1) +
        '%），低于 ' + (MIN_COVERAGE_RATIO * 100) + '% 下限；失败批次 ' + failedBatches + ' —— 不用残表算家数'
    );
  }
  return { map, stats };
}

/**
 * 把行情 map 转成竞价判据要的 `AuctionQuote[]`（`computeAuctionCounts` 的入参）。
 * 只挑字段、不做任何换算 —— pct/open/prevClose/amount 四个就是竞价快照的全部输入。
 */
export function toAuctionQuotes(map) {
  const out = [];
  for (const [code, q] of map) {
    const c = String(code).replace(/^[a-zA-Z]{2}/, '');
    if (!/^\d{6}$/.test(c)) continue;
    out.push({
      code: c,
      pct: q.pct,
      open: q.open,
      prevClose: q.prevClose,
      amount: q.amount
    });
  }
  return out;
}
