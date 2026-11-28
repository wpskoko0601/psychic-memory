// 智能选股引擎：条件定义、判定、综合评分与预设策略
import type { KlineBar, StockRow } from '../types';
import { clamp } from '../utils/format';
import { computeTech, type TechSignals } from '../utils/indicators';

export type ScreenerField =
  | 'pct'
  | 'price'
  | 'turnover'
  | 'volumeSurge'
  | 'amount'
  | 'amplitude'
  | 'pe'
  | 'pb'
  | 'totalMv'
  | 'floatMv'
  | 'chg60d'
  | 'rsi'
  | 'macdCross'
  | 'kdjCross'
  | 'maAlign'
  | 'aboveMa20'
  | 'aboveMa60'
  | 'breakHigh'
  | 'limit';

export interface FieldDef {
  field: ScreenerField;
  label: string;
  unit: string;
  kind: 'range' | 'choice';
  hint?: string;
  choices?: { value: string; label: string }[];
  placeholder?: string;
}

export const FIELD_DEFS: FieldDef[] = [
  { field: 'pct', label: '涨跌幅', unit: '%', kind: 'range', hint: '如 3 ~ 10' },
  { field: 'price', label: '最新价', unit: '元', kind: 'range' },
  { field: 'turnover', label: '换手率', unit: '%', kind: 'range' },
  { field: 'volumeSurge', label: '量比(5日均量)', unit: '', kind: 'range', hint: '当日量/前5日均量，如 1.5 ~ 3' },
  { field: 'amount', label: '成交额', unit: '亿元', kind: 'range', hint: '按亿元输入' },
  { field: 'amplitude', label: '振幅', unit: '%', kind: 'range' },
  { field: 'pe', label: '市盈率(动)', unit: '', kind: 'range' },
  { field: 'pb', label: '市净率', unit: '', kind: 'range' },
  { field: 'totalMv', label: '总市值', unit: '亿元', kind: 'range', hint: '按亿元输入' },
  { field: 'floatMv', label: '流通市值', unit: '亿元', kind: 'range', hint: '按亿元输入' },
  { field: 'chg60d', label: '60日涨跌幅', unit: '%', kind: 'range' },
  { field: 'rsi', label: 'RSI(14)', unit: '', kind: 'range', hint: '如 30 ~ 70' },
  { field: 'macdCross', label: 'MACD', unit: '', kind: 'choice', choices: [{ value: 'gold', label: '金叉' }, { value: 'death', label: '死叉' }] },
  { field: 'kdjCross', label: 'KDJ', unit: '', kind: 'choice', choices: [{ value: 'gold', label: '金叉' }, { value: 'death', label: '死叉' }] },
  { field: 'maAlign', label: '均线多头排列', unit: '', kind: 'choice', choices: [{ value: 'yes', label: '是' }, { value: 'no', label: '否' }] },
  { field: 'aboveMa20', label: '价格 vs MA20', unit: '', kind: 'choice', choices: [{ value: 'above', label: '站上' }, { value: 'below', label: '跌破' }] },
  { field: 'aboveMa60', label: '价格 vs MA60', unit: '', kind: 'choice', choices: [{ value: 'above', label: '站上' }, { value: 'below', label: '跌破' }] },
  { field: 'breakHigh', label: '放量突破20日高', unit: '', kind: 'choice', choices: [{ value: 'yes', label: '是' }, { value: 'no', label: '否' }] },
  { field: 'limit', label: '涨跌停状态', unit: '', kind: 'choice', choices: [{ value: 'up', label: '涨停' }, { value: 'down', label: '跌停' }, { value: 'none', label: '非涨跌停' }] }
];

export interface ScreenerCondition {
  id: string;
  field: ScreenerField;
  min: number | null;
  max: number | null;
  choice: string | null;
}

export function fieldDef(field: ScreenerField): FieldDef {
  return FIELD_DEFS.find((f) => f.field === field)!;
}

/** 取某个字段的数值（单位统一换算为条件输入单位；技术面字段从 tech 取） */
function fieldValue(stock: StockRow, field: ScreenerField, tech: TechSignals | null): number {
  switch (field) {
    case 'pct':
      return stock.pct;
    case 'price':
      return stock.price;
    case 'turnover':
      return stock.turnover;
    case 'amount':
      return stock.amount / 1e8;
    case 'amplitude':
      return stock.amplitude;
    case 'pe':
      return stock.pe;
    case 'pb':
      return stock.pb;
    case 'totalMv':
      return stock.totalMv / 1e8;
    case 'floatMv':
      return stock.floatMv / 1e8;
    case 'chg60d':
      return tech && Number.isFinite(tech.chg60d) ? tech.chg60d : NaN;
    case 'volumeSurge':
      return tech && Number.isFinite(tech.volumeSurge) ? tech.volumeSurge : NaN;
    case 'rsi':
      return tech && Number.isFinite(tech.rsi) ? tech.rsi : NaN;
    default:
      return NaN;
  }
}

function inRange(v: number, min: number | null, max: number | null): boolean {
  if (Number.isNaN(v)) return false;
  if (min != null && v < min) return false;
  if (max != null && v > max) return false;
  return true;
}

function techCacheOf(tech: TechSignals | null, field: ScreenerField): boolean | null {
  if (!tech) return null;
  switch (field) {
    case 'macdCross':
      return tech.macdCross === 'gold' || tech.macdCross === 'death' ? true : null;
    case 'kdjCross':
      return tech.kdjCross === 'gold' || tech.kdjCross === 'death' ? true : null;
    case 'maAlign':
      return tech.maAlign;
    case 'aboveMa20':
      return tech.aboveMa20;
    case 'aboveMa60':
      return tech.aboveMa60;
    case 'breakHigh':
      return tech.breakHigh;
    case 'limit':
      return tech.limitState !== 'none' ? true : null;
    case 'rsi':
      return true; // 数值条件，单独处理
    default:
      return null;
  }
}

/** 是否需要K线数据才能判定 */
export function needsKline(field: ScreenerField): boolean {
  return ['macdCross', 'kdjCross', 'rsi', 'maAlign', 'aboveMa20', 'aboveMa60', 'breakHigh', 'limit', 'chg60d', 'volumeSurge'].includes(
    field
  );
}

/** 判定单条条件 */
export function evaluateCondition(
  cond: ScreenerCondition,
  stock: StockRow,
  tech: TechSignals | null
): boolean {
  const def = fieldDef(cond.field);
  if (def.kind === 'choice') {
    if (!cond.choice) return true;
    if (needsKline(cond.field)) {
      if (!tech) return true; // 无K线数据时视为通过（由调用方决定是否跳过）
      switch (cond.field) {
        case 'macdCross':
          return tech.macdCross === cond.choice;
        case 'kdjCross':
          return tech.kdjCross === cond.choice;
        case 'maAlign':
          return tech.maAlign === (cond.choice === 'yes');
        case 'aboveMa20':
          return tech.aboveMa20 === (cond.choice === 'above');
        case 'aboveMa60':
          return tech.aboveMa60 === (cond.choice === 'above');
        case 'breakHigh':
          return tech.breakHigh === (cond.choice === 'yes');
        case 'limit':
          return tech.limitState === cond.choice;
        default:
          return true;
      }
    }
    return true;
  }
  // range 条件
  const v = fieldValue(stock, cond.field, tech);
  return inRange(v, cond.min, cond.max);
}

/** 条件是否为空（无实际约束） */
export function isEmptyCondition(c: ScreenerCondition): boolean {
  const def = fieldDef(c.field);
  if (def.kind === 'choice') return !c.choice;
  return c.min == null && c.max == null;
}

/** 综合评分 0~100 */
export function scoreStock(stock: StockRow, tech: TechSignals | null): number {
  let s = 50;
  s += clamp(stock.pct, -10, 10) * 1.2;
  const c60 = tech && Number.isFinite(tech.chg60d) ? tech.chg60d : stock.chg60d;
  s += clamp(c60, -60, 60) * 0.4;
  if (tech) {
    if (tech.maAlign) s += 10;
    if (tech.macdCross === 'gold') s += 6;
    if (tech.macdCross === 'death') s -= 6;
    if (tech.breakHigh) s += 6;
    if (tech.aboveMa60) s += 4;
    if (tech.rsi >= 30 && tech.rsi <= 75) s += 4;
    if (tech.rsi < 30) s += 2; // 超卖反弹可能
  }
  if (stock.pe > 0 && stock.pe < 25) s += 5;
  else if (stock.pe > 60) s -= 4;
  if (stock.pb > 0 && stock.pb < 2) s += 3;
  s += clamp(Math.log10(stock.amount + 1) * 2, 0, 10);
  return Math.round(clamp(s, 0, 100));
}

export interface ScreenerResult {
  stock: StockRow;
  tech: TechSignals | null;
  score: number;
  hitCount: number;
  conditionCount: number;
}

/** 预设策略 */
export interface ScreenerPreset {
  name: string;
  desc: string;
  conditions: Omit<ScreenerCondition, 'id'>[];
}

export const PRESETS: ScreenerPreset[] = [
  {
    name: 'MACD金叉',
    desc: 'MACD指标近期金叉，短线转强信号',
    conditions: [{ field: 'macdCross', min: null, max: null, choice: 'gold' }]
  },
  {
    name: '均线多头排列',
    desc: 'MA5 > MA10 > MA20 > MA60，趋势向上',
    conditions: [{ field: 'maAlign', min: null, max: null, choice: 'yes' }]
  },
  {
    name: '放量突破',
    desc: '突破20日最高价且量比 ≥ 1.5',
    conditions: [
      { field: 'breakHigh', min: null, max: null, choice: 'yes' },
      { field: 'volumeSurge', min: 1.5, max: null, choice: null }
    ]
  },
  {
    name: '强势活跃股',
    desc: '涨幅>3%、换手率>3%、成交额>1亿',
    conditions: [
      { field: 'pct', min: 3, max: null, choice: null },
      { field: 'turnover', min: 3, max: null, choice: null },
      { field: 'amount', min: 1, max: null, choice: null }
    ]
  },
  {
    name: '超跌反弹候选',
    desc: 'RSI<35 且 60日跌幅>15%',
    conditions: [
      { field: 'rsi', min: null, max: 35, choice: null },
      { field: 'chg60d', min: null, max: -15, choice: null }
    ]
  },
  {
    name: '低估值蓝筹',
    desc: 'PE 5~20、PB<2、总市值>500亿',
    conditions: [
      { field: 'pe', min: 5, max: 20, choice: null },
      { field: 'pb', min: null, max: 2, choice: null },
      { field: 'totalMv', min: 500, max: null, choice: null }
    ]
  },
  {
    name: '放量上攻',
    desc: '量比≥1.5、涨幅>1%、成交额>2亿，资金关注度提升',
    conditions: [
      { field: 'volumeSurge', min: 1.5, max: null, choice: null },
      { field: 'pct', min: 1, max: null, choice: null },
      { field: 'amount', min: 2, max: null, choice: null }
    ]
  },
  {
    name: '底部放量启动',
    desc: '量比>2、RSI<50、站上MA20',
    conditions: [
      { field: 'volumeSurge', min: 2, max: null, choice: null },
      { field: 'rsi', min: null, max: 50, choice: null },
      { field: 'aboveMa20', min: null, max: null, choice: 'above' }
    ]
  },
  {
    name: 'KDJ金叉',
    desc: 'KDJ指标近期金叉',
    conditions: [{ field: 'kdjCross', min: null, max: null, choice: 'gold' }]
  }
];

export { computeTech };
export type { TechSignals };
