// 多窗口 K 线盯盘（2026-12-01 · 吸收自糖葫芦「多图 K 线窗口」，按合纵节拍自研）
//
// 【设计约束】
//  1. 单一节拍：每格直接用 store 的 useKline（自带 5 分钟 LRU 缓存），不另起定时器、不另建缓存层。
//     16 格首次各拉一次，之后 5 分钟内 0 次新请求 —— 日 K 盘中不变，不必跟 3s 行情节拍重拉。
//  2. 懒渲染：视口外的格子不初始化 ECharts 实例（每个实例 2~4 MB 内存）。
//     IntersectionObserver 进视口才挂 <KlineChart>，离开视口不卸载（避免反复 init/dispose 抖动）。
//  3. 不做跨格联动：各格 K 线长度不同，ECharts connect 会错位；每格独立缩放。
//  4. 格子上限 16（4×4）—— 糖葫芦的 300 是服务端推流数字，合纵是轮询，不做。
import { useEffect, useMemo, useRef, useState } from 'react';
import { KlineChart, type SubIndicator, type KChartPeriod } from './KlineChart';
import { useKline } from '../../data/store';
import type { KlinePeriod, StockRow } from '../../types';

export const MULTI_GRID_MAX = 16;
const LAZY_ROOT_MARGIN = '200px';

/** 一格 K 线：视口内才渲染图表；标题行始终渲染（名称/涨跌幅从 store 查，不另拉） */
function GridCell({ code, stock, period, sub2, height }: {
  code: string;
  stock: StockRow | undefined;
  period: KlinePeriod;
  sub2: SubIndicator;
  height: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          io.disconnect();
        }
      },
      { rootMargin: LAZY_ROOT_MARGIN }
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // enabled = inView：视口外连 K 线数据都不拉，进视口才取
  const { bars, status } = useKline(code, period, 'qfq', inView);

  const pct = stock?.pct;
  const pctCls = pct === undefined || !Number.isFinite(pct) ? '' : pct > 0 ? 'up' : pct < 0 ? 'down' : '';
  const name = stock?.name || code;

  return (
    <div className="mg-cell" ref={ref}>
      <div className="mg-cell__head">
        <span className="mg-cell__name">{name}</span>
        <span className="mg-cell__code">{code}</span>
        <span className={`mg-cell__pct ${pctCls}`}>
          {pct !== undefined && Number.isFinite(pct) ? `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%` : '—'}
        </span>
      </div>
      {!inView ? (
        <div className="mg-cell__ph" style={{ height }} />
      ) : status === 'error' ? (
        <div className="mg-cell__err" style={{ height }}>行情源无响应</div>
      ) : (
        <KlineChart bars={bars} height={height} sub2={sub2} period={period as KChartPeriod} />
      )}
    </div>
  );
}

export interface MultiGridProps {
  /** 要盯的代码列表（已去重、已截断到 MULTI_GRID_MAX） */
  codes: string[];
  period: KlinePeriod;
  sub2: SubIndicator;
  /** 1~4 列；窄屏由 CSS 媒体查询自动降列，这里只是桌面档 */
  cols: number;
  cellHeight: number;
  /** store 的 stocks，用来查名称/涨跌幅（不另拉接口） */
  stocks: StockRow[];
}

/** 多窗口网格：名称/涨跌幅从 store 的 stocks 里查，不另拉 */
export function MultiGrid({ codes, period, sub2, cols, cellHeight, stocks }: MultiGridProps) {
  const byCode = useMemo(() => {
    const m = new Map<string, StockRow>();
    for (const s of stocks) m.set(s.code, s);
    return m;
  }, [stocks]);
  const gridStyle = useMemo(
    () => ({ gridTemplateColumns: `repeat(${Math.min(Math.max(cols, 1), 4)}, minmax(0, 1fr))` }),
    [cols]
  );
  return (
    <div className="mg-grid" style={gridStyle}>
      {codes.map((code) => (
        <GridCell
          key={code}
          code={code}
          period={period}
          sub2={sub2}
          height={cellHeight}
          stock={byCode.get(code)}
        />
      ))}
    </div>
  );
}
