/* 风控模块 —— 全项目唯一真源。
 *
 * 【为什么要有它】用户（2026-10-01）问"如何写风控"，并确认"你的建议就是我的选择"。
 *   背景：本产品的技术面信号**没有超额能力**（超额 −0.11%/笔，见《这套信号到底行不行》）。
 *   所以风控在这里的作用**不是"提高收益"，而是"保证一次判断失误不致命"**——
 *   它是保命工具，不是赚钱工具。所有数字都不依赖"信号准不准"。
 *
 * 【两个必须分清的概念】
 *   A. 单笔风控：一只票买多少、止损放哪 —— 纯数学，确定有效。
 *   B. 组合风控：总共能亏多少、同时持几只 —— 也是纯数学。
 *   本模块只做 A 与 B；**不做"仓位优化/凯利公式"**——
 *   凯利公式的前提是"有正期望优势"，本产品没有优势，算出来的最优仓位是 0（不买），
 *   所以精细的仓位优化在这里没有意义。这条写死在此，防止后人加。
 *
 * 【默认参数是怎么来的】见 DEFAULT_RISK_RULES 的逐项注释。核心逻辑：
 *   单笔最多亏总资金 1.5%（20 万本金 ⇒ 3000 元）→ 亏一笔不影响心态；
 *   同时最多持 8 只、单只最多 15% → 全部打止损也只亏总资金约 5%。
 *
 * 【A 股现实约束（必须处理，否则数字是假的）】
 *   ① 必须整手买（1 手 = 100 股）→ 计算必须向下取整到手，剩余现金不能用。
 *   ② 跌停卖不出去 → "最大亏损"是理想值；一字跌停时实际亏损会突破止损线。
 *      所以单只仓位上限特意保守（15%），这是"卖不出去也能活"的余量。
 */

/* 【任务卡111 · P0-1】本金只有一个来源：`humanize.DEFAULT_CAPITAL_BASE`（= `ss_capital_base`，20 万）。
 *   旧版本这里写死 200000（2026-10-01 用户当时给的口径），结论卡却按 30 万折算 ⇒ 同屏两个本金。
 *   ⇒ 现在默认值直接引用那一处；风控页改本金时写回同一个键（见 RiskPanel.update）。
 *   ⚠️ 只改「基数」，maxPerStock / maxTotalRisk 这些**比例**一个字没动 —— 预算公式不动。 */
import { DEFAULT_CAPITAL_BASE } from './capitalDefaults';

/* 再导出一次「结论卡那份本金」：让「风控默认 = 结论卡本金」这件事**可被断言**（探针 12b）。
   （原来只 import 不导出 ⇒ 探针只能钉一个写死的数，口径一变就红 —— 这就是它从 11-02 起一直红的原因。） */
export { DEFAULT_CAPITAL_BASE };

/** 风控规则（用户可改，持久化到 localStorage） */export interface RiskRules {
  /** 总资金（元） */
  capital: number;
  /** 单只上限（占总资金比例，0~1）。默认 0.15 */
  maxPerStock: number;
  /** 最多同时持有只数。默认 8 */
  maxPositions: number;
  /** 单笔止损幅度（占买入价比例，0~1）。默认 0.08 = 跌 8% 走 */
  stopLossPct: number;
  /** 总风险预算（占总资金比例，0~1）。默认 0.05 */
  maxTotalRisk: number;
}

/** 默认规则 —— 每一项都写清"为什么是这个数"，改之前先读完 */
export const DEFAULT_RISK_RULES: RiskRules = {
  capital: DEFAULT_CAPITAL_BASE, // 模拟资金 20 万（与结论卡同一来源：humanize.DEFAULT_CAPITAL_BASE）
  maxPerStock: 0.15,    // 单只 15%：一只票极端情况（连续跌停卖不掉）也不伤元气；也是"全亏只亏5%"的组成部分
  maxPositions: 8,      // 最多 8 只：少于 5 只太集中，多于 8 只个人盯不过来（A 股散户通行区间）
  stopLossPct: 0.08,    // 止损 8%：一天跌 8% 通常意味着"判断错了"，再往下就是硬扛
  maxTotalRisk: 0.05    // 总风险 5%：所有持仓同时打止损也只亏 5%（20万→1万），这是"停手复盘"的心理线
};

/** 单只买入计划（算好可直接下单） */
export interface BuyPlan {
  code: string;
  name: string;
  /** 参考买入价（用进场参考价） */
  price: number;
  /** 止损价 */
  stopLoss: number;
  /** 建议买入金额（元） */
  amount: number;
  /** 建议买入股数（已向下取整到 100 股整数倍） */
  shares: number;
  /** 买入后若打到止损，亏损金额（元） */
  riskAmount: number;
  /** 该笔风险占总资金比例 */
  riskPct: number;
  /** 是否因资金/手数不足而买不了 */
  affordable: boolean;
  /** 不可买时的原因 */
  note?: string;
}

/**
 * 给一组候选（按推荐顺序）算出每只买多少、止损放哪。
 *
 * 【算法】
 *   1. 单只金额上限 = min(总资金 × maxPerStock, 总资金 × maxTotalRisk ÷ 止损幅度)
 *      —— 后者保证"一只票打到止损时，亏损不超过总风险预算"
 *   2. 按参考价折算股数，向下取整到 100 股（A 股必须整手）
 *   3. 逐只扣减剩余资金 + 逐只扣减剩余风险预算（见下"为什么两个预算都要逐只扣"）
 *   4. 最多 maxPositions 只
 *
 * 【为什么用 min 取两者较小】两个约束都可能成为瓶颈：
 *   - 资金约束（15%）管的是"押注过度"
 *   - 风险约束（5%预算）管的是"止损幅度大时不能买太多"
 *   例：止损 8%、总资金 20 万、总风险预算 1 万 → 单只金额上限 = 1万 ÷ 8% = 12.5 万，
 *   但被 15%（4.5 万）卡住 → 最终 4.5 万。若某票止损幅度 20%，则风险约束给出 7.5 万，
 *   仍被 4.5 万卡住。只有止损幅度小于 5% 时风险约束才更紧。
 *
 * 【为什么两个预算都要逐只扣（2026-10-01 修）】
 *   初版只逐只扣资金、风险预算只在"单只"上算一遍 → 满 8 只时总风险 = 8 × 2400 = 19200（9.6%），
 *   直接击穿"全部打止损只亏 5%"这条规则本身。**总风险预算必须是累计约束**，否则它就是摆设。
 *   修法：维护 riskLeft = 总风险预算，每只按"这笔会亏多少"扣减，且单只金额再受 riskLeft 约束
 *   → 默认规则下第 5 只就把 5% 预算用完，第 6~8 只自然买不进来（界面会显示"总风险已达上限"）。
 *   ⚠️ 这会让默认规则最多只开 4 只仓（每只 1.5% × 4 ≈ 5%），属于**设计意图**：
 *      "同时持 8 只"是资金分散的上限，"总风险 5%"是保命线，两者冲突时保命线优先。
 */
export function planBuys(
  candidates: { code: string; name: string; price: number; stopLoss: number }[],
  rules: RiskRules
): { plans: BuyPlan[]; usedCapital: number; totalRisk: number; cashLeft: number; riskLeft: number } {
  const cap = Number.isFinite(rules.capital) && rules.capital > 0 ? rules.capital : 0;
  const maxPer = cap * rules.maxPerStock;
  const maxPos = Math.max(1, Math.floor(rules.maxPositions));
  const slPct = rules.stopLossPct > 0 && rules.stopLossPct < 1 ? rules.stopLossPct : 0.08;
  const riskBudget = cap * rules.maxTotalRisk;
  // 单只金额上限：资金约束 与 风险预算约束 取小
  const perCap = Math.min(maxPer, slPct > 0 ? riskBudget / slPct : maxPer);

  const plans: BuyPlan[] = [];
  let cash = cap;
  let riskLeft = riskBudget;

  for (const c of candidates.slice(0, maxPos)) {
    const price = c.price;
    const stop = c.stopLoss;
    if (!Number.isFinite(price) || price <= 0) {
      plans.push({ code: c.code, name: c.name, price, stopLoss: stop, amount: 0, shares: 0, riskAmount: 0, riskPct: 0, affordable: false, note: '没有可用价格' });
      continue;
    }
    // 该票每股亏多少（止损价可能来自支撑位，比规则里的 8% 更准）
    const hasStop = Number.isFinite(stop) && stop > 0 && stop < price;
    const lossPerShare = hasStop ? price - stop : price * slPct;
    // 单只金额上限：还要满足"这笔的风险不超过剩余风险预算"
    const riskCapAmount = lossPerShare > 0 ? riskLeft / (lossPerShare / price) : cash;
    const budget = Math.min(perCap, cash, riskCapAmount);
    // 向下取整到手（100 股）
    let shares = Math.floor(budget / (price * 100)) * 100;
    /* 【为什么"钱还够 1 手"也不一定买】保命型风控不追求把子弹打光。
     *   场景：剩 80 元风险预算，10 元票止损 8% → 还能买 1 手（占 4000 元、风险 320 元）。
     *   这样开出来的仓位只有标准仓位的 1/7，既起不到分散作用、也没法有效止损（1 手跌 8% 才亏 320），
     *   却把最后一点风险预算吃掉、让后面真正的好票开不出来 —— 是**负作用**。
     *   所以规则：剩余风险预算不足"标准单只仓位的一半"时，停止开新仓。 */
    const pctStr = (v: number) => {
      const n = Math.round(v * 1000) / 10;
      return Number.isInteger(n) ? String(n) : n.toFixed(1);
    };
    const standardShares = Math.floor(Math.min(perCap, cash) / (price * 100)) * 100;
    const canOpen = shares >= 100 && shares >= Math.max(100, Math.floor(standardShares / 2));
    if (!canOpen) {
      /* 提示要归因正确（否则用户按错误的理由去改规则）：
       *   ① 标准仓位本身就买不起 1 手（如 1700 元的票、单只上限 4.5 万 → 1 手 17 万）
       *      → 这是**资金/单价**问题：要么提高单只上限，要么不碰这只高价股。
       *   ② 标准仓位买得起、只是剩余风险预算被前面的仓位吃掉了 → 这是**风险预算**问题。 */
      const priceTooHigh = standardShares < 100;
      plans.push({
        code: c.code, name: c.name, price, stopLoss: stop, amount: 0, shares: 0, riskAmount: 0, riskPct: 0,
        affordable: false,
        note: priceTooHigh
          ? '按单只上限买不起 1 手（1 手要 ' + (price * 100).toFixed(0) + ' 元）'
          : '剩余风险预算不够开这一笔（再开就超过' + pctStr(rules.maxTotalRisk) + '%总风险上限）'
      });
      continue;
    }
    const amount = shares * price;
    const riskAmount = lossPerShare * shares;
    cash -= amount;
    riskLeft -= riskAmount;
    plans.push({
      code: c.code, name: c.name, price, stopLoss: stop,
      amount, shares, riskAmount,
      riskPct: cap > 0 ? (riskAmount / cap) * 100 : 0,
      affordable: true,
      note: hasStop ? undefined : '止损价缺失，按 ' + pctStr(slPct) + '% 估算'
    });
  }

  const usedCapital = plans.reduce((a, p) => a + p.amount, 0);
  const totalRisk = plans.reduce((a, p) => a + p.riskAmount, 0);
  return { plans, usedCapital, totalRisk, cashLeft: cap - usedCapital, riskLeft: riskBudget - totalRisk };
}

/**
 * 单笔建议股数 —— 「**只看这一只**，该买多少股」（2026-10-15 甲方新加）。
 *
 * 【为什么与 planBuys 并存（两个数回答两个真问题）】
 *   · 本函数（单笔）：**不看同批别的票** —— "这只单看该买多少"。
 *     口径 = min(单只上限 × 总资金 ÷ 现价, 总风险预算 ÷ (买入价 − 止损价))，向下取整 100 股。
 *   · planBuys（本次）：**受这批票相互消耗** —— "一起买时这只实际能开多少"。
 *   前者是"这一只的仓位上限"，后者才是"今天真正能下的单"（受总资金与总风险预算累计约束）。
 *   ⚠️ 单笔值**不可叠加**：N 只票各按单笔值满仓，总仓位与总风险都会超预算 ——
 *      真正下单的额度由 planBuys 那条线（含逐只扣减）管，单笔值只作参考上限。
 *
 * 【两个约束分别管什么】（甲方原话：预算管总风险，止损距离管单笔风险）
 *   · 单只上限 × 总资金 ÷ 现价   → 押注不过度（一只票最多占多少仓）
 *   · 总风险预算 ÷ (买入价−止损价) → 打到止损亏的钱不超过总风险预算
 *   两者取小 ⇒ 两个瓶颈都守得住（与 planBuys 第 1 层 perCap 同一句取小，但**不扣前票消耗**）。
 *
 * 【缺失怎么处理】价格无效 → 返回 null（界面整项隐藏，不摆 0）；
 *   止损价缺失 → 按规则 stopLossPct 估算（与 planBuys 同一口径），并标 estimatedStop 供界面注明。
 */
export function singleTradeShares(
  price: number,
  stopLoss: number,
  rules: RiskRules
): { shares: number; amount: number; riskAmount: number; estimatedStop: boolean } | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  const cap = Number.isFinite(rules.capital) && rules.capital > 0 ? rules.capital : 0;
  const slPct = rules.stopLossPct > 0 && rules.stopLossPct < 1 ? rules.stopLossPct : 0.08;
  const hasStop = Number.isFinite(stopLoss) && stopLoss > 0 && stopLoss < price;
  const lossPerShare = hasStop ? price - stopLoss : price * slPct; // 每股止损亏损（元）
  if (!(lossPerShare > 0)) return null;
  const sharesByPosition = (cap * rules.maxPerStock) / price;     // 仓位约束给出的股数
  const sharesByRisk = (cap * rules.maxTotalRisk) / lossPerShare; // 风险约束给出的股数
  // 取小 + 向下取整到手（A 股 1 手 = 100 股）
  const shares = Math.floor(Math.min(sharesByPosition, sharesByRisk) / 100) * 100;
  return {
    shares,
    amount: shares * price,
    riskAmount: lossPerShare * shares,
    estimatedStop: !hasStop
  };
}

/** 规则自查：返回被夹到边界的项，用于界面提示"你有个数不太合理" */
export function auditRules(rules: RiskRules): string[] {
  const w: string[] = [];
  if (!(rules.capital > 0)) w.push('总资金必须大于 0');
  if (rules.maxPerStock <= 0 || rules.maxPerStock > 1) w.push('单只上限应在 0~100% 之间');
  if (rules.maxPositions < 1) w.push('持仓只数至少 1 只');
  if (rules.stopLossPct <= 0 || rules.stopLossPct >= 0.5) w.push('止损幅度应在 0~50% 之间（更宽就没有风控意义了）');
  if (rules.maxTotalRisk <= 0 || rules.maxTotalRisk > 0.5) w.push('总风险预算应在 0~50% 之间');
  if (rules.maxPerStock * rules.maxPositions < 1) {
    const cover = Math.round(rules.maxPerStock * rules.maxPositions * 1000) / 10;
    w.push('单只上限 × 持仓只数 = ' + (Number.isInteger(cover) ? String(cover) : cover.toFixed(1)) + '%，低于 100% → 你永远不会满仓（这可能是有意的，也可能是填错了）');
  }
  return w;
}

/**
 * 手动加进风控名单的股票 → 转成 planBuys 能吃的一行（2026-10-01 新增）。
 *
 * 【为什么要单独一个函数，不直接在界面里拼】三件事必须有唯一真源：
 *   ① **止损价怎么算**：用户手动加票时只给了代码，止损价得由规则推（price × (1 − stopLossPct)）。
 *      若这里手写一遍、荐股页再手写一遍，两边会算出差 1 分钱的止损价（本项目老毛病）。
 *   ② **取整到分**：A 股报价精确到 0.01 元，JS 浮点会给出 9.200000000000001 这种数，
 *      直接显示/参与计算都会脏。统一在这里取到 2 位小数再转数字。
 *   ③ **买不到价就不能算**：没有现价（停牌/新股/取数失败）时必须明确标出来，
 *      不能让 0 元的价格混进去算出一个"买 0 股"的假计划。
 *
 * @param entries 手动名单（代码 + 名称 + 现价；现价可能缺失）
 * @param rules   当前风控规则（用 stopLossPct 推止损）
 */
export function toManualCandidates(
  entries: { code: string; name: string; price: number }[],
  rules: RiskRules
): { code: string; name: string; price: number; stopLoss: number }[] {
  const slPct = rules.stopLossPct > 0 && rules.stopLossPct < 1 ? rules.stopLossPct : 0.08;
  return entries.map((e) => ({
    code: e.code,
    name: e.name,
    price: e.price,
    // 止损按规则推；价格缺失时给 NaN（planBuys 会识别成"没有可用价格"，而不是算成 0 元票）
    stopLoss:
      Number.isFinite(e.price) && e.price > 0
        ? Number((e.price * (1 - slPct)).toFixed(2))
        : NaN
  }));
}
