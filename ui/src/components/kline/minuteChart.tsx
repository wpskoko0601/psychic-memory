/* 分时图/迷你图 —— 自 KlineChart 拆出（P2-4，2026-10-23）。只搬不改。 */
import * as echarts from 'echarts/core';
import { graphic } from 'echarts/core';
import { CandlestickChart, LineChart, BarChart, ScatterChart } from 'echarts/charts';
import {
  GridComponent, TooltipComponent, AxisPointerComponent, LegendComponent,
  DataZoomComponent, MarkLineComponent, MarkPointComponent, TitleComponent
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsOption } from 'echarts';
import type { KlineBar, MinutePoint } from '../../types';
import { boll, kdj, macd, rsi, scanCross, sma } from '../../utils/indicators';
import { fmtBig, fmtHands, fmtPrice, fmtSign } from '../../utils/format';
import { brandColor, UP, DOWN, TEXT, SPLIT, MA5C, MA10C, MA20C, MA60C, KJC, KDC, KJC2, RSIC, RSIC2, RSIC3 } from './klineColors';
import { EChart } from './KlineChart';

export interface MinuteOptionProps {
  points: MinutePoint[];
  preClose: number;
}

export function MinuteChart({ points, preClose, height = 480 }: MinuteOptionProps & { height?: number }) {
  const option = useMinuteOption(points, preClose);
  return <EChart option={option} height={height} />;
}

export function useMinuteOption(points: MinutePoint[], preClose: number): EChartsOption {
  const times = points.map((p) => p.time);
  const prices = points.map((p) => p.price);
  let cumVol = 0;
  let cumAmt = 0;
  const avgs = points.map((p) => {
    cumVol += p.volume;
    cumAmt += p.volume * p.price;
    return cumVol > 0 ? cumAmt / cumVol : p.price;
  });
  const vols = points.map((p) => ({
    value: p.volume,
    itemStyle: { color: p.price >= preClose ? UP : DOWN }
  }));
  const maxP = Math.max(...prices, preClose) * 1.001;
  const minP = Math.min(...prices, preClose) * 0.999;
  const priceColor = prices.length > 0 && prices[prices.length - 1] >= preClose ? UP : DOWN;

  return {
    animation: false,
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: '#3d4a63' }, label: { backgroundColor: '#263046', color: '#d8dfea' } },
      backgroundColor: 'rgba(13,18,30,0.96)',
      borderColor: '#2b3750',
      textStyle: { color: '#d8dfea', fontSize: 12 },
      formatter: (params: unknown) => {
        const ps = (Array.isArray(params) ? params : [params]) as { dataIndex: number }[];
        if (ps.length === 0) return '';
        const idx = ps[0].dataIndex;
        const p = points[idx];
        if (!p) return '';
        const pct = ((p.price - preClose) / preClose) * 100;
        const cls = pct > 0 ? UP : pct < 0 ? DOWN : TEXT;
        return (
          '<div style="min-width:150px;font-size:12px">' +
          '<div style="display:flex;justify-content:space-between;gap:22px"><span style="color:#8b94a7">时间</span><span>' +
          p.time.slice(0, 2) +
          ':' +
          p.time.slice(2) +
          '</span></div>' +
          '<div style="display:flex;justify-content:space-between;gap:22px"><span style="color:#8b94a7">价格</span><span style="font-weight:600;color:' +
          cls +
          '">' +
          fmtPrice(p.price) +
          '</span></div>' +
          '<div style="display:flex;justify-content:space-between;gap:22px"><span style="color:#8b94a7">涨跌幅</span><span style="color:' +
          cls +
          '">' +
          fmtSign(pct) +
          '%</span></div>' +
          '<div style="display:flex;justify-content:space-between;gap:22px"><span style="color:#8b94a7">成交量</span><span>' +
          fmtHands(p.volume) +
          '</span></div>' +
          '</div>'
        );
      }
    },
    grid: [
      { left: 58, right: 14, top: 20, height: '60%' },
      { left: 58, right: 14, top: '74%', height: '17%' }
    ],
    xAxis: [
      { type: 'category', data: times, gridIndex: 0, axisLine: { lineStyle: { color: '#29324a' } }, axisTick: { show: false }, axisLabel: { show: false }, splitLine: { show: false } },
      {
        type: 'category',
        data: times,
        gridIndex: 1,
        axisLine: { lineStyle: { color: '#29324a' } },
        axisTick: { show: false },
        axisLabel: {
          color: TEXT,
          fontSize: 12,
          formatter: (v: string) => v.slice(0, 2) + ':' + v.slice(2)
        }
      }
    ],
    yAxis: [
      {
        gridIndex: 0,
        scale: true,
        min: minP,
        max: maxP,
        splitLine: { lineStyle: { color: SPLIT } },
        axisLabel: { color: TEXT, fontSize: 12 }
      },
      { gridIndex: 1, splitLine: { show: false }, axisLabel: { color: TEXT, fontSize: 12 } }
    ],
    series: [
      {
        name: '价格',
        type: 'line',
        data: prices,
        showSymbol: false,
        smooth: false,
        lineStyle: { width: 1.4, color: priceColor },
        areaStyle: {
          color: new graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: priceColor + '30' },
            { offset: 1, color: priceColor + '02' }
          ])
        },
        markLine: {
          symbol: 'none',
          data: [
            {
              yAxis: preClose,
              lineStyle: { color: '#8b94a7', type: 'dashed', width: 1 },
              label: { formatter: fmtPrice(preClose), color: TEXT, fontSize: 12, position: 'insideEndTop' }
            }
          ]
        }
      },
      { name: '均价', type: 'line', data: avgs, showSymbol: false, lineStyle: { width: 1, color: MA5C }, itemStyle: { color: MA5C } },
      { name: '成交量', type: 'bar', data: vols, xAxisIndex: 1, yAxisIndex: 1, barWidth: '55%' }
    ]
  };
}

/** 迷你走势（指数卡片） */
export function SparkChart({ closes, up, height = 44 }: { closes: number[]; up: boolean; height?: number }) {
  const color = up ? UP : DOWN;
  const option: EChartsOption = {
    animation: false,
    grid: { left: 2, right: 2, top: 4, bottom: 2 },
    xAxis: { type: 'category', show: false, data: closes.map((_, i) => i) },
    yAxis: { type: 'value', show: false, scale: true },
    tooltip: { show: false },
    series: [
      {
        type: 'line',
        data: closes,
        showSymbol: false,
        smooth: true,
        lineStyle: { width: 1.5, color },
        areaStyle: {
          color: new graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: color + '38' },
            { offset: 1, color: color + '00' }
          ])
        }
      }
    ]
  };
  return <EChart option={option} height={height} />;
}

/** 指数当日分时迷你图：昨收为中枢做上下对称坐标 + 昨收虚线，线色按收盘价红绿。
 *  与 SparkChart 的区别：SparkChart 看的是「多日趋势形状」，这里看的是「今天在水上还是水下」。 */
export function MinuteSpark({
  prices,
  preClose,
  height = 52
}: {
  prices: number[];
  preClose: number;
  height?: number;
}) {
  const last = prices.length > 0 ? prices[prices.length - 1] : NaN;
  const valid = Number.isFinite(preClose) && preClose > 0;
  const up = valid && Number.isFinite(last) ? last >= preClose : true;
  const color = up ? UP : DOWN;
  // 上下对称留 8% 余量：昨收基准线正好居中，上下幅度可直接目测比较
  const base = valid ? preClose : prices[0] || 0;
  const dev = Math.max(...prices.map((p) => Math.abs(p - base)), base * 0.0005);
  const option: EChartsOption = {
    animation: false,
    grid: { left: 2, right: 2, top: 5, bottom: 3 },
    xAxis: { type: 'category', show: false, boundaryGap: false, data: prices.map((_, i) => i) },
    yAxis: { type: 'value', show: false, min: base - dev * 1.08, max: base + dev * 1.08 },
    tooltip: { show: false },
    series: [
      {
        type: 'line',
        data: prices,
        showSymbol: false,
        symbol: 'none',
        lineStyle: { width: 1.2, color },
        areaStyle: {
          color: new graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: color + '33' },
            { offset: 1, color: color + '00' }
          ])
        },
        // 昨收基准：虚线，一眼看出全天在水上还是水下
        markLine: {
          silent: true,
          symbol: 'none',
          label: { show: false },
          lineStyle: { color: '#5b6479', width: 1, type: 'dashed' },
          data: valid ? [{ yAxis: preClose }] : []
        }
      }
    ]
  };
  return <EChart option={option} height={height} />;
}

