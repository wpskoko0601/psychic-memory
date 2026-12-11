/**
 * 服务器模拟账户 · 取数与整理（2026-12-11）—— 只读展示。
 *
 * 【它是什么】
 *   服务器每天收盘后（日更链 simulation 步）把买卖计划从 2026-09-30 起整段重放一遍，
 *   逐笔记账落在 simulation_* 四张表；export_online_data 步再把**最新一次**导成
 *   caiyuan-data/simulation.json，页面经 /api/caiyuan/simulation 读取。
 *
 * 【为什么要这一块】
 *   页面原来的「影子仓」只读浏览器本机台账（ss_paper_account），而本机早已不再运行荐股
 *   ⇒ 那张卡长期显示 0 笔，服务器上明明每天在记。这里把服务器那份接到页面上。
 *
 * 【口径红线】
 *   ① 不重算：收益、回撤一律由导出的逐日净值推出，不在页面另写一套成交逻辑；
 *   ② 取不到 ⇒ 返回 null，界面显示「暂无」，不拿本机台账或旧数顶替；
 *   ③ 只作对照展示，不反向影响荐股引擎（与纸上模拟账户同一条红线）。
 */
import type { KlineBar } from '../types';
import type { LinePoint } from './systemOverview';

export interface ServerSimTrade {
  trade_date: string;
  code: string;
  name: string;
  side: 'buy' | 'sell';
  shares: number;
  price: number;
  amount: number;
  fee: number;
  realized_pnl: number | null;
  reason: string;
}

export interface ServerSimDaily {
  trade_date: string;
  cash: number;
  position_value: number;
  total_value: number;
  realized_pnl: number;
  drawdown: number;
}

export interface ServerSimPosition {
  code: string;
  name: string;
  shares: number;
  cost_price: number;
  cost_value: number;
  open_date: string;
  status: 'open' | 'closed';
  close_date: string | null;
  close_price: number | null;
  realized_pnl: number | null;
}

export interface ServerSimRun {
  run_id: string;
  start_date: string;
  end_date: string;
  created_at: string;
  initial_cash: number;
  plan_count: number;
  trade_count: number;
  skipped_buy: number;
  skipped_sell: number;
  end_cash: number;
  position_value: number;
  total_value: number;
  total_pnl: number;
  total_pnl_pct: number;
  max_drawdown: number;
  note: string;
}

export interface ServerSim {
  _meta: { exportedAt: string; source: string; note?: string };
  run: ServerSimRun | null;
  daily: ServerSimDaily[];
  trades: ServerSimTrade[];
  positions: ServerSimPosition[];
}

export async function fetchServerSim(timeoutMs = 10000): Promise<ServerSim | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch('/api/caiyuan/simulation', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: ctrl.signal
    });
    if (!r.ok) return null;
    const j = (await r.json()) as Partial<ServerSim>;
    if (!j || !Array.isArray(j.daily)) return null;
    return j as ServerSim;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 逐日净值序列（1.0 = 初始资金），供总览页的影子仓卡片与曲线使用。
 * 初始资金缺失或 ≤0 ⇒ 空序列（不拿 20 万之类的常数顶替）。
 */
export function simSeriesOf(sim: ServerSim | null): LinePoint[] {
  if (!sim || !sim.run) return [];
  const cap = sim.run.initial_cash;
  if (!Number.isFinite(cap) || !(cap > 0)) return [];
  const out: LinePoint[] = [];
  for (const d of sim.daily) {
    if (Number.isFinite(d.total_value) && d.trade_date) {
      out.push({ d: d.trade_date, nav: d.total_value / cap });
    }
  }
  return out;
}

/** 模拟层自己记下的「没成交/被拒」明细（run.note 以「；」分隔的逐条说明） */
export function simNotesOf(note: string | null | undefined): string[] {
  if (!note) return [];
  return String(note)
    .split('；')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 当前持有中的只数（只认 status='open'，不拿「有持仓行」充数） */
export function simOpenCount(sim: ServerSim | null): number {
  if (!sim) return 0;
  return sim.positions.filter((p) => p.status === 'open').length;
}
