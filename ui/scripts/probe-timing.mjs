/* 选时实验：加一层「大盘环境过滤」能不能救回负期望？
 *
 * 背景（2026-10-01 归因结论，见 probe-nav.mjs）：
 *   策略 5456 笔、每笔 +0.023%（已扣成本）；而这些信号发生的那 5 天，市场平均只涨 +0.124%，
 *   全区间所有 5 天窗口平均 +0.368% → **选时拖累 -0.244%/笔，选股拖累 -0.101%/笔**。
 *   主因是「信号扎堆在市场偏弱的时候出现」。
 *
 * 本探针要回答的：如果只在「大盘/个股自身处于上升状态」时才接受信号，每笔收益能否转正？
 *
 * ⚠️ 诚实线（写在最前面，防止自己骗自己）：
 *   在同一个样本上试多个过滤条件 = 多重比较，**总能挑出一个好看的数字**。所以本脚本做时间切分：
 *     · 前段（前半段交易日）用来**探索**：看哪类过滤方向有效
 *     · 后段（后半段交易日）用来**确认**：前段挑出的条件在后段是否还成立
 *   只有**两段同向且都为正**的条件，才允许写进策略。后段不成立的一律只当噪声。
 *
 * 口径全部与 backtest.mjs / recSettle.ts 对齐：次日开盘买、持 5 个交易日收盘卖、扣 0.202%。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache', 'bt-kline');
const HOLD = 5;
const COST = 0.202;
const COOLDOWN = 10;

/* ---------- 1) 载入日K ---------- */
const series = new Map();
for (const f of fs.readdirSync(CACHE).filter((x) => x.endsWith('.json'))) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
    const bars = j.bars || [];
    if (bars.length >= 120) series.set(f.replace(/\.json$/, ''), bars);
  } catch {
    /* 单只坏了跳过 */
  }
}
const N = series.size;
console.log('日K载入：' + N + ' 只');

/* ---------- 2) 共同交易日 ---------- */
const dateCount = new Map();
for (const [, bars] of series) for (const b of bars) dateCount.set(b.date, (dateCount.get(b.date) || 0) + 1);
const dates = [...dateCount.entries()]
  .filter(([, c]) => c >= N * 0.95)
  .map(([d]) => d)
  .sort();
const d0 = dates[0];
const d1 = dates[dates.length - 1];
const mid = dates[Math.floor(dates.length / 2)];
console.log('共同区间：' + d0 + ' ~ ' + d1 + '（' + dates.length + ' 个交易日，切分点 ' + mid + '）');

/* ---------- 3) 上证指数日K + 环境指标 ---------- */
const tx = 'sh000001';
let idxRows = [];
try {
  const url = 'https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=' + tx + ',day,,,800,';
  const txt = await fetch(url, { signal: AbortSignal.timeout(20000) }).then((r) => r.text());
  const arr = JSON.parse(txt)?.data?.[tx]?.day ?? [];
  idxRows = arr.map((r) => ({ date: String(r[0]), close: +r[2] }));
} catch (e) {
  console.log('指数取数失败：' + String(e).slice(0, 100));
}
if (idxRows.length === 0) {
  console.log('没有指数数据，无法做选时实验。');
  process.exit(2);
}
const idxByDate = new Map();
for (let i = 0; i < idxRows.length; i++) {
  const c = idxRows[i].close;
  const ma = (n) => {
    if (i - n + 1 < 0) return NaN;
    let s = 0;
    for (let k = i - n + 1; k <= i; k++) s += idxRows[k].close;
    return s / n;
  };
  const ma20 = ma(20);
  const ma60 = ma(60);
  const ma20Prev = i - 5 >= 19 ? (() => {
    let s = 0;
    for (let k = i - 5 - 19; k <= i - 5; k++) s += idxRows[k].close;
    return s / 20;
  })() : NaN;
  const chg5 = i >= 5 ? (c / idxRows[i - 5].close - 1) * 100 : NaN;
  let hi20 = -Infinity;
  for (let k = Math.max(0, i - 19); k <= i; k++) hi20 = Math.max(hi20, idxRows[k].close);
  const dd20 = (c / hi20 - 1) * 100; // 距 20 日最高回撤（0 = 正在新高）
  idxByDate.set(idxRows[i].date, { close: c, ma20, ma60, ma20Prev, chg5, dd20 });
}
console.log('指数载入：' + idxRows.length + ' 根（' + idxRows[0].date + ' ~ ' + idxRows[idxRows.length - 1].date + '）');

/* ---------- 4) 打包真实信号函数 ---------- */
const tmpMod = path.join(os.tmpdir(), 'ss-timing-probe.mjs');
await build({
  stdin: {
    contents:
      "export { classifySignalTag, techScoreOf, positionScoreOf } from './src/lib/recommend';\n" +
      "export { computeTechSeries, techAt } from './src/utils/indicators';\n" +
      "export { limitDetectOf } from './src/utils/flags';\n",
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: tmpMod,
  logLevel: 'silent'
});
const M = await import(pathToFileURL(tmpMod).href);

/* ---------- 5) 生成信号（口径与 probe-nav.mjs 完全一致） ---------- */
const trades = [];
let missed = 0;
for (const [code, bars] of series) {
  let s;
  try {
    s = M.computeTechSeries(bars);
  } catch {
    continue;
  }
  let prev = null;
  let lastHit = -Infinity;
  for (let i = 60; i < bars.length - (HOLD + 1); i++) {
    let tag = null;
    try {
      tag = M.classifySignalTag(M.techAt(s, i));
    } catch {
      tag = null;
    }
    const isNew = tag !== null && tag !== prev;
    prev = tag;
    if (!isNew) continue;
    if (i - lastHit < COOLDOWN) continue;
    lastHit = i;
    const day = bars[i].date;
    if (day < d0) continue;
    const buyBar = bars[i + 1];
    const sellBar = bars[i + 1 + HOLD];
    if (!buyBar || !sellBar || !(buyBar.open > 0)) continue;
    const pct = (buyBar.open / bars[i].close - 1) * 100;
    if (buyBar.open === buyBar.high && buyBar.high === buyBar.low && pct >= M.limitDetectOf(code)) {
      missed++;
      continue;
    }
    const gross = (sellBar.close / buyBar.open - 1) * 100;
    const close = bars[i].close;
    const ma = (n) => {
      if (i - n + 1 < 0) return NaN;
      let sum = 0;
      for (let k = i - n + 1; k <= i; k++) sum += bars[k].close;
      return sum / n;
    };
    const env = idxByDate.get(day) ?? null;
    // 「挑」的价值：用产品里**唯一不含未来数据**的那部分打分（技术分 + 位置分）给信号排序。
    // 口径 = 产品总分的技术侧近似：tech*0.36 + position*0.35（公司/政策/资金三层要当前值，
    // 拿不到历史值、硬套会引入前视偏差，故不参与本轮检验 —— 这是近似，不是产品原分）。
    let score = NaN;
    let techS = NaN;
    let posS = NaN;
    try {
      techS = M.techScoreOf(M.techAt(s, i), { code, price: close, pct: i > 0 ? (close / bars[i - 1].close - 1) * 100 : 0 });
      posS = M.positionScoreOf(bars.slice(0, i + 1), close);
      score = (Number.isFinite(techS) ? techS * 0.36 : 0) + (Number.isFinite(posS) ? posS * 0.35 : 0);
    } catch {
      score = NaN;
    }
    trades.push({
      code,
      day,
      buyDate: buyBar.date,
      gross,
      ret: gross - COST,
      env,
      px: close,
      pxMa20: ma(20),
      pxMa60: ma(60),
      score,
      techScore: techS,
      posScore: posS
    });
  }
}
console.log('信号：' + trades.length + ' 笔（漏单 ' + missed + '）');

/* ---------- 6) 每个起始日「闭眼持有 5 天」的等权市场收益 ---------- */
const pxAll = new Map();
for (const [code, bars] of series) {
  const m = new Map();
  for (const b of bars) m.set(b.date, b.close);
  pxAll.set(code, m);
}
const marketR = new Map();
for (let k = 0; k + HOLD < dates.length; k++) {
  const a = dates[k];
  const b = dates[k + HOLD];
  let sum = 0;
  let n = 0;
  for (const [, m] of pxAll) {
    const p0 = m.get(a);
    const p1 = m.get(b);
    if (p0 > 0 && p1 > 0) {
      sum += p1 / p0 - 1;
      n++;
    }
  }
  if (n > 0) marketR.set(a, (sum / n) * 100);
}
const aAllWin = [...marketR.values()].reduce((a, b) => a + b, 0) / marketR.size;
console.log('全区间「闭眼持有 5 个交易日」的市场平均：' + aAllWin.toFixed(3) + '%');

/* ---------- 7) 过滤条件 ---------- */
const FILTERS = [
  { key: 'none', name: '现状（不过滤）', fn: () => true },
  { key: 'idx_ma20', name: '大盘：上证在 20 日线上方', fn: (t) => t.env && t.env.close > t.env.ma20 },
  { key: 'idx_ma60', name: '大盘：上证在 60 日线上方', fn: (t) => t.env && t.env.close > t.env.ma60 },
  { key: 'idx_ma20_up', name: '大盘：上证 20 日线在 60 日线上方', fn: (t) => t.env && t.env.ma20 > t.env.ma60 },
  { key: 'idx_chg5', name: '大盘：上证近 5 日上涨', fn: (t) => t.env && t.env.chg5 > 0 },
  { key: 'idx_near_high', name: '大盘：上证距 20 日高点回撤 < 3%', fn: (t) => t.env && t.env.dd20 > -3 },
  { key: 'px_ma20', name: '个股：股价在自身 20 日线上方', fn: (t) => t.px > t.pxMa20 },
  { key: 'px_ma60', name: '个股：股价在自身 60 日线上方', fn: (t) => t.px > t.pxMa60 },
  {
    key: 'both_ma20',
    name: '大盘在 20 日线上 且 个股在自身 20 日线上',
    fn: (t) => t.env && t.env.close > t.env.ma20 && t.px > t.pxMa20
  }
];

const stat = (list) => {
  if (list.length === 0) return null;
  const avg = list.reduce((a, t) => a + t.ret, 0) / list.length;
  const win = (list.filter((t) => t.ret > 0).length / list.length) * 100;
  const wins = list.filter((t) => marketR.has(t.day)).map((t) => marketR.get(t.day));
  const sameWin = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : NaN;
  return { n: list.length, avg, win, sameWin, timing: sameWin - aAllWin };
};
const fmt = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');

const front = trades.filter((t) => t.day < mid);
const back = trades.filter((t) => t.day >= mid);

console.log('\n=== 探索段（' + d0 + ' ~ ' + mid + '，' + front.length + ' 笔）===');
console.log('条件'.padEnd(34) + '笔数'.padStart(6) + '每笔%'.padStart(9) + '胜率%'.padStart(8) + '窗口市场%'.padStart(11));
const frontRows = [];
for (const f of FILTERS) {
  const s = stat(front.filter(f.fn));
  frontRows.push({ f, s });
  if (!s) {
    console.log(f.name.padEnd(34) + '0'.padStart(6) + '（无样本）');
    continue;
  }
  console.log(
    f.name.padEnd(34) + String(s.n).padStart(6) + fmt(s.avg).padStart(9) + s.win.toFixed(1).padStart(8) + fmt(s.sameWin).padStart(11)
  );
}

console.log('\n=== 确认段（' + mid + ' ~ ' + d1 + '，' + back.length + ' 笔）===');
console.log('条件'.padEnd(34) + '笔数'.padStart(6) + '每笔%'.padStart(9) + '胜率%'.padStart(8) + '窗口市场%'.padStart(11));
for (const f of FILTERS) {
  const s = stat(back.filter(f.fn));
  if (!s) {
    console.log(f.name.padEnd(34) + '0'.padStart(6) + '（无样本）');
    continue;
  }
  console.log(
    f.name.padEnd(34) + String(s.n).padStart(6) + fmt(s.avg).padStart(9) + s.win.toFixed(1).padStart(8) + fmt(s.sameWin).padStart(11)
  );
}

/* ---------- 8) 两段同向且都为正 → 才算「救得回来」 ---------- */
console.log('\n=== 结论：哪些条件在两段里都为正 ===');
let rescued = [];
for (const f of FILTERS) {
  if (f.key === 'none') continue;
  const a = stat(front.filter(f.fn));
  const b = stat(back.filter(f.fn));
  const keep = a && b && a.n >= 100 && b.n >= 100 && a.avg > 0 && b.avg > 0;
  if (keep) rescued.push({ key: f.key, name: f.name, a, b });
}
if (rescued.length === 0) {
  console.log('没有任何条件能在前段与后段同时把每笔收益做正 —— 说明「换个过滤条件」救不回来。');
} else {
  for (const r of rescued) {
    console.log(
      '✔ ' + r.name + '：前段 ' + fmt(r.a.avg) + '%（' + r.a.n + ' 笔）｜后段 ' + fmt(r.b.avg) + '%（' + r.b.n + ' 笔）'
    );
  }
}

/* ---------- 8.5) 「挑」到底有没有价值：每天只买分数最高的前 N 只 ----------
   产品每天不是把所有信号都推出去，而是按综合分挑 2~5 只。所以真正该问的是：
   **「按分挑前 N 只」跟「当天有信号就全买」比，是更好还是更差？**
   若前者不显著更好，说明"挑"这一步没有创造价值（那工具推的票就没有额外意义）。 */
const byDay = new Map();
for (const t of trades) {
  if (!Number.isFinite(t.score)) continue;
  if (!byDay.has(t.day)) byDay.set(t.day, []);
  byDay.get(t.day).push(t);
}
const daySizes = [...byDay.values()].map((a) => a.length).sort((a, b) => a - b);
const medianDay = daySizes.length ? daySizes[Math.floor(daySizes.length / 2)] : 0;
const pickTop = (list, n) => [...list].sort((a, b) => b.score - a.score).slice(0, n);
const pickBottom = (list, n) => [...list].sort((a, b) => a.score - b.score).slice(0, n);

const pickStat = (n, lo, hi, dir = 'top') => {
  const picked = [];
  const all = [];
  for (const [day, list] of byDay) {
    if (lo && day < lo) continue;
    if (hi && day >= hi) continue;
    picked.push(...(dir === 'top' ? pickTop(list, n) : pickBottom(list, n)));
    all.push(...list);
  }
  return { picked: stat(picked), all: stat(all), sameWin: stat(picked)?.sameWin };
};

console.log('\n=== 「挑前 N 只」vs「当天有信号就全买」（每天信号数中位数 ' + medianDay + '）===');
console.log('取法'.padEnd(22) + '笔数'.padStart(6) + '每笔%'.padStart(9) + '胜率%'.padStart(8) + '（对照：全买每笔%）');
const pickRows = [];
for (const n of [1, 2, 3, 5, 10]) {
  const { picked, all } = pickStat(n, null, null);
  pickRows.push({ n, picked, all });
  if (!picked) continue;
  console.log(
    ('前 ' + n + ' 只').padEnd(22) +
      String(picked.n).padStart(6) +
      fmt(picked.avg).padStart(9) +
      picked.win.toFixed(1).padStart(8) +
      '   (全买 ' + fmt(all.avg) + '%)'
  );
}

console.log('\n=== 反向检验：如果买分数最低的 N 只呢？（判direction）===');
for (const n of [1, 3, 5, 10]) {
  const bot = pickStat(n, null, null, 'bottom');
  if (!bot.picked) continue;
  const bf = pickStat(n, null, mid, 'bottom');
  const bb = pickStat(n, mid, null, 'bottom');
  console.log(
    ('最低 ' + n + ' 只').padEnd(12) +
      '整体 ' + fmt(bot.picked.avg) + '%（' + bot.picked.n + ' 笔）' +
      '   前段 ' + (bf.picked ? fmt(bf.picked.avg) + '%' : '--') +
      '   后段 ' + (bb.picked ? fmt(bb.picked.avg) + '%' : '--')
  );
}

console.log('\n=== 同一件事，前后段分开看（防过拟合）===');
for (const n of [1, 2, 3, 5]) {
  const f = pickStat(n, null, mid);
  const b = pickStat(n, mid, null);
  console.log(
    ('前 ' + n + ' 只').padEnd(10) +
      '前段 ' + (f.picked ? fmt(f.picked.avg) + '%（' + f.picked.n + ' 笔，全买 ' + fmt(f.all.avg) + '%）' : '--') +
      '   ｜  后段 ' + (b.picked ? fmt(b.picked.avg) + '%（' + b.picked.n + ' 笔，全买 ' + fmt(b.all.avg) + '%）' : '--')
  );
}

/* ---------- 8.6) 因子体检：哪个因子方向反了 ----------
   上面看到「按分挑前 N 只」比全买更差。到底是"技术分"还是"位置分"把方向带反了？
   逐个因子做分档，看每档的 5 日平均收益 —— 若某因子分越高收益越低，它就是**反向因子**。 */
const bucket = (list, keyFn, labels) => {
  const map = new Map(labels.map((l) => [l, []]));
  for (const t of list) {
    const k = keyFn(t);
    if (k == null) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(t);
  }
  return [...map.entries()].filter(([, a]) => a.length >= 50).map(([k, a]) => ({ k, ...stat(a) }));
};

const posOf = (t) => t.posScore;
const techOf = (t) => t.techScore;
const showBuckets = (title, keyFn, keys, list) => {
  console.log('— ' + title + ' —');
  const rows = bucket(list, keyFn, keys);
  for (const b of rows) {
    const f = bucket(front.filter((t) => keyFn(t) === b.k), keyFn, keys)[0];
    const bk = bucket(back.filter((t) => keyFn(t) === b.k), keyFn, keys)[0];
    console.log(
      '  ' + b.k.padStart(4) + '：' + String(b.n).padStart(5) + ' 笔　每笔 ' + fmt(b.avg) + '%　胜率 ' + b.win.toFixed(1) + '%' +
        '　｜前段 ' + (f ? fmt(f.avg) + '%(' + f.n + ')' : '--') +
        '　后段 ' + (bk ? fmt(bk.avg) + '%(' + bk.n + ')' : '--')
    );
  }
};
console.log('\n=== 因子体检（5 日平均收益，已扣成本；分档须前后段同向才算数）===');
showBuckets('位置分（90=20~40%分位 / 70=40~60% / 60=超跌 / 40=60~80% / 15=高位）', (t) => (Number.isFinite(posOf(t)) ? String(Math.round(posOf(t))) : null), ['15', '40', '60', '70', '90'], trades);
const techKeys = [];
for (let v = 0; v <= 90; v += 10) techKeys.push(String(v) + '-');
showBuckets('技术分（10 分一档）', (t) => (Number.isFinite(techOf(t)) ? String(Math.floor(techOf(t) / 10) * 10) + '-' : null), techKeys, trades);

/* ---------- 8.7) 把「技术分上下限」当成一条候选规则来验 ----------
   体检显示技术分是倒 U：<60 与 ≥90 都亏、60~89 赚。那么把信号限制在甜区里，
   整体收益能不能转正？同样分前后段 —— 只有两段都为正才允许写进策略。 */
const RULES = [
  { key: 'base', name: '现状（技术分不限）', fn: () => true },
  { key: 't60', name: '技术分 ≥60', fn: (t) => t.techScore >= 60 },
  { key: 't60u90', name: '技术分 60 ~ 89（掐掉极高）', fn: (t) => t.techScore >= 60 && t.techScore < 90 },
  { key: 't60u85', name: '技术分 60 ~ 84', fn: (t) => t.techScore >= 60 && t.techScore < 85 },
  { key: 't50u90', name: '技术分 50 ~ 89', fn: (t) => t.techScore >= 50 && t.techScore < 90 }
];
console.log('\n=== 候选规则：技术分上下限（扣成本后每笔平均）===');
console.log('规则'.padEnd(30) + '整体'.padStart(22) + '前段'.padStart(20) + '后段'.padStart(20));
const ruleRows = [];
for (const r of RULES) {
  const o = stat(trades.filter(r.fn));
  const f = stat(front.filter(r.fn));
  const b = stat(back.filter(r.fn));
  ruleRows.push({ r, o, f, b });
  const cell = (s) => (s ? fmt(s.avg) + '% (' + s.n + ')' : '--');
  console.log(
    r.name.padEnd(30) + cell(o).padStart(22) + cell(f).padStart(20) + cell(b).padStart(20) +
      (f && b && f.avg > 0 && b.avg > 0 ? '  ✔两段为正' : '')
  );
}

/* ---------- 8.55) 位置分该不该留在综合分里 ----------
   位置分只有 5 个离散值（90/70/60/40/15），体检显示无区分度（五档后段全为负）。
   但它在产品综合分里拿的是**写死的 0.35 权重**，与技术分（0.32~0.40）几乎等量 →
   一个没有区分度的因子握着近 1/3 的排序话语权，疑似把排序带偏。
   用同一批信号对比几种权重方案下「每天挑前 N 只」的成绩（前后段切开）。 */
const SCHEMES = [
  { key: 'current', name: '现行：技术×0.36 + 位置×0.35', w: (t) => t.score },
  { key: 'pos20', name: '位置分降权到 ×0.20', w: (t) => (Number.isFinite(t.techScore) ? t.techScore * 0.36 : 0) + (Number.isFinite(t.posScore) ? t.posScore * 0.2 : 0) },
  { key: 'pos10', name: '位置分降权到 ×0.10', w: (t) => (Number.isFinite(t.techScore) ? t.techScore * 0.36 : 0) + (Number.isFinite(t.posScore) ? t.posScore * 0.1 : 0) },
  { key: 'noPos', name: '位置分归零（只看技术分）', w: (t) => (Number.isFinite(t.techScore) ? t.techScore * 0.36 : 0) },
  { key: 'onlyPos', name: '只看位置分（对照）', w: (t) => (Number.isFinite(t.posScore) ? t.posScore * 0.35 : 0) }
];
const pickWith = (wFn, n, lo, hi) => {
  const picked = [];
  const all = [];
  for (const [day, list] of byDay) {
    if (lo && day < lo) continue;
    if (hi && day >= hi) continue;
    const scored = list.map((t) => ({ t, v: wFn(t) })).filter((x) => Number.isFinite(x.v));
    scored.sort((a, b) => b.v - a.v);
    picked.push(...scored.slice(0, n).map((x) => x.t));
    all.push(...list);
  }
  return { picked: stat(picked), all: stat(all) };
};
console.log('\n=== 位置分权重对比（同一批信号，每天挑前 N 只，扣成本后每笔）===');
console.log('方案'.padEnd(32) + '取法'.padStart(9) + '整体'.padStart(21) + '前段'.padStart(21) + '后段'.padStart(21));
const schemeRows = [];
for (const sc of SCHEMES) {
  for (const n of [1, 3, 5]) {
    const o = pickWith(sc.w, n, null, null);
    const f = pickWith(sc.w, n, null, mid);
    const b = pickWith(sc.w, n, mid, null);
    schemeRows.push({ sc, n, o, f, b });
    const cell = (s) => (s && s.n ? fmt(s.avg) + '% (' + s.n + ')' : '--');
    console.log((n === 1 ? sc.name : '').padEnd(32) + ('前' + n + '只').padStart(9) + cell(o.picked).padStart(21) + cell(f.picked).padStart(21) + cell(b.picked).padStart(21));
  }
  console.log('');
}

/* ---------- 8.65) 甜区之内，「按分挑」还有没有价值 ----------
   线上已过滤到技术分 60~89（唯一两段同向为正的规则）。那么在甜区**内部**，
   「按分挑前 N 只」比「甜区里全买」更好吗？@如果挑也不比全买好，说明排序那一步没有增量信息。
   顺带回答：位置分在甜区里还起不起作用。 */
const sweet = trades.filter((t) => Number.isFinite(t.techScore) && t.techScore >= 60 && t.techScore < 90);
const sweetByDay = new Map();
for (const t of sweet) {
  if (!Number.isFinite(t.score)) continue;
  if (!sweetByDay.has(t.day)) sweetByDay.set(t.day, []);
  sweetByDay.get(t.day).push(t);
}
const pickIn = (src, wFn, n, lo, hi) => {
  const picked = [];
  const all = [];
  for (const [day, list] of src) {
    if (lo && day < lo) continue;
    if (hi && day >= hi) continue;
    all.push(...list);
    if (n <= 0) continue;
    const scored = list.map((t) => ({ t, v: wFn(t) })).filter((x) => Number.isFinite(x.v));
    scored.sort((a, b) => b.v - a.v);
    picked.push(...scored.slice(0, n).map((x) => x.t));
  }
  return { picked: n <= 0 ? stat(all) : stat(picked), all: stat(all) };
};
console.log('\n=== 甜区（技术分 60~89）之内：「按分挑」vs「全买」 ===');
console.log('排序依据'.padEnd(26) + '取法'.padStart(9) + '整体'.padStart(21) + '前段'.padStart(21) + '后段'.padStart(21));
const sweetRows = [];
for (const w of [
  { name: '全买（不挑，基准）', key: 'all', fn: null },
  { name: '现行分（技术+位置）', key: 'cur', fn: (t) => t.score },
  { name: '只看技术分', key: 'tech', fn: (t) => (Number.isFinite(t.techScore) ? t.techScore : NaN) },
  { name: '只看位置分', key: 'pos', fn: (t) => (Number.isFinite(t.posScore) ? t.posScore : NaN) }
]) {
  for (const n of [0, 1, 3, 5]) {
    if (w.key !== 'all' && n === 0) continue;
    if (w.key === 'all' && n !== 0) continue;
    const o = pickIn(sweetByDay, w.fn, n, null, null);
    const f = pickIn(sweetByDay, w.fn, n, null, mid);
    const b = pickIn(sweetByDay, w.fn, n, mid, null);
    sweetRows.push({ w, n, o, f, b });
    const cell = (s) => (s && s.n ? fmt(s.avg) + '% (' + s.n + ')' : '--');
    console.log(
      (n <= 1 ? w.name : '').padEnd(26) +
        (n <= 0 ? '全买' : '前' + n + '只').padStart(9) +
        cell(o.picked).padStart(21) + cell(f.picked).padStart(21) + cell(b.picked).padStart(21)
    );
  }
  console.log('');
}

/* ---------- 8.7) 甜区每天到底有几只：决定「不截断」会不会刷屏 ----------
   上一段证明了「按分挑前 N 只」不如全买。但产品总得决定每天列几只 —— 若某天有 40 只符合条件，
   用户不可能都买。所以要看清：① 每天只数的真实分布（长尾多长）② 设一个「宽松上限」相比不截断损失多少。 */
const sweetSizes = [...sweetByDay.values()].map((a) => a.length).sort((a, b) => a - b);
const qs = (p) => (sweetSizes.length ? sweetSizes[Math.min(sweetSizes.length - 1, Math.floor((sweetSizes.length - 1) * p))] : 0);
const sumS = sweetSizes.reduce((a, b) => a + b, 0);
const SZ_BUCKETS = [
  { label: '1~3 只', lo: 1, hi: 3 },
  { label: '4~5 只', lo: 4, hi: 5 },
  { label: '6~10 只', lo: 6, hi: 10 },
  { label: '11~20 只', lo: 11, hi: 20 },
  { label: '21~50 只', lo: 21, hi: 50 },
  { label: '>50 只', lo: 51, hi: Infinity }
];
console.log('\n=== 甜区每天的信号只数分布（决定「不截断」会不会刷屏）===');
console.log('有信号的日子 ' + sweetSizes.length + ' 天 / 样本共 ' + dates.length + ' 个交易日');
console.log(
  '每天只数：均值 ' + (sumS / sweetSizes.length).toFixed(1) +
    '　中位数 ' + qs(0.5) + '　P75 ' + qs(0.75) + '　P90 ' + qs(0.9) +
    '　P95 ' + qs(0.95) + '　P99 ' + qs(0.99) + '　最多 ' + (sweetSizes[sweetSizes.length - 1] || 0)
);
for (const b of SZ_BUCKETS) {
  const c = sweetSizes.filter((s) => s >= b.lo && s <= b.hi).length;
  console.log('  ' + b.label.padEnd(10) + String(c).padStart(4) + ' 天　' + ((c / sweetSizes.length) * 100).toFixed(1) + '%');
}

console.log('\n=== 设一个宽松上限（超过就按分取前 N 只）会损失多少 ===');
console.log('上限'.padEnd(12) + '笔数'.padStart(7) + '每笔%'.padStart(10) + '胜率%'.padStart(9) + '　被砍掉的信号数');
const capRows = [];
for (const cap of [5, 8, 10, 15, 20, 30, 0]) {
  const picked = [];
  let cut = 0;
  let cutDays = 0;
  for (const [, list] of sweetByDay) {
    const scored = list.map((t) => ({ t, v: t.score })).filter((x) => Number.isFinite(x.v));
    scored.sort((a, b2) => b2.v - a.v);
    if (cap > 0 && scored.length > cap) {
      cut += scored.length - cap;
      cutDays++;
    }
    picked.push(...(cap > 0 ? scored.slice(0, cap) : scored).map((x) => x.t));
  }
  const s = stat(picked);
  capRows.push({ cap, s, cut, cutDays });
  console.log(
    (cap > 0 ? '最多 ' + cap + ' 只' : '不截断').padEnd(12) +
      String(s.n).padStart(7) + fmt(s.avg).padStart(10) + s.win.toFixed(1).padStart(9) +
      '　砍 ' + cut + ' 笔（' + cutDays + ' 天受影响）'
  );
}

/* ---------- 9) 写成报告 ---------- */
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = '' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
const line = (f, s) =>
  '| ' + f.name + ' | ' + (s ? s.n : 0) + ' | ' + (s ? fmt(s.avg) + '%' : '--') + ' | ' + (s ? s.win.toFixed(1) + '%' : '--') + ' | ' + (s ? fmt(s.sameWin) + '%' : '--') + ' |';
const md = [
  '# 选时实验：大盘环境过滤能不能救回负期望',
  '',
  '生成时间：' + now.toLocaleString('zh-CN') + '　样本：' + N + ' 只（' + d0 + ' ~ ' + d1 + '，' + dates.length + ' 个交易日）',
  '',
  '## 起点（现状）',
  '',
  '- 信号 **' + trades.length + '** 笔（漏单 ' + missed + '），口径：次日开盘买 → 持 ' + HOLD + ' 个交易日收盘卖 → 扣 ' + COST + '%',
  '- 全区间「闭眼持有 5 个交易日」的市场平均：**' + fmt(aAllWin) + '%**',
  '',
  '## 探索段（' + d0 + ' ~ ' + mid + '）',
  '',
  '| 条件 | 笔数 | 每笔平均 | 胜率 | 所在窗口市场平均 |',
  '|---|---|---|---|---|',
  ...frontRows.map(({ f, s }) => line(f, s)),
  '',
  '## 确认段（' + mid + ' ~ ' + d1 + '）',
  '',
  '| 条件 | 笔数 | 每笔平均 | 胜率 | 所在窗口市场平均 |',
  '|---|---|---|---|---|',
  ...FILTERS.map((f) => line(f, stat(back.filter(f.fn)))),
  '',
  '## 「挑前 N 只」vs「有信号就全买」',
  '',
  '每天信号数中位数：**' + medianDay + '**（口径：技术分×0.36 + 位置分×0.35，产品总分里唯一不含未来数据的那部分）',
  '',
  '| 取法 | 笔数 | 每笔平均 | 胜率 | 全部信号（对照） |',
  '|---|---|---|---|---|',
  ...pickRows.map(
    (r) =>
      '| 前 ' + r.n + ' 只 | ' + (r.picked ? r.picked.n : 0) + ' | ' + (r.picked ? fmt(r.picked.avg) + '%' : '--') +
      ' | ' + (r.picked ? r.picked.win.toFixed(1) + '%' : '--') + ' | ' + (r.all ? fmt(r.all.avg) + '%' : '--') + ' |'
  ),
  ...['1', '3', '5', '10'].map((ns) => {
    const n = Number(ns);
    const b = pickStat(n, null, null, 'bottom');
    return '| 最低 ' + n + ' 只（反向） | ' + (b.picked ? b.picked.n : 0) + ' | ' + (b.picked ? fmt(b.picked.avg) + '%' : '--') + ' | ' + (b.picked ? b.picked.win.toFixed(1) + '%' : '--') + ' | ' + (b.all ? fmt(b.all.avg) + '%' : '--') + ' |';
  }),
  '',
  '## 位置分权重对比（每天挑前 N 只）',
  '',
  '位置分只有 5 个离散值、体检显示无区分度，但在产品综合分里拿的是写死的 0.35 权重（与技术分几乎等量）。',
  '',
  '| 方案 | 取法 | 笔数 | 每笔平均 | 胜率 | 前段 | 后段 |',
  '|---|---|---|---|---|---|---|',
  ...schemeRows.map((r) => {
    const c = (s) => (s && s.n ? fmt(s.avg) + '%' : '--');
    return '| ' + r.sc.name + ' | 前 ' + r.n + ' 只 | ' + (r.o.picked ? r.o.picked.n : 0) + ' | ' + c(r.o.picked) + ' | ' + (r.o.picked ? r.o.picked.win.toFixed(1) + '%' : '--') + ' | ' + c(r.f.picked) + ' | ' + c(r.b.picked) + ' |';
  }),
  '',
  '## 甜区（技术分 60~89）之内：「按分挑」vs「全买」',
  '',
  '线上已过滤到甜区。那么在甜区**内部**再按分挑前 N 只，比甜区里全买更好吗？',
  '',
  '| 排序依据 | 取法 | 笔数 | 每笔平均 | 胜率 | 前段 | 后段 |',
  '|---|---|---|---|---|---|---|',
  ...sweetRows.map((r) => {
    const c = (s) => (s && s.n ? fmt(s.avg) + '%' : '--');
    return '| ' + r.w.name + ' | ' + (r.n <= 0 ? '全买' : '前 ' + r.n + ' 只') + ' | ' + (r.o.picked ? r.o.picked.n : 0) + ' | ' + c(r.o.picked) + ' | ' + (r.o.picked ? r.o.picked.win.toFixed(1) + '%' : '--') + ' | ' + c(r.f.picked) + ' | ' + c(r.b.picked) + ' |';
  }),
  '',
  '## 甜区每天的信号只数分布（决定「不截断」会不会刷屏）',
  '',
  '有信号的日子 **' + sweetSizes.length + '** 天 / 样本共 ' + dates.length + ' 个交易日；每天只数：均值 **' +
    (sumS / sweetSizes.length).toFixed(1) + '**、中位数 **' + qs(0.5) + '**、P90 **' + qs(0.9) +
    '**、P95 **' + qs(0.95) + '**、最多 **' + (sweetSizes[sweetSizes.length - 1] || 0) + '**。',
  '',
  '| 每天只数 | 天数 | 占比 |',
  '|---|---|---|',
  ...SZ_BUCKETS.map((b) => {
    const c = sweetSizes.filter((s) => s >= b.lo && s <= b.hi).length;
    return '| ' + b.label + ' | ' + c + ' | ' + ((c / sweetSizes.length) * 100).toFixed(1) + '% |';
  }),
  '',
  '## 设「宽松上限」相比不截断损失多少（甜区内，超过上限按分取前 N）',
  '',
  '| 每天上限 | 笔数 | 每笔平均 | 胜率 | 被砍掉的信号 |',
  '|---|---|---|---|---|',
  ...capRows.map(
    (r) =>
      '| ' + (r.cap > 0 ? '最多 ' + r.cap + ' 只' : '不截断') + ' | ' + r.s.n + ' | ' + fmt(r.s.avg) +
      '% | ' + r.s.win.toFixed(1) + '% | ' + r.cut + ' 笔（' + r.cutDays + ' 天受影响） |'
  ),
  '',
  '## 结论',
  '',
  rescued.length === 0
    ? '**没有任何过滤条件能在两段里同时把每笔收益做正** → 「换过滤条件」救不回来，不能拿它当解药。'
    : rescued.map((r) => '✔ ' + r.name + '：前段 ' + fmt(r.a.avg) + '%（' + r.a.n + ' 笔）｜后段 ' + fmt(r.b.avg) + '%（' + r.b.n + ' 笔）').join('\n'),
  '',
  '## 诚实交代',
  '',
  '- 票池是**今天还存续的股票**，已退市的没算进去 → 真实成绩只会更差，不会更好。',
  '- 只回放**技术面**，不等于线上推荐的完整成绩（基本面/资金/行业那几层拿不到历史值）。',
  '- 在同一份样本上试了 ' + (FILTERS.length - 1) + ' 个过滤条件，**多重比较必然能挑出好看的数字** —— 所以做了前后段切分，后段不成立的一律当噪声。',
  ''
].join('\n');
const outDir = path.join(ROOT, '..', 'reports');
fs.writeFileSync(path.join(outDir, 'timing-' + stamp + '.md'), md, 'utf8');
console.log('\n报告：reports/timing-' + stamp + '.md');
