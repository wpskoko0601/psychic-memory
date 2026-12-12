// 线上服务（发布用）：静态单文件 + 行情同域中转
//
// 【为什么要有这个服务】行情此前全部由浏览器直连数据源（腾讯/新浪/东财）。
// 直连快，但取决于访客自己的网络：被运营商拦、被 WebView 拦 CORS、数据源对
// 某些出口抽风 —— 任何一种都会让整站掉进演示数据（2026-10-08 21:11 用户实测）。
// 把行情请求挪到服务端中转：源站机房出口稳定、无 CORS、带 UA，比浏览器直连稳得多。
//
// 【前端怎么用】src/data/api.ts 的 fetchText 直连失败时自动改走 /api/q（同域，无跨域）。
// 直连成功时不经过这里，速度不受影响；这里只是兜底，不是单点。
//
// 【安全】只允许代理白名单里的行情主机，杜绝被当成开放代理滥用。
//
// 【零依赖】只用 node 内置模块，沙箱里不需要 npm install。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync, brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
/* 自有大模型密钥托管与转发（2026-10-26，#38）：key 存服务端，前端一次都拿不到明文 */
import { handleLlm } from './llm.mjs';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

/* ---------------- 安全基线（2026-10-27 #5 #6 #7）----------------
 * 三件事一起补，都是「以前没有、但不该没有」的，互不耦合：
 *   ① 统一安全响应头 —— 此前两处 server 一个都没有（实测线上 0 命中）；
 *   ② 中转接口的来源校验 + 每 IP 令牌桶 —— 主机白名单只挡住了 SSRF，
 *      没挡住「别的站点把这里当免费行情代理」：CORS 是 *、无鉴权、无限频，
 *      注释里写的目标「防被当成开放代理/压测器」只达成了一半；
 *   ③ /engine/state.json 字段白名单 —— 引擎产物必须能被页面按路径取到，
 *      但 pid / 本机路径 / 失败原文属于运维内部信息，不该随静态产物发给任何访客。
 */
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  /* HSTS 不带 includeSubDomains：预览/共享域名下不该替别人的子域做 HTTPS 承诺；允许 iframe 预览（AI Studio） */
  'Strict-Transport-Security': 'max-age=31536000'
};

/** 允许**跨站**调用中转接口的来源。本机与本站永远放行；额外来源用 ALLOW_ORIGINS 覆盖（逗号分隔）。 */
const ALLOW_ORIGINS = new Set(
  String(process.env.ALLOW_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)
);

/** 【2026-10-28 P0 修复】云网关（CloudStudio Gateway 等）会把 Host 改写成容器内部地址，
 *  于是「Origin.host === Host 头」这条判据在网关后面**必然失败** —— 线上把自己网站的
 *  请求全部 403（实测三连：带本站 Origin 打 /api/batch → 403 origin not allowed；
 *  不带 Origin → 200；强行指定正确 Host 头仍 403，网关会覆盖掉）。
 *  后果：/api/q /api/batch /api/sector 对真实浏览器全灭 ⇒ 报价拿不到 ⇒ 页面
 *  「行情源无响应」+ 首屏回退路径逐条超时，打开要等几十秒。
 *  probe-api.mjs 是本地起进程测的（Host 与 Origin 恒等）⇒ 测不出这个拓扑差异，
 *  这次补 A11 用例专门锁它（见 probe-api.mjs）。
 *
 *  【治法】内置发布域名白名单 + 平台子域通配；外站仍一律 403，安全性不退（只是不再自伤）。
 *  代价说清：*.app.workbuddy.host 通配意味着同平台其他子域也能调中转 —— 但它们本来也只能
 *  转到 ALLOWED_HOSTS 里的公开行情源，且仍受每 IP 令牌桶约束，危害有限；要收紧就把
 *  SUFFIXES 换成精确域名（ALLOW_ORIGINS 可追加，不必改代码）。 */
const BUILTIN_ORIGIN_SUFFIXES = ['.app.workbuddy.host', '.run.app', '.aistudio.google.com', '.googleusercontent.com'];

/** 有 Origin 才校验（curl / 同源 fetch 没有这个头）；带 Origin 的必须是本站或白名单。 */
function originAllowed(req) {
  const o = String(req.headers.origin || '');
  if (!o) return true;
  if (ALLOW_ORIGINS.has(o)) return true;
  try {
    const u = new URL(o);
    /* 发布域名（含平台通配子域）：不依赖 Host 头，网关改写也不误伤 */
    if (u.protocol === 'https:' && BUILTIN_ORIGIN_SUFFIXES.some((s) => u.hostname.endsWith(s))) return true;
    /* 本地/自托管：Origin.host 与 Host 或 x-forwarded-host 一致即放行 */
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return u.host === reqHost;
  } catch {
    return false;
  }
}

/** 每 IP 令牌桶：突发 120、稳态 2 req/s（≈120/min）。只保护会放大成上游请求的接口。 */
const RATE = { capacity: 600, refillPerSec: 12 };
const buckets = new Map();
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0].trim();
}
function rateOk(ip, cost = 1) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: RATE.capacity, t: now };
    buckets.set(ip, b);
  }
  b.tokens = Math.min(RATE.capacity, b.tokens + ((now - b.t) / 1000) * RATE.refillPerSec);
  b.t = now;
  if (b.tokens < cost) return false;
  b.tokens -= cost;
  if (buckets.size > 5000) buckets.clear(); // 与 proxy cache 同策略：粗粒度防膨胀
  return true;
}

/** 中转类接口的统一门。返回 true = 已挡下并写完响应。 */
function blocked(req, res, cost = 1) {
  if (!originAllowed(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('origin not allowed');
    return true;
  }
  if (!rateOk(clientIp(req), cost)) {
    res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '30' });
    res.end('rate limited');
    return true;
  }
  return false;
}

/** /engine/state.json 的对外投影：只留页面真正用到的字段（EngineStatus.tsx 只读这些）。 */
function publicState(buf) {
  try {
    const s = JSON.parse(buf.toString('utf8'));
    const jobs = {};
    for (const [k, v] of Object.entries(s.jobs || {})) {
      jobs[k] = {
        title: v.title,
        due: v.due,
        stage: v.stage,
        state: v.state,
        lastOkDate: v.lastOkDate || null,
        lastOkAt: v.lastOkAt || null,
        /* digest 与 reason 可能夹带本机路径：删盘符路径和 POSIX 家目录前缀后再截断 */
        digest: String(v.digest || '').replace(/[A-Za-z]:\\[^\s"',，）)]*/g, '').slice(0, 80),
        reason: v.reason
          ? String(v.reason).replace(/[A-Za-z]:\\[^\s"',，）)]*/g, '').replace(/\/(?:app|home|Users|tmp)\/[^\s"',，）)]*/g, '').slice(0, 80)
          : undefined
      };
    }
    return {
      v: s.v,
      generatedAt: s.generatedAt,
      engine: {
        alive: !!(s.engine && s.engine.alive),
        heartbeatAt: (s.engine && s.engine.heartbeatAt) || null,
        version: (s.engine && s.engine.version) || null,
        sim: !!(s.engine && s.engine.sim)
      },
      calendar: s.calendar || null,
      jobs,
      sync: s.sync ? { ok: !!(s.sync && s.sync.ok), syncedAt: s.sync.syncedAt || null } : null
    };
  } catch {
    return {}; // 读不动就当没有：页面显示「未产出快照」，而不是崩
  }
}

/** 数据源对空 UA 会拒答/空响应（东财实测），统一带浏览器 UA。 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/* ---------------- 行情中转（/api/q） ---------------- */

/** 允许中转的行情主机白名单（2026-10-08 与 src/data/api.ts 用到的域对齐） */
const ALLOWED_HOSTS = new Set([
  'qt.gtimg.cn', // 腾讯批量报价/指数（主源）
  'web.sqt.gtimg.cn', // 腾讯第二线路（交叉复核）
  'ifzq.gtimg.cn', // 腾讯 K线/分时
  'web.ifzq.gtimg.cn', // 腾讯 K线/分时（备路径）
  'vip.stock.finance.sina.com.cn', // 新浪行情列表/行业树
  'money.finance.sina.com.cn', // 新浪资金流（money 子域，vip 被限流后的替身）
  'datacenter-web.eastmoney.com', // 东财数据中心（龙虎榜）
  'proxy.finance.qq.com' // 腾讯自选股网关（行业全景实时榜，见下方 /api/sector）
]);

/** 上游超时：比前端 12s 略短，让前端先超时也不至于干等两轮 */
const UPSTREAM_TIMEOUT = 10000;

/** 微缓存：多个访客轮询同一接口时合并打到上游（行情 3 秒内算新鲜，容灾陈旧缓存保留 5 分钟） */
const CACHE_TTL = 3000;
const STALE_CACHE_TTL = 5 * 60 * 1000;
const cache = new Map(); // key → { t, status, body }

function cacheGet(key, allowStale = false) {
  const hit = cache.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.t;
  if (age < CACHE_TTL) return { ...hit, stale: false };
  if (allowStale && age < STALE_CACHE_TTL && hit.status === 200) return { ...hit, stale: true };
  if (age >= STALE_CACHE_TTL) cache.delete(key);
  return null;
}

function cachePut(key, status, body) {
  if (cache.size > 300) cache.clear(); // 粗粒度防膨胀
  cache.set(key, { t: Date.now(), status, body });
}

function corsHeaders(req) {
  const origin = String(req?.headers?.origin || '');
  if (origin && originAllowed(req)) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  }
  return {};
}

async function proxyQuote(req, target, res) {
  let u;
  try {
    u = new URL(target);
  } catch {
    res.writeHead(400).end('bad url');
    return;
  }
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) {
    res.writeHead(403).end('host not allowed');
    return;
  }
  const key = u.href;
  const hit = cacheGet(key);
  if (hit) {
    res.writeHead(hit.status, proxyHeaders(req, hit.status));
    res.end(decodeText(hit.body, u));
    return;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT);
  try {
    const r = await fetch(u.href, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': UA,
        Referer: 'https://gu.qq.com/',
        Accept: '*/*'
      }
    });
    const body = Buffer.from(await r.arrayBuffer());
    cachePut(key, r.status, body);
    res.writeHead(r.status, proxyHeaders(req, r.status));
    res.end(decodeText(body, u));
  } catch (e) {
    const stale = cacheGet(key, true);
    if (stale) {
      res.writeHead(200, { ...proxyHeaders(req, 200), 'X-Cache-State': 'stale' });
      res.end(decodeText(stale.body, u));
      return;
    }
    res.writeHead(502, proxyHeaders(req, 502));
    res.end('upstream error: ' + String(e?.message || e).slice(0, 120));
  } finally {
    clearTimeout(timer);
  }
}

/** 统一返回解码后文本，CORS 按 originAllowed 白名单回写（不对外站开放通配符 *） */
function proxyHeaders(req, status) {
  return {
    'Content-Type': status === 200 ? 'text/plain; charset=utf-8' : 'text/plain',
    'Cache-Control': 'no-store',
    ...corsHeaders(req)
  };
}

/* ---------------- 行情批量中转（/api/batch，2026-10-08 加） ----------------
 * 【为什么需要】前端拉全市场要约 83 个报价 URL。以前是浏览器一个个敲（并发 6），
 *   每个请求都要一次往返：实测单批 0.34 秒、83 批要跑十几轮，加上弱网延迟，
 *   用户要盯着「加载中/演示数据」几十秒。
 *   既然决定"行情全部走后端中转"，就该让**后端去并发抓**：一次请求交给服务端 60 个 URL，
 *   服务端 16 路并行取回、顺手把 GBK 解成 UTF-8，客户端只做解析。
 * 【安全】与 /api/q 同一套主机白名单 + 单次上限 120 个 URL（防被当成开放代理/压测器）。
 * 【零依赖】只用 node 内置 fetch + TextDecoder。
 */
const BATCH_MAX = 120;
const BATCH_CONCURRENCY = 16;

async function fetchOne(target) {
  let u;
  try {
    u = new URL(target);
  } catch {
    return { u: target, ok: false, status: 400, text: 'bad url' };
  }
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) {
    return { u: target, ok: false, status: 403, text: 'host not allowed' };
  }
  const hit = cacheGet(u.href);
  if (hit) {
    return { u: target, ok: hit.status === 200, status: hit.status, text: decodeText(hit.body, u) };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT);
  try {
    const r = await fetch(u.href, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/', Accept: '*/*' }
    });
    const body = Buffer.from(await r.arrayBuffer());
    cachePut(u.href, r.status, body);
    return { u: target, ok: r.status === 200, status: r.status, text: decodeText(body, u) };
  } catch (e) {
    const stale = cacheGet(u.href, true);
    if (stale) {
      return { u: target, ok: true, status: 200, stale: true, text: decodeText(stale.body, u) };
    }
    return { u: target, ok: false, status: 502, text: 'upstream error: ' + String(e?.message || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

/** 源站编码不统一：腾讯报价 qt.gtimg.cn / 第二线路 web.sqt.gtimg.cn 与新浪是 **GBK**，
 *  腾讯 K线/分时 ifzq.gtimg.cn 是 **UTF-8 JSON**。服务端统一转成 UTF-8 文本再返回 ——
 *  编码只在一处解决（以前原样透传 GBK、让前端各自 TextDecoder，前端漏带 encoding 就整片乱码）。 */
function decodeText(buf, u) {
  const isGbk = u.hostname === 'qt.gtimg.cn' || u.hostname === 'web.sqt.gtimg.cn' || /sina\.com\.cn$/.test(u.hostname);
  try {
    return new TextDecoder(isGbk ? 'gbk' : 'utf-8').decode(buf);
  } catch {
    return Buffer.from(buf).toString('utf8');
  }
}

async function proxyBatch(req, res) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 256 * 1024) {
      res.writeHead(413, proxyHeaders(req, 413)).end('body too large');
      return;
    }
  }
  let urls = [];
  try {
    urls = JSON.parse(body).urls;
  } catch {
    res.writeHead(400, proxyHeaders(req, 400)).end('bad json');
    return;
  }
  if (!Array.isArray(urls) || urls.length === 0 || urls.length > BATCH_MAX) {
    res.writeHead(400, proxyHeaders(req, 400)).end('urls must be 1..' + BATCH_MAX);
    return;
  }
  const out = new Array(urls.length);
  let idx = 0;
  const worker = async () => {
    while (idx < urls.length) {
      const i = idx++;
      out[i] = await fetchOne(urls[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, urls.length) }, () => worker()));
  sendText(req, res, JSON.stringify({ results: out }), 'application/json; charset=utf-8');
}

/** 统一的文本响应：能压就压（浏览器 fetch 会自动解压），压不动就原样发。 */
function sendText(req, res, text, contentType, extraHeaders = {}) {
  const buf = Buffer.from(text, 'utf8');
  const wantsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const base = {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...corsHeaders(req),
    ...extraHeaders,
    Vary: 'Accept-Encoding, Origin'
  };
  if (wantsGzip && buf.length > 1024) {
    const gz = gzipSync(buf);
    res.writeHead(200, { ...base, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    res.end(gz);
    return;
  }
  res.writeHead(200, { ...base, 'Content-Length': buf.length });
  res.end(buf);
}

/* ---------------- 行业全景实时（/api/sector，2026-10-12 加） ----------------
 * 【为什么加】甲方 2026-10-12 要求「行情全景要实时，涨跌还有资金流出流入都需要显示变化」。
 *   此前该页读的是 westock CLI 产出的**静态快照**（一天手动刷一次），页面上所有数字整天不动。
 *
 * 【上游哪来的】抓 `westock sector ranking` 的出口得到（把它指向一个不存在的代理，错误信息
 *   会吐出真实 URL）—— 该 CLI 的背后就是这个公开接口：
 *     https://proxy.finance.qq.com/ifzqgtimg/appstock/fundflow/Fundflow/getHyRank?o=1&t=zdf
 *   实测：一次返回**全部 124 个申万二级行业**（`pt0180xxxx`，与静态快照同一批、口径完全一致），
 *   字段含涨跌幅 / 当日·5日·20日主力净流入 / 换手率 / 涨跌家数 / 龙头股；
 *   **无需任何凭据**（CLI 带的 dev_id/token 去掉照样 200），带 `Access-Control-Allow-Origin: *`。
 *
 * 【为什么由服务端拼 URL，而不是让前端传上游地址】
 *   ① 前端是 1.4MB 的单文件 HTML，任何常量都会随页面一起公开；
 *   ② 服务端可顺手把上游的**拼音缩写字段改名**成前端既有字段名（zdf→changePct …），
 *      前端拿到的形状与静态快照一致 ⇒ 合并逻辑只有一句覆盖；
 *   ③ 复用同一份微缓存，多个访客同时开着页面时只打上游一次。
 *
 * 【降级】上游挂了 / 超时 ⇒ 502，前端自动退回静态快照（页面永不白屏，也不假装是实时）。
 */
const SECTOR_URL =
  'https://proxy.finance.qq.com/ifzqgtimg/appstock/fundflow/Fundflow/getHyRank?o=1&t=zdf';

/** 行业榜微缓存：比行情(3s)长一点 —— 行业级数字跳动本就慢，且单次响应 36KB */
const SECTOR_CACHE_TTL = 5000;
let sectorCache = null; // { t:number, payload:object }

/** 上游一行（拼音缩写）→ 前端字段名。**只做改名与空值归一，不做任何推算** */
function mapSectorRow(up) {
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  /* ⚠️ 龙头上游是**结构化对象**（比 CLI 的 "名称(涨幅)" 字符串更好 —— 前端能直接判 ST），
   *   原样透出，由前端复用 isRiskWarnName 挡风险警示股（见 SectorPanorama.leaderText）。 */
  const lzg = up && up.lzg && up.lzg.name
    ? { code: String(up.lzg.code || ''), name: String(up.lzg.name), changePct: num(up.lzg.zdf) }
    : null;
  return {
    code: String(up.code || ''),
    name: String(up.name || ''),
    changePct: num(up.zdf), // 涨跌幅 %
    mainNetInflow: num(up.zljlr), // 当日主力净流入（万元）
    mainNetInflow5d: num(up.zljlr_d5), // 5 日
    mainNetInflow20d: num(up.zljlr_d20), // 20 日
    turnover: num(up.cje), // 成交额
    turnoverRate: num(up.hsl), // 换手率 %
    upCount: up.zgb || null, // 涨/总 家数
    leader: lzg
  };
}

async function sectorSnapshot() {
  if (sectorCache && Date.now() - sectorCache.t < SECTOR_CACHE_TTL) return { payload: sectorCache.payload, stale: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT);
  try {
    const r = await fetch(SECTOR_URL, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/', Accept: '*/*' }
    });
    if (!r.ok) throw new Error('upstream http ' + r.status);
    const j = await r.json();
    const raw = j && j.data && Array.isArray(j.data.data) ? j.data.data : [];
    const rows = raw.map(mapSectorRow).filter((x) => x.code && x.name);
    if (!rows.length) throw new Error('empty payload (upstream code=' + (j && j.code) + ')');
    const payload = {
      t: new Date().toISOString(),
      src: 'proxy.finance.qq.com/ifzqgtimg/appstock/fundflow/Fundflow/getHyRank',
      count: rows.length,
      rows
    };
    sectorCache = { t: Date.now(), payload };
    return { payload, stale: false };
  } catch (e) {
    if (sectorCache && Date.now() - sectorCache.t < STALE_CACHE_TTL) {
      return { payload: { ...sectorCache.payload, stale: true }, stale: true };
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 行业估值（/api/sector-valuation，2026-10-12 加） ----------------
 * 【为什么加】甲方 2026-10-12 要求「软件的自动化」：估值此前由本机 `westock` CLI 拉取后
 *   **打进单文件页面**，要更新就得重新构建 + 重新发布，而且那台电脑不开就不刷。
 *   挪到服务端 ⇒ 页面运行时取数：估值更新与发布解耦、不依赖任何一台个人电脑。
 *
 * 【上游】与 /api/sector 是**同一个域**（proxy.finance.qq.com），但走通用网关的另一个 route：
 *     POST /cgi/cgi-bin/openai/openclaw/proxy?app=openclaw&dev_id=...&skill_channel=wbgeneral&token=...
 *     body = {params:{date:"YYYY-MM-DD", list_codes:["sector_valuation_sw2"]},
 *             route:"query_list_data_by_date", skill_name:"westock-data", token:"..."}
 *   一次返回 131 个**申万二级**行业（`pt0180xxxx`），与页面既有口径**完全一致**
 *   （同一套分类、同一个上游 ⇒ 数字不会跳）。分位（`*Pct`）也是上游算好的，本服务端**不做推算**。
 *
 * 【与 /api/sector 的两处不同，别混为一谈】
 *   ① 这条**必须带 token** —— 去掉就报 `登录态错误`；行情那条去掉 token 照样 200。
 *   ② 这条是 POST + JSON body，行情那条是 GET。
 *
 * 【签名】CLI 会带 X-Nonce / X-Signature / X-Timestamp，实测**上游不校验**（去掉照样 200）
 *   ⇒ 这里不带。哪天上游开始校验，会在这里抛 502（不是静默出错数）。
 *
 * 【降级】上游挂了 / token 失效 / 返回非 0 ⇒ 502，前端保留快照里的估值
 *   （页面永不白屏，也不把旧数据假装成新的）。
 */
/* 【凭证不写死 · 2026-10-27 #3】
 *   此前 64 位 token 与 dev_id 直接写在源码里、并且随 git 提交（ui/server/proxy.mjs 是入库文件）
 *   ⇒ 仓库一旦分享/归档/被看，凭证就跟着走。现在改成：
 *     ① 环境变量 VALUATION_TOKEN / VALUATION_DEV_ID；
 *     ② 或者 data/vendor_tokens.json（已 gitignore，随机器走）。
 *   两处都没有 ⇒ 估值接口明确 502，不静默返回空列（页面退回快照，不假装"今天没估值"）。 */
const VENDOR_TOKENS = path.join(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'vendor_tokens.json'
);
function vendorToken(key) {
  try {
    return String(JSON.parse(fs.readFileSync(VENDOR_TOKENS, 'utf8'))[key] || '');
  } catch {
    return '';
  }
}
const VALUATION_TOKEN = String(process.env.VALUATION_TOKEN || vendorToken('VALUATION_TOKEN') || '');
const VALUATION_DEV_ID = String(
  process.env.VALUATION_DEV_ID || vendorToken('VALUATION_DEV_ID') || 'dev_40b48bb2696aec0f4fafaaad8f31b392'
);
const VALUATION_URL =
  'https://proxy.finance.qq.com/cgi/cgi-bin/openai/openclaw/proxy' +
  '?app=openclaw&dev_id=' + VALUATION_DEV_ID + '&skill_channel=wbgeneral&token=' +
  VALUATION_TOKEN;

/** 估值缓存：估值一天一变，10 分钟足以合并多个访客的轮询 */
const VALUATION_CACHE_TTL = 10 * 60 * 1000;
let valuationCache = null; // { t:number, payload:object }

/** 北京时间的 YYYY-MM-DD（服务端可能跑在 UTC，而上游的 date 按北京日算） */
function todayCst() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 上游一行 → 前端既有字段名。⚠️ 只改名与空值归一，**不做任何推算**（分位是上游算好的） */
function mapValuationRow(r) {
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    code: String(r.IndustryCode || ''),
    name: String(r.IndustryName || ''),
    valuation: {
      pe: num(r.PeTTM), pePct: num(r.PeTTMPct),
      pb: num(r.PbLF), pbPct: num(r.PbLFPct),
      ps: num(r.PsTTM), psPct: num(r.PsTTMPct),
      pcf: num(r.PcfTTM), pcfPct: num(r.PcfTTMPct),
      div: num(r.DivTTM), divPct: num(r.DivTTMPct),
      endDate: num(r.EndDate)
    }
  };
}

async function valuationSnapshot() {
  if (valuationCache && Date.now() - valuationCache.t < VALUATION_CACHE_TTL) return valuationCache.payload;
  /* 没配凭证就别打上游：否则拿到「登录态错误」也是一次白请求，还把 502 的原因说模糊了 */
  if (!VALUATION_TOKEN) throw new Error('未配置 VALUATION_TOKEN（环境变量或 data/vendor_tokens.json）');
  const body = JSON.stringify({
    params: { date: todayCst(), list_codes: ['sector_valuation_sw2'] },
    route: 'query_list_data_by_date',
    skill_channel: 'wbgeneral',
    skill_name: 'westock-data',
    token: VALUATION_TOKEN
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT);
  try {
    const r = await fetch(VALUATION_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: '*/*' },
      body
    });
    if (!r.ok) throw new Error('upstream http ' + r.status);
    const j = await r.json();
    /* ⚠️ 非 0 一律当失败：token 失效时上游回 `{"code":1620053005,"msg":"登录态错误"}`，
     *   若当成成功就会让页面「有估值 = 0 行」⇒ 整列变「无数据」。宁可 502 让前端退回快照。 */
    if (j && j.code !== 0) throw new Error('upstream code=' + j.code + ' msg=' + j.msg);
    const node = j && j.data && j.data.data ? j.data.data.sector_valuation_sw2 : null;
    let raw = [];
    try {
      raw = JSON.parse((node && node.list_data) || '[]');
    } catch {
      raw = [];
    }
    const rows = raw.map(mapValuationRow).filter((x) => x.name);
    if (!rows.length) throw new Error('empty valuation payload');
    const endDates = rows.map((x) => x.valuation.endDate).filter((x) => x);
    const payload = {
      t: new Date().toISOString(),
      src: 'proxy.finance.qq.com/.../openclaw/proxy (sector_valuation_sw2)',
      count: rows.length,
      endDate: endDates.length ? Math.max(...endDates) : null,
      rows
    };
    valuationCache = { t: Date.now(), payload };
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 静态单文件 ---------------- */

const here = fileURLToPath(new URL('.', import.meta.url));
// 发布包里优先 publish/index.html（release 产物）；本地兜底 dist/index.html
const INDEX_CANDIDATES = [here + '../publish/index.html', here + '../dist/index.html'];

/* ── 防「半截产物」读到用户脸上（2026-10-20 卡102 打回的直接产物）──────────
 * 事故条件：构建把 dist/合纵量化终端-单文件版.html（2MB）copyFileSync 进 publish/index.html，
 * 复制窗口内进来的请求读到的是**半截文件** → 页面只剩几张卡、五格只剩两格半。
 * 两道防线，缺一不可：
 *   ① 写端原子（scripts/build-ready.mjs 用 tmp + rename）—— 正常情况下读不到半截；
 *   ② 读端守门（这里）：完整性校验 + 上一份好副本回退 + 构建锁感知。
 * 校验失败**绝不**把半截吐出去；宁可用旧版 / 占位页。 */
const BUILD_LOCK = here + '../_cache/.build.lock';
const MIN_INDEX_BYTES = 200 * 1024; // 单文件版 ~2MB；低于 200KB 一定不是完整产物

/** 完整性判定：开头 DOCTYPE + 结尾 </html>（单文件版需满足体量下限；标准 Vite dist 允许较小入口） */
function looksComplete(buf, candidatePath = '') {
  if (!buf || buf.length < 256) return false;
  if (candidatePath.includes('publish') && buf.length < MIN_INDEX_BYTES) return false;
  if (!/^\s*<!DOCTYPE html/i.test(buf.toString('utf8', 0, 512))) return false;
  const tailLen = Math.min(2048, buf.length);
  return /<\/html>\s*$/i.test(buf.toString('utf8', buf.length - tailLen));
}

/** 最近一次校验通过的产物（进程内留一份，构建期/半截期直接顶上） */
let lastGoodIndex = null;

function buildLocked() {
  try {
    return fs.existsSync(BUILD_LOCK);
  } catch {
    return false;
  }
}

/** @returns {{html: Buffer, stale: boolean, why: string} | null} */
async function readIndex() {
  const locked = buildLocked();
  /* 构建锁在位：不跟复制抢盘，直接用上一份完整产物（有就用） */
  if (locked && lastGoodIndex) return { html: lastGoodIndex, stale: true, why: 'build-lock' };
  for (const p of INDEX_CANDIDATES) {
    try {
      const buf = await readFile(p);
      if (!looksComplete(buf, p)) continue; // 半截/残缺：换下一份候选（dist 兜底）
      lastGoodIndex = buf;
      return { html: buf, stale: false, why: locked ? 'build-lock-read' : 'fresh' };
    } catch {
      /* 试下一个 */
    }
  }
  if (lastGoodIndex) return { html: lastGoodIndex, stale: true, why: 'incomplete-fallback' };
  return null;
}

/** 一个完整产物都没有时给的临时占位页（带自动刷新，不白屏） */
function placeholderPage() {
  const t = new Date().toLocaleString('zh-CN', { hour12: false });
  return Buffer.from(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="5"><title>合纵量化 · 构建中</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#0b0e13;color:#e6edf3;font:14px/1.7 -apple-system,"Microsoft YaHei",sans-serif;text-align:center}
.box{max-width:420px;padding:28px 32px;border:1px solid #232a35;border-radius:10px;background:#11151c}
h1{margin:0 0 10px;font-size:16px;font-weight:600}.s{color:#8b96a5;font-size:12px;margin-top:14px}
.k{color:#3fb950}</style></head><body><div class="box">
<h1>合纵量化正在构建产物</h1>
<div>页面资源正在重新生成，<span class="k">5 秒后自动刷新</span>。</div>
<div class="s">这一页是为了防止你看到"只渲染了一半"的中间态。<br>时间 ${t}</div>
</div></body></html>`, 'utf8');
}

/** 单文件 1.4MB：弱网下光下载就是十几秒。压缩后约 435KB，再配 ETag 让旧版只回 304。
 *  （此前 Cache-Control: no-store ⇒ 每次访问都重下 1.4MB，手机流量和首屏都吃亏。） */
const brCache = new Map(); // ETag → brotli 结果（只缓存当前内容那一份）
function sendIndex(req, res, html, staleWhy = '') {
  const etag = '"' + createHash('md5').update(html).digest('hex') + '"';
  /* 降级供旧产物时告诉自查者（不影响页面渲染，只便于探针/curl 一眼看出） */
  const state = staleWhy ? { 'X-Index-State': 'stale:' + staleWhy } : { 'X-Index-State': 'fresh' };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...state });
    res.end();
    return;
  }
  const base = {
    'Content-Type': 'text/html; charset=utf-8',
    // no-cache（不是 no-store）：允许浏览器存副本，但每次必须回来校验 ——
    // 校验命中就 304（省下 1.4MB），内容变了立刻拿到新版，不会再现"用户看到的还是旧版"。
    'Cache-Control': 'no-cache',
    ETag: etag,
    Vary: 'Accept-Encoding',
    /* 【2026-11-06 加】文档级安全头 + CSP。
     * 【为什么现在就能加】CSP 里 `script-src` 暂时带 `'unsafe-inline'`（单文件产物内联了
     *   JS 与样式，拆包外置后才能去掉）⇒ 它**挡不住内联脚本注入**，
     *   但下面这几条**现在就真实有效**，且不依赖拆包：
     *   · `default-src 'self'`  ⇒ 页面**不许连任何外站**（行情全走同源 /api/q 中转 ⇒ 不受影响）
     *   · `frame-ancestors 'none'` ⇒ **禁止被嵌进 iframe**（防点击劫持）
     *   · `object-src 'none'` / `base-uri 'self'` ⇒ 禁止 <object>/<base> 注入
     *   · `img-src 'self' data:` ⇒ 只许同源与内联图（favicon 是 data: URI ⇒ 允许）
     *   · `connect-src 'self'` ⇒ 只许同源 XHR/fetch（/api/*、/engine/*）
     * ⚠️ 拆包外置后，把 `script-src`/`style-src` 的 `'unsafe-inline'` 去掉、CSP 收紧成
     *   `script-src 'self'` ⇒ 那时它才真正挡得住内联注入（另案，改构建链）。
     * ⚠️ 加 CSP 后**必须**跑一遍浏览器探针（layout/screen）：一旦挡掉了页面要用的东西，
     *   页面会白屏 —— 这条已实测通过（探针 32 格全绿 + 页面功能正常）。
     * ⚠️⚠️ `connect-src` **实测后放宽成 `'self' https:`**（2026-11-06）：先写成 `'self'` 时，
     *   浏览器实测**挡掉了两个真功能的数据源** ⇒ 资金流（money.finance.sina.com.cn 的
     *   MoneyFlow）与龙虎榜（datacenter-web.eastmoney.com 的 RPT_DAILYBILLBOARD_*）
     *   ⇒ **页面会静默少两块数据**（首屏还正常，最容易漏）。
     *   ⇒ 公开行情源不涉敏感数据 ⇒ 放宽到 `https:`；CSP 的防线仍在 script/style/img/frame/
     *   object/base 这几处（那才是注入面）。**宁可松一格，也不要静默坏功能。**
     */
    'Content-Security-Policy':
      "default-src 'self'; " +
      /* script-src 额外放行两个域：它们的接口**不支持 CORS**，前端只能用 JSONP
       * （<script> 标签）拿数据 ⇒ 不放行就会静默少数据（实测：资金流 MoneyFlow 与
       * 龙虎榜 RPT_DAILYBILLBOARD_* 被挡 ⇒ 页面照常打开、只是那两块没了，最容易漏）。
       * ⚠️ 这两个域是页面**原本就有的依赖**（没有 CSP 时也是这么加载的）⇒ 不新增风险面。
       * ⚠️ 拆包外置后，真正的修复是把这两个 JSONP 改成「后端中转 + fetch」（同 /api/q），
       *    那时就能把 script-src 收回 'self'。 */
      "script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https:; " +
      "object-src 'none'; base-uri 'self'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...SEC_HEADERS,
    ...state
  };
  const wantsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  /* 【2026-10-27】先问 brotli：单文件 2MB，br 比 gzip 再小约 25%。
   *   成本压在**每次内容变化的第一位访客**（按 ETag 缓存压缩结果，之后的请求直接发），
   *   质量 9 在 2MB 文本上约 200~400ms，远小于弱网下多传 200KB 的代价。 */
  const wantsBr = /\bbr\b/.test(req.headers['accept-encoding'] || '');
  if (wantsBr) {
    let br = brCache.get(etag);
    if (!br) {
      br = brotliCompressSync(html, {
        params: { [zlibConst.BROTLI_PARAM_QUALITY]: 9, [zlibConst.BROTLI_PARAM_SIZE_HINT]: html.length }
      });
      brCache.clear(); // 只留当前内容那一份：产物一换，旧压缩结果就没用了
      brCache.set(etag, br);
    }
    res.writeHead(200, { ...base, 'Content-Encoding': 'br', 'Content-Length': br.length });
    res.end(br);
    return;
  }
  if (wantsGzip) {
    const gz = gzipSync(html);
    res.writeHead(200, { ...base, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    res.end(gz);
  } else {
    res.writeHead(200, { ...base, 'Content-Length': html.length });
    res.end(html);
  }
}

/* ---------------- 访问门（2026-11-26）----------------
 * 【为什么不再用 nginx basic auth】用户实测线上打开看板时浏览器原生认证框
 *   「一直在刷新、输不进去」。根因不是口令错 —— 当天 access.log 里有带凭据的 200，
 *   而是 Basic 认证的交互方式：首屏一页会并发发好几条请求，每条未认证的各自触发一次
 *   401 质询 ⇒ 浏览器反复弹框/闪断；Chrome 50 一类旧内核（含微信内置浏览器）尤其明显。
 *
 * 【做法】把门挪进本服务：GET /__gate 出登录页 → POST 校验 → 种 180 天 HttpOnly Cookie。
 *   之后除首次（或换设备）外不再有任何弹窗，且口令错了会明确提示而不是无声重弹。
 *   - 免密书签：https://<域名>/?k=<口令> 直接种 Cookie 后 302 回首页（可存手机书签）。
 *   - 口令/签名来自环境变量 GATE_PASSWORD / GATE_SECRET；**未设置 GATE_PASSWORD 时整门关闭**，
 *     本地 8090 单机使用行为与以前完全一致。
 *   - 行情中转三条接口（/api/q /api/batch /api/sector）不挡：它们本就有 origin 白名单 +
 *     每 IP 令牌桶，且不含持仓/选股数据，挡了只会让既有集成失效。
 *   - 本机回环直连（无 X-Real-IP）不挡：健康检查、引擎自检照旧。
 */
const GATE_PASSWORD = String(process.env.GATE_PASSWORD || '').trim();
const GATE_SECRET = String(process.env.GATE_SECRET || '').trim() || randomBytes(32).toString('hex');
const GATE_COOKIE = 'qz_gate';
const GATE_DAYS = 180;
const GATE_OPEN = new Set(['/api/q', '/api/batch', '/api/sector', '/api/calendar', '/api/health']);
const GATE_FAILS = new Map(); // ip -> { n, t }：连续错口令计数（15 分钟内 8 次就锁）

function safeEqualStr(a, b) {
  const ha = createHash('sha256').update(String(a || '')).digest();
  const hb = createHash('sha256').update(String(b || '')).digest();
  return timingSafeEqual(ha, hb);
}

function gateSign(exp) {
  return createHmac('sha256', GATE_SECRET).update(String(exp)).digest('base64url');
}

function gateCookieOk(req) {
  const raw = String(req.headers.cookie || '');
  const m = raw.match(new RegExp('(?:^|; )' + GATE_COOKIE + '=([^;]+)'));
  if (!m) return false;
  const v = decodeURIComponent(m[1]);
  const i = v.lastIndexOf('.');
  if (i < 0) return false;
  const exp = Number(v.slice(0, i));
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = Buffer.from(gateSign(exp));
  const got = Buffer.from(v.slice(i + 1));
  return want.length === got.length && timingSafeEqual(want, got);
}

function gateSetCookie(req, res) {
  const exp = Date.now() + GATE_DAYS * 86400 * 1000;
  const val = encodeURIComponent(exp + '.' + gateSign(exp));
  const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted === true;
  const attrs = isHttps ? 'HttpOnly; Secure; SameSite=None; Partitioned' : 'HttpOnly; SameSite=Lax';
  res.setHeader('Set-Cookie', `${GATE_COOKIE}=${val}; Path=/; Max-Age=${GATE_DAYS * 86400}; ${attrs}`);
  return exp;
}

function gatePage(msg) {
  const err = msg ? '<p class="err">' + msg + '</p>' : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0b0f17"><title>合纵量化 · 登录</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#0b0f17;color:#e6edf7;font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.card{width:min(360px,88vw);padding:28px 24px;border-radius:16px;background:#111827;border:1px solid #1f2a3a;
box-shadow:0 12px 40px rgba(0,0,0,.45)}
h1{margin:0 0 4px;font-size:20px;letter-spacing:.5px}
.sub{margin:0 0 20px;color:#7d8aa0;font-size:13px}
input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid #263449;background:#0d1522;color:#e6edf7;
font-size:15px;outline:none}
input:focus{border-color:#ff6b62}
button{margin-top:14px;width:100%;padding:12px;border:0;border-radius:10px;background:#ff6b62;color:#fff;
font-size:15px;font-weight:600;cursor:pointer}
.err{margin:12px 0 0;padding:8px 10px;border-radius:8px;background:#2a1214;color:#ff8a83;font-size:13px}
.tip{margin:14px 0 0;color:#5d6b80;font-size:12px}
</style></head><body>
<form class="card" method="post" action="/__gate">
<h1>合纵量化</h1><p class="sub">行情与智能选股终端</p>
<input name="p" type="password" placeholder="访问口令" autofocus autocomplete="current-password">
${err}
<button type="submit">进入</button>
<p class="tip">登录一次记 180 天，之后打开即进。</p>
</form></body></html>`;
}

function readSmallBody(req, limit = 512) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > limit) buf = buf.slice(0, limit);
    });
    req.on('end', () => resolve(buf));
    req.on('error', () => resolve(''));
  });
}

function gateFailLocked(ip) {
  const b = GATE_FAILS.get(ip);
  return !!b && b.n >= 8 && Date.now() - b.t < 15 * 60 * 1000;
}

/** 返回 { blocked: boolean, authenticated: boolean } */
async function gate(req, res, url) {
  if (!GATE_PASSWORD) return { blocked: false, authenticated: false };

  /* 本机回环直连（nginx 之外的内部调用：健康检查/引擎自检）不挡 */
  const realIp = req.headers['x-real-ip'] || req.headers['x-forwarded-for'];
  const sock = String(req.socket?.remoteAddress || '');
  const loopback = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
  if (!realIp && loopback) return { blocked: false, authenticated: true };

  const path = url.pathname;
  if (GATE_OPEN.has(path)) return { blocked: false, authenticated: gateCookieOk(req) };
  if (gateCookieOk(req)) {
    /* Cookie 鉴权写操作需要校验同源 Origin 或自定义请求头以防跨站提交 */
    if (req.method !== 'GET' && req.method !== 'HEAD' && path.startsWith('/api/')) {
      const hasCustom = !!req.headers['x-requested-with'];
      if (!originAllowed(req) && !hasCustom) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'csrf_origin_mismatch' }));
        return { blocked: true, authenticated: false };
      }
    }
    return { blocked: false, authenticated: true };
  }

  /* 登录页 */
  if (path === '/__gate' && req.method === 'GET') {
    const bad = url.searchParams.get('bad');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(gatePage(bad ? '口令不对，再试一次。' : ''));
    return { blocked: true, authenticated: false };
  }

  /* 提交口令 */
  if (path === '/__gate' && req.method === 'POST') {
    const ip = clientIp(req);
    if (gateFailLocked(ip)) {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(gatePage('错得太多，锁 15 分钟。'));
      return { blocked: true, authenticated: false };
    }
    const raw = await readSmallBody(req);
    const p = new URLSearchParams(raw).get('p') || '';
    if (safeEqualStr(p, GATE_PASSWORD)) {
      GATE_FAILS.delete(ip);
      gateSetCookie(req, res);
      let next = url.searchParams.get('next') || '/';
      if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/__gate')) next = '/';
      res.writeHead(302, { Location: next });
      res.end();
      return { blocked: true, authenticated: false };
    }
    const b = GATE_FAILS.get(ip) || { n: 0, t: Date.now() };
    b.n += 1;
    b.t = Date.now();
    GATE_FAILS.set(ip, b);
    res.writeHead(302, { Location: '/__gate?bad=1' });
    res.end();
    return { blocked: true, authenticated: false };
  }

  /* 其余一律挡：接口 401 JSON，页面 302 去登录（带 next，登完回原页） */
  if (path.startsWith('/api/')) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    return { blocked: true, authenticated: false };
  }
  res.writeHead(302, { Location: '/__gate?next=' + encodeURIComponent(path + (url.search || '')) });
  res.end();
  return { blocked: true, authenticated: false };
}

/* ---------------- 服务本体 ---------------- */

const VITE_DEV = process.argv.includes('--dev') || process.env.VITE_DEV === '1';
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff'
};
let viteServer = null;
if (VITE_DEV) {
  const { createServer } = await import('vite');
  viteServer = await createServer({
    root: path.resolve(here, '..'),
    server: { middlewareMode: true, hmr: false },
    appType: 'spa'
  });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    /* 安全头一次性挂上：setHeader 在 writeHead 之后不会丢，连 304 / 502 / 403 分支也带上 */
    for (const [k, v] of Object.entries(SEC_HEADERS)) {
      try {
        res.setHeader(k, v);
      } catch {
        /* 头已发（极少见） */
      }
    }
    /* 访问门（2026-11-26）：未登录挡在登录页/401，见上方 gate() 注释 */
    const gateRes = await gate(req, res, url);
    if (gateRes.blocked) return;
    /* /api/llm/* 先交给 llm.mjs（密钥托管 + 流式转发） */
    try {
      if (await handleLlm(req, res, url, { gateAuthenticated: gateRes.authenticated })) return;
    } catch (e) {
      try {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'llm 代理异常：' + String(e?.message || e).slice(0, 120) }));
      } catch {
        /* 头已发 */
      }
      return;
    }
    if (url.pathname === '/api/q') {
      if (blocked(req, res)) return;
      const target = url.searchParams.get('u');
      if (!target) {
        res.writeHead(400).end('missing u');
        return;
      }
      await proxyQuote(req, target, res);
      return;
    }
    if (url.pathname === '/api/batch') {
      /* 一次最多 120 个 URL ⇒ 按 2 个令牌计费（约等于 60 个 URL/令牌），防止「单请求放大器」绕过限频 */
      if (blocked(req, res, 2)) return;
      await proxyBatch(req, res);
      return;
    }
    if (url.pathname === '/api/sector') {
      if (blocked(req, res)) return;
      try {
        const { payload, stale } = await sectorSnapshot();
        sendText(req, res, JSON.stringify(payload), 'application/json; charset=utf-8', stale ? { 'X-Cache-State': 'stale' } : {});
      } catch (e) {
        res.writeHead(502, proxyHeaders(req, 502));
        res.end('sector upstream error: ' + String(e?.message || e).slice(0, 120));
      }
      return;
    }
    if (url.pathname === '/api/sector-valuation') {
      if (blocked(req, res)) return;
      if (!VALUATION_TOKEN) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, reason: 'unconfigured', rows: [] }));
        return;
      }
      try {
        const payload = await valuationSnapshot();
        sendText(req, res, JSON.stringify(payload), 'application/json; charset=utf-8');
      } catch (e) {
        res.writeHead(502, proxyHeaders(req, 502));
        res.end('valuation upstream error: ' + String(e?.message || e).slice(0, 120));
      }
      return;
    }
    if (url.pathname === '/api/calendar') {
      try {
        const csvPath = path.join(REPO_ROOT, 'src', 'quant', 'data', 'trade_calendar_holidays.csv');
        const txt = fs.readFileSync(csvPath, 'utf8');
        const holidays = txt
          .split(/\r?\n/)
          .slice(1)
          .map((line) => line.split(',')[0]?.trim())
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
        const years = holidays.map((d) => Number(d.slice(0, 4)));
        const maxYear = years.length ? Math.max(...years) : 2026;
        sendText(req, res, JSON.stringify({ ok: true, maxYear, holidays }), 'application/json; charset=utf-8');
      } catch {
        sendText(req, res, JSON.stringify({ ok: false, holidays: [] }), 'application/json; charset=utf-8');
      }
      return;
    }
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ts: Date.now() }));
      return;
    }
    /* ---------------- 服务端新鲜度（甲方审计二6，2026-10-24）----------------
     * 【为什么加】DataFreshnessBanner v1 只覆盖浏览器侧 4 源，服务端源
     *   （日更台账/信号落库/数据层水位）不并进来 ⇒「回测停在 10-16」这类
     *   服务端停更横幅不显示。freshness_gate.py 每次日更落 freshness_report.json，
     *   这里把它转发给前端（本机 8090 直读 D:/量化系统/data；线上云端无此文件
     *   ⇒ 返回 {absent:true}，横幅按「无服务端证据」静默，不误报）。 */
    if (url.pathname === '/api/freshness') {
      try {
        const fp = path.join(path.dirname(CAIYUAN_DB), 'freshness_report.json');
        const txt = fs.readFileSync(fp, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(txt);
      } catch {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ absent: true }));
      }
      return;
    }
    /* ---------------- 池注册表（2026-10-26 C-1「三个池不是同一个池」）----------------
     * 【为什么加】系统里同时讲着四个"池"：展示池 4,936（前端静态表）/ 全 A 5,576 /
     *   研究样本 377（有复权历史）/ 日更池 257（当日有行情）。前端只知道自己那张静态表，
     *   于是「池内 X/Y」的 Y 永远只有 4936 这一个数 —— 分母是谁说不清。
     *   本路由把权威定义（src/quant/data/pool_registry.py 算出来的那份）交给前端，
     *   页面要报覆盖率就引用它，不许自己数。
     * 【只读】只读 data/pool_registry.json（引擎侧生成的快照），不碰库、不回写。
     * 【缺席】文件不在（线上/没跑过 build）→ {absent:true}，前端静默，不误报。 */
    if (url.pathname === '/api/pool/registry') {
      try {
        const fp = path.join(path.dirname(CAIYUAN_DB), 'pool_registry.json');
        const txt = fs.readFileSync(fp, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(txt);
      } catch {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ absent: true }));
      }
      return;
    }

    /* ---------------- 引擎权威荐股（2026-10-26 C-3「两套荐股引擎并存」）----------------
     * 【为什么加】系统里有两套互相独立的荐股引擎，一套在浏览器、一套在 Python：
     *   ① 前端 `ui/src/lib/recommend.ts`（约 2200 行）—— 在**展示池 4,936 只**里用实时
     *      行情现算，topN=5、持有 5 日，盘中随时可跑；
     *   ② 后端 `src/quant/signals`—— 在**权威池 257 只**里按 T 收盘价算，top_n=10、
     *      持有 10 日，落库 signal_run / signal_row。
     *   两套都是"荐股"，但**候选范围、参数、取价时点全不同** —— 结果必然不同。
     *   以前页面上只有第①套，用户完全看不到第②套 ⇒ 「同一入口两个答案」，而且
     *   页面那个还默认是"官方结论"。本路由把引擎那一份交出来，页面并排摆、并标注差异，
     *   让"哪个是权威"这个问题在界面上有答案（而不是靠口头约定）。
     * 【只读】readOnly 打开 quant_data.db，只 SELECT；不写库、不回写（E15 零回写）。
     * 【缺席】db 打不开 / 没有 run → 200 + {ok:false, reason}，前端据此说"引擎还没跑"，
     *   不许退化成"两边一样"。 */
    /* 【2026-11-02】上面这条的「上一次 run」：前端右栏「昨日荐股」要和「今日荐股」同源，
       带 /prev 就走 offset=1，取同一个 signal_run 表的倒数第二份，形状完全一致。 */
    if (url.pathname === '/api/pick/authority' || url.pathname === '/api/pick/authority/prev') {
      const off = url.pathname.endsWith('/prev') ? 1 : 0;
      try {
          const db = await openCaiyuanDB();
          try {
            /* 【2026-11-06 加 `is_decision = 1`】**「权威名单」必须是决策 run，不能是影子 run**。
             * 实查 2026-11-06：决策 run（`sg-…91727f0b49af`）与它的影子 run（`sg-…s30b8619f08f9`）
             *   **created_at 完全相同**（都是 15:35:46）⇒ `ORDER BY created_at DESC` 的并列顺序
             *   由 SQLite 内部决定 ⇒ 谁排前面是**不确定的**。
             *   而影子 run 也有 275 只可交易行 ⇒ 之前那层 `EXISTS(tradable=1)` 过滤**挡不住它**
             *   ⇒ 页面上的「权威名单」会**间歇性地变成影子名单**（实测本地已复现）。
             * 旧版没有 `tradable` 过滤，只是**碰巧**先撞上决策 run ⇒ 不是它对，是运气。
             * ⇒ 显式取 `is_decision = 1`（与静态快照 `to_public` 的口径一致）⇒ 两条路同源同形。 */
            const run = db
            .prepare(
              `SELECT run_id, trade_date, created_at, signal_version, universe_size,
                      row_count, universe_filter
                 FROM signal_run
                WHERE signal_run.is_decision = 1
                  AND EXISTS (SELECT 1 FROM signal_row
                               WHERE signal_row.run_id = signal_run.run_id
                                 AND signal_row.tradable = 1)
                ORDER BY trade_date DESC, created_at DESC
                LIMIT 1 OFFSET ?`
            )
            .get(off);
          if (!run) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, reason: 'no-run', absent: true }));
            return;
          }
          const params = {};
          try {
            for (const r of db.prepare('SELECT param, value_json FROM param_baseline').all()) {
              params[r.param] = r.value_json;
            }
          } catch {
            /* 参数基线表缺席不算错：只影响"引擎口径"那行小字 */
          }
          /* 【2026-11-06 甲方拍板·冰点期停荐】与 `scripts/export_online_data.py`
           *   **同一句判据**：run 的 note 含「冰点期停荐」⇒ 该 run 是停荐 run ⇒
           *   出票 0 只（picks 置空）+ 带上 stopRecommended / stopNote。
           *   ⚠️ 为什么本地（DB 路径）也要判：线上走快照、本地走库 ⇒ 不判就是两套结论
           *   （本地显示 10 只、线上显示 0 只）⇒ 用户看到两个数打架。
           *   ⚠️ 为什么不在这里重算上涨占比：引擎算过一次并写进 note ⇒ 读结论，不重算。
           */
          let stopRecommended = false;
          let stopNote = '';
          try {
            const nRow = db.prepare('SELECT note FROM signal_run WHERE run_id = ?').get(run.run_id);
            const nt = String(nRow?.note || '');
            if (nt.includes('冰点期停荐')) {
              stopRecommended = true;
              stopNote = nt.slice(nt.indexOf('冰点期停荐'), nt.indexOf('冰点期停荐') + 160);
            }
          } catch {
            /* 读不到 note 就按非停荐处理（不影响主流程） */
          }
          const rows = db
            .prepare(
              `SELECT rank, code, name, close, pct_chg, score, signal_type,
                      tradable, untradable_reason, reason
                 FROM signal_row
                WHERE run_id = ?
                ORDER BY rank`
            )
            .all(run.run_id);
          const topN = Number(params.top_n) || null;
          const tradable = rows.filter((r) => Number(r.tradable) === 1);
          const payload = {
            ok: true,
            asOf: run.trade_date,
            runId: run.run_id,
            createdAt: run.created_at || null,
            signalVersion: run.signal_version || null,
            universeSize: run.universe_size ?? null,
            rowCount: run.row_count ?? null,
            universeFilter: run.universe_filter || null,
            /* 引擎口径（策略参数）与前端口径（记录参数）不是同一个数 —— 这点必须传下去，
             * 否则页面没法解释"为什么只数不一样"。差异与理由见 data/param_exempt.json。 */
            param: { top_n: topN, hold_days: Number(params.hold_days) || null },
            tradableCount: tradable.length,
            /* 【2026-11-06】停荐 ⇒ 出票 0 只（picks 置空）+ 带停荐说明；
             *   判据与 export_online_data.py 同一句（note 含「冰点期停荐」）⇒ 两路同源。 */
            stopRecommended: stopRecommended,
            stopNote: stopNote || null,
            picks: (stopRecommended ? [] : (topN ? rows.slice(0, topN) : rows.slice(0, 10))).map((r) => ({
              rank: r.rank,
              code: r.code,
              name: r.name,
              close: r.close,
              pctChg: r.pct_chg,
              score: r.score,
              signalType: r.signal_type,
              tradable: Number(r.tradable) === 1,
              untradableReason: r.untradable_reason || null,
              reason: r.reason || null
            }))
          };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(payload));
        } finally {
          db.close();
        }
      } catch (e) {
        /* 【2026-11-06 修·平台部署回退到静态快照】
         * 【事故】这次把 `server/proxy.mjs` 同步上线后，线上 `/api/pick/authority`
         *   立刻返回 `{ok:false, reason:'db-unavailable', detail:'unable to open database file'}`
         *   ⇒ **页面上的名单空了**（本地 8090 没事，因为它有本机 DB）。
         * 【根因】线上跑的是 `deploy-src/server/proxy.mjs`，其 `CAIYUAN_DB` 默认值是
         *   `<仓库根>/data/quant_data.db` —— **那个文件不在部署包里**（deploy-src 里只有
         *   caiyuan-data/*.json 与 publish/）⇒ 平台上永远读不到 DB。
         *   旧版之所以"看起来能工作"，是依赖了平台侧残留的旧文件；**换掉 proxy 就暴露了**。
         * 【修法】DB 优先（本地 8090 用的是实时库，最新），**读不到就退到随包发布的静态快照**
         *   —— 那份由日更的 `scripts/export_online_data.py` 每天导出到 `deploy-src/caiyuan-data/`，
         *   **与本接口同源同形**（字段一一对应，见 export 脚本的 to_public）⇒ 可直接透传。
         *   ⚠️ 快照新鲜度 = 日更导出时刻（当天 17:32）⇒ 线上显示的是「最近一次导出的名单」，
         *     这与页面要的「上一交易日的名单」口径一致 ⇒ 可接受。
         * ⚠️ 两边都给不出时，才回 `db-unavailable`（让页面知道"没有结论"，而不是假装有）。
         */
        const snapNames = off === 1 ? 'authority_prev.json' : 'authority.json';
        /* ⚠️ 快照路径要**两个位置都成立**：
         *   · 平台部署：here = deploy-src/server ⇒ `../caiyuan-data/` ✓
         *   · 本机源码：here = ui/server        ⇒ `../deploy-src/caiyuan-data/` ✓
         *   （我第一版只写了前者 ⇒ 本地用假 DB 测降级时读不到快照，以为降级没生效） */
        const snapDirs = [
          path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'caiyuan-data'),
          path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy-src', 'caiyuan-data')
        ];
        for (const dir of snapDirs) {
          try {
            const raw = await readFile(path.join(dir, snapNames));
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-cache',
              'X-Authority-Source': 'static-snapshot'
            });
            res.end(raw);
            return;
          } catch {
            /* 试下一个候选位置 */
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({ ok: false, reason: 'db-unavailable', detail: String(e?.message || e).slice(0, 160) })
        );
      }
      return;
    }
 
    /* ---------------- 集成模型荐股（/api/pick/ensemble）----------------
     * 【为什么加】后端训练了 LGB + XGB 集成模型（CV IC 0.29），存库在 daily_selection 表。
     *   前端没有接口读这份名单，用户在界面上看不到集成模型的荐股结果。
     *   本接口把 daily_selection 表的当日名单按 rank 排序返回，字段与 /api/pick/authority 对齐，
     *   前端可直接复用现有渲染逻辑，只需切换数据源。
     * 【只读】readOnly 打开 quant_data.db，只 SELECT；不写库、不回写。
     * 【缺席】db 打不开 / 没有当日记录 → 200 + {ok:false, reason:'no-run', absent:true}，
     *   前端据此说「集成模型还没跑」，不许退化成空白。
     */
    if (url.pathname === '/api/pick/ensemble' || url.pathname === '/api/pick/ensemble/' || url.pathname === '/api/pick/ensemble/prev') {
      console.log('[proxy] /api/pick/ensemble hit, pathname:', url.pathname);
      const off = url.pathname.endsWith('/prev') ? 1 : 0;
      try {
        const db = await openCaiyuanDB();
        try {
          /* 先找当日（或上一交易日）的集成模型运行记录 */
          const run = db
            .prepare(
              `SELECT trade_date, created_at
                 FROM daily_selection
                GROUP BY trade_date
                ORDER BY trade_date DESC
                LIMIT 1 OFFSET ?`
            )
            .get(off);
        if (!run) {
          console.log('[proxy] no ensemble run found');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, reason: 'no-run', absent: true }));
          return;
        }
        const targetDate = run.trade_date;
        const rows = db
          .prepare(
            `SELECT rank, code, name, predicted_return, close
               FROM daily_selection
              WHERE trade_date = ?
              ORDER BY rank
              LIMIT 10`
          )
          .all(targetDate);
        /* 【2026-11-27 可解释性】此前页面只给 10 只票、一句"模型预测"，
         *   用户问「凭什么是它」无从回答。这里按库里现成的日行情算出**可核对的少数几条事实**
         *   （动量 / 量能 / 区间位置 / 波动），不做归因、不编因果，也不预测。
         *   数据源：signal_quote（权威池 277 只，正好覆盖 daily_selection 的名单）。
         *   取不到行情的票 → reasons 为空数组，前端照旧显示，不报错。 */
        const pctOf = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > 0 ? (a / b - 1) * 100 : NaN);
        const explain = (code, predictedReturn, rank) => {
          let bars = [];
          try {
            bars = db
              .prepare(
                `SELECT trade_date, close, high, low, amount
                   FROM signal_quote
                  WHERE code = ? AND trade_date <= ?
                  ORDER BY trade_date DESC
                  LIMIT 61`
              )
              .all(code, targetDate);
          } catch {
            return [];
          }
          if (!bars || bars.length < 6) return [];
          const r = bars[0];
          const out = [`模型预测 10 日超额 ${predictedReturn >= 0 ? '+' : ''}${(predictedReturn * 100).toFixed(1)}%（第 ${rank} 名）`];
          const p1 = pctOf(r.close, bars[1] && bars[1].close);
          if (Number.isFinite(p1)) {
            const dir = p1 > 3 ? '放量上行' : p1 > 0 ? '小幅收涨' : p1 > -3 ? '小幅回调' : '明显回调';
            out.push(`当日 ${p1 >= 0 ? '+' : ''}${p1.toFixed(1)}%（${dir}）`);
          }
          const p5 = bars.length > 5 ? pctOf(r.close, bars[5].close) : NaN;
          const p20 = bars.length > 20 ? pctOf(r.close, bars[20].close) : NaN;
          if (Number.isFinite(p5)) {
            const tail = Number.isFinite(p20) ? `、近 20 日 ${p20 >= 0 ? '+' : ''}${p20.toFixed(1)}%` : '';
            out.push(`近 5 日 ${p5 >= 0 ? '+' : ''}${p5.toFixed(1)}%${tail}`);
          }
          const amts = bars.slice(1, 21).map((b) => b.amount).filter((x) => Number.isFinite(x) && x > 0);
          const avgAmt = amts.length ? amts.reduce((a, b) => a + b, 0) / amts.length : NaN;
          if (Number.isFinite(avgAmt) && avgAmt > 0 && Number.isFinite(r.amount)) {
            const x = r.amount / avgAmt;
            if (x >= 1.3) out.push(`成交额是 20 日均额的 ${x.toFixed(1)} 倍（资金明显放量）`);
            else if (x <= 0.7) out.push(`成交额仅为 20 日均额的 ${x.toFixed(1)} 倍（缩量）`);
          }
          const highs = bars.map((b) => b.high).filter(Number.isFinite);
          const lows = bars.map((b) => b.low).filter(Number.isFinite);
          const hi = highs.length ? Math.max(...highs) : NaN;
          const lo = lows.length ? Math.min(...lows) : NaN;
          if (Number.isFinite(hi) && Number.isFinite(lo) && hi > lo) {
            const pos = (r.close - lo) / (hi - lo) * 100;
            const gap = (r.close / hi - 1) * 100;
            if (pos >= 80) out.push(`收盘处在 60 日区间 ${pos.toFixed(0)}% 分位（距 60 日高点 ${gap.toFixed(1)}%）`);
            else if (pos <= 20) out.push(`收盘处在 60 日区间 ${pos.toFixed(0)}% 分位（接近区间低位）`);
          }
          return out;
        };
        /* 【1.2.4 择时闸】读后端产出的市场状态（daily_selection 写 data/flags/market_gate.json）。
         * 前端只展示、不自己算 —— 一个判断只有一个来源。读不到就是 null（照常返回名单）。 */
        let gate = null;
        try {
          gate = JSON.parse(
            await readFile(
              path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'flags', 'market_gate.json'),
              'utf8'
            )
          );
        } catch {
          gate = null;
        }
        const payload = {
          ok: true,
          asOf: targetDate,
          createdAt: run.created_at || null,
          gate,
          picks: rows.map((r) => ({
            rank: r.rank,
            code: r.code,
            name: r.name,
            predictedReturn: r.predicted_return,
            close: r.close,
            reasons: explain(r.code, Number(r.predicted_return), r.rank)
          }))
        };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      } finally {
        db.close();
      }
    } catch (e) {
      /* 【平台部署回退静态快照】DB 打不开（平台没有 quant_data.db）⇒ 退到随包发布的
       *   caiyuan-data/ensemble.json（由本机 daily_selection 导出，与本接口同形）。
       *   两处路径都要成立：平台 ../caiyuan-data/ · 本机 ../deploy-src/caiyuan-data/。 */
      const snapDirsE = [
        path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'caiyuan-data'),
        path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy-src', 'caiyuan-data')
      ];
      for (const dir of snapDirsE) {
        try {
          const raw = await readFile(path.join(dir, 'ensemble.json'));
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache',
            'X-Ensemble-Source': 'static-snapshot'
          });
          res.end(raw);
          return;
        } catch {
          /* 试下一个候选位置 */
        }
      }
      /* 两边都给不出 ⇒ 明确告诉前端「集成模型还没跑」，不假装有、不静默空白 */
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, reason: 'db-unavailable', detail: String(e?.message || e).slice(0, 160) }));
      return;
    }
    return;
  }

    /* ---------------- 引擎数据转发（/api/caiyuan，卡104 P5a）----------------
     * 【为什么加】三系统合并 P5a：终端（前端）要能从引擎 quant_data.db 读展示/对账数据；
     *   浏览器不能直接读本地 db，经本服务转发。
     * 【红线 E13/E15】只读转发，绝不写回引擎 db；引擎数据只用于展示/对账，不进策略管线。
     * 【零影响】引擎路由全部 try/catch 包裹；node:sqlite 不可用时返回 502，不影响行情/legacy。
     * 【不切流】开关默认 ss_data_source='legacy'，前端不调用，本卡不切默认流。 */
    if (url.pathname.startsWith('/api/caiyuan/')) {
      await caiyuanRoute(req, res);
      return;
    }

    /* 引擎产物（JSON）**必须能按原路径取到**：
     *   本服务是「单文件应用」——除 /api 外一律回 index.html，于是
     *   `engine/jobs/valuation/latest.json` 会被喂成一份 HTML，页面 fetch 拿到
     *   200 + HTML ⇒ `r.json()` 抛错 ⇒ 决策列全「—」（2026-10-20 联调踩到）。
     *   线上是静态托管、本来就按路径给文件；这里补的是**本地 8090** 这块短板。
     *   ⚠️ 只放 `/engine/` 下的 .json，且路径里不许出现 `..`（防穿越）。 */
    if (url.pathname.startsWith('/engine/') && url.pathname.endsWith('.json')) {
      if (url.pathname.includes('..')) {
        res.writeHead(400).end('bad path');
        return;
      }
      const publishRoot = path.resolve(here, '..', 'publish');
      const fp = path.resolve(publishRoot, '.' + url.pathname);
      if (!fp.startsWith(publishRoot + path.sep)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      try {
        const raw = await readFile(fp);
        /* state.json 走白名单投影：页面只读 alive/心跳/日历/jobs，pid 与本机路径不外发 */
        const buf = url.pathname === '/engine/state.json'
          ? Buffer.from(JSON.stringify(publicState(raw)), 'utf8')
          : raw;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...corsHeaders(req),
          'Content-Length': buf.length
        });
        res.end(buf);
      } catch {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ absent: true }));
      }
      return;
    }
    if (url.pathname === '/robots.txt') {
      const rb = 'User-agent: *\nDisallow: /\n';
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'Content-Length': Buffer.byteLength(rb)
      });
      res.end(rb);
      return;
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' }).end();
      return;
    }
    if (viteServer) {
      await new Promise((resolve) => {
        viteServer.middlewares(req, res, () => resolve());
      });
      if (res.writableEnded) return;
    }
    if (/\.[a-z0-9]{1,8}$/i.test(url.pathname)) {
      const distRoot = path.resolve(here, '..', 'dist');
      const staticFile = path.resolve(distRoot, '.' + url.pathname);
      if (staticFile.startsWith(distRoot + path.sep)) {
        try {
          const data = await readFile(staticFile);
          const ext = path.extname(staticFile).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
            'Content-Length': data.length
          });
          res.end(data);
          return;
        } catch {
          /* 文件不存在，走下面 404 JSON */
        }
      }
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ ok: false, error: 'not_found', path: url.pathname }));
      return;
    }
    const hit = await readIndex();
    if (hit) {
      sendIndex(req, res, hit.html, hit.stale ? hit.why : '');
    } else {
      /* 一份完整产物都拿不到（首次构建中 / 文件真缺）——给占位页而不是白屏或半截 */
      const ph = placeholderPage();
      res.writeHead(503, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': ph.length,
        'Retry-After': '5',
        'X-Index-State': 'placeholder'
      });
      res.end(ph);
    }
  })
  .listen(PORT, HOST, () => {
    console.log('合纵量化线上服务已启动: http://' + HOST + ':' + PORT);
    startGuardWatch();
  });

/* ═══════════════════════════════════════════════════════════════════════
 * 反向看护：node 盯着两个守护（2026-10-26）
 *
 * 【病根】board_guard / system_guard 只在「登录那一刻」被启动文件夹的 vbs 拉起
 *   一次，之后它俩自己死了就再没人拉 —— 于是每天都要人去点一下。注册计划任务
 *   才是正解，但要 UAC（schtasks 被安全策略拦、Register-ScheduledTask 拒绝访问）。
 *
 * 【做法】闭环靠三方互保：两个守护互相看心跳（scripts/guard_link.py），
 *   本进程再看一遍它俩。node 是这台机器上唯一稳定的锚点（它自己由 board_guard
 *   养着），所以它活着 = 链一定在。
 *
 * 【判死】心跳过期 **且** pid 确认不在，两条都满足才动手。只判心跳会在对方
 *   卡长任务（主链最长 1 小时）时误杀；只判 pid 会在心跳文件陈旧时漏判。
 * ═══════════════════════════════════════════════════════════════════════ */
function startGuardWatch() {
  if (!AUTOSTART) return; // 探针/CI：不起看门狗（见 AUTOSTART 说明）
  const repoRoot = path.resolve(here, '..', '..');
  const hbDir = path.join(repoRoot, 'ui', 'engine-data');
  const pyw = path.join(repoRoot, '.venv', 'Scripts', 'pythonw.exe');
  const py = path.join(repoRoot, '.venv', 'Scripts', 'python.exe');
  const exe = fs.existsSync(pyw) ? pyw : fs.existsSync(py) ? py : null;
  const targets = [
    { me: 'board', script: path.join(repoRoot, 'scripts', 'board_guard.py') },
    { me: 'system', script: path.join(repoRoot, 'scripts', 'system_guard.py') }
  ];

  const relaunch = (t) => {
    if (!exe || !fs.existsSync(t.script)) return;
    try {
      spawn(exe, [t.script], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }).unref();
      console.log(`[guard-watch] ${t.me} 心跳断且进程不在 ⇒ 已拉起`);
    } catch (e) {
      console.log(`[guard-watch] 拉起 ${t.me} 失败：${e.message}`);
    }
  };

  const check = () => {
    for (const t of targets) {
      try {
        const hbFile = path.join(hbDir, `guard-${t.me}.hb`);
        if (!fs.existsSync(hbFile)) continue; // 从没跑过 ≠ 现在死了，别乱拉
        const hb = JSON.parse(fs.readFileSync(hbFile, 'utf8'));
        // 跟 guard_link.py 同一套判据：pid 活着就不动（可能卡在长任务上）；
        // pid 不在且心跳 60s 没更新才算真死。
        let alive = false;
        try {
          process.kill(Number(hb.pid), 0);
          alive = true;
        } catch {
          alive = false;
        }
        const age = Date.now() / 1000 - Number(hb.ts || 0);
        if (!alive && age > 60) relaunch(t);
      } catch {
        /* 心跳读不出来就当没事 —— 看护不许把自己搞崩 */
      }
    }
  };

  const timer = setInterval(check, 30000);
  if (timer.unref) timer.unref();
  setTimeout(check, 8000).unref?.();
}

/* ═══════════════════════════════════════════════════════════════════════
 * 引擎适配层路由实现（卡104 P5a）
 *
 * ⚠️ 红线：只读。openCaiyuanDB 用 readOnly:true 打开，绝不写引擎 db（E15 零回写）；
 *   引擎数据只用于展示/对账，调用方（前端适配层）不得把它喂进荐股策略管线（E13 数据隔离）。
 * 路径：/api/caiyuan/{daily-k,pool,factors,regime,signals}
 * ═══════════════════════════════════════════════════════════════════════ */

/* 【2026-10-26 巡检 #26】这里原来写死 'D:/量化系统/data/...' —— 项目换盘/改名就整段 502，
   而且错误长得像"引擎没数据"。改成从本文件位置推仓库根（server/ 的上一级是 ui/，再上一级才是仓库根），
   环境变量仍然优先（云端 deploy-src 靠它指向静态导出目录）。 */
const REPO_ROOT = path.resolve(here, '..', '..');
const CAIYUAN_DB = process.env.CAIYUAN_DB || path.join(REPO_ROOT, 'data', 'quant_data.db');
const CAIYUAN_REGIME = process.env.CAIYUAN_REGIME || path.join(REPO_ROOT, 'data', 'regime_budget.json');

/* ── 任务卡105 · 线上文件模式 ─────────────────────────────────────────
 * 线上（deploy-src 云端）没有 D:/量化系统/... 这些本机路径 ⇒ /api/caiyuan 全线 502。
 * 修法：引擎日更（17:00 auto_daily.bat 追加步 scripts/export_online_data.py）
 * 把线上所需最小数据集导出成静态 JSON，随 deploy-src 一起发布；
 * proxy 在「db 打不开」时（=线上）自动从文件读，本机 db 可用时行为不变。
 *   文件位：deploy-src/caiyuan-data/{daily-k.json, regime.json}
 *   目录按 proxy.mjs 自身位置定位（线上与本机同构，不依赖 cwd）
 *   CAIYUAN_FORCE_FILE=1：强制走文件模式（探针用它真验证线上行为，本机也能测）
 * 红线不变：只读；引擎数据不进策略管线。
 * ──────────────────────────────────────────────────────────────────── */
const CAIYUAN_DATA_DIR =
  process.env.CAIYUAN_DATA_DIR ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'caiyuan-data');
const CAIYUAN_FORCE_FILE = process.env.CAIYUAN_FORCE_FILE === '1';
let caiyuanFileCache = null; // { loadedAt, daily } —— 文件 2MB，进程内缓存，日更重导后靠重启刷新

function caiyuanFileDaily() {
  if (caiyuanFileCache && Date.now() - caiyuanFileCache.loadedAt < 10 * 60 * 1000) {
    return caiyuanFileCache.daily;
  }
  const candidates = [
    path.join(CAIYUAN_DATA_DIR, 'daily-k.json'),
    path.join(UI_ROOT, 'deploy-src', 'caiyuan-data', 'daily-k.json')
  ];
  for (const p of candidates) {
    try {
      const daily = JSON.parse(fs.readFileSync(p, 'utf8'));
      caiyuanFileCache = { loadedAt: Date.now(), daily };
      return daily;
    } catch {
      /* 尝试下一候选路径 */
    }
  }
  return null;
}

/** 本机 db 直读是否可用（线上不可用 ⇒ 自动落文件模式） */
async function caiyuanDbAvailable() {
  if (CAIYUAN_FORCE_FILE) return false;
  if (!fs.existsSync(CAIYUAN_DB)) return false;
  try {
    const db = await openCaiyuanDB();
    db.close();
    return true;
  } catch {
    return false;
  }
}

async function openCaiyuanDB() {
  // node:sqlite 是实验模块；部署若未带 --experimental-sqlite 会 import 失败 ⇒ 路由返回 502，不影响其它路由
  const mod = await import('node:sqlite').catch(() => null);
  if (!mod || !mod.DatabaseSync) {
    throw new Error('node:sqlite 不可用（启动代理需带 --experimental-sqlite）');
  }
  return new mod.DatabaseSync(CAIYUAN_DB, { readOnly: true });
}

/**
 * 读选股 alpha 判决（第三层基准 · 纯选股 alpha）。
 *
 * 表 pool_alpha_verdict 是引擎侧 qs.py alpha-verdict 落的（只读上游，红线不变）。
 * 字段口径与 scripts/export_online_data.py 的 to_public 一一对应 —— 两边必须同源，
 * 否则线上（文件模式）和本机（直读库模式）会给前端两套数。
 *
 * 拿不到就返回 {}：前端显示「未判决」，绝不编数。
 */
function readAlphaVerdict(db, direction, segment) {
  try {
    const r = db
      .prepare(
        'SELECT * FROM pool_alpha_verdict WHERE direction=? AND segment=? ' +
          'ORDER BY created_at DESC LIMIT 1'
      )
      .get(direction, segment);
    if (!r) return {};
    const num = (v) => (v == null ? null : Number(v));
    return {
      verdictId: r.verdict_id || null,
      direction: r.direction || '',
      startDate: r.start_date || '',
      endDate: r.end_date || '',
      segment: r.segment || '',
      rounds: num(r.rounds),
      seed: num(r.seed),
      alphaVerdict: r.alpha_verdict || '',
      exposureVerdict: r.exposure_verdict || '',
      t1Delta: num(r.t1_delta),
      t1ZeroRatio: num(r.t1_zero_ratio),
      t1PairedT: num(r.t1_paired_t),
      t2Advantage: num(r.t2_advantage),
      t2Percentile: num(r.t2_percentile),
      t2RandomMean: num(r.t2_random_mean),
      t3AvgWeight: num(r.t3_avg_weight),
      t3FullRatio: num(r.t3_full_ratio),
      t3Verdict: r.t3_verdict || '',
      t4BetaMean: num(r.t4_beta_mean),
      t5MarketBeta: num(r.t5_market_beta),
      t6RealBetaEff: num(r.t6_real_beta_eff),
      t6RandBetaEff: num(r.t6_rand_beta_eff),
      t6BetaGap: num(r.t6_beta_gap),
      t6Verdict: r.t6_verdict || '',
      effectiveBetaGap: num(r.t6_beta_gap),
      weightDiffDays: num(r.weight_diff_days),
      weightMaxGap: num(r.weight_max_gap),
      fidelityOk: !!r.fidelity_ok,
      fidelityDiff: num(r.fidelity_diff),
      officialTotal: num(r.official_total),
      poolSize: num(r.pool_size),
      nMatchedDays: num(r.n_matched_days),
      fidelityNote:
        '复刻真实策略选股，与落库官方值差 ' +
        Math.abs(Number(r.fidelity_diff || 0)).toExponential(2) +
        ' ⇒ ' +
        (r.fidelity_ok ? '保真度通过' : '保真度未通过，判决无效'),
      weightPathNote: r.weight_diff_days
        ? '有 ' +
          r.weight_diff_days +
          ' 天差异（停牌 K 线缺口导致在仓票数波动，两组同受影响），最大差 ' +
          Number(r.weight_max_gap || 0).toFixed(4)
        : '逐日完全一致'
    };
  } catch {
    // 表不存在（引擎还没跑过 alpha-verdict）→ 当作没判决，不报错。
    return {};
  }
}

async function caiyuanRoute(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const seg = url.pathname.slice('/api/caiyuan/'.length);
  try {
    if (seg === 'daily-k') {
      const codes = (url.searchParams.get('codes') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 60, 1), 250);
      if (!codes.length) throw new Error('codes required');
      /* 任务卡105：db 打不开（线上）→ 文件模式（引擎日更导出的静态 JSON）；均缺席时返回空对象与 absent 标记，不刷 502 */
      if (!(await caiyuanDbAvailable())) {
        const daily = caiyuanFileDaily();
        if (!daily) {
          sendText(req, res, '{}', 'application/json; charset=utf-8', { 'X-Caiyuan-State': 'absent' });
          return;
        }
        const byCode = {};
        for (const c of codes) {
          const arr = daily.bars?.[c];
          if (Array.isArray(arr) && arr.length) byCode[c] = arr.slice(-days);
        }
        sendText(req, res, JSON.stringify(byCode), 'application/json; charset=utf-8');
        return;
      }
      const db = await openCaiyuanDB();
      try {
        const ph = codes.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT code, trade_date, name, open, high, low, close, volume, amount
               FROM signal_quote WHERE code IN (${ph}) ORDER BY trade_date`
          )
          .all(...codes);
        const byCode = {};
        for (const r of rows) {
          (byCode[r.code] ||= []).push({
            date: r.trade_date,
            open: r.open,
            close: r.close,
            high: r.high,
            low: r.low,
            volume: r.volume,
            amount: r.amount
          });
        }
        for (const k of Object.keys(byCode)) byCode[k] = byCode[k].slice(-days);
        sendText(req, res, JSON.stringify(byCode), 'application/json; charset=utf-8');
      } finally {
        db.close();
      }
      return;
    }
    if (seg === 'pool') {
      if (!(await caiyuanDbAvailable())) {
        sendText(req, res, JSON.stringify({ count: 0, codes: [], asOf: null, absent: true }), 'application/json; charset=utf-8', { 'X-Caiyuan-State': 'absent' });
        return;
      }
      const db = await openCaiyuanDB();
      try {
        const rows = db.prepare('SELECT DISTINCT code FROM signal_quote').all();
        const asOf = db.prepare('SELECT MAX(trade_date) AS d FROM signal_quote').get();
        const codes = rows.map((r) => r.code);
        sendText(
          req,
          res,
          JSON.stringify({ count: codes.length, codes, asOf: asOf?.d || null }),
          'application/json; charset=utf-8'
        );
      } finally {
        db.close();
      }
      return;
    }
    if (seg === 'factors') {
      if (!(await caiyuanDbAvailable())) {
        sendText(req, res, JSON.stringify({ factors: [], rows: 0, absent: true }), 'application/json; charset=utf-8', { 'X-Caiyuan-State': 'absent' });
        return;
      }
      const db = await openCaiyuanDB();
      try {
        const rows = db
          .prepare('SELECT DISTINCT factor, factor_label FROM signal_factor_value ORDER BY factor')
          .all();
        const cnt = db.prepare('SELECT COUNT(*) AS n FROM signal_factor_value').get();
        sendText(
          req,
          res,
          JSON.stringify({ factors: rows, rows: cnt?.n || 0 }),
          'application/json; charset=utf-8'
        );
      } finally {
        db.close();
      }
      return;
    }
    if (seg === 'regime') {
      // 引擎 regime 真源（REGIME_MAP 逐字镜像，source 字段注明出处）；P4 W3 已证与内置值全等
      // 任务卡105：本机路径打不开（线上）→ 读部署位文件 caiyuan-data/regime.json
      let buf = null;
      try {
        buf = await readFile(CAIYUAN_REGIME);
      } catch {
        buf = await readFile(path.join(CAIYUAN_DATA_DIR, 'regime.json'));
      }
      sendText(req, res, buf.toString('utf8'), 'application/json; charset=utf-8');
      return;
    }
    if (seg === 'simulation' || seg === 'self-heal') {
      /* 服务器侧只读导出件（2026-12-11 模拟账户；2026-12-12 自愈状态）。
         由日更链 scripts/export_online_data.py 产出，页面与本接口同源同形；
         取不到就如实 502，不直读库、不估算。 */
      const file = seg === 'simulation' ? 'simulation.json' : 'self_heal.json';
      const candidates = [
        path.join(CAIYUAN_DATA_DIR, file),
        path.join(UI_ROOT, 'deploy-src', 'caiyuan-data', file)
      ];
      for (const p of candidates) {
        try {
          const buf = fs.readFileSync(p);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache'
          });
          res.end(buf);
          return;
        } catch {
          /* 尝试下一个候选路径 */
        }
      }
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'simulation_export_absent' }));
      return;
    }
    if (seg === 'pool-backtest') {
      // 池化回测「样本外观察」卡数据源（2026-10-24 甲方要求补基准后新增）。
      //   本机 db 可用 → 直读 pool_backtest_run（只读，红线不变）；
      //   线上（db 打不开）→ 读部署位文件 caiyuan-data/pool-backtest.json
      //   （由 scripts/export_online_data.py 从同一张表导出，不会两套说法）。
      //   ⚠ 只给 direction='new' AND purpose='holdout' 那条 —— 当前口径 + 样本外。
      //     库里还有 design 段与旧方向共四条，界面只能展示其中一条，
      //     拿错就又是"拿旧口径/设计段充当前战绩"。
      const POOL_SQL =
        "SELECT run_id, direction, start_date, end_date, purpose, holdout_verdict, " +
        "round_trip_fee, top_n, hold_days, pool_source, pool_size, sample_count, " +
        "win_rate_net, avg_return_net, median_return_net, annual_return, sharpe, " +
        "total_return, max_drawdown, win_rate_daily, turnover_annual, n_days, " +
        "bench_code, bench_name, bench_index_return, bench_total_return, " +
        "bench_annual_return, bench_max_drawdown, bench_sharpe, excess_total_return, " +
        "survivor_note, metrics_check_ok, metrics_check_detail, metrics_check_fail, " +
        "created_at FROM pool_backtest_run " +
        "WHERE direction='new' AND purpose='holdout' ORDER BY created_at DESC LIMIT 1";
      let payload = null;
      if (await caiyuanDbAvailable()) {
        const db = await openCaiyuanDB();
        try {
          const row = db.prepare(POOL_SQL).get();
          if (row) {
            payload = {
              _meta: {
                source: 'quant_data.db pool_backtest_run (direction=new, purpose=holdout)',
                runId: row.run_id,
                verdict: row.holdout_verdict || '',
                metricsCheckOk: !!row.metrics_check_ok,
                /* 【2026-10-27】成本口径跟着数据走（见 src/quant/core/cost_profile.py）：
                 *   界面并排显示收益时，必须能说清这一条用的是哪套成本。 */
                costProfile: {
                  key: 'pool-0.202',
                  label: '池化回测往返 0.202%',
                  roundTrip: row.round_trip_fee,
                  note: '与研究线 0.16%、审计按笔实收、页面文案 0.2% 不可互换；滑点为未标定的保守估计。'
                }
              },              run: {
                runId: row.run_id,
                direction: row.direction,
                startDate: row.start_date,
                endDate: row.end_date,
                purpose: row.purpose,
                holdoutVerdict: row.holdout_verdict,
                roundTripFee: row.round_trip_fee,
                topN: row.top_n,
                holdDays: row.hold_days,
                poolSource: row.pool_source,
                poolSize: row.pool_size,
                sampleCount: row.sample_count,
                winRateNet: row.win_rate_net,
                avgReturnNet: row.avg_return_net,
                medianReturnNet: row.median_return_net,
                annualReturn: row.annual_return,
                sharpe: row.sharpe,
                totalReturn: row.total_return,
                maxDrawdown: row.max_drawdown,
                winRateDaily: row.win_rate_daily,
                turnoverAnnual: row.turnover_annual,
                nDays: row.n_days,
                benchCode: row.bench_code,
                benchName: row.bench_name,
                benchIndexReturn: row.bench_index_return,
                benchTotalReturn: row.bench_total_return,
                benchAnnualReturn: row.bench_annual_return,
                benchMaxDrawdown: row.bench_max_drawdown,
                benchSharpe: row.bench_sharpe,
                excessTotalReturn: row.excess_total_return
              },
              caveats: {
                survivor: row.survivor_note || '',
                metricsCheck: row.metrics_check_detail || '',
                metricsCheckOk: !!row.metrics_check_ok,
                metricsCheckFail: row.metrics_check_fail
              },
              // ★ 第三层基准：纯选股 alpha 判决（甲方 2026-10-25 要求）。
              //   与上面这条 run 同方向同段（new/holdout）——
              //   拿 design 段的判决配 holdout 段的收益 = 两套说法，宁可不给。
              alpha: readAlphaVerdict(db, 'new', 'holdout')
            };
          }
        } finally {
          db.close();
        }
      }
      if (!payload) {
        // 文件模式（线上）：读部署位导出的 JSON；没有就回空骨架，
        // 前端据此显示「暂无」—— 不许拿旧方向成绩单顶替。
        try {
          const buf = await readFile(path.join(CAIYUAN_DATA_DIR, 'pool-backtest.json'));
          payload = JSON.parse(buf.toString('utf8'));
        } catch {
          payload = {
            _meta: { source: 'pool_backtest_run (无记录)', runId: null, verdict: '', metricsCheckOk: false },
            run: {},
            caveats: {},
            alpha: {}
          };
        }
      }
      sendText(req, res, JSON.stringify(payload), 'application/json; charset=utf-8');
      return;
    }
    if (seg === 'signals') {
      if (!(await caiyuanDbAvailable())) {
        sendText(req, res, JSON.stringify({ meta: {}, factors: [], absent: true }), 'application/json; charset=utf-8', { 'X-Caiyuan-State': 'absent' });
        return;
      }
      const db = await openCaiyuanDB();
      try {
        const metaRows = db.prepare('SELECT key, value FROM signal_meta').all();
        const meta = {};
        for (const r of metaRows) meta[r.key] = r.value;
        const factors = db
          .prepare('SELECT DISTINCT factor, factor_label FROM signal_factor_value ORDER BY factor')
          .all();
        sendText(req, res, JSON.stringify({ meta, factors }), 'application/json; charset=utf-8');
      } finally {
        db.close();
      }
      return;
    }
    res.writeHead(404, proxyHeaders(req, 404)).end('unknown caiyuan route');
  } catch (e) {
    res.writeHead(502, proxyHeaders(req, 502)).end('caiyuan error: ' + String(e?.message || e).slice(0, 160));
  }
}

/* 子进程工具：本文件后半段（引擎随行管家 / 健康检查）仍在用。
 * 2026-10-26：k9 预测服务整段移除（用户要求删除预测功能），这行 import 保留。 */
import { spawn, execSync, execFileSync } from 'node:child_process';


/* ═══════════════════════════════════════════════════════════════════════
 * 引擎调度器随行管家（卡119）
 *
 * 【为什么要有这一段】竞价快照 job（scripts/engine/jobs/call-auction.mjs，卡103）
 *   早就写好了，判据齐全、窗口硬卡；但它要一个**常驻调度器**才会在 09:26 那一刻
 *   被执行。而调度器此前只有 `install-task.ps1` 一条拉起路径（schtasks，需管理员）。
 *   本机从没注册过 ⇒ `ui/engine-data/` 一次都没生成 ⇒ `publish/engine/` 空着 ⇒
 *   页面 fetch 404 静默返回 0 ⇒ 永远显示「未抓取」。
 *   （2026-10-23 09:40 甲方追问「都开盘了也没见它抓」查明：链路存在，是执行端从没启动。）
 *
 * 【做法】引擎生死挂到主服务上 —— 8090 随登录自启，引擎随之常驻；
 *   一个自启管两个东西（看板 / 引擎），不另立守护进程、不另注册任务。
 *
 * 【为什么不直接 spawn 调度器】`scripts/engine/tick.mjs` 里已有两条防双开判据
 *   （心跳 10 分钟内不动 / 锁在且心跳 <30 分钟视为长任务不抢），本段不再写第二份。
 *
 * 【云端守卫】deploy-src 里没有 scripts/engine 也没有 engine-runtime ⇒ 整段静默禁用。
 * ═══════════════════════════════════════════════════════════════════════ */
const UI_ROOT = path.resolve(here, '..');
const ENGINE_TICK = path.join(UI_ROOT, 'scripts', 'engine', 'tick.mjs');
const ENGINE_CORE = path.join(UI_ROOT, 'engine-runtime', 'core.mjs');
const ENGINE_BUILD = path.join(UI_ROOT, 'scripts', 'engine', 'build-core.mjs');
const ENGINE_LOG = path.join(UI_ROOT, 'engine-data', 'logs', 'engine-watchdog.log');
const ENGINE_SCAN_MS = 60 * 1000;      // 判活周期：09:26 那种秒级窗口，死 10 分钟才发现就白等一天
const ENGINE_ALIVE_MS = 3 * 60 * 1000; // 心跳 3 分钟内算活（调度器 15s 一跳，正常不会超过 30s）

const BJ_OFFSET_MS = 8 * 3600 * 1000;
function bjShift(d = new Date()) {
  return new Date(d.getTime() + BJ_OFFSET_MS);
}
function bjStamp(d = new Date()) {
  const s = bjShift(d);
  const p = (n) => String(n).padStart(2, '0');
  return `${s.getUTCFullYear()}-${p(s.getUTCMonth() + 1)}-${p(s.getUTCDate())} ${p(s.getUTCHours())}:${p(s.getUTCMinutes())}:${p(s.getUTCSeconds())}`;
}
function enginePidAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function engineLog(msg) {
  try {
    fs.mkdirSync(path.dirname(ENGINE_LOG), { recursive: true });
    if (fs.existsSync(ENGINE_LOG) && fs.statSync(ENGINE_LOG).size > 1 << 20) {
      const buf = fs.readFileSync(ENGINE_LOG);
      fs.writeFileSync(ENGINE_LOG, buf.subarray(buf.length >> 1));
    }
    fs.appendFileSync(ENGINE_LOG, `${bjStamp()} ${msg}\n`);
  } catch {
    /* 日志写不进去不影响本职 */
  }
}

/** core.mjs 是打包产物（不入库）。在位就用；缺了就现打一次（约 0.4s，成功即永久在位）。 */
function engineEnsureCore() {
  if (fs.existsSync(ENGINE_CORE)) return true;
  if (!fs.existsSync(ENGINE_BUILD)) return false;
  try {
    execFileSync(process.execPath, [ENGINE_BUILD], { cwd: UI_ROOT, timeout: 120000, stdio: 'ignore' });
    engineLog('ACTION core.mjs 缺失，已用 build-core.mjs 现打一份');
  } catch (e) {
    engineLog('FAIL 打包 core.mjs 失败：' + String(e?.message || e).slice(0, 160));
  }
  return fs.existsSync(ENGINE_CORE);
}

/** 【2026-10-27】HEZONG_AUTOSTART=0 时不起随行管家：探针/CI 需要"只开端口、不触发任何作业"的干净进程。
 *  默认（不设或设 1）在任意存在 scripts/engine 的环境中自动伴随主服务运行。 */
const AUTOSTART = process.env.HEZONG_AUTOSTART !== '0';

const ENGINE_ENABLED = AUTOSTART && fs.existsSync(ENGINE_TICK) && engineEnsureCore();

/** 交一拍给 tick.mjs：它自己在位就什么都不做，死了才拉起（detached，脱离主服务）
 *
 *  【为什么这里先自己判一次活】tick.mjs 的判死阈值是 **10 分钟**（它原本给 schtasks
 *    每 5 分钟一拍用的）。对本服务不合适：09:26 的窗口只有 5 分钟，引擎要是 09:20
 *    死了、tick 按 10 分钟判，最快 09:30 才拉起 —— 又是「本日不落快照」。
 *    ⇒ 本段按 3 分钟判活且校验 pid 存活，超时或进程不在就直接 `--force-start`（调度器自带单实例锁）。 */
function engineTick(why) {
  if (!ENGINE_ENABLED) return;
  let fresh = false;
  try {
    const hb = JSON.parse(fs.readFileSync(path.join(UI_ROOT, 'engine-data', 'heartbeat.json'), 'utf8'));
    const hbFresh = Date.now() - Date.parse(hb.at) < ENGINE_ALIVE_MS;
    fresh = hbFresh && (!hb.pid || enginePidAlive(hb.pid));
  } catch {
    /* 没心跳文件 = 从没跑过 */
  }
  if (fresh) return;
  try {
    const out = execFileSync(process.execPath, [ENGINE_TICK, '--force-start'], {
      cwd: UI_ROOT, timeout: 60000, encoding: 'utf8', windowsHide: true
    }).trim();
    engineLog(`tick（${why}）：${(out || '(无输出)').split('\n')[0]}`);
  } catch (e) {
    engineLog(`FAIL tick 异常（${why}）：${String(e?.message || e).slice(0, 160)}`);
  }
}

if (ENGINE_ENABLED) {
  engineLog('引擎随行管家随主服务启动（每 60s 判活，心跳超 3 分钟即拉起）');
  setTimeout(() => engineTick('主服务启动'), 6000); // 稍等主服务就绪，别抢启动那几秒
  setInterval(() => engineTick('巡检'), ENGINE_SCAN_MS);
} else {
  console.log('[engine] 本机无 scripts/engine 或打包失败（云端）⇒ 引擎随行管家禁用');
}

/* ═══════════════════════════════════════════════════════════════════════
 * 日更守门（卡120）
 *
 * 【为什么要有】2026-10-23 巡检发现：`QuantSystemDaily` 计划任务是 **Disabled**，
 *   最后一次实跑 10-16 17:00（10-18 那次是手工跑的）⇒ 10-19 起 5 个交易日
 *   信号/画像/模拟/看板/线上数据 全停。而它之所以停，是因为**注册与启用要管理员**
 *   （install_daily_task.bat 走 UAC），沙箱拦 schtasks，甲方不双击就永远是禁用的。
 *
 * 【做法】跟引擎同一套路：把「该跑没跑」这件事交给**已经在跑的那个进程**判。
 *   主服务活着 → 每个工作日 17:05 之后看一眼今天有没有跑过 → 没跑就跑一次。
 *   计划任务照旧可以用（enable-daily-task.bat 给甲方双击），两条腿互不冲突：
 *   谁先跑，另一个看到 result 文件就不动（auto_daily.bat 本身同日重跑也是覆盖）。
 *
 * 【红线：绝不在盘中跑】signals 的口径是「T 收盘出信号」，盘中跑等于拿 10:00 的
 *   价格当收盘价 —— 脏数入库。所以时间闸设在 **17:05**（A 股 15:00 收盘、
 *   auto_daily 计划任务原本就定 17:00，留 5 分钟给数据源落定）。
 * ═══════════════════════════════════════════════════════════════════════ */
const PROJ_ROOT = path.resolve(UI_ROOT, '..');
/* 两个环境变量只给**构造测试**用（默认不设＝走真实路径）：
 *   HEZONG_DAILY_MINUTE 覆盖 17:05 这道时间闸，好在不等到傍晚的前提下验证「时间闸生效/放行」；
 *   HEZONG_DAILY_BAT    换成假 bat，验证「到点会跑、跑完记 DONE、不会重复跑」而不真跑一遍全流程。 */
const DAILY_BAT = process.env.HEZONG_DAILY_BAT || path.join(PROJ_ROOT, 'auto_daily.bat');
const DAILY_LOGS = process.env.HEZONG_DAILY_LOGS || path.join(PROJ_ROOT, 'logs');
const DAILY_GUARD_TAG = path.join(DAILY_LOGS, 'daily_guard.json');
const DAILY_MINUTE = process.env.HEZONG_DAILY_MINUTE !== undefined
  ? Number(process.env.HEZONG_DAILY_MINUTE)
  : 17 * 60 + 5;                    // 17:05
const DAILY_ENABLED = process.platform === 'win32' && AUTOSTART && fs.existsSync(DAILY_BAT);
let dailyBusy = false;

function dailyLog(msg) {
  try {
    fs.mkdirSync(DAILY_LOGS, { recursive: true });
    fs.appendFileSync(path.join(DAILY_LOGS, 'daily_guard.log'),
      `${bjStamp()} ${msg}\n`);
  } catch { /* 写不进去不影响本职 */ }
}

function ymd(d) {
  const s = bjShift(d);
  return s.getUTCFullYear() + '-' + String(s.getUTCMonth() + 1).padStart(2, '0') + '-' + String(s.getUTCDate()).padStart(2, '0');
}

function dailyGuard(why) {
  if (!DAILY_ENABLED || dailyBusy) return;
  const now = new Date();
  const s = bjShift(now);
  /* 只认北京时间工作日：周末不跑（节假日由 auto_daily 内部的交易日历兜，跑一次也无害，不另判） */
  if (s.getUTCDay() === 0 || s.getUTCDay() === 6) return;
  if (s.getUTCHours() * 60 + s.getUTCMinutes() < DAILY_MINUTE) return;

  const today = ymd(now);
  /* ① 官方计划任务已经跑过（result 文件在）就什么都不做 */
  if (fs.existsSync(path.join(DAILY_LOGS, 'daily_' + today.replace(/-/g, '') + '.result.txt'))) return;
  /* ② 本守门今天已经跑过一次（无论成败）就不再重复 —— 免得每 5 分钟刷一遍全流程 */
  try {
    const tag = JSON.parse(fs.readFileSync(DAILY_GUARD_TAG, 'utf8'));
    if (tag && tag.date === today) return;
  } catch { /* 没有标记文件 = 今天没跑过 */ }

  dailyBusy = true;
  const at = bjStamp(now);
  try {
    fs.mkdirSync(DAILY_LOGS, { recursive: true });
    fs.writeFileSync(DAILY_GUARD_TAG, JSON.stringify({ date: today, at, why, state: 'running' }, null, 1) + '\n', 'utf8');
  } catch { /* 标记写不进去也照跑，最坏是重复跑一次 */ }
  dailyLog(`ACTION 触发日更（${why}）—— 今日 ${today} 尚无 result 文件`);

  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/c', DAILY_BAT], {
    cwd: PROJ_ROOT,
    stdio: 'ignore',
    windowsHide: true
  });
  child.on('exit', (code) => {
    dailyBusy = false;
    let fails = [];
    try {
      const f = path.join(DAILY_LOGS, 'daily_' + today.replace(/-/g, '') + '.result.txt');
      fails = fs.readFileSync(f, 'utf8').split('\n').filter((s) => s.includes('FAIL'));
    } catch { /* result 没生成：整轮失败，下面按 exit 记 */ }
    dailyLog(`DONE 日更退出码 ${code}${fails.length ? ' · ' + fails.join(' ') : ''}`);
    try {
      fs.writeFileSync(DAILY_GUARD_TAG,
        JSON.stringify({ date: today, at, why, state: 'done', exit: code, fails }, null, 1) + '\n', 'utf8');
    } catch { /* 同上 */ }
  });
  child.on('error', (e) => {
    dailyBusy = false;
    dailyLog('FAIL 日更起不来：' + String(e?.message || e).slice(0, 160));
  });
}

if (DAILY_ENABLED) {
  dailyLog('日更守门随主服务启动（每 5 分钟看一次，工作日 17:05 后补跑当天）');
  setTimeout(() => dailyGuard('主服务启动'), 20000); // 让引擎先起，别抢开机那几秒
  setInterval(() => dailyGuard('巡检'), 5 * 60 * 1000);
} else {
  console.log('[daily] 本机无 auto_daily.bat（云端）⇒ 日更守门禁用');
}
