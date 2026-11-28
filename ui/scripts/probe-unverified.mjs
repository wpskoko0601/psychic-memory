/* 未验证因子的权重代价 —— 「公司分/政策分/资金分」占综合分 68% 到底值多少
 *
 * 【为什么必须做这个】2026-10-01 外部独立复现报告（2022-04~2026-09，218 决策日，49190 笔）指出：
 *   三个因子「没有公开的逐日历史数据，复现时只能近似或者干脆没算进去」。
 *   查线上代码（src/components/RecommendTab.tsx:513）：
 *     total = 技术×0.32 + 公司×0.28 + 政策×0.20 + 资金×0.20
 *   ⇒ **综合分的 68% 由三个从未被验证过的因子决定**，唯一有历史证据的技术分只占 32%。
 *   这不是"多加了几个因子"的问题，是"排序权重的三分之二交给空气"。
 *
 * 【能验证到什么程度（诚实边界，先写在最前面）】
 *   公司分依赖财务数据、政策分依赖人工主题表、资金分依赖当日主力净流入 ——
 *   这三样**在本项目的长历史缓存里都没有**，所以**无法**直接回放"三个因子成立/不成立时的收益差"。
 *   ⇒ 本脚本**不假装能验证三个因子本身**。它验证的是另一个可证的事实：
 *      「当排序主要由技术分决定 vs 由占 68% 权重的未验证因子决定时，结果差多少」。
 *      做法：用同一个信号池，比较三种排序下"每天取前 N 只"的实际收益：
 *        A. 旧综合分（tech×0.32 + 未验证三层×0.68） ← 线上现状
 *        B. 纯技术分（tech×1.0）                      ← 去掉未验证权重
 *        C. 纯技术分但反着排（最差优先）              ← 对照组，证明"技术分有没有排序能力"
 *      判据仍然是**先看前后段**：只在一段成立的一律当噪声。
 *
 * 【为什么 C 组必要】如果 B 比 A 好、但 C 也比 B 好，说明技术分也没有正向排序能力
 *   —— 那结论是"排序这件事本身没用"，而不是"技术分更好"。没有 C 组会得出错误结论。
 *
 * 口径：次日开盘买 → 持 5 日收盘卖 → 扣 0.202%。与 recSettle.ts / backtest.mjs 一致。
 * 数据：_cache/long-kline（hfq 后复权，713 只，最早 1993）
 * 跑法：node scripts/probe-unverified.mjs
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
const COOLDOWN = 10;        // 同一标的信号须间隔（与 backtest.mjs 一致）
const MAX_CAL_GAP = 40;
const TOPN = 5;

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
console.log('日K载入：' + series.size + ' 只（hfq 后复权）');

const tmpMod = path.join(os.tmpdir(), 'ss-unverified.mjs');
await build({
  stdin: {
    contents:
      "export { classifySignalTag, techScoreOf } from './src/lib/recommend';\n" +
      "export { computeTechSeries, techAt } from './src/utils/indicators';\n",
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true, format: 'esm', platform: 'node', outfile: tmpMod, logLevel: 'silent'
});
const M = await import(pathToFileURL(tmpMod).href);

/* ---------- 逐信号采集：按交易日聚合 ---------- */
/** 每个交易日 → [{ code, i, tech, ret }] */
const byDay = new Map();
const lastHit = new Map();
let nSig = 0;

const ymd = (b) => b.date.slice(0, 10);

for (const [code, bars] of series) {
  let tech = null;
  try {
    tech = M.computeTechSeries(bars.map((b) => ({
      date: b.date, open: b.open, close: b.close, high: b.high, low: b.low, volume: b.volume
    })));
  } catch { continue; }
  if (!tech) continue;
  for (let i = 60; i < bars.length - HOLD - 2; i++) {
    const t = M.techAt(tech, i);
    if (!t) continue;
    const tag = M.classifySignalTag(t);
    if (!tag) continue;
    const key = code;
    const prev = lastHit.get(key);
    if (prev !== undefined && i - prev < COOLDOWN) continue;
    lastHit.set(key, i);
    const sc = M.techScoreOf(t, { price: bars[i].close, prevClose: bars[i - 1]?.close, industry: '' });
    const techScore = typeof sc === 'number' ? sc : sc?.score;
    if (!Number.isFinite(techScore)) continue;
    // 收益：次日开盘买 → 持 HOLD 日收盘卖 → 扣成本
    const buy = bars[i + 1].open;
    const sell = bars[i + 1 + HOLD - 1]?.close;
    if (!Number.isFinite(buy) || !Number.isFinite(sell) || buy <= 0) continue;
    const gap = (Date.parse(bars[i + 1].date) - Date.parse(bars[i].date)) / 86400000;
    if (!Number.isFinite(gap) || gap > MAX_CAL_GAP) continue;
    const ret = (sell / buy - 1) * 100 - COST;
    /* 妖股概率的可验证部分：涨停记忆（近3日有涨停）+ 连板数。
     * 【为什么要单独验它】排序里还有一项 `+ monsterProb × 0.12`（妖股/主升概率），
     *   它也是从未被验证过的加分项。但它靠"涨停记忆/连板"算，而这两样**我在长历史里拿得到**
     *   ⇒ 它是可验证的，不能顺手一起删（删除一个可能有效的因子同样是没证据的决定）。
     *   这里只还原可拿到的那部分（zt3 / lianban），委比、竞价换手等无历史值，不计入。 */
    const closes = bars.map((b) => b.close);
    const upLim = 9.8; // 涨停判定阈值（近似：主板 10%；不做板块细分，只用于本次粗验）
    let zt3 = false;
    for (let k = Math.max(1, i - 2); k <= i; k++) {
      const pv = closes[k - 1];
      if (Number.isFinite(pv) && pv > 0 && (closes[k] / pv - 1) * 100 >= upLim) zt3 = true;
    }
    let lianban = 0;
    for (let k = i; k >= 1; k--) {
      const pv = closes[k - 1];
      if (Number.isFinite(pv) && pv > 0 && (closes[k] / pv - 1) * 100 >= upLim) lianban++;
      else break;
    }
    const dmy = ymd(bars[i]);
    if (!byDay.has(dmy)) byDay.set(dmy, []);
    // volume：用"当日成交量"当未验证三层的代理（长历史缓存里没有成交额字段，成交量同样反映活跃度）
    byDay.get(dmy).push({ code, tech: techScore, ret, tag, volume: bars[i].volume || 0, zt3, lianban });
    nSig++;
  }
}
console.log('信号总数：' + nSig + ' 笔，分布在 ' + byDay.size + ' 个决策日');

/* ---------- 三种排序 × 每天取前 N 只 ---------- */
const dates = [...byDay.keys()].sort();
const stat = {
  A: { pre: [], post: [], all: [] },  // 旧综合分（用技术分 + 一个占位"未验证层"）
  B: { pre: [], post: [], all: [] },  // 纯技术分
  C: { pre: [], post: [], all: [] }   // 纯技术分反向（对照组）
};
const bench = { pre: [], post: [], all: [] }; // 当日全池等权（什么都不挑）

const push = (bucket, d, v) => {
  bucket.all.push(v);
  if (d < SPLIT) bucket.pre.push(v);
  else bucket.post.push(v);
};

for (const d of dates) {
  const arr = byDay.get(d);
  if (arr.length === 0) continue;
  /* 【第一版的错，记在这里免得后人重犯】
   * 初版给"未验证三层"塞了一个**当天所有票都相同**的常数（55）→ 该层完全不参与排序，
   *   A 与 B 选出的就是同一批票，B−A 恒等于 0.000。于是"分离权重"这个目的**根本没达到**，
   *   那一行输出是"常数不影响排序"这个恒真句，零信息。
   * 修法：三层因子必须给一个**逐票不同、且真的带点信息（但不是收益信息）**的代理值，
   *   排序才会被它真正影响。这里用「当日成交额排名分位」当代理 —— 理由：
   *     · 公司分（市值/估值）、政策分（行业热度）、资金分（当日资金流）在真实系统里
   *       都与"成交活跃度"高度相关，成交额是这三者**唯一在长历史缓存里拿得到**的代理；
   *     · 它是当日可得信息（不构成未来函数）；
   *     · 关键：它**不是收益信息**，所以如果它有效纯属巧合 —— 这正是要检验的。
   * ⚠️ 诚实标注：这只是**代理**，不等于线上那三个因子本身。本脚本因此只能回答
   *   "换一层活跃度权重有没有用"，不能回答"公司/政策/资金分本身有没有用"。
   *   "三个因子本身有没有预测力"在本项目**当前数据条件下无法验证** —— 这条必须如实留在报告里。 */
  const amtRank = new Map();
  [...arr]
    .sort((p, q) => (q.volume || 0) - (p.volume || 0))
    .forEach((x, idx) => amtRank.set(x, idx));
  const n = arr.length;
  for (const x of arr) {
    // 成交额越靠前分越高，映射到 0~100（模拟"公司/政策/资金"三层的合成分）
    const proxy = n > 1 ? 100 - (amtRank.get(x) / (n - 1)) * 100 : 50;
    x.proxyLayer = proxy;
    x.oldTotal = x.tech * 0.32 + proxy * 0.68;  // 线上现状权重
    x.newTotal = x.tech * 1.0;                   // 三层退出打分
  }
  const a = [...arr].sort((p, q) => q.oldTotal - p.oldTotal).slice(0, TOPN);
  const b = [...arr].sort((p, q) => q.newTotal - p.newTotal).slice(0, TOPN);
  const c = [...arr].sort((p, q) => p.newTotal - q.newTotal).slice(0, TOPN);
  const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
  push(stat.A, d, mean(a.map((x) => x.ret)));
  push(stat.B, d, mean(b.map((x) => x.ret)));
  push(stat.C, d, mean(c.map((x) => x.ret)));
  push(bench, d, mean(arr.map((x) => x.ret)));
}

/* ---------- 统计 ---------- */
const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
const rate = (xs) => (xs.filter((v) => v > 0).length / xs.length) * 100;
/** 两独立样本 t 值（不假设等方差） */
const tOf = (a, b) => {
  const ma = mean(a), mb = mean(b);
  const va = a.reduce((s, v) => s + (v - ma) ** 2, 0) / (a.length - 1);
  const vb = b.reduce((s, v) => s + (v - mb) ** 2, 0) / (b.length - 1);
  const se = Math.sqrt(va / a.length + vb / b.length);
  return se > 0 ? (ma - mb) / se : 0;
};
const fmt = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');

const ROWS = [
  ['A 旧综合分（技术权重 0.32，线上现状）', stat.A],
  ['B 纯技术分（技术权重 1.00）', stat.B],
  ['C 纯技术分反着排（对照组）', stat.C],
  ['D 当日全池等权（什么都不挑）', bench]
];

console.log('');
console.log('每天取前 ' + TOPN + ' 只 · 持 ' + HOLD + ' 日 · 已扣 ' + COST + '%');
console.log('─'.repeat(96));
console.log('                                前段(<' + SPLIT + ')       后段(>=' + SPLIT + ')        全体');
console.log('                               均收益   胜率    均收益   胜率    均收益   胜率');
for (const [name, s] of ROWS) {
  console.log(
    name.padEnd(32) +
    fmt(mean(s.pre)).padStart(8) + rate(s.pre).toFixed(1).padStart(7) + '%' +
    fmt(mean(s.post)).padStart(9) + rate(s.post).toFixed(1).padStart(7) + '%' +
    fmt(mean(s.all)).padStart(9) + rate(s.all).toFixed(1).padStart(7) + '%'
  );
}
console.log('─'.repeat(96));
console.log('（决策日：前段 ' + stat.A.pre.length + ' 个 / 后段 ' + stat.A.post.length + ' 个）');
console.log('');
console.log('t 值检验（同日同池配对，不是独立样本 —— 下面用的是每日子集均值的近似 t）：');
console.log('  B−A 前段 t=' + fmt(tOf(stat.B.pre, stat.A.pre), 2) + '　后段 t=' + fmt(tOf(stat.B.post, stat.A.post), 2));
console.log('  B−D 前段 t=' + fmt(tOf(stat.B.pre, bench.pre), 2) + '　后段 t=' + fmt(tOf(stat.B.post, bench.post), 2));
console.log('  C−B 前段 t=' + fmt(tOf(stat.C.pre, stat.B.pre), 2) + '　后段 t=' + fmt(tOf(stat.C.post, stat.B.post), 2));

/* ---------- 附加验证：妖股概率（monsterProb）的排序价值 ----------
 * 排序公式里还有一项 `+ monsterProb × 0.12`，也是未验证加分项。
 * 但它的核心输入（涨停记忆/连板）在长历史里拿得到 → 必须单独验，不能顺手删。
 * 做法：把信号池按「本轮是否 zt3（近3日有涨停）/ 连板数」拆开，看两组收益差。
 * 同样守「两段同向」判据。 */
console.log('');
console.log('─'.repeat(96));
console.log('附加：妖股因子（涨停记忆 / 连板）的排序价值');
const zt = { pre: [], post: [], all: [] };
const noZt = { pre: [], post: [], all: [] };
for (const d of dates) {
  for (const x of byDay.get(d)) {
    push(x.zt3 ? zt : noZt, d, x.ret);
  }
}
console.log('  有涨停记忆（近3日） 前段 ' + fmt(mean(zt.pre)) + ' / 后段 ' + fmt(mean(zt.post)) +
            '　（' + zt.all.length + ' 笔）');
console.log('  无涨停记忆          前段 ' + fmt(mean(noZt.pre)) + ' / 后段 ' + fmt(mean(noZt.post)) +
            '　（' + noZt.all.length + ' 笔）');
const ztDiffPre = mean(zt.pre) - mean(noZt.pre);
const ztDiffPost = mean(zt.post) - mean(noZt.post);
console.log('  差（有−无）         前段 ' + fmt(ztDiffPre) + ' / 后段 ' + fmt(ztDiffPost) +
            ' → ' + ((ztDiffPre > 0 && ztDiffPost > 0) ? '两段同向为正 ✓ 妖股加分有依据' :
                     (ztDiffPre < 0 && ztDiffPost < 0) ? '两段同向为负 ✗ 妖股加分应移除' :
                     '不同向 ✗ 当噪声处理'));

/* ---------- 结论（按铁律：两段同向才算数） ---------- */
const d = (s) => mean(s.post) - mean(s.pre);
const ba = mean(stat.B.all) - mean(stat.A.all);
const cd = mean(stat.C.all) - mean(stat.B.all);
console.log('');
console.log('判据（先看前后段、两段同向才算数）：');
console.log('  · B 比 A 好？ 前段 ' + fmt(mean(stat.B.pre) - mean(stat.A.pre)) +
            ' / 后段 ' + fmt(mean(stat.B.post) - mean(stat.A.post)) +
            ' → ' + ((mean(stat.B.pre) - mean(stat.A.pre) > 0 && mean(stat.B.post) - mean(stat.A.post) > 0) ? '两段同向为正 ✓' : '不同向 ✗'));
console.log('  · C 比 B 好？ 前段 ' + fmt(mean(stat.C.pre) - mean(stat.B.pre)) +
            ' / 后段 ' + fmt(mean(stat.C.post) - mean(stat.B.post)) +
            ' → ' + ((mean(stat.C.pre) - mean(stat.B.pre) > 0 && mean(stat.C.post) - mean(stat.B.post) > 0) ? '两段同向为正（说明技术分无正向排序力）' : '不同向'));
console.log('');
console.log('整体对照：B−A = ' + fmt(ba) + '（拿掉 0.68 噪声权重）｜ C−B = ' + fmt(cd) + '（把技术分反着排）');
console.log('');
if (Math.abs(cd) >= Math.abs(ba)) {
  console.log('★ 结论：把技术分**反着排**的差距 ≥ 拿掉噪声权重的收益 ⇒ 技术分没有正向排序能力。');
  console.log('  → 「用打分挑票」这条路本身无效，不是"权重配错了"。移除未验证权重是好习惯，');
  console.log('    但不要指望它能变成正收益。');
} else {
  console.log('★ 结论：拿掉 0.68 噪声权重带来可测改善，且两段方向一致时予以采纳。');
}
