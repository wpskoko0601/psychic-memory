// 条件警报引擎（2026-12-01 · 吸收糖葫芦「警报条件」，纯函数、无 React 依赖、可单测）
//
// 【设计约束】
//  1. 纯函数：evaluate(rule, bars, stock) → AlertEvent | null。不读 localStorage、不发通知，
//     所有副作用在 AlertCenter 组件里。方便单测，也方便以后接回测。
//  2. 只看「最后一根」：金叉/死叉只认 bars 末尾新出的叉（倒数第二根没叉、最后一根有叉）。
//     避免历史信号反复触发。
//  3. 评估时机由调用方决定：首版只在收盘后评估（盘中未收盘 K 线会闪现假叉），这里不管时段。
//  4. 数据不足返回 null，不抛错 —— 一条规则的坏数据不能拖垮整批评估。
import { macd, sma } from './indicators';
import type { KlineBar, StockRow } from '../types';

export type AlertKind = 'goldCross' | 'deathCross' | 'breakout20' | 'pctGt' | 'pctLt';

export interface AlertRule {
  id: string;
  code: string;
  kind: AlertKind;
  /** pctGt/pctLt 的阈值（%）；其余 kind 忽略 */
  arg?: number;
  note?: string;
}

export interface AlertEvent {
  ruleId: string;
  code: string;
  name: string;
  kind: AlertKind;
  /** 触发依据的 K 线日期（pctGt/pctLt 无 K 线，用 stock 的当日 —— 留空串） */
  barDate: string;
  at: Date;
  detail: string;
}

export const ALERT_KIND_LABEL: Record<AlertKind, string> = {
  goldCross: 'MACD 金叉',
  deathCross: 'MACD 死叉',
  breakout20: '突破 20 日高',
  pctGt: '涨幅 ≥',
  pctLt: '跌幅 ≤'
};

/** 生成稳定的去重键：同一规则 + 同一根 K 线 = 同一事件，不重复弹 */
export function eventKey(e: Pick<AlertEvent, 'ruleId' | 'barDate'>): string {
  return `${e.ruleId}@${e.barDate || '_'}`;
}

/** 最后一根是否新出金叉/死叉：倒数第二根没叉、最后一根有叉 */
function crossOnLastBar(closes: number[], want: 'gold' | 'death'): boolean {
  const n = closes.length;
  if (n < 35) return false; // MACD(12,26,9) 至少要 26+9 根才稳定
  const { dif, dea } = macd(closes);
  const a1 = dif[n - 2];
  const b1 = dea[n - 2];
  const a0 = dif[n - 1];
  const b0 = dea[n - 1];
  if ([a1, b1, a0, b0].some((x) => Number.isNaN(x))) return false;
  if (want === 'gold') return a1 <= b1 && a0 > b0;
  return a1 >= b1 && a0 < b0;
}

/** 最后一根收盘 > 前 20 根最高价 */
function breakoutOnLastBar(bars: KlineBar[]): boolean {
  const n = bars.length;
  if (n < 21) return false;
  const last = bars[n - 1].close;
  let hh = -Infinity;
  for (let i = n - 21; i < n - 1; i++) hh = Math.max(hh, bars[i].high);
  return Number.isFinite(last) && Number.isFinite(hh) && last > hh;
}

/** 评估一条规则。返回 null 表示未触发 / 数据不足 / 规则与数据不匹配。 */
export function evaluate(rule: AlertRule, bars: KlineBar[], stock: Pick<StockRow, 'code' | 'name' | 'pct'> | null, now: Date = new Date()): AlertEvent | null {
  if (!rule || !rule.code) return null;
  const name = stock?.name || rule.code;
  const lastBar = bars && bars.length > 0 ? bars[bars.length - 1] : null;
  const barDate = lastBar ? lastBar.date : '';

  const fire = (detail: string): AlertEvent => ({
    ruleId: rule.id,
    code: rule.code,
    name,
    kind: rule.kind,
    barDate,
    at: now,
    detail
  });

  switch (rule.kind) {
    case 'goldCross':
    case 'deathCross': {
      if (!bars || bars.length === 0) return null;
      const closes = bars.map((b) => b.close);
      const want = rule.kind === 'goldCross' ? 'gold' : 'death';
      if (!crossOnLastBar(closes, want)) return null;
      return fire(`${want === 'gold' ? 'DIF 上穿 DEA' : 'DIF 下穿 DEA'}（${barDate}）`);
    }
    case 'breakout20': {
      if (!bars || bars.length === 0) return null;
      if (!breakoutOnLastBar(bars)) return null;
      return fire(`收盘 ${lastBar!.close.toFixed(2)} 突破前 20 日高（${barDate}）`);
    }
    case 'pctGt':
    case 'pctLt': {
      if (!stock || !Number.isFinite(stock.pct)) return null;
      const th = typeof rule.arg === 'number' && Number.isFinite(rule.arg) ? rule.arg : rule.kind === 'pctGt' ? 5 : -5;
      const hit = rule.kind === 'pctGt' ? stock.pct >= th : stock.pct <= th;
      if (!hit) return null;
      return fire(`${stock.pct > 0 ? '+' : ''}${stock.pct.toFixed(2)}% ${rule.kind === 'pctGt' ? '≥' : '≤'} ${th}%`);
    }
    default:
      return null;
  }
}

/** 批量评估：任一规则抛错只跳过它，不拖垮整批 */
export function evaluateAll(rules: AlertRule[], data: Map<string, { bars: KlineBar[]; stock: Pick<StockRow, 'code' | 'name' | 'pct'> | null }>, now: Date = new Date()): AlertEvent[] {
  const out: AlertEvent[] = [];
  for (const r of rules) {
    try {
      const d = data.get(r.code);
      const ev = evaluate(r, d?.bars ?? [], d?.stock ?? null, now);
      if (ev) out.push(ev);
    } catch {
      /* 单条规则坏数据：跳过 */
    }
  }
  return out;
}

/** 均线多头排列（备用：给 AlertCenter 的「快加规则」用） */
export function isBullAlign(bars: KlineBar[]): boolean {
  const closes = bars.map((b) => b.close);
  if (closes.length < 60) return false;
  const m5 = last(sma(closes, 5));
  const m10 = last(sma(closes, 10));
  const m20 = last(sma(closes, 20));
  const m60 = last(sma(closes, 60));
  return [m5, m10, m20, m60].every((x) => Number.isFinite(x)) && m5 > m10 && m10 > m20 && m20 > m60;
}

function last(arr: number[]): number {
  for (let i = arr.length - 1; i >= 0; i--) if (!Number.isNaN(arr[i])) return arr[i];
  return NaN;
}
