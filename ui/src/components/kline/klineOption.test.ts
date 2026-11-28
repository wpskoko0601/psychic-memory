/* K 线副图/主图 option 组装单测（卡127）
 *
 * 被测：useKlineOption / useMinuteOption（纯函数，名字带 use 但没有 hook 调用）。
 * 这里守的是「看图就会看错」的那几处结构契约：
 *   ① 蜡烛数据必须是 [open, close, low, high]（顺序错了阴阳线直接反）
 *   ② 副图三选一，legend 只列真画出来的系列（防「点了没反应」死条目回归，卡113 P2）
 *   ③ 显示窗口 zoomStart 按 最近N根/N 算，默认 120 根
 *   ④ 买卖点只在近 80 根、每侧最多 4 个（防信号点糊满主图）
 *   ⑤ 空 bars 不许抛（详情页切票时会短暂拿到空数组）
 */
import { describe, expect, it } from 'vitest';
import { DOWN, UP, useKlineOption, useMinuteOption } from './KlineChart';
import type { KlineBar, MinutePoint } from '../../types';

function makeBars(n: number, seed = 424242): KlineBar[] {
  let s = seed;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  const bars: KlineBar[] = [];
  let close = 10;
  for (let i = 0; i < n; i++) {
    const open = close;
    close = Math.max(1, open * (1 + (rnd() - 0.48) * 0.06));
    const high = Math.max(open, close) * (1 + rnd() * 0.02);
    const low = Math.min(open, close) * (1 - rnd() * 0.02);
    bars.push({
      date: 'D' + String(i).padStart(3, '0'),
      open,
      close,
      high,
      low,
      volume: 1000 + Math.floor(rnd() * 900),
      amount: 1e7
    });
  }
  return bars;
}

/* option 是 EChartsOption 联合类型，断言结构时统一降级成 any 读取 */
type Any = any;
const seriesOf = (opt: Any): Any[] => opt.series as Any[];
const names = (opt: Any): string[] => seriesOf(opt).map((s) => s.name);

describe('brandColor 兜底（node 下读不到 CSS 变量）', () => {
  it('涨跌色退回品牌正色，不会变成空串/undefined', () => {
    expect(UP).toBe('#ff6b62');
    expect(DOWN).toBe('#2ee08a');
  });
});

describe('useKlineOption · 主图与蜡烛数据', () => {
  const bars = makeBars(240);
  const opt = useKlineOption(bars, 'macd', 120, 330) as Any;

  it('蜡烛数据顺序是 [open, close, low, high]', () => {
    const k = seriesOf(opt).find((s) => s.name === 'K线');
    expect(k.type).toBe('candlestick');
    expect(k.data.length).toBe(bars.length);
    for (let i = 0; i < bars.length; i++) {
      expect(k.data[i]).toEqual([bars[i].open, bars[i].close, bars[i].low, bars[i].high]);
    }
  });

  it('均线 4 条都在，且前 n-1 根为 null/NaN（不许把未成形均线画成 0）', () => {
    for (const [name, n] of [['MA5', 5], ['MA10', 10], ['MA20', 20], ['MA60', 60]] as const) {
      const s = seriesOf(opt).find((x) => x.name === name);
      expect(s, name).toBeTruthy();
      expect(s.data.length).toBe(bars.length);
      for (let i = 0; i < n - 1; i++) expect(Number.isNaN(s.data[i])).toBe(true);
      expect(Number.isNaN(s.data[n - 1])).toBe(false);
    }
  });

  it('BOLL 上下轨与中轨关系成立（上轨 > 中轨 > 下轨，同点）', () => {
    const up = seriesOf(opt).find((s) => s.name === 'BOLL上').data;
    const low = seriesOf(opt).find((s) => s.name === 'BOLL下').data;
    const ma20 = seriesOf(opt).find((s) => s.name === 'MA20').data;
    for (let i = 19; i < bars.length; i++) {
      expect(up[i]).toBeGreaterThanOrEqual(ma20[i]);
      expect(low[i]).toBeLessThanOrEqual(ma20[i]);
      expect(up[i]).toBeGreaterThan(low[i]);
    }
  });

  it('成交量柱颜色：收 ≥ 开 用涨色，否则跌色', () => {
    const v = seriesOf(opt).find((s) => s.name === '成交量');
    expect(v.type).toBe('bar');
    for (let i = 0; i < bars.length; i++) {
      expect(v.data[i].value).toBe(bars[i].volume);
      expect(v.data[i].itemStyle.color).toBe(bars[i].close >= bars[i].open ? UP : DOWN);
    }
  });

  it('三段横轴 / 三段纵轴（主图·量·副图）', () => {
    expect((opt.xAxis as Any[]).length).toBe(3);
    expect((opt.yAxis as Any[]).length).toBe(3);
    expect((opt.xAxis as Any[])[0].data.length).toBe(bars.length);
  });
});

describe('useKlineOption · 副图三选一', () => {
  const bars = makeBars(150);

  it('macd：画 MACD/DIF/DEA，legend 不含 K/D/J 与 RSI', () => {
    const opt = useKlineOption(bars, 'macd') as Any;
    const n = names(opt);
    expect(n).toContain('MACD');
    expect(n).toContain('DIF');
    expect(n).toContain('DEA');
    for (const bad of ['K', 'D', 'J', 'RSI6', 'RSI12', 'RSI24']) expect(n).not.toContain(bad);
    const lg = opt.legend.data as string[];
    expect(lg).toContain('DIF');
    expect(lg.some((x) => x === 'RSI6' || x === 'K')).toBe(false);
  });

  it('kdj：画 K/D/J，副图纵轴锁 0~100', () => {
    const opt = useKlineOption(bars, 'kdj') as Any;
    const n = names(opt);
    expect(n).toEqual(expect.arrayContaining(['K', 'D', 'J']));
    expect(n).not.toContain('DIF');
    expect((opt.yAxis as Any[])[2].min).toBe(0);
    expect((opt.yAxis as Any[])[2].max).toBe(100);
  });

  it('rsi：画 RSI6/12/24，副图纵轴锁 0~100', () => {
    const opt = useKlineOption(bars, 'rsi') as Any;
    const n = names(opt);
    expect(n).toEqual(expect.arrayContaining(['RSI6', 'RSI12', 'RSI24']));
    expect(n).not.toContain('K');
    expect((opt.yAxis as Any[])[2].min).toBe(0);
    expect((opt.yAxis as Any[])[2].max).toBe(100);
  });
});

describe('useKlineOption · 显示窗口与买卖点', () => {
  it('zoomStart = (N - showCount)/N*100；全部/超量都从 0 开始', () => {
    const bars = makeBars(240);
    const at = (n: number) => (useKlineOption(bars, 'macd', n) as Any).dataZoom[0].start;
    expect(at(120)).toBeCloseTo(50, 6);
    expect(at(60)).toBeCloseTo(75, 6);
    expect(at(0)).toBe(0);
    expect(at(999)).toBe(0);
    const one = makeBars(30);
    expect((useKlineOption(one, 'macd', 120) as Any).dataZoom[0].start).toBe(0);
  });

  it('买卖点每侧最多 4 个，且都落在近 80 根内', () => {
    const bars = makeBars(400);
    const opt = useKlineOption(bars, 'macd', 120) as Any;
    const buy = seriesOf(opt).find((s) => s.name === '买入信号');
    const sell = seriesOf(opt).find((s) => s.name === '卖出信号');
    expect(buy.type).toBe('scatter');
    expect(buy.data.length).toBeLessThanOrEqual(4);
    expect(sell.data.length).toBeLessThanOrEqual(4);
    const start = bars.length - 80;
    for (const p of buy.data) {
      expect(p.value[0]).toBeGreaterThanOrEqual(start);
      // 买点价位 = 当日最低 * 0.985（贴在下方，不压蜡烛）
      expect(p.value[1]).toBeCloseTo(bars[p.value[0]].low * 0.985, 10);
    }
    for (const p of sell.data) {
      expect(p.value[0]).toBeGreaterThanOrEqual(start);
      expect(p.value[1]).toBeCloseTo(bars[p.value[0]].high * 1.015, 10);
    }
  });

  it('空 bars 不抛，series 仍然齐全（详情页切票时会短暂拿到空数组）', () => {
    const opt = useKlineOption([], 'macd', 120) as Any;
    const n = names(opt);
    expect(n).toEqual(expect.arrayContaining(['K线', 'MA5', '成交量', 'DIF']));
    expect(seriesOf(opt).find((s) => s.name === 'K线').data).toEqual([]);
    expect(opt.dataZoom[0].start).toBe(0);
  });
});

describe('useKlineOption · tooltip 口径', () => {
  const bars = makeBars(10);
  const opt = useKlineOption(bars, 'macd', 120) as Any;

  it('涨跌幅按「本根收盘 / 上一根收盘」算，首根退化为开盘价', () => {
    const fmt = opt.tooltip.formatter as (p: Any) => string;
    const html1 = fmt([{ dataIndex: 0 }]);
    const pct0 = ((bars[0].close - bars[0].open) / bars[0].open) * 100;
    expect(html1).toContain((pct0 > 0 ? '+' : '') + pct0.toFixed(2));
    const html5 = fmt([{ dataIndex: 5 }]);
    const pct5 = ((bars[5].close - bars[4].close) / bars[4].close) * 100;
    expect(html5).toContain((pct5 > 0 ? '+' : '') + pct5.toFixed(2));
  });

  it('越界下标返回空串（不抛）', () => {
    const fmt = opt.tooltip.formatter as (p: Any) => string;
    expect(fmt([{ dataIndex: 99 }])).toBe('');
    expect(fmt([])).toBe('');
  });
});

describe('useMinuteOption · 分时图', () => {
  const pts: MinutePoint[] = [
    { time: '0930', price: 10, volume: 100, amount: 100 * 10 * 100 },
    { time: '0931', price: 10.2, volume: 300, amount: 300 * 10.2 * 100 },
    { time: '0932', price: 9.8, volume: 200, amount: 200 * 9.8 * 100 }
  ];

  it('均价线 = 累计成交额 / 累计成交量（VWAP），首点为价格本身', () => {
    const opt = useMinuteOption(pts, 10) as Any;
    const avg = seriesOf(opt).find((s) => s.name === '均价') ?? seriesOf(opt)[1];
    expect(avg.data[0]).toBeCloseTo(10, 12);
    const vwap1 = (100 * 10 + 300 * 10.2) / 400;
    expect(avg.data[1]).toBeCloseTo(vwap1, 12);
    const vwap2 = (100 * 10 + 300 * 10.2 + 200 * 9.8) / 600;
    expect(avg.data[2]).toBeCloseTo(vwap2, 12);
  });

  it('量柱颜色按「现价 vs 昨收」而不是日内涨跌', () => {
    const opt = useMinuteOption(pts, 10) as Any;
    const v = seriesOf(opt).find((s) => s.type === 'bar');
    expect(v.data[0].itemStyle.color).toBe(UP); // 10 >= 10
    expect(v.data[1].itemStyle.color).toBe(UP); // 10.2 > 10
    expect(v.data[2].itemStyle.color).toBe(DOWN); // 9.8 < 10
  });

  it('空分时不出 NaN 轴（Math.max(...[]) 兜底）', () => {
    const opt = useMinuteOption([], 10) as Any;
    expect(opt).toBeTruthy();
    expect(Number.isFinite((opt.yAxis as Any[])[0].max ?? 0)).toBe(true);
  });
});
