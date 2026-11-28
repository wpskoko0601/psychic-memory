// 统一数据仓库：市场列表 / 指数 / 指数迷你走势，实时优先、演示数据兜底
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type {
  DataMode,
  IndexMinute,
  IndexQuote,
  IndustryStat,
  KlineBar,
  KlinePeriod,
  MarketStats,
  MinutePoint,
  StockRow
} from '../types';
import {
  INDEX_LIST,
  fetchIndices,
  fetchIndexKline,
  fetchIndexMinute,
  fetchIndustries,
  fetchKline,
  fetchMarketList,
  fetchMinute,
  toTxCode
} from './api';
import { limitDetectOf, isHighPrice } from '../utils/flags';
import { beijingParts, isTradingDay, syncTradingCalendar } from '../utils/tradingCalendar';
import { LruTtlCache } from '../utils/lruCache';
import { errMsg } from '../utils/errMsg';

export type LoadStatus = 'loading' | 'live' | 'error';

interface MarketContextValue {
  stocks: StockRow[];
  indices: IndexQuote[];
  status: LoadStatus;
  mode: DataMode;
  progress: { done: number; total: number } | null;
  error: string | null;
  updatedAt: Date | null;
  refresh: (force?: boolean) => void;
  stats: MarketStats | null;
  industries: IndustryStat[];
  indexSpark: Record<string, KlineBar[]>;
  indexMinute: Record<string, IndexMinute>;
  /** 数据入口第一道门的统计（2026-10-10）：挡掉了多少微盘股、进闸后剩多少 */
  gateStats: { highPriceDropped?: number; afterGate: number };
}

/** 拉取三大指数当日分时（每只一个请求；失败返回 null，调用方保留上一次的图不闪断） */
async function fetchAllIndexMinutes(): Promise<Record<string, IndexMinute>> {
  const entries = await Promise.all(
    INDEX_LIST.map(async (i) => {
      try {
        const r = await fetchIndexMinute(i.code);
        return [i.code, { prices: r.points.map((p) => p.price), preClose: r.preClose, date: r.date }] as const;
      } catch {
        return null;
      }
    })
  );
  return Object.fromEntries(entries.filter((e): e is readonly [string, IndexMinute] => e !== null));
}

const MarketContext = createContext<MarketContextValue | null>(null);

// 判断当前是否在 A 股交易时段：**交易日**（工作日 + 非法定节假日，唯一真源 utils/tradingCalendar.ts）
//   + 北京时间（UTC+8）9:30-11:30 / 13:00-15:00。
export function isAShareTradingNow(now: Date = new Date()): boolean {
  if (!isTradingDay(now)) return false;
  const { hour: h, minute: m } = beijingParts(now);
  const t = h * 60 + m;
  return (t >= 9 * 60 + 30 && t <= 11 * 60 + 30) || (t >= 13 * 60 && t <= 15 * 60);
}

export function MarketProvider({ children }: { children: ReactNode }) {
  const [stocks, setStocks] = useState<StockRow[]>([]);
  const [indices, setIndices] = useState<IndexQuote[]>([]);
  const [industries, setIndustries] = useState<IndustryStat[]>([]);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [indexSpark, setIndexSpark] = useState<Record<string, KlineBar[]>>({});
  const [indexMinute, setIndexMinute] = useState<Record<string, IndexMinute>>({});
  /** 数据入口第一道门的统计（2026-10-10）—— 让「挡掉了多少」可见，而不是默默发生 */
  const [gateStats, setGateStats] = useState<{ highPriceDropped?: number; afterGate: number }>({ afterGate: 0 });

  const statusRef = useRef<LoadStatus>('loading');
  statusRef.current = status;
  const stocksLenRef = useRef(0);
  stocksLenRef.current = stocks.length;
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const inFlightRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    void syncTradingCalendar();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* 数据入口第一道门 · 第二段：应用门（所有 setStocks 路径必须经过 applyEntryGate） */
  const applyEntryGate = useCallback(
    (rows: StockRow[]): StockRow[] => rows.filter((s) => !isHighPrice(s.price)),
    []
  );

  const runMarketSync = useCallback(async (opts: { force?: boolean; silent?: boolean } = {}) => {
    const { force = false, silent = false } = opts;
    if (inFlightRef.current && !force) {
      return inFlightRef.current;
    }

    const mySeq = ++seqRef.current;
    const isCurrent = () => mountedRef.current && seqRef.current === mySeq;

    const task = (async () => {
      if (!silent) {
        setProgress(null);
        setError(null);
      }
      const shouldLoadMarket = !silent ? (force || stocksLenRef.current === 0) : true;
      if (shouldLoadMarket) {
        if (!silent) setStatus('loading');
        try {
          const raw = await fetchMarketList(
            !silent ? (done, total) => { if (isCurrent()) setProgress({ done, total }); } : undefined
          );
          if (!isCurrent()) return;
          if (!raw || raw.length === 0) throw new Error('列表为空');
          const list = applyEntryGate(raw);
          const droppedHigh = raw.length - list.length;
          setGateStats({ highPriceDropped: droppedHigh, afterGate: list.length });
          setStocks(list);
          setStatus('live');
          setError(null);
          fetchIndustries(list)
            .then((res) => { if (isCurrent()) setIndustries(res.stats); })
            .catch(() => { if (!silent && isCurrent()) setIndustries([]); });
        } catch (e) {
          if (!isCurrent()) return;
          if (!silent) {
            setStocks([]);
            setStatus('error');
            setError(errMsg(e) || '实时行情不可用');
          } else if (statusRef.current !== 'live') {
            setError(String((e as Error)?.message || e || '实时行情不可用'));
          }
        }
      }

      // 指数、日K与分时独立容错
      try {
        const idx = await fetchIndices();
        if (isCurrent()) setIndices(idx);
      } catch {
        if (!silent && isCurrent()) setIndices([]);
      }

      try {
        const mins = await fetchAllIndexMinutes();
        if (isCurrent() && Object.keys(mins).length > 0) {
          setIndexMinute((prev) => ({ ...prev, ...mins }));
        }
      } catch { /* 分时失败保留上一次 */ }

      try {
        const entries = await Promise.all(
          INDEX_LIST.map(async (i) => {
            try {
              return [i.code, await fetchIndexKline(i.code, 70)] as const;
            } catch {
              return !silent ? ([i.code, [] as KlineBar[]] as const) : null;
            }
          })
        );
        const fresh = Object.fromEntries(
          entries.filter((e): e is readonly [string, KlineBar[]] => e !== null)
        );
        if (isCurrent() && Object.keys(fresh).length > 0) {
          setIndexSpark((prev) => (silent ? { ...prev, ...fresh } : fresh));
        }
      } catch {
        if (!silent && isCurrent()) setIndexSpark({});
      }

      if (isCurrent()) {
        setUpdatedAt(new Date());
      }
    })();

    inFlightRef.current = task;
    try {
      await task;
    } finally {
      if (inFlightRef.current === task) {
        inFlightRef.current = null;
      }
    }
  }, [applyEntryGate]);

  const load = useCallback((force = false) => {
    void runMarketSync({ force, silent: false });
  }, [runMarketSync]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const nextIntervalMs = () => (statusRef.current === 'error' ? 5000 : isAShareTradingNow() ? 3000 : 60000);

    const schedule = () => {
      if (cancelled) return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(tick, nextIntervalMs());
    };

    const tick = async () => {
      if (cancelled) return;
      if (document.hidden) return;
      await runMarketSync({ silent: true });
      schedule();
    };

    const onVisible = () => {
      if (cancelled || document.hidden) return;
      if (timer) window.clearTimeout(timer);
      void tick();
    };

    document.addEventListener('visibilitychange', onVisible);
    // 首屏先执行一次非静默初始化加载，完成后再进入静默轮询周期，避免首屏并发重复请求
    void runMarketSync({ force: true, silent: false }).then(() => {
      schedule();
    });

    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [runMarketSync]);

  const stats = useMemo<MarketStats | null>(() => {
    if (stocks.length === 0) return null;
    let up = 0;
    let down = 0;
    let flat = 0;
    let limitUp = 0;
    let limitDown = 0;
    for (const s of stocks) {
      if (s.pct > 0) up++;
      else if (s.pct < 0) down++;
      else flat++;
      // 涨跌停阈值统一口径：主板(±10%) / 创业板(±20%)。2026-07-06 起主板 ST 也按 10%，不再单独降档
      const lim = limitDetectOf(s.code, s.name);
      if (s.pct >= lim) limitUp++;
      if (s.pct <= -lim) limitDown++;
    }
    return { up, down, flat, limitUp, limitDown, total: stocks.length };
  }, [stocks]);

  const value: MarketContextValue = {
    stocks,
    indices,
    status,
    mode: status === 'live' ? 'live' : 'error',
    progress,
    error,
    updatedAt,
    refresh: load,
    stats,
    industries,
    indexSpark,
    indexMinute,
    gateStats
  };

  return <MarketContext.Provider value={value}>{children}</MarketContext.Provider>;
}

export function useMarket(): MarketContextValue {
  const ctx = useContext(MarketContext);
  if (!ctx) throw new Error('useMarket must be used within MarketProvider');
  return ctx;
}

/* ---------------- K线 / 分时 hooks（有界 LRU+TTL 缓存） ---------------- */

interface KlineState {
  bars: KlineBar[];
  status: LoadStatus;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const klineCache = new LruTtlCache<string, KlineBar[]>(150, CACHE_TTL_MS);

/** enabled=false 时不发请求（返回空 + loading）：
 *  详情页一次预拉 日/周/月 三条会被腾讯 ifzq 限流，改成「用到哪个周期才拉哪个」。
 *  ⚠️ enabled 只控制取数时机，不影响缓存与 adjust 口径。 */
export function useKline(
  code: string,
  period: KlinePeriod,
  adjust: 'qfq' | 'none' = 'qfq',
  enabled = true
): KlineState {
  const [state, setState] = useState<KlineState>({ bars: [], status: 'loading' });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    // 缓存键必须带 adjust：同一周期下前复权/不复权是两套价，混用会让除权日画出假跳空
    const key = (/^\d{6}$/.test(code) ? toTxCode(code) : code) + ':' + period + ':' + adjust;
    const hit = klineCache.get(key);
    if (hit) {
      setState({ bars: hit, status: 'live' });
      return;
    }
    setState({ bars: [], status: 'loading' });
    (async () => {
      try {
        const bars = await fetchKline(code, period, undefined, { adjust });
        if (!bars || bars.length < 2) throw new Error('K线数据不足');
        klineCache.set(key, bars);
        if (alive) setState({ bars, status: 'live' });
      } catch {
        if (alive) setState({ bars: [], status: 'error' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [code, period, adjust, enabled]);
  return state;
}

interface MinuteState {
  points: MinutePoint[];
  preClose: number;
  status: LoadStatus;
}

const minuteCache = new LruTtlCache<string, { points: MinutePoint[]; preClose: number }>(150, CACHE_TTL_MS);

export function useMinute(code: string): MinuteState {
  const [state, setState] = useState<MinuteState>({ points: [], preClose: 0, status: 'loading' });
  useEffect(() => {
    let alive = true;
    const hit = minuteCache.get(code);
    if (hit) {
      setState({ points: hit.points, preClose: hit.preClose, status: 'live' });
      return;
    }
    setState({ points: [], preClose: 0, status: 'loading' });
    (async () => {
      try {
        const res = await fetchMinute(code);
        if (!res.points || res.points.length < 2) throw new Error('分时数据不足');
        minuteCache.set(code, { points: res.points, preClose: res.preClose });
        if (alive) setState({ points: res.points, preClose: res.preClose, status: 'live' });
      } catch {
        if (alive) setState({ points: [], preClose: 0, status: 'error' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [code]);
  return state;
}
