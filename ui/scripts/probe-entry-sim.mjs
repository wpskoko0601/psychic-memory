/* 模拟：关掉两个劣质入口（放量突破、超卖反弹）后，信号池质量变化。
 *
 * 【背景】probe-entry.mjs 证明：
 *   放量突破（样本外 +0.004%，19995 笔）、超卖反弹（+0.062%，46926 笔）两个入口
 *   两段同向低于全信号均值，合计占信号池 45%。
 * 【要回答】把它们从信号池里删掉，剩下的池子是否明显变好？
 *   同时对比：只留最好的 MACD金叉 入口，会怎样？
 *
 * 【口径】与 probe-oos / probe-entry 完全一致（COOLDOWN=10，一字板剔除，扣 0.202%）。
 * 【注意】这里只是"在已有信号集合上做子集筛选"，**不是**重跑 classifySignalTag——
 *   因为标签有优先级（首个命中者胜），删掉一个入口后，原本被它"抢走"的样本会落到后面的标签上。
 *   所以本模拟给出的"剩余池"是**下界估计**（真实情况会略好，因为落下来的样本可能更好）。
 * ⚠️ 要拿准确数字必须改 classifySignalTag 后重跑，属下一步。
 *
 * 跑法：node scripts/probe-entry-sim.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENTRY_REPORTS_DIR = path.join(ROOT, '..', 'reports');
const SPLIT = '2025-05-01';

/* 复用 probe-entry 的逐笔结果 —— 若不存在，提示先跑它 */
const tmpFile = path.join(ROOT, '_cache', 'entry-trades.json');
if (!fs.existsSync(tmpFile)) {
  console.log('缺少 _cache/entry-trades.json，请先运行 probe-entry.mjs（带落盘）');
  process.exit(1);
}
const dump = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
const rows = dump.rows.map((r) => ({ code: r[0], day: r[1], ret: r[2], tag: r[3] }));

const mean = (a) => a.length ? a.reduce((x, t) => x + t.ret, 0) / a.length : NaN;
const rate = (a) => a.length ? (a.filter((t) => t.ret > 0).length / a.length) * 100 : NaN;
const f = (v, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '--');

const OOS = rows.filter((t) => t.day < SPLIT);
const IN = rows.filter((t) => t.day >= SPLIT);
const BAD = new Set(['放量突破', '超卖反弹']);

const L = [];
const out = (x) => { L.push(x); console.log(x); };
out('');
out('# 关掉劣质入口后的信号池质量（下界估计）');
out('');
out('| 池子 | 样本外均值 | 样本外笔数 | 样本内均值 | 样本内笔数 |');
out('|---|---|---|---|---|');
const cases = [
  ['现状：全部信号', (t) => true],
  ['删掉 放量突破+超卖反弹', (t) => !BAD.has(t.tag)],
  ['只删 放量突破', (t) => t.tag !== '放量突破'],
  ['只删 超卖反弹', (t) => t.tag !== '超卖反弹'],
  ['只留 MACD金叉', (t) => t.tag === 'MACD金叉'],
  ['只留 MACD金叉+趋势跟随', (t) => t.tag === 'MACD金叉' || t.tag === '趋势跟随'],
];
for (const [nm, fn] of cases) {
  const o = OOS.filter(fn), i = IN.filter(fn);
  out('| ' + nm + ' | ' + f(mean(o)) + '% | ' + o.length + ' | ' + f(mean(i)) + '% | ' + i.length + ' |');
}
out('');
const cur = [mean(OOS), mean(IN)];
const del = [mean(OOS.filter((t) => !BAD.has(t.tag))), mean(IN.filter((t) => !BAD.has(t.tag)))];
const macd = [mean(OOS.filter((t) => t.tag === 'MACD金叉')), mean(IN.filter((t) => t.tag === 'MACD金叉'))];
out('## 结论');
out('');
out('删掉两个劣质入口：样本外 ' + f(cur[0]) + '% → ' + f(del[0]) + '%（' + f(del[0] - cur[0]) + '）；样本内 ' + f(cur[1]) + '% → ' + f(del[1]) + '%（' + f(del[1] - cur[1]) + '）');
out('');
out('**两段同向改善？→ ' + ((del[0] > cur[0]) === (del[1] > cur[1]) && del[0] > cur[0] ? '是：删掉它们信号池变好，方向明确' : '否：删掉它们并没有让池子变好') + '**');
out('');
out('只留 MACD金叉：样本外 ' + f(macd[0]) + '%（' + Math.round(OOS.filter((t) => t.tag === 'MACD金叉').length / OOS.length * 100) + '% 的样本量）');
out('');
out('> ⚠️ 本结果是**下界估计**：删掉入口后，原本被它抢先命中的样本会落到后续标签上，真实重跑结果应不低于此。');
out('> ⚠️ 票池＝今天存续股（幸存者偏差）；样本外段已作废，仅作回溯诊断。');
out('');

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
fs.writeFileSync(path.join(ENTRY_REPORTS_DIR, 'entry-sim-' + stamp + '.md'), L.join('\n'), 'utf8');
console.log('报告已写入 reports/entry-sim-' + stamp + '.md');
