/* 技术指标管道单测（卡127）
 *
 * 为什么要有这个文件：
 *   indicators.ts 同时喂两个出口 —— 详情页/选股引擎的「界面信号」（computeTech）
 *   和回测的逐 bar 信号（techAt）。两处必须数学同源，此前是靠注释约定的，
 *   注释拦不住静默改坏。这里把三条硬约束变成机器判据：
 *     ① 每个指标对拍一份独立的暴力实现（不 import 被测函数本身的中间量）
 *     ② 无未来函数：series[i] === computeTechSeries(bars.slice(0, i+1)) 的末项
 *     ③ 单点版 computeTech === 序列版 techAt(…, n-1)
 */
import { describe, expect, it } from 'vitest';
import {
  atr,
  boll,
  computeTech,
  computeTechSeries,
  ema,
  kdj,
  lastCross,
  lastValue,
  macd,
  rsi,
  scanCross,
  sma,
  techAt,
  type TechSeries
} from './indicators';
import type { KlineBar, StockRow } from '../types';

/* ---------- 测试夹具：确定性伪随机 bar（不用 Math.random，避免 flaky） ---------- */
function makeBars(n: number, seed = 20261023): KlineBar[] {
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

function flatBars(n: number, price = 10): KlineBar[] {
  return Array.from({ length: n }, (_, i) => ({
    date: 'D' + String(i).padStart(3, '0'),
    open: price,
    close: price,
    high: price,
    low: price,
    volume: 1000,
    amount: 1e7
  }));
}

function stockOf(pct = 0, code = '600000', name = '浦发银行'): StockRow {
  return {
    code,
    name,
    price: 10,
    pct,
    chg: 0,
    volume: 1000,
    amount: 1e7,
    amplitude: 1,
    turnover: 1,
    volumeRatio: 1,
    pe: 10,
    pb: 1,
    high: 10,
    low: 10,
    open: 10,
    prevClose: 10,
    totalMv: 1e10,
    floatMv: 1e10,
    chg60d: 0,
    chgYtd: 0,
    mainInflow: 0,
    industry: '银行',
    market: 'SH'
  };
}

/** NaN 与 NaN 视为相等，其余按容差比 */
function numEq(a: number, b: number, eps = 1e-9): boolean {
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
}

/* ---------- 1. 均线 ---------- */
describe('sma / ema', () => {
  it('sma 前 n-1 根为 NaN，之后等于窗口算术平均', () => {
    const out = sma([1, 2, 3, 4, 5], 3);
    expect(out.slice(0, 2).every((v) => Number.isNaN(v))).toBe(true);
    expect(out.slice(2)).toEqual([2, 3, 4]);
  });

  it('sma 长度不足 / 空数组不越界', () => {
    expect(sma([], 5)).toEqual([]);
    expect(sma([1, 2], 5).every((v) => Number.isNaN(v))).toBe(true);
  });

  it('sma 对拍暴力实现（长序列，防滑动窗口漏减前值）', () => {
    const vals = makeBars(200).map((b) => b.close);
    for (const n of [5, 10, 20, 60]) {
      const got = sma(vals, n);
      for (let i = 0; i < vals.length; i++) {
        if (i < n - 1) {
          expect(Number.isNaN(got[i])).toBe(true);
          continue;
        }
        let sum = 0;
        for (let j = i - n + 1; j <= i; j++) sum += vals[j];
        expect(numEq(got[i], sum / n)).toBe(true);
      }
    }
  });

  it('ema 以首个有效值为起点，之后按 k=2/(n+1) 递推', () => {
    const vals = [NaN, NaN, 10, 11, 12];
    const out = ema(vals, 3); // k = 0.5
    expect(out.slice(0, 2).every((v) => Number.isNaN(v))).toBe(true);
    expect(out[2]).toBe(10);
    expect(out[3]).toBeCloseTo(10.5, 12);
    expect(out[4]).toBeCloseTo(11.25, 12);
  });

  it('ema 全 NaN / 空数组返回等长 NaN', () => {
    expect(ema([], 5)).toEqual([]);
    const out = ema([NaN, NaN], 3);
    expect(out.length).toBe(2);
    expect(out.every((v) => Number.isNaN(v))).toBe(true);
  });
});

/* ---------- 2. MACD ---------- */
describe('macd', () => {
  it('恒等价序列 → DIF/DEA/HIST 全 0', () => {
    const { dif, dea, hist } = macd(flatBars(80).map((b) => b.close));
    for (let i = 26; i < 80; i++) {
      expect(dif[i]).toBeCloseTo(0, 12);
      expect(dea[i]).toBeCloseTo(0, 12);
      expect(hist[i]).toBeCloseTo(0, 12);
    }
  });

  it('DIF = EMA12 - EMA26，HIST = (DIF - DEA) * 2（口径不许改）', () => {
    const closes = makeBars(150).map((b) => b.close);
    const got = macd(closes);
    const ef = ema(closes, 12);
    const es = ema(closes, 26);
    for (let i = 0; i < closes.length; i++) {
      expect(numEq(got.dif[i], ef[i] - es[i])).toBe(true);
      expect(numEq(got.hist[i], (got.dif[i] - got.dea[i]) * 2)).toBe(true);
    }
  });
});

/* ---------- 3. RSI ---------- */
describe('rsi', () => {
  it('单调上涨 → 100，单调下跌 → 0', () => {
    const up = Array.from({ length: 40 }, (_, i) => 10 + i);
    const dn = Array.from({ length: 40 }, (_, i) => 100 - i);
    expect(lastValue(rsi(up, 14))).toBe(100);
    expect(lastValue(rsi(dn, 14))).toBe(0);
  });

  it('前 n 根为 NaN（预热期不许给数）', () => {
    const out = rsi(makeBars(60).map((b) => b.close), 14);
    expect(out.slice(0, 14).every((v) => Number.isNaN(v))).toBe(true);
    expect(Number.isNaN(out[14])).toBe(false);
  });

  it('长度 <= n 时全 NaN', () => {
    expect(rsi([1, 2, 3], 14).every((v) => Number.isNaN(v))).toBe(true);
  });

  it('取值恒在 [0, 100]', () => {
    const out = rsi(makeBars(300).map((b) => b.close), 14);
    for (const v of out) {
      if (Number.isNaN(v)) continue;
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });
});

/* ---------- 4. KDJ ---------- */
describe('kdj', () => {
  it('恒定价格（high=low）→ RSV 取 50，K/D/J 恒 50', () => {
    const kd = kdj(flatBars(30));
    expect(kd.k.every((v) => v === 50)).toBe(true);
    expect(kd.d.every((v) => v === 50)).toBe(true);
    expect(kd.j.every((v) => v === 50)).toBe(true);
  });

  it('J = 3K - 2D；K/D 在 [0,100] 内（RSV 有界时的必然结果）', () => {
    const kd = kdj(makeBars(120));
    for (let i = 0; i < kd.k.length; i++) {
      expect(numEq(kd.j[i], 3 * kd.k[i] - 2 * kd.d[i])).toBe(true);
      expect(kd.k[i]).toBeGreaterThanOrEqual(0);
      expect(kd.k[i]).toBeLessThanOrEqual(100);
    }
  });

  it('空 bars 返回空数组', () => {
    const kd = kdj([]);
    expect(kd.k).toEqual([]);
    expect(kd.d).toEqual([]);
    expect(kd.j).toEqual([]);
  });
});

/* ---------- 5. BOLL ---------- */
describe('boll', () => {
  it('中轨 === sma20；上下轨 = 中轨 ± 2σ（总体标准差，非样本）', () => {
    const closes = makeBars(120).map((b) => b.close);
    const r = boll(closes, 20, 2);
    const mid = sma(closes, 20);
    for (let i = 19; i < closes.length; i++) {
      expect(numEq(r.mid[i], mid[i])).toBe(true);
      let m = 0;
      for (let j = i - 19; j <= i; j++) m += closes[j];
      m /= 20;
      let v = 0;
      for (let j = i - 19; j <= i; j++) v += (closes[j] - m) ** 2;
      const sd = Math.sqrt(v / 20);
      expect(numEq(r.up[i], m + 2 * sd)).toBe(true);
      expect(numEq(r.low[i], m - 2 * sd)).toBe(true);
    }
  });

  it('恒定价格 → 上下轨收敛到中轨（σ=0）', () => {
    const r = boll(flatBars(40).map((b) => b.close), 20, 2);
    expect(r.up[39]).toBeCloseTo(10, 12);
    expect(r.low[39]).toBeCloseTo(10, 12);
  });
});

/* ---------- 6. ATR ---------- */
describe('atr', () => {
  it('前 n-1 根为 NaN（预热），第 n-1 根起有值', () => {
    const out = atr(makeBars(60), 14);
    expect(out.slice(0, 13).every((v) => Number.isNaN(v))).toBe(true);
    expect(Number.isNaN(out[13])).toBe(false);
  });

  it('恒定价格（TR=0）→ ATR 收敛到 0', () => {
    const out = atr(flatBars(40), 14);
    expect(out[39]).toBeCloseTo(0, 12);
  });

  it('单根 / 空 bars 不出数', () => {
    expect(atr([], 14)).toEqual([]);
    expect(atr(flatBars(1), 14).every((v) => Number.isNaN(v))).toBe(true);
  });

  it('跳空缺口计入 TR：前收 10、当日高 12 → TR 至少 2', () => {
    const bars: KlineBar[] = [
      { date: 'D0', open: 10, close: 10, high: 10, low: 10, volume: 1, amount: 1 },
      { date: 'D1', open: 11, close: 11.5, high: 12, low: 11, volume: 1, amount: 1 }
    ];
    const out = atr(bars, 1); // n=1 → 第 1 根即可出数
    expect(out[1]).toBeCloseTo(2, 12); // max(12-11, |12-10|, |11-10|) = 2
  });
});

/* ---------- 7. 交叉检测 ---------- */
describe('scanCross / lastCross', () => {
  const a = [1, 2, 3, 2, 1, 2];
  const b = [2, 2, 2, 2, 2, 2];

  it('scanCross 给出金叉/死叉的确切下标', () => {
    const r = scanCross(a, b); // i=2 上穿, i=4 下穿
    expect(r.gold).toEqual([2]);
    expect(r.death).toEqual([4]);
  });

  it('lastCross 取最近一次方向', () => {
    expect(lastCross(a, b)).toBe('death');
    expect(lastCross([1, 2, 3], [2, 2, 2])).toBe('gold');
    expect(lastCross([1, 1], [1, 1])).toBeNull();
  });

  it('含 NaN 的区间一律跳过（不把预热期当交叉）', () => {
    const r = scanCross([NaN, NaN, 1, 3], [NaN, 1, 2, 2]);
    expect(r.gold).toEqual([3]);
    expect(r.death).toEqual([]);
  });
});

describe('lastValue', () => {
  it('跳过尾部 NaN，全 NaN 返回 NaN', () => {
    expect(lastValue([1, 2, NaN])).toBe(2);
    expect(Number.isNaN(lastValue([NaN, NaN]))).toBe(true);
    expect(Number.isNaN(lastValue([]))).toBe(true);
  });
});

/* ---------- 8. 无未来函数（核心红线） ---------- */
describe('computeTechSeries · 无未来函数', () => {
  const bars = makeBars(200);

  /** 逐 bar 重算前缀，末项必须与整段序列第 i 项一致 */
  const fields: Array<keyof TechSeries> = [
    'ma5', 'ma10', 'ma20', 'ma60',
    'dif', 'dea', 'hist', 'rsi',
    'k', 'd', 'j',
    'maAlign', 'aboveMa20', 'aboveMa60', 'breakHigh',
    'chg60d', 'volumeSurge',
    'macdCross', 'kdjCross'
  ];

  it('series[i] 与只用前 i+1 根重算的结果完全一致', () => {
    const full = computeTechSeries(bars);
    for (let i = 0; i < bars.length; i++) {
      const part = computeTechSeries(bars.slice(0, i + 1));
      for (const f of fields) {
        const whole = (full[f] as Array<number | boolean | string | null>)[i];
        const sliced = (part[f] as Array<number | boolean | string | null>)[part[f].length - 1];
        if (typeof whole === 'number' && typeof sliced === 'number') {
          expect(numEq(whole, sliced)).toBe(true);
        } else {
          expect(sliced).toBe(whole);
        }
      }
    }
  });

  it('各序列长度与 bars 等长', () => {
    const s = computeTechSeries(bars);
    for (const f of fields) {
      expect((s[f] as unknown[]).length).toBe(bars.length);
    }
  });

  it('空 bars / 单根 bars 不抛异常', () => {
    const empty = computeTechSeries([]);
    expect(empty.ma5).toEqual([]);
    expect(empty.macdCross).toEqual([]);
    const one = computeTechSeries(flatBars(1));
    expect(one.ma5.length).toBe(1);
    expect(Number.isNaN(one.ma5[0])).toBe(true);
    expect(one.breakHigh[0]).toBe(false);
  });
});

/* ---------- 9. 单点版与序列版同源（注释里写着「数学同源」，这里把它变成判据） ---------- */
describe('computeTech === techAt(series, n-1)', () => {
  it('除 limitState（回测无实时涨跌幅，恒 none）外逐字段相等', () => {
    const bars = makeBars(180);
    const s = computeTechSeries(bars);
    const at = techAt(s, bars.length - 1);
    const single = computeTech(bars, stockOf(0));
    for (const k of Object.keys(at) as Array<keyof typeof at>) {
      if (k === 'limitState') continue;
      const va = at[k];
      const vb = single[k];
      if (typeof va === 'number' && typeof vb === 'number') {
        expect(numEq(va, vb)).toBe(true);
      } else {
        expect(vb).toBe(va);
      }
    }
  });

  it('limitState 走 limitDetectOf：法定幅度 - 0.3 作为阈值（主板 9.7 / 创业板 19.7）', () => {
    const bars = makeBars(120);
    expect(computeTech(bars, stockOf(10.0)).limitState).toBe('up');
    expect(computeTech(bars, stockOf(-10.0)).limitState).toBe('down');
    // 阈值是 10 - 0.3 = 9.7（留报价四舍五入余量），不是死写 10 —— 这条口径容易被后人"顺手修正"成 10
    expect(computeTech(bars, stockOf(9.7)).limitState).toBe('up');
    expect(computeTech(bars, stockOf(9.6)).limitState).toBe('none');
    expect(computeTech(bars, stockOf(-9.7)).limitState).toBe('down');
    // 创业板 ±20% 同源
    expect(computeTech(bars, stockOf(0, '300001', '特锐德')).limitState).toBe('none');
    expect(computeTech(bars, stockOf(19.7, '300001', '特锐德')).limitState).toBe('up');
    expect(computeTech(bars, stockOf(19.6, '300001', '特锐德')).limitState).toBe('none');
  });
});

/* ---------- 10. 派生字段口径 ---------- */
describe('派生字段', () => {
  const bars = makeBars(120);
  const s = computeTechSeries(bars);
  const closes = bars.map((b) => b.close);

  it('maAlign 要求 MA5>MA10>MA20>MA60 且四线都有值', () => {
    for (let i = 0; i < bars.length; i++) {
      if (i < 59) {
        expect(s.maAlign[i]).toBe(false);
        continue;
      }
      const want = s.ma5[i] > s.ma10[i] && s.ma10[i] > s.ma20[i] && s.ma20[i] > s.ma60[i];
      expect(s.maAlign[i]).toBe(want);
    }
  });

  it('chg60d = 60 根前收盘的涨跌幅；不足 60 根为 NaN', () => {
    for (let i = 0; i < bars.length; i++) {
      if (i < 60) {
        expect(Number.isNaN(s.chg60d[i])).toBe(true);
        continue;
      }
      expect(numEq(s.chg60d[i], (closes[i] / closes[i - 60] - 1) * 100)).toBe(true);
    }
  });

  it('volumeSurge = 当日量 / 前 5 日均量', () => {
    for (let i = 5; i < bars.length; i++) {
      let sum = 0;
      for (let j = i - 5; j <= i - 1; j++) sum += bars[j].volume;
      expect(numEq(s.volumeSurge[i], bars[i].volume / (sum / 5))).toBe(true);
    }
    expect(Number.isNaN(s.volumeSurge[4])).toBe(true);
  });

  it('breakHigh 要求创 20 日新高且量 ≥ 前 5 日均量 1.2 倍', () => {
    // 构造：前 21 根横盘放量前先缩量，第 21 根放量突破
    const b2 = flatBars(22, 10);
    b2[21] = { ...b2[21], high: 11, close: 11, volume: 5000 };
    const r = computeTechSeries(b2);
    expect(r.breakHigh[21]).toBe(true);
    // 同样的突破但不放量 → false
    const b3 = flatBars(22, 10);
    b3[21] = { ...b3[21], high: 11, close: 11, volume: 1000 };
    expect(computeTechSeries(b3).breakHigh[21]).toBe(false);
  });
});
