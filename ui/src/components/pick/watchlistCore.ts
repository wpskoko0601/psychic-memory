/* 自选股模块级配置与工具 —— 自 Watchlist 拆出（P2-4，2026-10-23）。只搬不改。 */
import type { KlineBar } from '../../types';

export const POLL_MS = 3000; // 与全局行情同频（最低实时档 3s）；界面标「实时刷新」不再写死数字
export const BREAK_CHECK_MS = 10 * 60 * 1000; // 破位检测频率：每10分钟
export const REMOVED_KEY = 'ss_watch_removed';

export interface RemovedRec {
  code: string;
  name: string;
  price: number;
  support: number;
  time: number;
}

/** 近端支撑：MA20 与近20日前低中更贴近现价者（距现价>20% 视为无实操意义），现价跌破即"破位" */
export function supportOf(bars: KlineBar[], price: number): number | null {
  if (!bars || bars.length < 30 || !Number.isFinite(price) || price <= 0) return null;
  const closes = bars.slice(-20).map((b) => b.close).filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 10) return null;
  const ma20 = closes.reduce((s, v) => s + v, 0) / closes.length;
  const lows = bars.slice(-20).map((b) => b.low).filter((v) => Number.isFinite(v) && v > 0);
  const l20 = lows.length > 0 ? Math.min(...lows) : NaN;
  const cand = [ma20, l20].filter((v) => Number.isFinite(v) && v > 0 && v < price && (price / v - 1) * 100 <= 20);
  return cand.length > 0 ? Math.max(...cand) : null;
}

export type SortKey =
  | 'code'
  | 'price'
  | 'pct'
  | 'chg'
  | 'open'
  | 'high'
  | 'low'
  | 'turnover'
  | 'volumeRatio'
  | 'amount'
  | 'totalMv';

export interface Col {
  key: SortKey | null;
  label: string;
}

export const COLUMNS: Col[] = [
  { key: 'code', label: '代码' },
  { key: null, label: '名称' },
  { key: 'price', label: '现价' },
  { key: 'pct', label: '涨跌幅' },
  { key: 'chg', label: '涨跌额' },
  { key: 'open', label: '今开' },
  { key: 'high', label: '最高' },
  { key: 'low', label: '最低' },
  { key: 'turnover', label: '换手率' },
  { key: 'volumeRatio', label: '量比' },
  { key: 'amount', label: '成交额' },
  { key: 'totalMv', label: '总市值' },
  { key: null, label: '行业' },
  { key: null, label: '操作' }
];
