/* 样本外检验：在**从未使用过的历史**上复查现行策略规则。
 *
 * 【为什么必须做】
 *   2026-10-01 的落地清单第①②④条：「回测要能指定区间」「默认禁止全样本」「测试段用一次即作废」。
 *   我们此前所有结论（技术分甜区 60~89、位置分权重该不该留、展示要不要截断、排序方向）
 *   都是在 2025-05~2026-09 这 1.3 年上反复试出来的 —— 后段被用了 ≥5 次，**按样本外标准已作废**。
 *   本脚本把两段严格分开：
 *     · 干净样本外（OOS）= 我们**一次都没碰过**的历史（< 2025-05-01）
 *     · 样本内对照（IN） = 已被反复使用的 2025-05-01 ~ 2026-09-30
 *
 * 【数据】_cache/long-kline（腾讯分段拼接，**后复权 hfq**）
 *   ⚠️ 必须 hfq：腾讯 qfq 在长历史上是坏的（茅台 2002-05-15 前复权价 = −314.09 元），
 *      会把老价压到 0.01~0.4 元，2 位小数下百分比涨跌全是四舍五入噪声，
 *      污染「60日涨跌幅」→ 把票随机打进低分档（表现为「技术分<40」档虚高，是假象不是规律）。
 *
 * 【口径】与 recSettle.ts / backtest.mjs 完全一致：次日开盘买 → 持 5 个交易日收盘卖 → 扣 0.202%；次日一字板记「买不到」不计入。
 *
 * 【⚠️ 读结论前的三条硬限制】
 *   ① 票池是**今天的存续股**，跨 30 年 = 幸存者偏差极重 → **所有正数都偏乐观**，
 *      只能拿来比「哪一档更好」，**不能当作「能赚多少」**。
 *   ② 只回放技术面（公司/政策/资金三层拿不到历史值，硬套会引入前视偏差）。
 *   ③ 用的是「技术分单因子」而非产品综合分（综合分里三层因子无历史值）。
 *
 * 跑法：node scripts/probe-oos.mjs   → 报告落 reports/oos-<时间戳>.md
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
/* 【2026-10-14 卡1】版本化落盘：见下方「逐笔落盘」处与 scripts/dataVersion.mjs 头注释 */
import { writeVersioned } from './dataVersion.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache', 'long-kline');
const HOLD = 5;
const COOLDOWN = 10;
const COST = 0.202;
const SPLIT = '2025-05-01'; // 之后 = 已用过多次的样本内；之前 = 干净样本外
const MIN_BARS = 250;
const MAX_CAL_GAP = 40; // 相邻交易日历间隔上限（超过＝长期停牌，样本不可比）

/* ---------- 1) 载入长历史日K ---------- */
const series = new Map();
let skippedFqt = 0;
for (const f of fs.readdirSync(CACHE).filter((x) => x.endsWith('.json'))) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
    if (j.fqt && j.fqt !== 'hfq') {
      skippedFqt++;
      continue;
    }
    const bars = (j.bars || []).filter((b) => b.close > 0 && b.open > 0);
    if (bars.length >= MIN_BARS) series.set(f.replace(/\.json$/, ''), bars);
  } catch {
    /* 单只坏了跳过 */
  }
}
const N = series.size;
console.log('日K载入：' + N + ' 只（口径不符跳过 ' + skippedFqt + '）');
if (N === 0) process.exit(1);

/* ---------- 2) 交易日历 + 市场基准 ---------- */
const dateCount = new Map();
for (const [, bars] of series) for (const b of bars) dateCount.set(b.date, (dateCount.get(b.date) || 0) + 1);
const dates = [...dateCount.entries()]
  .filter(([, c]) => c >= Math.max(30, N * 0.1))
  .map(([d]) => d)
  .sort();
console.log('交易日：' + dates.length + ' 天（' + dates[0] + ' ~ ' + dates[dates.length - 1] + '）');

const pxAll = new Map();
for (const [code, bars] of series) {
  const m = new Map();
  for (const b of bars) m.set(b.date, b.close);
  pxAll.set(code, m);
}
// 每个起始日「闭眼等权买入、持 HOLD 个交易日」的市场平均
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
  if (n >= 30) marketR.set(a, (sum / n) * 100);
}
const mAll = [...marketR.values()];
const benchAll = mAll.reduce((a, b) => a + b, 0) / (mAll.length || 1);
console.log('全区间「闭眼持有 ' + HOLD + ' 天」市场平均：' + benchAll.toFixed(3) + '%');

/* ---------- 3) 打包真实信号函数（测的就是线上那份） ---------- */
const tmpMod = path.join(os.tmpdir(), 'ss-oos-probe.mjs');
await build({
  stdin: {
    contents:
      "export { classifySignalTag, techScoreOf, TECH_SWEET_MIN, TECH_SWEET_MAX } from './src/lib/recommend';\n" +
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
const SWEET_MIN = M.TECH_SWEET_MIN;
const SWEET_MAX = M.TECH_SWEET_MAX;

/* ---------- 4) 生成信号 ---------- */
const trades = [];
let missed = 0;
let droppedGap = 0;
let droppedOutlier = 0;
let noTech = 0;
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
    const buyBar = bars[i + 1];
    const sellBar = bars[i + 1 + HOLD];
    if (!buyBar || !sellBar || !(buyBar.open > 0)) continue;
    // 停牌护栏：持有窗口的日历跨度太长 => 不是 N 个交易日，样本不可比
    const gap = (Date.parse(sellBar.date) - Date.parse(buyBar.date)) / 86400000;
    if (!Number.isFinite(gap) || gap > MAX_CAL_GAP) {
      droppedGap++;
      continue;
    }
    const pctOpen = (buyBar.open / bars[i].close - 1) * 100;
    if (buyBar.open === buyBar.high && buyBar.high === buyBar.low && pctOpen >= M.limitDetectOf(code)) {
      missed++;
      continue;
    }
    const gross = (sellBar.close / buyBar.open - 1) * 100;
    const ret = gross - COST;
    // 极值护栏：非一字板却出现 >±100% 的 5 日收益，基本是脏数据
    if (!Number.isFinite(ret) || Math.abs(ret) > 100) {
      droppedOutlier++;
      continue;
    }
    let techS = NaN;
    try {
      techS = M.techScoreOf(M.techAt(s, i), {
        code,
        price: bars[i].close,
        pct: i > 0 ? (bars[i].close / bars[i - 1].close - 1) * 100 : 0
      });
    } catch {
      techS = NaN;
    }
    if (!Number.isFinite(techS)) {
      noTech++;
      continue;
    }
    trades.push({ code, day, ret, gross, techScore: techS });
  }
}
console.log('信号样本 ' + trades.length + ' 笔（一字板漏单 ' + missed + '；停牌剔除 ' + droppedGap +
  '；极值剔除 ' + droppedOutlier + '；无技术分 ' + noTech + '）');
if (!trades.length) process.exit(1);

const OOS = trades.filter((t) => t.day < SPLIT);
const IN = trades.filter((t) => t.day >= SPLIT);

/* ---------- 5) 统计 ---------- */
const stat = (list) => {
  if (!list.length) return { n: 0, avg: NaN, rate: NaN, bench: NaN, edge: NaN };
  const avg = list.reduce((a, t) => a + t.ret, 0) / list.length;
  const rate = (list.filter((t) => t.ret > 0).length / list.length) * 100;
  const bs = list.filter((t) => marketR.has(t.day)).map((t) => marketR.get(t.day));
  const bench = bs.length ? bs.reduce((a, b) => a + b, 0) / bs.length : NaN;
  return { n: list.length, avg, rate, bench, edge: avg - bench };
};
const fmt = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');
const fmtp = (v) => (Number.isFinite(v) ? v.toFixed(1) : '--');

const log = [];
const out = (line) => {
  console.log(line);
  log.push(line);
};

const y0 = trades.reduce((a, t) => (t.day < a ? t.day : a), '9999');
const y1 = trades.reduce((a, t) => (t.day > a ? t.day : a), '0000');

out('# 样本外检验报告（长历史 · 后复权）');
out('');
out('生成 ' + new Date().toISOString().slice(0, 19).replace('T', ' ') + '　｜　数据 _cache/long-kline（腾讯分段拼接 · hfq）');
out('');
out('- 票池：**' + N + ' 只**（今天的存续股 → 幸存者偏差，正数偏乐观）');
out('- 信号：**' + trades.length + ' 笔**，覆盖 ' + y0 + ' ~ ' + y1);
out('- 口径：次日开盘买 → 持 ' + HOLD + ' 个交易日收盘卖 → 扣 ' + COST + '%；一字板记「买不到」不计入；停牌（> ' +
  MAX_CAL_GAP + ' 天）与单笔 >±100% 已剔除');
out('- 切分：**干净样本外 = ' + SPLIT + ' 之前**（从未用过）｜样本内对照 = ' + SPLIT + ' 之后（已用过 ≥5 次，按样本外标准已作废）');
out('- 全区间「闭眼持有 ' + HOLD + ' 天」市场平均：**' + fmt(benchAll) + '%**');
out('');

/* 一、两段总览 */
out('## 一、两段总览');
out('');
const oAll = stat(OOS);
const iAll = stat(IN);
out('| 段 | 笔数 | 每笔 | 胜率 | 同期基准 | 超额 |');
out('|---|---|---|---|---|---|');
out('| **干净样本外**（' + SPLIT + ' 前） | ' + oAll.n + ' | ' + fmt(oAll.avg) + '% | ' + fmtp(oAll.rate) + '% | ' + fmt(oAll.bench) + '% | ' + fmt(oAll.edge) + '% |');
out('| 样本内对照（已作废） | ' + iAll.n + ' | ' + fmt(iAll.avg) + '% | ' + fmtp(iAll.rate) + '% | ' + fmt(iAll.bench) + '% | ' + fmt(iAll.edge) + '% |');
out('');

/* 二、技术分分档 */
const BUCKETS = [[0, 40], [40, 50], [50, 60], [60, 70], [70, 80], [80, 90], [90, 100], [100, Infinity]];
out('## 二、技术分分档（样本外 vs 样本内）');
out('');
out('| 技术分档 | 样本外·笔数 | 样本外·每笔 | 样本外·胜率 | 样本内·笔数 | 样本内·每笔 | 样本内·胜率 | 两段同向? |');
out('|---|---|---|---|---|---|---|---|');
const bucketRows = [];
for (const [lo, hi] of BUCKETS) {
  const pick = (list) => list.filter((t) => t.techScore >= lo && t.techScore < hi);
  const a = stat(pick(OOS));
  const b = stat(pick(IN));
  const enough = a.n >= 30 && b.n >= 30;
  const bothPos = enough && a.avg > 0 && b.avg > 0;
  const bothNeg = enough && a.avg <= 0 && b.avg <= 0;
  const label = hi === Infinity ? '≥' + lo : lo + '-' + (hi - 1);
  out('| ' + label + ' | ' + a.n + ' | ' + fmt(a.avg) + '% | ' + fmtp(a.rate) + '% | ' + b.n + ' | ' + fmt(b.avg) +
    '% | ' + fmtp(b.rate) + '% | ' + (bothPos ? '✔ 都为正' : bothNeg ? '✘ 都为负' : '— 不一致/样本少') + ' |');
  bucketRows.push({ label, a, b, bothPos });
}
out('');

/* 三、甜区口径 */
const ZONES = [
  ['全部信号', -Infinity, Infinity],
  ['技术分 <' + SWEET_MIN, -Infinity, SWEET_MIN],
  ['技术分 ' + SWEET_MIN + '~' + (SWEET_MAX - 1) + '（现行甜区）', SWEET_MIN, SWEET_MAX],
  ['技术分 ≥' + SWEET_MAX, SWEET_MAX, Infinity],
  ['只加下界 ≥' + SWEET_MIN, SWEET_MIN, Infinity]
];
const zone = (list, lo, hi) => list.filter((t) => t.techScore >= lo && t.techScore < hi);
out('## 三、甜区口径检验');
out('');
out('| 口径 | 样本外·笔数 | 样本外·每笔 | 样本外·超额 | 样本内·笔数 | 样本内·每笔 | 样本内·超额 |');
out('|---|---|---|---|---|---|---|');
const zoneRows = [];
for (const [label, lo, hi] of ZONES) {
  const a = stat(zone(OOS, lo, hi));
  const b = stat(zone(IN, lo, hi));
  out('| ' + label + ' | ' + a.n + ' | ' + fmt(a.avg) + '% | ' + fmt(a.edge) + '% | ' + b.n + ' | ' + fmt(b.avg) + '% | ' + fmt(b.edge) + '% |');
  zoneRows.push({ label, a, b });
}
out('');

/* 四、按年代看样本外稳定性 */
out('## 四、样本外分年代稳定性（每笔收益）');
out('');
const DEC = [
  ['2000 以前', '0000-01-01', '2000-01-01'],
  ['2000-2004', '2000-01-01', '2005-01-01'],
  ['2005-2009', '2005-01-01', '2010-01-01'],
  ['2010-2014', '2010-01-01', '2015-01-01'],
  ['2015-2019', '2015-01-01', '2020-01-01'],
  ['2020-2024', '2020-01-01', '2025-01-01']
];
out('| 年代 | 全部信号·每笔 | 甜区(' + SWEET_MIN + '~' + (SWEET_MAX - 1) + ')·每笔 | 甜区笔数 | 甜区优于全信号? |');
out('|---|---|---|---|---|');
for (const [label, a, b] of DEC) {
  const seg = OOS.filter((t) => t.day >= a && t.day < b);
  const all = stat(seg);
  const sw = stat(zone(seg, SWEET_MIN, SWEET_MAX));
  out('| ' + label + ' | ' + (all.n ? fmt(all.avg) + '%' : '--') + ' | ' + (sw.n ? fmt(sw.avg) + '%' : '--') + ' | ' + sw.n +
    ' | ' + (sw.n >= 30 ? (sw.avg > all.avg ? '✔ 是' : '✘ 否') : '样本少') + ' |');
}
out('');

/* 四b、分档 × 年代 交叉表（判定某档的高收益是不是年代假象） */
out('## 四b、技术分分档 × 年代（样本外，每笔收益｜笔数）');
out('');
const ERAS = [
  ['1993-2004', '0000-01-01', '2005-01-01'],
  ['2005-2014', '2005-01-01', '2015-01-01'],
  ['2015-2024', '2015-01-01', '2025-05-01']
];
out('| 技术分档 | ' + ERAS.map((e) => e[0]).join(' | ') + ' |');
out('|---|---|---|---|');
for (const [lo, hi] of BUCKETS) {
  const cells = ERAS.map(([, a, b]) => {
    const seg = OOS.filter((t) => t.day >= a && t.day < b && t.techScore >= lo && t.techScore < hi);
    const s = stat(seg);
    return s.n >= 20 ? fmt(s.avg) + '%（' + s.n + '）' : '样本少（' + s.n + '）';
  });
  const label = hi === Infinity ? '≥' + lo : lo + '-' + (hi - 1);
  out('| ' + label + ' | ' + cells.join(' | ') + ' |');
}
out('');
out('> 用途：若某档的高收益只集中在最早一段，就是年代/规则差异（1996 前无涨跌停、1995 前 T+0）造成的，不能当今天的规律。');
out('');

/* 五、挑 vs 不挑 */
out('## 五、「挑」vs「不挑」（按技术分，每天取前 N 只）');
out('');
const dayMap = (list) => {
  const m = new Map();
  for (const t of list) {
    if (!m.has(t.day)) m.set(t.day, []);
    m.get(t.day).push(t);
  }
  return m;
};
const pickTop = (list) => {
  const m = dayMap(list);
  const acc = { 1: [], 3: [], 5: [], all: [] };
  for (const [, arr] of m) {
    const s = [...arr].sort((a, b) => b.techScore - a.techScore);
    for (const n of [1, 3, 5]) for (const t of s.slice(0, n)) acc[n].push(t);
    for (const t of s) acc.all.push(t);
  }
  return acc;
};
const rankRows = [];
for (const [segName, seg] of [['样本外', OOS], ['样本内对照', IN]]) {
  const acc = pickTop(seg);
  const r = { segName };
  for (const k of [1, 3, 5, 'all']) r[k] = stat(acc[k]);
  rankRows.push(r);
  out('**' + segName + '**');
  out('');
  out('| 每天取 | 笔数 | 每笔 | 胜率 |');
  out('|---|---|---|---|');
  out('| 前 1 只 | ' + r[1].n + ' | ' + fmt(r[1].avg) + '% | ' + fmtp(r[1].rate) + '% |');
  out('| 前 3 只 | ' + r[3].n + ' | ' + fmt(r[3].avg) + '% | ' + fmtp(r[3].rate) + '% |');
  out('| 前 5 只 | ' + r[5].n + ' | ' + fmt(r[5].avg) + '% | ' + fmtp(r[5].rate) + '% |');
  out('| 全部 | ' + r.all.n + ' | ' + fmt(r.all.avg) + '% | ' + fmtp(r.all.rate) + '% |');
  out('');
}
const oosMonotone =
  rankRows[0][1].avg <= rankRows[0][3].avg &&
  rankRows[0][3].avg <= rankRows[0][5].avg &&
  rankRows[0][5].avg <= rankRows[0].all.avg;
out('样本外「挑得越少越差」单调递增：**' + (oosMonotone ? '是（与样本内结论一致）' : '否（与样本内结论不一致）') + '**');
out('');

/* 六、结论 */
out('## 六、结论');
out('');
const oSuite = zoneRows[2].a;
const oLow = zoneRows[1].a;
const oHigh = zoneRows[3].a;
const iSuite = zoneRows[2].b;
out('**1）技术分甜区（' + SWEET_MIN + '~' + (SWEET_MAX - 1) + '）在干净样本外' +
  (oSuite.n >= 30 && oSuite.avg > oAll.avg && oSuite.avg > 0 ? '**成立**（优于全信号且为正）' : '**没有成立**') + '。**');
out('   样本外：全信号 ' + fmt(oAll.avg) + '% → 限甜区 ' + fmt(oSuite.avg) + '%（差 ' + fmt(oSuite.avg - oAll.avg) + '%）' +
  '；低分档 ' + fmt(oLow.avg) + '%、高分档 ' + fmt(oHigh.avg) + '%。');
out('   样本内：全信号 ' + fmt(iAll.avg) + '% → 限甜区 ' + fmt(iSuite.avg) + '%。');
out('');
out('**2）两头掐是否必要**（样本外低分/高分两档是否都劣于甜区）：' +
  (oLow.avg < oSuite.avg && oHigh.avg < oSuite.avg ? '**是**，形状与样本内一致' : '**否**，形状与样本内不一致') + '。');
out('');
out('**3）「挑 vs 不挑」在样本外**：前 1 只 ' + fmt(rankRows[0][1].avg) + '% → 前 5 只 ' + fmt(rankRows[0][5].avg) +
  '% → 全推 ' + fmt(rankRows[0].all.avg) + '%。');
out('');
out('**4）绝对水平不可信，形状才可看。** 票池是今天的存续股，跨 ' +
  Math.max(1, Number(y1.slice(0, 4)) - Number(y0.slice(0, 4))) + ' 年，这个偏差比跨 1 年严重得多 ——' +
  ' 上面所有正数都偏乐观，只能比较「哪一档更好」。');
out('');
out('**5）如结论与现行策略冲突**：按落地清单第④条，本段一经使用即作废，须往后切新段复查；严禁在同一段上反复调参。');
out('');

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
fs.mkdirSync(path.join(ROOT, '..', 'reports'), { recursive: true });
const rp = path.join(ROOT, '..', 'reports', 'oos-' + stamp + '.md');
fs.writeFileSync(rp, log.join('\n'), 'utf8');
console.log('\n报告：' + rp);
// 逐笔落盘：以后要换角度复查不必重算（紧凑数组）
// 【2026-10-14 卡1】改**版本化写入**（`scripts/dataVersion.mjs`）：
//   落 `_cache/oos-trades.v<戳>.json` 快照 + 短名 `oos-trades.json` 同步刷新（内容逐字节一致）
//   + 按 KEEP 只留最近 3 份（更旧送回收站，不永久删）。
//   ⚠️ 动机就是这行本身：2026-10-09 的覆盖式写入把 147,199 笔那版**永久删掉**了，
//      三份报告因此变孤证。留一个版本号文件，代价是几 MB，换来的是"旧结论永远能复现"。
try {
  const dump = trades.map((t) => [t.code, t.day, +t.ret.toFixed(4), +t.techScore.toFixed(1)]);
  const w = writeVersioned('_cache/oos-trades.json', { t: Date.now(), split: SPLIT, cols: ['code', 'day', 'ret', 'techScore'], rows: dump });
  console.log('逐笔落盘：' + path.relative(ROOT, w.versionPath).replace(/\\/g, '/') +
    '（' + dump.length + ' 笔）');
  console.log('  短名已同步 ' + path.relative(ROOT, w.shortPath).replace(/\\/g, '/') +
    '；保留 ' + w.keep + ' 版：' + w.kept.join(' / ') +
    (w.recycled.length ? '；已送回收站：' + w.recycled.join(' / ') : ''));
} catch (e) {
  console.log('逐笔落盘失败（不影响结论）：' + String(e).slice(0, 80));
}
