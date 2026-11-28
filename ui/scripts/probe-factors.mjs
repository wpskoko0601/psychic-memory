/* 因子单拆：把技术分里的每个条件单独拎出来，看它自己有没有预测力。
 *
 * 【为什么要做】用户："我也觉得这个打分不是个好方向"。
 *   所有验证都指向"综合分没有排序能力"。但综合分是十来条规则糊在一起的，
 *   要回答"是不是每条都没用、还是有几条有用被别的拖累了"，必须**逐条单拆**。
 *
 * 【做法】对每个信号日，计算 technical signals，然后记录每个条件是否成立，
 *   再看"条件成立时"的 5 日收益 vs "条件不成立时"的 5 日收益 —— 差值就是这条因子的贡献。
 *
 * 【口径】次日开盘买 → 持 5 日收盘卖 → 扣 0.202%。与 recSettle.ts 一致。
 * 【数据】_cache/long-kline（hfq 后复权，713 只）
 * 【⚠️ 必须前后两段分开看】**先看前后段再看整体**是死规矩：
 *   只在一段成立的一律当噪声，不算发现。
 *
 * 跑法：node scripts/probe-factors.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache', 'long-kline');
const HOLD = 5;
const COST = 0.202;
const MIN_BARS = 250;
const SPLIT = '2025-05-01'; // 前段(<) 干净样本外 / 后段(>=) 已作废样本内
const MAX_CAL_GAP = 40;

/* ---------- 载入 ---------- */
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

const tmpMod = path.join(os.tmpdir(), 'ss-factors.mjs');
await build({
  stdin: {
    contents:
      "export { classifySignalTag, techScoreOf } from './src/lib/recommend';\n" +
      "export { computeTechSeries, techAt } from './src/utils/indicators';\n" +
      "export { limitDetectOf } from './src/utils/flags';\n",
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true, format: 'esm', platform: 'node', outfile: tmpMod, logLevel: 'silent'
});
const M = await import(pathToFileURL(tmpMod).href);

/* ---------- 逐信号记录每个因子的状态 ---------- */
const FACTORS = [
  ['macd金叉', (t) => t.macdCross === 'gold'],
  ['kdj金叉', (t) => t.kdjCross === 'gold'],
  ['均线多头', (t) => !!t.maAlign],
  ['站上60日线', (t) => !!t.aboveMa60],
  ['站上20日线', (t) => !!t.aboveMa20],
  ['突破新高', (t) => !!t.breakHigh],
  ['RSI40-60(中性)', (t) => Number.isFinite(t.rsi) && t.rsi >= 40 && t.rsi <= 60],
  ['RSI>80(超买)', (t) => Number.isFinite(t.rsi) && t.rsi > 80],
  ['RSI<25(超卖)', (t) => Number.isFinite(t.rsi) && t.rsi < 25],
  ['60日涨幅0~40%', (t) => Number.isFinite(t.chg60d) && t.chg60d >= 0 && t.chg60d <= 40],
  ['60日涨幅>60%', (t) => Number.isFinite(t.chg60d) && t.chg60d > 60],
  ['60日跌幅>20%', (t) => Number.isFinite(t.chg60d) && t.chg60d < -20],
  ['温和放量1~2.5', (t) => Number.isFinite(t.volumeSurge) && t.volumeSurge >= 1 && t.volumeSurge <= 2.5],
  ['巨量>4倍', (t) => Number.isFinite(t.volumeSurge) && t.volumeSurge > 4],
  ['极度缩量<0.6', (t) => Number.isFinite(t.volumeSurge) && t.volumeSurge < 0.6],
  ['当日涨停', (t, code, name, pct) => Number.isFinite(pct) && pct >= M.limitDetectOf(code, name)],
];

const trades = [];
for (const [code, bars] of series) {
  let s;
  try { s = M.computeTechSeries(bars); } catch { continue; }
  let prev = null;
  for (let i = 60; i < bars.length - (HOLD + 1); i++) {
    let tag = null;
    try { tag = M.classifySignalTag(M.techAt(s, i)); } catch { tag = null; }
    const isNew = tag !== null && tag !== prev;
    prev = tag;
    if (!isNew) continue;
    const day = bars[i].date;
    const buyBar = bars[i + 1];
    const sellBar = bars[i + 1 + HOLD];
    if (!buyBar || !sellBar || !(buyBar.open > 0)) continue;
    const gap = (Date.parse(sellBar.date) - Date.parse(buyBar.date)) / 86400000;
    if (!Number.isFinite(gap) || gap > MAX_CAL_GAP) continue;
    const pctOpen = (buyBar.open / bars[i].close - 1) * 100;
    if (buyBar.open === buyBar.high && buyBar.high === buyBar.low && pctOpen >= M.limitDetectOf(code)) continue; // 一字板买不到
    const ret = (sellBar.close / buyBar.open - 1) * 100 - COST;
    if (!Number.isFinite(ret) || Math.abs(ret) > 100) continue;
    const t = M.techAt(s, i);
    const pct = i > 0 ? (bars[i].close / bars[i - 1].close - 1) * 100 : 0;
    const st = { code, day, ret, hits: {} };
    for (const [nm, fn] of FACTORS) {
      try { st.hits[nm] = !!fn(t, code, code, pct); } catch { st.hits[nm] = false; }
    }
    trades.push(st);
  }
}
console.log('信号样本 ' + trades.length + ' 笔');

const mean = (a) => a.length ? a.reduce((x, t) => x + t.ret, 0) / a.length : NaN;
const rate = (a) => a.length ? (a.filter((t) => t.ret > 0).length / a.length) * 100 : NaN;
const f = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');

const OOS = trades.filter((t) => t.day < SPLIT);
const IN = trades.filter((t) => t.day >= SPLIT);

const L = [];
const out = (x) => { L.push(x); console.log(x); };
out('');
out('# 因子单拆：每个条件自己有没有预测力');
out('');
out('读法：**「成立 vs 不成立」的收益差** = 这条因子的净贡献。差值 >0 表示这条因子指向的票确实更好。');
out('');

out('| 因子 | 样本外:成立 | 样本外:不成立 | 差值(OOS) | 样本内:差值(IN) | 两段同向? | 判定 |');
out('|---|---|---|---|---|---|---|');
const rows = [];
for (const [nm] of FACTORS) {
  const o1 = OOS.filter((t) => t.hits[nm]);
  const o0 = OOS.filter((t) => !t.hits[nm]);
  const i1 = IN.filter((t) => t.hits[nm]);
  const i0 = IN.filter((t) => !t.hits[nm]);
  const dO = mean(o1) - mean(o0);
  const dI = mean(i1) - mean(i0);
  const same = dO > 0 === dI > 0;
  const useful = same && dO > 0 && dI > 0 && Math.min(o1.length, i1.length) >= 100;
  rows.push({ nm, dO, dI, same, useful, n: o1.length });
  out('| ' + nm + ' | ' + f(mean(o1)) + '% (' + o1.length + ') | ' + f(mean(o0)) + '% (' + o0.length + ') | ' + f(dO) + ' | ' + f(dI) + ' | ' + (same ? '是' : '否') + ' | ' + (useful ? '✅有' : '❌无') + ' |');
}
out('');

const usefulRows = rows.filter((r) => r.useful);
out('## 结论');
out('');
out('**两段同向且为正（唯一可认的落地判据）的因子：' + (usefulRows.length ? usefulRows.map((r) => r.nm).join('、') : '一个都没有') + '**');
out('');
out('样本外基准（全信号）每笔均收益：' + f(mean(OOS)) + '%');
out('');
out('> ⚠️ 限制：① 票池＝今天的存续股，跨 30 年幸存者偏差极重，正数只能比大小');
out('> ② 样本外段（<2025-05）此前已被使用过，按项目规矩**已作废**，本报告仅作回溯诊断');
out('> ③ 这是"条件成立与否"的单变量对比，未控制其他条件 → 只能当线索，不能当结论。');
out('');

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
fs.mkdirSync(path.join(ROOT, '..', 'reports'), { recursive: true });
const rp = path.join(ROOT, '..', 'reports', 'factors-' + stamp + '.md');
fs.writeFileSync(rp, L.join('\n'), 'utf8');
console.log('报告：' + rp);
