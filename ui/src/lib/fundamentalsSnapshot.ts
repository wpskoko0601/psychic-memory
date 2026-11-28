/**
 * 财务层快照（引擎产物）读取 —— `engine/jobs/fundamentals/latest.json`
 *
 * 【为什么单独一个文件】
 *   财务数据由引擎作业 `scripts/engine/jobs/fundamentals.mjs` 每日抓取落盘，
 *   页面**只读不算**：重算一次就会跟引擎口径分叉（项目吃过这个亏，
 *   见 factorNeutralize 头注里「两处算出方向相反的结论」）。
 *
 * 【这个文件和 marketExtra.ts 是同一种东西】
 *   前者读 valuation 快照（PE/PB 分位/资金），这里读 fundamentals 快照
 *   （ROE/ROA/毛利率/净利率/负债率/营收增速/净利增速/应计/营收CAGR）。
 *   都是「读不到就当没有」，绝不兜底成 0 —— 0 会被当真数据用。
 *
 * 【字段含义（与 engine 作业一一对应）】
 *   rpt 报告期 / notice 披露日 / roe·roa·gm·nm·dr 均为百分数
 *   revYoY·profitYoY 同比（%）/ accr 应计（越大越差，sign=-1）/ revCagr 三年营收 CAGR（%）
 *   ⚠️ 页面显示「数据截至」必须用 `latestNotice`（披露日），不是 `asOf`（抓取日）
 */
export interface FinCell {
  rpt: string;
  notice: string;
  roe: number | null;
  roa: number | null;
  gm: number | null;
  nm: number | null;
  dr: number | null;
  revYoY: number | null;
  profitYoY: number | null;
  accr: number | null;
  revCagr: number | null;
}

export interface FinSnapshot {
  asOf: string;
  latestNotice: string;
  pool: number;
  covered: number;
  yoyComputable: number;
  cagrComputable: number;
  rows: Map<string, FinCell>;
}

const URL_FIN = 'engine/jobs/fundamentals/latest.json';

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 拉一次快照。读不到返回 null（file:// / 引擎没装 / 产物缺失都算「没有」）。 */
export async function loadFinSnapshot(timeoutMs = 6000): Promise<FinSnapshot | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(URL_FIN + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    const src = j && typeof j === 'object' ? j.rows : null;
    if (!src || typeof src !== 'object') return null;
    const rows = new Map<string, FinCell>();
    let cagr = 0;
    for (const code of Object.keys(src)) {
      const v = src[code] as Record<string, unknown>;
      if (!v || typeof v !== 'object') continue;
      const cell: FinCell = {
        rpt: str(v.rpt),
        notice: str(v.notice),
        roe: numOrNull(v.roe),
        roa: numOrNull(v.roa),
        gm: numOrNull(v.gm),
        nm: numOrNull(v.nm),
        dr: numOrNull(v.dr),
        revYoY: numOrNull(v.revYoY),
        profitYoY: numOrNull(v.profitYoY),
        accr: numOrNull(v.accr),
        revCagr: numOrNull(v.revCagr)
      };
      if (cell.revCagr !== null) cagr++;
      rows.set(code, cell);
    }
    if (rows.size === 0) return null;
    const meta = (j.meta ?? {}) as Record<string, unknown>;
    return {
      asOf: str(j.asOf),
      latestNotice: str(j.latestNotice),
      pool: Number(meta.pool) || rows.size,
      covered: rows.size,
      yoyComputable: Number(meta.yoyComputable) || 0,
      cagrComputable: cagr,
      rows
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
