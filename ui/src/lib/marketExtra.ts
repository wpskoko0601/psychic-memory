/**
 * src/lib/marketExtra.ts —— 全市场主表的「决策字段」快照（量比以外三项：主力资金 / 估值分位 / 60 日涨跌）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么不在浏览器里现取】
 *   这三项都不是腾讯快照字段，只在东财：
 *   · 主力净流入 / 60 日涨跌幅：东财 clist 的 f62 / f24；
 *   · PE·PB 的 5 年分位：要先拿 5 年逐日序列（一只 445ms × 4936 只 = 36 分钟）。
 *   ⚠️ 更硬的阻塞：东财 push2 的 CDN **对带 Origin 头的请求直接断连**
 *      （2026-10-20 实测：不带 Origin 200 / 带 Origin fetch failed），
 *      即浏览器跨域根本拿不到；线上又是纯静态站、没有 /api 中转。
 *   ⇒ 由引擎盘后算一遍、落盘成静态 JSON，页面只读（与卡103 竞价快照同一套办法）。
 *
 * 【这个文件只做三件事】
 *   ① fetch 引擎产物；② 校验结构（脏数据不进表）；③ 转成按代码索引的 Map。
 *   读不到就是 null —— 表里三列显「—」，不伪造、不提示成故障（引擎缺席另有状态条）。
 *
 * 【红线】
 *   · **零重算**：分位是引擎按写死的口径算好的（见 scripts/engine/jobs/valuation.mjs 头注），
 *     这里不做任何插值、不拿当前价倒推历史估值；
 *   · **不打分不下单**：这几个字段只上表展示 + 用户手动排序，不进 any 策略管线；
 *   · **零 localStorage**：快照是只读真源，UI 偏好（列显隐/钉列）才是本地存储，两者分层。
 * ═══════════════════════════════════════════════════════════════════════
 */

/** 单只票的决策字段（null = 该字段确实取不到，页面显「—」） */
export interface ExtraCell {
  pe: number | null;
  pePct: number | null;
  pb: number | null;
  pbPct: number | null;
  /** 分位样本交易日数（PE_TTM > 0 的天数）；0 = 没算过分位 */
  n: number;
  /** 该只票分位序列的最新交易日（YYYY-MM-DD） */
  d: string;
  chg60d: number | null;
  /** 主力净流入净额（元，东财 f62；负 = 净流出） */
  inflow: number | null;
  /** 主力净占比（%，东财 f184） */
  inflowPct: number | null;
}

export interface MarketExtra {
  /** 快照日期（引擎落盘日） */
  asOf: string;
  /** 估值窗口起点（近 5 年） */
  windowFrom: string;
  rows: Map<string, ExtraCell>;
  /** 命中数 / 请求数（页面用来说明覆盖率） */
  count: number;
  requested: number;
}

/** 引擎落盘位置（scheduler 的 syncTargets 会复制到各发布目录） */
const URL_EXTRA = 'engine/jobs/valuation/latest.json';

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 拉一次快照。读不到返回 null（file:// / 引擎没装 / 产物不存在都算「没有」）。 */
export async function loadMarketExtra(timeoutMs = 6000): Promise<MarketExtra | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(URL_EXTRA + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    const src = j && typeof j === 'object' ? j.rows : null;
    if (!src || typeof src !== 'object') return null;
    const rows = new Map<string, ExtraCell>();
    for (const code of Object.keys(src)) {
      const v = src[code];
      if (!v || typeof v !== 'object') continue;
      rows.set(code, {
        pe: numOrNull(v.pe),
        pePct: numOrNull(v.pePct),
        pb: numOrNull(v.pb),
        pbPct: numOrNull(v.pbPct),
        n: Number(v.n) || 0,
        d: typeof v.d === 'string' ? v.d : '',
        chg60d: numOrNull(v.chg60d),
        inflow: numOrNull(v.inflow),
        inflowPct: numOrNull(v.inflowPct)
      });
    }
    if (rows.size === 0) return null;
    return {
      asOf: typeof j.asOf === 'string' ? j.asOf : '',
      windowFrom: typeof j?.valuation?.windowFrom === 'string' ? j.valuation.windowFrom : '',
      rows,
      count: rows.size,
      requested: Number(j.requested) || Number(j?.valuation?.count) || rows.size
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 主力净流入 → 「+2.31亿 / -8300万」（元进、亿元出；取不到给空串，调用方显「—」） */
export function fmtInflow(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  const a = Math.abs(v);
  if (a >= 1e8) return sign + (a / 1e8).toFixed(2) + '亿';
  if (a >= 1e4) return sign + Math.round(a / 1e4) + '万';
  return sign + Math.round(a);
}

/** 主力净流入方向类：正红负绿（A 股口径），0 中性 */
export function inflowClass(v: number | null): string {
  if (v === null || !Number.isFinite(v) || v === 0) return '';
  return v > 0 ? 'up' : 'down';
}
