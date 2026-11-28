/* 风控模块验证：planBuys / auditRules 的边界与算数正确性。
 *
 * 【为什么必须测】风控算错比不写更危险 —— 用户会照着错误的数字下单。
 *   易错点：① 手数必须向下取整到 100 股 ② 资金必须逐只扣减、不能超支
 *           ③ 单只金额上限是"资金约束"与"风险预算约束"取小 ④ 止损价缺失时的兜底
 *
 * 跑法：node scripts/probe-risk.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');  // 卡109 补迁：根随仓走，不再硬编码旧仓
const tmp = path.join(ROOT, '_cache', '_risk-bundle.mjs');
await build({
  entryPoints: [path.join(ROOT, 'src', 'lib', 'risk.ts')],
  outfile: tmp, bundle: true, format: 'esm', platform: 'node', logLevel: 'silent'
});
const R = await import(pathToFileURL(tmp).href);

const ck = [];
const eq = (name, got, want) => {
  const ok = typeof want === 'number' ? Math.abs(got - want) < 0.01 : got === want;
  ck.push([ok, name, 'got=' + got + ' want=' + want]);
};

const rules = { capital: 200000, maxPerStock: 0.15, maxPositions: 8, stopLossPct: 0.08, maxTotalRisk: 0.05 };
// 单只金额上限 = min(200000*0.15=30000, 200000*0.05/0.08=125000) = 30000

/* 1) 单只 3 万上限、整手取整：10 元的票 → 30000/1000 = 30 手 = 3000 股 */
{
  const { plans } = R.planBuys([{ code: 'A', name: '甲', price: 10, stopLoss: 9.2 }], rules);
  const p = plans[0];
  eq('1.单只金额（10元票）', p.amount, 30000);
  eq('1.股数=3000（整手）', p.shares, 3000);
  eq('1.每笔风险=2400（8%）', p.riskAmount, 2400);
  eq('1.风险占比=1.2%', p.riskPct, 1.2);
  eq('1.可买', p.affordable, true);
}
/* 2) 非整手价：7.77 元 → 30000/777 = 38.6 → 38 手 = 3800 股 */
{
  const { plans } = R.planBuys([{ code: 'A', name: '甲', price: 7.77, stopLoss: 7.15 }], rules);
  eq('2.股数向下取整(7.77元)', plans[0].shares, 3800);
  eq('2.金额=29526', plans[0].amount, 29526);
}
/* 3) 累计风险预算：5% = 1 万，单只 2400 → 只能开 4 只（第 5 只只剩 400 预算，开不出 1 手）
 *    —— 这是 2026-10-01 修掉的 bug：初版风险预算只在单只上生效，满 8 只会开成 9.6% 总风险 */
{
  const cands = Array.from({ length: 8 }, (_, i) => ({ code: 'A' + i, name: '甲' + i, price: 10, stopLoss: 9.2 }));
  const { plans, usedCapital, cashLeft, totalRisk, riskLeft } = R.planBuys(cands, rules);
  const bought = plans.filter((p) => p.affordable);
  eq('3.风险预算只够开 4 只（5%/1.5%）', bought.length, 4);
  eq('3.已用资金=120000', usedCapital, 120000);
  eq('3.剩余现金=80000', cashLeft, 80000);
  eq('3.总风险=9600（4×2400）', totalRisk, 9600);
  eq('3.剩余风险=400', riskLeft, 400);
  // 第 5 只钱够但风险预算不够 → 标不可买并说明原因
  eq('3.第5只买不了', plans[4] && plans[4].affordable, false);
  eq('3.第5只说明是风险预算', String((plans[4] || {}).note || '').includes('风险预算'), true);
}
/* 4) 持仓只数上限生效（放宽预算让只数成为唯一瓶颈） */
{
  const cands = Array.from({ length: 20 }, (_, i) => ({ code: 'B' + i, name: '乙' + i, price: 5, stopLoss: 4.6 }));
  const { plans } = R.planBuys(cands, { ...rules, maxPositions: 3, maxTotalRisk: 1 });
  eq('4.只输出 3 只', plans.length, 3);
}
/* 5) 止损幅度很大时，风险预算约束生效 */
{
  // 止损 25%（止损价 7.5）：单只上限 = min(30000, 10000/0.25=40000) = 30000 → 仍是资金约束
  const { plans } = R.planBuys([{ code: 'C', name: '丙', price: 10, stopLoss: 7.5 }], rules);
  eq('5.止损25%仍按3万上限', plans[0].amount, 30000);
  eq('5.每笔风险=7500（按止损价算）', plans[0].riskAmount, 7500);
}
/* 6) 止损幅度很小时，风险预算更紧：止损 2%（止损价 9.8）
 *    单只上限 = min(30000, 10000/0.02=500000) = 30000，仍资金约束。
 *    真正更紧的情形：maxPerStock 提高 + 止损很小 */
{
  const tight = { ...rules, maxPerStock: 0.5 }; // 单只 50% = 10 万
  // 单只上限 = min(100000, 10000/0.02=500000) = 100000 → 仍资金约束（因为止损小，风险天然低）
  const { plans } = R.planBuys([{ code: 'D', name: '丁', price: 10, stopLoss: 9.8 }], tight);
  eq('6.小止损时按资金上限', plans[0].amount, 100000);
  eq('6.每笔风险仅=2000', plans[0].riskAmount, 2000);
}
/* 7) 止损价缺失 → 用规则里的 8% 兜底，并带提示 */
{
  const { plans } = R.planBuys([{ code: 'E', name: '戊', price: 10, stopLoss: NaN }], rules);
  eq('7.兜底风险按8%', plans[0].riskAmount, 2400);
  eq('7.有兜底提示', typeof plans[0].note === 'string' && plans[0].note.length > 0, true);
}
/* 8) 价格缺失 → 不可买 + 说明 */
{
  const { plans } = R.planBuys([{ code: 'F', name: '己', price: NaN, stopLoss: 9 }], rules);
  eq('8.无价格不可买', plans[0].affordable, false);
  eq('8.有说明', plans[0].note, '没有可用价格');
}
/* 9) 高价股买不起 1 手：茅台 1700 元 → 1 手 17 万，超过单只 3 万上限 */
{
  const { plans } = R.planBuys([{ code: '600519', name: '贵州茅台', price: 1700, stopLoss: 1564 }], rules);
  eq('9.买不起1手', plans[0].affordable, false);
  eq('9.提示1手要多少钱', plans[0].note.includes('170000'), true);
}
/* 10) 总风险统计（预算放宽到 100%，让总风险只受只数×金额约束） */
{
  const cands = Array.from({ length: 6 }, (_, i) => ({ code: 'G' + i, name: '庚' + i, price: 10, stopLoss: 9.2 }));
  const { totalRisk } = R.planBuys(cands, { ...rules, maxTotalRisk: 1 });
  eq('10.总风险=14400（6×2400）', totalRisk, 14400);
}
/* 11) 规则自查 */
{
  eq('11.正常规则无告警', R.auditRules(rules).length, 0);
  const bad = R.auditRules({ ...rules, maxPositions: 0 });
  eq('11.只数0要告警', bad.length > 0, true);
  const warn2 = R.auditRules({ ...rules, maxPerStock: 0.1, maxPositions: 5 }); // 0.1*5=50% 永远不满仓
  eq('11.仓位利用率低要提示', warn2.some((s) => s.includes('永远不会满仓')), true);
}
/* 12) 默认规则本身合理 */
{
  /* 【2026-11-04 巡检修·断言跟口径走，不是代码错】
   *   卡111 P0-1 当时把默认本金改成 30 万（结论卡 `ss_capital_base` 那时是 30 万），本断言也跟着改成 300000。
   *   但 **2026-11-02 甲方「所有资金统一 20 万」** ⇒ 真源 `humanize.DEFAULT_CAPITAL_BASE` 已改成 200_000，
   *   并加了「一次性重置」把旧浏览器里存的 30 万覆盖成 20 万（`ss_capital_base_reset_20261102`），
   *   结论卡与风控页现在同源 ⇒ **代码是对的、探针过时**（这一条从 11-02 起就一直红，掩盖真缺陷）。
   *   ⇒ 本行期望值改回 200000（依据：甲方 2026-11-02 口径 + 真源常量），**不是放宽断言**；
   *     另加一条「与结论卡同源」断言，锁住「风控默认值 = 真源那个数」这件事本身。 */
  eq('12.默认资金=20万（甲方 2026-11-02「所有资金统一 20 万」）', R.DEFAULT_RISK_RULES.capital, 200000);
  eq('12b.默认资金与结论卡同源（= humanize.DEFAULT_CAPITAL_BASE）', R.DEFAULT_RISK_RULES.capital, R.DEFAULT_CAPITAL_BASE);
  eq('12.默认规则无告警', R.auditRules(R.DEFAULT_RISK_RULES).length, 0);
  // 默认下 8 只 10 元票：受总风险预算 5%（1.5 万）约束 → 只开 4 只，总风险 14400（4.8%），不越线
  const cands = Array.from({ length: 8 }, (_, i) => ({ code: 'H' + i, name: '辛' + i, price: 10, stopLoss: 9.2 }));
  const { totalRisk, plans } = R.planBuys(cands, R.DEFAULT_RISK_RULES);
  eq('12.满仓总风险不越 5% 预算', totalRisk <= R.DEFAULT_RISK_RULES.capital * 0.05, true);
  eq('12.默认下开 4 只', plans.filter((p) => p.affordable).length, 4);
}

/* 13) 手动名单 → 候选（toManualCandidates，2026-10-01 新增）
 *     【为什么必须测】用户手动加票时只给代码，止损价是**规则推出来的**。
 *       推错 1 分钱就会和荐股页的数字打架（本项目老毛病：一个数两个来源）。 */
{
  const rules = { ...R.DEFAULT_RISK_RULES }; // 止损 8%
  const out = R.toManualCandidates(
    [{ code: '000001', name: '平安银行', price: 10 }],
    rules
  );
  eq('13.一只进一只出', out.length, 1);
  eq('13.止损 = 10 × (1−8%) = 9.2', out[0].stopLoss, 9.2);
  eq('13.止损低于买入价', out[0].stopLoss < out[0].price, true);
  // 取整到分：JS 浮点会给出 9.200000000000001 这类数
  eq('13.价格取到 2 位小数（无浮点垃圾）', String(out[0].stopLoss).split('.')[1]?.length ?? 0, 1);

  // 止损幅度改了，推出来的止损也要跟着改
  const out2 = R.toManualCandidates([{ code: '000001', name: 'X', price: 100 }], { ...rules, stopLossPct: 0.1 });
  eq('13.止损幅度 10% → 100 的票止损 90', out2[0].stopLoss, 90);

  // 浮点陷阱专测：0.07 这种幅度最容易出 9.3 变 9.299999…
  const out3 = R.toManualCandidates([{ code: '000001', name: 'X', price: 10 }], { ...rules, stopLossPct: 0.07 });
  eq('13.7% 幅度不产生浮点垃圾', out3[0].stopLoss, 9.3);

  // 价格缺失 → 止损必须是 NaN（绝不能算成 0 元票）
  const out4 = R.toManualCandidates([{ code: '000001', name: 'X', price: NaN }], rules);
  eq('13.价格缺失 → 止损 NaN（不许算成 0）', Number.isNaN(out4[0].stopLoss), true);

  // 价格缺失的候选进 planBuys 必须被标成"没有可用价格"，而不是买个 0 股
  const p = R.planBuys(out4, rules);
  eq('13.价格缺失的票不可买', p.plans[0].affordable, false);
  eq('13.价格缺失给出原因', /没有可用价格/.test(String(p.plans[0].note)), true);
}

/* 14) 两份名单共用一笔预算 —— 这是本轮最重要的一条
 *     【为什么必须测】若两块各按满仓 20 万算，合起来就是 40 万、总风险翻倍。
 *       这不是显示问题，是**真会亏钱**的地方。 */
{
  const rules = { ...R.DEFAULT_RISK_RULES };
  const picks = [
    { code: '600519', name: 'A', price: 10, stopLoss: 9.2 },
    { code: '600520', name: 'B', price: 20, stopLoss: 18 }
  ];
  const manual = R.toManualCandidates(
    [{ code: '000001', name: 'M1', price: 50 }, { code: '000002', name: 'M2', price: 30 }],
    rules
  );
  // 复刻 RiskPanel 的算法：手动名单接着荐股名单剩下的额度算
  const p1 = R.planBuys(picks, rules);
  const leftCash = rules.capital - p1.usedCapital;
  const leftRisk = rules.capital * rules.maxTotalRisk - p1.totalRisk;
  const p2 = R.planBuys(manual, {
    ...rules,
    capital: Math.max(0, leftCash),
    maxTotalRisk: Math.max(0, leftRisk) / rules.capital
  });
  const used = p1.usedCapital + p2.usedCapital;
  const risk = p1.totalRisk + p2.totalRisk;
  eq('14.合计动用资金不超总资金', used <= rules.capital + 0.01, true);
  eq('14.合计风险不超 5% 预算', risk <= rules.capital * rules.maxTotalRisk + 0.01, true);
  eq('14.手动名单拿到的是"剩下的额度"（不是又一份满仓）', leftCash < rules.capital, true);
  // 极端：荐股名单已把预算吃光 → 手动名单一只都开不出来
  const many = Array.from({ length: 8 }, (_, i) => ({ code: '6005' + i, name: 'P' + i, price: 10, stopLoss: 9.2 }));
  const pa = R.planBuys(many, rules);
  const lb = rules.capital - pa.usedCapital;
  const lr = rules.capital * rules.maxTotalRisk - pa.totalRisk;
  const pb = R.planBuys(manual, {
    ...rules,
    capital: Math.max(0, lb),
    maxTotalRisk: Math.max(0, lr) / rules.capital
  });
  eq('14.荐股吃光预算后手动一只也开不出', pb.plans.filter((x) => x.affordable).length, 0);
  eq('14.且总风险仍不越线', pa.totalRisk + pb.totalRisk <= rules.capital * rules.maxTotalRisk + 0.01, true);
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
console.log('口径备忘（2026-10-01 修）：');
console.log('  ① 总风险预算是**累计**约束 —— 默认规则下 5%/1.5% = 最多开 4 只仓，不是 8 只。');
console.log('     "同时持 8 只"是资金分散上限，"总风险 5%"是保命线，冲突时保命线优先。');
console.log('  ② 跌停卖不出去 → 这里的 riskAmount 是理想值，实际可能突破止损线；');
console.log('     单只仓位上限保守（15%）就是留给这种情形的余量。');
if (pass !== ck.length) process.exit(1);
