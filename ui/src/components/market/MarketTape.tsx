/* 跑马灯 + 行业温度等工具 —— 自 MarketOverview 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { IndexQuote, IndustryStat, KlineBar, StockRow } from '../../types';
import { fmtPct, fmtPrice, trendClass, fmtBig } from '../../utils/format';
import { FlashNum } from '../common/FlashNum';

export function MarketTape({ indices, picks }: { indices: IndexQuote[]; picks: StockRow[] }) {
  const items = useMemo(
    () => [
      ...indices.map((ix) => ({ k: 'i' + ix.code, name: ix.name, code: ix.code, price: ix.price, pct: ix.pct })),
      ...picks.map((s) => ({ k: 's' + s.code, name: s.name, code: s.code, price: s.price, pct: s.pct }))
    ].filter((it) => Number.isFinite(it.price)),
    [indices, picks]
  );
  /* 顺序锁死：只在「集合（代码串）」变化时重排，价格每 3 秒更新不动顺序 ——
   * 否则榜首 12 只按涨跌幅重排会让 sig 每轮变，动画每 3 秒重头播 = 跳动。
   * 价格原地刷新、顺序不动，才是"滚动"而不是"每轮跳一次序"。 */
  const orderRef = useRef<string[] | null>(null);
  const codeSet = items.map((i) => i.k).join('|');
  if (orderRef.current === null || orderRef.current.join('|') !== codeSet) {
    orderRef.current = items.map((i) => i.k);
  }
  const ordered = orderRef.current
    .map((k) => items.find((i) => i.k === k))
    .filter((x): x is { k: string; name: string; code: string; price: number; pct: number } => Boolean(x));
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  /* true = 内容比可视区宽、正在 kiosk 滚动；false = 静止（is-one：可横滑看全） */
  const [rolling, setRolling] = useState(false);

  /* 动画只建一次、常驻运行：动画时长只与容器宽度有关，与价格/顺序无关。
   * 依赖留空数组，数据每 3 秒刷新（价格/顺序变）都不再重启动画 ⇒ 不再跳动；
   * 仅容器尺寸变化时由 ResizeObserver 重算。 */
  useEffect(() => {
    const wrap = wrapRef.current;
    const track = trackRef.current;
    if (!wrap || !track) return;
    const reduce =
      typeof window.matchMedia === 'function' &&
      (window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
        window.matchMedia('(max-width: 767px)').matches /* 手机档（≤767）：不动 */);
    const calc = () => {
      track.getAnimations().forEach((a) => a.cancel());
      const vw = wrap.clientWidth;
      /* DOM 里渲染两份相同内容；一份的宽度 = scrollWidth / 2。 */
      const one = track.scrollWidth / 2;
      if (!vw || !one || reduce) {
        setRolling(false);
        return;
      }
      setRolling(true);
      /* 滚完一份立即回到起点，第二份与开头重合 ⇒ 无缝循环。 */
      const dur = Math.max(12000, one / 0.02);
      track.animate(
        [{ transform: 'translateX(0)' }, { transform: 'translateX(' + -one + 'px)' }],
        { duration: dur, iterations: Infinity, easing: 'linear' }
      );
    };
    calc();
    const ro = new ResizeObserver(calc);
    ro.observe(wrap);
    return () => {
      ro.disconnect();
      track.getAnimations().forEach((a) => a.cancel());
    };
  }, []);

  if (!ordered.length) return null;
  /* 悬停暂停 / 移出续播（WAAPI 没有 CSS 的 animation-play-state，JS 代劳） */
  const hold = (pause: boolean) => {
    const anims = trackRef.current?.getAnimations() ?? [];
    for (const a of anims) (pause ? a.pause() : a.play());
  };
  return (
    <div
      className={'ov-tape' + (rolling ? '' : ' is-one')}
      aria-hidden="true"
      ref={wrapRef}
      onMouseEnter={() => hold(true)}
      onMouseLeave={() => hold(false)}
    >
      <div className="ov-tape-track" ref={trackRef}>
        {ordered.concat(ordered).map((it, idx) => (
          <span className="ov-tape-item" key={it.k + '-' + idx}>
            <span className="ov-tape-nm">{it.name}</span>
            <i className={trendClass(it.pct)}>
              <FlashNum v={it.pct} fmt={fmtPct} />
            </i>
            {/* 设计稿异动条 = 名称 + 涨跌 + 灰色原因标签。原因里唯一有真源的是
                涨停/跌停（涨跌幅到位即事实）；其余（龙虎榜/突破平台等）没有逐票
                实时归因数据，不编 —— 有真源才出标签。绝对价格对看盘无用，删。 */}
            {it.pct >= 9.9 && <em className="ov-tape-tag">涨停</em>}
            {it.pct <= -9.9 && <em className="ov-tape-tag">跌停</em>}
          </span>
        ))}
      </div>
    </div>
  );
}


/**
 * 行业温度一句话（任务卡100 第 3 条）：把原「行业涨幅榜 12 行」压成一行读数。
 *
 * 【集中度怎么算、为什么这么算】取平均涨幅最高的 3 个行业，其 |avgPct| 之和 ÷ 全部行业
 *   |avgPct| 之和。它回答的是「今天的涨幅是撒胡椒面，还是挤在少数几个行业里」——
 *   不看集中度只看领涨行业名，会漏掉「只有一个行业在涨、其余全趴着」这种盘面。
 *   ⚠️ 分母为 0（全平盘）⇒ 返回 null，界面整句不显示，不编一个 0%。
 */
export function indTempOf(ind: IndustryStat[]): { lead: string; leadPct: number; top3: number } | null {
  const rows = ind.filter((x) => Number.isFinite(x.avgPct));
  if (rows.length === 0) return null;
  const sum = rows.reduce((n, x) => n + Math.abs(x.avgPct), 0);
  if (!(sum > 0)) return null;
  const top = [...rows].sort((a, b) => b.avgPct - a.avgPct).slice(0, 3);
  const top3 = (top.reduce((n, x) => n + Math.abs(x.avgPct), 0) / sum) * 100;
  return { lead: top[0].name, leadPct: top[0].avgPct, top3 };
}

/** 本地日期 YYYY-MM-DD（与腾讯日K日期同格式），用于判断最后一根K线是不是今天 */
export function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 今日交易时段已过比例（9:30-11:30 + 13:00-15:00 共 240 分钟）；开盘前返回 NaN */
export function sessionElapsed(): number {
  const now = new Date();
  const t = now.getHours() * 60 + now.getMinutes();
  const open = 9 * 60 + 30;
  if (t <= open) return NaN;
  let used = Math.min(t, 11 * 60 + 30) - open;
  if (t > 13 * 60) used += Math.min(t, 15 * 60) - 13 * 60;
  return Math.max(0, Math.min(1, used / 240));
}

export interface IndexCardInfo {
  chg5d: number;
  chg20d: number;
  prevAmount: number;
  volRatio: number;
}

/** 由日K推导「5/20日涨跌幅 + 昨日成交额 + 时点校准量能」。
 *
 *  量能必须做时段校准：13:34 时今日 5774 亿 vs 昨日全天 8341 亿，直接比是「缩量 31%」，
 *  但当时只走了 154/240 分钟，换算后其实是「放量 8%」—— 不校准会得出方向相反的结论，
 *  所以取不到交易日/时段信息时宁可不显示这一项。 */
export function indexCardInfo(idx: IndexQuote, bars: KlineBar[], today: string): IndexCardInfo {
  const n = bars.length;
  const lastIsToday = n > 0 && bars[n - 1].date === today;
  // 最新值：今天有K线时用实时价，否则用最后一根收盘价（盘前/非交易日）
  const latest = lastIsToday && Number.isFinite(idx.price) ? idx.price : n > 0 ? bars[n - 1].close : NaN;
  // 5/20日涨跌幅：一律回看 k 个交易日的收盘（今天有K线时最新=今天）
  const over = (k: number) => {
    const bi = n - 1 - k;
    if (bi < 0 || !Number.isFinite(latest)) return NaN;
    const base = bars[bi].close;
    return base > 0 ? (latest / base - 1) * 100 : NaN;
  };
  const prevAmount = (lastIsToday ? bars[n - 2]?.amount : bars[n - 1]?.amount) || NaN;
  const elapsed = sessionElapsed();
  const volRatio =
    lastIsToday && Number.isFinite(elapsed) && elapsed > 0.04 && prevAmount > 0 && idx.amount > 0
      ? (idx.amount / (prevAmount * elapsed)) * 100
      : NaN;
  return { chg5d: over(5), chg20d: over(20), prevAmount, volRatio };
}

