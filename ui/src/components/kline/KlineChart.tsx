// ECharts 图表：K线（蜡烛图+均线+BOLL+成交量+MACD/KDJ/RSI副图+买卖信号）与分时图
// 按需引入 echarts/core，显著减小打包体积
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as echarts from 'echarts/core';
import { graphic } from 'echarts/core';
import { CandlestickChart, LineChart, BarChart, ScatterChart } from 'echarts/charts';
import {
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkPointComponent
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsOption } from 'echarts';
import type { KlineBar, MinutePoint } from '../../types';
import { boll, kdj, macd, rsi, scanCross, sma } from '../../utils/indicators';
import { fmtBig, fmtHands, fmtPrice, fmtSign } from '../../utils/format';
import { useKlineRange } from '../../context';

echarts.use([
  CandlestickChart,
  LineChart,
  BarChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkPointComponent,
  CanvasRenderer
]);

/* 涨跌色统一引 :root 的 --c-up / --c-down（任务卡092）。
   ⚠️ echarts 画在 canvas 上，喂不了 var() 字符串，只能把计算值读出来；
      读不到（SSR / CSS 还没注入）就退回品牌正色本身，颜色不会跑偏。 */import { brandColor, TEXT, SPLIT, KJC, KDC, RSIC } from './klineColors';
import { useKlineOption } from './useKlineOption';
export function EChart({ option, height }: { option: EChartsOption; height: number }) {
  const elRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    chart.setOption(option, true);
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    chartRef.current?.setOption(option, true);
  }, [option]);

  return <div ref={elRef} style={{ width: '100%', height }} />;
}

/** 副图类型：MACD / KDJ / RSI */
export type SubIndicator = 'macd' | 'kdj' | 'rsi';

/** 图表周期（决定范围按钮的语义：日K的「近半年」=120根，周K的「近半年」=26根） */
export type KChartPeriod = 'day' | 'week' | 'month' | 'year';

export interface KlineOptionProps {
  bars: KlineBar[];
  sub2?: SubIndicator;
}

/** 显示范围选项（按周期给根数，默认聚焦近半年~近一年，避免全量挤压导致看不清） */
const RANGE_BY_PERIOD: Record<KChartPeriod, { label: string; n: number }[]> = {
  day: [
    { label: '近月', n: 22 },
    { label: '近季', n: 60 },
    { label: '近半年', n: 120 },
    { label: '近一年', n: 250 },
    { label: '全部', n: 0 }
  ],
  week: [
    { label: '近季', n: 13 },
    { label: '近半年', n: 26 },
    { label: '近一年', n: 52 },
    { label: '近两年', n: 104 },
    { label: '全部', n: 0 }
  ],
  month: [
    { label: '近半年', n: 6 },
    { label: '近一年', n: 12 },
    { label: '近两年', n: 24 },
    { label: '近五年', n: 60 },
    { label: '全部', n: 0 }
  ],
  year: [
    { label: '近三年', n: 3 },
    { label: '近五年', n: 5 },
    { label: '近十年', n: 10 },
    { label: '全部', n: 0 }
  ]
};
/** 各周期默认范围：日K 沿用全局记忆值；周/月/年K 各自初始值（不写全局，免得串档） */
const RANGE_DEFAULT: Record<Exclude<KChartPeriod, 'day'>, number> = { week: 52, month: 24, year: 0 };

export function KlineChart({
  bars,
  height = 480,
  sub2 = 'macd',
  period = 'day'
}: KlineOptionProps & { height?: number; period?: KChartPeriod }) {
  // 全局K线显示范围：日K 修改后所有页面的日K同步并持久化（周/月/年K 用各自局部值，避免"近半年"串成 120 周）
  const { range, setRange } = useKlineRange();
  const [otherRange, setOtherRange] = useState<Partial<Record<Exclude<KChartPeriod, 'day'>, number>>>({});
  const curN = period === 'day' ? range : otherRange[period] ?? RANGE_DEFAULT[period];
  const pickRange = (n: number) => {
    if (period === 'day') setRange(n);
    else setOtherRange((prev) => ({ ...prev, [period]: n }));
  };
  const RANGE_OPTS = RANGE_BY_PERIOD[period];
  /* 【2026-10-29 看不全·真因实测】调用方给进来的 height 是「整块 wrapper 的可用高」
     （抽屉里是 `.drawer-body` 可视高 − 图表顶部偏移 − 12px 缓冲），而本组件**内部还占一行**：
     上面的「近月/近季/近半年…」范围按钮行（实测 24px + marginBottom 4px = 28px）。
     旧写法把整块 height 直接喂给 EChart ⇒ 画布比预算高 28px ⇒ **底部被抽屉裁掉 16px**
     （2026-10-29 headless 实测：canvas bottom 888 / drawer-body bottom 872，cutoff=16px，
     被切的正是最底部的日期轴与缩放滑条 —— 用户体感就是"看不全 + 底下挤成一坨"）。
     ⇒ 这里量出按钮行的真实高度再扣掉：**不写死 28**（窄屏按钮换行就变两行高），
     随 DOM 自适应；量出来之前先按 0 走（首帧略高，同帧 layout 阶段即修正，肉眼无感）。 */
  const barRef = useRef<HTMLDivElement>(null);
  const [barH, setBarH] = useState(0);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const h = el.getBoundingClientRect().height + 4; // + marginBottom
    setBarH((prev) => (Math.abs(prev - h) < 0.5 ? prev : h)); // 收敛判断，防死循环
  });
  const chartH = Math.max(120, height - barH);
  const option = useKlineOption(bars, sub2, curN, chartH);
  return (
    <div>
      <div ref={barRef} style={{ display: 'flex', gap: 4, marginBottom: 4, flexWrap: 'wrap' }}>
        {RANGE_OPTS.map((o) => (
          <button
            key={o.label}
            className={'kline-range-btn' + (o.n === curN ? ' on' : '')}
            onClick={() => pickRange(o.n)}
          >
            {o.label}
          </button>
        ))}
        <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-dim)' }}>
          滚轮缩放 · 底部滑条可拖动
        </span>
      </div>
      <EChart option={option} height={chartH} />
    </div>
  );
}

/** 最近 count 根内的买卖信号点（MACD金叉=买，死叉=卖） */
export { UP, DOWN, MA5C, MA10C, KJC2, RSIC2, TEXT, SPLIT, KJC, KDC, RSIC, brandColor } from './klineColors';
export { useKlineOption } from './useKlineOption';
export { MinuteChart, useMinuteOption, SparkChart, MinuteSpark } from './minuteChart';
