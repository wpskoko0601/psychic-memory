/* 大盘环境探测 + 个股日K拉取 —— 自 RecommendTab 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为。 */
import type { KlineBar } from '../../types';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import { fetchIndexKline, fetchKline } from '../../data/api';

// 拉取真实日K；历史不足 100 根（新股/次新）或拉取失败返回 null——不参与荐股，
// 避免用模拟K线计算出的失真技术指标（此前导致支撑位等价格与现价悬殊）
export async function getBars(code: string): Promise<KlineBar[] | null> {
  try {
    const bars = (await fetchDailyKSwitch<KlineBar>(code, () => fetchKline(code, 'day'))).bars;
    return bars && bars.length >= 100 ? bars : null;
  } catch {
    return null;
  }
}

/** 市场环境：大盘（上证指数）20日线上=强势全力，线下=弱势降档 */
export interface EnvState {
  strong: boolean;  // 指数收盘 ≥ MA20
  idxClose: number; // 当前指数点位
  ma20: number;     // 20日均线
  idxPct: number;   // 指数近5日涨跌幅 %
}

export async function detectEnv(): Promise<EnvState | null> {
  try {
    const bars = await fetchIndexKline('000001', 80);
    if (!bars || bars.length < 25) return null;
    const closes = bars.map((b) => b.close);
    const last = closes[closes.length - 1];
    const ma20 = closes.slice(-20).reduce((s, v) => s + v, 0) / 20;
    const base5 = closes[closes.length - 6];
    const idxPct = base5 > 0 ? (last / base5 - 1) * 100 : NaN;
    return { strong: last >= ma20, idxClose: last, ma20, idxPct };
  } catch {
    return null;
  }
}
