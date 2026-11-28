/**
 * 池注册表（池口径的唯一权威）—— 2026-10-26 巡检 C-1 / #2
 *
 * 【为什么不许各自数一遍】
 *   系统里同时讲着四个"池"：展示池（前端静态表 stockList.ts）/ 全 A（market_total.json）/
 *   研究样本（有复权历史 adj_factor）/ 权威池（引擎当日真的吃到的 daily ∩ research）。
 *   四个口径都成立，但以前页面只知道自己那张静态表 —— 于是「股票池 X 只」永远只有
 *   一个数，"分母是谁"说不清，覆盖率也就永远算不准。
 *   ⚠️ 本段**不写只数**：旧文案在这里写死了四个数（还声称"这四个数都对"），
 *     结果全 A 那个已过期不采信、研究样本那个少了位数、权威池那个停在旧日期 ——
 *     一个喊着"不自算、不硬编码"的 hook 自己硬编码了四个数。要数就读下面取回的注册表。
 *   ⇒ 本 hook 把**引擎侧算好的那份**（`src/quant/data/pool_registry.py` → `data/pool_registry.json`）
 *     取过来展示。页面要报池规模就引用它，不自算、不硬编码。
 *
 * 【拿不到就明说】
 *   线上 / 没跑过 build / 服务端不可达 → 返回 null，调用方**保持原文案**。
 *   绝不编一个数字顶上：假装知道比不知道更坏。
 */
import { useEffect, useState } from 'react';

export type PoolRow = {
  pool_id: string;
  role: string;
  title: string;
  size: number | null;
  as_of?: string | null;
  is_decision_input?: number;
  is_authority?: number;
  note?: string;
};

export type PoolRegistry = {
  version: string;
  generatedAt: string | null;
  signalDay: string | null;
  pools: PoolRow[];
  summary: Record<string, number | null>;
};

/** 模块级缓存：整个会话只取一次（池一天才变一次，不必每次进页面都打一遍）。 */
let cached: PoolRegistry | null = null;
let inflight: Promise<PoolRegistry | null> | null = null;

async function load(): Promise<PoolRegistry | null> {
  if (cached) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await fetch('/api/pool/registry');
      if (!r.ok) return null;
      const j = (await r.json()) as PoolRegistry & { absent?: boolean };
      if (!j || j.absent || !Array.isArray(j.pools) || j.pools.length === 0) return null;
      cached = j;
      return j;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** 读池注册表。null = 拿不到（调用方按"没有这份证据"处理，不要编数）。 */
export function usePoolRegistry(): PoolRegistry | null {
  const [reg, setReg] = useState<PoolRegistry | null>(cached);
  useEffect(() => {
    let alive = true;
    void load().then((j) => {
      if (alive && j) setReg(j);
    });
    return () => {
      alive = false;
    };
  }, []);
  return reg;
}

/** 取某个池的只数；拿不到返回 null。 */
export function poolSize(reg: PoolRegistry | null, id: string): number | null {
  if (!reg) return null;
  const row = (reg.pools || []).find((p) => p.pool_id === id);
  return row && typeof row.size === 'number' ? row.size : null;
}
