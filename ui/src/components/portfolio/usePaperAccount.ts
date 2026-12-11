/* 纸上模拟账户状态 hook —— 自 PaperAccountPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchKline, fetchQuote } from '../../data/api';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import { fmtDateTime } from '../../utils/format';
import { detectAnomalies, type AnomalyType } from '../../lib/anomaly';
import type { KlineBar, StockRow } from '../../types';
import { fetchCloudRecLogs } from '../../lib/cloudSync';
import {
  advancePaper,
  buildSnapshot,
  clearSnapshot,
  loadSnapshot,
  saveSnapshot,
  PAPER_START_DATE,
  ymdOf,
  type PaperSnapshot,
  type PaperStats,
  type PaperTrade
} from '../../lib/paperAccount';
import { pool, readLogs, readRules, LOG_KEY } from './paperAccountCore';
import { BENCH_TX, benchmarkOf, type PaperBench } from '../../lib/paperBenchmark';

export function usePaperAccount({ active }: { active?: boolean }) {
  const [snap, setSnap] = useState<PaperSnapshot | null>(null);
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  const [stats, setStats] = useState<PaperStats | null>(null);
  const [bench, setBench] = useState<PaperBench | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const barsRef = useRef<Map<string, KlineBar[]>>(new Map());
  const runningRef = useRef(false);

  const refresh = useCallback(async (force = false) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setBusy(true);
    setErr('');
    try {
      let logs = readLogs();
      /* 本地信号源被清（与自选股同因的 localStorage 清理）时，先从云端备份拉回再推进。
       * 仍属「只读 ss_recommend_logs 真源」范畴（云端是同一份记录的另一副本），
       * 不违反预注册 §七.2 —— 模拟仓台账 ss_paper_account 依旧不进云、只接云端已有通道。 */
      if (logs.length === 0) {
        try {
          const cloud = await fetchCloudRecLogs();
          if (cloud.length > 0) {
            try { localStorage.setItem(LOG_KEY, JSON.stringify(cloud)); } catch { /* 隐私模式静默 */ }
            logs = readLogs();
          }
        } catch { /* 取不到云端 ⇒ 当无信号，不伪造 */ }
      }
      const prev = loadSnapshot();
      if (force) barsRef.current = new Map();
      const bars = barsRef.current;

      /* 需要日K的票 = 上线日起的日志出票（去重）。
       * ⚠️ 只拉上线日之后的 —— 之前的信号一律不建仓（预注册 §九），拉了也用不上。 */
      const startDate = prev?.startDate ?? PAPER_START_DATE;
      const need = new Set<string>();
      for (const l of logs) {
        if (ymdOf(l.time) < startDate) continue;
        for (const it of l.items) need.add(it.code);
      }
      const todo = [...need].filter((c) => !bars.has(c));
      await pool(todo, 6, async (c) => {
        try {
          /* ⚠️ `adjust:'none'` 不复权 —— 与全项目对账口径一致（前复权会在除权时重算历史价）。 */
          bars.set(c, (await fetchDailyKSwitch(c, () => fetchKline(c, 'day', undefined, { adjust: 'none' }))).bars);
        } catch {
          bars.set(c, []); // 取不到 ⇒ 该票记「数据不足，未建仓」（不静默、也不许估算）
        }
      });

      const barsOf = (c: string): KlineBar[] | undefined => bars.get(c);
      const next = buildSnapshot(logs, prev, { rules: readRules(), barsOf });
      const saved = saveSnapshot(next);
      const adv = advancePaper(next, { barsOf });
      setSnap(next);
      setTrades(adv.trades);
      setStats(adv.stats);

      /* ── 同期沪深300对照（2026-12-11）：只读展示，独立于台账推进 ──
         取不到指数 ⇒ 对照显示「暂无」，**绝不影响上面的台账**（不进外层 catch，不报「推进失败」）。 */
      let bench: PaperBench | null = null;
      if (adv.stats.opened + adv.stats.closed > 0) {
        try {
          const idxBars = await fetchKline('000300', 'day', BENCH_TX, { adjust: 'none' });
          bench = benchmarkOf(adv.stats, adv.trades, idxBars, next.startDate);
        } catch {
          bench = null;
        }
      }
      setBench(bench);
      setNote(
        '台账已更新 · 本次推进 ' + fmtDateTime(new Date()) +
          (saved ? '' : '（⚠️ 本次没能写入本机存储，退出浏览器后会丢）') +
          ' · 信号 ' + logs.length + ' 批 · 取日K ' + need.size + ' 只'
      );
    } catch (e) {
      setErr('推进失败：' + String((e as Error)?.message || e) + '（已保留上次结果，不伪造空数据）');
    } finally {
      setBusy(false);
      runningRef.current = false;
    }
  }, []);

  /* 常驻挂载（App 壳用 display:none 隐藏非活动页）⇒ 只在**切到本页**时推进，
   * 避免用户在别的页面上也被本页拖着拉日K。 */
  useEffect(() => {
    if (active) void refresh(false);
  }, [active, refresh]);

  const reset = useCallback(() => {
    clearSnapshot();
    barsRef.current = new Map();
    void refresh(true);
  }, [refresh]);

  const rows = trades.filter((t) => t.state === 'open' || t.state === 'closed');
  const others = trades.filter((t) => t.state !== 'open' && t.state !== 'closed');

  /* ── 异动标记（2026-10-18 任务卡082）：打开本页时对**持有中**的票现抓一次报价 ──
   * ①日内±5% ②触记账止损线（stopLine 来自快照，页面不自算 8%）③跳空±3%；纯展示零推送。 */
  const openCodes = rows.filter((t) => t.state === 'open').map((t) => t.code);
  const openCodesKey = openCodes.join(',');
  const [liveQ, setLiveQ] = useState<Map<string, Partial<StockRow>>>(new Map());
  useEffect(() => {
    if (!active || openCodesKey === '') {
      setLiveQ(new Map());
      return;
    }
    let disposed = false;
    fetchQuote(openCodesKey.split(','))
      .then((m) => {
        if (!disposed) setLiveQ(m);
      })
      .catch(() => {
        if (!disposed) setLiveQ(new Map()); // 取不到 ⇒ 异动列静默不亮（不猜）
      });
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, openCodesKey]);

  const anomalyMap = useMemo(() => {
    const m = new Map<string, AnomalyType[]>();
    for (const t of rows) {
      if (t.state !== 'open') continue;
      const q = liveQ.get(t.code);
      if (!q) continue;
      const hits = detectAnomalies(
        { price: q.price ?? NaN, pct: q.pct ?? NaN, open: q.open ?? NaN, prevClose: q.prevClose ?? NaN },
        t.stopLine
      );
      if (hits.length > 0) m.set(t.code, hits);
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, liveQ]);
  const anomalyN = anomalyMap.size;

  return {
    snap, trades, stats, bench, busy, note, err, refresh, reset,
    rows, others, liveQ, anomalyMap, anomalyN
  };
}
