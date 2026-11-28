/* 全市场行情表：列定义/偏好/筛选/排序取值/滚动参数 —— 自 StockTable 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为：列宽、默认档、localStorage 键、滚动口径注释逐字保留。 */
import type { StockRow } from '../../types';
import type { ExtraCell } from '../../lib/marketExtra';

/** 可排序字段。后四个是决策列：量比（行情自带）/ 主力净额 / 60日 / 估值分位（来自引擎快照） */
export type SortKey =
  | 'code'
  | 'price'
  | 'pct'
  | 'chg'
  | 'volume'
  | 'amount'
  | 'turnover'
  | 'amplitude'
  | 'pe'
  | 'pb'
  | 'totalMv'
  | 'volumeRatio'
  | 'inflow'
  | 'chg60d'
  | 'pePct';

/** 列键（≠ 排序键：一列可以不对应任何排序，如「名称」「自选」） */
export type ColKey =
  | 'code'
  | 'name'
  | 'price'
  | 'pct'
  | 'chg'
  | 'open'
  | 'high'
  | 'low'
  | 'volume'
  | 'amount'
  | 'turnover'
  | 'amplitude'
  | 'pe'
  | 'pb'
  | 'totalMv'
  | 'industry'
  | 'star'
  | 'volumeRatio'
  | 'inflow'
  | 'valuation'
  | 'chg60d';

export interface ColDef {
  key: ColKey;
  label: string;
  /** 可点排序的字段（没有就不响应点击） */
  sort?: SortKey;
  /** 固定列宽（px）。`table-layout:fixed` 下由 <col> 决定，最后可见列不设宽、吸收剩余 */
  w?: number;
  /** 左对齐（代码 / 名称） */
  left?: boolean;
  /** 表头悬停：写清这列是什么口径、哪个字段 —— 用户点不到「出处」就等于没有出处 */
  tip?: string;
  /** 决策列（带子上默认档要有的四列） */
  decision?: boolean;
}

/* 【列宽与总宽（写死的理由）】
 *   旧版是 auto layout：行业名长的票把行业列撑到 250px，数字列被挤成 52px，1280 笔记本横向滚动。
 *   ⇒ 改 `table-layout:fixed` + 显式 <col> 宽：列宽与内容长度解耦，才谈得上「数字列 ≥64px」。
 *   ⇒ 数字列一律 ≥66px（M4 判据是 ≥64，留 2px 余量给 border-collapse 的半点误差）。 */
export const COLS: ColDef[] = [
  { key: 'code', label: '代码', sort: 'code', w: 56, left: true, tip: '6 位代码' },
  { key: 'name', label: '名称', w: 84, left: true, tip: '证券简称' },
  { key: 'price', label: '现价', sort: 'price', w: 70, tip: '腾讯 qt 最新价' },
  { key: 'pct', label: '涨跌幅', sort: 'pct', w: 76, tip: '腾讯 qt f32（%）' },
  { key: 'chg', label: '涨跌额', sort: 'chg', w: 72, tip: '腾讯 qt f31（元）' },
  { key: 'open', label: '今开', w: 66, tip: '今日开盘价' },
  { key: 'high', label: '最高', w: 66, tip: '今日最高价' },
  { key: 'low', label: '最低', w: 66, tip: '今日最低价' },
  { key: 'volume', label: '成交量', sort: 'volume', w: 80, tip: '手' },
  { key: 'amount', label: '成交额', sort: 'amount', w: 84, tip: '元（腾讯 qt f37 万元换算）' },
  { key: 'volumeRatio', label: '量比', sort: 'volumeRatio', w: 68, decision: true, tip: '量比 = 当日每分钟均量 ÷ 过去 5 日每分钟均量 · 腾讯 qt f49 · >1 红标（放量）' },
  { key: 'inflow', label: '主力净额', sort: 'inflow', w: 92, decision: true, tip: '主力净流入净额 · 东财 clist f62 · 引擎盘后落盘（表头右侧标快照日）' },
  { key: 'valuation', label: 'PE·5年分位', sort: 'pePct', w: 120, decision: true, tip: 'PE(TTM) 与近 5 年分位 · 东财 datacenter RPT_VALUEANALYSIS_DET · 只取 PE>0 的交易日' },
  { key: 'chg60d', label: '60日涨跌', sort: 'chg60d', w: 76, decision: true, tip: '近 60 个交易日涨跌幅 · 东财 clist f24' },
  { key: 'turnover', label: '换手率', sort: 'turnover', w: 68, tip: '腾讯 qt f38（%）' },
  { key: 'amplitude', label: '振幅', sort: 'amplitude', w: 68, tip: '腾讯 qt f43（%）' },
  { key: 'pe', label: '市盈率', sort: 'pe', w: 66, tip: '市盈率（动态）· 腾讯 qt f39' },
  { key: 'pb', label: '市净率', sort: 'pb', w: 66, tip: '市净率 · 腾讯 qt f46' },
  { key: 'totalMv', label: '总市值', sort: 'totalMv', w: 80, tip: '元（腾讯 qt f45 亿换算）' },
  { key: 'industry', label: '行业', w: 90, left: true, tip: '证监会行业大类（内置静态映射，覆盖 92.8%）；列宽 90px，全文见悬停' },
  { key: 'star', label: '自选', w: 44, tip: '加入 / 移出自选' }
];

export const COLS_BY_KEY = new Map<ColKey, ColDef>(COLS.map((c) => [c.key, c]));

/** 默认档「盯盘精简 9 列」（设计基线三预设之一）：4 条决策列 + 代码/名称/涨跌幅 + 现价 + 成交额 */
export const DEFAULT_KEYS: ColKey[] = [
  'code', 'name', 'pct', 'volumeRatio', 'inflow', 'valuation', 'chg60d', 'price', 'amount'
];

/** 基本面预设（设计基线三预设之二）：估值/市值/行业为主，快照列只留 PE·5年分位 */
export const FUNDAMENTAL_KEYS: ColKey[] = [
  'code', 'name', 'price', 'pct', 'pe', 'pb', 'totalMv', 'valuation', 'industry'
];

/* 列可见性三套预设（设计基线 v1.0 §3.2：盯盘精简 / 基本面 / 全量）。
 * 「全量」= availCols 全集（运行时按快照有无收放，不在静态配置里写死）。
 * active 判据在 StockTable：盯盘精简 = isDefaultSet；基本面 = 集合相等；全量 = isFull。 */
export const PRESETS: { key: 'watch' | 'fundamental' | 'full'; label: string }[] = [
  { key: 'watch', label: '盯盘精简' },
  { key: 'fundamental', label: '基本面' },
  { key: 'full', label: '全量' }
];

/** 钉列：这几列在横向滚动时固定不动。只对**可见列的前缀连续段**生效（sticky 只能钉前缀）。 */
export const PIN_KEYS = new Set<ColKey>(['code', 'name', 'pct', 'volumeRatio']);

/** 全列档的表格最小宽度 = 各列宽之和（fixed layout 下列宽不被压缩，超宽就横向滚 —— 全列档允许滚） */
export const FULL_MIN_W = COLS.reduce((n, c) => n + (c.w || 0), 0);

export const LS_COLS = 'ss_table_cols';
export const LS_PIN = 'ss_table_pin';

/** 读列集偏好（只认已知列键；脏数据直接丢弃，不让一个坏键把表渲染成空白） */
export function readColsPref(): ColKey[] | null {
  try {
    const raw = localStorage.getItem(LS_COLS);
    if (!raw) return null;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return null;
    const keys = arr.filter((k) => COLS_BY_KEY.has(k as ColKey)) as ColKey[];
    return keys.length >= 3 ? keys : null;
  } catch {
    return null;
  }
}

export function readPinPref(): boolean {
  try {
    return localStorage.getItem(LS_PIN) !== '0';   // 默认开
  } catch {
    return true;
  }
}

export const PAGE_SIZE = 50;

/* ---------- 自动滚动（2026-10-10 用户：「让全市场的数据也是滚动着的」）----------
 *
 * 口径与 `MarketOverview.tsx` 的热门榜轮动**完全一致**，不重新发明：
 * 一屏固定 N 行，每 3.2 秒自动向上滚一行，滚过池尾时无缝接回池首。
 *
 * 【⚠️ 池子必须 > 一屏，否则「滚」没有意义】
 *   ⚠️⚠️ **不能用大于 PAGE_SIZE 的死数当池子上限**（首版写了 60）：
 *   `rows` 已经被 `slice(0, PAGE_SIZE=50)` 截断 ⇒ `min(50, 60) = 50`
 *   ⇒ 那个「60」永远取不到，是**看起来合理实际无效**的数。
 *   ⇒ 改成池子就是整页；判定只看「池子是否 > 一屏」。
 *
 * 【⚠️⚠️ 「一屏几行」由**视口实测**决定，不写死常数】
 *   首版写死 `ROLL_VIEW = 15` ⇒ 大屏上表格只占中间一小块、下面一片空白，
 *   用户要的是「**一版排满**」。
 *   ⇒ 现在由 `useLayoutEffect` 量「容器上沿 → 视口底」的距离，
 *     减去分页栏，再**向下取整到整数行**。
 *   ⚠️ 必须取整：否则容器高度不是行高整数倍 ⇒ 每滚一次露半行、接缝错位。
 *
 * 【⚠️⚠️⚠️ 2026-10-11 三个毛病与修法（用户：「滚动不了一行就有问题，对不齐，速度还是有点慢」）】
 *
 *   毛病① **滚不了一行 / 位置错乱 —— 行数是异步量出来的，量的时候用的又是「上一帧的容器位置」**
 *     旧写法把行数存进 state（`setViewRows(n)`），而 `n` 里的 `rect.top` 是**没有限高时**量的：
 *       首帧表格自然展开到 50 行 ⇒ `rect.top` 偏小 ⇒ `avail` 偏大 ⇒ 算出偏大的行数。
 *       限高生效后表格变矮、`rect.top` 变大，但**没有任何依赖项让它重算**
 *       ⇒ 稳态下 `maxHeight` 比「容器上沿到视口底」实际能放的行数**多 1~2 行**
 *       ⇒ 表底盖住分页栏，且滚过池尾归零时视觉位置不是整数行 ⇒ 看起来"对不齐"。
 *     ⇒ **修法：行数完全不进 state**。在 `useLayoutEffect` 里量到行高后，
 *       直接算 `avail`、直接 `el.style.maxHeight = ...` 写进 DOM —— **当帧生效，无异步错位**。
 *       量的那一刻 `el` 尚未被限高（写 style 在量之后），所以 `rect.top` 是真实上沿。
 *
 *   毛病② **对不齐 —— 算行数用重试法，而不是除以一个拍出来的常数**
 *     旧写法 `avail = innerHeight - rect.top - 34(分页栏) - 12(余量)`，`34/12` 是手拍常数；
 *       且 `avail - borderY` 除以 `useH` 向下取整 ⇒ 「能用几行」永远**少算或错算**。
 *     ⇒ **修法：二分法**（循环最多 ~20 次，每次读一次 `offsetHeight`，代价可忽略）：
 *       求出「行高 × k + 边框 恰好不超过可用高度」的最大 k。不用任何手拍常数，
 *       直接拿 `容器上沿 + 高度 + 分页栏实测高度 ≤ 视口底` 当判据。
 *
 *   毛病③ **速度慢 —— 间隔没跟着池子大小走**
 *     热门榜池子 30 行、间隔 3200ms ⇒ 一圈 96 秒（可接受）；
 *     全市场池子 50 行、也用 3200ms ⇒ 一圈 **160 秒**，同样间隔却慢近一倍，这才是"慢"的来源。
 *     ⇒ **修法：间隔按池子行数算**，一圈固定在约 100 秒（见 `rollMsFor`）。
 *       池子越大间隔越小，各页观感一致。
 */
export const ROLL_DEFAULT_ROW_H = 28;   // 未实测到行高前的占位（与 MarketOverview 一致）
export const ROLL_CYCLE_MS = 100000;    // 目标「转一圈」时长：池子多大都是约 100 秒
export const ROLL_MS_MIN = 1200;        // 间隔下限：再快人眼跟不上（也避免动画未完成就叠下一次）
export const ROLL_MS_MAX = 2600;        // 间隔上限：再慢就明显"卡住了"
/** 间隔 = 一圈时长 ÷ 池子行数，夹在 [MIN, MAX] 内。
 *  50 行 ⇒ 2000ms（一圈 100 秒）；30 行 ⇒ 2600ms；15 行 ⇒ 2600ms。 */
export function rollMsFor(pool: number): number {
  const n = Math.max(1, pool);
  return Math.max(ROLL_MS_MIN, Math.min(ROLL_MS_MAX, Math.round(ROLL_CYCLE_MS / n)));
}

export type MarketFilter = 'all' | 'sh' | 'sz' | 'gem';

export const FILTERS: { key: MarketFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'sh', label: '沪市' },
  { key: 'sz', label: '深市' },
  { key: 'gem', label: '创业板' }
];

export function matchFilter(s: StockRow, f: MarketFilter): boolean {
  switch (f) {
    case 'all':
      return true;
    case 'sh':
      return s.market === 'SH';
    case 'sz':
      return s.market === 'SZ' && !/^(300|301|302)/.test(s.code);
    case 'gem':
      return /^(300|301|302)/.test(s.code);
  }
}

/** 一行的排序取值：普通字段走 StockRow，四个决策字段各取各的源（缺数回 NaN，由排序统一踢到最后） */
export function sortValOf(r: StockRow, key: SortKey, x: ExtraCell | undefined): number | string {
  switch (key) {
    case 'code':
      return r.code;
    case 'inflow':
      return x?.inflow ?? NaN;
    case 'chg60d':
      return x?.chg60d ?? NaN;
    case 'pePct':
      return x?.pePct ?? NaN;
    default:
      return r[key as keyof StockRow] as number;
  }
}

