/* 持仓监控 —— 「我买了这几只，现在该不该走」。
 *
 * 【为什么要有它】2026-10-01 用户问题链的最后一环：
 *   「面对这么多股票，在有限资金内我不可能全部去买，肯定会去挑几个，这个挑的策略和动作如何做到完美」。
 *   前几轮的结论是：挑（打分排序）没有能力（probe-unverified：技术分反着排更好）。
 *   所以能真正改善结果的只剩两头：**买之前管住仓位（风控页已做）**、
 *   **买之后管住离场（本模块）**。这一条与"信号准不准"无关 —— 它是纪律，不是预测。
 *
 * 【这一层的价值不依赖预测能力】买入后能不能赚钱取决于行情，你控制不了；
 *   但"亏到哪走""赚到哪走"是你**此刻就能定死**的。铁律：
 *   - 止损纪律不因"再等等看"而移动；
 *   - 止损位**只允许往盈利方向移**（保本移动），绝不允许往亏损方向放宽。
 *     放宽止损是账户头号杀手，所以本模块把"往下改止损"做成**需要显式确认**的操作。
 *
 * 【诚实线】
 *   - 本模块给的是**纪律执行提示**，不是"该不该卖"的预测。触发止损 ≠ 事后一定更低。
 *   - 跌停/停牌时卖不出去 → 触发提示不等于能成交。"已跌破止损"是事实，"能不能卖掉"是另一件事。
 *   - 不做"网格/加仓/摊平"建议：没有优势的前提下加仓只会放大风险。
 */

/** 一条持仓记录（用户手动录入；本地持久化） */
export interface Position {
  id: string;
  code: string;
  name: string;
  /** 实际买入价（成交价，不是参考价） */
  cost: number;
  /** 持有股数（整手） */
  shares: number;
  /** 计划止损价（建仓时定死；只能往盈利方向移） */
  stopLoss: number;
  /** 建仓时间（ms） */
  openedAt: number;
  /** 买入理由/来源（"荐股第 2 只""自己选"），仅用于回顾，不参与判断 */
  note?: string;
}

/** 一只持仓的实时状态（由 evaluate 算出） */
export interface PositionState {
  /** 现价 */
  price: number;
  /** 浮动盈亏金额（元） */
  pnl: number;
  /** 浮动盈亏比例 % */
  pnlPct: number;
  /** 市值（元） */
  value: number;
  /** 当前离止损价还有多少 %（负数=已跌破） */
  toStopPct: number;
  /** 警示级别 */
  level: 'stop' | 'near' | 'profit' | 'normal';
  /** 一句话状态（人话） */
  text: string;
  /** 是否已跌破止损 */
  stopped: boolean;
}

/** 距止损多近算"快到止损了"（占买入价百分比）—— 1% 以内提醒 */
const NEAR_STOP_PCT = 1;
/** 盈利多少算"可以考虑移动止损到保本"（%）—— 8% 与默认止损幅度对称 */
const BREAKEVEN_TRIGGER_PCT = 8;

/* 【两条判定的口径备忘 —— 改这里之前先读完，别凭直觉改】
 * ① 止损判定用 `<=`（等于即触发），**不是 `<`**。
 *    用 `<` 时"现价恰好等于止损价"不报警 —— 差一分钱漏报止损是灾难性漏报：
 *    用户以为还有一天可以想，实际当天就该走。宁可早报一次，不可漏报一次。
 * ② 行情缺失时 pnl/value 记 **NaN，不记 0**，且 NaN 不参与市值汇总（见 summarize）。
 *    若按 0 算，组合市值会凭空少一块、浮亏被稀释 —— 界面会显示"亏得比实际少"，
 *    而这正是用户最容易被误导的地方。
 * 这两条各有断言守着（scripts/audit.mjs 的 C15 + scripts/probe-portfolio.mjs）。 */

export function evaluatePosition(p: Position, price: number): PositionState {
  const valid = Number.isFinite(price) && price > 0 && Number.isFinite(p.cost) && p.cost > 0;
  if (!valid) {
    return {
      price,
      pnl: NaN,
      pnlPct: NaN,
      value: NaN,
      toStopPct: NaN,
      level: 'normal',
      text: '行情未取到，稍后重试',
      stopped: false
    };
  }
  const shares = Number.isFinite(p.shares) && p.shares > 0 ? p.shares : 0;
  const pnl = (price - p.cost) * shares;
  const pnlPct = (price / p.cost - 1) * 100;
  const value = price * shares;
  const hasStop = Number.isFinite(p.stopLoss) && p.stopLoss > 0;
  const toStopPct = hasStop ? (price / p.stopLoss - 1) * 100 : NaN;
  const stopped = hasStop && price <= p.stopLoss;

  let level: PositionState['level'] = 'normal';
  let text = '';
  if (stopped) {
    level = 'stop';
    text = '已跌破止损价 ' + p.stopLoss.toFixed(2) + '，按纪律应当离场';
  } else if (hasStop && toStopPct <= NEAR_STOP_PCT) {
    level = 'near';
    text = '已接近止损价 ' + p.stopLoss.toFixed(2) + '（还差 ' + toStopPct.toFixed(2) + '%），盯紧';
  } else if (pnlPct >= BREAKEVEN_TRIGGER_PCT) {
    level = 'profit';
    text = '已盈利 ' + pnlPct.toFixed(1) + '%，可考虑把止损移到成本价 ' + p.cost.toFixed(2) + '（保本）';
  } else {
    text = pnlPct >= 0 ? '正常持有中（浮盈 ' + pnlPct.toFixed(1) + '%）' : '正常持有中（浮亏 ' + pnlPct.toFixed(1) + '%）';
  }
  return { price, pnl, pnlPct, value, toStopPct, level, text, stopped };
}

/** 组合层面的汇总 */
export interface PortfolioSummary {
  /** 持仓只数 */
  count: number;
  /** 总市值 */
  value: number;
  /** 总成本 */
  cost: number;
  /** 总浮动盈亏（元） */
  pnl: number;
  /** 总浮动盈亏 % */
  pnlPct: number;
  /** 已跌破止损的只数 */
  stoppedCount: number;
  /** 接近止损的只数 */
  nearCount: number;
  /** 触发的警示条数（给界面做红点/角标） */
  alerts: number;
}

export function summarize(
  positions: Position[],
  priceOf: (code: string) => number
): { summary: PortfolioSummary; states: { p: Position; s: PositionState }[] } {
  const states = positions.map((p) => ({ p, s: evaluatePosition(p, priceOf(p.code)) }));
  let value = 0;
  let cost = 0;
  let pnl = 0;
  let pricedCount = 0;
  let stoppedCount = 0;
  let nearCount = 0;
  for (const { p, s } of states) {
    if (Number.isFinite(s.value)) value += s.value;
    if (Number.isFinite(s.value)) pricedCount++;
    if (Number.isFinite(p.cost) && Number.isFinite(p.shares)) cost += p.cost * p.shares;
    if (Number.isFinite(s.pnl)) pnl += s.pnl;
    if (s.level === 'stop') stoppedCount++;
    if (s.level === 'near') nearCount++;
  }
  const hasPositions = positions.length > 0;
  const allPriced = hasPositions && pricedCount === positions.length;
  return {
    summary: {
      count: positions.length,
      value: !hasPositions || pricedCount > 0 ? value : NaN,
      cost,
      pnl: !hasPositions || pricedCount > 0 ? pnl : NaN,
      pnlPct: allPriced && cost > 0 ? (value / cost - 1) * 100 : NaN,
      stoppedCount,
      nearCount,
      alerts: stoppedCount + nearCount
    },
    states
  };
}

/** 校验一条持仓是否可录入，返回错误原因（空数组=通过） */
export function validatePosition(p: Partial<Position>): string[] {
  const errs: string[] = [];
  if (!p.code || !/^\d{6}$/.test(p.code)) errs.push('股票代码应是 6 位数字');
  if (!Number.isFinite(p.cost) || (p.cost as number) <= 0) errs.push('买入价要大于 0');
  if (!Number.isFinite(p.shares) || (p.shares as number) < 100) errs.push('股数至少 100 股（A 股一手起买）');
  else if ((p.shares as number) % 100 !== 0) errs.push('股数必须是 100 的整数倍（A 股按手交易）');
  if (!Number.isFinite(p.stopLoss) || (p.stopLoss as number) <= 0) errs.push('止损价要大于 0');
  else if (Number.isFinite(p.cost) && (p.stopLoss as number) >= (p.cost as number)) {
    errs.push('止损价必须低于买入价（否则一买入就已经"触发止损"）');
  }
  return errs;
}

/** 改止损价时的护栏：只允许往盈利方向（往上）移 */
export function canMoveStop(oldStop: number, newStop: number): { ok: boolean; reason?: string } {
  if (!Number.isFinite(newStop) || newStop <= 0) return { ok: false, reason: '止损价要大于 0' };
  if (newStop < oldStop) {
    return {
      ok: false,
      reason:
        '不能把止损往下调（' + oldStop.toFixed(2) + ' → ' + newStop.toFixed(2) + '）。' +
        '放宽止损会让原本该走的一笔变成大亏，这是账户最主要的亏损来源。' +
        '如果确实要改，请先想清楚：你是在执行纪律，还是在给自己找理由不止损？'
    };
  }
  return { ok: true };
}

/** 生成一条持仓的 id */
export function newPositionId(): string {
  return 'p' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
}
