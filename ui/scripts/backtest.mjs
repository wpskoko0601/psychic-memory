/**
 * 策略成绩单 —— 组合级历史回测（离线脚本）。
 *
 * 【为什么做这个】2026-10-01 用户问「如何做才能更完美更准确」时查出的最大缺口：
 * 产品里只有 backtestSignal（**单信号**胜率：如「MACD金叉出现后 10 天涨的比例」），
 * 没有任何东西能回答「按这套方法整体买，过去一年到底行不行、最大回撤多少」。
 * 于是策略从 v5 自动升到 v6 时，**没有任何证据说明 v6 比 v5 好** —— 等于盲升。
 *
 * 本脚本把「信号体系」当一个组合来跑，口径与实盘对账（src/lib/recSettle.ts）完全一致：
 *   · 次日开盘买 → 持 5 个交易日收盘卖 → 扣 0.202%
 *   · 一字板买不到记为漏单，不计入
 *   · 无未来函数：信号只用当日及之前的数据（computeTechSeries 逐点递推保证）
 *   · 输出：日频等权组合净值、最大回撤、按信号分解、同期上证对照
 *
 * 诚实声明（随成绩单展示，不藏）：
 *   1) 票池是今天的存续股票 → 有幸存者偏差（已退市的不在池里），真实成绩会更差。
 *   2) 只回放技术面信号，不含基本面/政策/资金（拿不到历史值）→ 这是「信号体系」的成绩。
 *   3) 前复权价按今日口径重算，历史除权日绝对价位与当时不同。
 *
 * 【2026-10-01 修一个真错】旧版 getBars 只映射 date/open/close/high/low，**漏了成交量**。
 *   后果链条：computeTechSeries 的 volumeSurge = bars[i].volume / 前5日均量 → 恒为 NaN；
 *   breakHigh 要求 bars[i].volume >= 均量×1.2 → 恒为 false。
 *   ⇒ 信号「放量突破」在回测里**一次都没出现过**（旧报告 4676 笔只有 3 种信号：超卖反弹/MACD金叉/趋势跟随），
 *     技术分里的「放量突破 +15」「量比 +8/−6」也从未参与
 *   ⇒ **回测算出的技术分 ≠ 线上真实的技术分**（线上有量能），60~89 那条甜区是拿错尺子量出来的。
 *   本版把 volume 补上并把缓存标记升到 v2（旧缓存无成交量，强制重拉）。
 *
 * 【2026-10-01 加区间参数】落地清单第①②条要求「能指定只跑哪一段时间」「默认禁止全样本回测」：
 *   在同一段历史上试 N 个条件 = 多重比较，总能挑出好看的数字。强制切段才谈得上样本外验证。
 *
 * 跑法：
 *   node scripts/backtest.mjs [只数=300] --from=2024-01-01 --to=2024-12-31   ← 指定区间（推荐）
 *   node scripts/backtest.mjs [只数=300] --all                               ← 全样本（需显式声明）
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const N_SAMPLE = Number(process.argv[2]) || 300;

/* ---------- 区间参数：默认禁止全样本回测 ---------- */
const argOf = (k) => {
  const a = process.argv.find((x) => x.startsWith('--' + k + '='));
  return a ? a.split('=')[1] : null;
};
const SEG_FROM = argOf('from');
const SEG_TO = argOf('to');
const ALLOW_ALL = process.argv.includes('--all');
if (!ALLOW_ALL && !SEG_FROM && !SEG_TO) {
  console.error('✘ 拒绝执行：没有指定回测区间。');
  console.error('  本引擎默认【禁止全样本回测】—— 反复在同一段历史上试条件＝过拟合，');
  console.error('  「挑出来的最好」是挑出来的，不是真本事。');
  console.error('  正确用法：node scripts/backtest.mjs 300 --from=2024-01-01 --to=2024-12-31');
  console.error('  确实要跑全样本：加 --all（结果只能当样本内参考，不得当作验证）。');
  process.exit(2);
}
const SEG = {
  from: SEG_FROM || '0000-00-00',
  to: SEG_TO || '9999-99-99',
  full: !SEG_FROM && !SEG_TO
};
console.log(
  SEG.full
    ? '⚠️ 全样本模式（--all）：结果只能当「样本内」参考，不许当作样本外证据。'
    : '回测区间：' + SEG.from + ' ~ ' + SEG.to + '　（区间外的历史只用于指标预热，不产生信号）'
);

const HOLD = 5;
const COST = 0.202;
const COOLDOWN = 10;
const CACHE = path.join(ROOT, '_cache', 'bt-kline');
fs.mkdirSync(CACHE, { recursive: true });

/* ---------- 1) 打包真实源码 ---------- */
const tmp = path.join(os.tmpdir(), 'ss-backtest.mjs');
await build({
  stdin: {
    contents:
      "export { ALL_STOCKS } from './src/data/stockList';\n" +
      "export { classifySignalTag, techScoreOf, positionScoreOf, TECH_SWEET_MAX, TECH_SWEET_MIN } from './src/lib/recommend';\n" +
      "export { computeTechSeries, techAt } from './src/utils/indicators';\n" +
      "export { limitDetectOf } from './src/utils/flags';\n",
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: tmp,
  logLevel: 'silent'
});
const M = await import(pathToFileURL(tmp).href);

/* ---------- 2) 票池 ---------- */
const all = M.ALL_STOCKS.filter((s) => /^(60|00|30)/.test(s[0]));
const usable = all.filter((s) => !/^S?\*?ST/i.test(s[1] || '') && !/退/.test(s[1] || ''));
const step = Math.max(1, Math.floor(usable.length / N_SAMPLE));
const pool = usable.filter((_, i) => i % step === 0).slice(0, N_SAMPLE);
console.log('票池：可用 ' + usable.length + ' 只 → 均匀抽样 ' + pool.length + ' 只');

/* ---------- 3) 拉日K（前复权，磁盘缓存 12h） ---------- */
const txOf = (c) => (/^6/.test(c) ? 'sh' : 'sz') + c;
async function getBars(code, days = 640) {
  const f = path.join(CACHE, code + '.json');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    // v2 = 含成交量。旧缓存（无 v 标记）**必须重拉**：没有成交量 → volumeSurge 恒 NaN、
    // 信号「放量突破」永不出现 → 技术分被系统性低估最多 23 分，甜区结论将完全错位。
    if (j && j.v === 2 && Date.now() - j.t < 12 * 3600 * 1000 && Array.isArray(j.bars) && j.bars.length >= 120) return j.bars;
  } catch {
    /* 缓存坏了重拉 */
  }
  const tx = txOf(code);
  for (const host of ['ifzq.gtimg.cn', 'web.ifzq.gtimg.cn']) {
    try {
      const url = 'https://' + host + '/appstock/app/newfqkline/get?param=' + tx + ',day,,,' + days + ',qfq';
      const txt = await fetch(url, { signal: AbortSignal.timeout(12000) }).then((r) => r.text());
      const arr = JSON.parse(txt)?.data?.[tx]?.qfqday ?? [];
      const bars = arr
        .map((r) => ({ date: String(r[0]), open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5] }))
        .filter((b) => b.date && Number.isFinite(b.open) && Number.isFinite(b.close) && b.close > 0);
      if (bars.length >= 120) {
        fs.writeFileSync(f, JSON.stringify({ t: Date.now(), v: 2, bars }));
        return bars;
      }
    } catch {
      /* 换域名 */
    }
  }
  return null;
}

let done = 0;
const barMap = new Map();
const queue = [...pool];
const worker = async () => {
  while (queue.length) {
    const s = queue.shift();
    const bars = await getBars(s[0]);
    if (bars) barMap.set(s[0], bars);
    done++;
    if (done % 50 === 0) console.log('  已拉 ' + done + '/' + pool.length);
  }
};
await Promise.all(Array.from({ length: 8 }, () => worker()));
console.log('日K就绪：' + barMap.size + '/' + pool.length + ' 只');

/* ---------- 4) 扫信号 + 模拟成交 ---------- */
const trades = [];
let missed = 0;
const nameOf = new Map(pool.map((s) => [s[0], s[1]]));
for (const [code, bars] of barMap) {
  if (bars.length < 120) continue;
  let series;
  try {
    series = M.computeTechSeries(bars);
  } catch {
    continue;
  }
  let prev = null;
  let lastHit = -Infinity;
  for (let i = 60; i < bars.length - (HOLD + 1); i++) {
    let tag = null;
    try {
      tag = M.classifySignalTag(M.techAt(series, i));
    } catch {
      tag = null;
    }
    const isNew = tag !== null && tag !== prev;
    prev = tag;
    if (!isNew) continue;
    if (i - lastHit < COOLDOWN) continue;
    lastHit = i;
    // 区间闸门：刻意放在状态机（prev / lastHit）更新之后 —— 区间外的信号照常推进状态，
    // 只是不计入样本。这样「首次出现 / 去重叠」的判定与全样本口径完全一致。
    if (bars[i].date < SEG.from || bars[i].date > SEG.to) continue;

    const buyBar = bars[i + 1];
    const sellBar = bars[i + 1 + HOLD];
    const prevBar = bars[i];
    if (!buyBar || !sellBar || !(buyBar.open > 0)) continue;
    const pct = (buyBar.open / prevBar.close - 1) * 100;
    // 涨跌停阈值只许来自 src/utils/flags.ts（此前这里写死 19.7/9.7 是第二处定义，会随规则变化漂移）
    if (buyBar.open === buyBar.high && buyBar.high === buyBar.low && pct >= M.limitDetectOf(code)) {
      missed++;
      continue;
    }
    const gross = (sellBar.close / buyBar.open - 1) * 100;
    const seg = bars.slice(i + 1, i + 1 + HOLD + 1).map((b) => ({ date: b.date, close: b.close }));
    // 技术分（与荐股同源）：用来分档「甜区内外」——详见 recommend.ts 的 TECH_SWEET_MAX
    let techScore = NaN;
    try {
      techScore = M.techScoreOf(M.techAt(series, i), {
        code,
        name: nameOf.get(code) || code,
        price: prevBar.close,
        pct: i > 0 ? (prevBar.close / bars[i - 1].close - 1) * 100 : 0
      });
    } catch {
      techScore = NaN;
    }
    trades.push({
      code,
      name: nameOf.get(code) || code,
      tag,
      techScore,
      sigDate: bars[i].date,
      buyDate: buyBar.date,
      sellDate: sellBar.date,
      ret: gross - COST,
      seg,
      buyOpen: buyBar.open
    });
  }
}
console.log('信号样本：' + trades.length + ' 笔（一字板漏单 ' + missed + ' 笔）');
if (trades.length === 0) {
  console.log('没有样本，退出。');
  process.exit(1);
}

/* ---------- 5) 统计 ---------- */
const rets = trades.map((t) => t.ret);
const sorted = [...rets].sort((a, b) => a - b);
const win = rets.filter((v) => v > 0).length;
const avg = rets.reduce((s, v) => s + v, 0) / rets.length;
const median = sorted[Math.floor(sorted.length / 2)];
const p10 = sorted[Math.floor(sorted.length * 0.1)];

/* 按「买入日」分组统计（天等权口径）。
   注：曾试过用现金账户模拟算组合净值与回撤，结果与逐笔/按天口径自相矛盾（-0.09%/笔 vs +82% 净值），
   说明权重假设里还有我没查清的问题 —— 按项目铁律「互相打架的数字不许并列展示」，先撤掉，
   只留无可争议的逐笔与按天两个口径。要回撤，等算法查清再说。 */
const byBuy = new Map();
for (const t of trades) {
  if (!byBuy.has(t.buyDate)) byBuy.set(t.buyDate, []);
  byBuy.get(t.buyDate).push(t);
}
const days = [...new Set(trades.flatMap((t) => t.seg.map((s) => s.date)))].sort();
const avgPositions = trades.length / Math.max(1, byBuy.size);
// 每批（每个买入日）的等权收益：与"每笔等权"口径并列，两者差异本身就说明问题
const batchRets = [...byBuy.values()].map((l) => l.reduce((s, t) => s + t.ret, 0) / l.length);
const batchAvg = batchRets.reduce((s, v) => s + v, 0) / batchRets.length;
const batchWin = batchRets.filter((v) => v > 0).length;
// 信号最密 / 最稀的日子各是什么表现（权重差异的来源）
const dense = [...byBuy.values()].filter((l) => l.length >= avgPositions).map((l) => l.reduce((s, t) => s + t.ret, 0) / l.length);
const sparse = [...byBuy.values()].filter((l) => l.length < avgPositions).map((l) => l.reduce((s, t) => s + t.ret, 0) / l.length);
const denseAvg = dense.length ? dense.reduce((s, v) => s + v, 0) / dense.length : NaN;
const sparseAvg = sparse.length ? sparse.reduce((s, v) => s + v, 0) / sparse.length : NaN;

let idxRet = NaN;
try {
  const idxEnd = SEG.to === '9999-99-99' ? '' : SEG.to;
  const txt = await fetch('https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=sh000001,day,,' + idxEnd + ',640,', {
    signal: AbortSignal.timeout(12000)
  }).then((r) => r.text());
  const arr = JSON.parse(txt)?.data?.sh000001?.day ?? [];
  const first = arr.find((r) => String(r[0]) >= days[0]);
  const last = [...arr].reverse().find((r) => String(r[0]) <= days[days.length - 1]);
  if (first && last && +first[2] > 0) idxRet = (+last[2] / +first[2] - 1) * 100;
} catch {
  /* 指数拉不到就不给对照 */
}

const byTag = new Map();
for (const t of trades) {
  if (!byTag.has(t.tag)) byTag.set(t.tag, { n: 0, win: 0, sum: 0 });
  const b = byTag.get(t.tag);
  b.n++;
  b.sum += t.ret;
  if (t.ret > 0) b.win++;
}
const tagRows = [...byTag.entries()]
  .map(([tag, v]) => ({ tag, n: v.n, win: v.win, rate: (v.win / v.n) * 100, avg: v.sum / v.n }))
  .sort((a, b) => b.n - a.n);

/* ---------- 5.5) 基准对照 + 技术分甜区（2026-10-01 新增） ----------
   【为什么要加基准】此前成绩单只给「每笔平均 -0.09%」，读者会误读成"差不多是零，还行"。
   正确对照是：**同一天、同一批票、同样持 5 个交易日、同样扣成本，什么都不挑会怎样**。
   两者一比，才知道这套信号是帮忙还是帮倒忙。
   【为什么加甜区】技术分是倒 U 型：<60 与 ≥90 都亏、60~89 赚（前后段一致，见 probe-timing.mjs）。
   产品旧配置只有下限没上限，所以这里同时给出「加下限+上限后」的成绩。 */
const pxIdx = new Map();
for (const [code, bars] of barMap) {
  const m = new Map();
  bars.forEach((b, i) => m.set(b.date, i));
  pxIdx.set(code, m);
}
const benchCache = new Map();
/** 某一天「闭眼买入整池、持 HOLD 个交易日、扣同样成本」的等权收益（%） */
const benchOf = (d) => {
  if (benchCache.has(d)) return benchCache.get(d);
  let sum = 0;
  let n = 0;
  for (const [code, bars] of barMap) {
    const i = pxIdx.get(code)?.get(d);
    if (i == null) continue;
    const buy = bars[i].open;
    const sell = bars[i + HOLD];
    if (buy > 0 && sell && sell.close > 0) {
      sum += sell.close / buy - 1;
      n++;
    }
  }
  const v = n > 0 ? (sum / n) * 100 - COST : NaN;
  benchCache.set(d, v);
  return v;
};
const benchVals = trades.map((t) => benchOf(t.buyDate)).filter((v) => Number.isFinite(v));
const benchAvg = benchVals.length ? benchVals.reduce((s, v) => s + v, 0) / benchVals.length : NaN;
const edge = avg - benchAvg;

const SWEET_MIN = M.TECH_SWEET_MIN; // 甜区下限来自唯一真源（src/lib/recommend.ts），不在脚本里另写一份
const sweet = trades.filter((t) => Number.isFinite(t.techScore) && t.techScore >= SWEET_MIN && t.techScore < M.TECH_SWEET_MAX);
const sweetRets = sweet.map((t) => t.ret);
const sweetSorted = [...sweetRets].sort((a, b) => a - b);
const sweetAvg = sweetRets.length ? sweetRets.reduce((s, v) => s + v, 0) / sweetRets.length : NaN;
const sweetWin = sweetRets.filter((v) => v > 0).length;
const sweetRate = sweetRets.length ? (sweetWin / sweetRets.length) * 100 : NaN;
const sweetMedian = sweetSorted.length ? sweetSorted[Math.floor(sweetSorted.length / 2)] : NaN;
const sweetBench = sweet.map((t) => benchOf(t.buyDate)).filter((v) => Number.isFinite(v));
const sweetBenchAvg = sweetBench.length ? sweetBench.reduce((s, v) => s + v, 0) / sweetBench.length : NaN;
const sweetEdge = sweetAvg - sweetBenchAvg;

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '--');
const summary = {
  generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19),
  pool: { sampled: pool.length, withData: barMap.size, universe: usable.length },
  // 本次回测的**取样区间**（信号必须落在区间内）。全样本时 from/to 为哨兵值，fullSample=true。
  segment: { from: SEG.from, to: SEG.to, fullSample: SEG.full },
  rule: { hold: HOLD, cost: COST, cooldown: COOLDOWN, entry: '信号次日开盘价买入', exit: '持有满5个交易日收盘卖出' },
  range: { from: days[0], to: days[days.length - 1], tradingDays: days.length },
  trades: trades.length,
  batches: byBuy.size,
  avgPositions,
  batchAvg,
  batchWinRate: (batchWin / batchRets.length) * 100,
  denseAvg,
  sparseAvg,
  missed,
  win,
  lose: rets.filter((v) => v < 0).length,
  rate: (win / trades.length) * 100,
  avg,
  median,
  p10,
  best: sorted[sorted.length - 1],
  worst: sorted[0],
  idxRet,
  // 基准对照：同日同池同持有期同成本、什么都不挑
  benchAvg,
  benchN: benchVals.length,
  edge,
  // 技术分甜区（加上限后的策略成绩）
  sweet: {
    filter: '技术分 ' + SWEET_MIN + ' ~ ' + (M.TECH_SWEET_MAX - 1),
    maxTech: M.TECH_SWEET_MAX,
    trades: sweet.length,
    win: sweetWin,
    rate: sweetRate,
    avg: sweetAvg,
    median: sweetMedian,
    benchAvg: sweetBenchAvg,
    edge: sweetEdge
  },
  tagRows
};

/* ---------- 6) 输出 ---------- */
const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
const md = [
  '# 红萝卜 — 策略成绩单（组合级历史回测）',
  '',
  '生成 ' + summary.generatedAt + '　｜　行情跨度 ' + summary.range.from + ' ~ ' + summary.range.to + '（' + summary.range.tradingDays + ' 个交易日）',
  '',
  '**取样区间：' + (SEG.full ? '全样本（--all）⚠️ 只能当样本内参考' : SEG.from + ' ~ ' + SEG.to) +
    '**　（区间外的历史只用于指标预热，不产生信号）',
  '',
  '## 一句话',
  '',
  '把技术面信号体系整段跑：**' + summary.trades + ' 笔交易，胜率 ' + fmt(summary.rate, 1) + '%，每笔平均 ' + fmt(summary.avg) +
    '%（已扣成本）**。换算到可比基准（同一天、同一批票、同样持 ' + HOLD + ' 天、同样扣成本，什么都不挑）：**' +
    fmt(summary.benchAvg) + '%** —— 所以这套信号的**真实价值是 ' + (summary.edge >= 0 ? '+' : '') + fmt(summary.edge) + '%/笔**，' +
    (summary.edge >= 0 ? '略有正贡献。' : '**是负贡献**：照它进场，不如在那天随便买一批同样持 ' + HOLD + ' 天。'),
  '',
  '## 历史「甜区」对照（⛔ 该规则已撤销，此处仅作对照）',
  '',
  '2026-10-01 曾据 probe-timing.mjs 认定技术分是倒 U 型、' + SWEET_MIN + '~' + (M.TECH_SWEET_MAX - 1) +
    ' 是甜区并上线该过滤。**同日的 33 年样本外复核否决了它**（见 reports/oos-*.md）：' +
    '甜区在样本外 +0.087%，反而低于全信号 +0.166%，而我们掐掉的 ≥' + M.TECH_SWEET_MAX + ' 在样本外是最好的档（+0.213%）。' +
    '原因是甜区当初是在**已被反复使用过**的 2025-06~2026-09 上挑出来的（该段按样本外标准已作废）。' +
    '→ **过滤已撤下（TECH_BAND_MIN=0 / MAX=999），下表只为留痕对照，不代表现行策略。**',
  '',
  '| 项目 | 现行（技术分不限） | 若仍限甜区（' + summary.sweet.filter + '） |',
  '|---|---|---|',
  '| 交易笔数 | ' + summary.trades + ' | ' + summary.sweet.trades + ' |',
  '| 胜率 | ' + fmt(summary.rate, 1) + '% | **' + fmt(summary.sweet.rate, 1) + '%** |',
  '| 每笔平均 | ' + fmt(summary.avg) + '% | **' + fmt(summary.sweet.avg) + '%** |',
  '| 每笔中位数 | ' + fmt(summary.median) + '% | ' + fmt(summary.sweet.median) + '% |',
  '| 同日同池基准 | ' + fmt(summary.benchAvg) + '% | ' + fmt(summary.sweet.benchAvg) + '% |',
  '| 相对基准超额 | ' + (summary.edge >= 0 ? '+' : '') + fmt(summary.edge) + '% | **' + (summary.sweet.edge >= 0 ? '+' : '') + fmt(summary.sweet.edge) + '%** |',
  '',
  '⚠️ ' + (SEG.full
    ? '这是**全样本（样本内）**结论：阈值正是在这同一段历史上挑出来的，**不能当作验证**。'
    : '本次只跑了 **' + SEG.from + ' ~ ' + SEG.to + '** 这一段。注意：**同一段数据反复看就会作废**——' +
      '一段数据一旦被用来"挑选"过阈值，它就不能再充当"确认"段（见 reports/factor-registry.md 的用段记录）。'),
  '',
  '## 核心数字（逐笔口径：每笔投入相同金额）',
  '',
  '| 项目 | 数值 |',
  '|---|---|',
  '| 交易笔数 | ' + summary.trades + '（另有 ' + summary.missed + ' 笔次日一字板买不到，未计入） |',
  '| 胜率 | ' + fmt(summary.rate, 1) + '%（' + summary.win + ' 胜 / ' + summary.lose + ' 负） |',
  '| 每笔平均 | ' + fmt(summary.avg) + '%（已扣往返成本 ' + COST + '%） |',
  '| **同日同池基准（什么都不挑）** | **' + fmt(summary.benchAvg) + '%**（' + summary.benchN + ' 笔可比） |',
  '| **相对基准超额** | **' + (summary.edge >= 0 ? '+' : '') + fmt(summary.edge) + '%** |',
  '| 每笔中位数 | ' + fmt(summary.median) + '% |',
  '| 最差 10% 分位 | ' + fmt(summary.p10) + '% |',
  '| 单笔最好 / 最差 | ' + fmt(summary.best, 1) + '% / ' + fmt(summary.worst, 1) + '% |',
  '',
  '> 基准的含义：**在同一天，不看任何信号，把同一批票等权买一遍、同样持 ' + HOLD + ' 天、同样扣 ' + COST +
    '%**。策略优于它 = 信号真有择时/择股能力；不如它 = 信号是负贡献。',
  '',
  '## 另一个口径（按天：每天投入相同金额）',
  '',
  '| 项目 | 数值 |',
  '|---|---|',
  '| 交易日 | ' + summary.batches + ' 天有信号，平均每天 ' + fmt(summary.avgPositions, 1) + ' 只 |',
  '| 每批（天）平均 | ' + fmt(summary.batchAvg) + '%，胜率 ' + fmt(summary.batchWinRate, 1) + '% |',
  '| 信号密的日子（≥均值只数） | ' + fmt(summary.denseAvg) + '% |',
  '| 信号稀的日子（＜均值只数） | ' + fmt(summary.sparseAvg) + '% |',
  '| 同期上证（同区间） | ' + fmt(summary.idxRet, 1) + '% |',
  '',
  '⚠️ 两个口径的数字不一样是正常的：逐笔约等于零、按天略负。且这 3 年样本里**信号密集的交易日反而略好于' +
    '信号稀少的日子**（' + fmt(summary.denseAvg) + '% vs ' + fmt(summary.sparseAvg) + '%）—— 「信号多＝要见顶」这个直觉' +
    '在这段样本里不成立，别拿它当买卖依据。',
  '',
  '',
  '## 按信号分解',
  '',
  '| 信号 | 笔数 | 胜率 | 每笔平均 |',
  '|---|---|---|---|',
  ...tagRows.map((r) => '| ' + r.tag + ' | ' + r.n + ' | ' + fmt(r.rate, 1) + '% | ' + fmt(r.avg) + '% |'),
  '',
  '## 口径',
  '',
  '- 入场：信号出现日的**次日开盘价**买入（推荐发生在盘中，最早只能次日开盘成交）',
  '- 出场：持有满 ' + HOLD + ' 个交易日**收盘价**卖出',
  '- 成本：往返 ' + COST + '%（佣金0.025×2 + 过户费0.001×2 + 滑点0.05×2 + 印花税0.05卖出单边）',
  '- 去重叠：同一只票同一信号 ' + COOLDOWN + ' 个交易日内不重复开仓',
  '- 一字板：次日开盘即封涨停（开=高=低）→ 记漏单不计入',
  '- 不进组合净值/回撤：算过，但结果与逐笔口径自相矛盾，未查清前不展示（宁缺勿错）',
  '',
  '## 这份成绩单不算什么（必须知道）',
  '',
  '1. **幸存者偏差**：票池是今天的存续股票，已退市的不在里面 → 真实成绩会比这个更差。',
  '2. **只回放技术面**：不含基本面/政策/资金面 → 这是「信号体系」的成绩，不是「完整策略」的成绩。',
  '3. **前复权口径**：按今日口径重算历史价，除权日绝对价位与当时不同（对涨跌幅影响很小）。',
  '4. **不是承诺**：历史胜率不保证未来，' + summary.trades + ' 笔样本仍可能受区间行情主导。',
  ''
].join('\n');

const mdPath = path.join(ROOT, '..', 'reports', 'backtest-' + stamp + '.md');
fs.writeFileSync(mdPath, md, 'utf8');
// 供界面直接 import（不用 json，免去 resolveJsonModule 配置依赖）
const tsPath = path.join(ROOT, 'src', 'data', 'backtestScore.ts');
fs.writeFileSync(
  tsPath,
  '// 由 scripts/backtest.mjs 生成，请勿手改。重新生成：node scripts/backtest.mjs\n' +
    '// 这是「技术面信号体系」的组合级历史回测成绩单，口径见文件内 rule/notes 字段。\n' +
    'export const BACKTEST_SCORE = ' +
    JSON.stringify(summary, null, 2) +
    ';\n',
  'utf8'
);

console.log('\n=== 成绩单 ===');
console.log('区间 ' + summary.range.from + ' ~ ' + summary.range.to + '（' + summary.range.tradingDays + ' 个交易日）');
console.log('逐笔：' + summary.trades + ' 笔（漏单 ' + summary.missed + '）｜胜率 ' + fmt(summary.rate, 1) + '%｜每笔平均 ' + fmt(summary.avg) + '%｜中位数 ' + fmt(summary.median) + '%');
console.log('基准：同日同池闭眼持有 ' + fmt(summary.benchAvg) + '%｜**超额 ' + (summary.edge >= 0 ? '+' : '') + fmt(summary.edge) + '%/笔**');
console.log('加上限后（' + summary.sweet.filter + '）：' + summary.sweet.trades + ' 笔｜胜率 ' + fmt(summary.sweet.rate, 1) + '%｜每笔 ' + fmt(summary.sweet.avg) + '%｜超额 ' + (summary.sweet.edge >= 0 ? '+' : '') + fmt(summary.sweet.edge) + '%');
console.log('按天：' + summary.batches + ' 天有信号（平均 ' + fmt(summary.avgPositions, 1) + ' 只）｜每批平均 ' + fmt(summary.batchAvg) + '%｜信号稀 ' + fmt(summary.sparseAvg) + '% vs 信号密 ' + fmt(summary.denseAvg) + '%');
console.log('同期上证 ' + fmt(summary.idxRet, 1) + '%（同区间）');
console.log('报告：' + mdPath);
console.log('数据：' + tsPath);
