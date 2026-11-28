// 周期聚合：月线 → 年线
// 腾讯 ifzq（newfqkline）只提供 day/week/month 三档，没有 year；
// 年K 在前端由月线聚合，口径：开=首月开、收=末月收、高=全年最高、低=全年最低、量额求和。
// 不补 KlinePeriod 类型（那会牵连 api 的 PERIOD_PARAM/COUNT 映射），只在 UI 侧多一个 tab。
import type { KlineBar } from '../types';

export function aggregateYear(months: KlineBar[]): KlineBar[] {
  const out: KlineBar[] = [];
  let cur: KlineBar | null = null;
  for (const b of months) {
    const y = String(b.date).slice(0, 4);
    if (!cur || cur.date !== y) {
      if (cur) out.push(cur);
      cur = {
        date: y,
        open: b.open,
        close: b.close,
        high: b.high,
        low: b.low,
        volume: b.volume,
        amount: b.amount
      };
    } else {
      cur.close = b.close;
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.volume += b.volume;
      cur.amount += b.amount;
    }
  }
  if (cur) out.push(cur);
  return out;
}
