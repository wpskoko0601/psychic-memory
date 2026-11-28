// 应用级上下文：打开个股详情 + 自选股（localStorage 持久化）+ K线显示范围（全局统一）
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode
} from 'react';
import type { StockRow } from './types';
import { isRemovedBoardCode } from './data/api';
import { syncAfterLogin, pushLocalWatchlist, removeCloudWatch } from './lib/watchCloudBridge';

const WATCH_KEY = 'stock-scanner-watchlist';
const WATCH_BAK_KEY = 'stock-scanner-watchlist-bak'; // 镜像备份：主 key 丢失/损坏时自愈恢复
const WATCH_META_KEY = 'ss_watch_meta'; // 每只自选股的加入时间/加入价/预测目标涨幅，用于15天到期自动剔除
const WATCH_SEED_KEY = 'ss_watch_seed'; // '1' = 本机历史上被灌过预置自选股
const WATCH_CLEARED_KEY = 'ss_watch_cleared'; // '1' = 用户主动把自选股删空过（保留：尊重用户意愿的标记）
const WATCH_SEED_VER_KEY = 'ss_watch_seed_ver'; // 预置机制版本；v2 起不再预置

/* 【2026-10-12 起：不再预置示例自选股】
 * 旧版（v1）会在「本机从没有过自选股记录」时灌入 7 只示例票
 * （茅台 / 五粮液 / 中国平安 / 招商银行 / 平安银行 / 比亚迪 / 中信证券）。
 * 甲方原话：「为啥要塞啊，又不是人家自选的，你为啥要自作主张，人家还得自己删」
 * ⇒ ① 新设备一律不灌（下面数组置空）；
 *    ② 老设备上「灌过、且用户从没碰过」的那批，本版一次性清掉。
 * ⚠️ 清旧项的判据是「**不带 meta**」——用户自己加的票（add / importCodes / 荐股加自选）
 *    必定写 ss_watch_meta，所以这条只会清「从没被用户动过」的预置项，
 *    绝不会误删用户自己选的票（哪怕是同一个代码）。 */
export const DEFAULT_WATCHLIST: string[] = []; // v2：不再预置（保留常量名，兼容外部引用）

const SEED_VERSION = 2;
/** v1 灌过的那批代码（仅用于把老设备上的存量清掉） */
const LEGACY_SEEDED = ['600519', '000858', '601318', '600036', '000001', '002594', '600030'];

/** 读取自选股元数据（导出供 Watchlist 区分"用户自己加的"与"预置的"） */
export function readWatchMeta(): Record<string, { addedAt: number; addedPrice: number; targetPct: number }> {
  try {
    const v = JSON.parse(localStorage.getItem(WATCH_META_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}
/** 写入自选股元数据 */
function writeWatchMeta(m: Record<string, { addedAt: number; addedPrice: number; targetPct: number }>) {
  try { localStorage.setItem(WATCH_META_KEY, JSON.stringify(m)); } catch {}
}

/* ---------------- K线显示范围（全局统一 + 持久化） ---------------- */
const KLINE_RANGE_KEY = 'ss_kline_range';
export const DEFAULT_KLINE_RANGE = 120; // 默认显示最近 120 根（近半年）

function loadKlineRange(): number {
  try {
    const v = Number(localStorage.getItem(KLINE_RANGE_KEY) || String(DEFAULT_KLINE_RANGE));
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_KLINE_RANGE;
  } catch {
    return DEFAULT_KLINE_RANGE;
  }
}

export interface KlineRangeValue {
  range: number;
  setRange: (n: number) => void;
}

export const KlineRangeContext = createContext<KlineRangeValue | null>(null);

/** 读取/设置全局K线显示范围：一处修改（自选股/全市场/荐股详情），所有K线图同步生效并持久化 */
export function useKlineRange(): KlineRangeValue {
  const ctx = useContext(KlineRangeContext);
  if (ctx) return ctx;
  const [range, setRangeState] = useState<number>(() => loadKlineRange());
  const setRange = useCallback((n: number) => {
    setRangeState(n);
    try {
      localStorage.setItem(KLINE_RANGE_KEY, String(n));
    } catch {
      /* ignore */
    }
  }, []);
  return { range, setRange };
}

/* ---------------- 自选股（主+镜像双存储） ---------------- */

/** 本次页面会话是否已做过「清 v1 预置」。
 *  【为什么不能只看 localStorage】登录后 syncAfterLogin 会做「本地 ∪ 云端」并集，
 *  云端那 7 只若还没删干净，会在**同一次会话里**被并回来 ⇒
 *  本会话内每次读都再清一遍（幂等，没东西可清就什么都不做）。 */
let prunedThisSession = false;
/** 本机是否还有"待清理的 v1 预置项"：历史上被灌过（ss_watch_seed=1）且还没清过（版本 < v2） */
function shouldPruneLegacy(): boolean {
  if (prunedThisSession) return true;
  try {
    return (
      localStorage.getItem(WATCH_SEED_KEY) === '1' &&
      Number(localStorage.getItem(WATCH_SEED_VER_KEY) || '0') < SEED_VERSION
    );
  } catch {
    return false;
  }
}
/** 标记"已清过"（会话级 + 落盘版本号）⇒ 以后打开不再重复清 */
function markPrunedLegacy() {
  prunedThisSession = true;
  try {
    localStorage.setItem(WATCH_SEED_VER_KEY, String(SEED_VERSION));
  } catch {
    /* ignore */
  }
}

/** 读取自选股：已有非空清单 → 直接用；清单为空 → 给空清单（**本版不再预置**）。
 *  【为什么用"清单是否为空"判定而不是"key 是否存在"】旧版本每次挂载都会把空数组写进 localStorage，
 *  只看 key 在不在会让"打开过旧版的人"永远命中 main 分支 —— 这条历史教训与预置无关，继续有效。 */
function readWatchlist(): { codes: string[] } {
  const parse = (raw: string | null): string[] | null => {
    if (!raw) return null;
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  // 科创板/北交所已从产品中移除：自选股里若存有，静默清出（不留任何提示）
  const strip = (arr: string[] | null) => (arr ? arr.filter((c) => !isRemovedBoardCode(c)) : arr);

  /* ① v1 → v2 清理：把老设备上"预置过、且用户从没碰过"的那批清掉。
   *    判据 = 该 code 不带 meta —— 用户自己加的票（add / importCodes / 荐股加自选）必写 ss_watch_meta，
   *    所以只会清真正"没人要的预置项"，**不会误删用户自己选的票**（哪怕代码相同）。
   *    ⚠️ 清出来的必须落盘（见下面的 writeWatchlist）——否则刷新后会话标记归零、seedVer 已是 v2，
   *       就再也不清了，被清的旧票会"复活"。 */
  const doPrune = shouldPruneLegacy();
  let prunedSomething = false;
  const pruneLegacy = (arr: string[] | null): string[] | null => {
    if (!doPrune || !arr || !arr.length) return arr;
    const meta = readWatchMeta();
    const legacy = new Set(LEGACY_SEEDED);
    const next = arr.filter((c) => !(legacy.has(c) && !meta[c]));
    if (next.length !== arr.length) {
      prunedSomething = true;
      // 云端也要删：否则下次「本地 ∪ 云端」并集（syncAfterLogin）又把这 7 只拉回来
      for (const c of arr) if (!next.includes(c)) void removeCloudWatch(c);
    }
    return next;
  };
  const main = pruneLegacy(strip(parse(localStorage.getItem(WATCH_KEY))));
  const bak = pruneLegacy(strip(parse(localStorage.getItem(WATCH_BAK_KEY))));
  if (doPrune) markPrunedLegacy();
  if (prunedSomething) writeWatchlist(main && main.length ? main : bak && bak.length ? bak : []);

  // ② 已有非空清单 → 直接用（顺手同步镜像/回写主 key）
  if (main && main.length) {
    try {
      localStorage.setItem(WATCH_BAK_KEY, JSON.stringify(main));
    } catch {
      /* ignore */
    }
    return { codes: main };
  }
  if (bak && bak.length) {
    try {
      localStorage.setItem(WATCH_KEY, JSON.stringify(bak));
    } catch {
      /* ignore */
    }
    return { codes: bak };
  }
  // ③ 清单为空 → 本版不再预置（DEFAULT_WATCHLIST 已置空），就给空清单。
  //    自选股是用户自己的东西，空着是对的 —— 由他自己决定加什么。
  return { codes: [] };
}

/** 写入自选股：主 key 与镜像备份双写，任一损坏均可恢复 */
function writeWatchlist(codes: string[]) {
  const raw = JSON.stringify(codes);
  try {
    localStorage.setItem(WATCH_KEY, raw);
  } catch {
    /* ignore */
  }
  try {
    localStorage.setItem(WATCH_BAK_KEY, raw);
  } catch {
    /* ignore */
  }
}

const EXPIRE_DAYS = 15; // 持有15天后未达预期自动剔除
const DAY_MS = 24 * 60 * 60 * 1000;

export function useWatchlist() {
  const [init] = useState(() => readWatchlist());
  const [codes, setCodes] = useState<string[]>(init.codes);
  useEffect(() => {
    writeWatchlist(codes);
  }, [codes]);

  /* 【云同步·进入即合并（2026-10-08 加）】
   * 打开应用时（若已登录）把云端自选股与本地做并集，写回 localStorage。
   * 只跑一次；未登录/云不可用时 syncAfterLogin 内部直接返回，不发任何请求。
   * 【为什么在 context 而不是某个页面】自选股是全应用共享状态，越早合并越好，
   *   否则用户先打开自选股页会先看到旧的本地清单。 */
  useEffect(() => {
    void (async () => {
      const { merged } = await syncAfterLogin();
      if (merged > 0) {
        // 合并结果已在 bridge 里写回 localStorage；这里重读一次让 React 状态跟上
        const next = readWatchlist().codes;
        setCodes((p) => (next.join(',') === p.join(',') ? p : next));
      }
    })();
    // 仅挂载时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 【云同步·本地变动即推回（2026-10-08 加）】
   * 自选股一变（增/删/导入/剔除）就异步推回云端，保证换设备能取回。
   * 用 debounce 合并短时间内的连续变动（如批量导入）。未登录时内部静默。 */
  useEffect(() => {
    const t = window.setTimeout(() => { void pushLocalWatchlist(); }, 800);
    return () => window.clearTimeout(t);
  }, [codes]);

  // add：写入 meta（加入时间 + 当前价 + 默认目标涨幅15%）
  const add = useCallback((c: string, price?: number, targetPct?: number) => {
    setCodes((p) => {
      if (p.includes(c)) return p;
      // 写 meta
      const meta = readWatchMeta();
      meta[c] = { addedAt: Date.now(), addedPrice: price || 0, targetPct: targetPct || 15 };
      writeWatchMeta(meta);
      return [...p, c];
    });
  }, []);

  // remove：同时清 meta；把清单删空时打「用户主动清空」标记 → 之后不再自动补预置
  const remove = useCallback((c: string) => {
    setCodes((p) => {
      const next = p.filter((x) => x !== c);
      if (next.length === 0 && p.length > 0) {
        try {
          localStorage.setItem(WATCH_CLEARED_KEY, '1');
        } catch {
          /* ignore */
        }
      }
      return next;
    });
    const meta = readWatchMeta();
    if (meta[c]) { delete meta[c]; writeWatchMeta(meta); }
    // 【2026-10-12 补】云端也要删。pushCloudWatchlist 是 upsert（只增不减），
    // 只推剩余清单的话云端那只还在 ⇒ 下次进页面并集又把它拉回来（"删了又回来"的真因）。
    void removeCloudWatch(c);
  }, []);

  const has = useCallback((c: string) => codes.includes(c), [codes]);

  // importCodes：批量加入（荐股自动加自选时用，写 meta）
  const importCodes = useCallback((list: string[], prices?: Record<string, number>) => {
    setCodes((p) => {
      const merged = [...p];
      const meta = readWatchMeta();
      for (const c of list) {
        if (!merged.includes(c)) merged.push(c);
        if (!meta[c]) {
          meta[c] = { addedAt: Date.now(), addedPrice: prices?.[c] || 0, targetPct: 15 };
        }
      }
      writeWatchMeta(meta);
      return merged;
    });
  }, []);

  /** 15天到期自动剔除：持有满15天且累计涨幅未达目标 → 从自选股移除 */
  const pruneExpired = useCallback((liveMap: Record<string, { price: number; pct: number }>) => {
    const meta = readWatchMeta();
    const now = Date.now();
    const expired: string[] = [];
    for (const c of codes) {
      const m = meta[c];
      if (!m || !m.addedPrice) continue; // 没有加入价无法判定，跳过
      const heldDays = (now - m.addedAt) / DAY_MS;
      if (heldDays < EXPIRE_DAYS) continue; // 没到15天
      const live = liveMap[c];
      if (!live || !live.price) continue; // 行情没拉到，等下一轮
      const ret = (live.price / m.addedPrice - 1) * 100;
      if (ret < m.targetPct) {
        // 15天没达到预测涨幅 → 剔除
        expired.push(c);
        delete meta[c];
      }
    }
    if (expired.length) {
      writeWatchMeta(meta);
      setCodes((p) => p.filter((c) => !expired.includes(c)));
      // 【2026-10-31 补】此前 pruneExpired 直接 setCodes 过滤、绕过 remove，导致云端那只票没删，
      // 下次「本地 ∪ 云端」并集把已剔除的死票复活（被动移除留云端垃圾）。这里显式删云端堵上。
      for (const c of expired) void removeCloudWatch(c);
      console.log('[自选股自动剔除] 15天未达预期:', expired);
    }
    return expired;
  }, [codes]);

  return { codes, add, remove, has, importCodes, pruneExpired };
}

export interface AppContextValue {
  openStock: (s: StockRow) => void;
  watchlist: ReturnType<typeof useWatchlist>;
  /** 「今天该下手的几笔」——由智能荐股页计算并写入，风控页读取。
   *  【为什么放在上下文而不是各页自己算】风控算仓位必须和荐股用**同一份**候选与**同一套**价位，
   *   否则会出现"荐股页止损 9.2、风控页按 9.5 算仓位"两个数字打架（本项目铁律：一个数只有一个来源）。
   *  【放内存不放 localStorage】推荐结果本身就是当天实时算出来的，隔天必须重跑；
   *   持久化只会带来"拿昨天的名单配今天的价"这个更危险的错误。 */
  picks: PickRow[];
  setPicks: (p: PickRow[]) => void;
  /** 用户**手动**加进风控的股票清单（2026-10-01 用户要求）。
   *  【为什么要和 picks 分开】用户原话：「手动和荐股分开」。两句道理：
   *   ① 荐股名单是"它今天挑的"，手动名单是"我自己想算的"——来源不同，责任不同，混在一起
   *      用户分不清哪个是自己的意思；② 荐股名单隔天必须重跑（实时算的），手动名单是用户的
   *      固定关注（比如他自己挑的几只），隔天还要用 —— 一个该清、一个该留，生命周期不同，
   *      所以存储方式也必须不同（picks 只放内存，本清单持久化到 localStorage）。 */
  riskList: RiskListApi;
}

/** 手动风控名单的操作接口（与 useWatchlist 同形，学它的用法即可） */
export interface RiskListApi {
  /** 当前清单里的股票代码（6 位纯代码） */
  codes: string[];
  /** 加入清单（已在清单里则不动） */
  add: (code: string) => void;
  /** 移出清单 */
  remove: (code: string) => void;
  /** 是否在清单里 */
  has: (code: string) => boolean;
  /** 清空 */
  clear: () => void;
}

const RISK_LIST_KEY = 'ss_risk_list';

/** 读手动风控名单：只收 6 位纯代码（与 StockRow.code 一致）；
 *  科创板/北交所已从产品移除 → 静默清出，避免算出一个本产品不支持的票。 */
function loadRiskList(): string[] {
  try {
    const raw = localStorage.getItem(RISK_LIST_KEY);
    const v = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(v)) return [];
    return v
      .filter((c): c is string => typeof c === 'string' && /^\d{6}$/.test(c))
      .filter((c) => !isRemovedBoardCode(c));
  } catch {
    return [];
  }
}

/** 手动风控名单（持久化）。
 *  【为什么这个要持久化而 picks 不持久化】见 AppContextValue.riskList 的注释：
 *   荐股名单是当天实时算的、隔天作废；手动名单是用户自己加的，隔天还要用。 */
export function useRiskList(): RiskListApi {
  const [codes, setCodes] = useState<string[]>(() => loadRiskList());
  useEffect(() => {
    try {
      localStorage.setItem(RISK_LIST_KEY, JSON.stringify(codes));
    } catch {
      /* 隐私模式静默 */
    }
  }, [codes]);

  const add = useCallback((c: string) => {
    if (!/^\d{6}$/.test(c) || isRemovedBoardCode(c)) return; // 非法代码静默忽略，不进清单
    setCodes((p) => (p.includes(c) ? p : [...p, c]));
  }, []);

  const remove = useCallback((c: string) => {
    setCodes((p) => p.filter((x) => x !== c));
  }, []);

  const has = useCallback((c: string) => codes.includes(c), [codes]);
  const clear = useCallback(() => setCodes([]), []);

  return { codes, add, remove, has, clear };
}

/** 荐股页交接给风控页的一行（只放风控真正要用的字段，不放 StockRow 全量） */
export interface PickRow {
  code: string;
  name: string;
  /** 参考买入价（荐股页的进场参考价；不是现价——回踩低吸要按回踩位下单） */
  price: number;
  /** 止损价（荐股页算出的，可能来自支撑位，不一定等于买入价 × (1−8%)） */
  stopLoss: number;
  /** 打分排序用，界面按高分在前展示 */
  score: number;
  /** 信号标签，界面显示"因为什么被选中" */
  tag: string;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppContext provider');
  return ctx;
}

export function AppProvider({
  children,
  value
}: {
  children: ReactNode;
  value: AppContextValue;
}) {
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
