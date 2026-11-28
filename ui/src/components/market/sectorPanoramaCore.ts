/* 板块全景：数据模型/实时轮询 hook/估值 hook/排序与格式化 —— 自 SectorPanorama 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useMemo, useState } from 'react';
import rawPanorama from '../../data/sectorPanorama.json';
import { fmtPct, fmtSign, trendClass, plainIndustry } from '../../utils/format';
import { isRiskWarnName } from '../../utils/flags';
import { beijingParts } from '../../utils/tradingCalendar';

export interface LeaderObj {
  code: string;
  name: string;
  changePct: number | null;
}

/** 估值块。字段**可为 null** —— 上游某档缺数就是真缺，不能填 0
 *  （0 会被读成"分位 0 = 最便宜"，是反向的误导）。
 *  快照与实时两条路径共用这一份形状；两条的名字由 `normSectorName` 对齐。 */
export interface ValuationBlock {
  pe: number | null; pePct: number | null;
  pb: number | null; pbPct: number | null;
  ps: number | null; psPct: number | null;
  pcf: number | null; pcfPct: number | null;
  div: number | null; divPct: number | null;
  endDate: number | string | null;
}

/** 一行行业。`valuation` 可能为 null（该行业没有估值） */
export interface RawSector {
  code: string;
  name: string;
  changePct: number | null;
  mainNetInflow: number | null;
  mainNetInflow5d: number | null;
  mainNetInflow20d: number | null;
  turnover: number | null;
  turnoverRate: number | null;
  upCount: string | null;
  leader: string | LeaderObj | null;
  valuation: ValuationBlock | null;
}

export interface PanoramaFile {
  t: string;
  src: string;
  kind: string;
  count: number;
  valuationOk: number;
  rows: RawSector[];
}

export const DATA = rawPanorama as unknown as PanoramaFile;
export const ROWS: RawSector[] = Array.isArray(DATA.rows) ? DATA.rows : [];

/* ══════════════ 实时层（2026-10-12 加） ══════════════ */

/**
 * 实时行情入口 —— **只打同域后端这一条**，不直连上游。
 *
 * 【为什么不像 `data/api.ts` 那样"直连兜底"】
 *   那里兜的是**整站核心行情**（没它就白屏），必须双保险；
 *   这里兜的是**增强**（没有它页面仍有完整静态快照可看），
 *   而多一条直连路径 = 多一份字段映射实现 = 迟早与后端分叉（本项目最怕这个）。
 *   ⇒ 单路 + 快照降级，比双路 + 两份 mapper 更稳。
 *
 * 【为什么上游地址不出现在前端】由服务端持有它，顺手做字段改名与微缓存；
 *   前端是 1.4MB 的单文件 HTML，任何常量都会随页面公开。
 */
export const SECTOR_API = '/api/sector';

/** 刷新间隔。与全站行情轮询同频（3 秒，最低实时档）—— 甲方 2026-11-03：10 秒看着像死的 */
export const LIVE_INTERVAL = 3000;

/** 实时层的一行（服务端已把上游拼音字段改名成下面这些名字，与静态快照同形状） */
export interface LiveRow {
  code: string;
  changePct: number | null;
  mainNetInflow: number | null;
  mainNetInflow5d: number | null;
  mainNetInflow20d: number | null;
  turnover: number | null;
  turnoverRate: number | null;
  upCount: string | null;
  leader: LeaderObj | null;
}

export type LiveState =
  | { kind: 'idle' } // 还没拉到过（切进本页后的头 1 秒）
  | { kind: 'live'; at: number; byCode: Map<string, LiveRow> }
  | { kind: 'down'; at: number; err: string }; // 一次都没成功过

/**
 * 拉一次实时快照。**任何异常都抛**（由调用方决定是保留旧数据还是标"不可用"）。
 * ⚠️ 空数组按失败处理 —— 上游抽风返回空壳时，绝不能让整屏变成 0 行。
 */
async function fetchSectorLive(): Promise<{ at: number; byCode: Map<string, LiveRow> }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(SECTOR_API, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = (await r.json()) as { rows?: LiveRow[] };
    const rows = Array.isArray(j?.rows) ? j.rows.filter((x) => x && x.code) : [];
    if (!rows.length) throw new Error('空响应');
    const byCode = new Map<string, LiveRow>();
    rows.forEach((x) => byCode.set(x.code, x));
    return { at: Date.now(), byCode };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 行业全景实时数据。
 *
 * ⚠️ **只在 `active` 为真时轮询** —— `App.tsx` 里所有 Tab 都是**常驻挂载**（CSS 隐藏），
 *   不加这个开关，用户待在别的 Tab 上也会每 10 秒打一次接口（白烧流量）。
 *
 * ⚠️ **标签页在后台时不拉**（`document.hidden`）—— 切走还一直轮询没有意义；
 *   切回来立刻补一次（`visibilitychange`）。
 *
 * ⚠️ **拉失败不覆盖已有数据**：网络抖一下就把整屏从"实时"降级成"不可用"，
 *   比保持上一次的实时数据更糟（用户会以为工具坏了）。只有**一次都没成功过**才标 down。
 */
export function useSectorLive(active: boolean): LiveState {
  const [st, setSt] = useState<LiveState>({ kind: 'idle' });

  useEffect(() => {
    if (!active) return;
    let stop = false;

    /**
     * ⚠️ `force` 专供**首次拉取**：不能因为 `document.hidden` 就跳过第一次。
     *   实测（2026-10-12 探针 L9 失败）：headless / 无头环境下 `document.hidden` 可能恒为 true，
     *   首拉若也被守卫拦住 ⇒ **一次都不请求 ⇒ 页面永远显示快照，且不报任何错** ——
     *   正是本页最怕的"静默退化成静态屏"。⇒ **省流量只省定时轮询，不省首屏实时性。**
     */
    const pull = async (force = false) => {
      if (!force && typeof document !== 'undefined' && document.hidden) return;
      try {
        const r = await fetchSectorLive();
        if (!stop) setSt({ kind: 'live', at: r.at, byCode: r.byCode });
      } catch (e) {
        if (stop) return;
        const msg = String((e as Error)?.message || e).slice(0, 60) || '未知错误';
        setSt((prev) => (prev.kind === 'live' ? prev : { kind: 'down', at: Date.now(), err: msg }));
      }
    };

    pull(true); // 切到本页立刻拉一次（不受 hidden 影响），不等满 10 秒
    const timer = window.setInterval(() => pull(), LIVE_INTERVAL);
    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden) pull();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => {
      stop = true;
      window.clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [active]);

  return st;
}

/* ══════════════ 估值层（2026-10-12 加：本机快照 → 服务端取数） ══════════════ */

/**
 * 估值入口 —— 与实时行情同一条纪律：**只打同域后端**，不直连上游。
 *
 * 【为什么加】此前估值由本机 `westock` CLI 拉完**打进这个单文件页面**：
 *   更新一次要重新构建 + 重新发布，而且那台电脑不开就不刷。
 *   改由服务端在 `/api/sector-valuation` 上取（上游与 /api/sector **同域、同口径**）⇒
 *   ① 电脑不开照跑；② 以后刷估值不用重新发布。
 *
 * 【为什么按「名字」匹配而不是 code】上游估值给的行业代码与实时行情**不是同一套**，
 *   只有名字对得上 ⇒ 用归一化后的名字当键（见 `normSectorName`）。
 *   对不上的行业**保留快照里的旧估值**，一条也不猜。
 */
export const VALUATION_API = '/api/sector-valuation';

export interface ValuationRow {
  code: string;
  name: string;
  valuation: ValuationBlock;
}

export type ValState =
  | { kind: 'idle' }
  | { kind: 'live'; at: number; endDate: number | null; byName: Map<string, ValuationBlock> }
  | { kind: 'down'; at: number; err: string };

/** 行业名归一化：**只去罗马数字后缀与首尾空白**（"房屋建设Ⅱ" ↔ "房屋建设" 是同一个行业）。
 *  ⚠️ 不做同义/模糊匹配 —— 把两个不同行业并成一个，比留一行"无数据"更糟。 */
export function normSectorName(s: string): string {
  return String(s || '').replace(/[ⅠⅡⅢ]/g, '').trim();
}

async function fetchSectorValuation(): Promise<{
  at: number;
  endDate: number | null;
  byName: Map<string, ValuationBlock>;
}> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(VALUATION_API, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = (await r.json()) as { endDate?: number | null; rows?: ValuationRow[] };
    const rows = Array.isArray(j?.rows) ? j.rows.filter((x) => x && x.name && x.valuation) : [];
    if (!rows.length) throw new Error('空响应');
    const byName = new Map<string, ValuationBlock>();
    rows.forEach((x) => byName.set(normSectorName(x.name), x.valuation));
    return { at: Date.now(), endDate: j.endDate ?? null, byName };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 行业估值。⚠️ **不轮询**：估值一天一变，10 秒一拉没有意义、纯烧流量；
 *   只在**切进本页时拉一次**（`active` 由 false 变 true 即触发）——
 *   用户从别的 Tab 回来会自动拿到新的。
 *
 * ⚠️ 与实时行情同一条兜底纪律：**拉失败不覆盖已有数据**；
 *   只有一次都没成功过才标 down（上层据此保留快照估值并标"快照"）。
 */
export function useSectorValuation(active: boolean): ValState {
  const [st, setSt] = useState<ValState>({ kind: 'idle' });

  useEffect(() => {
    if (!active) return;
    let stop = false;
    (async () => {
      try {
        const r = await fetchSectorValuation();
        if (!stop) setSt({ kind: 'live', at: r.at, endDate: r.endDate, byName: r.byName });
      } catch (e) {
        if (stop) return;
        const msg = String((e as Error)?.message || e).slice(0, 60) || '未知错误';
        setSt((prev) => (prev.kind === 'live' ? prev : { kind: 'down', at: Date.now(), err: msg }));
      }
    })();
    return () => {
      stop = true;
    };
  }, [active]);

  return st;
}

/** 生成时间：ISO → `2026-10-11 14:52`（固定北京时间 UTC+8，比机器时区更稳） */
export function fmtStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '（时间未知）';
  const p = (n: number) => String(n).padStart(2, '0');
  const { year, month, date, hour, minute } = beijingParts(d);
  return `${year}-${p(month)}-${p(date)} ${p(hour)}:${p(minute)}`;
}

/** 实时层的"最后刷新时刻"：时间戳 → `14:52:07`（固定北京时间 UTC+8）。⚠️ **必须精确到秒** ——
 *  实时数据的可信度全在这个时间上，只给到分钟就分不清"刚刷的还是 59 秒前的"。 */
export function fmtClock(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const p = (n: number) => String(n).padStart(2, '0');
  const { hour, minute, second } = beijingParts(d);
  return `${p(hour)}:${p(minute)}:${p(second)}`;
}

/** `20261009` → `2026-10-09`。**这是估值的"截止日"，不是生成时间** —— 两者都必须在页面上出现 */
export function fmtEndDate(v: number | string | null | undefined): string {
  const s = String(v ?? '');
  if (!/^\d{8}$/.test(s)) return '（未知）';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/** 取有估值那批行的 endDate（应当统一；不统一就并列显示，不假装一致） */
export const END_DATES = Array.from(
  new Set(
    ROWS.map((r) => (r.valuation ? fmtEndDate(r.valuation.endDate) : null)).filter((x): x is string => !!x)
  )
);

/* ══════════════ 排序 ══════════════ */

/** 排序键。⚠️ 没有"推荐"类键 —— 全是可观察的事实维度 */
export type SortKey = 'inflow' | 'inflow5d' | 'inflow20d' | 'changePct' | 'pePct' | 'pbPct' | 'divPct' | 'turnoverRate';

export const SORTS: { key: SortKey; label: string; hint: string }[] = [
  { key: 'inflow', label: '主力净流入', hint: '当日主力资金净流入（万元）' },
  { key: 'inflow5d', label: '5日净流入', hint: '近 5 日主力资金净流入合计（万元）' },
  { key: 'inflow20d', label: '20日净流入', hint: '近 20 日主力资金净流入合计（万元）' },
  { key: 'changePct', label: '当日涨跌', hint: '行业当日涨跌幅 %' },
  { key: 'pePct', label: 'PE分位', hint: '行业整体 PE 在自身历史中的分位 %（越低越便宜）' },
  { key: 'pbPct', label: 'PB分位', hint: '行业整体 PB 在自身历史中的分位 %' },
  { key: 'divPct', label: '股息率分位', hint: '行业整体股息率在自身历史中的分位 %（越高越慷慨）' },
  { key: 'turnoverRate', label: '换手率', hint: '行业当日换手率 %' }
];

/** 从一行里取排序值。⚠️ 缺值（null/NaN）返回 NaN ⇒ 永远排在最后（不是排最前当"0 分位"）。
 *  实时层接进来后这些字段真的可能是 null（上游某档缺数）⇒ 一律 `?? NaN` 归一到"缺"。 */
export function sortValue(r: RawSector, key: SortKey): number {
  switch (key) {
    case 'inflow': return r.mainNetInflow ?? NaN;
    case 'inflow5d': return r.mainNetInflow5d ?? NaN;
    case 'inflow20d': return r.mainNetInflow20d ?? NaN;
    case 'changePct': return r.changePct ?? NaN;
    case 'turnoverRate': return r.turnoverRate ?? NaN;
    case 'pePct': return r.valuation?.pePct ?? NaN;
    case 'pbPct': return r.valuation?.pbPct ?? NaN;
    case 'divPct': return r.valuation?.divPct ?? NaN;
    default: return NaN;
  }
}

/** 值是否越大越靠前。资金流/涨跌/换手：大在前；估值分位：**小在前**（便宜在前）；
 *  股息率分位：大在前（慷慨在前）。⚠️ 这是"排序方向"，不是"好坏判断"。 */
export const DESC: Record<SortKey, boolean> = {
  inflow: true, inflow5d: true, inflow20d: true,
  changePct: true, turnoverRate: true,
  pePct: false, pbPct: false,
  divPct: true
};

/* ══════════════ 估值分位配色 ══════════════ */

/**
 * 分位 → 色阶。**只表示"在历史中的位置"，不表示"该不该买"。**
 *
 * ⚠️ 阈值是展示用的粗分档（<20 低 / <50 中低 / <80 中高 / ≥80 高），
 *   不是策略参数，**没有进 paramLock**（它不影响任何回测结论）。
 *   如果哪天它被拿去当筛选条件，必须先登记再改。
 */
export function pctClass(p: number | undefined | null): 'v-low' | 'v-midlow' | 'v-midhigh' | 'v-high' {
  if (p == null || !Number.isFinite(p)) return 'v-midlow';
  if (p < 20) return 'v-low';
  if (p < 50) return 'v-midlow';
  if (p < 80) return 'v-midhigh';
  return 'v-high';
}

/** 资金流数值：万元 → 人话。百万以下显示万，以上显示亿 */
export function fmtWan(w: number | null | undefined): string {
  if (w == null || !Number.isFinite(w)) return '无数据';
  const yi = w / 1e4; // 万元 → 亿元
  const sign = w > 0 ? '+' : '';
  if (Math.abs(yi) >= 1) return sign + yi.toFixed(2) + '亿';
  /* ⚠️ 这一支必须用**万元原值 w** 换算 —— 拿亿元数 `yi` 拼「万」后缀会差 1e4 倍。
   *   2026-10-12 巡检员 C34 抓到：9686.69 万元渲染成「+1万」、-306.06 万元渲染成「-0万」，
   *   当日 124 行里 50 行走的就是这一支（四成行业的这一列全是错的）。 */
  return sign + w.toFixed(0) + '万';
}

/** 分位显示。⚠️ 缺失显示「无数据」，**绝不显示 0** —— 0 是"极便宜"，是个结论，不是缺失 */
export function fmtPctCell(p: number | undefined | null): string {
  if (p == null || !Number.isFinite(p)) return '无数据';
  return p.toFixed(1) + '%';
}

/**
 * 龙头股列的显示文本。
 *
 * ⚠️ **为什么这里要单独过一道闸**（2026-10-12 用户实问「为啥还会有 ST 股票出现」）：
 *   本页的 `leader` 是 westock 快照给的一串**字符串**（`名称(涨幅%)`），
 *   **不经过** `data/api.ts` 那道数据入口闸 —— 那道闸只挡 `market.stocks`。
 *   而「龙头」的取法是**板块内当日涨幅第一**的成分股；弱势板块里这个位置经常被
 *   ST/*ST 占着（实测：教育→\*ST开元、物流→\*ST长投、厨卫电器→\*ST帅电、房地产服务→ST明诚）。
 *   ⇒ 于是它成了全站唯一一条 ST 能露出来的缝（全市场/自选股/涨跌幅榜/荐股池都已挡干净）。
 *
 * 判据**复用** `isRiskWarnName`（与数据入口同一函数），不另写一套 ——
 *   否则「什么算风险警示股」会有两个定义，将来必分叉。
 *
 * 修法**两层都挡**（2026-10-12 补第二层）：
 *   ① 本函数所在的**渲染层** —— 挡住页面上任何来源（历史快照 + 实时接口）；
 *   ② `scripts/westock-bridge.mjs` 的**生成端** —— 落盘时就不让股名进 JSON
 *      （页面上不渲染 ≠ 数据里没有：名字原本仍留在打包后的 JS 载荷里）。
 * 只隐去**股名**，不假装没有领涨这件事 —— 仍然告诉用户「这个板块是风险警示股在领涨」。
 */
export function leaderText(leader: RawSector['leader']): string {
  /* 两种来源统一在这里消化：
   *   静态快照 → 字符串 `"果麦文化(20.01)"`；实时接口 → 对象 `{name,changePct}` */
  let name = '';
  let pctText = '';
  if (typeof leader === 'string') {
    const s = leader.trim();
    if (!s) return '无数据';
    name = s.replace(/[（(].*$/, '').trim();
    const m = /[（(]([^）)]*)[）)]/.exec(s);
    pctText = m ? m[1].trim() : '';
  } else if (leader && typeof leader === 'object') {
    name = String(leader.name || '').trim();
    pctText = leader.changePct != null && Number.isFinite(leader.changePct)
      ? leader.changePct.toFixed(2) + '%'
      : '';
  } else {
    return '无数据';
  }
  if (!name) return '无数据';
  if (isRiskWarnName(name)) return '（风险警示股领涨）';
  /* ⚠️ 统一补 `%` —— 快照给的是 `20.01`（无百分号）、实时给的是数字 20.01，
   *   两路输出必须长得一样，否则同一个字段会随数据源换样子。 */
  return pctText ? `${name}（${/[-+\d.]+$/.test(pctText) ? pctText + '%' : pctText}）` : name;
}

/* ══════════════ 组件 ══════════════ */

