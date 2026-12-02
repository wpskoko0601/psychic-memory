import { describe, expect, it } from 'vitest';
import { auditRules, DEFAULT_RISK_RULES, planBuys } from './risk';
import {
  budgetAdjustNote,
  currentRegime,
  pctText,
  REGIME_MAP,
  regimeSummary
} from './regimeConfig';
import {
  budgetAtPctl,
  contrarianFactorOf,
  signScaleOf
} from './sentimentCurve';

describe('risk & regime precision invariants', () => {
  it('budgetAtPctl quantizes ratios to 0.1% so displayed % and yuan budget never diverge', () => {
    const capital = 200_000;
    for (let p = 0; p <= 100; p += 3) {
      const b = budgetAtPctl(p);
      // 0.1% step => round(v * 1000) === v * 1000
      expect(Math.abs(b.maxTotalRisk * 1000 - Math.round(b.maxTotalRisk * 1000))).toBeLessThan(1e-9);
      expect(Math.abs(b.maxPerStock * 1000 - Math.round(b.maxPerStock * 1000))).toBeLessThan(1e-9);
      // Round 20万 capital * quantized ratio yields exact integer yuan matching Math.round
      const displayedPct = Number(pctText(b.maxTotalRisk));
      expect(Math.round(capital * b.maxTotalRisk)).toBe(Math.round((capital * displayedPct) / 100));
    }
  });

  it('budgetAtPctl matches all five REGIME_MAP anchor nodes', () => {
    expect(budgetAtPctl(10)).toEqual(REGIME_MAP.freeze);
    expect(budgetAtPctl(30)).toEqual(REGIME_MAP.repair);
    expect(budgetAtPctl(50)).toEqual(REGIME_MAP.warm);
    expect(budgetAtPctl(70)).toEqual(REGIME_MAP.hot);
    expect(budgetAtPctl(90)).toEqual(REGIME_MAP.froth);
  });

  it('pctText and risk messages preserve 0.5% precision without .0 noise', () => {
    expect(pctText(0.05)).toBe('5');
    expect(pctText(0.065)).toBe('6.5');
    expect(pctText(0.025)).toBe('2.5');

    const rules = {
      ...DEFAULT_RISK_RULES,
      maxPerStock: 0.105,
      maxPositions: 8,
      maxTotalRisk: 0.025
    };
    const warnings = auditRules(rules);
    expect(warnings.some((w) => w.includes('84%'))).toBe(true);

    const candidates = Array.from({ length: 6 }, (_, i) => ({
      code: `60000${i}`,
      name: `测试${i}`,
      price: 10,
      stopLoss: 9.2
    }));
    const res = planBuys(candidates, { ...DEFAULT_RISK_RULES, maxTotalRisk: 0.025 });
    const rejected = res.plans.find((p) => !p.affordable);
    expect(rejected?.note).toContain('2.5%总风险上限');

    const fallbackStop = planBuys([{ code: '600010', name: '无止损', price: 10, stopLoss: NaN }], {
      ...DEFAULT_RISK_RULES,
      stopLossPct: 0.065
    });
    expect(fallbackStop.plans[0].note).toContain('6.5%');
  });

  it('contrarian suppression resets completely once percentile cools to <= 80', () => {
    const signs = [1, -1, 1, -1];
    const hotFactor = contrarianFactorOf(90);
    expect(hotFactor).toBeGreaterThan(0);
    expect(hotFactor).toBeLessThan(1);
    expect(signScaleOf(hotFactor, signs)).toEqual([hotFactor, 1, hotFactor, 1]);

    const cooledFactor = contrarianFactorOf(75);
    expect(cooledFactor).toBe(1);
    expect(signScaleOf(cooledFactor, signs)).toEqual([1, 1, 1, 1]);
  });

  it('currentRegime summary and adjust note stay consistent at boundaries', () => {
    const info = currentRegime(35, [{ date: '2026-10-15', raw: 'repair' }], 30);
    expect(regimeSummary(info)).toBe('风险预算自动取为 6.5%');
    expect(budgetAdjustNote(info)).toBe('');

    const shifted = currentRegime(35, [{ date: '2026-10-15', raw: 'repair' }], 50);
    expect(regimeSummary(shifted)).toBe('风险预算自动取为 5%');
    expect(budgetAdjustNote(shifted)).toBe('含自适应调整（基础 6.5% → 生效 5%）');
  });
});

import { summarize, type Position } from './portfolio';

describe('portfolio summarize missing-quote consistency', () => {
  const base: Omit<Position, 'code' | 'cost' | 'shares' | 'stopLoss'> = {
    id: 'p1',
    name: '测试',
    openedAt: 1700000000000
  };

  it('returns NaN value/pnl/pnlPct when zero holdings have quotes instead of -100%', () => {
    const pos: Position[] = [{ ...base, code: '600519', cost: 1500, shares: 100, stopLoss: 1380 }];
    const { summary } = summarize(pos, () => NaN);
    expect(summary.cost).toBe(150_000);
    expect(Number.isNaN(summary.value)).toBe(true);
    expect(Number.isNaN(summary.pnl)).toBe(true);
    expect(Number.isNaN(summary.pnlPct)).toBe(true);
  });

  it('keeps priced value/pnl accurate while returning NaN pnlPct when only partial quotes exist', () => {
    const pos: Position[] = [
      { ...base, id: 'p1', code: '600000', cost: 10, shares: 1000, stopLoss: 9.2 },
      { ...base, id: 'p2', code: '600519', cost: 100, shares: 1000, stopLoss: 90 }
    ];
    const { summary } = summarize(pos, (c) => (c === '600000' ? 11 : NaN));
    expect(summary.value).toBe(11_000);
    expect(summary.cost).toBe(110_000);
    expect(summary.pnl).toBe(1_000);
    expect(Number.isNaN(summary.pnlPct)).toBe(true);
  });
});
