/**
 * scripts/engine/jobs/valuation.mjs —— 决策字段快照（估值分位 + 主力资金 + 60 日涨跌）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这个 job 补的是哪个洞】
 *   全市场主表要横向比「哪个放量 + 主力进 + 低估值」，而这四样**都不是腾讯快照字段**：
 *   · PE/PB **5 年分位**要先拿到近 5 年序列才能算（一只 445ms × 4936 只 = 36 分钟）；
 *   · 主力净流入 / 60 日涨跌幅只在**东财 clist** 里，而 clist 的 CDN **对带 Origin 的请求直接断连**
 *     （2026-10-20 实测：带 Origin → fetch failed；不带 Origin → 200），
 *     即**浏览器跨域取不到**，线上又是纯静态站、没有 `/api` 中转。
 *   ⇒ 唯一稳的路子：**引擎离线取、落盘成一份静态快照，页面只读**（与卡103 竞价快照同一套办法）。
 *
 * 【接的是哪两路（侦察结论，2026-10-20 实测）】
 *   ① 东财 clist `push2.eastmoney.com/api/qt/clist/get`
 *      f24 = 60 日涨跌幅(%)、f62 = 主力净流入净额(元)、f184 = 主力净占比(%)、
 *      f9 = 市盈率(动)、f23 = 市净率。免费无 key，pz 被服务端夹到 **100 行/页**，全市场 56 页。
 *   ② 东财 datacenter `RPT_VALUEANALYSIS_DET`
 *      逐日 `TRADE_DATE / PE_TTM / PB_MRQ`，pageSize 5000 / 页 500KB / 1.1s。
 *      ⚠️ 不能用 clist 的 f9/f23 算分位 —— 那是**当前截面**值，没有历史。
 *      ⚠️ 不能用「历史价 ÷ 当前 EPS」倒推 —— 等于假设 EPS 五年不变，是**造数**。
 *
 * 【口径写死（页面与回执同一句）】
 *   · 窗口：近 5 年；PE 分位只取 PE_TTM > 0 的交易日（亏损股 PE 为负，混进排序会得出
 *     「越亏越便宜」的假分位）；PB 全取；样本 < 250 判「样本不足」，不给分位。
 *   · 主力净流入 / 60 日涨跌：**东财给什么就是什么**，本 job 不做任何换算（f62 已是元）。
 *
 * 【两段跑：分位慢、资金快】
 *   分位全量实测 5 分 25 秒（4936 只 / 并发 4，2026-10-20），主力资金只要 3 秒。
 *   盘中要刷新资金，不可能每次都重算 5 年序列 ⇒
 *   **当日已有分位就复用**，只重拉 clist（`VALUATION_FORCE=1` 可强制重算分位）。
 *
 * 【产物】
 *   engine-data/jobs/valuation/latest.json
 *   { asOf, valuation:{windowFrom,windowYears,count,missing,failedGroups},
 *     rows: { code: { pe, pePct, pb, pbPct, n, d, chg60d, inflow, inflowPct } } }
 *   页面 fetch：engine/jobs/valuation/latest.json（scheduler 的 syncTargets 负责复制过去）
 * ═══════════════════════════════════════════════════════════════════════
 */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';

/** 窗口：近 5 年 */
const WINDOW_YEARS = 5;
/** 分位至少要有这么多交易日样本（约一年）；不够就不给分位 */
const MIN_SAMPLE = 250;
/** datacenter 每页行数（上限 5000，再大被夹回） */
const PAGE_SIZE = 5000;
/** 每批查多少只票（16 只 × 5 年 ≈ 20000 行 ≈ 4 页） */
const GROUP = 16;
/** 并发批数（datacenter 4 路实测稳定） */
const CONCURRENCY = 4;
/** 单请求重试次数 */
const RETRY = 2;

const DC_API = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const CLIST_API = 'https://push2.eastmoney.com/api/qt/clist/get';
/** A 股全市场（深主板/创业板/沪主板/科创板/北交所） */
const CLIST_FS = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048';
/** clist 每页被服务端夹到 100（pz 写多大都只回 100 行，2026-10-20 实测） */
const CLIST_PZ = 100;
const CLIST_CONC = 6;

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getJson(url, referer, retry = RETRY) {
  let lastErr = null;
  for (let i = 0; i <= retry; i++) {
    try {
      return JSON.parse(await httpsText(url, referer));
    } catch (e) {
      lastErr = e;
      if (i < retry) await sleep(500 * (i + 1));
    }
  }
  throw lastErr;
}

/** GET 文本（**强制 IPv4**）。
 *  ⚠️ 2026-10-20 实测踩到：本机走 IPv6 到东财 CDN 会被对端直接断连
 *    （`UND_ERR_SOCKET: other side closed`，remoteFamily=IPv6），而 fetch/undici 不看
 *    `--dns-result-order`（那是进程启动参数，scheduler 里没法给）。⇒ 用 node:https + family:4。
 *  ⚠️ `Accept-Encoding: identity`：https 模块不会自动解压，让对端别压。 */
function httpsText(url, referer, timeoutMs = 20000) {
  return new Promise((res, rej) => {
    const req = https.get(
      url,
      {
        family: 4,
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: referer || 'https://quote.eastmoney.com/',
          'Accept-Encoding': 'identity'
        },
        timeout: timeoutMs
      },
      (r) => {
        if (r.statusCode && r.statusCode >= 400) {
          r.resume();
          return rej(new Error('HTTP ' + r.statusCode));
        }
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
        r.on('error', rej);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', rej);
  });
}

/* ───────────────── ① 东财 clist：主力资金 / 60 日涨跌 / PE / PB ───────────────── */

/** 拉全市场一页；返回 { total, list } */
async function clistPage(pn) {
  const u =
    CLIST_API +
    '?pn=' + pn + '&pz=' + CLIST_PZ + '&po=1&np=1&fltt=2&invt=2&fid=f3' +
    '&fs=' + encodeURIComponent(CLIST_FS) +
    '&fields=f12,f14,f2,f3,f9,f23,f24,f62,f184';
  const j = await getJson(u, 'https://quote.eastmoney.com/');
  const diff = j?.data?.diff;
  const list = Array.isArray(diff) ? diff : diff && typeof diff === 'object' ? Object.values(diff) : [];
  return { total: Number(j?.data?.total || 0), list };
}

/** 全市场决策字段 → Map<code, {...}> */
async function fetchClistAll(log) {
  /* ⚠️ 首面拿不到 ≠ 整个 job 该失败：clist 的 CDN 会整段断连（2026-10-20 17:59 实测
     push2 返回 000 / ECONNRESET，而同机 datacenter、腾讯 qt 都 200）。
     两段跑的意义就在这——分位（慢、datacenter）与资金（快、push2）是两条独立的路，
     一条断了另一条照样该落盘，缺的字段在页面上显「—」（红线：缺数不造数）。
     ⇒ 首面失败就重试 RETRY 次；仍失败则退化为空 Map，分位继续跑。 */
  let first = null;
  for (let i = 0; i <= RETRY && !first; i++) {
    try {
      first = await clistPage(1);
    } catch (e) {
      if (i === RETRY) {
        log('⚠️ clist 首面失败（' + (e && e.message ? e.message : e) + '）：本轮资金/60日字段留空，分位照跑');
        return new Map();
      }
      await sleep(600 * (i + 1));
    }
  }
  const pages = Math.max(1, Math.ceil(first.total / CLIST_PZ));
  const acc = new Map();
  const take = (list) => {
    for (const r of list) {
      const code = String(r?.f12 || '');
      if (!/^\d{6}$/.test(code)) continue;
      const num = (v) => (v === '-' || v === null || v === undefined || v === '' ? NaN : Number(v));
      acc.set(code, {
        chg60d: num(r.f24),
        inflow: num(r.f62),
        inflowPct: num(r.f184),
        pe: num(r.f9),
        pb: num(r.f23)
      });
    }
  };
  take(first.list);
  const rest = [];
  for (let p = 2; p <= pages; p++) rest.push(p);
  let i = 0;
  const worker = async () => {
    for (;;) {
      const idx = i++;
      if (idx >= rest.length) return;
      try {
        const { list } = await clistPage(rest[idx]);
        take(list);
      } catch (e) {
        log('⚠️ clist 第 ' + rest[idx] + ' 页失败：' + (e && e.message ? e.message : e));
      }
    }
  };
  await Promise.all(Array.from({ length: CLIST_CONC }, worker));
  log('clist：total ' + first.total + ' · ' + pages + ' 页 · 取到 ' + acc.size + ' 只');
  return acc;
}

/* ───────────────── ② datacenter：5 年 PE/PB 序列 → 分位 ───────────────── */

/** 一次 datacenter 查询；返回 { rows, pages } */
async function dcQuery(filter, pageNumber, columns) {
  const u =
    DC_API +
    '?reportName=RPT_VALUEANALYSIS_DET' +
    '&columns=' + columns +
    '&filter=' + encodeURIComponent(filter) +
    '&pageNumber=' + pageNumber +
    '&pageSize=' + PAGE_SIZE +
    '&sortColumns=TRADE_DATE&sortTypes=-1';
  const j = await getJson(u, 'https://data.eastmoney.com/');
  return { rows: j?.result?.data || [], pages: j?.result?.pages || 0 };
}

/** 百分位：cur 在样本里的位置（0~100，越大越贵）。样本需已过滤为「有效值」。 */
function pctOf(sorted, cur) {
  if (!(sorted.length >= MIN_SAMPLE) || !Number.isFinite(cur)) return null;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= cur) lo = mid + 1;
    else hi = mid;
  }
  return Math.round((lo / sorted.length) * 1000) / 10;   // 一位小数，页面按整数显示
}

/** 拉一组代码的 5 年序列，算分位 */
async function groupValuation(codes, filterBase) {
  const out = {};
  const fields = 'SECURITY_CODE,TRADE_DATE,PE_TTM,PB_MRQ';
  /* 东财 datacenter 的 AND 语法：相邻括号并列即 AND（外面不要再套一层，套了返回 result:null） */
  const filter = '(SECURITY_CODE in (' + codes.map((c) => '"' + c + '"').join(',') + '))' + filterBase;
  const first = await dcQuery(filter, 1, fields);
  const buckets = new Map();
  const absorb = (rows) => {
    for (const r of rows) {
      const c = String(r.SECURITY_CODE || '');
      if (!c) continue;
      let b = buckets.get(c);
      if (!b) { b = { pe: [], pb: [], d: '' }; buckets.set(c, b); }
      if (!b.d && r.TRADE_DATE) b.d = String(r.TRADE_DATE).slice(0, 10);   // 降序 ⇒ 首行即最新交易日
      const pe = Number(r.PE_TTM);
      const pb = Number(r.PB_MRQ);
      if (Number.isFinite(pe) && pe > 0) b.pe.push(pe);
      if (Number.isFinite(pb) && pb > 0) b.pb.push(pb);
    }
  };
  absorb(first.rows);
  for (let p = 2; p <= first.pages; p++) {
    const nx = await dcQuery(filter, p, fields);
    absorb(nx.rows);
  }
  for (const [c, b] of buckets) {
    const peCur = b.pe[0];
    const pbCur = b.pb[0];
    if (!Number.isFinite(peCur) && !Number.isFinite(pbCur)) continue;
    out[c] = {
      pe: Number.isFinite(peCur) ? Math.round(peCur * 100) / 100 : null,
      pePct: pctOf([...b.pe].sort((x, y) => x - y), peCur),
      pb: Number.isFinite(pbCur) ? Math.round(pbCur * 100) / 100 : null,
      pbPct: pctOf([...b.pb].sort((x, y) => x - y), pbCur),
      n: b.pe.length,
      d: b.d
    };
  }
  return out;
}

/** 全量分位计算 */
async function fetchValuationAll(codes, fromYmd, log) {
  const filterBase = "(TRADE_DATE>='" + fromYmd + "')";
  const rows = {};
  const groups = [];
  for (let i = 0; i < codes.length; i += GROUP) groups.push(codes.slice(i, i + GROUP));
  let done = 0;
  let failedGroups = 0;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= groups.length) return;
      const g = groups[idx];
      try {
        Object.assign(rows, await groupValuation(g, filterBase));
      } catch (e) {
        failedGroups++;
        log('⚠️ 第 ' + idx + ' 组分位失败（' + g.length + ' 只）：' + (e && e.message ? e.message : e));
      }
      done += g.length;
      if (done % 500 < GROUP) log('分位进度 ' + done + '/' + codes.length + ' 只 · 已算 ' + Object.keys(rows).length);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { rows, failedGroups };
}

/* ───────────────── run ───────────────── */

export async function run(ctx) {
  const now = ctx.now || new Date();
  const core = ctx.core;
  const all = (core && core.ALL_STOCKS) || [];
  let codes = all.map((s) => String(s[0])).filter((c) => /^\d{6}$/.test(c));
  if (codes.length === 0) throw new Error('ALL_STOCKS 为空，无法取决策字段');
  /* 联调用：VALUATION_LIMIT=32 只跑前 32 只（不设则全量） */
  const limit = Number(process.env.VALUATION_LIMIT || 0);
  if (limit > 0) codes = codes.slice(0, limit);

  const today = ymd(now);
  const from = new Date(now.getTime() - WINDOW_YEARS * 365.25 * 86400000);
  const fromYmd = ymd(from);
  ctx.log('决策字段：' + codes.length + ' 只 · 分位窗口 ' + fromYmd + ' ~ ' + today);

  /* ① 主力资金 / 60 日 / PE / PB（快，每次必拉） */
  const extra = await fetchClistAll(ctx.log);

  /* ② 5 年分位（慢）：当日已有且非强制 ⇒ 复用 */
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(path.join(ctx.jobDir, 'latest.json'), 'utf8'));
  } catch { /* 首次跑没有旧产物 */ }
  const canReuse =
    !process.env.VALUATION_FORCE &&
    prev && prev.asOf === today && prev.rows &&
    Object.keys(prev.rows).length > codes.length * 0.9 &&
    (prev.valuation?.windowFrom === fromYmd || prev.windowFrom === fromYmd);
  let valRows = {};
  let failedGroups = 0;
  if (canReuse) {
    for (const c of codes) if (prev.rows[c]) valRows[c] = prev.rows[c];
    ctx.log('分位复用当日结果（' + Object.keys(valRows).length + ' 只），只刷新资金/60日字段');
  } else {
    const r = await fetchValuationAll(codes, fromYmd, ctx.log);
    valRows = r.rows;
    failedGroups = r.failedGroups;
  }

  /* ③ 合并落盘：分位（慢变量）+ clist（资金/涨跌）同一份，页面读一次就够 */
  const rows = {};
  for (const c of codes) {
    const v = valRows[c] || {};
    const e = extra.get(c) || {};
    const num = (x) => (Number.isFinite(x) ? x : null);
    /* PE/PB 现值优先用 datacenter（与分位同一口径：PE_TTM/PB_MRQ），没有再退回 clist 的 f9/f23 */
    const pe = num(v.pe) ?? num(e.pe);
    const pb = num(v.pb) ?? num(e.pb);
    if (pe === null && pb === null && !Number.isFinite(e.inflow) && !Number.isFinite(e.chg60d)) continue;
    rows[c] = {
      pe,
      pePct: v.pePct ?? null,
      pb,
      pbPct: v.pbPct ?? null,
      n: v.n ?? 0,
      d: v.d || today,
      chg60d: num(e.chg60d),
      inflow: num(e.inflow),
      inflowPct: num(e.inflowPct)
    };
  }

  const count = Object.keys(rows).length;
  const out = {
    asOf: today,
    valuation: { windowFrom: fromYmd, windowYears: WINDOW_YEARS, count, missing: codes.length - count, failedGroups },
    rows
  };
  ctx.writeJson('latest.json', out);
  ctx.log('完成：' + count + '/' + codes.length + ' 只（分位复用=' + canReuse + ' · 失败组 ' + failedGroups + '）');
  return { digest: count + '/' + codes.length };
}

/* ── CLI 直跑（手动补一次，不依赖调度器）：
 *    node scripts/engine/jobs/valuation.mjs
 *    VALUATION_FORCE=1 node scripts/engine/jobs/valuation.mjs    强制重算分位
 */
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('jobs/valuation.mjs')) {
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const JOB_DIR = path.join(ROOT, 'engine-data', 'jobs', 'valuation');
  fs.mkdirSync(JOB_DIR, { recursive: true });
  const core = await import(pathToFileURL(path.join(ROOT, 'engine-runtime', 'core.mjs')).href);
  const t0 = Date.now();
  run({
    id: 'valuation',
    now: new Date(),
    root: ROOT,
    core,
    jobDir: JOB_DIR,
    log: (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m),
    writeJson: (rel, obj) => {
      const p = path.join(JOB_DIR, rel);
      fs.writeFileSync(p, JSON.stringify(obj));
      console.log('写入 ' + p + '（' + (fs.statSync(p).size / 1024).toFixed(0) + 'KB）');
    }
  }).then((r) => console.log('done', r, ((Date.now() - t0) / 1000).toFixed(1) + 's'))
    .catch((e) => { console.error('FAIL', e); process.exit(1); });
}
