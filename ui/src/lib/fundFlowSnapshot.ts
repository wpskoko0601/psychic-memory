/**
 * 资金层快照（引擎产物）读取 —— `engine/jobs/fundflow/latest.json`
 *
 * 【为什么单独一个文件】
 *   两融 / 北向由引擎作业 `scripts/engine/jobs/fundflow.mjs` 每日抓取落盘，
 *   页面**只读不算**。页面若自己去调 `fundFlow.ts` 的 fetch：
 *     ① 会绕过 `latestCompleteMarginDate` 的完整性校验 —— 直接按「最新日期」取，
 *        可能拿到一天只入库了 45% 的残缺截面（实测 2026-10-23 只有 2017 只）；
 *     ② 一个抽屉打开就拉 8 页全市场，比读一次本地 JSON 贵两个数量级。
 *
 * 【和 marketExtra.ts / fundamentalsSnapshot.ts 是同一种东西】
 *   都是「读引擎产物，读不到就当没有」，绝不兜底成 0 —— 0 会被当真数据用。
 *
 * 【字段含义（与 engine 作业一一对应）】
 *   两融：f 融资余额 / nb 融资净买入（买-还）/ t 两融余额 / sq 融券余额
 *         c3·c5 融资余额较 3·5 日前变化 % / r 融资买入占成交额 % / p 当日涨跌 %
 *   北向：s 持股数 / m 持股市值 / rt 占流通股 % / rtD 较上期变化 pp
 *         c 持股数环比 % / g 持股市值环比 % / t 001=沪股通 003=深股通
 *
 * ⚠️ 三个「必须显示日期」的地方（不显示就会让人当成当天数据）：
 *   · 两融是 T+1 披露，`margin.date` 顶多到昨天；
 *   · 北向按月更新，`north.date` 实测滞后 3~4 周；
 *   · `north.momChg` / `rtD` **当前恒为 null** —— 接口只保留最新一期，
 *     取不到上一期，环比算不出来（见 fundFlow.ts 的实测记录）。这不是 bug。
 */
export interface MarginCell {
  /** 融资余额（元） */
  fin: number | null;
  /** 融资净买入（元，= 融资买入额 − 融资偿还额） */
  netBuy: number | null;
  /** 两融余额（元） */
  total: number | null;
  /** 融券余额（元） */
  short: number | null;
  /** 融资余额较 3 日前变化 % */
  chg3d: number | null;
  chg5d: number | null;
  /** 融资买入占成交额 % */
  buyRatio: number | null;
  /** 当日涨跌幅 % */
  pct: number | null;
}

export interface NorthCell {
  name: string;
  /** 持股数（股） */
  shares: number | null;
  /** 持股市值（元） */
  mcap: number | null;
  /** 占流通股比例 % */
  ratio: number | null;
  /** 占流通股比例较上期变化（pp）；接口不开放历史时恒为 null */
  ratioDelta: number | null;
  /** 持股数环比 %（接口自带 CHANGE_RATE） */
  chgRate: number | null;
  /** 持股市值环比 %（月度）；当前恒为 null，理由见头注 */
  momChg: number | null;
  /** 001 = 沪股通，003 = 深股通 */
  mutualType: string;
}

export interface FlowSnapshot {
  asOf: string;
  margin: {
    date: string;
    count: number;
    /** 该日是否通过截面完整性校验（false ⇒ 可能没入库完，界面要标注） */
    complete: boolean;
    rows: Map<string, MarginCell>;
  };
  north: {
    date: string;
    prevDate: string | null;
    count: number;
    /** 环比可算的只数（当前为 0，接口不开放历史） */
    chgComputable: number;
    rows: Map<string, NorthCell>;
  };
}

const URL_FLOW = 'engine/jobs/fundflow/latest.json';

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

/**
 * 带缓存的读取 —— 页面展示位用它。
 *
 * 【为什么需要缓存】个股详情抽屉每打开一次就 fetch 一次，而这份快照是
 *   全市场 2900+3500 行、约 690 KB；用户连点十只票就是 7 MB。
 *   数据一天只变一次，缓存 10 分钟足够，且下拉刷新能立刻读到新的。
 */
let cache: { at: number; p: Promise<FlowSnapshot | null> } | null = null;
const CACHE_TTL_MS = 10 * 60_000;

export function loadFlowSnapshotCached(): Promise<FlowSnapshot | null> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.p;
  const p = loadFlowSnapshot();
  cache = { at: now, p };
  /* 失败不进缓存：下次请求要能重试，而不是十分钟内一直返回 null */
  p.then((v) => { if (!v && cache && cache.p === p) cache = null; });
  return p;
}

/** 拉一次快照。读不到返回 null（file:// / 引擎没装 / 产物缺失都算「没有」）。 */
export async function loadFlowSnapshot(timeoutMs = 6000): Promise<FlowSnapshot | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(URL_FLOW + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) return null;
    const j = (await r.json()) as Record<string, unknown>;

    const mg = rec(j.margin) ?? {};
    const nb = rec(j.northbound) ?? {};

    const marginRows = new Map<string, MarginCell>();
    const mgSrc = rec(mg.rows);
    if (mgSrc) {
      for (const code of Object.keys(mgSrc)) {
        const v = rec(mgSrc[code]);
        if (!v) continue;
        marginRows.set(code, {
          fin: numOrNull(v.f),
          netBuy: numOrNull(v.nb),
          total: numOrNull(v.t),
          short: numOrNull(v.sq),
          chg3d: numOrNull(v.c3),
          chg5d: numOrNull(v.c5),
          buyRatio: numOrNull(v.r),
          pct: numOrNull(v.p)
        });
      }
    }

    const northRows = new Map<string, NorthCell>();
    const nbSrc = rec(nb.rows);
    if (nbSrc) {
      for (const code of Object.keys(nbSrc)) {
        const v = rec(nbSrc[code]);
        if (!v) continue;
        northRows.set(code, {
          name: str(v.n),
          shares: numOrNull(v.s),
          mcap: numOrNull(v.m),
          ratio: numOrNull(v.rt),
          ratioDelta: numOrNull(v.rtD),
          chgRate: numOrNull(v.c),
          momChg: numOrNull(v.g),
          mutualType: str(v.t)
        });
      }
    }

    if (marginRows.size === 0 && northRows.size === 0) return null;

    return {
      asOf: str(j.asOf),
      margin: {
        date: str(mg.date),
        count: marginRows.size,
        complete: mg.complete === true,
        rows: marginRows
      },
      north: {
        date: str(nb.date),
        prevDate: str(nb.prevDate) || null,
        count: northRows.size,
        chgComputable: Number(nb.chgComputable) || 0,
        rows: northRows
      }
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
