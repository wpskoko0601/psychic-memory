/**
 * 长历史日K抓取（腾讯分段拼接）—— 为「样本外检验」提供 20+ 年数据。
 *
 * 【为什么需要】2026-10-01 起的落地清单第①②条：
 *   「回测引擎要能指定只跑哪一段时间」「默认禁止全样本回测」「测试段一旦用过就作废」。
 *   这些规矩要真能执行，前提是有足够长的历史——否则切来切去都是同一段。
 *
 * 【各源实测（2026-10-01）】
 *   · 东方财富 push2his（能拿 25 年，茅台 6015 根）→ **本机 IP 被拒，curl 返回 000**，用不了。
 *   · 网易 chddata.csv → 502 / 000。
 *   · 新浪 klc_kl.js（全历史）→ 返回的是加密串，需专用解压算法，放弃。
 *   · 新浪 getKLineData → 可用但上限 1023 根（≈4.2 年），且不复权。
 *   · **腾讯 newfqkline 带日期窗口 = 突破点**：`param=code,day,,<end>,640,qfq`
 *     会「以 end 为终点往回取 640 根」。逐页把 end 前移到本页首根 → **可无限往回翻**。
 *     实测跨窗口**前复权值完全一致**（重叠 1 天、最大差 0.0000）→ 拼接安全。
 *
 * 【同时修一个真错】旧 scripts/backtest.mjs 的 getBars 只映射 date/open/close/high/low，
 *   **漏了成交量**。后果：computeTechSeries 里 volumeSurge 恒为 NaN、breakHigh 恒为 false
 *   ⇒ 信号「放量突破」在回测里一次都没出现过（旧报告 4676 笔只有 3 种信号），
 *   技术分里的「放量突破 +15」「量比 +8/−6」也从未参与
 *   ⇒ **回测算出的技术分 ≠ 线上的技术分**，那套 60~89 甜区结论是拿错尺子量出来的。
 *   本脚本带 volume，正是为了补这个洞。
 *
 * 【⚠️ 必须用后复权 hfq，不能用前复权 qfq（2026-10-01 实测踩坑）】
 *   腾讯的 qfq 在长历史上是**坏的**：贵州茅台 2002-05-15 的前复权价是 **−314.09 元（负数）**，
 *   同一根的后复权是 35.68 元（与当年真实股价 30~37 元吻合）。
 *   前复权 = 原价 × 复权因子，跨越几十年的分红送转会让因子趋近 0，把老价格压到 0.01~0.4 元；
 *   而腾讯只给 2 位小数 → 0.02→0.03 就算"+50%"，**百分比涨跌全是四舍五入噪声**。
 *   后果（实测）：这些假涨跌污染"60日涨跌幅"，把票随机打进技术分低分档，
 *   使"技术分<40"这一档在长历史回测里虚高到 +4.39%/笔（真实是噪声）。
 *   后复权价格不会塌缩，且**日涨跌幅与前复权等价**（同一序列乘常数）→ 是正确选择。
 *
 * 行格式（腾讯）：[日期, 开, 收, 高, 低, 成交量(手), {}, 涨跌幅, 成交额, ""]
 *
 * 跑法：node scripts/fetch-longkline.mjs [只数=400] [--pages=10]
 *   缓存落 _cache/long-kline/<code>.json；未抓满的会续抓，可反复跑到收敛。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const N_SAMPLE = Number(process.argv[2]) || 400;
const pagesArg = process.argv.find((a) => a.startsWith('--pages='));
const MAX_PAGES = pagesArg ? Number(pagesArg.split('=')[1]) : 10;
const CACHE = path.join(ROOT, '_cache', 'long-kline');
const CONC = 6;
const PAGE = 640; // 腾讯单次上限（请求 800 会被截到 640）
const FQ = 'hfq'; // 后复权：前复权在长历史上会压到分位/负数（见头部说明）
fs.mkdirSync(CACHE, { recursive: true });

const txOf = (c) => (/^6/.test(c) ? 'sh' : 'sz') + c;

/* ---------- 1) 票池 ---------- */
const src = fs.readFileSync(path.join(ROOT, 'src', 'data', 'stockList.ts'), 'utf8');
const stocks = [...src.matchAll(/\["(\d{6})","([^"]*)","(SH|SZ)","([^"]*)"\]/g)].map((m) => ({
  code: m[1],
  name: m[2]
}));
/* ⚠️ 2026-10-09 修正 —— 依据《选股与走势预测工具研发参考》1.4 第① 步：
 *   「数据获取与对齐：行情前复权对齐、交易日历对齐、**纳入退市股票以避免存活偏差**」
 *
 * 原代码把带「退」字的票全部排除（实测 148 只），这正是**存活偏差的来源** ——
 * 历史回测看不见归零的结局，回测结果系统性偏乐观。
 *
 * 【已实测】6 只已退市票的腾讯 hfq 行情**全部可取（6/6）**，
 * 末日收盘价均为退市整理期低位（1.20 ~ 18.68元）。
 *
 * 【只放开「退」字，ST 仍排除】
 *   ST 是**风险警示**，不是退市；文档第①步只要求「纳入退市股票」。
 *   ST 是否也该纳入属另一问题，**记为异议 4**（见 _tmp_gc/PIPELINE.md），本轮不动。
 */
const usable = stocks.filter((s) => /^(60|00|30)/.test(s.code) && !/^S?\*?ST/i.test(s.name));
const btCache = path.join(ROOT, '_cache', 'bt-kline');
const already = fs.existsSync(btCache) ? fs.readdirSync(btCache).map((f) => f.replace('.json', '')) : [];
const poolMap = new Map();
for (const c of already) {
  const s = usable.find((u) => u.code === c);
  if (s) poolMap.set(c, s);
}
const step = Math.max(1, Math.floor(usable.length / N_SAMPLE));
usable.filter((_, i) => i % step === 0).slice(0, N_SAMPLE).forEach((s) => poolMap.set(s.code, s));
const pool = [...poolMap.values()];
console.log('票池 ' + pool.length + ' 只（' + pool.filter((s) => already.includes(s.code)).length + ' 只与旧回测样本重合）｜每只最多回翻 ' + MAX_PAGES + ' 页 ≈ ' + (MAX_PAGES * PAGE / 244).toFixed(0) + ' 年');

/* ---------- 2) 抓一页 ---------- */
async function fetchPage(tx, endDate) {
  const url = 'https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=' + tx + ',day,,' + endDate + ',' + PAGE + ',' + FQ;
  const txt = await fetch(url, { signal: AbortSignal.timeout(20000) }).then((r) => r.text());
  const d = JSON.parse(txt)?.data?.[tx];
  const arr = d?.hfqday || d?.qfqday || d?.day || [];
  const bars = arr
    .map((r) => ({ date: String(r[0]), open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5] }))
    .filter((b) => b.date && Number.isFinite(b.open) && Number.isFinite(b.close) && b.close > 0);
  return { bars, startDate: d?.fsStartDate || null };
}

/* ---------- 3) 单只：逐页往回翻 ---------- */
async function getBars(code) {
  const f = path.join(CACHE, code + '.json');
  let bars = [];
  let pagesDone = 0;
  let complete = false;
  let startDate = null;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    // 复权口径必须匹配（fqt 变了就要重抓，否则新旧混在一起）
    if (j && j.fqt === FQ && Array.isArray(j.bars) && j.bars.length >= 120 && Date.now() - j.t < 30 * 24 * 3600 * 1000) {
      bars = j.bars;
      pagesDone = j.pages || 0;
      complete = !!j.complete;
      startDate = j.startDate || null;
    }
  } catch {
    /* 缓存坏了重来 */
  }
  if (complete || pagesDone >= MAX_PAGES) return bars;

  const tx = txOf(code);
  for (let p = pagesDone; p < MAX_PAGES; p++) {
    const end = bars.length ? bars[0].date : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    let page = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        page = await fetchPage(tx, end);
        break;
      } catch (e) {
        if (attempt === 2) page = null;
        else await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    if (!page || page.bars.length === 0) {
      complete = true; // 已翻到上市首日 / 数据源给不出更早的
      break;
    }
    if (page.startDate) startDate = page.startDate;
    const seen = new Set(bars.map((b) => b.date));
    const older = page.bars.filter((b) => !seen.has(b.date));
    bars = older.concat(bars);
    pagesDone = p + 1;
    if (page.bars.length < PAGE) {
      complete = true; // 这一页不满 = 已经到了上市首日
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  if (bars.length >= 120) {
    bars.sort((a, b) => (a.date < b.date ? -1 : 1));
    fs.writeFileSync(f, JSON.stringify({ t: Date.now(), src: 'tencent-stitch', fqt: FQ, pages: pagesDone, complete, startDate, bars }));
    return bars;
  }
  return null;
}

/* ---------- 4) 并发跑 ---------- */
let ok = 0;
let fail = 0;
let done = 0;
const queue = [...pool];
const t0 = Date.now();
const worker = async () => {
  while (queue.length) {
    const s = queue.shift();
    const bars = await getBars(s.code);
    done++;
    if (bars) ok++;
    else fail++;
    if (done % 40 === 0) console.log('  进度 ' + done + '/' + pool.length + '（成功 ' + ok + '，用时 ' + ((Date.now() - t0) / 1000).toFixed(0) + 's）');
    await new Promise((r) => setTimeout(r, 50));
  }
};
await Promise.all(Array.from({ length: CONC }, () => worker()));
console.log('抓取完成：成功 ' + ok + '，失败 ' + fail + '，用时 ' + ((Date.now() - t0) / 1000).toFixed(0) + 's');

/* ---------- 5) 体检 ---------- */
const rows = [];
for (const f of fs.readdirSync(CACHE)) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
    const b = j.bars || [];
    if (b.length) rows.push({ c: f.replace('.json', ''), n: b.length, a: b[0].date, z: b[b.length - 1].date, cp: !!j.complete });
  } catch {
    /* 跳过 */
  }
}
rows.sort((p, q) => (p.a < q.a ? -1 : 1));
console.log('\n=== 缓存体检（' + rows.length + ' 只）===');
if (rows.length) {
  console.log('最早起始：' + rows[0].a + '（' + rows[0].c + '，' + rows[0].n + ' 根）');
  console.log('最晚起始：' + rows[rows.length - 1].a);
  const tot = rows.reduce((s, r) => s + r.n, 0);
  console.log('总根数 ' + tot + '　平均 ' + (tot / rows.length).toFixed(0) + ' 根/只　已翻到底 ' + rows.filter((r) => r.cp).length + ' 只');
  const byY = {};
  for (const r of rows) {
    const y = Number(r.a.slice(0, 4));
    const k = y < 2005 ? '<2005' : y < 2010 ? '2005-2009' : y < 2015 ? '2010-2014' : y < 2020 ? '2015-2019' : y < 2025 ? '2020-2024' : '2025+';
    byY[k] = (byY[k] || 0) + 1;
  }
  console.log('按起始年份：' + JSON.stringify(byY));
  // 价格体检：后复权下不应出现"分位价"；若出现说明复权口径又坏了
  let minPx = Infinity;
  let minPxCode = '';
  let bad = 0;
  for (const f of fs.readdirSync(CACHE)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
      for (const b of j.bars || []) {
        if (b.close < minPx) {
          minPx = b.close;
          minPxCode = f.replace('.json', '') + ' @ ' + b.date;
        }
        if (b.close < 0.5) bad++;
      }
    } catch {
      /* 跳过 */
    }
  }
  console.log('最低收盘价：' + minPx.toFixed(2) + '（' + minPxCode + '）｜收盘价 < 0.5 元的 bar 数：' + bad +
    (bad > 0 ? '  ⚠️ 复权口径可能又坏了' : '  ✔ 干净'));
}
