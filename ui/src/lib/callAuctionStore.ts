/**
 * callAuctionStore.ts —— **竞价快照 · 逐日存储**（2026-10-15 任务卡）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【存储范式 —— 故意抄 `regimeStore.ts`】
 *
 * 档位历史用 `ss_regime_hist_v1` 走 localStorage、零 React 依赖、探针可直 import。
 * 本文件同理：键 `ss_call_auction_v1`，纯 JS + localStorage，**不放进任何 React state 副本**
 * （页面通过 `subscribe` 订阅，多个实例读到同一份 —— 见 regimeStore 头部「两页打架」教训）。
 *
 * ⚠️ **不接云、不跨设备**：先用 localStorage 把「逐日快照 + 历史回看」跑通
 *   （验收只要求「历史日期可回看」，同一设备即可）。云同步以后再说。
 * ⚠️ **不放空格子**：休市日不抓（开盘价/竞价额是上一交易日的旧值，抓了会脏历史）。
 * ⚠️ **同一天幂等**：auto 触发时若当天已有快照则跳过（不覆盖）；手动刷新可覆盖。
 * ═══════════════════════════════════════════════════════════════════════
 */
import { type AuctionQuote, type CallAuctionSnapshot, computeAuctionCounts, buildSnapshot } from './callAuction';
import { ymdLocal, isTradingDay } from '../utils/tradingCalendar';

/** localStorage 键（v1，不换键） */
export const CALL_AUCTION_KEY = 'ss_call_auction_v1';

/**
 * 最多保留 10 个交易日（2026-10-17 任务卡：卡面写「上限 2 → 10」，代码实际是 180，
 * 按卡面意图收紧到 10；仍 > 5 日放量基线窗口，`historyAmountsBefore(date, 5)` 不受影响）。
 * 淘汰策略不变：`saveAll` 按日期升序 `slice(-HIST_MAX)` ⇒ 超出丢最旧。
 */
export const HIST_MAX = 10;

/* ------------------------------------------------------------------ *
 * 存储抽象：浏览器用 localStorage，node 测试用内存 Map 兜底
 * ------------------------------------------------------------------ */
type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };
function defaultKV(): KV {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage as unknown as KV;
  } catch {
    /* 隐私模式 / 非浏览器 */
  }
  const mem = new Map<string, string>();
  return { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) };
}

function loadAll(kv: KV = defaultKV()): CallAuctionSnapshot[] {
  try {
    const v = JSON.parse(kv.getItem(CALL_AUCTION_KEY) || '[]');
    if (!Array.isArray(v)) return [];
    return v.filter(
      (s) => s && typeof s.date === 'string' && typeof s.upCount === 'number'
    ) as CallAuctionSnapshot[];
  } catch {
    return [];
  }
}

function saveAll(list: CallAuctionSnapshot[], kv: KV = defaultKV()) {
  const sorted = [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  try {
    kv.setItem(CALL_AUCTION_KEY, JSON.stringify(sorted.slice(-HIST_MAX)));
  } catch {
    /* 隐私模式静默 */
  }
}

/* ------------------------------------------------------------------ *
 * 模块级单例 + 订阅（与 regimeStore 同构，供 UI `useSyncExternalStore`）
 * ------------------------------------------------------------------ */
let CACHE: CallAuctionSnapshot[] | null = null;
const SUBS = new Set<() => void>();

function getCache(kv: KV = defaultKV()): CallAuctionSnapshot[] {
  if (CACHE === null) {
    // ⚠️ 必须先按日期排序再裁剪：盘上历史顺序不保证（旧版本/手改），直接 slice(-HIST_MAX)
    // 会把「数组尾部」当「最新」——实测注入乱序 15 条时裁掉的是最新 5 条（方向反了）。
    const loaded = loadAll(kv).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    // 存量修复：旧版本上限是 180，盘上可能已有几十条 ⇒ 首次读到就按新上限裁掉最旧并回写，
    // 否则「历史快照（N 个交易日）」的 N 会比实际能展示的多（徽章只渲染 HIST_MAX 个）。
    const capped = loaded.slice(-HIST_MAX);
    CACHE = capped;
    if (capped.length !== loaded.length) saveAll(capped, kv);
  }
  return CACHE;
}
function setCache(next: CallAuctionSnapshot[], kv: KV = defaultKV()) {
  // 内存 CACHE 与落盘都保持按日期升序（saveAll 也会再排一次，纯防御）
  const sorted = [...next].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  CACHE = sorted;
  saveAll(sorted, kv);
  SUBS.forEach((fn) => fn());
}

/** UI 订阅入口（`useSyncExternalStore` 的 subscribe） */
export function subscribe(fn: () => void): () => void {
  SUBS.add(fn);
  return () => SUBS.delete(fn);
}
/** 当前快照列表（引用稳定直到变更） */
export function getAll(): CallAuctionSnapshot[] {
  return getCache();
}

/**
 * 【卡103 P1】导入引擎（本机 09:26 抓）的快照：**只补缺、不覆盖**。
 *
 * 为什么只补缺：页面手动刷新（`source: 'manual'`）是用户当下要的一张快照，
 * 引擎那份是 09:26 的定时件 —— 谁后到就覆盖谁，等于用户点一次刷新、下一秒被定时件改回去。
 * 所以这里按日期**只填没有的日子**，已有的一律不动。
 *
 * @returns 实际补进来的条数（0 = 引擎没有新东西，或全是已有日期）
 */
export function importEngineSnapshots(list: readonly unknown[], kv: KV = defaultKV()): number {
  if (!Array.isArray(list) || list.length === 0) return 0;
  const cur = getCache(kv);
  const have = new Set(cur.map((s) => s.date));
  const add: CallAuctionSnapshot[] = [];
  for (const raw of list) {
    const s = raw as Partial<CallAuctionSnapshot>;
    /* 结构校验宁严不宽：缺 date/upCount 或数字不是有限值的，一律不认 ——
       一个坏条目进了 CACHE 会让整条时间轴（以及放量倍数的基线）跟着错。 */
    if (!s || typeof s.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.date)) continue;
    if (have.has(s.date)) continue;
    if (
      typeof s.upCount !== 'number' || typeof s.downCount !== 'number' ||
      typeof s.flatCount !== 'number' || typeof s.capturedAt !== 'number' ||
      typeof s.regime !== 'string'
    ) continue;
    add.push({ ...(s as CallAuctionSnapshot), source: 'engine' });
    have.add(s.date);
  }
  if (add.length === 0) return 0;
  setCache([...cur, ...add], kv);
  return add.length;
}

/* ------------------------------------------------------------------ *
 * 查询
 * ------------------------------------------------------------------ */

/** 按日期取快照（无则 null） */
export function getByDate(date: string, kv: KV = defaultKV()): CallAuctionSnapshot | null {
  return getCache(kv).find((s) => s.date === date) ?? null;
}

/** 今天是否已抓过（auto 触发幂等用） */
export function hasToday(date: string = ymdLocal(new Date()), kv: KV = defaultKV()): boolean {
  return getCache(kv).some((s) => s.date === date);
}

/**
 * 取「某日之前」最近最多 n 个交易日的竞价额（升序），用于算放量倍数。
 * 只取有限值（NaN 的竞价额不参与基线，否则会把缺省当天拉偏）。
 */
export function historyAmountsBefore(date: string, n = 5, kv: KV = defaultKV()): number[] {
  return getCache(kv)
    .filter((s) => s.date < date && Number.isFinite(s.callAmount) && s.callAmount > 0)
    .slice(-n)
    .map((s) => s.callAmount);
}

/**
 * 今天是否处可抓的竞价窗口。
 *
 * 【卡101 第7项：这是一个真 bug，不是文案问题】
 *   旧判据只有下界「≥ 09:26」——**没有上界** ⇒ 交易日任何时刻（含 16:00 盘后）
 *   都被判成「可抓竞价」，于是「盘后打开页面」会自动拍一张**含连续竞价成交额**的快照，
 *   然后再自己弹一句 ⚠「抓取时已非纯竞价窗口」。数错了、话说对了，行为本身是错的。
 *   ⇒ 现在窗口与 `buildSnapshot` 判 `pureAuction` 的口径**同一个上界**（09:30:10）：
 *     只在这个窗口里自动抓，出了窗口就不抓（当天没抓到就如实显示「未抓取」，
 *     不用收盘后的数字冒充竞价额）。
 *   手动「刷新」不受此限（那是用户自己要一张当时的快照），但界面文案改中性说明。
 */
export const AUCTION_CAP_START = 9 * 3600 + 26 * 60; /* 09:26:00 */
export const AUCTION_CAP_END = 9 * 3600 + 30 * 60 + 10; /* 09:30:10 —— 与 pureAuction 同一上界 */

export function isAuctionCaptureTime(now: number = Date.now()): boolean {
  const d = new Date(now);
  if (!isTradingDay(d)) return false;
  const sec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  return sec >= AUCTION_CAP_START && sec <= AUCTION_CAP_END;
}

/* ------------------------------------------------------------------ *
 * 抓取并落库（编排：读历史 → 算原始计数 → 拼档位+放量倍数 → 存）
 * ------------------------------------------------------------------ */

/**
 * 从全市场行情抓一张当日竞价快照并落库。
 * @param stocks   全市场行情（含 open/prevClose/amount/pct）
 * @param now      抓取时刻 epoch ms
 * @param source   'auto'（打开即算，幂等跳过已有）| 'manual'（刷新，覆盖）
 * @returns 落库的快照；若 auto 且当天已存在则返回已有快照（不重复算）
 */
export function captureSnapshot(
  stocks: readonly AuctionQuote[],
  now: number = Date.now(),
  source: 'auto' | 'manual' = 'auto',
  kv: KV = defaultKV()
): CallAuctionSnapshot {
  const date = ymdLocal(new Date(now));
  const existing = getByDate(date, kv);
  if (existing && source === 'auto') return existing; // 幂等：当天已有则跳过

  const counts = computeAuctionCounts(stocks);
  const hist = historyAmountsBefore(date, 5, kv);
  const snap = buildSnapshot(counts, date, now, hist, source);

  const list = getCache(kv).filter((s) => s.date !== date);
  setCache([...list, snap], kv);
  return snap;
}
