// 引擎（D:\量化系统\data\quant_data.db）数据适配层 —— 三系统合并 P5a（任务卡104）
//
// ═══════════════════════════════════════════════════════════════════════
// 【本文件的职责与边界（红线 E13 / E15）】
// · **只读**适配层：从引擎数据库 / 接口取「展示与对账」所需数据
//   （日K / 股池 / 因子表 / regime 参数 / 信号名单）。
// · **绝不做**：① 写回引擎 db（E15 跨仓零回写）；② 把引擎数据喂进荐股策略管线、
//   打分、排序、下单（E13 数据隔离：引擎数据只读，不参与排序/打分/下单）。
// · 本文件函数**只被构造验证与后续卡的切流逻辑调用**；
//   现有新浪 / 腾讯实时线（P0 定的 tick 分层内存流）原样保留，一行未动。
//
// 【特性开关 ss_data_source（任务卡104 C1：默认已切 caiyuan）】
// · 默认 'caiyuan' ⇒ 日K / regime / 信号名单等**可切流消费点**走引擎源；
//   实时行情（tick 分层内存流：腾讯/新浪 quote、分时）**维持原样，不经本文件**。
// · 回落：显式填 'legacy' 即整条回退旧链路（切流预案 §五 回滚步骤）；
//   任何读不到 / 异常 / 超时 / 缺口 → 消费点自动退回 legacy 并打降级标记（不抛到界面）。
// · 切流计划与回落触发条件见 reports/P5a-切流准备-预案.md。
//
// 【数据经 server/proxy.mjs 转发】
// 浏览器不能直接读本地 db，所有读取走同源 /api/caiyuan/xxx（proxy 用 node:sqlite 直读引擎 db）。
// ═══════════════════════════════════════════════════════════════════════

export type DataSource = 'legacy' | 'caiyuan';

/** 特性开关键（与现有 ss_* 偏好同族，UI 偏好层，不进引擎真源） */
export const SS_DATA_SOURCE = 'ss_data_source';

/**
 * 当前数据源开关。默认 'caiyuan'（任务卡104 C1 切流后的默认值）。
 * 任何读取失败都回落 legacy，绝不因适配层异常改变线上行为。
 */
export function currentDataSource(): DataSource {
  try {
    const v = localStorage.getItem(SS_DATA_SOURCE);
    return v === 'legacy' ? 'legacy' : 'caiyuan';
  } catch {
    return 'caiyuan';
  }
}

/** 是否启用引擎源（默认 true，任务卡104 C1 切流后） */
export function usingCaiyuan(): boolean {
  return currentDataSource() === 'caiyuan';
}

/* ────────────────────────────────────────────────────────────────── *
 * 【任务卡104 C1 · 切流降级标记（运行时可见，配合切流预案 §四 回落条件）】
 * 每一次「本该走引擎却退回 legacy」都在这里记一笔，界面/探针可读；
 * 只记不抛：降级本身不改变用户看到的结果（用旧链路的数据顶上）。
 * ────────────────────────────────────────────────────────────────── */
export type DegradeReason = 'http' | 'timeout' | 'empty' | 'gap' | 'parse' | 'disabled';
import { errMsg } from '../utils/errMsg';

export interface DegradeMark {
  reason: DegradeReason;
  detail: string;
  at: number;
}

let lastDegrade: DegradeMark | null = null;
let degradeCount = 0;
let serverAbsentUntil = 0;

function markDegrade(reason: DegradeReason, detail: string): void {
  lastDegrade = { reason, detail, at: Date.now() };
  degradeCount += 1;
  try {
    console.warn('[caiyuan] 降级回 legacy：' + reason + ' —— ' + detail);
  } catch {
    /* 控制台不可用就算了，不影响数据 */
  }
}

/** 最近一次降级信息（null = 切流期内从未降级） */
export function lastDegradeMark(): DegradeMark | null {
  return lastDegrade;
}

/** 本会话累计降级次数（观察窗 <观察一个交易日> 里应为 0） */
export function degradeTotal(): number {
  return degradeCount;
}

/** 观察窗判定用：清空计数（探针每次开跑前调一次） */
export function resetDegradeMarks(): void {
  lastDegrade = null;
  degradeCount = 0;
  serverAbsentUntil = 0;
}

/* ────────────────────────────────────────────────────────────────── *
 * 【卡B P5b · amount 降级口径 · 运行时标记】
 * 配套 CaiyuanKlineBar.amount 字段注释。下列标记为**运行时可见**的事实，
 * 消费方（对账脚本 / 展示组件 / 切流逻辑）读取 amount 前必须先查，不得静默当真值。
 * ────────────────────────────────────────────────────────────────── */
/** amount 是降级字段：非价格真值，不参与核心对账 / 排序 / 打分。 */
export const CAIYUAN_AMOUNT_DEGRADED = true;
/** amount 仅在下列聚合口径（样本规模）下与腾讯口径精确对齐；其余 1–2% 偏差。 */
export const CAIYUAN_AMOUNT_EXACT_BUCKETS = [30, 210] as const;
/** 指定聚合口径（如 30 / 210）下 amount 是否精确对齐 */
export function caiyuanAmountExactAt(bucket: number): boolean {
  return (CAIYUAN_AMOUNT_EXACT_BUCKETS as readonly number[]).includes(bucket);
}

/** 同源请求引擎适配接口（由 server/proxy.mjs 转发引擎 db） */
async function caiyuanFetch<T>(path: string, timeoutMs = 8000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch('/api/caiyuan/' + path, {
      headers: { Accept: 'application/json' },
      signal: ctrl.signal
    });
    if (r.headers.get('X-Caiyuan-State') === 'absent') {
      serverAbsentUntil = Date.now() + 5 * 60 * 1000;
    }
    if (!r.ok) {
      markDegrade('http', path + ' http ' + r.status);
      throw new Error('caiyuan ' + path + ' http ' + r.status);
    }
    return (await r.json()) as T;
  } catch (e) {
    // abort（超时）与网络错误分开记，便于观察窗里区分「引擎慢」还是「代理挂了」
    if (!lastDegrade || lastDegrade.detail !== path + ' http ' + errMsg(e)) {
      markDegrade((e instanceof Error && e.name === 'AbortError') ? 'timeout' : 'parse',
        path + ' ' + errMsg(e).slice(0, 120));
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 日K（引擎 signal_quote，不复权）
 * 口径对齐：终端 legacy 事后对账用 fetchKline(adjust='none')（见 api.ts 注释），
 * 引擎 signal_quote 同样不复权 ⇒ 同一 (code,date) 的真实收盘价应逐值一致。
 * ------------------------------------------------------------------ */
export interface CaiyuanKlineBar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  /**
   * ⚠️【卡B P5b · amount 降级口径标注】
   * 引擎 `signal_quote.amount` 与终端 legacy 事后对账口径**不逐值对齐**：
   *   - 仅在 **30 / 210** 两个聚合口径下精确对齐（偏差 < 50 元）；
   *   - 其余逐笔 amount 存在 **1–2%** 偏差（最大约 9.78e7 元，见对账归因段落）。
   * 归因为引擎侧派生口径（local-cache 派生，可能与腾讯官方成交额存在复权/计费/取整差异）。
   * ⇒ 消费方**不得静默把 amount 当真值**：不用于排序 / 打分 / 精确对账；
   *   只能作量级参考，且展示成交额须统一采用引擎口径，不与腾讯混比。
   *   运行时标记见下方 `CAIYUAN_AMOUNT_DEGRADED` / `CAIYUAN_AMOUNT_EXACT_BUCKETS`。
   */
  amount: number;
}

/** 取一批股票的日K，按 code 分组；days 取最近 N 个交易日。
 *
 * 【任务卡104 C1 · 切流消费点】按 code 尽力取：引擎缺某只 → 该只留空由上层回落 legacy 补，
 * 不算整批降级；整批请求失败才记降级。 */
export async function fetchCaiyuanDailyK(
  codes: string[],
  days = 60,
  timeoutMs = 8000
): Promise<Record<string, CaiyuanKlineBar[]>> {
  const q = 'daily-k?codes=' + encodeURIComponent(codes.join(',')) + '&days=' + days;
  return caiyuanFetch<Record<string, CaiyuanKlineBar[]>>(q, timeoutMs);
}

/* ------------------------------------------------------------------ *
 * 股池（引擎信号系统覆盖的 universe）
 * 引擎没有独立的全市场股池表；其「覆盖集合」= 被信号系统跑过的 code 去重。
 * 与终端内置 stockList.ts（全市场）做子集关系对读见 recon 脚本。
 * ------------------------------------------------------------------ */
export interface CaiyuanPool {
  count: number;
  codes: string[];
  asOf: string; // 最近一个交易日期
}

export async function fetchCaiyuanPool(): Promise<CaiyuanPool> {
  return caiyuanFetch<CaiyuanPool>('pool');
}

/* ------------------------------------------------------------------ *
 * 因子表（引擎 signal_factor_value）
 * ------------------------------------------------------------------ */
export interface CaiyuanFactor {
  factor: string;
  label: string;
}

export interface CaiyuanFactorTable {
  factors: CaiyuanFactor[];
  rows: number;
}

export async function fetchCaiyuanFactorTable(): Promise<CaiyuanFactorTable> {
  return caiyuanFetch<CaiyuanFactorTable>('factors');
}

/* ------------------------------------------------------------------ *
 * regime 参数（引擎 regime_budget.json —— REGIME_MAP 的逐字镜像真源）
 * 注：该文件是终端 regimeConfig.ts 的只读镜像（source 字段已注明出处），
 *    P4 W3 已证与内置值全等；本卡「接通」= 建立读取链路 + 对读验证全等。
 * ------------------------------------------------------------------ */
export async function fetchCaiyuanRegime(): Promise<unknown> {
  return caiyuanFetch<unknown>('regime');
}

/* ------------------------------------------------------------------ *
 * 信号名单（引擎 signal_meta + factor 清单）
 * ------------------------------------------------------------------ */
export interface CaiyuanSignalList {
  meta: Record<string, string>;
  factors: CaiyuanFactor[];
}

export async function fetchCaiyuanSignalList(): Promise<CaiyuanSignalList> {
  return caiyuanFetch<CaiyuanSignalList>('signals');
}

/* ══════════════════════════════════════════════════════════════════ *
 * 【任务卡104 C1 · 日K 切流统一入口 fetchDailyKSwitch】
 * 页面里拉日K的地方一律改走这里：
 *   ① 开关 = caiyuan：先问引擎（同源 /api/caiyuan/daily-k），取到的根数够用就用；
 *   ② 任何情况下拿不到 / 根数不足 / 请求异常 → 退回 legacy（fallback 参数传入 api.ts 的取数函数），
 *      并留下降级标记（lastDegradeMark / degradeTotal）。
 * 这样「切流」与「回落」是同一条代码路径，预案 §四 的回落触发条件天然成立，
 * 且 legacy 永远在手上 —— 线上断粮不会发生（最坏退化成旧链路）。
 * 红线 E13/E15 不变：引擎数据只用于展示与对账，不进打分 / 排序 / 下单。
 * ══════════════════════════════════════════════════════════════════ */
export interface DailyKSwitchResult {
  bars: unknown[];
  source: 'caiyuan' | 'legacy';
  /** 降级原因（source==='legacy' 且本可走引擎时才有值） */
  reason?: DegradeReason;
}

/**
 * 【2026-11-16 · 「数据暂缺」根因修复】K 线「够用」的判定 = **日期覆盖**，不是根数。
 *
 * 旧判定只看 `arr.length >= minBars`（OvRecTrack 则是 `barsMap.has(c)`）——
 * 引擎快照对池外票会停更（实测 603618/002309/000811 的 signal_quote 止于 2026-11-02，
 * 60 根旧 K 照样骗过 ≥30 判定）⇒ `rowOf` 按 `date === recDay` 精确匹配找不到那根
 * ⇒ 整行「数据暂缺」，而腾讯兜底被「有数据就跳过」挡在门外。
 *
 * 判据只有一条：**bars 里必须含 `needThrough`（荐股日/要看的那一天）那根**。
 * 「次日那根」不作要求 —— 荐股日是最后一根时 rowOf 出 `pending`（待次日收盘），
 * 这是合法状态（B.9：收盘前「—」正常），不是数据不够。
 */
export function barsCoverThrough(
  bars: ReadonlyArray<{ date: string }> | undefined,
  needThrough: string
): boolean {
  return !!bars && bars.some((b) => b.date === needThrough);
}

/**
 * @param code    股票代码（裸 6 位）
 * @param fallback legacy 取数函数（通常是 api.ts 的 fetchKline 包装）
 * @param opts    minBars：判定「够用」的最少根数；codesInCaiyuan：指数/特殊代码不走引擎；
 *                needThrough：必须覆盖到的日期（荐股日）——结算/对账场景必传，
 *                否则旧快照会骗过根数判定产出「数据暂缺」
 */
export async function fetchDailyKSwitch<T extends { date: string }>(
  code: string,
  fallback: () => Promise<T[]>,
  opts?: { minBars?: number; codesInCaiyuan?: boolean; needThrough?: string }
): Promise<DailyKSwitchResult & { bars: T[] }> {
  const minBars = opts?.minBars ?? 30;
  const canUse = usingCaiyuan() && opts?.codesInCaiyuan !== false && Date.now() >= serverAbsentUntil;
  if (canUse) {
    try {
      const map = await fetchCaiyuanDailyK([code], 250);
      const arr = (map?.[code] || []) as unknown as T[];
      const covered = !opts?.needThrough || barsCoverThrough(arr, opts.needThrough);
      if (arr.length >= minBars && covered) return { bars: arr, source: 'caiyuan' };
      if (Date.now() >= serverAbsentUntil) {
        markDegrade('gap', code + ' 引擎只有 ' + arr.length + ' 根（需 ≥' + minBars
          + (opts?.needThrough ? ' 且含 ' + opts.needThrough : '') + '）');
      }
    } catch (e) {
      // caiyuanFetch 已记过 http/timeout/parse，这里只兜住不抛
      if (!lastDegrade) markDegrade('parse', code + ' ' + errMsg(e).slice(0, 80));
    }
  }
  const bars = await fallback();
  return {
    bars,
    source: 'legacy',
    reason: canUse ? lastDegrade?.reason ?? 'empty' : 'disabled'
  };
}
