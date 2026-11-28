/**
 * 龙虎榜「游资围观」数据层（任务卡 088）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这一层是什么】只做三件事：把当日龙虎榜拉下来 → 把营业部席位翻译成游资名 →
 *   按「谁买了啥」聚合。**不产出任何结论、评级、建议、排序权重。**
 *
 * 【红线（本卡写死）】
 *   · 本模块**只许被 `HotMoneyWatchPanel.tsx` import**；
 *   · 游资信号已在 084 判死（FACTOR-REGISTRY §三十五 `insufficient`）——
 *     这里的数据**不许进 recommend / 因子 / 排序 / 结算**任何管线（audit E 组断言守着）；
 *   · 不写 localStorage、不写任何共享状态（组件内 useState 用完即弃）。
 *
 * 【K 条款照带（084 预注册 §七）】
 *   K3：`success:true && result:null` = 限频伪空 ⇒ 必须重试，**绝不当 0 行**；
 *       真·无数据是 `success:false && message='返回数据为空'`。
 *   K4：**跨表取最大计数** —— 同一键（code/日期/席位/BUY/SELL/原因）在买表、卖表各出现一次时
 *       只保留 `max(cB,cS)` 行；表内完全相同的多行是**两笔真实成交**，不许去重。
 *   K5：抓取层唯一硬判据 = `rows.length === count`；跨页重复只记录不判死（数据自带重复是属性）。
 *
 * 【为什么不落盘 / 不建快照】T+1 数据天天换，落盘就会过期；页面开的时候现取最诚实。
 *   代价：离线打不开（组件里如实显示"取不到"，不退回假数据）。
 */
import {
  HOT_MONEY_LIST,
  QUANT_SEATS,
  RETAIL_CLUSTER
} from '../data/hotMoneySeats';
/* 映射表版本号只用于页面标注（「名单是 2026-08-31 冻结版」），从数据层转出去免得组件跨层 import */
export { HOT_MONEY_MAP_VERSION, HOT_MONEY_MAP_MD5 } from '../data/hotMoneySeats';
import { isRemovedBoardCode } from '../data/api';
import { isRiskWarnName } from '../utils/flags';

/* ══════════════ 0. 抓取（K3/K5） ══════════════ */

const EM = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const TIMEOUT = 12000;

const R_BOARD = 'RPT_DAILYBILLBOARD_DETAILSNEW';
const R_BUY = 'RPT_BILLBOARD_DAILYDETAILSBUY';
const R_SELL = 'RPT_BILLBOARD_DAILYDETAILSSELL';
const COLS_SEAT = 'SECURITY_CODE,TRADE_DATE,OPERATEDEPT_NAME,EXPLANATION,BUY,SELL,NET';
const SORT_SEAT = 'sortColumns=TRADE_DATE,SECURITY_CODE,OPERATEDEPT_NAME&sortTypes=-1,-1,-1';
const PAGE = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchTextDirect(url: string): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

/** 浏览器 HTTP/HTTPS 下优先走同域 /api/q 中转（防被拦/CORS/限频），失败再回退直连；Node 或 file:// 直连 */
async function fetchText(url: string): Promise<string> {
  const canRelay = typeof location !== 'undefined' && /^https?:/.test(location.protocol);
  if (canRelay) {
    try {
      return await fetchTextDirect('/api/q?u=' + encodeURIComponent(url));
    } catch {
      return await fetchTextDirect(url);
    }
  }
  return await fetchTextDirect(url);
}

/* 【P2-3】东财 LHB 原始行：字段名大写、值直接来自 JSON —— 用结构化类型收敛 any */
type LhbRaw = Record<string, string | number | boolean | null | undefined>;
/** emPage 的 JSON 响应壳（只声明真正访问到的字段） */
interface LhbJson {
  success?: boolean;
  message?: string;
  result?: { data?: unknown; count?: number; pages?: number } | null;
}

interface EmPage {
  rows: LhbRaw[];
  count: number;
  pages: number;
  empty: boolean;
}

/**
 * 抓一页。K3：**伪空必须重试**（`result:null` 是限频，不是 0 行）。
 * 真·空：`success:false` + `返回数据为空` ⇒ 仅在首页时返回 empty（页码越界直接抛错，别把 bug 伪装成空）。
 */
async function emPage(report: string, columns: string, filter: string, page: number, size: number, sort: string): Promise<EmPage> {
  const url =
    `${EM}?reportName=${report}&columns=${encodeURIComponent(columns)}&pageNumber=${page}&pageSize=${size}` +
    `&filter=${filter}&${sort}&source=WEB&client=WEB`;
  let lastMsg = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(600 * attempt);
    let txt = '';
    try {
      txt = await fetchText(url);
    } catch (e) {
      lastMsg = String((e as Error)?.message || e);
      continue; // 网络层失败同样重试
    }
    let j: LhbJson;
    try {
      j = JSON.parse(txt) as LhbJson;
    } catch {
      lastMsg = '响应不是 JSON';
      continue;
    }
    if (j?.success === true && j?.result == null) {
      /* K3 正解：限频伪空 ⇒ 重试，绝不当 0 行 */
      lastMsg = '限频伪空（success:true / result:null）';
      continue;
    }
    if (j?.success === false) {
      const msg = String(j?.message || '');
      if (/返回数据为空|返回数据为空/.test(msg) || msg.includes('为空')) {
        if (page === 1) return { rows: [], count: 0, pages: 0, empty: true };
        throw new Error(`第 ${page} 页返回"数据为空" —— 页码越界（pages 算错），不是真的没数据`);
      }
      lastMsg = msg || 'success:false';
      continue;
    }
    const data = j?.result?.data;
    if (!Array.isArray(data)) {
      lastMsg = 'result.data 不是数组';
      continue;
    }
    return {
      rows: data as LhbRaw[],
      count: Number(j.result?.count ?? data.length),
      pages: Number(j.result?.pages ?? 1),
      empty: false
    };
  }
  throw new Error(`${report} p${page} 抓取失败：${lastMsg || '重试耗尽'}`);
}

interface TableResult {
  rows: LhbRaw[];
  count: number;
  pages: number;
  /** K5 硬判据：行数 == count */
  ok: boolean;
  dupSamePage: number;
  dupCrossPage: number;
  empty: boolean;
}

function seatKey(r: LhbRaw): string {
  return [r.SECURITY_CODE, String(r.TRADE_DATE).slice(0, 10), r.OPERATEDEPT_NAME, r.BUY, r.SELL, r.EXPLANATION].join('\u0001');
}

/**
 * 段级完整性：K5（**只认行数** `rows.length === count`）。
 * 重复键如实计数并区分「同页内重复」（数据自带的两笔真实成交）与「跨页重复」（页边界重叠的信号）。
 * ⚠️ 跨页重复**只记录不判死** —— 084 两轮证伪：席位表数据本身就可能让同一行分居两页。
 */
function judge(
  rows: LhbRaw[],
  pagesOf: number[],
  count: number,
  keyOf: (r: LhbRaw) => string
): { ok: boolean; dupSamePage: number; dupCrossPage: number; uniq: number } {
  const cnt = new Map<string, number>();
  const pgOf = new Map<string, Set<number>>();
  for (let i = 0; i < rows.length; i++) {
    const k = keyOf(rows[i]);
    cnt.set(k, (cnt.get(k) || 0) + 1);
    if (!pgOf.has(k)) pgOf.set(k, new Set());
    pgOf.get(k)!.add(pagesOf[i]);
  }
  let dupSamePage = 0;
  let dupCrossPage = 0;
  for (const [k, v] of cnt) {
    if (v <= 1) continue;
    if (pgOf.get(k)!.size > 1) dupCrossPage++;
    else dupSamePage++;
  }
  return { ok: rows.length === count, dupSamePage, dupCrossPage, uniq: cnt.size };
}

/**
 * 抓一张表在**某一天**的全部行（单日 ≤ 6 页，跨页丢行概率趋零）。
 * K5：行数 != count ⇒ 整表重抓一次；仍不等 ⇒ `ok:false`（调用方拒绝出页，不静默给半张表）。
 */
async function fetchTable(report: string, date: string, onProgress?: (msg: string) => void): Promise<TableResult> {
  const filter = `(TRADE_DATE%3D%27${date}%27)`;
  let last: TableResult = { rows: [], count: 0, pages: 0, ok: false, dupSamePage: 0, dupCrossPage: 0, empty: false };
  for (let round = 0; round < 2; round++) {
    const first = await emPage(report, COLS_SEAT, filter, 1, PAGE, SORT_SEAT);
    if (first.empty) return { rows: [], count: 0, pages: 0, ok: true, dupSamePage: 0, dupCrossPage: 0, empty: true };
    const rows = first.rows.slice();
    const pagesOf = new Array(first.rows.length).fill(1);
    for (let p = 2; p <= first.pages; p++) {
      onProgress?.(`抓取第 ${p}/${first.pages} 页`);
      await sleep(400);
      const pg = await emPage(report, COLS_SEAT, filter, p, PAGE, SORT_SEAT);
      if (pg.empty) throw new Error(`${report} 第 ${p} 页越界（pages=${first.pages}，实现有 bug）`);
      rows.push(...pg.rows);
      for (let i = 0; i < pg.rows.length; i++) pagesOf.push(p);
    }
    const j = judge(rows, pagesOf, first.count, seatKey);
    last = {
      rows,
      count: first.count,
      pages: first.pages,
      ok: j.ok,
      dupSamePage: j.dupSamePage,
      dupCrossPage: j.dupCrossPage,
      empty: false
    };
    if (j.ok) return last;
    onProgress?.(`行数对不上（${rows.length} ≠ ${first.count}），重抓一次`);
    await sleep(500);
  }
  return last;
}

/**
 * **K4 跨表合并**：同键在买/卖表各返回一次时，只保留 `max(cB,cS)` 行。
 * 表内相同多行 = 两笔真实成交（084 实证：300120 求和精确等于全榜）⇒ **不许去重**。
 */
function mergeCrossTable(buyRows: LhbRaw[], sellRows: LhbRaw[]): { rows: LhbRaw[]; crossDropped: number; intraKept: number } {
  const buckets = new Map<string, { buy: LhbRaw[]; sell: LhbRaw[] }>();
  for (const r of buyRows) {
    const k = seatKey(r);
    if (!buckets.has(k)) buckets.set(k, { buy: [], sell: [] });
    buckets.get(k)!.buy.push(r);
  }
  for (const r of sellRows) {
    const k = seatKey(r);
    if (!buckets.has(k)) buckets.set(k, { buy: [], sell: [] });
    buckets.get(k)!.sell.push(r);
  }
  const rows: LhbRaw[] = [];
  let crossDropped = 0;
  let intraKept = 0;
  for (const b of buckets.values()) {
    const keep = Math.max(b.buy.length, b.sell.length);
    const src = b.buy.length >= b.sell.length ? b.buy : b.sell;
    rows.push(...src.slice(0, keep));
    crossDropped += b.buy.length + b.sell.length - keep;
    if (keep > 1) intraKept += keep;
  }
  return { rows, crossDropped, intraKept };
}

/* ══════════════ 1. 映射匹配（与 084 建面板同一套三级规则） ══════════════ */

function norm(s: string): string {
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/股份有限公司/g, '')
    .replace(/有限责任公司/g, '')
    .replace(/有限公司/g, '');
}

const MAP = new Map<string, { kind: 'hot' | 'retail' | 'quant'; name: string }[]>();
function addSeat(branch: string, kind: 'hot' | 'retail' | 'quant', name: string) {
  const k = norm(branch);
  if (!k) return;
  if (!MAP.has(k)) MAP.set(k, []);
  MAP.get(k)!.push({ kind, name });
}
for (const x of HOT_MONEY_LIST) for (const b of x.seats) addSeat(b, 'hot', x.name);
for (const b of RETAIL_CLUSTER.seats) addSeat(b, 'retail', RETAIL_CLUSTER.name);
for (const b of QUANT_SEATS.seats) addSeat(b, 'quant', QUANT_SEATS.name);

/** 一个归一化键挂到 ≥2 个不同归属 ⇒ 冲突键（084 §0.3 实测 7 条） */
const CONFLICT_KEYS = new Set<string>();
for (const [k, arr] of MAP) {
  if (new Set(arr.map((x) => x.kind + ':' + x.name)).size > 1) CONFLICT_KEYS.add(k);
}
const MAP_KEYS = [...MAP.keys()];

export interface SeatMatch {
  kind: 'hot' | 'retail' | 'quant' | 'ambiguous' | 'unmapped';
  name: string;
  level: 0 | 1 | 2 | 3;
  reason: string;
}

/**
 * 三级匹配（命中即止）：① 归一化全等 ② 映射名被实际名包含 ③ 实际名被映射名包含。
 * 级内命中多个归属 ⇒ `ambiguous` —— **绝不按名气裁决**（084 K2 条款）。
 */
export function matchSeat(dept: string): SeatMatch {
  const d = norm(dept);
  if (!d) return { kind: 'unmapped', name: '', level: 0, reason: 'empty' };

  if (MAP.has(d)) {
    if (CONFLICT_KEYS.has(d)) return { kind: 'ambiguous', name: '', level: 1, reason: '同名席位挂多个归属' };
    const e = MAP.get(d)![0];
    return { kind: e.kind, name: e.name, level: 1, reason: '' };
  }
  const hit2 = new Set<string>();
  let conflict2 = false;
  for (const k of MAP_KEYS) {
    if (k && d.includes(k)) {
      if (CONFLICT_KEYS.has(k)) conflict2 = true;
      else for (const e of MAP.get(k)!) hit2.add(e.kind + ':' + e.name);
    }
  }
  if (conflict2) return { kind: 'ambiguous', name: '', level: 2, reason: '包含关系命中冲突席位' };
  if (hit2.size === 1) {
    const [kind, name] = [...hit2][0].split(':');
    return { kind: kind as 'hot' | 'retail' | 'quant', name, level: 2, reason: '' };
  }
  if (hit2.size > 1) return { kind: 'ambiguous', name: '', level: 2, reason: '同时命中 ' + hit2.size + ' 个归属' };

  const hit3 = new Set<string>();
  let conflict3 = false;
  for (const k of MAP_KEYS) {
    if (d && k.includes(d)) {
      if (CONFLICT_KEYS.has(k)) conflict3 = true;
      else for (const e of MAP.get(k)!) hit3.add(e.kind + ':' + e.name);
    }
  }
  if (conflict3) return { kind: 'ambiguous', name: '', level: 3, reason: '反向包含命中冲突席位' };
  if (hit3.size === 1) {
    const [kind, name] = [...hit3][0].split(':');
    return { kind: kind as 'hot' | 'retail' | 'quant', name, level: 3, reason: '' };
  }
  if (hit3.size > 1) return { kind: 'ambiguous', name: '', level: 3, reason: '名称过短，命中 ' + hit3.size + ' 个归属' };

  return { kind: 'unmapped', name: '', level: 0, reason: 'nohit' };
}

/* ══════════════ 2. 聚合结果结构 ══════════════ */

export interface WatchStock {
  code: string;
  name: string;
  net: number;
  buy: number;
  sell: number;
  reasons: string[];
}

export interface StockLine {
  code: string;
  name: string;
  net: number;
  buy: number;
  sell: number;
}

export interface ActorGroup {
  name: string;
  kind: 'hot' | 'retail' | 'quant';
  tier: string;
  level: number;
  seats: string[];
  stocks: StockLine[];
  net: number;
  buy: number;
  sell: number;
}

export interface AmbiguousRow {
  dept: string;
  reason: string;
  stocks: StockLine[];
}

export interface WatchDay {
  /** 数据日（YYYY-MM-DD） */
  date: string;
  /** 今日（本地日期） */
  today: string;
  /** 数据日 != 今日（周末/假期/尚未披露） */
  stale: boolean;
  stocks: WatchStock[];
  hot: ActorGroup[];
  special: ActorGroup[];
  ambiguous: AmbiguousRow[];
  stats: {
    boardRows: number;
    boardCodes: number;
    buyRows: number;
    buyCount: number;
    sellRows: number;
    sellCount: number;
    kept: number;
    crossDropped: number;
    intraKept: number;
    hotRows: number;
    ambRows: number;
    unmappedRows: number;
    instRows: number;
    /** 因「入口口径」剔除的上榜票（科创板/北交所/ST） */
    excluded: { board: number; star: number; risk: number };
    /** 席位表里出现但全榜没有的票（不计入展示） */
    orphanCodes: number;
    dupSamePage: number;
    dupCrossPage: number;
  };
}

function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 入口口径闸（与全站一致）：科创板/北交所/新三板 + ST/退市 —— 这两类「不能出现」 */
function boardGate(code: string, name: string): 'ok' | 'star' | 'risk' {
  if (isRemovedBoardCode(code)) return 'star';
  if (isRiskWarnName(name)) return 'risk';
  return 'ok';
}

function isInstDept(dept: string): boolean {
  return dept.includes('机构专用') || dept.includes('股通专用') || dept.includes('沪股通') || dept.includes('深股通');
}

/**
 * 取「最近一期」龙虎榜：从今天往回最多 10 天，第一天有数据的就是它。
 * 先用 `pageSize=1` 探 count（省流量），命中再抓整页。
 */
async function resolveDay(onProgress?: (msg: string) => void): Promise<{ date: string; rows: LhbRaw[]; count: number } | null> {
  const now = new Date();
  for (let back = 0; back <= 10; back++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    const ds = ymd(d);
    onProgress?.(`探测 ${ds}`);
    const probe = await emPage(R_BOARD, 'SECURITY_CODE', `(TRADE_DATE%3D%27${ds}%27)`, 1, 1, 'sortColumns=BILLBOARD_NET_AMT&sortTypes=-1');
    if (probe.empty || probe.count === 0) continue;
    const full = await emPage(R_BOARD, 'ALL', `(TRADE_DATE%3D%27${ds}%27)`, 1, 300, 'sortColumns=BILLBOARD_NET_AMT&sortTypes=-1');
    if (full.rows.length !== full.count) {
      throw new Error(`全榜行数对不上：${full.rows.length} ≠ ${full.count}（${ds}）`);
    }
    return { date: ds, rows: full.rows, count: full.count };
  }
  return null;
}

/** 主入口：抓 + 合并 + 匹配 + 聚合 */
export async function fetchWatchDay(onProgress?: (msg: string) => void): Promise<WatchDay> {
  const hit = await resolveDay(onProgress);
  if (!hit) throw new Error('最近 11 天都没有龙虎榜数据（可能整段休市，或数据源异常）');
  const { date, rows: boardRows } = hit;

  onProgress?.('抓取买入席位…');
  const buy = await fetchTable(R_BUY, date, onProgress);
  await sleep(400);
  onProgress?.('抓取卖出席位…');
  const sell = await fetchTable(R_SELL, date, onProgress);
  if (!buy.ok || !sell.ok) {
    throw new Error(
      `抓取层完整性断言未过（K5）：买入 ${buy.rows.length}/${buy.count}、卖出 ${sell.rows.length}/${sell.count} —— 拒绝展示半张表`
    );
  }

  const { rows: seatRows, crossDropped, intraKept } = mergeCrossTable(buy.rows, sell.rows);

  /* ── 全榜按 code 去重（同一只票多条上榜原因，净额是同一个数，不能相加） ── */
  const stockMap = new Map<string, WatchStock>();
  const excluded = { board: 0, star: 0, risk: 0 };
  for (const b of boardRows) {
    const code = String(b.SECURITY_CODE || '');
    const name = String(b.SECURITY_NAME_ABBR || '');
    if (!code || !name) continue;
    const gate = boardGate(code, name);
    if (gate !== 'ok') {
      excluded.board++;
      if (gate === 'star') excluded.star++;
      else excluded.risk++;
      continue;
    }
    const reason = String(b.EXPLANATION || '');
    const cur = stockMap.get(code);
    if (cur) {
      if (reason && !cur.reasons.includes(reason)) cur.reasons.push(reason);
      continue;
    }
    stockMap.set(code, {
      code,
      name,
      net: Number(b.BILLBOARD_NET_AMT || 0),
      buy: Number(b.BILLBOARD_BUY_AMT || 0),
      sell: Number(b.BILLBOARD_SELL_AMT || 0),
      reasons: reason ? [reason] : []
    });
  }

  /* ── 席位行 → 归属 ── */
  const actors = new Map<string, ActorGroup>();
  const ambMap = new Map<string, AmbiguousRow>();
  let hotRows = 0;
  let ambRows = 0;
  let unmappedRows = 0;
  let instRows = 0;
  let orphanCodes = 0;
  const orphanSeen = new Set<string>();

  for (const r of seatRows) {
    const code = String(r.SECURITY_CODE || '');
    const st = stockMap.get(code);
    if (!st) {
      /* 席位表里有、全榜里没有（或被入口闸剔除）：不计入任何分组，只计数 */
      if (!orphanSeen.has(code)) {
        orphanSeen.add(code);
        orphanCodes++;
      }
      continue;
    }
    const dept = String(r.OPERATEDEPT_NAME || '');
    const buyAmt = Number(r.BUY || 0);
    const sellAmt = Number(r.SELL || 0);
    const net = buyAmt - sellAmt;
    const m = matchSeat(dept);

    if (m.kind === 'ambiguous') {
      ambRows++;
      const key = dept;
      if (!ambMap.has(key)) ambMap.set(key, { dept, reason: m.reason, stocks: [] });
      const row = ambMap.get(key)!;
      const line = row.stocks.find((s) => s.code === code);
      if (line) {
        line.net += net;
        line.buy += buyAmt;
        line.sell += sellAmt;
      } else {
        row.stocks.push({ code, name: st.name, net, buy: buyAmt, sell: sellAmt });
      }
      continue;
    }
    if (m.kind === 'unmapped') {
      if (isInstDept(dept)) instRows++;
      else unmappedRows++;
      continue;
    }

    hotRows++;
    const key = m.kind + ':' + m.name;
    if (!actors.has(key)) {
      const src = m.kind === 'hot' ? HOT_MONEY_LIST.find((x) => x.name === m.name) : null;
      actors.set(key, {
        name: m.name,
        kind: m.kind,
        tier: src?.tier || (m.kind === 'retail' ? '特殊组·散户集中营' : '特殊组·机构/量化通道'),
        level: m.level,
        seats: [],
        stocks: [],
        net: 0,
        buy: 0,
        sell: 0
      });
    }
    const g = actors.get(key)!;
    if (!g.seats.includes(dept)) g.seats.push(dept);
    g.level = Math.max(g.level, m.level);
    g.net += net;
    g.buy += buyAmt;
    g.sell += sellAmt;
    const line = g.stocks.find((s) => s.code === code);
    if (line) {
      line.net += net;
      line.buy += buyAmt;
      line.sell += sellAmt;
    } else {
      g.stocks.push({ code, name: st.name, net, buy: buyAmt, sell: sellAmt });
    }
  }

  const all = [...actors.values()].sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
  for (const g of all) g.stocks.sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
  const amb = [...ambMap.values()].sort((a, b) => Math.abs(bsum(b)) - Math.abs(bsum(a)));

  const stocks = [...stockMap.values()].sort((a, b) => b.net - a.net);

  return {
    date,
    today: ymd(new Date()),
    stale: date !== ymd(new Date()),
    stocks,
    hot: all.filter((g) => g.kind === 'hot'),
    special: all.filter((g) => g.kind !== 'hot'),
    ambiguous: amb,
    stats: {
      boardRows: boardRows.length,
      boardCodes: stocks.length + excluded.board,
      buyRows: buy.rows.length,
      buyCount: buy.count,
      sellRows: sell.rows.length,
      sellCount: sell.count,
      kept: seatRows.length,
      crossDropped,
      intraKept,
      hotRows,
      ambRows,
      unmappedRows,
      instRows,
      excluded,
      orphanCodes,
      dupSamePage: buy.dupSamePage + sell.dupSamePage,
      dupCrossPage: buy.dupCrossPage + sell.dupCrossPage
    }
  };
}

function bsum(r: AmbiguousRow): number {
  return r.stocks.reduce((a, s) => a + s.net, 0);
}

/** 「10 月 16 日」这种人话日期 */
export function cnDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  return Number(m[2]) + ' 月 ' + Number(m[3]) + ' 日';
}
