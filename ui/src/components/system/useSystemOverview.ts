/* 体系总览状态 hook —— 自 SystemOverviewPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchKline } from '../../data/api';
import { ymdLocal } from '../../utils/format';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import { advancePaper, loadSnapshot, PAPER_START_DATE, type PaperTrade } from '../../lib/paperAccount';
import {
  BACKTEST_SERIES,
  SHADOW_START,
  TRACTOR_PAPER_SERIES,
  TRACTOR_TODAY
} from '../../data/systemLines';
import {
  LINE_META,
  fromPacked,
  lineStats,
  rawStats,
  shadowDaily,
  valueAt,
  pctText,
  type LineKey,
  type LinePoint,
  type WindowLine
} from '../../lib/systemOverview';
import type { EChartsOption } from 'echarts';
import type { KlineBar } from '../../types';
import { fetchServerSim, simOpenCount, simSeriesOf } from '../../lib/serverSim';

/* ── 静态两线（冻结快照，模块加载时就还原，不重复计算） ── */
const TRACTOR = fromPacked(TRACTOR_PAPER_SERIES);
const BACKTEST = fromPacked(BACKTEST_SERIES);

/** 区间选项：卡面默认 + 全历史（卡面之外的补充，已在报告里申报） */
export const WINDOWS: { key: string; label: string; start: string | null }[] = [
  { key: 'shadow', label: '影子仓上线起 2026-10-16', start: SHADOW_START },
  { key: 'all', label: '全历史 2024-01-02', start: null }
];

/** 今天（北京时间，YYYY-MM-DD）—— 只用来判断「今天有没有新数据」 */
export function todayCN(): string {
  /* 2026-11-04：委托 `ymdLocal`（全项目日期真源）——原先这里是第二份「折算到北京」的写法，
     两份一旦改一边忘一边就会分叉（同一个「今天」两个数）。 */
  return ymdLocal();
}

export function mdText(d: string): string {
  const [, m, day] = d.split('-');
  return Number(m) + ' 月 ' + Number(day) + ' 日';
}

export interface ShadowState {
  /** server = 服务器模拟账户（日更每天记账）；local = 浏览器本机台账（本机不再跑荐股后通常为空） */
  src: 'server' | 'local';
  phase: 'idle' | 'loading' | 'ready' | 'empty' | 'err';
  series: LinePoint[];
  trades: PaperTrade[];
  equity: number | null;
  capital: number | null;
  asOf: string | null;
  opened: number;
  open: number;
  closed: number;
  msg: string;
}

export const SHADOW_EMPTY: ShadowState = {
  src: 'local',
  phase: 'idle',
  series: [],
  trades: [],
  equity: null,
  capital: null,
  asOf: null,
  opened: 0,
  open: 0,
  closed: 0,
  msg: ''
};

/** 上报给状态板的三卡摘要（任务卡100）。只给读数，不给排名/结论。 */
export interface SysLineSummary {
  label: string;
  equity: number | null;
  pct: number | null;
  mdd: number | null;
}

export type RawStatsView = ReturnType<typeof rawStats>;

export function useSystemOverview({
  active,
  onSummary
}: {
  active?: boolean;
  onSummary?: (s: SysLineSummary[]) => void;
}) {
  const [win, setWin] = useState(WINDOWS[0].key);
  /* 紧凑态：曲线折叠默认收起，展开才挂图表（隐藏容器里 init 会拿到 0 宽） */
  const [chartOpen, setChartOpen] = useState(false);
  const cbRef = useRef(onSummary);
  cbRef.current = onSummary;
  const [hidden, setHidden] = useState<Set<LineKey>>(new Set());
  const [shadow, setShadow] = useState<ShadowState>(SHADOW_EMPTY);
  const [retry, setRetry] = useState(0);
  const ranRef = useRef(false);

  /* 影子仓：只读台账 → 拉日K → 纯函数推进 → 逐日盯市。
   * ⚠️ 全程不写 `ss_paper_account`（推进由持仓页独占，见 paperAccount 文件头）。 */
  useEffect(() => {
    if (!active || ranRef.current) return;
    ranRef.current = true;
    let alive = true;
    (async () => {
      /* ── 2026-12-11：先读服务器模拟账户 ──
         日更每天把买卖计划重放记账并导出 simulation.json；页面原先只读本机台账，
         本机不再跑荐股后那张卡长期是 0 笔。服务器有数 ⇒ 用它；取不到再落回本机台账。 */
      const sim = await fetchServerSim();
      if (!alive) return;
      if (sim && sim.run && simSeriesOf(sim).length > 0) {
        const series = simSeriesOf(sim);
        const last = sim.daily[sim.daily.length - 1];
        setShadow({
          src: 'server',
          phase: 'ready',
          series,
          trades: [],
          equity: Number.isFinite(last.total_value) ? last.total_value : null,
          capital: sim.run.initial_cash,
          asOf: last.trade_date,
          opened: sim.run.trade_count,
          open: simOpenCount(sim),
          closed: 0,
          msg: ''
        });
        return;
      }
      const snap = loadSnapshot();
      if (!snap || !snap.trades || !snap.trades.length) {
        if (alive) setShadow({ ...SHADOW_EMPTY, phase: 'empty', msg: '服务器模拟账户和本机台账都还没有记录' });
        return;
      }
      if (alive) setShadow((s) => ({ ...s, phase: 'loading', msg: '正在取日K复算…' }));
      try {
        const need = [...new Set(snap.trades.filter((t) => t.state === 'open' || t.state === 'closed').map((t) => t.code))];
        const bars = new Map<string, KlineBar[]>();
        let i = 0;
        const worker = async () => {
          while (i < need.length) {
            const code = need[i++];
            try {
              bars.set(code, (await fetchDailyKSwitch(code, () => fetchKline(code, 'day', undefined, { adjust: 'none' }))).bars);
            } catch {
              bars.set(code, []); // 取不到 ⇒ 该票按 0 贡献（不估算、不拿别的票顶替）
            }
          }
        };
        await Promise.all(new Array(Math.min(4, need.length || 1)).fill(0).map(worker));
        if (!alive) return;
        const adv = advancePaper(snap, { barsOf: (c) => bars.get(c) });
        const series = shadowDaily(adv.trades, (c) => bars.get(c), snap.startDate || PAPER_START_DATE);
        if (!alive) return;
        setShadow({
          src: 'local',
          phase: 'ready',
          series,
          trades: adv.trades,
          equity: Number.isFinite(adv.stats.equity) ? adv.stats.equity : null,
          capital: Number.isFinite(adv.stats.capital) ? adv.stats.capital : null,
          asOf: adv.stats.asOf,
          opened: adv.stats.opened,
          open: adv.stats.open,
          closed: adv.stats.closed,
          msg: ''
        });
      } catch (e) {
        if (alive) setShadow((s) => ({ ...s, phase: 'err', msg: '影子仓复算失败：' + String((e as Error)?.message || e) }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [active, retry]);

  const start = WINDOWS.find((w) => w.key === win)?.start ?? null;

  const lines = useMemo<Record<LineKey, WindowLine>>(() => {
    return {
      shadow: lineStats('shadow', shadow.series, start),
      tractor: lineStats('tractor', TRACTOR, start),
      backtest: lineStats('backtest', BACKTEST, start)
    };
  }, [shadow.series, start]);

  /* 卡片用**全期**口径（各线自起点），图上用**窗口**口径 —— 两者不是一回事，必须分开算：
   * 影子仓 10-16 上线，若卡片也按窗口（起点=10-16）算，累计永远显示 0.00%，
   * 与旁边「权益少了几百块」自相矛盾。卡片回答"这条线从生下来到现在如何"，
   * 图回答"这个窗口里三条线怎么走"。 */
  const shadowFull = useMemo(() => rawStats(shadow.series), [shadow.series]);

  const order: LineKey[] = ['shadow', 'tractor', 'backtest'];
  const liveLines = order.filter((k) => !lines[k].empty);
  const usable = liveLines.length;

  /* 窗口内"有数据的日期"去重数（2026-10-29 甲方需求「后面空着是给谁留的位置」）：
   * usable 只数"几条线有数据"不够 —— 影子仓与研究线各只有 10-16 一个点时 usable=2，
   * 绕过 usable<=1 护栏，时间轴照样按满窗宽渲染：唯一点画在靠左约四成处，右边全空，
   * 像数据坏了。⇒ 护栏刀口从"线"收紧到"日期"：只有 1 天有数据同样不画坐标系。 */
  const datesWithData = useMemo(() => {
    const s = new Set<string>();
    for (const k of order) for (const p of lines[k].points) s.add(p.d);
    return s.size;
  }, [lines]);

  /* ── 图 ──
   * 时间轴 + 逐点 [日期, 累计%]。缺日不连（connectNulls:false）—— 断线就是断线，
   * 不给"看起来连续"的假象。 */
  const option = useMemo<EChartsOption>(() => {
    const mk = (k: LineKey) => ({
      name: LINE_META[k].label,
      type: 'line' as const,
      showSymbol: lines[k].n <= 30,
      symbolSize: 5,
      connectNulls: false,
      lineStyle: { width: 1.8, color: LINE_META[k].color },
      itemStyle: { color: LINE_META[k].color },
      emphasis: { focus: 'series' as const },
      data: lines[k].points.map((p) => [p.d, Math.round((p.nav - 1) * 10000) / 100])
    });
    return {
      animation: false,
      grid: { left: 46, right: 14, top: 18, bottom: 30 },
      tooltip: {
        trigger: 'axis',
        triggerOn: 'mousemove',
        backgroundColor: 'rgba(18,22,32,0.94)',
        borderColor: '#2a3448',
        textStyle: { color: '#dfe6f3', fontSize: 12 },
        axisPointer: { type: 'line', lineStyle: { color: '#46536d', width: 1 } },
        formatter: (raw: unknown) => {
          const arr = Array.isArray(raw) ? raw : [raw];
          const any = arr[0] as { axisValue?: string | number } | undefined;
          if (!any) return '';
          const dv = any.axisValue;
          let date = '';
          if (typeof dv === 'number') {
            const d = new Date(dv + 8 * 3600 * 1000);
            date = d.toISOString().slice(0, 10);
          } else {
            date = String(dv).slice(0, 10);
          }
          const rows: string[] = [`<b>${mdText(date)}</b>`];
          let sv: number | null = null;
          let tv: number | null = null;
          for (const k of order) {
            if (hidden.has(k)) continue;
            const v = valueAt(lines[k], date);
            if (!v) continue;
            const p = (v.nav - 1) * 100;
            if (k === 'shadow') sv = p;
            if (k === 'tractor') tv = p;
            const mark = v.asOf === date ? '' : `<span style="opacity:.55">†${v.asOf.slice(5)}</span>`;
            rows.push(
              `<span style="color:${LINE_META[k].color}">●</span> ${LINE_META[k].label} ` +
                `<b style="float:right;margin-left:14px">${pctText(p)}</b>${mark}`
            );
          }
          if (sv != null && tv != null) {
            const diff = tv - sv;
            rows.push(
              `<div style="margin-top:4px;padding-top:4px;border-top:1px solid #2a3448;opacity:.9">` +
                `同日差值（研究线 − 影子仓） <b style="float:right;margin-left:14px">${pctText(diff)}</b></div>`
            );
          }
          rows.push(`<div style="margin-top:3px;opacity:.5;font-size:11px">累计收益 %，窗口起点 = 0</div>`);
          return rows.join('<br/>');
        }
      },
      xAxis: {
        type: 'time',
        axisLine: { lineStyle: { color: '#2a3448' } },
        /* 不自定义 label formatter：echarts 自适应刻度（月/日混排），
           自定义成 YYYY-MM 会在"窗口只有几天"时把每个刻度都写成同一个月份串。
           minInterval = 一天：这是日线页，别在只有两三个点的窗口里冒出 06:00/12:00 这类小时刻度。 */
        minInterval: 24 * 3600 * 1000,
        axisLabel: { color: '#8b94a7', fontSize: 12, hideOverlap: true },
        splitLine: { show: false }
      },
      yAxis: {
        type: 'value',
        scale: true,
        axisLabel: { color: '#8b94a7', fontSize: 12, formatter: '{value}%' },
        splitLine: { lineStyle: { color: '#1d2536' } }
      },
      series: order.filter((k) => !hidden.has(k) && !lines[k].empty).map(mk)
    };
  }, [lines, hidden]);

  const toggle = (k: LineKey) => {
    setHidden((prev) => {
      const n = new Set(prev);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  };
  const solo = (k: LineKey) => {
    setHidden(new Set(order.filter((x) => x !== k)));
  };

  const staleDays = TRACTOR_TODAY.date < todayCN();
  const shadowCardEquity = shadow.phase === 'ready' ? shadow.equity : null;
  /* 研究线卡片的数字**只从曲线来**（与图同一个源、同一个末日）：
   * 公示栏 board.json 自报值生成于 08:18、曲线生成于 11:52，两者相差 6.3 万（见 SRC_MISMATCH）；
   * 一张卡片里混两个源，读者会以为图与卡片矛盾 —— 卡片跟图走，board 自报值只在口径里并列。 */
  /* 卡片统一走 rawStats（原值口径，1.0 = 本金），不跟图的窗口归一混用。 */
  const tractorFull = useMemo(() => rawStats(TRACTOR), []);
  const btFull = useMemo(() => rawStats(BACKTEST), []);
  const tractorLast = { equity: tractorFull.last ? tractorFull.last.nav * 1e6 : 1e6, pct: tractorFull.totalPct ?? 0 };

  /* 摘要上报（状态板总览行） */
  const shadowPct = shadowFull.totalPct;
  const tractorPct = tractorLast.pct;
  const btPct = btFull.totalPct ?? null;
  useEffect(() => {
    if (!cbRef.current) return;
    cbRef.current([
      { label: '影子仓', equity: shadowCardEquity, pct: shadowPct, mdd: shadowFull.mdd },
      { label: '研究线', equity: tractorLast.equity, pct: tractorPct, mdd: tractorFull.mdd },
      { label: '回测', equity: btFull.last ? btFull.last.nav * 1e6 : null, pct: btPct, mdd: btFull.mdd }
    ]);
  }, [shadowCardEquity, shadowPct, shadowFull.mdd, tractorLast.equity, tractorPct, tractorFull.mdd, btPct, btFull.mdd, btFull.last?.nav]);

  return {
    win, setWin, chartOpen, setChartOpen, hidden, shadow, setShadow, setRetry, ranRef,
    lines, order, usable, datesWithData, option, toggle, solo,
    staleDays, shadowCardEquity, shadowFull, tractorFull, btFull, tractorLast
  };
}
