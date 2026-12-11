/* 服务器模拟账户 · 整理逻辑的判据（2026-12-11）
 *
 * 口径：
 *   ① 净值 = 当日总资产 ÷ 初始资金（1.0 = 起算），序列按日期升序；
 *   ② 初始资金缺失/≤0、或没有任何一天有数 ⇒ 空序列（不拿常数顶替）；
 *   ③ 没成交的明细按「；」拆条，空串不产生条目；
 *   ④ 持有只数只数 status='open'。
 */
import { describe, expect, it } from 'vitest';
import { simNotesOf, simOpenCount, simSeriesOf, type ServerSim } from './serverSim';
import { indexReturnOf } from './paperBenchmark';
import type { KlineBar } from '../types';

function bar(date: string, close: number): KlineBar {
  return { date, open: close, close, high: close, low: close, volume: 0, amount: 0 };
}

function sim(over: Partial<ServerSim> = {}): ServerSim {
  return {
    _meta: { exportedAt: '2026-12-11T17:24:00', source: 'test' },
    run: {
      run_id: 'sim-1', start_date: '2026-09-30', end_date: '2026-10-09', created_at: '2026-10-09T17:00:00',
      initial_cash: 200000, plan_count: 3, trade_count: 4, skipped_buy: 0, skipped_sell: 0,
      end_cash: 150000, position_value: 55000, total_value: 205000, total_pnl: 5000, total_pnl_pct: 0.025,
      max_drawdown: -0.01, note: ''
    },
    daily: [
      { trade_date: '2026-09-30', cash: 200000, position_value: 0, total_value: 200000, realized_pnl: 0, drawdown: 0 },
      { trade_date: '2026-10-09', cash: 150000, position_value: 55000, total_value: 205000, realized_pnl: 0, drawdown: 0 }
    ],
    trades: [],
    positions: [
      { code: '1', name: '甲', shares: 100, cost_price: 10, cost_value: 1000, open_date: '2026-10-08', status: 'open', close_date: null, close_price: null, realized_pnl: null },
      { code: '2', name: '乙', shares: 100, cost_price: 10, cost_value: 1000, open_date: '2026-10-08', status: 'closed', close_date: '2026-10-09', close_price: 11, realized_pnl: 100 }
    ],
    ...over
  } as ServerSim;
}

describe('simSeriesOf · 逐日净值', () => {
  it('净值 = 当日总资产 ÷ 初始资金，按日期升序', () => {
    const s = simSeriesOf(sim());
    expect(s.map((p) => p.d)).toEqual(['2026-09-30', '2026-10-09']);
    expect(s[0].nav).toBeCloseTo(1, 6);
    expect(s[1].nav).toBeCloseTo(1.025, 6);
  });

  it('初始资金缺失 ⇒ 空序列（不拿常数顶替）', () => {
    expect(simSeriesOf(sim({ run: null }))).toEqual([]);
    const bad = sim();
    bad.run!.initial_cash = 0;
    expect(simSeriesOf(bad)).toEqual([]);
    expect(simSeriesOf(null)).toEqual([]);
  });
});

describe('simNotesOf / simOpenCount', () => {
  it('没成交的明细按「；」拆条，空串不产生条目', () => {
    expect(simNotesOf('A：缺行情；；B：无持仓；')).toEqual(['A：缺行情', 'B：无持仓']);
    expect(simNotesOf('')).toEqual([]);
    expect(simNotesOf(null)).toEqual([]);
  });

  it('持有只数只数 status=open', () => {
    expect(simOpenCount(sim())).toBe(1);
    expect(simOpenCount(null)).toBe(0);
  });
});

describe('indexReturnOf · 起点到截止日的裸指数涨幅', () => {
  const bars = [bar('2026-09-29', 100), bar('2026-09-30', 100), bar('2026-10-09', 104)];

  it('起点取 ≤ 起算日的最后一根，截止日须当天有数', () => {
    const r = indexReturnOf(bars, '2026-09-30', '2026-10-09');
    expect(r.indexPct).toBeCloseTo(4, 6);
    expect(r.fromDate).toBe('2026-09-30');
    expect(r.toDate).toBe('2026-10-09');
  });

  it('截止日当天没有指数日线 ⇒ NaN（不拿别的根凑）', () => {
    expect(indexReturnOf(bars, '2026-09-30', '2026-10-12').indexPct).toBeNaN();
    expect(indexReturnOf(bars, '2026-09-30', null).indexPct).toBeNaN();
  });
});
