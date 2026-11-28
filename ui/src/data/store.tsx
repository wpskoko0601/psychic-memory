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
import { isTradingDay } from '../utils/tradingCalendar';
import { errMsg } from '../utils/errMsg';

/* ⚠️⚠️ 2026-10-10：**「演示数据」模式已整体删除**
 *
 *   原先行情失败时会切到 `generateMockMarket()`（假股票 + 假价格），
 *   界面上写「演示数据」。已删干净，理由三条：
 *
 *   ① **假数据比缺数据危害大** —— 缺数据你知道是缺，假数据你不知道。
 *      演示池里一度混着 320 只**代码与名字全是编出来的**股票，
 *      用户能按代码搜到不存在的票。
 *   ② **演示池与线上池子分布完全不同** —— 演示池 110 只手写、只覆盖白酒与新能源，
 *      线上是 4000+ 只横跨 67 个行业 ⇒ 演示界面里看到的涨跌分布、行业占比全是假的。
 *   ③ **演示池已过时** —— 2026-09 之前手写的，4 只票名已变（国泰君安→国泰海通等）。
 *
 *   ⇒ 现在行情不可用就是**明确的错误态**（status='error'），不给假数据。
 *   ⇒ 同理删掉：指数、K线、分时的假数据兜底。
 */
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
//   + 9:30-11:30 / 13:00-15:00。此前只判星期几，国庆这类连着的工作日假期会白拉一整天。
/* 2026-10-28 导出：App 壳需要它来判断「收盘冻结」——收盘后仍在空转的动画
   （数据包、呼吸点、扫光）应当停摆，页面自己必须知道现在是不是交易时段。
   唯一真源仍是这里：交易日历 utils/tradingCalendar.ts + 9:30-11:30/13:00-15:00。 */
export function isAShareTradingNow(): boolean {
  const now = new Date();
  if (!isTradingDay(now)) return false;
  const h = now.getHours();
  const m = now.getMinutes();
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

  /* ═════════════════════════════════════════════════════════════════════
   * **数据入口第一道门 · 第二段：应用门**（2026-10-10 修的真漏洞）
   *
   * ⚠️⚠️⚠️ **必须被「两条取数路径」共用** —— 原先这个过滤只内联在 `load()` 里，
   *   而**轮询路径（每 10 秒一次）直接 `setStocks(list)` 不过滤**
   *   ⇒ 每 10 秒就把带高价股的全市场整个灌回去，覆盖掉首次加载的过滤结果。
   *
   *   症状：刷新页面第一秒高价股确实被挡了，10 秒后又全回来。
   *   ⇒ 用户看到的就是「门完全没生效」，实际是**门只生效了第一秒**。
   *
   *   ⚠️ **这类「门只生效一次」的 bug 肉眼极难发现**（刷新页面那一瞬间是对的）
   *      ⇒ 只能靠断言守住：`setStocks(` 的每一处都必须传 `applyEntryGate(...)`。
   *
   *   判据：`isHighPrice`（股价 ≥ 200 元，用户 2026-10-24 由 100 上调）。
   *   ⚠️ NaN 不挡 —— 拿不到价的票若被排除 ⇒ 该推的不推 ⇒ 宁可放过。
   * ═════════════════════════════════════════════════════════════════════ */
  const applyEntryGate = useCallback(
    (rows: StockRow[]): StockRow[] => rows.filter((s) => !isHighPrice(s.price)),
    []
  );

  const load = useCallback(async (force = false) => {
    setProgress(null);
    setError(null);
    if (force || stocks.length === 0) {
      setStatus('loading');
      try {
        const raw = await fetchMarketList((done, total) => setProgress({ done, total }));
        if (!raw || raw.length === 0) throw new Error('列表为空');
        /* ── 数据入口第一道门 · 第二段：高价股（2026-10-10）─────────────────
         *
         * ⚠️ **过滤逻辑已抽成 `applyEntryGate`** —— 原先它内联在这里，
         *    而**轮询路径（每 10 秒）绕过了它** ⇒ 高价股 10 秒后就全回来。
         *    详见 `applyEntryGate` 上方的注释。
         */
        const list = applyEntryGate(raw);
        const droppedHigh = raw.length - list.length;
        setGateStats({ highPriceDropped: droppedHigh, afterGate: list.length });
        setStocks(list);
        setStatus('live');
        // 行业板块统计（按内置行业映射本地聚合，异步补充，失败不阻断主流程）
        fetchIndustries(list)
          .then((res) => setIndustries(res.stats))
          .catch(() => setIndustries([]));
      } catch (e) {
        /* ⚠️ **这里原本会切到演示数据（假股票 + 假价格），2026-10-10 已删除**
         *
         *   旧行为：`setStocks(generateMockMarket())` + `setStatus('mock')`
         *   ⇒ 行情一失败，屏幕上出现的是**编出来的股票与随机价格**，
         *      且第一道门（ST/板块/资源/金融/高价股）只能事后过滤，
         *      界面已经显示了不存在的票。
         *
         *   ⇒ 现在失败就是失败：`status='error'`，`stocks=[]`，
         *      界面明确显示「实时行情不可用」，**不给假数据**。
         */
        setStocks([]);
        setStatus('error');
        setError(errMsg(e) || '实时行情不可用');
      }
      setUpdatedAt(new Date());
    }
    // 指数与迷你走势独立容错（**2026-10-10：假指数已删**，失败就是空）
    try {
      setIndices(await fetchIndices());
    } catch {
      setIndices([]);
    }
    try {
      const entries = await Promise.all(
        INDEX_LIST.map(async (i) => {
          try {
            return [i.code, await fetchIndexKline(i.code, 70)] as const;
          } catch {
            return [i.code, [] as KlineBar[]] as const;
          }
        })
      );
      setIndexSpark(Object.fromEntries(entries));
    } catch {
      setIndexSpark({});
    }
    // 指数当日分时（卡片迷你图）：失败则留空，卡片自动回退到日K迷你走势
    const mins = await fetchAllIndexMinutes().catch(() => ({} as Record<string, IndexMinute>));
    if (Object.keys(mins).length > 0) setIndexMinute(mins);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /* 状态镜像：轮询定时器只建一次（依赖 []），但"该多久重试一次"必须看当前状态 ——
   *   用 ref 读取最新值，避免闭包里拿到旧的 status。 */
  const statusRef = useRef<LoadStatus>('loading');
  statusRef.current = status;

  // 行情静默轮询：交易时段 10 秒、非交易时段 60 秒自适应刷新（不置 loading，避免界面闪烁）。
  // 交易时段每次要拉全市场（约 83 个请求），此前设为 3 秒（注释却写 8 秒）＝每分钟上千请求，
  // 是历史上被数据源封 IP 的主因之一；10 秒对「选股 + 看盘」完全够用，且显著降低限流概率。
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      // 页面不可见（切到别的标签页 / 手机锁屏）：本轮不拉、也不再排下一轮。
      // 开市时每 10 秒一轮、每轮约 83 个请求，后台标签页挂一小时就是几千个无谓请求 ——
      // 费流量耗电，而历史上被数据源限流封 IP 正是这类堆积造成的。
      // 切回可见时由下面的 visibilitychange 立即补拉一次，用户看不到"停过"的痕迹。
      if (document.hidden) return;
      try {
        const raw = await fetchMarketList();
        if (raw && raw.length > 0) {
          /* ⚠️⚠️⚠️ **这里原先是 `setStocks(list)` 直接灌入，不过滤** ——
           * 而轮询**每 10 秒跑一次** ⇒ 每 10 秒就把带高价股的全市场
           * 整个灌回去，覆盖掉首次加载的过滤结果。
           *
           *   症状：刷新页面那一秒高价股确实被挡了，10 秒后又全回来。
           *   ⇒ 用户看到的是「门完全没生效」，实际是**门只生效了第一秒**。
           *
           * ⇒ 现在与 `load()` 共用同一个 `applyEntryGate`，
           *   并且**更新 gateStats**（让「挡掉多少」持续可见，不默默发生）。
           */
          const list = applyEntryGate(raw);
          setGateStats({ highPriceDropped: raw.length - list.length, afterGate: list.length });
          setStocks(list);
          /* 轮询成功后必须翻回 live 并清掉错误提示 —— 状态徽章如实反映当前数据。 */
          setStatus('live');
          setError(null);
          fetchIndustries(list)
            .then((res) => setIndustries(res.stats))
            .catch(() => {});
        }
      } catch (e) {
        /* 轮询失败：失败原因要留痕 —— 诊断面板要把它显示给用户看（手机看不到 title 提示）。
         * 只在"当前不是实时"时写，避免行情正常只是某一轮抖动就弹个感叹号吓人。 */
        if (statusRef.current !== 'live') {
          setError(String((e as Error)?.message || e || '实时行情不可用'));
        }
      }
      try {
        setIndices(await fetchIndices());
      } catch { /* 指数失败不影响 */ }
      try {
        const mins = await fetchAllIndexMinutes();
        if (!cancelled && Object.keys(mins).length > 0) {
          setIndexMinute((prev) => ({ ...prev, ...mins })); // 单只失败保留旧图，避免闪烁
        }
      } catch { /* 分时失败保留上一次 */ }
      // 指数日K（昨日成交额 / 5日·20日涨跌幅的来源）：fetchKline 内部有 5 分钟缓存，
      // 所以这里每轮都调也只会 5 分钟真正打一次网，但能让跨午休、隔夜的昨日成交量不失效。
      try {
        const entries = await Promise.all(
          INDEX_LIST.map(async (i) => {
            try {
              return [i.code, await fetchIndexKline(i.code, 70)] as const;
            } catch {
              return null;
            }
          })
        );
        const fresh = Object.fromEntries(
          entries.filter((e): e is readonly [string, KlineBar[]] => e !== null)
        );
        if (!cancelled && Object.keys(fresh).length > 0) {
          setIndexSpark((prev) => ({ ...prev, ...fresh }));
        }
      } catch { /* 日K失败保留上一次 */ }
      if (!cancelled) {
        setUpdatedAt(new Date());
        /* 重试间隔按状态自适应：失败态只等 5 秒就再试一轮，
         * 让「错误提示」是"正在重试"的短暂状态，而不是用户盯着的常态。 */
        const bad = statusRef.current === 'error';
        // 交易时段 3 秒一轮（最低实时档，甲方 2026-11-03：弄到最低实时显示）。
        // 非交易时段仍 60 秒（休市无新数据，快拉只空转费流量，且历史上正是这类堆积被上游限流封 IP）。
        // 出错态 5 秒重试。若上线后上游限流/封 IP，把交易段改回 5000 即可，一行回退。
        const ms = bad ? 5000 : isAShareTradingNow() ? 3000 : 60000;
        timer = window.setTimeout(tick, ms);
      }
    };
    // 从后台切回可见：立刻补拉一次（否则屏幕上还是停留在后台那一刻的旧价），并重启循环
    const onVisible = () => {
      if (cancelled || document.hidden) return;
      if (timer) window.clearTimeout(timer);
      void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    tick();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

/* ---------------- K线 / 分时 hooks（带缓存与演示兜底） ---------------- */

interface KlineState {
  bars: KlineBar[];
  status: LoadStatus;
}

const klineCache = new Map<string, { ts: number; bars: KlineBar[] }>();

export function useKline(code: string, period: KlinePeriod): KlineState {
  const [state, setState] = useState<KlineState>({ bars: [], status: 'loading' });
  useEffect(() => {
    let alive = true;
    // 缓存键带市场前缀（口径与 api.ts 的 fetchKline 一致，见 REVIEW-CONTRACT C4）：
    //   指数 000001(上证) 与个股 000001(平安银行) 同码，用裸 code 做键会让两者互相污染。
    //   当前本 hook 只被个股详情页调用（个股代码跨市场不重叠：沪 6xx / 深 0xx·3xx），
    //   所以现状不会撞；但契约要求键必须带前缀，这里对齐，避免将来有人拿它看指数时踩坑。
    //   纯 6 位数字才补前缀，已是 tx 形式（sh600000）的原样使用，避免二次加前缀。
    const key = (/^\d{6}$/.test(code) ? toTxCode(code) : code) + ':' + period;
    const hit = klineCache.get(key);
    if (hit && Date.now() - hit.ts < 5 * 60 * 1000) {
      setState({ bars: hit.bars, status: 'live' });
      return;
    }
    setState({ bars: [], status: 'loading' });
    (async () => {
      try {
        const bars = await fetchKline(code, period);
        if (!bars || bars.length < 2) throw new Error('K线数据不足');
        klineCache.set(key, { ts: Date.now(), bars });
        if (alive) setState({ bars, status: 'live' });
      } catch {
        /* ⚠️ **原先生成假 K 线（2026-10-10 已删）**
         * 假 K 线最危险的地方：技术分、形态识别、突破判定**全部基于它算**，
         * 算出来的「推荐理由」会看起来完全合理 —— 用户无法分辨那是编的。
         * ⇒ 现在失败就返回空数组 + error 状态，界面显示「K线加载失败」。 */
        if (alive) setState({ bars: [], status: 'error' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [code, period]);
  return state;
}

interface MinuteState {
  points: MinutePoint[];
  preClose: number;
  status: LoadStatus;
}

const minuteCache = new Map<string, { ts: number; points: MinutePoint[]; preClose: number }>();

export function useMinute(code: string): MinuteState {
  const [state, setState] = useState<MinuteState>({ points: [], preClose: 0, status: 'loading' });
  useEffect(() => {
    let alive = true;
    const hit = minuteCache.get(code);
    if (hit && Date.now() - hit.ts < 5 * 60 * 1000) {
      setState({ points: hit.points, preClose: hit.preClose, status: 'live' });
      return;
    }
    setState({ points: [], preClose: 0, status: 'loading' });
    (async () => {
      try {
        const res = await fetchMinute(code);
        if (!res.points || res.points.length < 2) throw new Error('分时数据不足');
        minuteCache.set(code, { ts: Date.now(), points: res.points, preClose: res.preClose });
        if (alive) setState({ points: res.points, preClose: res.preClose, status: 'live' });
      } catch {
        /* **原先生成假分时（2026-10-10 已删）** */
        if (alive) setState({ points: [], preClose: 0, status: 'error' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [code]);
  return state;
}
