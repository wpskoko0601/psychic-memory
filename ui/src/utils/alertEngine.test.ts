/* 条件警报引擎单测（2026-12-01）
 *
 * 三条硬约束变成机器判据：
 *   ① 金叉/死叉只认「最后一根新出」—— 倒数第二根已触发过的不再触发（防历史信号反复弹）
 *   ② 数据不足（bars 太短 / NaN）返回 null，不抛错、不误报
 *   ③ 阈值类（pctGt/pctLt）边界用 >= / <=，与文案「≥ / ≤」一致
 */
import { describe, expect, it } from 'vitest';
import { evaluate, evaluateAll, eventKey, isBullAlign, type AlertRule } from './alertEngine';
import { macd } from './indicators';
import type { KlineBar } from '../types';

/* ---------- 夹具：确定性序列，不用 Math.random ---------- */
function seqBars(closes: number[], startHigh = 0, startLow = 0): KlineBar[] {
  return closes.map((c, i) => {
    const prev = i === 0 ? c : closes[i - 1];
    return {
      date: 'D' + String(i).padStart(3, '0'),
      open: prev,
      close: c,
      high: Math.max(prev, c) + startHigh,
      low: Math.min(prev, c) - startLow,
      volume: 1000,
      amount: 1e7
    };
  });
}

/** 让 MACD 金叉恰好落在最后一根（倒数第二根还没叉）。
 *  纯横盘 40 根：DIF/DEA 都收敛到 0 且相等（prev 差 = 0，满足 `a1 <= b1`）；
 *  最后一根急拉 8%：DIF 先抬头、DEA 滞后 → 最后一根才分开 → 金叉恰在末尾。
 *  （试过「阴跌→横盘→急拉」：阴跌一停 DIF 立刻抬头，金叉会落在横盘段里，不在末尾。） */
function barsWithGoldCrossOnLast(): KlineBar[] {
  const closes: number[] = [];
  for (let i = 0; i < 40; i++) closes.push(20);
  closes.push(20 * 1.08);
  return seqBars(closes);
}

/** 让 MACD 金叉落在倒数第二根（最后一根无新叉）：横盘 → 急拉 → 再持平一根 */
function barsWithGoldCrossOnSecondLast(): KlineBar[] {
  const closes: number[] = [];
  for (let i = 0; i < 40; i++) closes.push(20);
  closes.push(20 * 1.08, 20 * 1.08);
  return seqBars(closes);
}

/** 最后一根收盘突破前 20 根最高价；前 20 根 high 统一压到 10.3，最后一根 close=11.5 */
function barsWithBreakoutOnLast(): KlineBar[] {
  const bars = seqBars(Array.from({ length: 25 }, () => 10));
  for (let i = 0; i < 24; i++) {
    bars[i].high = 10.3;
    bars[i].low = 9.7;
  }
  bars[24].close = 11.5;
  bars[24].high = 11.6;
  return bars;
}

const stock = (pct: number) => ({ code: '600000', name: '浦发银行', pct });
const NOW = new Date('2026-12-01T15:05:00+08:00');

describe('alertEngine · 金叉/死叉只认最后一根', () => {
  it('金叉在最后一根 → 触发，barDate 是最后一根日期', () => {
    const bars = barsWithGoldCrossOnLast();
    // 先自证夹具：scanCross 在最后一根确有金叉
    const { dif, dea } = macd(bars.map((b) => b.close));
    const n = bars.length;
    expect(dif[n - 2] <= dea[n - 2] && dif[n - 1] > dea[n - 1]).toBe(true);

    const rule: AlertRule = { id: 'r1', code: '600000', kind: 'goldCross' };
    const ev = evaluate(rule, bars, stock(1.2), NOW);
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe('goldCross');
    expect(ev!.barDate).toBe(bars[n - 1].date);
    expect(ev!.detail).toContain('DIF 上穿 DEA');
  });

  it('金叉在倒数第二根、最后一根无新叉 → 不触发（防历史信号反复弹）', () => {
    const bars = barsWithGoldCrossOnSecondLast();
    const { dif, dea } = macd(bars.map((b) => b.close));
    const n = bars.length;
    // 自证：最后一根 DIF 仍在 DEA 上（≥），但 prev 也是 ≥ 不满足 `a1 <= b1` 的严格上穿 → 无新叉
    expect(dif[n - 2] > dea[n - 2]).toBe(true);

    const rule: AlertRule = { id: 'r1', code: '600000', kind: 'goldCross' };
    expect(evaluate(rule, bars, stock(0), NOW)).toBeNull();
  });

  it('死叉规则在金叉序列上不触发', () => {
    const bars = barsWithGoldCrossOnLast();
    const rule: AlertRule = { id: 'r2', code: '600000', kind: 'deathCross' };
    expect(evaluate(rule, bars, stock(0), NOW)).toBeNull();
  });
});

describe('alertEngine · 突破 20 日高', () => {
  it('最后一根收盘 > 前 20 根最高价 → 触发', () => {
    const bars = barsWithBreakoutOnLast();
    const rule: AlertRule = { id: 'r3', code: '600000', kind: 'breakout20' };
    const ev = evaluate(rule, bars, stock(2), NOW);
    expect(ev).not.toBeNull();
    expect(ev!.detail).toContain('突破前 20 日高');
  });

  it('最后一根收盘 = 前 20 根最高价 → 不触发（严格大于）', () => {
    const bars = barsWithBreakoutOnLast();
    bars[bars.length - 1].close = 10.3; // 等于前高
    const rule: AlertRule = { id: 'r3', code: '600000', kind: 'breakout20' };
    expect(evaluate(rule, bars, stock(0), NOW)).toBeNull();
  });
});

describe('alertEngine · 数据不足返回 null', () => {
  it('bars 为空 → null', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'goldCross' };
    expect(evaluate(rule, [], stock(0), NOW)).toBeNull();
  });
  it('bars 不足 35 根 → 金叉 null（MACD 不稳定）', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'goldCross' };
    expect(evaluate(rule, seqBars(Array.from({ length: 30 }, (_, i) => 10 + i * 0.1)), stock(0), NOW)).toBeNull();
  });
  it('bars 不足 21 根 → 突破 null', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'breakout20' };
    expect(evaluate(rule, seqBars(Array.from({ length: 15 }, () => 10)), stock(0), NOW)).toBeNull();
  });
  it('stock 为 null → 涨跌幅类 null', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'pctGt', arg: 3 };
    expect(evaluate(rule, [], null, NOW)).toBeNull();
  });
  it('rule.code 为空 → null', () => {
    const rule = { id: 'r', code: '', kind: 'pctGt' } as AlertRule;
    expect(evaluate(rule, [], stock(9), NOW)).toBeNull();
  });
});

describe('alertEngine · 涨跌幅阈值', () => {
  it('pctGt 5：pct=5.00 触发（>=），pct=4.99 不触发', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'pctGt', arg: 5 };
    expect(evaluate(rule, [], stock(5), NOW)).not.toBeNull();
    expect(evaluate(rule, [], stock(4.99), NOW)).toBeNull();
  });
  it('pctLt -5：pct=-5.00 触发（<=），pct=-4.99 不触发', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'pctLt', arg: -5 };
    expect(evaluate(rule, [], stock(-5), NOW)).not.toBeNull();
    expect(evaluate(rule, [], stock(-4.99), NOW)).toBeNull();
  });
  it('不传 arg → 用默认阈值（pctGt 5 / pctLt -5）', () => {
    const g: AlertRule = { id: 'r', code: '600000', kind: 'pctGt' };
    const l: AlertRule = { id: 'r', code: '600000', kind: 'pctLt' };
    expect(evaluate(g, [], stock(5.5), NOW)).not.toBeNull();
    expect(evaluate(l, [], stock(-5.5), NOW)).not.toBeNull();
  });
  it('pct 为 NaN → null', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'pctGt', arg: 1 };
    expect(evaluate(rule, [], stock(NaN), NOW)).toBeNull();
  });
  it('涨跌幅事件的 barDate 为空串（无 K 线依据）', () => {
    const rule: AlertRule = { id: 'r', code: '600000', kind: 'pctGt', arg: 1 };
    const ev = evaluate(rule, [], stock(9), NOW)!;
    expect(ev.barDate).toBe('');
    expect(ev.detail).toContain('+9.00%');
  });
});

describe('alertEngine · evaluateAll 与 eventKey', () => {
  it('evaluateAll：坏数据规则被跳过，不拖垮整批', () => {
    const rules: AlertRule[] = [
      { id: 'a', code: '600000', kind: 'pctGt', arg: 1 },
      { id: 'b', code: '000001', kind: 'goldCross' }, // 没数据 → null
      { id: 'c', code: '600000', kind: 'pctLt', arg: -1 } // 不满足 → null
    ];
    const data = new Map();
    data.set('600000', { bars: [], stock: stock(9) });
    const evs = evaluateAll(rules, data, NOW);
    expect(evs).toHaveLength(1);
    expect(evs[0].ruleId).toBe('a');
  });
  it('evaluateAll：规则里有 NaN 收盘价也不抛', () => {
    const bad = seqBars([10, NaN, 10, 11]);
    const rules: AlertRule[] = [{ id: 'x', code: '600000', kind: 'breakout20' }];
    const data = new Map();
    data.set('600000', { bars: bad, stock: stock(0) });
    expect(() => evaluateAll(rules, data, NOW)).not.toThrow();
  });
  it('eventKey：同规则同 K 线日 → 同键；不同 K 线日 → 不同键', () => {
    expect(eventKey({ ruleId: 'r', barDate: 'D001' })).toBe(eventKey({ ruleId: 'r', barDate: 'D001' }));
    expect(eventKey({ ruleId: 'r', barDate: 'D001' })).not.toBe(eventKey({ ruleId: 'r', barDate: 'D002' }));
    expect(eventKey({ ruleId: 'r', barDate: '' })).toBe('r@_');
  });
});

describe('alertEngine · isBullAlign', () => {
  it('稳定上台阶 → 多头排列', () => {
    const closes: number[] = [];
    for (let i = 0; i < 80; i++) closes.push(10 + i * 0.1);
    expect(isBullAlign(seqBars(closes))).toBe(true);
  });
  it('数据不足 60 根 → false', () => {
    expect(isBullAlign(seqBars(Array.from({ length: 30 }, () => 10)))).toBe(false);
  });
});
