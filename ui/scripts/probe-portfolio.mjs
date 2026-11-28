/* 持仓监控模块验证：evaluatePosition / summarize / validatePosition / canMoveStop
 *
 * 【为什么必须测】持仓监控给出的是"该不该走"的行动提示，算错会直接导致错误卖出或漏掉止损：
 *   ① 浮亏算错 → 用户以为没亏多少；（必须用实际成本价 × 实际股数）
 *   ② 止损判定用 < 还是 <= → 差一分钱就可能漏报（已跌破止损是灾难性漏报）
 *   ③ 止损护栏写反 → 把"不能往下改"做成"不能往上改"，用户永远移不了保本止损
 *   ④ 汇总把未取到行情的持仓算成 0 → 组合浮亏被稀释（看起来亏得比实际少）
 *
 * 跑法：node scripts/probe-portfolio.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');  // 卡109 补迁：根随仓走，不再硬编码旧仓
const tmp = path.join(ROOT, '_cache', '_portfolio-bundle.mjs');
await build({
  entryPoints: [path.join(ROOT, 'src', 'lib', 'portfolio.ts')],
  outfile: tmp, bundle: true, format: 'esm', platform: 'node', logLevel: 'silent'
});
const P = await import(pathToFileURL(tmp).href);

const ck = [];
const eq = (name, got, want) => {
  const ok = typeof want === 'number' ? Math.abs(got - want) < 0.01 : got === want;
  ck.push([ok, name, 'got=' + got + ' want=' + want]);
};
const truthy = (name, got) => ck.push([!!got, name, 'got=' + JSON.stringify(got)]);

const base = { id: 'x', code: '600000', name: '浦发银行', cost: 10, shares: 1000, stopLoss: 9.2, openedAt: Date.now() };

/* 1) 基本盈亏：成本 10、1000 股、现价 11 → 浮盈 1000 元、+10% */
{
  const s = P.evaluatePosition(base, 11);
  eq('1.浮盈金额=1000', s.pnl, 1000);
  eq('1.浮盈比例=+10%', s.pnlPct, 10);
  eq('1.市值=11000', s.value, 11000);
  eq('1.触发保本提示（≥8%）', s.level, 'profit');
}
/* 2) 浮亏：现价 9.5 → 亏 500 元、−5% */
{
  const s = P.evaluatePosition(base, 9.5);
  eq('2.浮亏金额=-500', s.pnl, -500);
  eq('2.浮亏比例=-5%', s.pnlPct, -5);
}
/* 3) 已跌破止损：止损 9.2，现价 9.2（等于）→ 必须判"已跌破"（用 <=，不能用 <） */
{
  eq('3.现价=止损价即触发', P.evaluatePosition(base, 9.2).stopped, true);
  eq('3.级别=stop', P.evaluatePosition(base, 9.2).level, 'stop');
  eq('3.现价略高于止损=9.21不触发', P.evaluatePosition(base, 9.21).stopped, false);
}
/* 4) 接近止损：止损 9.2，现价 9.25 → 距止损 +0.54% → near */
{
  const s = P.evaluatePosition(base, 9.25);
  eq('4.距止损%≈+0.54', Number(s.toStopPct.toFixed(2)), 0.54);
  eq('4.级别=near', s.level, 'near');
  truthy('4.提示里有止损价', s.text.includes('9.20'));
}
/* 5) 距止损超过 1% → normal */
{
  eq('5.现价 9.4 是 normal', P.evaluatePosition(base, 9.4).level, 'normal');
}
/* 6) 无价格：不能算成 0（必须 NaN + 提示），否则组合亏损被稀释 */
{
  const s = P.evaluatePosition(base, NaN);
  eq('6.无价格 pnl=NaN', Number.isNaN(s.pnl), true);
  truthy('6.有提示文案', s.text.includes('行情未取到'));
}
/* 7) 无止损价：不判 stop，toStopPct=NaN */
{
  const s = P.evaluatePosition({ ...base, stopLoss: NaN }, 11);
  eq('7.无止损不触发', s.stopped, false);
  eq('7.距止损=NaN', Number.isNaN(s.toStopPct), true);
}
/* 8) 汇总：两盈一亏（其中 1 只已跌破止损）
 *   注意 B 特意设成"现价恰好等于止损价"：按 <= 规矩它**也算触发**。
 *   这里单独断言这一条，防止有人把 <= 改成 < 而没人发现（等于止损价不报=灾难性漏报）。 */
{
  const pos = [
    { ...base, code: 'A', cost: 10, shares: 1000, stopLoss: 9.2 },   // 现价 11 → +1000
    { ...base, code: 'B', cost: 20, shares: 500, stopLoss: 18 },     // 现价 18 → -1000 且"等于止损价"即触发
    { ...base, code: 'C', cost: 5, shares: 2000, stopLoss: 4.6 }     // 现价 4.5 → -1000 + 已跌破
  ];
  const priceMap = { A: 11, B: 18.1, C: 4.5 };
  const { summary, states } = P.summarize(pos, (c) => priceMap[c]);
  eq('8.只数=3', summary.count, 3);
  eq('8.总浮动=-950（A+1000 / B-950 / C-1000）', summary.pnl, -950);
  eq('8.跌破止损数=1', summary.stoppedCount, 1);
  eq('8.接近止损数=1（B 距止损 0.56%）', summary.nearCount, 1);
  eq('8.警示数=跌破1+接近1=2', summary.alerts, 2);
  eq('8.总成本=30000', summary.cost, 30000);
  eq('8.总市值=29050', summary.value, 29050);
  eq('8.盈亏%≈-3.17', Number(summary.pnlPct.toFixed(2)), -3.17);
  eq('8.每只都返回了状态', states.length, 3);
}
/* 8b) 现价恰好等于止损价 → 必须计入"已跌破"（<= 不是 <） */
{
  const pos = [{ ...base, code: 'B', cost: 20, shares: 500, stopLoss: 18 }];
  const { summary } = P.summarize(pos, () => 18);
  eq('8b.现价=止损价也算跌破', summary.stoppedCount, 1);
}
/* 9) 汇总：行情缺失的持仓不得被算成 0 市值（否则亏损被稀释） */
{
  const pos = [
    { ...base, code: 'A', cost: 10, shares: 1000, stopLoss: 9.2 },
    { ...base, code: 'Z', cost: 100, shares: 1000, stopLoss: 90 }  // 行情取不到
  ];
  const { summary } = P.summarize(pos, (c) => (c === 'A' ? 11 : NaN));
  eq('9.市值只统计取到的（11000，不含 0）', summary.value, 11000);
  eq('9.成本仍是全部（110000）', summary.cost, 110000);
  truthy('9.盈亏%为负（不被稀释）', !Number.isFinite(summary.pnlPct) || summary.pnlPct < 0);
}
/* 10) 录入校验 */
{
  eq('10.正常通过', P.validatePosition({ code: '600000', cost: 10, shares: 1000, stopLoss: 9.2 }).length, 0);
  truthy('10.代码非6位报错', P.validatePosition({ code: '60000', cost: 10, shares: 1000, stopLoss: 9.2 }).length > 0);
  truthy('10.股数<100 报错', P.validatePosition({ code: '600000', cost: 10, shares: 50, stopLoss: 9.2 }).length > 0);
  truthy('10.股数非整手报错', P.validatePosition({ code: '600000', cost: 10, shares: 150, stopLoss: 9.2 }).length > 0);
  truthy('10.止损≥成本报错', P.validatePosition({ code: '600000', cost: 10, shares: 1000, stopLoss: 10 }).length > 0);
  truthy('10.止损>成本报错', P.validatePosition({ code: '600000', cost: 10, shares: 1000, stopLoss: 10.5 }).length > 0);
  truthy('10.买入价0报错', P.validatePosition({ code: '600000', cost: 0, shares: 1000, stopLoss: 9.2 }).length > 0);
}
/* 11) 止损护栏：只能往上移 */
{
  eq('11.往上移允许', P.canMoveStop(9.2, 9.8).ok, true);
  eq('11.持平允许', P.canMoveStop(9.2, 9.2).ok, true);
  eq('11.往下移禁止', P.canMoveStop(9.2, 8.5).ok, false);
  truthy('11.往下移给出理由', /不能把止损往下调/.test(String(P.canMoveStop(9.2, 8.5).reason)));
  eq('11.新止损0禁止', P.canMoveStop(9.2, 0).ok, false);
  eq('11.新止损NaN禁止', P.canMoveStop(9.2, NaN).ok, false);
}
/* 12) 保本移动的典型场景：涨到 11（+10%）后建议移到成本 10 —— 必须允许（10 > 9.2） */
{
  eq('12.移到成本价允许', P.canMoveStop(9.2, 10).ok, true);
}
/* 13) 边界：股数缺失按 0 算，不产生 NaN 金额 */
{
  const s = P.evaluatePosition({ ...base, shares: NaN }, 11);
  eq('13.股数缺失 pnl=0', s.pnl, 0);
  eq('13.股数缺失 value=0', s.value, 0);
}
/* 14) id 生成唯一 */
{
  const a = P.newPositionId(), b = P.newPositionId();
  truthy('14.两次 id 不同', a !== b);
  truthy('14.id 以 p 开头', a.startsWith('p'));
}

let pass = 0;
console.log('');
for (const [ok, name, detail] of ck) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '   ← ' + detail));
  if (ok) pass++;
}
console.log('');
console.log(pass + '/' + ck.length + ' 通过');
console.log('');
console.log('口径备忘：');
console.log('  ① 止损判定用 <=：现价等于止损价即算触发（差一分钱漏报止损是灾难性错误）。');
console.log('  ② 行情缺失记 NaN 并单列，**不参与市值汇总** —— 否则组合浮亏被稀释，看着亏得比实际少。');
console.log('  ③ 止损只许往上移：往下调需要显式确认（放宽止损是账户头号杀手）。');
if (pass !== ck.length) process.exit(1);
