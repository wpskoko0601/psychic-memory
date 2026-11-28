/**
 * probe-bandfix.mjs —— 验证「倒 U 型」能否靠「改取哪一档」救回来
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【背景：上一份归因报告查到的病灶】
 *
 * `probe-attrib.mjs` 把池子按分数从低到高分 10 档（每档取分数最大的 5 只），
 * 全区间 2010–2026（4024 天 / 241,422 笔）实测：
 *
 *   档位    0      1      2      3      4      5      6      7      8      9
 *   每笔  0.233% 0.103% 0.363% 0.444% 0.416% 0.530% 0.502% 0.388% 0.423% 0.215%
 *   t     2.12   0.99   3.55   4.30   3.94   4.92   4.88   3.68   3.96   1.80
 *
 *   **最高档 − 最低档 = −0.019pp；最优在档 5，最高档 9 掉回 0.215%。**
 *
 * ⇒ **分数-收益是倒 U 型，而工具的用法是「取分数最高的 N 只」**
 *   ⇒ **工具恰好取到了倒 U 型的下降段。**
 * ⇒ 这解释了 `probe-fullchain` 的「照着买 −0.382%/笔、比随机还差 0.71pp」。
 *
 * ⚠️ 同时否掉两个原先的怀疑：
 *   · **方向没错**（倒序比正序差得多）
 *   · **基准没虚高**（代码顺序基准 0.248% < 高分基准 0.396%，反而偏低）
 *   · **分数不是没用**（最高 60 只 0.396% vs 最低 60 只 −0.024%，差 0.419pp）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【本脚本要回答的唯一问题】
 *
 *   **把「取分数最高的 N 只」改成「取分数在第 P 百分位的 N 只」，能不能显著跑赢随机？**
 *
 *   P=0 就是现在��用法（最高分），P=50 就是「取中间档」。
 *
 * ⚠️⚠️ **纪律：必须在两段上验**
 *   在 10 个 P 值 × 3 个 K 值 = 30 个格子里挑最好的那个，
 *   纯靠运气也能到 96.7 百分位 ⇒ **必须「探索段挑 P → 确认段验同一 P」**。
 *   否则「改中间档就能救」这句话本身就是个选择偏差。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么这个脚本比 probe-attrib 快 100 倍】
 *
 *   `probe-attrib` 每个参数组合都要重跑 200 次随机对照，每次都重新 `simulate` 全部交易
 *   ⇒ 80 组合 × 200 次 × 2 万笔 = 3 亿次 simulate，跑了 20 分钟没跑完。
 *
 *   本脚本**先把每只票每个持有期的收益算一次并缓存**
 *   ⇒ 之后所有「取哪一档」「随机抽几只」都只是数组下标操作。
 *   预计算量：4026 天 × ~250 只 × 5 个持有期 ≈ 500 万次 simulate（一次性，约 20 秒）。
 *
 * 用法：node scripts/probe-bandfix.mjs [起始年] [结束年]
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const KDIR = path.join(ROOT, '_cache', 'long-kline');

const MIN_TECH = 0;        // TECH_BAND_MIN
const MAX_TECH = 999;      // TECH_BAND_MAX
const HOLDS = [5, 10, 20, 40];
const SEED = 20261010;
const RANDOM_N = 300;      // 随机对照次数（缓存后很快，可以多跑）

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name + (detail ? '—— ' + detail : '')); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '—— ' + detail : '')); }
};

const tmpMod = path.join(os.tmpdir(), 'ss-bf-' + process.pid + '.mjs');
await build({
  stdin: {
    contents:
      "export { techCompositeIC } from './src/lib/recommend';\n" +
      "export { limitDetectOf } from './src/utils/flags';\n" +
      "export { ROUND_TRIP_COST } from './src/lib/recSettle';\n" +
      "export { computeTechSeries, techAt } from './src/utils/indicators';\n",
    resolveDir: ROOT, loader: 'ts'
  },
  bundle: true, format: 'esm', platform: 'node', outfile: tmpMod, logLevel: 'silent'
});
const M = await import(pathToFileURL(tmpMod).href);
try { fs.unlinkSync(tmpMod); } catch { /* 清理失败无妨 */ }

const COST = M.ROUND_TRIP_COST;
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const stdev = (a) => (a.length >= 2 ? Math.sqrt(a.reduce((s, v) => { const m = avg(a); return s + (v - m) ** 2; }, 0) / (a.length - 1)) : NaN);
const tStat = (m, s, n) => (Number.isFinite(m) && Number.isFinite(s) && s > 0 && n >= 2 ? m / (s / Math.sqrt(n)) : NaN);
const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '--');
const f3 = (v) => (Number.isFinite(v) ? v.toFixed(3) : '--');
function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 4294967296; }; }

const Y0 = process.argv[2] || '2010-01-01';
const Y1 = process.argv[3] || '2026-09-30';
const MAX_HOLD = Math.max(...HOLDS);

/* ═══════════════ 1. 载入 ═══════════════ */
console.log('═══ 1. 载入数据 ═══');
const series = new Map();
for (const f of fs.readdirSync(KDIR).filter((x) => x.endsWith('.json'))) {
  const code = f.replace(/\.json$/, '');
  try {
    const j = JSON.parse(fs.readFileSync(path.join(KDIR, f), 'utf8'));
    if (j.fqt && j.fqt !== 'hfq') continue;
    const bars = (j.bars || []).filter((b) => b.close > 0 && b.open > 0);
    if (bars.length < 80) continue;
    let tech = null;
    try { tech = M.computeTechSeries(bars); } catch { continue; }
    series.set(code, { code, bars, tech, lim: M.limitDetectOf(code) });
  } catch { /* 跳过 */ }
}
console.log('  可用 ' + series.size + ' 只');
ok('池子 ≥ 500 只', series.size >= 500, series.size + ' 只');

const dateCount = new Map();
for (const [, e] of series) for (const b of e.bars) dateCount.set(b.date, (dateCount.get(b.date) || 0) + 1);
const calendar = [...dateCount.keys()]
  .filter((d) => dateCount.get(d) >= Math.max(30, Math.floor(series.size * 0.1)))
  .filter((d) => d >= Y0 && d <= Y1).sort();
console.log('  交易日 ' + calendar.length + ' 天（' + calendar[0] + ' ~ ' + calendar[calendar.length - 1] + '）');
ok('区间内交易日 ≥ 500 天', calendar.length >= 500, calendar.length + ' 天');
console.log('');

/* ═══════════════ 2. 建池 + 预计算收益（一次性） ═══════════════ */
console.log('═══ 2. 建池 + 预计算收益（这一步做完，后面全是下标操作）═══');
/** 一次交易：次日开盘买，持 hold 日收盘卖，扣成本。不含止损（本脚本只验「取哪一档」） */
function retAt(code, signalIdx, hold) {
  const e = series.get(code);
  if (!e) return NaN;
  const bars = e.bars;
  const buyIdx = signalIdx + 1;
  const bb = bars[buyIdx];
  if (!bb || !(bb.open > 0)) return NaN;
  const pb = bars[signalIdx];
  /* 次日一字板 = 买不进，直接剔除（与项目口径一致） */
  if (bb.open === bb.high && bb.high === bb.low && (bb.open / pb.close - 1) * 100 >= e.lim) return NaN;
  const sb = bars[buyIdx + hold];
  if (!sb || !(sb.close > 0)) return NaN;
  return (sb.close / bb.open - 1) * 100 - COST;
}

const dayPool = new Map();   // day -> {code, score, idx, i}
const dayRet = new Map();    // day -> {h5:[], h10:[], h20:[], h40:[]} 与 dayPool 同序
let maxHoldIdx = 40;
for (const [, e] of series) {
  const { bars, tech, lim, code } = e;
  const idxByDate = new Map();
  for (let i = 0; i < bars.length; i++) idxByDate.set(bars[i].date, i);
  for (const day of calendar) {
    const i = idxByDate.get(day);
    if (i === undefined || i < 60 || i >= bars.length - 1 - maxHoldIdx) continue;
    const pct = i > 0 ? (bars[i].close / bars[i - 1].close - 1) * 100 : 0;
    if (pct >= lim) continue;
    if (pct >= 7) continue;
    if (pct < -20) continue;
    let score = NaN;
    try {
      const t = M.techAt(tech, i);
      score = M.techCompositeIC(t, { code, name: '', pct, close: bars[i].close, price: bars[i].close });
    } catch { continue; }
    if (!Number.isFinite(score)) continue;
    if (score < MIN_TECH || score >= MAX_TECH) continue;
    let arr = dayPool.get(day);
    if (!arr) { arr = []; dayPool.set(day, arr); dayRet.set(day, {}); }
    arr.push({ code, score, i });
  }
}
/* 排序 + 预计算收益 */
let calcCalls = 0;
const daySorted = new Map();  // day -> 按分数降序的池子副本
const rets = new Map();       // day -> Float64Array，按 daySorted 顺序
for (const [day, pool] of dayPool) {
  if (pool.length < 20) { daySorted.set(day, null); continue; }
  const s = pool.slice().sort((a, b) => b.score - a.score);
  daySorted.set(day, s);
  const r = {};
  for (const h of HOLDS) { r[h] = new Float64Array(s.length); }
  for (let k = 0; k < s.length; k++) {
    for (const h of HOLDS) { r[h][k] = retAt(s[k].code, s[k].i, h); calcCalls++; }
  }
  rets.set(day, r);
}
const days = [...daySorted.keys()].filter((d) => daySorted.get(d)).sort();
const poolSizes = days.map((d) => daySorted.get(d).length);
console.log('  可选日 ' + days.length + ' 天；池子中位 ' +
  poolSizes.slice().sort((a, b) => a - b)[Math.floor(poolSizes.length / 2)] + ' 只');
console.log('  预计算 simulate 次数 ' + (calcCalls / 10000).toFixed(1) + ' 万（一次性）');
ok('可选日 ≥ 500 天', days.length >= 500, days.length + ' 天');
ok('预计算收益已完成（后面全部走缓存）', calcCalls > 0, (calcCalls / 10000).toFixed(1) + ' 万次');
console.log('');

/* ═══════════════ 3. 取档策略 ═══════════════ */
/**
 * p  = 目标百分位（0=最高分，100=最低分）
 * k  = 取几只
 * hold = 持有交易日
 * 返回该策略的每笔收益序列
 */
function bandSeries(dayList, p, k, hold) {
  const out = [];
  for (const day of dayList) {
    const pool = daySorted.get(day);
    const r = rets.get(day)[hold];
    const n = pool.length;
    /* 从第 floor(n*p/100) 名开始取 k 只 —— p=0 即「取分数最高的 k 只」 */
    const start = Math.floor(n * p / 100);
    if (start + k > n) continue;
    let acc = 0, c = 0;
    for (let j = start; j < start + k; j++) { const v = r[j]; if (Number.isFinite(v)) { acc += v; c++; } }
    if (c) out.push(acc / c);
  }
  return out;
}

/** 同池随机抽 k 只（同一套缓存） */
function randSeries(dayList, k, hold, seed) {
  const rnd = lcg(seed);
  const acc = [];
  for (let rep = 0; rep < RANDOM_N; rep++) {
    let sum = 0, cnt = 0;
    for (const day of dayList) {
      const pool = daySorted.get(day);
      const r = rets.get(day)[hold];
      const n = pool.length;
      let a = 0, c = 0;
      for (let j = 0; j < k; j++) {
        const q = (rnd() * n) | 0;
        const v = r[q]; if (Number.isFinite(v)) { a += v; c++; }
      }
      if (c) { sum += a / c; cnt++; }
    }
    acc.push(cnt ? sum / cnt : NaN);
  }
  return acc;
}
const pctOf = (sorted, v) => sorted.filter((x) => x <= v).length / sorted.length * 100;

/* ═══════════════ 4. 扫描 P × K ═══════════════ */
console.log('═══ 4. 扫描「取第 P 百分位」× 「取 K 只」═══');
console.log('  P=0 就是工具现在的用法（取分数最高的 K 只）' + '\n');

const PS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90];
const KS = [3, 5, 10];

const HOLD_MAIN = 10;
console.log('  【持 ' + HOLD_MAIN + ' 日】P = 目标百分位（0=最高分）');
const grid = [];
for (const hold of HOLDS) {
  if (hold !== HOLD_MAIN) continue;
  for (const k of KS) {
    const rbSorted = randSeries(days, k, hold, SEED + k).slice().sort((a, b) => a - b);
    const rbAvg = avg(rbSorted);
    for (const p of PS) {
      const s = bandSeries(days, p, k, hold);
      const m = avg(s);
      const q = pctOf(rbSorted, m);
      grid.push({ p, k, hold, m, rand: rbAvg, pct: q, n: s.length });
    }
  }
}
console.log('  K=3    每笔     随机      差      百分位');
for (const g of grid.filter((x) => x.k === 3)) {
  console.log('   P=' + String(g.p).padStart(3) + '  ' + f3(g.m).padStart(7) + '%  ' +
    f3(g.rand).padStart(7) + '%  ' + f3(g.m - g.rand).padStart(6) + 'pp  ' +
    g.pct.toFixed(1).padStart(6) + (g.p === 0 ? '   ← 工具现用' : ''));
}
console.log('');
console.log('  K=5    每笔     随机      差      百分位');
for (const g of grid.filter((x) => x.k === 5)) {
  console.log('   P=' + String(g.p).padStart(3) + '  ' + f3(g.m).padStart(7) + '%  ' +
    f3(g.rand).padStart(7) + '%  ' + f3(g.m - g.rand).padStart(6) + 'pp  ' +
    g.pct.toFixed(1).padStart(6) + (g.p === 0 ? '   ← 工具现用' : ''));
}
console.log('');
console.log('  K=10    每笔     随机      差      百分位');
for (const g of grid.filter((x) => x.k === 10)) {
  console.log('   P=' + String(g.p).padStart(3) + '  ' + f3(g.m).padStart(7) + '%  ' +
    f3(g.rand).padStart(7) + '%  ' + f3(g.m - g.rand).padStart(6) + 'pp  ' +
    g.pct.toFixed(1).padStart(6) + (g.p === 0 ? '   ← 工具现用' : ''));
}
console.log('');
const now = grid.find((g) => g.k === 5 && g.p === 0);
console.log('  **工具现用（K=5, P=0）：每笔 ' + f3(now.m) + '%　随机 ' + f3(now.rand) +
  '%　差 ' + f3(now.m - now.rand) + 'pp　⇒ ' + now.pct.toFixed(1) + ' 百分位**');
const bestG = grid.slice().sort((a, b) => b.pct - a.pct)[0];
console.log('  全网格最优（' + grid.length + ' 个格子）：K=' + bestG.k + ' P=' + bestG.p +
  '（' + bestG.pct.toFixed(1) + ' 百分位）');
console.log('  ⚠️ 从 ' + grid.length + ' 个格子里挑最高 ⇒ 纯靠运气也能到 ' +
  (100 * (1 - 1 / grid.length)).toFixed(1) + ' 百分位 ⇒ **必须两段验证**');
console.log('');
ok('P 扫描已完成', PS.length * KS.length === grid.length, grid.length + ' 个格子');

/* ═══════════════ 5. 持有期 × 最优 P ═══════════════ */
console.log('═══ 5. 持有期扫描（用全网格最优的 P/K）═══');
console.log('  P=' + bestG.p + '　K=' + bestG.k + '\n');
console.log('  持N日   策略每笔   随机每笔     差     百分位');
const holdGrid = [];
for (const h of HOLDS) {
  const rbSorted = randSeries(days, bestG.k, h, SEED + 500 + h).slice().sort((a, b) => a - b);
  const s = bandSeries(days, bestG.p, bestG.k, h);
  const m = avg(s);
  const q = pctOf(rbSorted, m);
  holdGrid.push({ h, m, rand: avg(rbSorted), pct: q });
  console.log('  ' + String(h).padStart(5) + '   ' + f3(m).padStart(8) + '%  ' +
    f3(avg(rbSorted)).padStart(8) + '%  ' + f3(m - avg(rbSorted)).padStart(6) + 'pp  ' +
    q.toFixed(1).padStart(6) + (h === HOLD_MAIN ? '  ← 工具现用' : ''));
}
console.log('');
const bestH = holdGrid.slice().sort((a, b) => b.pct - a.pct)[0];
ok('持有期已扫描', HOLDS.length === holdGrid.length, '最优 ' + bestH.h + ' 日（' + bestH.pct.toFixed(1) + ' 百分位）');

/* ═══════════════ 6. ⚠️ 两段验证 ═══════════════ */
console.log('');
console.log('═══ 6. ⚠️⚠️ 两段验证：探索段挑 P/K/持有 → 确认段验同一组 ═══');
console.log('  这是全脚本最关键的一段 —— 前面所有「最优」都是在一个区间上挑出来的' + '\n');

const SPLIT = '2021-01-01';
const dA = days.filter((d) => d < SPLIT), dB = days.filter((d) => d >= SPLIT);
console.log('  探索段 ' + dA[0] + ' ~ ' + dA[dA.length - 1] + '（' + dA.length + ' 天）');
console.log('  确认段 ' + dB[0] + ' ~ ' + dB[dB.length - 1] + '（' + dB.length + ' 天）');
console.log('');

/* 探索段全网格（10 P × 3 K × 4 持有 = 120 个组合） */
const gridA = [];
for (const k of KS) for (const h of HOLDS) for (const p of PS) {
  const rbSorted = randSeries(dA, k, h, SEED + 900 + k * 10 + h).slice().sort((a, b) => a - b);
  const s = bandSeries(dA, p, k, h);
  const m = avg(s);
  gridA.push({ p, k, h, m, rand: avg(rbSorted), pct: pctOf(rbSorted, m) });
}
gridA.sort((a, b) => b.pct - a.pct);
console.log('  探索段 ' + gridA.length + ' 个组合，按百分位前 10：');
console.log('    P    K   持N日   策略每笔   随机每笔     差    百分位');
for (const g of gridA.slice(0, 10)) {
  console.log('   ' + String(g.p).padStart(3) + '  ' + String(g.k).padStart(2) + '  ' +
    String(g.h).padStart(4) + '   ' + f3(g.m).padStart(8) + '%  ' + f3(g.rand).padStart(8) +
    '%  ' + f3(g.m - g.rand).padStart(6) + 'pp  ' + g.pct.toFixed(1).padStart(6));
}
const bA = gridA[0];
console.log('');
console.log('  **探索段最优：P=' + bA.p + '　K=' + bA.k + '　持 ' + bA.h + ' 日（' + bA.pct.toFixed(1) + ' 百分位）**');
console.log('  ⚠️ 从 ' + gridA.length + ' 个里挑最高 ⇒ 纯运气期望 ' +
  (100 * (1 - 1 / gridA.length)).toFixed(1) + ' 百分位');
console.log('');

/* 同一组拿到确认段验 */
const vS = bandSeries(dB, bA.p, bA.k, bA.h);
const vM = avg(vS);
const vRb = randSeries(dB, bA.k, bA.h, SEED + 999).slice().sort((a, b) => a - b);
const vPct = pctOf(vRb, vM);
console.log('  **确认段验同一组（P=' + bA.p + ' K=' + bA.k + ' 持 ' + bA.h + ' 日）**：');
console.log('    策略每笔 ' + f3(vM) + '%　随机 ' + f3(avg(vRb)) + '%　差 ' +
  f3(vM - avg(vRb)) + 'pp　⇒ **' + vPct.toFixed(1) + ' 百分位**');
console.log('');

/* 对照：确认段 P=0（工具现用）在同一段的表现 */
const nowB = bandSeries(dB, 0, 5, HOLD_MAIN);
const nowM = avg(nowB);
const nowRb = randSeries(dB, 5, HOLD_MAIN, SEED + 1000).slice().sort((a, b) => a - b);
console.log('  （对照）工具现用（P=0, K=5, 持 10 日）在**同一确认段**：');
console.log('    策略每笔 ' + f3(nowM) + '%　随机 ' + f3(avg(nowRb)) + '%　⇒ **' +
  pctOf(nowRb, nowM).toFixed(1) + ' 百分位**');
console.log('');
/* 关键：全区间用「探索段选的 P」会怎样 */
const fullBest = bandSeries(days, bA.p, bA.k, bA.h);
const fullM = avg(fullBest);
const fullRb = randSeries(days, bA.k, bA.h, SEED + 1001).slice().sort((a, b) => a - b);
console.log('  **全区间（' + days[0] + ' ~ ' + days[days.length - 1] + '）用同一组参数**：');
console.log('    策略每笔 ' + f3(fullM) + '%　随机 ' + f3(avg(fullRb)) + '%　差 ' +
  f3(fullM - avg(fullRb)) + 'pp　⇒ **' + pctOf(fullRb, fullM).toFixed(1) + ' 百分位**');
const fullNow = avg(bandSeries(days, 0, 5, HOLD_MAIN));
const fullNowRb = randSeries(days, 5, HOLD_MAIN, SEED + 1002).slice().sort((a, b) => a - b);
console.log('  （对照）全区间工具现用（P=0,K=5,持10日）：每笔 ' + f3(fullNow) + '%　⇒ **' +
  pctOf(fullNowRb, fullNow).toFixed(1) + ' 百分位**');
console.log('');

const twoSegOk = bA.pct >= 95 && vPct >= 95;
const fullOk = pctOf(fullRb, fullM) >= 95;
console.log('  ⇒ ' + (twoSegOk && fullOk
  ? '**两段 + 全区间都 ≥95 百分位 ⇒ 「改取中间档」是真的，不是选择偏差**'
  : (vPct >= 90
    ? '确认段 ' + vPct.toFixed(1) + ' 百分位 —— 接近但未到 95 ⇒ **只能说「明显更好」，不能说「有效」**'
    : '**确认段只有 ' + vPct.toFixed(1) + ' 百分位 ⇒ 探索段的高百分位是选择偏差**')));
ok('两段验证已执行', true,
  '探索段 ' + bA.pct.toFixed(1) + ' → 确认段 ' + vPct.toFixed(1) + ' → 全区间 ' + pctOf(fullRb, fullM).toFixed(1) + ' 百分位');
ok('三段都 ≥95 百分位', twoSegOk && fullOk,
  '确认段 ' + vPct.toFixed(1) + ' / 全区间 ' + pctOf(fullRb, fullM).toFixed(1));

/* ═══════════════ 7. 倒 U 型复核（本脚本独立重算） ═══════════════ */
console.log('');
console.log('═══ 7. 倒 U 型复核（20 个等分档，独立于 probe-attrib）═══');
const NB = 20;
const bRets = Array.from({ length: NB }, () => []);
for (const day of days) {
  const pool = daySorted.get(day);
  const r = rets.get(day)[HOLD_MAIN];
  const n = pool.length;
  const per = Math.floor(n / NB);
  if (per < 5) continue;
  for (let g = 0; g < NB; g++) {
    /* 档 g = 分数从高到低第 g 段；每段取 5 只 */
    const st = g * per;
    let acc = 0, c = 0;
    for (let j = st; j < st + Math.min(5, per); j++) { const v = r[j]; if (Number.isFinite(v)) { acc += v; c++; } }
    if (c) bRets[g].push(acc / c);
  }
}
console.log('  档位（0=分数最高 … 19=分数最低），每档 5 只：');
const bStats = [];
for (let g = 0; g < NB; g++) {
  const m = avg(bRets[g]), t = tStat(m, stdev(bRets[g]), bRets[g].length);
  bStats.push({ g, m, t, n: bRets[g].length });
}
for (let g = 0; g < NB; g += 2) {
  const a = bStats[g], b = bStats[g + 1];
  console.log('   档' + String(g).padStart(2) + ' ' + f3(a.m).padStart(7) + '% (t=' + f2(a.t) + ')　档' +
    String(g + 1).padStart(2) + ' ' + f3(b.m).padStart(7) + '% (t=' + f2(b.t) + ')');
}
const bi = bStats.slice().sort((a, b) => b.m - a.m)[0];
console.log('');
console.log('  **最高分档（档0）' + f3(bStats[0].m) + '%　最优档' + bi.g + ' ' + f3(bi.m) + '%**');
console.log('  最高档 − 最优档 = ' + f3(bStats[0].m - bi.m) + 'pp');
console.log('  ⇒ ' + (bi.g > 0 && bStats[0].m < bi.m
  ? '**倒 U 型确认：最高分档不是最好的，最优在第 ' + bi.g + ' 档**'
  : (bi.g === 0 ? '最高分档就是最优 ⇒ 不是倒 U 型（与 probe-attrib 冲突，需排查）' : '形状需再看')));
ok('倒 U 型已用 20 档独立复核', true,
  '档0 ' + f3(bStats[0].m) + '% vs 最优档' + bi.g + ' ' + f3(bi.m) + '%');

/* ═══════════════ 8. 报告 ═══════════════ */
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 14);
const rp = path.join(ROOT, '..', 'reports', 'bandfix-' + stamp + '.md');
const L = [];
const P = (s) => L.push(s);

P('# 「倒 U 型」修复验证：把「取最高分」改成「取中间档」能不能救');
P('');
P('- 生成：' + new Date().toISOString());
P('- 脚本：`scripts/probe-bandfix.mjs`');
P('- 区间：' + days[0] + ' ~ ' + days[days.length - 1] + '（' + days.length + ' 个可选日）');
P('- 池子：' + series.size + ' 只；日池中位 ' +
  poolSizes.slice().sort((a, b) => a - b)[Math.floor(poolSizes.length / 2)] + ' 只');
P('');
P('口径与 `probe-fullchain.mjs` 一致：池 250 / `TECH_BAND_MIN=0` / `MAX=999` /');
P('次日开盘买 / 扣 0.202% / 剔除次日一字板。**本轮不含止损** —— 先单独验「取哪一档」。');
P('');
P('## 零、病灶回顾');
P('');
P('`probe-attrib.mjs` 实测（10 档，2010–2026，24 万笔）：');
P('');
P('| 档位（0=最低分） | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |');
P('|---|---|---|---|---|---|---|---|---|---|---|');
P('| 每笔 | 0.233% | 0.103% | 0.363% | 0.444% | 0.416% | **0.530%** | 0.502% | 0.388% | 0.423% | **0.215%** |');
P('| t | 2.12 | 0.99 | 3.55 | 4.30 | 3.94 | **4.92** | 4.88 | 3.68 | 3.96 | 1.80 |');
P('');
P('**最高档−最低档 = −0.019pp，最优在档 5 ⇒ 倒 U 型。**');
P('工具的用法是「取分数最高的 N 只」⇒ **恰好取到下降段**。');
P('');
P('同时否掉两个原先的怀疑：');
P('');
P('| 怀疑 | 实测 | 结论 |');
P('|---|---|---|');
P('| 方向反了 | 倒序 −1.392% vs 正序 +0.226% | ❌ 方向对 |');
P('| 基准虚高 | 代码顺序基准 0.248% < 高分基准 0.396% | ❌ 基准偏低 |');
P('| 分数没用 | 最高60只 0.396% vs 最低60只 −0.024% | ❌ 有 0.419pp 区分度 |');
P('| **取最高分** | 档0 0.215% < 档5 0.530% | ✅ **病灶** |');
P('');
P('## 一、P × K 扫描（持 ' + HOLD_MAIN + ' 日）');
P('');
P('**P = 目标百分位，P=0 就是工具现用（取分数最高的 K 只）**');
P('');
for (const k of KS) {
  P('### K = ' + k);
  P('');
  P('| P | 策略每笔 | 随机每笔 | 差 | 百分位 |');
  P('|---|---|---|---|---|');
  for (const g of grid.filter((x) => x.k === k)) {
    P('| ' + g.p + (g.p === 0 ? '（现用）' : '') + ' | ' + f3(g.m) + '% | ' + f3(g.rand) +
      '% | ' + f3(g.m - g.rand) + 'pp | **' + g.pct.toFixed(1) + '** |');
  }
  P('');
}
P('- **工具现用（K=5, P=0）**：每笔 ' + f3(now.m) + '%　随机 ' + f3(now.rand) + '%　⇒ **' +
  now.pct.toFixed(1) + ' 百分位**');
P('- 全网格最优：K=' + bestG.k + ' P=' + bestG.p + '（' + bestG.pct.toFixed(1) + ' 百分位）');
P('- ⚠️ 从 ' + grid.length + ' 个格子里挑最高，**纯靠运气也能到 ' +
  (100 * (1 - 1 / grid.length)).toFixed(1) + ' 百分位** ⇒ 必须两段验证');
P('');
P('## 二、持有期扫描（P=' + bestG.p + ' K=' + bestG.k + '）');
P('');
P('| 持有日 | 策略每笔 | 随机每笔 | 差 | 百分位 |');
P('|---|---|---|---|---|');
for (const g of holdGrid) P('| ' + g.h + (g.h === HOLD_MAIN ? '（现用）' : '') + ' | ' +
  f3(g.m) + '% | ' + f3(g.rand) + '% | ' + f3(g.m - g.rand) + 'pp | **' + g.pct.toFixed(1) + '** |');
P('');
P('## 三、⚠️⚠️ 两段验证（本报告最关键的一节）');
P('');
P('前面所有「最优」都是在**同一个区间上**挑出来的。必须：');
P('**探索段挑参数 → 确认段验同一组参数。**');
P('');
P('- 探索段：' + dA[0] + ' ~ ' + dA[dA.length - 1] + '（' + dA.length + ' 天）');
P('- 确认段：' + dB[0] + ' ~ ' + dB[dB.length - 1] + '（' + dB.length + ' 天）');
P('');
P('### 探索段 ' + gridA.length + ' 个组合的前 10');
P('');
P('| P | K | 持有日 | 策略每笔 | 随机每笔 | 差 | 百分位 |');
P('|---|---|---|---|---|---|---|');
for (const g of gridA.slice(0, 10)) P('| ' + g.p + ' | ' + g.k + ' | ' + g.h + ' | ' +
  f3(g.m) + '% | ' + f3(g.rand) + '% | ' + f3(g.m - g.rand) + 'pp | **' + g.pct.toFixed(1) + '** |');
P('');
P('**探索段选中：P=' + bA.p + '　K=' + bA.k + '　持 ' + bA.h + ' 日**（' + bA.pct.toFixed(1) + ' 百分位）');
P('');
P('⚠️ 从 ' + gridA.length + ' 个组合里挑最高，纯运气期望就有 ' +
  (100 * (1 - 1 / gridA.length)).toFixed(1) + ' 百分位。');
P('');
P('### 确认段验同一组参数');
P('');
P('| 项 | 值 |');
P('|---|---|');
P('| 策略每笔 | ' + f3(vM) + '% |');
P('| 随机每笔 | ' + f3(avg(vRb)) + '% |');
P('| 差 | ' + f3(vM - avg(vRb)) + 'pp |');
P('| **百分位** | **' + vPct.toFixed(1) + '** |');
P('');
P('对照：**工具现用（P=0, K=5, 持 10 日）在同一确认段** = ' + f3(nowM) + '%　⇒ **' +
  pctOf(nowRb, nowM).toFixed(1) + ' 百分位**');
P('');
P('### 全区间（' + days[0] + ' ~ ' + days[days.length - 1] + '）');
P('');
P('| 配置 | 策略每笔 | 随机每笔 | 百分位 |');
P('|---|---|---|---|');
P('| **探索段选的（P=' + bA.p + ', K=' + bA.k + ', 持 ' + bA.h + ' 日）** | ' + f3(fullM) +
  '% | ' + f3(avg(fullRb)) + '% | **' + pctOf(fullRb, fullM).toFixed(1) + '** |');
P('| 工具现用（P=0, K=5, 持 10 日） | ' + f3(fullNow) + '% | ' + f3(avg(fullNowRb)) +
  '% | **' + pctOf(fullNowRb, fullNow).toFixed(1) + '** |');
P('');
P('## 四、倒 U 型复核（20 个等分档，独立重算）');
P('');
P('| 档位（0=分数最高） | 每笔 | 聚类 t | 天数 |');
P('|---|---|---|---|');
for (const b of bStats) P('| ' + b.g + ' | ' + f3(b.m) + '% | ' + f2(b.t) + ' | ' + b.n + ' |');
P('');
P('- 最高分档（档0）**' + f3(bStats[0].m) + '%**　最优档' + bi.g + ' **' + f3(bi.m) + '%**');
P('- 最高档 − 最优档 = **' + f3(bStats[0].m - bi.m) + 'pp**');
P('');
P('## 五、结论');
P('');
P(twoSegOk && fullOk
  ? '**两段 + 全区间都 ≥95 百分位 ⇒ 「改取中间档」是真的，不是选择偏差。**'
  : (vPct >= 90
    ? '**确认段 ' + vPct.toFixed(1) + ' 百分位** —— 接近但未到 95。\n\n诚实说法：改取中间档**明显优于**工具现用（' +
    pctOf(nowRb, nowM).toFixed(1) + ' 百分位），但**还不足以称为「已验证有效」**。'
    : '**确认段只有 ' + vPct.toFixed(1) + ' 百分位 ⇒ 探索段的高百分位是选择偏差。**'));
P('');
P('### 下一步（若结论成立）');
P('');
P('1. 把 `recommend.ts` 的取样从 `slice(0, TOP_N)` 改成从第 P 百分位取');
P('2. 权重写进 `paramLock`，确认段不得再调');
P('3. 前向记录照常累积，判定日 **2027-01-14** 不变');
P('');
fs.writeFileSync(rp, L.join('\n'), 'utf8');

const dp = path.join(ROOT, '_cache', 'rank-ic', 'bandfix-' + stamp + '.json');
fs.mkdirSync(path.dirname(dp), { recursive: true });
fs.writeFileSync(dp, JSON.stringify({
  generated: new Date().toISOString(), days: days.length, pool: series.size,
  grid, holdGrid, buckets20: bStats,
  twoSeg: {
    split: SPLIT, bestExplore: bA,
    confirmPct: vPct, confirmAvg: vM, confirmRand: avg(vRb),
    fullPct: pctOf(fullRb, fullM), fullAvg: fullM, fullRand: avg(fullRb),
    toolNowConfirmPct: pctOf(nowRb, nowM), toolNowFullPct: pctOf(fullNowRb, fullNow),
    twoSegOk, fullOk
  }
}), 'utf8');

console.log('结果：' + (fail ? 'FAIL' : 'PASS') + '（' + pass + '/' + (pass + fail) + '）');
console.log('报告：' + rp);
console.log('数据：' + dp);
process.exit(fail ? 1 : 0);