/**
 * 引擎权威荐股（后端 signal_run）—— 2026-10-26 巡检 C-3「两套荐股引擎并存」
 *
 * 【问题原样】页面上那份「AI 荐股」是**浏览器里现算的**（`lib/recommend.ts`），
 *   而 Python 引擎每天收盘也在算一份（`src/quant/signals` → `signal_run` / `signal_row`）。
 *   两份都叫"荐股"，参数却不同：
 *     · 候选范围：前端 = 展示池（stockList.ts）｜ 引擎 = 权威池（daily ∩ research）
 *       两边只数都读池注册表，不在此写死：旧文案写「4,936 ｜ 257」，
 *       257 是 2026-10-26 当时的权威池只数，早就漂了（要今天的数看 usePoolRegistry）。
 *     · 参数：前端 topN=5 / 持有 5 日 ｜ 引擎 top_n=10 / 持有 10 日
 *     · 取价时点：前端盘中实时 ｜ 引擎 T 收盘
 *   ⇒ 结果**不可能一样**，但界面上只出现过前端那一份，用户自然以为那就是引擎结论。
 *
 * 【本 hook 的职责】把引擎那一份取回来，交给页面并排摆 + 标注差异。
 *   它**不参与**任何计算，也不进策略管线（E13 数据隔离：引擎数据只用于展示/对账）。
 *
 * 【拿不到就明说】null = 引擎没跑 / db 打不开 / 线上没带数据。
 *   这时页面必须显示"引擎本期无结论"，而不是拿前端那份冒充。
 */
import { useEffect, useState } from 'react';
import { nameOf } from './stockList';

export type AuthorityPick = {
  rank: number | null;
  code: string;
  name: string | null;
  close: number | null;
  pctChg: number | null;
  score: number | null;
  signalType: string | null;
  tradable: boolean;
  untradableReason: string | null;
  reason: string | null;
};

export type AuthorityPicks = {
  ok: true;
  asOf: string;
  runId: string;
  createdAt: string | null;
  signalVersion: string | null;
  universeSize: number | null;
  rowCount: number | null;
  universeFilter: string | null;
  param: { top_n: number | null; hold_days: number | null };
  tradableCount: number;
  picks: AuthorityPick[];
  /** 【2026-11-06 拍板 / 11-09 口径修正】冰点期停荐：引擎在**全市场**上涨占比 < 30%（冰点期线）时**不出票**。
   *  ⇒ 这时 `picks` 为空（不是"有票但不显示"），`stopNote` 带停荐依据。
   *  ⚠️ 判据与引擎侧同一句（run 的 note 含「冰点期停荐」）⇒ 本地（直读库）与线上（快照）一致。 */
  stopRecommended?: boolean;
  stopNote?: string | null;
};

/** 模块级缓存：一次会话取一次（引擎一天才跑一次，进页面就重打没意义）。 */
let cached: AuthorityPicks | null = null;
let inflight: Promise<AuthorityPicks | null> | null = null;

async function load(): Promise<AuthorityPicks | null> {
  if (cached) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await fetch('/api/pick/authority');
      if (!r.ok) return null;
      const j = (await r.json()) as AuthorityPicks | { ok: false };
      if (!j || (j as { ok?: boolean }).ok !== true) return null;
      const ok = j as AuthorityPicks;
      if (!Array.isArray(ok.picks) || !ok.asOf) return null;
      /* 【2026-11-05】名称回退：引擎 run 落库的 `signal_row.name` 可能是空的
       *   （K 线采集 `fetch_sina_history(..., name="")` 不带名称，name 靠"碰巧"从某些路径带进来
       *    ⇒ 逐票不一致；实抓今天名单 300769 就是空名，页面显示成纯代码）。
       *   ⇒ 空名时用**展示池名称表**（stockList.ts，`display` 池；非全 A、非权威名称表，
       *     引擎认的是 src/quant/data/stock_names.json）回退；
       *     表里也查不到 ⇒ 保持空（调用方兜底成代码），**不编名字**。
       *   ⚠️ 纯展示层修复，不改任何研究数据（signal_row.name 仍按原样落库）。
       */
      cached = {
        ...ok,
        picks: ok.picks.map((p) =>
          p.name && p.name.trim() ? p : { ...p, name: nameOf(p.code) }
        ),
      };
      return cached;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** 读到引擎权威名单；null = 没有（调用方按"引擎本期无结论"处理）。 */
export function useAuthorityPicks(): AuthorityPicks | null {
  const [data, setData] = useState<AuthorityPicks | null>(cached);
  useEffect(() => {
    let alive = true;
    void load().then((j) => {
      if (alive && j) setData(j);
    });
    return () => {
      alive = false;
    };
  }, []);
  return data;
}

/** 两边名单的重合情况（给"同一入口两个答案"一个可见的数）。 */
export function overlapOf(
  frontCodes: readonly string[],
  auth: AuthorityPicks | null
): { both: string[]; onlyFront: string[]; onlyAuth: string[] } | null {
  if (!auth) return null;
  const f = new Set(frontCodes);
  const a = new Set(auth.picks.map((p) => p.code));
  const both: string[] = [];
  const onlyFront: string[] = [];
  const onlyAuth: string[] = [];
  for (const c of f) (a.has(c) ? both : onlyFront).push(c);
  for (const c of a) if (!f.has(c)) onlyAuth.push(c);
  return { both, onlyFront, onlyAuth };
}
