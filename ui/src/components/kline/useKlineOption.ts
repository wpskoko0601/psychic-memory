/* K线主图 option 组装（信号点/副图指标）—— 自 KlineChart 拆出（P2-4，2026-10-23）。只搬不改。 */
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
import type { SubIndicator, KlineOptionProps } from './KlineChart';
function signalPoints(bars: KlineBar[], closes: number[], dif: number[], dea: number[], lookback = 80) {
  const { gold, death } = scanCross(dif, dea);
  const start = Math.max(0, closes.length - lookback);
  const buys = gold.filter((i) => i >= start).slice(-4);
  const sells = death.filter((i) => i >= start).slice(-4);
  return {
    buys: buys.map((i) => ({ idx: i, price: bars[i].low * 0.985 })),
    sells: sells.map((i) => ({ idx: i, price: bars[i].high * 1.015 }))
  };
}

export function useKlineOption(
  bars: KlineBar[],
  sub2: SubIndicator = 'macd',
  showCount = 120,
  /* 【卡113 P3】容器实际高度。栅格要按它实算——调用方传的是 330（宽屏）/250（窄屏），
     不是默认 480，写死百分比在不同高度下松紧完全不一样。 */
  chartH = 480
): EChartsOption {
  const dates = bars.map((b) => b.date);
  const closes = bars.map((b) => b.close);
  const kData = bars.map((b) => [b.open, b.close, b.low, b.high]);
  const vols = bars.map((b) => ({
    value: b.volume,
    itemStyle: { color: b.close >= b.open ? UP : DOWN }
  }));
  const ma5 = sma(closes, 5);
  const ma10 = sma(closes, 10);
  const ma20 = sma(closes, 20);
  const ma60 = sma(closes, 60);
  const bv = boll(closes, 20, 2);
  const m = macd(closes);
  const kd = kdj(bars);
  const r6 = rsi(closes, 6);
  const r12 = rsi(closes, 12);
  const r24 = rsi(closes, 24);
  const { buys, sells } = signalPoints(bars, closes, m.dif, m.dea);
  // 显示窗口：默认聚焦最近 showCount 根；全部=0 时展示全部
  const N = bars.length;
  const zoomStart = showCount <= 0 || showCount >= N ? 0 : Math.max(0, ((N - showCount) / N) * 100);
  const zoomEnd = 100;

  const macdBars = m.hist.map((v) => ({
    value: v,
    itemStyle: { color: v >= 0 ? UP : DOWN }
  }));

  const axisBase = {
    type: 'category' as const,
    data: dates,
    boundaryGap: true,
    axisLine: { lineStyle: { color: '#29324a' } },
    axisTick: { show: false },
    splitLine: { show: false }
  };

  // 副图2（MACD/KDJ/RSI 三选一）series 与 yAxis
  let subSeries: NonNullable<EChartsOption['series']> = [];
  let subYMax: number | undefined;
  let subYMin: number | undefined;
  if (sub2 === 'macd') {
    subSeries = [
      { name: 'MACD', type: 'bar', data: macdBars, xAxisIndex: 2, yAxisIndex: 2, barWidth: '56%' },
      { name: 'DIF', type: 'line', data: m.dif, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: MA5C } },
      { name: 'DEA', type: 'line', data: m.dea, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: MA10C } }
    ];
  } else if (sub2 === 'kdj') {
    subYMax = 100;
    subYMin = 0;
    subSeries = [
      { name: 'K', type: 'line', data: kd.k, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: KJC } },
      { name: 'D', type: 'line', data: kd.d, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: KDC } },
      { name: 'J', type: 'line', data: kd.j, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: KJC2 } },
      {
        name: 'KDJ参考',
        type: 'line',
        data: closes.map(() => 20),
        xAxisIndex: 2,
        yAxisIndex: 2,
        showSymbol: false,
        lineStyle: { width: 1, type: 'dashed', color: '#3a4666' },
        silent: true,
        markLine: {
          silent: true,
          symbol: 'none',
          data: [
            { yAxis: 80, lineStyle: { color: '#3a4666', type: 'dashed', width: 1 }, label: { show: false } },
            { yAxis: 20, lineStyle: { color: '#3a4666', type: 'dashed', width: 1 }, label: { show: false } }
          ]
        }
      }
    ];
  } else {
    subYMax = 100;
    subYMin = 0;
    subSeries = [
      { name: 'RSI6', type: 'line', data: r6, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: RSIC } },
      { name: 'RSI12', type: 'line', data: r12, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: RSIC2 } },
      { name: 'RSI24', type: 'line', data: r24, xAxisIndex: 2, yAxisIndex: 2, showSymbol: false, lineStyle: { width: 1, color: RSIC3 } },
      {
        name: 'RSI参考',
        type: 'line',
        data: closes.map(() => 30),
        xAxisIndex: 2,
        yAxisIndex: 2,
        showSymbol: false,
        lineStyle: { width: 1, type: 'dashed', color: '#3a4666' },
        silent: true,
        markLine: {
          silent: true,
          symbol: 'none',
          data: [
            { yAxis: 70, lineStyle: { color: '#3a4666', type: 'dashed', width: 1 }, label: { show: false } },
            { yAxis: 30, lineStyle: { color: '#3a4666', type: 'dashed', width: 1 }, label: { show: false } }
          ]
        }
      }
    ];
  }

  /* 【卡113 P3】三段栅格按容器高度实算（以前各用百分比，谁也不管谁）：
     旧版 height=480 时主图底 275.6px、量副图顶 316.8px → 空 41.2px；
     height=330（实际宽屏取值）时也空 20px，副图看着跟主图脱节。
     现在：图例 26px → 主图/量/副图按 62:19:19 分剩余高度，段间固定 12px，
     底部留 24px 给日期轴。任意高度下间隙恒定，不会忽宽忽窄。 */
  const GAP = 12;
  const LEGEND_H = 26;
  const AXIS_H = 24;
  const bodyH = Math.max(96, chartH - LEGEND_H - AXIS_H - GAP * 2);
  const mainH = Math.round(bodyH * 0.62);
  const volH = Math.round(bodyH * 0.19);
  const subH = bodyH - mainH - volH;
  const gTop = LEGEND_H;
  const gVol = gTop + mainH + GAP;
  const gSub = gVol + volH + GAP;

  // 买卖信号散点（主图叠加）
  const signalScatter: NonNullable<EChartsOption['series']> = [
    {
      name: '买入信号',
      type: 'scatter',
      data: buys.map((p) => ({ value: [p.idx, p.price] })),
      xAxisIndex: 0,
      yAxisIndex: 0,
      symbol: 'triangle',
      symbolSize: 11,
      itemStyle: { color: UP, borderColor: '#7c1d1a' },
      label: { show: true, formatter: 'B', color: '#fff', fontSize: 11, position: 'top' },
      z: 10
    },
    {
      name: '卖出信号',
      type: 'scatter',
      data: sells.map((p) => ({ value: [p.idx, p.price] })),
      xAxisIndex: 0,
      yAxisIndex: 0,
      symbol: 'triangle',
      symbolRotate: 180,
      symbolSize: 11,
      itemStyle: { color: DOWN, borderColor: '#146b5d' },
      label: { show: true, formatter: 'S', color: '#fff', fontSize: 11, position: 'bottom' },
      z: 10
    }
  ];

  return {
    animation: false,
    backgroundColor: 'transparent',
    legend: {
      /* 【卡113 P2】图例只列**当前真画出来的**系列。
         旧版把 MACD/KDJ/RSI 三组 9 个名字全写死，而副图 series 按 sub2 三选一，
         于是切到 MACD 时 K/D/J/RSI6/12/24 六项是点了没反应的死条目（图例还能点灭，
         点灭了也看不出变化 —— 纯误导）。现在跟着 sub2 走。 */
      data: [
        'MA5', 'MA10', 'MA20', 'MA60', 'BOLL上', 'BOLL下', '买入信号', '卖出信号',
        ...(sub2 === 'macd' ? ['DIF', 'DEA', 'MACD'] : sub2 === 'kdj' ? ['K', 'D', 'J'] : ['RSI6', 'RSI12', 'RSI24'])
      ],
      selected: { 买入信号: true, 卖出信号: true },
      textStyle: { color: TEXT, fontSize: 12 },
      top: 0,
      itemWidth: 14,
      itemHeight: 8,
      icon: 'roundRect',
      type: 'scroll'
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: 'cross',
        lineStyle: { color: '#3d4a63' },
        crossStyle: { color: '#3d4a63' },
        label: { backgroundColor: '#263046', color: '#d8dfea' }
      },
      backgroundColor: 'rgba(13,18,30,0.96)',
      borderColor: '#2b3750',
      textStyle: { color: '#d8dfea', fontSize: 12 },
      formatter: (params: unknown) => {
        const ps = (Array.isArray(params) ? params : [params]) as { dataIndex: number }[];
        if (ps.length === 0) return '';
        const idx = ps[0].dataIndex;
        const bar = bars[idx];
        if (!bar) return '';
        const prev = idx > 0 ? bars[idx - 1].close : bar.open;
        const pct = ((bar.close - prev) / prev) * 100;
        const cls = pct > 0 ? UP : pct < 0 ? DOWN : TEXT;
        const rows: [string, string][] = [
          ['日期', String(bar.date)],
          ['开盘', fmtPrice(bar.open)],
          ['最高', fmtPrice(bar.high)],
          ['最低', fmtPrice(bar.low)],
          ['收盘', fmtPrice(bar.close)],
          ['涨跌幅', '<span style="color:' + cls + ';font-weight:600">' + fmtSign(pct) + '%</span>'],
          ['成交量', fmtHands(bar.volume)],
          ['成交额', fmtBig(bar.amount)]
        ];
        const maVals = [
          ['MA5', ma5[idx]],
          ['MA10', ma10[idx]],
          ['MA20', ma20[idx]],
          ['MA60', ma60[idx]]
        ].filter((x) => !Number.isNaN(x[1] as number));
        const html =
          '<div style="min-width:170px;font-size:12px">' +
          rows
            .map(
              ([k, v]) =>
                '<div style="display:flex;justify-content:space-between;gap:22px;padding:1px 0"><span style="color:#8b94a7">' +
                k +
                '</span><span>' +
                v +
                '</span></div>'
            )
            .join('') +
          '<div style="border-top:1px solid #2b3750;margin:4px 0;padding-top:2px">' +
          maVals
            .map(
              ([k, v]) =>
                '<div style="display:flex;justify-content:space-between;gap:22px;padding:1px 0"><span style="color:#8b94a7">' +
                k +
                '</span><span>' +
                fmtPrice(v as number) +
                '</span></div>'
            )
            .join('') +
          '</div></div>';
        return html;
      }
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    grid: [
      { left: 58, right: 14, top: gTop, height: mainH },
      { left: 58, right: 14, top: gVol, height: volH },
      { left: 58, right: 14, top: gSub, height: subH }
    ],
    xAxis: [
      { ...axisBase, gridIndex: 0, axisLabel: { show: false } },
      { ...axisBase, gridIndex: 1, axisLabel: { show: false } },
      { ...axisBase, gridIndex: 2, axisLabel: { color: TEXT, fontSize: 12 } }
    ],
    yAxis: [
      {
        gridIndex: 0,
        scale: true,
        splitLine: { lineStyle: { color: SPLIT } },
        axisLabel: { color: TEXT, fontSize: 12 }
      },
      {
        gridIndex: 1,
        splitLine: { show: false },
        axisLabel: { color: TEXT, fontSize: 12 }
      },
      {
        gridIndex: 2,
        splitLine: { show: false },
        axisLabel: { color: TEXT, fontSize: 12 },
        ...(sub2 !== 'macd' ? { min: subYMin, max: subYMax } : {})
      }
    ],
    dataZoom: [
      { type: 'inside', xAxisIndex: [0, 1, 2], start: zoomStart, end: zoomEnd },
      {
        type: 'slider',
        xAxisIndex: [0, 1, 2],
        bottom: 2,
        height: 14,
        start: zoomStart,
        end: zoomEnd,
        borderColor: '#222c42',
        backgroundColor: 'transparent',
        fillerColor: 'rgba(59,130,246,0.16)',
        handleStyle: { color: '#3b82f6' },
        moveHandleStyle: { color: '#3b82f6' },
        textStyle: { color: TEXT, fontSize: 12 },
        dataBackground: { lineStyle: { color: '#2b3750' }, areaStyle: { color: '#1c2537' } },
        selectedDataBackground: { lineStyle: { color: '#3b82f6' }, areaStyle: { color: 'rgba(59,130,246,0.25)' } }
      }
    ],
    series: [
      {
        name: 'K线',
        type: 'candlestick',
        data: kData,
        xAxisIndex: 0,
        yAxisIndex: 0,
        itemStyle: { color: UP, color0: DOWN, borderColor: UP, borderColor0: DOWN }
      },
      { name: 'MA5', type: 'line', data: ma5, xAxisIndex: 0, yAxisIndex: 0, smooth: true, showSymbol: false, lineStyle: { width: 1, color: MA5C } },
      { name: 'MA10', type: 'line', data: ma10, xAxisIndex: 0, yAxisIndex: 0, smooth: true, showSymbol: false, lineStyle: { width: 1, color: MA10C } },
      { name: 'MA20', type: 'line', data: ma20, xAxisIndex: 0, yAxisIndex: 0, smooth: true, showSymbol: false, lineStyle: { width: 1, color: MA20C } },
      { name: 'MA60', type: 'line', data: ma60, xAxisIndex: 0, yAxisIndex: 0, smooth: true, showSymbol: false, lineStyle: { width: 1, color: MA60C } },
      {
        name: 'BOLL上',
        type: 'line',
        data: bv.up,
        xAxisIndex: 0,
        yAxisIndex: 0,
        showSymbol: false,
        lineStyle: { width: 1, type: 'dashed', color: '#5b8cff' }
      },
      {
        name: 'BOLL下',
        type: 'line',
        data: bv.low,
        xAxisIndex: 0,
        yAxisIndex: 0,
        showSymbol: false,
        lineStyle: { width: 1, type: 'dashed', color: '#5b8cff' }
      },
      { name: '成交量', type: 'bar', data: vols, xAxisIndex: 1, yAxisIndex: 1, barWidth: '62%' },
      ...signalScatter,
      ...subSeries
    ]
  };
}
