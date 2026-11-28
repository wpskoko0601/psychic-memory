#!/usr/bin/env node
/**
 * scripts/rank-ic.mjs —— 红萝卜 第一步：横截面排序检验框架
 *
 * 【干什么】对池内全部股票，每个交易日出一个排序分，做行业 + 规模中性化，分十档，
 *   记录每档前向 5/10/20 日净收益；同一段历史同时输出：
 *     · IC 序列（每日截面 Spearman(S, 前向净收益)）
 *     · 十档收益单调性（每档均值）
 *     · 多空价差（第1档 − 第10档）
 *   口径严格复用项目唯一真源（techScoreOf / recSettle / limitDetectOf / INDUSTRY_OF）。
 *
 * 【只读】不改 src/、不写 dist/publish。产物：reports/rank-ic-<ts>.md + _cache/rank-ic/<segment>.json + stdout JSON。
 *
 * 用法：node scripts/rank-ic.mjs [all|2022-2024|2025-2026]   （默认 all）
 *   调试：STOCK_LIMIT=N 只处理前 N 个文件（不进最终交付，仅验证逻辑/性能）
 *
 * 口径（与项目一致，不许另起一套）：
 *   · 评分 S0 = techScoreOf(t, stock)；t = techAt(computeTechSeries(bars), i)
 *   · 前向净收益：信号日 i → 次日 i+1 开盘买 → 持 h 交易日 → i+1+h 收盘卖 → 扣 ROUND_TRIP_COST
 *   · 次日一字板（开=高=低 且涨幅≥limitDetectOf）不计入
 *   · 中性化：行业组内去均值（当日行业成分<5 并入「其他」）→ 规模残差（规模代理=lg(volume×close)，池内 OLS）
 *   · 十档：每日按 S 降序等分 10 档；IC 仅统计当日样本≥50 的日子
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const MAXH = 20;
const HORIZONS = [5, 10, 20];

async function bundle(entrySrc, name) {
  const res = await build({
    stdin: { contents: entrySrc, resolveDir: ROOT, loader: 'ts' },
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent'
  });
  const f = path.join(os.tmpdir(), '_ss_rankic_' + name + '_' + process.pid + '.cjs');
  fs.writeFileSync(f, res.outputFiles[0].text, 'utf8');
  const mod = (await import('file:///' + f.replace(/\\/g, '/'))).default ?? {};
  try { fs.unlinkSync(f); } catch { /* 清理失败无妨 */ }
  return mod;
}

const rec = await bundle(
  "export { computeTechSeries, techAt } from './src/utils/indicators';\n" +
  "export { techScoreOf, BT_WARMUP } from './src/lib/recommend';\n" +
  "export { ROUND_TRIP_COST } from './src/lib/recSettle';\n" +
  "export { limitDetectOf } from './src/utils/flags';\n" +
  "export { INDUSTRY_OF } from './src/data/industryMap';\n",
  'rankic'
);
const WARMUP = rec.BT_WARMUP ?? 60;
const COST = rec.ROUND_TRIP_COST;

// ---------- 统计工具 ----------
const mean = (a) => a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };
function rankOf(a) {
  const idx = a.map((v, i) => [v, i]).sort((x, y) => (Number.isFinite(x[0]) ? x[0] : -Infinity) - (Number.isFinite(y[0]) ? y[0] : -Infinity));
  const r = new Array(a.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
    i = j + 1;
  }
  return r;
}
function spearman(xs, ys) {
  const n = xs.length;
  if (n < 2) return NaN;
  const rx = rankOf(xs), ry = rankOf(ys);
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += rx[i]; my += ry[i]; }
  mx /= n; my /= n;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) { const a = rx[i] - mx, b = ry[i] - my; cov += a * b; vx += a * a; vy += b * b; }
  if (vx === 0 || vy === 0) return NaN;
  return cov / Math.sqrt(vx * vy);
}

// ---------- 段定义 ----------
const SEGMENTS = {
  all: { start: '1990-01-01', end: '2030-01-01' },
  '2022-2024': { start: '2022-01-01', end: '2024-12-31' },
  '2025-2026': { start: '2025-01-01', end: '2026-09-30' }
};
const segArg = process.argv[2] || 'all';
/* 段可以是：预设名（all|2022-2024|2025-2026），或自定义日期段 `YYYY-MM-DD:YYYY-MM-DD`
 * —— 后者供 daily-recalc.mjs 的「滚动窗口」用，免得每换一个窗口就加一个预设。 */
const customSeg = /^(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(segArg);
const SEG = customSeg ? { start: customSeg[1], end: customSeg[2] } : SEGMENTS[segArg];
if (!SEG) {
  console.error('未知段: ' + segArg + '（可选 all|2022-2024|2025-2026，或 YYYY-MM-DD:YYYY-MM-DD）');
  process.exit(2);
}
/* `--no-report`：只写 JSON、不写 md。供每日自动复算用 ——
 *   每天堆一份报告既无信息量，又会因缺复现清单触发 audit A22（≤3 天缺清单 ⇒ P1）。 */
const NO_REPORT = process.argv.includes('--no-report');
const inSeg = (d) => d >= SEG.start && d <= SEG.end;
const cmpDate = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------- 读 long-kline ----------
const KDIR = path.join(ROOT, '_cache/long-kline');
let files = fs.readdirSync(KDIR).filter((f) => f.endsWith('.json'));
const totalFiles = files.length;
const STOCK_LIMIT = Number(process.env.STOCK_LIMIT) || files.length;
files = files.slice(0, STOCK_LIMIT);

// 每交易日累计：date -> { s:[], r5:[], r10:[], r20:[], ind:[], sz:[] }
const dayMap = new Map();
let used = 0, skipped = 0, barsTotal = 0;
// 全池闭眼买基准（全样本，与 signal-edge「市场整体特征」同口径：每个有效前向收益都计入，不受当日 n≥50 限制）
const allSum = HORIZONS.map(() => 0);
const allCnt = HORIZONS.map(() => 0);

for (const f of files) {
  const code = f.replace(/\.json$/, '');
  let bars;
  try { bars = JSON.parse(fs.readFileSync(path.join(KDIR, f), 'utf8')).bars; } catch { skipped++; continue; }
  if (!Array.isArray(bars) || bars.length < WARMUP + MAXH + 30) { skipped++; continue; }
  used++; barsTotal += bars.length;
  const series = rec.computeTechSeries(bars);
  const ind = rec.INDUSTRY_OF[code];
  const lim = rec.limitDetectOf ? rec.limitDetectOf(code) : 10;
  for (let i = WARMUP; i < bars.length - 1 - MAXH; i++) {
    const bar = bars[i];
    const date = bar.date;
    if (!inSeg(date)) continue;
    const t = rec.techAt(series, i);
    const prev = bars[i - 1];
    const pct = prev && Number.isFinite(prev.close) && prev.close > 0 ? (bar.close / prev.close - 1) * 100 : NaN;
    const s0 = rec.techScoreOf(t, { code, name: '', pct });
    const bi = i + 1;
    const bb = bars[bi], pb = bars[i];
    const usableBuy = bb && Number.isFinite(bb.open) && bb.open > 0;
    const rs = {};
    for (const h of HORIZONS) {
      const si = i + 1 + h;
      const sb = bars[si];
      if (!usableBuy || !sb || !Number.isFinite(sb.close) || sb.close <= 0) { rs[h] = null; continue; }
      // 次日一字板（开=高=低 且涨幅达阈值）= 买不到，不计入
      const isOneWord = bb.open === bb.high && bb.high === bb.low && pb && pb.close > 0 && (bb.open / pb.close - 1) * 100 >= lim;
      if (isOneWord) { rs[h] = null; continue; }
      rs[h] = (sb.close / bb.open - 1) * 100 - COST;
    }
    if (rs[5] === null && rs[10] === null && rs[20] === null) continue;
    // 全池闭眼买基准（全样本，与 signal-edge 同口径）：每个有效前向收益都计入，不受当日 n≥50 限制
    if (Number.isFinite(rs[5])) { allSum[0] += rs[5]; allCnt[0]++; }
    if (Number.isFinite(rs[10])) { allSum[1] += rs[10]; allCnt[1]++; }
    if (Number.isFinite(rs[20])) { allSum[2] += rs[20]; allCnt[2]++; }
    // 规模代理（成交额估计 = volume×close，取 lg；long-kline 无成交额字段，用此代理）
    const amt = (Number.isFinite(bar.volume) && bar.volume > 0 && Number.isFinite(bar.close) && bar.close > 0) ? bar.volume * bar.close : NaN;
    const sz = Number.isFinite(amt) ? Math.log10(amt) : NaN;
    let rec0 = dayMap.get(date);
    if (!rec0) { rec0 = { s: [], r5: [], r10: [], r20: [], ind: [], sz: [] }; dayMap.set(date, rec0); }
    rec0.s.push(s0);
    rec0.r5.push(rs[5]); rec0.r10.push(rs[10]); rec0.r20.push(rs[20]);
    rec0.ind.push(ind); rec0.sz.push(sz);
  }
}

// ---------- 逐日中性化 + 十档 + IC ----------
const decileSum = HORIZONS.map(() => Array.from({ length: 10 }, () => 0));
const decileCnt = HORIZONS.map(() => Array.from({ length: 10 }, () => 0));
const icSum = HORIZONS.map(() => 0);
const icCnt = HORIZONS.map(() => 0);
const icPos = HORIZONS.map(() => 0);
const icDays = HORIZONS.map(() => []);
let daysTotal = 0;

const dates = [...dayMap.keys()].sort(cmpDate);
for (const date of dates) {
  const d = dayMap.get(date);
  const n = d.s.length;
  if (n < 50) continue; // 当日样本少于 50 不计入
  daysTotal++;
  // 行业分组（<5 并入 其他）
  const groups = new Map();
  for (let k = 0; k < n; k++) { const g = d.ind[k] || '未知'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(k); }
  for (const [g, members] of [...groups.entries()]) {
    if (members.length < 5) { if (!groups.has('其他')) groups.set('其他', []); groups.get('其他').push(...members); groups.delete(g); }
  }
  const sMeanByGrp = {};
  for (const [g, members] of groups) { let s = 0; for (const k of members) s += d.s[k]; sMeanByGrp[g] = s / members.length; }
  const s1 = new Array(n);
  for (let k = 0; k < n; k++) s1[k] = d.s[k] - (sMeanByGrp[d.ind[k]] ?? sMeanByGrp['其他'] ?? 0);
  // 规模中性：池内 OLS(s1 ~ sz)，残差
  let sx = 0, sy = 0, sxx = 0, sxy = 0, c = 0;
  for (let k = 0; k < n; k++) { const x = d.sz[k]; if (!Number.isFinite(x)) continue; sx += x; sy += s1[k]; sxx += x * x; sxy += x * s1[k]; c++; }
  let beta = 0;
  if (c >= 2 && (c * sxx - sx * sx) !== 0) beta = (c * sxy - sx * sy) / (c * sxx - sx * sx);
  const S = new Array(n);
  for (let k = 0; k < n; k++) S[k] = Number.isFinite(d.sz[k]) ? s1[k] - beta * d.sz[k] : s1[k];
  // 十档（按 S 降序；g=0 = 第1档=最高分）
  const order = [...Array(n).keys()].sort((a, b) => S[b] - S[a]);
  for (let g = 0; g < 10; g++) {
    const lo = Math.floor(g * n / 10), hi = Math.floor((g + 1) * n / 10);
    for (let k = lo; k < hi; k++) {
      const idx = order[k];
      const r5 = d.r5[idx], r10 = d.r10[idx], r20 = d.r20[idx];
      if (Number.isFinite(r5)) { decileSum[0][g] += r5; decileCnt[0][g]++; }
      if (Number.isFinite(r10)) { decileSum[1][g] += r10; decileCnt[1][g]++; }
      if (Number.isFinite(r20)) { decileSum[2][g] += r20; decileCnt[2][g]++; }
    }
  }
  // IC（每日截面 Spearman(S, 前向净收益)）
  for (let hi = 0; hi < HORIZONS.length; hi++) {
    const rr = d['r' + HORIZONS[hi]];
    const xs = [], ys = [];
    for (let k = 0; k < n; k++) { if (Number.isFinite(rr[k])) { xs.push(S[k]); ys.push(rr[k]); } }
    if (xs.length >= 50) {
      const ic = spearman(xs, ys);
      if (Number.isFinite(ic)) { icSum[hi] += ic; icCnt[hi]++; icDays[hi].push(ic); if (ic > 0) icPos[hi]++; }
    }
  }
}

// ---------- 汇总 ----------
const decileMean = decileSum.map((sum, hi) => decileCnt[hi].map((c, g) => (c ? sum[g] / c : NaN)));
const longShort = HORIZONS.map((h, hi) => {
  const top = Number.isFinite(decileMean[hi][0]) ? decileMean[hi][0] : NaN;
  const bot = Number.isFinite(decileMean[hi][9]) ? decileMean[hi][9] : NaN;
  return (Number.isFinite(top) && Number.isFinite(bot)) ? top - bot : NaN;
});
const icMean = icSum.map((s, hi) => (icCnt[hi] ? s / icCnt[hi] : NaN));
const icStd = icDays.map((arr) => (arr.length >= 2 ? sd(arr) : NaN));
const icT = icMean.map((m, hi) => (Number.isFinite(m) && Number.isFinite(icStd[hi]) && icCnt[hi] >= 2 ? m / (icStd[hi] / Math.sqrt(icCnt[hi])) : NaN));
const icPosRatio = icPos.map((p, hi) => (icCnt[hi] ? p / icCnt[hi] : NaN));
const allMean = allSum.map((s, hi) => (allCnt[hi] ? s / allCnt[hi] : NaN));

// ---------- 报告 ----------
const f2 = (x, d = 4) => (Number.isFinite(x) ? x.toFixed(d) : '--');
const lines = [];
const P = (s) => { console.log(s); lines.push(s); };
P('# 横截面排序检验（rank-ic）· 段=' + segArg + ' · ' + new Date().toISOString().slice(0, 19).replace('T', ' '));
P('');
P('- 池子：`_cache/long-kline`，本次处理 ' + files.length + ' / ' + totalFiles + ' 只；可用 ' + used + ' 只（跳过 ' + skipped + '），合计 ' + barsTotal.toLocaleString() + ' 根日K');
P('- 评分 S0 = techScoreOf(t, stock)；中性化 = 行业组内去均值(行业<5并入其他) + 规模残差(lg(volume×close))');
P('- 前向净收益：信号日次日开盘买 → 持 h 交易日收盘卖 → 扣往返成本 ' + COST + '%；次日一字板不计入');
P('- 口径与 recSettle / techScoreOf 逐字同源；IC = 每日截面 Spearman(S, 前向净收益)，仅统计当日≥50 股的日子');
P('- ⚠️ 规模代理说明：long-kline 无成交额字段，本框架用 lg(volume×close) 作规模代理（已在报告中标注）；若后续接入真实逐日市值/成交额，须重跑并标注差异。');
P('');
P('## 1. 十档收益表（每段每日按 S 降序等分 10 档；单位 %）');
P('');
P('| 档位 | 5日均值(笔数) | 10日均值(笔数) | 20日均值(笔数) |');
P('|---|---|---|---|');
for (let g = 0; g < 10; g++) {
  P('| ' + (g + 1) + '（最高） | ' + f2(decileMean[0][g]) + '(' + decileCnt[0][g].toLocaleString() + ') | ' + f2(decileMean[1][g]) + '(' + decileCnt[1][g].toLocaleString() + ') | ' + f2(decileMean[2][g]) + '(' + decileCnt[2][g].toLocaleString() + ') |');
}
P('');
P('## 2. 多空价差（第1档 − 第10档，单位 %）');
P('');
P('| 持有 | 多空价差 |');
P('|---|---|');
for (let hi = 0; hi < HORIZONS.length; hi++) P('| ' + HORIZONS[hi] + ' 日 | ' + f2(longShort[hi]) + ' |');
P('');
P('## 3. IC 序列（每日截面 Spearman）');
P('');
P('| 持有 | 有效交易日 | IC均值 | IC标准差 | IC t值 | IC正向占比 |');
P('|---|---|---|---|---|---|');
for (let hi = 0; hi < HORIZONS.length; hi++) P('| ' + HORIZONS[hi] + ' 日 | ' + icCnt[hi].toLocaleString() + ' | ' + f2(icMean[hi]) + ' | ' + f2(icStd[hi]) + ' | ' + f2(icT[hi]) + ' | ' + f2(icPosRatio[hi] * 100, 2) + '% |');
P('');
P('## 4. 全池闭眼买基准（池化均值，与 signal-edge 对照）');
P('');
P('| 持有 | 笔数 | 平均净收益 |');
P('|---|---|---|');
for (let hi = 0; hi < HORIZONS.length; hi++) P('| ' + HORIZONS[hi] + ' 日 | ' + allCnt[hi].toLocaleString() + ' | ' + f2(allMean[hi]) + '% |');
P('');
P('- 有效交易日（≥50 股）合计：' + daysTotal.toLocaleString());

// 对照最新 signal-edge 基准
try {
  const seFiles = fs.readdirSync(path.join(ROOT, '..', 'reports')).filter((x) => x.startsWith('signal-edge-') && x.endsWith('.md')).sort();
  if (segArg === 'all' && seFiles.length) {
    const seTxt = fs.readFileSync(path.join(ROOT, '..', 'reports', seFiles[seFiles.length - 1]), 'utf8');
    P('');
    P('## 5. 与最新 signal-edge 基准对照（' + seFiles[seFiles.length - 1] + '）');
    P('');
    P('| 持有 | 源 | 笔数 | 平均净收益 | 笔数差% | 收益差(pp) |');
    P('|---|---|---|---|---|---|');
    for (let hi = 0; hi < 2; hi++) { // signal-edge 只有 5/10
      const h = HORIZONS[hi];
      const line = seTxt.split('\n').find((l) => new RegExp('^\\|\\s*' + h + '\\s*日\\s*\\|').test(l));
      let seN = NaN, seMean = NaN;
      if (line) { const parts = line.split('|').map((s) => s.trim()).filter(Boolean); seN = Number((parts[1] || '').replace(/,/g, '')); seMean = Number((parts[3] || '').replace(/%/g, '')); }
      const dn = Number.isFinite(seN) && allCnt[hi] ? (allCnt[hi] - seN) / seN * 100 : NaN;
      const dm = Number.isFinite(seMean) ? (allMean[hi] - seMean) : NaN; // 二者均为 %，差即百分点
      P('| ' + h + ' 日 | rank-ic | ' + allCnt[hi].toLocaleString() + ' | ' + f2(allMean[hi]) + '% | ' + f2(dn, 2) + '% | ' + f2(dm, 4) + ' |');
      P('| ' + h + ' 日 | signal-edge | ' + (Number.isFinite(seN) ? seN.toLocaleString() : '--') + ' | ' + (Number.isFinite(seMean) ? seMean.toFixed(4) + '%' : '--') + ' | | |');
    }
  }
} catch (e) { P('（signal-edge 对照读取失败：' + e.message + '）'); }

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
/* `--out-dir <dir>`：JSON 落点。默认 _cache/rank-ic；每日自动复算传自己的目录，
 *   不去覆盖三大预设段的历史产物（all|2022-2024|2025-2026 是研究记录，不能被动）。 */
const outDirIdx = process.argv.indexOf('--out-dir');
const JSON_DIR = outDirIdx >= 0 && process.argv[outDirIdx + 1]
  ? path.resolve(process.argv[outDirIdx + 1])
  : path.join(ROOT, '_cache', 'rank-ic');
/* 文件名：自定义段里的 `:` 在 Windows 上非法（会被当成 NTFS 数据流），换 `_` */
const jsonPath = path.join(JSON_DIR, segArg.replace(/:/g, '_') + '.json');
let outPath = '';
if (!NO_REPORT) {
  const out = lines.join('\n') + '\n';
  const repDir = path.join(ROOT, '..', 'reports');
  outPath = path.join(repDir, 'rank-ic-' + stamp + '.md');
  fs.mkdirSync(repDir, { recursive: true });
  fs.writeFileSync(outPath, out, 'utf8');
}
fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
fs.writeFileSync(jsonPath, JSON.stringify({
  segment: segArg, used, skipped, barsTotal, daysTotal,
  decileMean, decileCnt, longShort, icMean, icStd, icT, icCnt, icPosRatio, allMean, allCnt, cost: COST
}, null, 2), 'utf8');

const summary = {
  segment: segArg, used, skipped, barsTotal, daysTotal,
  decileMean: decileMean.map((r) => r.map((v) => Number(v.toFixed(4)))),
  decileCnt,
  longShort: longShort.map((v) => Number(v.toFixed(4))),
  icMean: icMean.map((v) => Number(v.toFixed(4))),
  icStd: icStd.map((v) => Number(v.toFixed(4))),
  icT: icT.map((v) => Number(v.toFixed(2))),
  icCnt,
  icPosRatio: icPosRatio.map((v) => Number((v * 100).toFixed(2))),
  allMean: allMean.map((v) => Number(v.toFixed(4))),
  allCnt
};
console.log(NO_REPORT ? '\n[报告] 已按 --no-report 跳过（只落 JSON）' : '\n[报告已写] ' + outPath);
console.log('[JSON] ' + jsonPath);
console.log(JSON.stringify(summary, null, 2));
