/* 模拟：把负贡献因子（KDJ金叉 +5、突破新高 +15）的加分去掉后，
 *       重新算技术分 → 再看"按新分数挑前 N"是否从负变成不为负。
 *
 * 【为什么先模拟不改代码】项目铁律：改动前先证明它变好。改代码要考虑分类/文案联动，
 *   成本高；先在数据上试算，确认方向对了再动代码。**不动代码就能否掉一个坏主意。**
 *
 * 【对照四组】
 *   原分 取前5 / 原分 全量     ← 现状
 *   新分 取前5 / 新分 全量     ← 去掉两条负贡献因子后
 *   新分只取 MACD+MA20（两条正向因子）取前5  ← 只保留两段同向的正因子
 *
 * 【口径】次日开盘买 → 持5日收盘卖 → 扣0.202%；一字板买不到剔除。
 * 【数据】_cache/long-kline（hfq）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache', 'long-kline');
const HOLD = 5, COST = 0.202, MIN_BARS = 250, SPLIT = '2025-05-01', MAX_CAL_GAP = 40, COOLDOWN = 10;

const series = new Map();
for (const f of fs.readdirSync(CACHE).filter((x) => x.endsWith('.json'))) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
    if (j.fqt && j.fqt !== 'hfq') continue;
    const bars = (j.bars || []).filter((b) => b.close > 0 && b.open > 0);
    if (bars.length >= MIN_BARS) series.set(f.replace(/\.json$/, ''), bars);
  } catch { /* skip */ }
}
console.log('日K载入：' + series.size + ' 只');

const tmpMod = path.join(os.tmpdir(), 'ss-sim.mjs');
await build({
  stdin: {
    contents:
      "export { classifySignalTag, techScoreOf } from './src/lib/recommend';\n" +
      "export { computeTechSeries, techAt } from './src/utils/indicators';\n" +
      "export { limitDetectOf } from './src/utils/flags';\n",
    resolveDir: ROOT, loader: 'ts'
  },
  bundle: true, format: 'esm', platform: 'node', outfile: tmpMod, logLevel: 'silent'
});
const M = await import(pathToFileURL(tmpMod).href);

/* 【2026-10-01 更新】代码里已真的删掉 KDJ金叉(+5)/突破新高(+15) 的加分。
 *   为避免"在分数上做加减"带来的 clamp（0~100 截断）失真，这里**完整复刻旧公式**，
 *   而不是"在新分上加减" —— 早期版本用了加减法，因 clamp 边界导致两次结果不一致（−0.018% vs +0.072%），
 *   已废弃。旧公式 = 50 起分 + 各项（含 KDJ +5、突破新高 +15），最后统一 clamp 到 0~100。 */
function oldScoreFull(t, code, price, pct, name) {
  let s = 50;
  if (t.macdCross === 'gold') s += 15;
  else if (t.macdCross === 'death') s -= 10;
  if (t.kdjCross === 'gold') s += 5;          // ← 已移除项（旧版有）
  if (t.maAlign) s += 12;
  if (t.aboveMa60) s += 8;
  if (t.aboveMa20) s += 6;
  if (t.breakHigh) s += 15;                    // ← 已移除项（旧版有）
  if (Number.isFinite(t.rsi)) {
    if (t.rsi >= 40 && t.rsi <= 60) s += 8;
    else if (t.rsi >= 30 && t.rsi < 40) s += 4;
    else if (t.rsi > 60 && t.rsi <= 75) s += 4;
    else if (t.rsi > 80) s -= 12;
    else if (t.rsi < 25) s -= 8;
  }
  if (Number.isFinite(t.chg60d)) {
    if (t.chg60d >= 0 && t.chg60d <= 40) s += 10;
    else if (t.chg60d > 40 && t.chg60d <= 60) s += 4;
    else if (t.chg60d > 60) s -= 10;
    else if (t.chg60d < -20) s -= 8;
  }
  if (Number.isFinite(t.volumeSurge)) {
    if (t.volumeSurge >= 1 && t.volumeSurge <= 2.5) s += 8;
    else if (t.volumeSurge > 2.5 && t.volumeSurge <= 3.5) s += 4;
    else if (t.volumeSurge > 4) s -= 5;
    else if (t.volumeSurge < 0.6) s -= 6;
  }
  if (Number.isFinite(pct) && pct >= M.limitDetectOf(code, name)) s -= 8;
  return Math.round(Math.max(0, Math.min(100, s)));
}
function newScore(t, code, price, pct) {
  try { return M.techScoreOf(t, { code, price, pct }); } catch { return NaN; }
}
/* 只保留两条正向因子：MACD金叉 + 站上20日线 */
function posScore(t) {
  let s = 0;
  if (t.macdCross === 'gold') s += 50;
  if (t.aboveMa20) s += 30;
  return s;
}

const trades = [];
for (const [code, bars] of series) {
  let s;
  try { s = M.computeTechSeries(bars); } catch { continue; }
  let prev = null;
  let lastHit = -Infinity;
  for (let i = 60; i < bars.length - (HOLD + 1); i++) {
    let tag = null;
    try { tag = M.classifySignalTag(M.techAt(s, i)); } catch { tag = null; }
    const isNew = tag !== null && tag !== prev;
    prev = tag;
    if (!isNew) continue;
    if (i - lastHit < COOLDOWN) continue; // 与 probe-oos 口径一致：同一标的信号须间隔
    lastHit = i;
    const day = bars[i].date;
    const buyBar = bars[i + 1], sellBar = bars[i + 1 + HOLD];
    if (!buyBar || !sellBar || !(buyBar.open > 0)) continue;
    const gap = (Date.parse(sellBar.date) - Date.parse(buyBar.date)) / 86400000;
    if (!Number.isFinite(gap) || gap > MAX_CAL_GAP) continue;
    const pctOpen = (buyBar.open / bars[i].close - 1) * 100;
    if (buyBar.open === buyBar.high && buyBar.high === buyBar.low && pctOpen >= M.limitDetectOf(code)) continue;
    const ret = (sellBar.close / buyBar.open - 1) * 100 - COST;
    if (!Number.isFinite(ret) || Math.abs(ret) > 100) continue;
    const t = M.techAt(s, i);
    const pct = i > 0 ? (bars[i].close / bars[i - 1].close - 1) * 100 : 0;
    const oldS = oldScoreFull(t, code, bars[i].close, pct, code);
    if (!Number.isFinite(oldS)) continue;
    trades.push({ code, day, ret, oldS, newS: newScore(t, code, bars[i].close, pct), posS: posScore(t) });
  }
}
console.log('信号样本 ' + trades.length + ' 笔');

const mean = (a) => a.length ? a.reduce((x, t) => x + t.ret, 0) / a.length : NaN;
const rate = (a) => a.length ? (a.filter((t) => t.ret > 0).length / a.length) * 100 : NaN;
const f = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');

const byDay = new Map();
for (const t of trades) { if (!byDay.has(t.day)) byDay.set(t.day, []); byDay.get(t.day).push(t); }

function pickTopN(list, key, n) {
  const days = new Map();
  for (const t of list) { if (!days.has(t.day)) days.set(t.day, []); days.get(t.day).push(t); }
  const out = [];
  for (const [, arr] of days) {
    const s = [...arr].sort((a, b) => b[key] - a[key]);
    out.push(...s.slice(0, n));
  }
  return out;
}

const segs = [['全样本', trades], ['干净样本外(<2025-05)', trades.filter((t) => t.day < SPLIT)], ['样本内(>=2025-05)', trades.filter((t) => t.day >= SPLIT)]];
const L = [];
const out = (x) => { L.push(x); console.log(x); };
out('');
out('# 去掉负贡献因子后的效果模拟');
out('');
for (const [nm, seg] of segs) {
  const all = seg;
  const oldTop = pickTopN(seg, 'oldS', 5);
  const newTop = pickTopN(seg, 'newS', 5);
  const posTop = pickTopN(seg, 'posS', 5);
  out('## ' + nm + '（信号 ' + seg.length + ' 笔）');
  out('');
  out('| 口径 | 笔数 | 每笔均收益 | 胜率 |');
  out('|---|---|---|---|');
  out('| 现状：原分取前5 | ' + oldTop.length + ' | ' + f(mean(oldTop)) + '% | ' + rate(oldTop).toFixed(1) + '% |');
  out('| **改后：新分取前5** | ' + newTop.length + ' | ' + f(mean(newTop)) + '% | ' + rate(newTop).toFixed(1) + '% |');
  out('| 只留正因子(MACD+MA20)取前5 | ' + posTop.length + ' | ' + f(mean(posTop)) + '% | ' + rate(posTop).toFixed(1) + '% |');
  out('| 全买（参照） | ' + all.length + ' | ' + f(mean(all)) + '% | ' + rate(all).toFixed(1) + '% |');
  out('');
}
const o = trades.filter((t) => t.day < SPLIT);
const i = trades.filter((t) => t.day >= SPLIT);
const dO = mean(pickTopN(o, 'newS', 5)) - mean(pickTopN(o, 'oldS', 5));
const dI = mean(pickTopN(i, 'newS', 5)) - mean(pickTopN(i, 'oldS', 5));
out('## 结论');
out('');
out('新分取前5 相对 原分取前5：样本外 ' + f(dO) + '／样本内 ' + f(dI));
out('**两段同向且都为正？→ ' + (dO > 0 && dI > 0 ? '是：改法有效，可以落地' : '否：改法没解决问题，不能只改这两项') + '**');
out('');
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
fs.mkdirSync(path.join(ROOT, '..', 'reports'), { recursive: true });
const rp = path.join(ROOT, '..', 'reports', 'sim-' + stamp + '.md');
fs.writeFileSync(rp, L.join('\n'), 'utf8');
console.log('报告：' + rp);
