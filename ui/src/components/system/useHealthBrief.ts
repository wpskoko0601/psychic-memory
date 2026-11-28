/* 系统健康简报 · 模块级工具与状态 hook —— 自 HealthBrief 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchIndexKline, fetchIndices, fetchKline, fetchLhb, fetchMoneyFlow } from '../../data/api';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import { settleRecLogs, ymdOf, type SettleLog } from '../../lib/recSettle';
import type { KlineBar } from '../../types';
import { BACKTEST_SCORE } from '../../data/backtestScore';
import { loadSnapshot } from '../../lib/paperAccount';
import { VERIFIED_FILTERS } from '../../lib/verifiedFilters';
import {
  buildHealthReport,
  probeDataHealth,
  probeDeviation,
  probeSignalDecay,
  type DriftTrade,
  type HealthLevel,
  type HealthReport,
  type ProbeRow,
  type SignalSample,
  type SourceSnapshot
} from '../../lib/healthProbes';

/** 与 RecommendTab 的 LOG_KEY 同一键（真源唯一；不 import 组件是为了不把整页拖进依赖图） */
const LOG_KEY = 'ss_recommend_logs';
/** 对账窗口（自然日）。探头①要 50 笔已结算 ≈ 30~40 个交易日的批次，60 天留余量。 */
const LOOKBACK_DAYS = 60;
/** 取K代码上限（日志滚到 200 批时全量会到 1000 只，超限截最新的，探头先保最近的历史） */
const CODE_CAP = 320;
/** 日K滞后容忍（交易日）。3 天：停牌两天不误报，连续一周没 bar 就是真滞后。 */
const STALE_LAG = 3;

interface RawLogItem {
  code: string;
  tag?: string;
}
interface RawLog {
  id: string;
  time: number;
  items?: RawLogItem[];
}

function readLogs(): RawLog[] {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as RawLog[]) : [];
  } catch {
    return [];
  }
}

/** 一次探测的超时保护：探针慢不能把整张简报拖死 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('超时 ' + Math.round(ms / 1000) + ' 秒')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

function errText(e: unknown): string {
  const m = String((e as Error)?.message || e || '');
  if (/abort|timeout|超时/i.test(m)) return '请求超时（源没响应）';
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return '连不上（网络或跨域拦截）';
  return m.slice(0, 60) || '未知错误';
}

/** 上报给状态板「总览行」的摘要（任务卡100）。只给读数，不给判据 —— 判据仍只在本组件/探针库。 */
export interface HealthSummary {
  level: HealthLevel;
  nRed: number;
  nYellow: number;
  nRows: number;
  /** 最差一项的短句（红优先，其次黄；全绿时为空串） */
  worst: string;
  asOf: string;
  nLogs: number;
  nTrades: number;
}

export function useHealthBrief({ active, onSummary }: { active: boolean; onSummary?: (s: HealthSummary) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [report, setReport] = useState<HealthReport | null>(null);
  const [asOf, setAsOf] = useState('');
  const [nLogs, setNLogs] = useState(0);
  const [nTrades, setNTrades] = useState(0);
  const ranRef = useRef(false);
  /* 回调放 ref：父组件每次渲染都传新函数，直接进依赖会把上报做成无限循环 */
  const cbRef = useRef(onSummary);
  cbRef.current = onSummary;

  const run = useCallback(async () => {
    setBusy(true);
    setErr('');
    try {
      const all = readLogs().filter((l) => l && typeof l.id === 'string' && Array.isArray(l.items));
      const cutoff = Date.now() - LOOKBACK_DAYS * 24 * 3600 * 1000;
      let recent = all.filter((l) => l.time >= cutoff);
      if (recent.length < 12) recent = all.slice(-Math.min(all.length, 40));
      recent = recent.slice(-40);
      const codes = [...new Set(recent.flatMap((l) => (l.items ?? []).map((it) => it.code)))].slice(-CODE_CAP);

      /* ── 取数：个股日K（不复权=对账口径）+ 指数日K + 三条源探针，并发 ── */
      const barsMap = new Map<string, KlineBar[]>();
      let klineFail = 0;

      const klineTask = (async () => {
        const q = [...codes];
        const worker = async () => {
          while (q.length) {
            const c = q.shift()!;
            try {
              const b: KlineBar[] = (await fetchDailyKSwitch<KlineBar>(c, () => fetchKline(c, 'day', undefined, { adjust: 'none' }))).bars;
              if (b && b.length > 0) barsMap.set(c, b);
              else klineFail++;
            } catch {
              klineFail++;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, codes.length || 1) }, worker));
      })();

      const indexTask = (async () => fetchIndexKline('000001', 320))();

      /* 腾讯报价（指数）—— 源到岗探针；字段齐整率按 3 个指数字段逐项数 */
      const txQuoteTask = (async (): Promise<SourceSnapshot> => {
        const base: SourceSnapshot = {
          id: 'tx-quote',
          label: '腾讯 · 指数报价',
          provider: '腾讯',
          ok: false,
          fieldsPresent: 0,
          fieldsRequired: 15
        };
        try {
          const idx = await withTimeout(fetchIndices(), 10000);
          let present = 0;
          for (const i of idx) {
            if (i.name) present++;
            if (Number.isFinite(i.price) && i.price > 0) present++;
            if (Number.isFinite(i.prevClose)) present++;
            if (Number.isFinite(i.pct)) present++;
            if (Number.isFinite(i.amount)) present++;
          }
          return { ...base, ok: idx.length > 0, fieldsPresent: present, note: idx.length + ' 个指数' };
        } catch (e) {
          return { ...base, error: errText(e) };
        }
      })();

      /* 新浪资金流 —— 该管线在产用 JSONP 直连（与荐股页同一条链路） */
      const sinaTask = (async (): Promise<SourceSnapshot> => {
        const base: SourceSnapshot = {
          id: 'sina-flow',
          label: '新浪 · 个股资金流',
          provider: '新浪',
          ok: false,
          fieldsPresent: 0,
          fieldsRequired: 5,
          lagToleranceTd: 1
        };
        try {
          const mf = await withTimeout(fetchMoneyFlow(['600519']), 12000);
          const it = mf.get('600519');
          if (!it) return { ...base, ok: true, empty: true, note: '600519 未返回资金流' };
          let present = 0;
          if (it.date) present++;
          if (Number.isFinite(it.close)) present++;
          if (Number.isFinite(it.pct)) present++;
          if (Number.isFinite(it.mainNet)) present++;
          if (Number.isFinite(it.mainRatio)) present++;
          return { ...base, ok: true, fieldsPresent: present, asOf: it.date };
        } catch (e) {
          return { ...base, error: errText(e) };
        }
      })();

      const [idxBars] = await Promise.all([indexTask, klineTask]);
      const calendar = idxBars.map((b) => b.date);
      const asOfDate = calendar[calendar.length - 1] ?? '';

      /* 东财龙虎榜（数据中心）—— 取上一个交易日，避免当日还没发布就误判 */
      const emTask = (async (): Promise<SourceSnapshot> => {
        const base: SourceSnapshot = {
          id: 'em-lhb',
          label: '东财 · 数据中心（龙虎榜）',
          provider: '东财',
          ok: false,
          fieldsPresent: 0,
          fieldsRequired: 6,
          lagToleranceTd: 1
        };
        const td = calendar[calendar.length - 2] ?? calendar[calendar.length - 1] ?? '';
        if (!td) return { ...base, error: '交易日历为空（指数日K没取到）' };
        try {
          const lhb = await withTimeout(fetchLhb(td), 12000);
          if (lhb.rows.length === 0) {
            return { ...base, ok: true, empty: true, asOf: td, note: td + ' 取到 0 条上榜记录' };
          }
          let present = 0;
          let total = 0;
          for (const r0 of lhb.rows.slice(0, 5)) {
            total += 6;
            if (r0.code) present++;
            if (r0.name) present++;
            if (Number.isFinite(r0.close)) present++;
            if (Number.isFinite(r0.pct)) present++;
            if (Number.isFinite(r0.netAmt)) present++;
            if (Number.isFinite(r0.dealAmt)) present++;
          }
          return { ...base, ok: true, fieldsPresent: present, fieldsRequired: total, asOf: td, note: lhb.rows.length + ' 条上榜记录' };
        } catch (e) {
          return { ...base, error: errText(e) };
        }
      })();

      const [txQuote, sinaFlow, emLhb] = await Promise.all([txQuoteTask, sinaTask, emTask]);
      txQuote.asOf = asOfDate; /* 实时快照：以本轮取到的最新交易日为参照 */

      /* 腾讯个股日K：批内覆盖 + 字段齐整率（抽样最多 20 只的最后一根 bar） */
      let barPresent = 0;
      let barTotal = 0;
      const sample = [...barsMap.values()].slice(0, 20);
      for (const bars of sample) {
        const b = bars[bars.length - 1];
        barTotal += 6;
        if (b?.date) barPresent++;
        if (Number.isFinite(b?.open)) barPresent++;
        if (Number.isFinite(b?.close)) barPresent++;
        if (Number.isFinite(b?.high)) barPresent++;
        if (Number.isFinite(b?.low)) barPresent++;
        if (Number.isFinite(b?.volume)) barPresent++;
      }
      const txKline: SourceSnapshot = {
        id: 'tx-kline',
        label: '腾讯 · 个股日K',
        provider: '腾讯',
        ok: klineFail < codes.length,
        fieldsPresent: barPresent,
        fieldsRequired: barTotal,
        asOf: asOfDate,
        lagToleranceTd: 0,
        note: codes.length + ' 只中失败 ' + klineFail + ' 只'
      };

      /* ── 对账 + 逐笔 ── */
      const st = settleRecLogs(recent as unknown as SettleLog[], barsMap, idxBars);
      const settled = st.settled.filter((r) => !!r.sellDate && Number.isFinite(r.ret));

      /* K线滞后名单（按交易日数） */
      const calIdx = new Map<string, number>();
      calendar.forEach((d, i) => calIdx.set(d, i));
      const asOfIdx = calIdx.get(asOfDate) ?? calendar.length - 1;
      const staleCodes: string[] = [];
      barsMap.forEach((bars, code) => {
        const last = bars[bars.length - 1];
        const li = calIdx.get(last?.date ?? '');
        if (li !== undefined && asOfIdx - li > STALE_LAG) staleCodes.push(code);
      });

      /* 影子仓快照（只读；用于对账与样本计数） */
      const snap = loadSnapshot();
      const paperLogIds = snap ? [...new Set(snap.trades.map((t) => t.logId))] : null;
      const have = new Set(all.map((l) => l.id));
      const dangling = paperLogIds ? paperLogIds.filter((id) => !have.has(id)) : [];

      /* ── 探头①：按信号分组（回测里有基线的信号 + 日志里实际出现过的信号） ── */
      const tradeOf = (tag: string): DriftTrade[] =>
        settled.filter((r) => r.tag === tag).map((r) => ({ date: r.sellDate as string, ret: r.ret }));
      const tags = [...new Set([
        ...BACKTEST_SCORE.tagRows.map((t) => t.tag),
        ...settled.map((r) => r.tag).filter((t) => !!t)
      ])];
      const samples: SignalSample[] = tags.map((tag) => ({
        signal: tag,
        trades: tradeOf(tag),
        baselineAvg: BACKTEST_SCORE.tagRows.find((t) => t.tag === tag)?.avg
      }));
      const decayGroup = probeSignalDecay(samples);

      /* 避雷线（剔除线）—— 在册规则可看见，但剔除名单没有落盘 ⇒ 滚动胜率不可取证。
         不编数：宁可报「盲区」，也不拿"规则还在"冒充"规则还有效"。 */
      for (const f of VERIFIED_FILTERS) {
        decayGroup.rows.push({
          id: 'decay/shield/' + f.id,
          label: '避雷线 · ' + f.label,
          level: 'green',
          blind: true,
          headline: '规则在册，但剔除名单未落盘，滚动胜率不可取证',
          detail:
            '在册：' + f.label + '（' + f.since + ' 起，引擎内 ' + f.engine.length + ' 处锚点，审计断言在守）。' +
            '系统只在荐股当时使用它、没有把「被剔掉的票」存下来，所以事后无法算这条线的滚动胜率 —— ' +
            '要补这一格需要引擎侧落盘剔除名单（另一张卡）。',
          stats: [{ k: '状态', v: '在册' }, { k: '可取证', v: '否' }]
        });
      }

      /* ── 探头②：数据健康 ── */
      const sources: SourceSnapshot[] = [txQuote, sinaFlow, emLhb];
      if (codes.length > 0) sources.splice(1, 0, txKline); /* 没有荐股记录时，K线无样本可测 */
      const dataGroup = probeDataHealth(sources, {
        asOf: asOfDate,
        calendar,
        klineFail: 0,
        klineTotal: 0,
        staleCodes,
        logDates: recent.map((l) => ymdOf(l.time)),
        danglingLogIds: dangling,
        paperLogCount: paperLogIds ? paperLogIds.length : null
      });

      /* ── 探头③：回测偏离（影子账逐日 vs 回测每笔均值） ── */
      const devGroup = probeDeviation(
        settled.map((r) => ({ date: r.sellDate as string, ret: r.ret })),
        BACKTEST_SCORE.avg
      );

      const rep = buildHealthReport([decayGroup, dataGroup, devGroup]);
      for (const x of rep.reds) console.warn('[健康探头·红] ' + x.label + ' —— ' + x.headline);
      setReport(rep);
      setAsOf(asOfDate);
      setNLogs(recent.length);
      setNTrades(settled.length);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  /* 常驻挂载（App 壳用 display:none 隐藏非活动页）⇒ 只在切到本页时取数，避免白拉日K */
  useEffect(() => {
    if (active && !ranRef.current) {
      ranRef.current = true;
      void run();
    }
  }, [active, run]);

  const level = report?.level ?? 'green';
  const reds = report?.reds ?? [];
  const yellows = report?.yellows ?? [];
  const nRows = report ? report.groups.reduce((n, g) => n + g.rows.length, 0) : 0;

  /* 摘要上报（状态板总览行用）。依赖里放的是四元读数，不是回调 —— 回调在 ref 里 */
  useEffect(() => {
    if (!report || !cbRef.current) return;
    const top = (reds[0] ?? yellows[0]) as ProbeRow | undefined;
    cbRef.current({
      level: report.level,
      nRed: reds.length,
      nYellow: yellows.length,
      nRows,
      worst: top ? top.label + '：' + top.headline : '',
      asOf,
      nLogs,
      nTrades
    });
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [report, asOf, nLogs, nTrades, nRows]);

  return { busy, err, report, asOf, nLogs, nTrades, level, reds, yellows, nRows };
}
