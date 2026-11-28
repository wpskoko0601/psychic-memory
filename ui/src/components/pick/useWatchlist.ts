/* 自选股状态 hook —— 自 Watchlist 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useMemo, useState } from 'react';
import { useMarket } from '../../data/store';
import { useApp, readWatchMeta } from '../../context';
import { fetchQuote, fetchKline } from '../../data/api';
import type { StockRow } from '../../types';
import { detectAnomalies, shadowStopLines, type AnomalyType } from '../../lib/anomaly';
import { BREAK_CHECK_MS, POLL_MS, REMOVED_KEY, supportOf, type RemovedRec, type SortKey } from './watchlistCore';

export function useWatchlist() {
  const market = useMarket();
  const { watchlist, openStock } = useApp();
  const [live, setLive] = useState<Map<string, Partial<StockRow>>>(new Map());
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [liveErr, setLiveErr] = useState(false);
  /* 【2026-10-12 起不再预置示例自选股】原先的首屏提示「已预置 N 只示例自选股」随之作废 ——
   * 不预置就不会有这句话要说。留一个空初值，后续由增删/剔除逻辑写提示。 */
  const [hint, setHint] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('pct');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [removed, setRemoved] = useState<RemovedRec[]>(() => {
    try {
      const raw = localStorage.getItem(REMOVED_KEY);
      return raw ? (JSON.parse(raw) as RemovedRec[]) : [];
    } catch {
      return [];
    }
  });
  const [showRemoved, setShowRemoved] = useState(false);

  const codes = watchlist.codes;

  // 导出备份：复制自选股 JSON 文本到剪贴板
  function exportWatch() {
    const raw = JSON.stringify(codes);
    const ta = document.createElement('textarea');
    ta.value = raw;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      /* 降级：无复制权限时提示手动复制 */
    }
    document.body.removeChild(ta);
    setHint(ok ? '已复制自选股备份（' + codes.length + ' 只），请粘贴保存到安全位置；恢复时点"导入备份"粘贴。' : '请手动复制：' + raw);
  }
  // 导入备份：粘贴自选股 JSON 文本恢复
  function importWatch() {
    const raw = window.prompt('粘贴自选股备份文本（JSON 数组，如 ["600519","000001"]）：');
    if (!raw) return;
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) throw new Error('not array');
      // 归一化为 6 位纯代码：兼容老备份里的 sh/sz/bj 前缀（内部一律用纯代码，带前缀会导致行情匹配不上）
      const valid = arr
        .map((x) =>
          typeof x === 'string' ? /^(?:sh|sz|bj)?(\d{6})$/.exec(x.trim().toLowerCase())?.[1] ?? null : null
        )
        .filter((x): x is string => Boolean(x));
      if (valid.length === 0) throw new Error('empty');
      watchlist.importCodes(valid);
      setHint('已导入 ' + valid.length + ' 只自选股');
    } catch {
      setHint('导入失败：备份文本格式不正确');
    }
  }

  // 实时报价轮询：挂载/自选变化即拉取，之后每 5 秒自动刷新
  useEffect(() => {
    if (codes.length === 0) {
      setLive(new Map());
      setUpdatedAt(null);
      return;
    }
    let disposed = false;
    let timer = 0;
    const tick = async () => {
      // 页面不可见时不发请求（自选 5 秒一轮，后台挂着纯属白拉）；切回可见时立即补一次
      if (disposed || document.hidden) return;
      try {
        const m = await fetchQuote(codes);
        if (disposed) return;
        setLive(m);
        setLiveErr(false);
        setUpdatedAt(new Date());
        // 15天到期自动剔除：转成普通对象传给 pruneExpired
        const liveObj: Record<string, { price: number; pct: number }> = {};
        m.forEach((v, k) => { liveObj[k] = { price: v.price ?? 0, pct: v.pct ?? 0 }; });
        const removed = watchlist.pruneExpired(liveObj);
        if (removed && removed.length) {
          setHint('自动剔除：' + removed.length + ' 只持有满15天未达预期涨幅');
        }
      } catch {
        if (!disposed) setLiveErr(true);
      }
    };
    const onVisible = () => { if (!disposed && !document.hidden) void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    tick();
    timer = window.setInterval(tick, POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codes]);

  // 破位自动剔除：挂载时 + 每10分钟检测，现价跌破近端支撑（MA20/近20日前低贴近者）即移出主列表并记录，可一键恢复
  useEffect(() => {
    if (codes.length === 0) return;
    let disposed = false;
    const check = async () => {
      try {
        const q = await fetchQuote(codes);
        // 只有"用户自己加过"的（有 meta）才参与破位剔除；预置示例自选不带 meta，不会被自动清掉
        const metaNow = readWatchMeta();
        const managed = codes.filter((c) => Boolean(metaNow[c]));
        const pairs = await Promise.all(
          managed.map(async (c) => {
            const qk = q.get(c);
            const px = qk?.price;
            if (!qk || typeof px !== 'number' || !Number.isFinite(px) || px <= 0) return null;
            try {
              const bars = await fetchKline(c, 'day');
              const sup = supportOf(bars, px);
              if (sup === null || px >= sup) return null;
              return { code: c, name: qk.name ?? c, price: px, support: sup };
            } catch {
              return null;
            }
          })
        );
        if (disposed) return;
        const broken = pairs.filter((x): x is RemovedRec => Boolean(x));
        if (broken.length === 0) return;
        setRemoved((prev) => {
          const recs = [...prev];
          for (const b of broken) {
            if (recs.some((r) => r.code === b.code)) continue;
            recs.unshift({ ...b, time: Date.now() });
          }
          try {
            localStorage.setItem(REMOVED_KEY, JSON.stringify(recs));
          } catch {
            /* 静默 */
          }
          return recs;
        });
        for (const b of broken) watchlist.remove(b.code);
        setHint('已自动剔除 ' + broken.length + ' 只跌破支撑的自选股（可在"已剔除"中一键恢复）');
      } catch {
        /* 网络异常静默，下轮再检 */
      }
    };
    check();
    const timer = window.setInterval(check, BREAK_CHECK_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codes]);

  // 恢复破位剔除的股票
  function restore(code: string) {
    const recs = removed.filter((r) => r.code !== code);
    setRemoved(recs);
    try {
      localStorage.setItem(REMOVED_KEY, JSON.stringify(recs));
    } catch {
      /* 静默 */
    }
    watchlist.add(code);
    setHint('已恢复 ' + code + ' 到自选股');
  }

  // 行数据：全市场行情 + 腾讯实时报价（报价兜底，行情列表缺股时也能完整显示自选）
  const rows = codes
    .map((c) => {
      const s = market.stocks.find((x) => x.code === c);
      const l = live.get(c);
      if (!s && !l) return null;
      return { ...(s ?? ({} as StockRow)), ...(l ?? {}), code: c } as StockRow;
    })
    .filter((x): x is StockRow => Boolean(x));

  /* ── 异动标记（2026-10-18 任务卡082）：打开页面时按现抓行情算，纯展示零推送 ──
   * 止损线来源 = 影子仓快照（只读，不自算 8%）；swing/gap 用实时报价三字段。 */
  const stopLines = useMemo(() => shadowStopLines(), [codes]);
  const anomalyMap = useMemo(() => {
    const m = new Map<string, AnomalyType[]>();
    for (const r of rows) {
      const hits = detectAnomalies(
        { price: r.price, pct: r.pct, open: r.open, prevClose: r.prevClose },
        stopLines.get(r.code)
      );
      if (hits.length > 0) m.set(r.code, hits);
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, stopLines]);

  // 今日异动汇总（一行）：几只、什么类型
  const anomalySummary = useMemo(() => {
    const cnt: Record<AnomalyType, number> = { swing: 0, stop: 0, gap: 0 };
    let n = 0;
    for (const hits of anomalyMap.values()) {
      n += 1;
      for (const t of hits) cnt[t] += 1;
    }
    return { n, cnt };
  }, [anomalyMap]);

  /* 顺序锁死：只在「自选集合 / 排序键」变化时重排，价格每轮刷新不重排 ⇒ 行不再跳动。
   * 价格原地更新、顺序不动，跳动消失，数字仍走 FlashNum 闪灯。 */
  const codeKey = codes.join(',');
  const hasRows = rows.length > 0;
  const order = useMemo(() => {
    if (!sortKey) return rows.map((r) => r.code);
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = a[sortKey];
      const vb = b[sortKey];
      if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb) * dir;
      const na = Number.isFinite(va as number) ? (va as number) : -Infinity;
      const nb = Number.isFinite(vb as number) ? (vb as number) : -Infinity;
      return (na - nb) * dir;
    }).map((r) => r.code);
    // 顺序只在「集合 / 排序键」或「从无到有」时重排；价格更新不在依赖里
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codeKey, sortKey, sortDir, hasRows]);
  const sortedRows = useMemo(() => {
    const m = new Map(rows.map((r) => [r.code, r]));
    return order.map((c) => m.get(c)).filter((x): x is StockRow => Boolean(x));
  }, [order, rows]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  }

  return {
    market, watchlist, openStock,
    updatedAt, liveErr, hint, setHint,
    removed, showRemoved, setShowRemoved,
    codes, rows, anomalyMap, anomalySummary, sortedRows,
    sortKey, sortDir, toggleSort,
    exportWatch, importWatch, restore
  };
}
