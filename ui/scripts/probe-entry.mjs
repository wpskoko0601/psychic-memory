/* 信号入口质量排序：把信号池**按信号标签**拆开，看哪个入口挑出来的票好、哪个差。
 *
 * 【回答的问题】上一轮发现"分数越高反而越差"的直接原因是 KDJ金叉/突破新高两个负因子在加分，
 *   但那只是"排序"层。更深一层：**信号入口本身**就是这两个负因子驱动的
 *   （放量突破←突破新高；超卖反弹←KDJ金叉）→ 进池子的票本身就有问题。
 *   本脚本要回答：**该不该换掉这两个入口？**
 *
 * 【做法】对每个信号，记录它命中的标签，然后**按标签分组**统计 5 日收益。
 *   - 若某标签整体显著差于其他标签 → 该入口应下线/重构
 *   - 前后两段必须同向，否则当噪声（项目死规矩）
 *
 * 【口径】次日开盘买 → 持5日收盘卖 → 扣0.202%；一字板买不到剔除；COOLDOWN=10 与 probe-oos 一致。
 * 【数据】_cache/long-kline（hfq 后复权，713 只）
 *
 * 跑法：node scripts/probe-entry.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
/* 【2026-10-14 卡1】版本化落盘（见下方「逐笔落盘」）：旧版不再被覆盖 */
import { writeVersioned } from './dataVersion.mjs';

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

const tmpMod = path.join(os.tmpdir(), 'ss-entry.mjs');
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

const trades = [];
for (const [code, bars] of series) {
  let s;
  try { s = M.computeTechSeries(bars); } catch { continue; }
  let prev = null, lastHit = -Infinity;
  for (let i = 60; i < bars.length - (HOLD + 1); i++) {
    let tag = null;
    try { tag = M.classifySignalTag(M.techAt(s, i)); } catch { tag = null; }
    const isNew = tag !== null && tag !== prev;
    prev = tag;
    if (!isNew) continue;
    if (i - lastHit < COOLDOWN) continue;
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
    let ts = NaN;
    try { ts = M.techScoreOf(t, { code, price: bars[i].close, pct }); } catch { ts = NaN; }
    trades.push({ code, day, ret, tag, ts });
  }
}
console.log('信号样本 ' + trades.length + ' 笔');

const mean = (a) => a.length ? a.reduce((x, t) => x + t.ret, 0) / a.length : NaN;
const rate = (a) => a.length ? (a.filter((t) => t.ret > 0).length / a.length) * 100 : NaN;
const f = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');

const OOS = trades.filter((t) => t.day < SPLIT);
const IN = trades.filter((t) => t.day >= SPLIT);
const TAGS = ['放量突破', '趋势跟随', 'MACD金叉', '超卖反弹'];

const L = [];
const out = (x) => { L.push(x); console.log(x); };
out('');
out('# 信号入口质量排序（按信号标签分组）');
out('');
out('全信号均值：样本外 ' + f(mean(OOS)) + '% ｜ 样本内 ' + f(mean(IN)) + '%');
out('');
out('| 信号入口 | 样本外均值 | 样本外笔数 | 样本内均值 | 样本内笔数 | 相对全信号(样本外) | 判定 |');
out('|---|---|---|---|---|---|---|');
const oAll = mean(OOS), iAll = mean(IN);
const rows = [];
for (const tag of TAGS) {
  const o = OOS.filter((t) => t.tag === tag);
  const i = IN.filter((t) => t.tag === tag);
  const dO = mean(o) - oAll, dI = mean(i) - iAll;
  const same = (dO > 0) === (dI > 0);
  const good = same && dO > 0 && dI > 0;
  const bad2 = same && dO < 0 && dI < 0;
  rows.push({ tag, dO, dI, good, bad: bad2, n: o.length });
  out('| ' + tag + ' | ' + f(mean(o)) + '% | ' + o.length + ' | ' + f(mean(i)) + '% | ' + i.length + ' | ' + f(dO) + ' | ' + (good ? '✅优' : bad2 ? '❌差' : '—噪声') + ' |');
}
out('');
out('## 结论');
out('');
const good = rows.filter((r) => r.good), badOnes = rows.filter((r) => r.bad);
out('**两段同向优于全信号的入口**：' + (good.length ? good.map((r) => r.tag + '（' + f(r.dO) + '）').join('、') : '无'));
out('');
out('**两段同向劣于全信号的入口**：' + (badOnes.length ? badOnes.map((r) => r.tag + '（' + f(r.dO) + '）').join('、') : '无'));
out('');
out('**该不该换入口？** → ' + (badOnes.length ? '**该**：有入口两段同向低于全信号均值，它们拉低了信号池质量' : '不该：没有入口稳定拖后腿，问题不在入口'));
out('');
out('> ⚠️ 限制：① 票池＝今天的存续股（幸存者偏差，正数偏乐观）② 样本外段已被使用过、按规矩已作废，仅作回溯诊断');
out('> ③ 标签判定有优先级（首个命中者胜），因此不能简单理解为"该因子单独的效果"');
out('');

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
fs.mkdirSync(path.join(ROOT, '..', 'reports'), { recursive: true });
const rp = path.join(ROOT, '..', 'reports', 'entry-' + stamp + '.md');
fs.writeFileSync(rp, L.join('\n'), 'utf8');
console.log('报告：' + rp);
/* 逐笔落盘：供 probe-entry-sim.mjs 做子集模拟，避免重算（也避免多消耗样本）
 * 【2026-10-14 卡1】改版本化写入：落 `entry-trades.v<戳>.json` + 短名同步 + KEEP 留最近 3 份。
 *   `audit A28` 守着这一条（登记数据不许裸写），所以这里必须走 writeVersioned。 */
try {
  const dump = trades.map((t) => [t.code, t.day, +t.ret.toFixed(4), t.tag]);
  const w = writeVersioned('_cache/entry-trades.json',
    { t: Date.now(), cols: ['code', 'day', 'ret', 'tag'], rows: dump });
  console.log('逐笔落盘：' + path.relative(ROOT, w.versionPath).replace(/\\/g, '/') +
    '（' + dump.length + ' 笔；保留 ' + w.keep + ' 版：' + w.kept.join(' / ') + '）');
} catch (e) { console.log('落盘失败（不影响结论）：' + String(e).slice(0, 60)); }
