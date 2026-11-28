// 技术指标计算库：MA / EMA / MACD / RSI / KDJ / 均线排列 / 突破检测
import type { KlineBar, StockRow } from '../types';
import { limitDetectOf } from './flags';

export function sma(values: number[], n: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function emaOfArray(values: number[], n: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  if (values.length === 0) return out;
  const k = 2 / (n + 1);
  let start = 0;
  while (start < values.length && Number.isNaN(values[start])) start++;
  if (start >= values.length) return out;
  out[start] = values[start];
  for (let i = start + 1; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function ema(values: number[], n: number): number[] {
  return emaOfArray(values, n);
}

export function macd(closes: number[], fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const dif = ef.map((v, i) => v - es[i]);
  const dea = emaOfArray(dif, signal);
  const hist = dif.map((v, i) => (v - dea[i]) * 2);
  return { dif, dea, hist };
}

export function rsi(closes: number[], n = 14): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (closes.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgG = gain / n;
  let avgL = loss / n;
  out[n] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (n - 1) + Math.max(d, 0)) / n;
    avgL = (avgL * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

export function kdj(
  bars: Array<{ high: number; low: number; close: number }>,
  n = 9,
  kPeriod = 3,
  dPeriod = 3
) {
  const kArr: number[] = [];
  const dArr: number[] = [];
  const jArr: number[] = [];
  let k = 50;
  let d = 50;
  for (let i = 0; i < bars.length; i++) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) {
      if (bars[j].high > hh) hh = bars[j].high;
      if (bars[j].low < ll) ll = bars[j].low;
    }
    const rsv = hh === ll ? 50 : ((bars[i].close - ll) / (hh - ll)) * 100;
    k = (k * (kPeriod - 1) + rsv) / kPeriod;
    d = (d * (dPeriod - 1) + k) / dPeriod;
    kArr.push(k);
    dArr.push(d);
    jArr.push(3 * k - 2 * d);
  }
  return { k: kArr, d: dArr, j: jArr };
}

/** BOLL 布林带（20,2）：中轨=MA20，上/下轨=±2σ */
export function boll(closes: number[], n = 20, k = 2) {
  const mid = sma(closes, n);
  const up: number[] = new Array(closes.length).fill(NaN);
  const low: number[] = new Array(closes.length).fill(NaN);
  for (let i = n - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - n + 1; j <= i; j++) sum += closes[j];
    const m = sum / n;
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (closes[j] - m) * (closes[j] - m);
    const sd = Math.sqrt(v / n);
    up[i] = m + k * sd;
    low[i] = m - k * sd;
  }
  return { mid, up, low };
}

/** ATR(14)：平均真实波幅（Wilder 平滑）。
 *  TR = max(当日高-低, |当日高-前收|, |当日低-前收|)；前 n 根为预热（NaN），
 *  与 RSI/KDJ 的递推口径一致，回测逐 bar 读取时 i < n-1 的值为 NaN（无未来函数）。 */
export function atr(bars: Array<{ high: number; low: number; close: number }>, n = 14): number[] {
  const out: number[] = new Array(bars.length).fill(NaN);
  if (bars.length < 2) return out;
  const firstTr = bars[0].high - bars[0].low;
  let avg = Number.isFinite(firstTr) && firstTr > 0 ? firstTr : NaN;
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    const pc = bars[i - 1].close;
    const tr1 = Number.isFinite(h) && Number.isFinite(l) ? h - l : NaN;
    const tr2 = Number.isFinite(h) && Number.isFinite(pc) && pc > 0 ? Math.abs(h - pc) : NaN;
    const tr3 = Number.isFinite(l) && Number.isFinite(pc) && pc > 0 ? Math.abs(l - pc) : NaN;
    const cur = Math.max(tr1, tr2, tr3);
    if (!Number.isFinite(cur) || cur < 0) continue;
    if (Number.isNaN(avg)) avg = cur;
    else avg = (avg * (n - 1) + cur) / n;
    if (i >= n - 1) out[i] = avg;
  }
  return out;
}

/** 最近一根 ATR 值（单点读取用） */
export function lastAtrOf(bars: Array<{ high: number; low: number; close: number }>, n = 14): number {
  return lastValue(atr(bars, n));
}

/** 扫描 MACD DIF/DEA 交叉点：返回金叉与死叉的索引数组 */
export function scanCross(a: number[], b: number[]): { gold: number[]; death: number[] } {
  const gold: number[] = [];
  const death: number[] = [];
  for (let i = 1; i < a.length; i++) {
    const a1 = a[i - 1];
    const b1 = b[i - 1];
    const a0 = a[i];
    const b0 = b[i];
    if ([a1, b1, a0, b0].some((x) => Number.isNaN(x))) continue;
    if (a1 <= b1 && a0 > b0) gold.push(i);
    else if (a1 >= b1 && a0 < b0) death.push(i);
  }
  return { gold, death };
}

/** 最近一次交叉：a 上穿 b → gold；下穿 → death */
export function lastCross(a: number[], b: number[]): 'gold' | 'death' | null {
  for (let i = a.length - 1; i >= 1; i--) {
    const a1 = a[i - 1];
    const b1 = b[i - 1];
    const a0 = a[i];
    const b0 = b[i];
    if ([a1, b1, a0, b0].some((x) => Number.isNaN(x))) continue;
    if (a1 <= b1 && a0 > b0) return 'gold';
    if (a1 >= b1 && a0 < b0) return 'death';
  }
  return null;
}

export function lastValue(arr: number[]): number {
  if (arr.length === 0) return NaN;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (!Number.isNaN(arr[i])) return arr[i];
  }
  return NaN;
}

export interface TechSignals {
  macdCross: 'gold' | 'death' | null;
  kdjCross: 'gold' | 'death' | null;
  rsi: number;
  ma5: number;
  ma10: number;
  ma20: number;
  ma60: number;
  dif: number;
  dea: number;
  hist: number;
  kVal: number;
  dVal: number;
  jVal: number;
  maAlign: boolean;
  aboveMa20: boolean;
  aboveMa60: boolean;
  breakHigh: boolean;
  limitState: 'up' | 'down' | 'none';
  chg60d: number;      // 60日涨跌幅 %
  volumeSurge: number; // 量比：当日量 / 前5日均量
}

/** 判断涨跌停状态（主板 ±10%、创业板 ±20%；2026-07-06 起主板 ST 亦为 ±10%，与普通股同） */
function limitStateOf(stock: StockRow): 'up' | 'down' | 'none' {
  const up = limitDetectOf(stock.code, stock.name);
  if (stock.pct >= up) return 'up';
  if (stock.pct <= -up) return 'down';
  return 'none';
}

/** 基于日K与行情计算技术面信号（供选股引擎与详情页使用）
 *  ⚠️ 实现口径：完全建立在 computeTechSeries 之上，只取序列末项。
 *  目的 —— 让「界面看到的信号」与「回测统计的信号」数学同源（此前两处各有一套实现，口径不一致）。 */
export function computeTech(bars: KlineBar[], stock: StockRow): TechSignals {
  const s = computeTechSeries(bars);
  return {
    macdCross: lastOf(s.macdCross) ?? null,
    kdjCross: lastOf(s.kdjCross) ?? null,
    rsi: lastValue(s.rsi),
    ma5: lastValue(s.ma5),
    ma10: lastValue(s.ma10),
    ma20: lastValue(s.ma20),
    ma60: lastValue(s.ma60),
    dif: lastValue(s.dif),
    dea: lastValue(s.dea),
    hist: lastValue(s.hist),
    kVal: lastValue(s.k),
    dVal: lastValue(s.d),
    jVal: lastValue(s.j),
    maAlign: lastOf(s.maAlign) === true,
    aboveMa20: lastOf(s.aboveMa20) === true,
    aboveMa60: lastOf(s.aboveMa60) === true,
    breakHigh: lastOf(s.breakHigh) === true,
    limitState: limitStateOf(stock),
    chg60d: lastValue(s.chg60d),
    volumeSurge: lastValue(s.volumeSurge)
  };
}

/* ---------------- 全序列技术指标（回测与界面共用同一口径，消除"两个定义"） ---------------- */

function lastOf<T>(arr: T[]): T | undefined {
  return arr.length > 0 ? arr[arr.length - 1] : undefined;
}

/** 逐点「最近一次交叉方向」：与 lastCross(a.slice(0,i+1), b.slice(0,i+1)) 完全等价，但只需 O(n) 一次遍历 */
function crossStateOf(a: number[], b: number[]): ('gold' | 'death' | null)[] {
  const out: ('gold' | 'death' | null)[] = [];
  let cur: 'gold' | 'death' | null = null;
  for (let i = 0; i < a.length; i++) {
    if (i >= 1) {
      const a1 = a[i - 1];
      const b1 = b[i - 1];
      const a0 = a[i];
      const b0 = b[i];
      if (![a1, b1, a0, b0].some((x) => Number.isNaN(x))) {
        if (a1 <= b1 && a0 > b0) cur = 'gold';
        else if (a1 >= b1 && a0 < b0) cur = 'death';
      }
    }
    out.push(cur);
  }
  return out;
}

export interface TechSeries {
  ma5: number[]; ma10: number[]; ma20: number[]; ma60: number[];
  dif: number[]; dea: number[]; hist: number[];
  rsi: number[];
  k: number[]; d: number[]; j: number[];
  /** 最近一次交叉方向（同 lastCross 语义：'gold' 表示当前处于金叉之后的状态，而非"今日刚交叉"） */
  macdCross: ('gold' | 'death' | null)[];
  kdjCross: ('gold' | 'death' | null)[];
  maAlign: boolean[];
  aboveMa20: boolean[];
  aboveMa60: boolean[];
  breakHigh: boolean[];
  chg60d: number[];
  volumeSurge: number[];
}

/** 一次性计算全序列指标。每项只依赖 i 及之前的数据（EMA/RSI/KDJ 均为递推），
 *  所以「逐 bar 读取 series[i]」与「逐 bar 只用 bars.slice(0,i+1) 重算」数学等价，不存在未来函数。 */
export function computeTechSeries(bars: KlineBar[]): TechSeries {
  const closes = bars.map((b) => b.close);
  const n = bars.length;
  const ma5 = sma(closes, 5);
  const ma10 = sma(closes, 10);
  const ma20 = sma(closes, 20);
  const ma60 = sma(closes, 60);
  const { dif, dea, hist } = macd(closes);
  const rsiArr = rsi(closes, 14);
  const kd = kdj(bars);
  const maAlign: boolean[] = new Array(n).fill(false);
  const aboveMa20: boolean[] = new Array(n).fill(false);
  const aboveMa60: boolean[] = new Array(n).fill(false);
  const breakHigh: boolean[] = new Array(n).fill(false);
  const chg60d: number[] = new Array(n).fill(NaN);
  const volumeSurge: number[] = new Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (![ma5[i], ma10[i], ma20[i], ma60[i]].some((x) => Number.isNaN(x))) {
      maAlign[i] = ma5[i] > ma10[i] && ma10[i] > ma20[i] && ma20[i] > ma60[i];
    }
    aboveMa20[i] = !Number.isNaN(ma20[i]) && closes[i] > ma20[i];
    aboveMa60[i] = !Number.isNaN(ma60[i]) && closes[i] > ma60[i];
    // 量比（当日量 / 前5日均量）与放量突破20日高，窗口与单点版逐一对齐
    if (i >= 5) {
      let vs = 0;
      for (let j = i - 5; j <= i - 1; j++) vs += bars[j].volume;
      const avgV = vs / 5;
      if (avgV > 0) {
        volumeSurge[i] = bars[i].volume / avgV;
        if (i >= 21) {
          let maxH = -Infinity;
          for (let j = i - 20; j <= i - 1; j++) if (bars[j].high > maxH) maxH = bars[j].high;
          breakHigh[i] = closes[i] > maxH && bars[i].volume >= avgV * 1.2;
        }
      }
    }
    // 60日涨跌幅
    if (i >= 60) {
      const base = closes[i - 60];
      if (Number.isFinite(base) && base > 0) chg60d[i] = (closes[i] / base - 1) * 100;
    }
  }
  return {
    ma5, ma10, ma20, ma60,
    dif, dea, hist,
    rsi: rsiArr,
    k: kd.k, d: kd.d, j: kd.j,
    macdCross: crossStateOf(dif, dea),
    kdjCross: crossStateOf(kd.k, kd.d),
    maAlign, aboveMa20, aboveMa60, breakHigh, chg60d, volumeSurge
  };
}

/** 取第 i 根 bar 的技术信号（回测逐 bar 用）。
 *  limitState 恒为 'none'：回测没有历史实时涨跌幅，且信号判定不使用该字段。 */
export function techAt(s: TechSeries, i: number): TechSignals {
  return {
    macdCross: s.macdCross[i] ?? null,
    kdjCross: s.kdjCross[i] ?? null,
    rsi: s.rsi[i],
    ma5: s.ma5[i],
    ma10: s.ma10[i],
    ma20: s.ma20[i],
    ma60: s.ma60[i],
    dif: s.dif[i],
    dea: s.dea[i],
    hist: s.hist[i],
    kVal: s.k[i],
    dVal: s.d[i],
    jVal: s.j[i],
    maAlign: s.maAlign[i],
    aboveMa20: s.aboveMa20[i],
    aboveMa60: s.aboveMa60[i],
    breakHigh: s.breakHigh[i],
    limitState: 'none',
    chg60d: s.chg60d[i],
    volumeSurge: s.volumeSurge[i]
  };
}
