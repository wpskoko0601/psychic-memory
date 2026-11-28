/**
 * 历史荐股记录（近 30 天）—— 每天一组，冰点日也留痕
 *
 * 【为什么要这一块】荐股页每天出票，但「昨天荐的今天表现如何」此前无处回看：
 *   本页已有的「实盘对账」走的是**中期口径**（次日开盘买 → 持 5 个交易日收盘卖 → 扣成本 → 比大盘），
 *   回答的是"这批票一周后赚了没"；而用户最先想知道的是**第二天涨没涨**。
 *   ⇒ 本块只做一件事：把每天出的票按天列出来，每票带一个「次日涨跌」。纯展示。
 *
 * 【数据从哪来 · 零新数据源】
 *   · 记录 = localStorage 的荐股记录（`ss_recommend_logs`，与对账 / 逐笔台账**同一份**，
 *     不另存一套 —— 两套荐股记录必然分叉，这是本项目的老账）。
 *   · 次日涨跌 = 页面已经拉好的日K（对账那块用的同一个 `barsMap`，不复权）。
 *
 * 【为什么"当日收盘"要事后从K线取，而不是荐股时落库记下来】
 *   荐股发生在**盘中**，那一刻当天根本没收盘 —— 那一刻只能记到盘中价。
 *   用它当基准算"次日涨跌"，数字会跟着"几点跑的"漂移（同一批票早跑晚跑两个数）。
 *   K线里的当日收盘是唯一的官方值 ⇒ 一律事后取。
 *
 * 【冰点日为什么也要留一条】不出票 ≠ 那天没跑。
 *   没有空记录，回看列表里这一天就凭空消失，用户分不清「空仓躲过一跌」和「程序没运行」。
 *
 * ⚠️ 只读 + 纯展示：不排序、不筛选、不给建议；拿不到的价一律留空，不摆占位符。
 *
 * 【2026-10-26 用户反馈「历史荐股记录多次重复」—— 根因是分组粒度错了】
 *   记录是**按批次**存的：每跑一次荐股就 `[log, ...loads]` 追加一条（recLogStore / useRecommendRun）。
 *   而"一天"里可能有多个批次 —— 点两次「重新推荐」、定时任务跑完又手动补跑一次 —— 于是按批次
 *   分组就会出现同一个日期重复 N 组、同一只票重复 N 行。看起来像数据坏了，其实是同一天的不同批次。
 *   ⇒ 改为**按自然日合并**：一天的多个批次并成一组，同一只票只留**当天最新一次**的进场价与标签。
 *
 * 【同批改的紧凑化】原先「一天一块 + 每票一行」：30 天 × 每天 5 只 ≈ 150 行，把推荐页压得很长，
 *   而这块只是回看用、不是主信息。现改为**一天一行**：日期 + 只数 + 票名与次日涨跌内联换行排列；
 *   当日收盘价/代码/标签收进 `title`（鼠标悬停可见），默认只展开最近 7 个交易日。
 */
import { useMemo, useState } from 'react';
import type { KlineBar } from '../../types';
import { ymdOf } from '../../lib/recSettle';

/** 回看窗口（自然日）。存储层另有硬上限（paramLock 的 LOG_MAX），此处只管"看多久"。 */
export const HISTORY_DAYS = 30;

/** 组件只依赖记录里这几个字段（结构兼容 RecommendTab 的 RecLog / recSettle 的 SettleLog） */
export interface HistItem {
  code: string;
  name: string;
  price: number;
  tag: string;
}
export interface HistLog {
  id: string;
  time: number;
  items: HistItem[];
}

export type HistRowState = 'ok' | 'pending' | 'nodata';

export interface HistRow {
  code: string;
  name: string;
  tag: string;
  /** 荐股当日收盘（取自日K；取不到为 NaN） */
  dayClose: number;
  /** 荐股当日涨跌 %（前一交易日收盘 → 荐股日收盘）【2026-11-03 密度补列】 */
  dayPct: number;
  /** 下一个交易日 */
  nextDate: string;
  /** 次日收盘价【2026-11-03 密度补列】 */
  nextClose: number;
  /** 次日涨跌 %（当日收盘 → 次日收盘，不复权、未扣费用） */
  nextPct: number;
  /** ok=已算出 / pending=次日还没收盘 / nodata=行情暂缺 */
  state: HistRowState;
}

export interface HistDay {
  day: string;
  time: number;
  /** 当天一条都没出（冰点未出票） */
  empty: boolean;
  rows: HistRow[];
  /** 当天并入了几个批次（>1 说明当天重跑过 —— 以前这正是"同一日期重复出现"的来源） */
  batches: number;
}

/** 悬停提示：把为了紧凑而收起来的字段（代码 / 标签 / 当日收盘 / 次日日期）放这里，不丢信息。 */
function tipOf(r: HistRow): string {
  const parts = [r.code];
  if (r.tag) parts.push(r.tag);
  if (Number.isFinite(r.dayClose)) parts.push('当日收盘 ' + r.dayClose.toFixed(2));
  if (r.state === 'ok') parts.push('次日 ' + r.nextDate + ' 收盘');
  else if (r.state === 'pending') parts.push('次日还未收盘');
  else parts.push('行情暂缺（当日K线取不到）');
  return parts.join(' · ');
}

/** 单票的次日涨跌（唯一口径；判据与对账同源：一律在日K里按日期对齐，不用"当前价"凑） */
function rowOf(it: HistItem, recDay: string, bars: KlineBar[] | undefined): HistRow {
  const base: HistRow = {
    code: it.code,
    name: it.name,
    tag: it.tag,
    dayClose: NaN,
    dayPct: NaN,
    nextDate: '',
    nextClose: NaN,
    nextPct: NaN,
    state: 'nodata'
  };
  if (!bars || bars.length === 0) return base;
  const i = bars.findIndex((b) => b.date === recDay);
  if (i < 0) return base; // 当日那根K线不在（数据缺失）→ 整项留空
  const c0 = bars[i].close;
  if (!Number.isFinite(c0) || c0 <= 0) return base;
  const pb = i > 0 ? bars[i - 1] : undefined;
  const dayPct = pb && Number.isFinite(pb.close) && pb.close > 0 ? (c0 / pb.close - 1) * 100 : NaN;
  const nb = bars[i + 1];
  if (!nb) return { ...base, dayClose: c0, dayPct, state: 'pending' }; // 荐股当天就是最新一根 → 次日还没收盘
  const c1 = nb.close;
  if (!Number.isFinite(c1) || c1 <= 0) return { ...base, dayClose: c0, dayPct, state: 'pending' };
  return {
    ...base,
    dayClose: c0,
    dayPct,
    nextDate: nb.date,
    nextClose: c1,
    nextPct: (c1 / c0 - 1) * 100,
    state: 'ok'
  };
}

/** 按**自然日**归并（倒序，只留窗口内）。纯函数 —— 自测与断言直接调它，不依赖渲染。
 *
 *  ⚠️ 这里的分组单位是「天」，不是「批次」。记录本身按批次存，一天可以有多个批次；
 *     按批次分组就会出现同一日期重复 N 组、同一只票重复 N 行（2026-10-26 用户报的那个现象）。
 */
export function buildHistoryDays(
  logs: HistLog[],
  barsMap: Map<string, KlineBar[]>,
  nowTs: number,
  days = HISTORY_DAYS
): HistDay[] {
  const cutoff = ymdOf(nowTs - days * 86400 * 1000);

  /* ① 先按天归并成一个桶：day → 该日所有批次里的 (批次时间, 单票) */
  const buckets = new Map<
    string,
    { time: number; batches: number; items: { t: number; it: HistItem }[] }
  >();
  for (const l of logs) {
    const day = ymdOf(l.time);
    if (!day || day < cutoff) continue; // 窗口外的旧记录不展示（存储上限另由 paramLock 的 LOG_MAX 兜底）
    let b = buckets.get(day);
    if (!b) {
      b = { time: l.time, batches: 0, items: [] };
      buckets.set(day, b);
    }
    b.batches += 1;
    if (l.time > b.time) b.time = l.time; // 展示用"当天最后一次跑"的时刻
    for (const it of l.items) b.items.push({ t: l.time, it });
  }

  /* ② 桶内按批次时间新→旧，同一只票只留**最新一次**（重跑若改了进场价/标签，以最后一次为准）。
   *    组内顺序就是「当天最后一批的原顺序」+ 老批次里独有的票 —— 最后一批才是那天最终的名单，
   *    按代码/名称排序反而会把当天的推荐顺序（本身就是有含义的）打乱。 */
  const out: HistDay[] = [];
  for (const [day, b] of buckets) {
    b.items.sort((x, y) => y.t - x.t);
    const seen = new Set<string>();
    const rows: HistRow[] = [];
    for (const { it } of b.items) {
      if (seen.has(it.code)) continue;
      seen.add(it.code);
      rows.push(rowOf(it, day, barsMap.get(it.code)));
    }
    out.push({ day, time: b.time, empty: rows.length === 0, rows, batches: b.batches });
  }

  /* ③ 日期倒序：最新的一天在最上面 */
  return out.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

export function RecHistory({
  logs,
  barsMap,
  nowTs,
  days = HISTORY_DAYS
}: {
  logs: HistLog[];
  barsMap: Map<string, KlineBar[]>;
  /** 便于自测注入固定"今天"；不传用当前时间 */
  nowTs?: number;
  days?: number;
}) {
  const dayList = useMemo(
    () => buildHistoryDays(logs, barsMap, nowTs ?? Date.now(), days),
    [logs, barsMap, nowTs, days]
  );
  /* 展开状态：默认收起（只 7 天）。放在 useMemo 之后、早返回之前 —— hooks 不能有条件。 */
  const [openAll, setOpenAll] = useState(false);
  if (dayList.length === 0) return null; // 一条记录都没有时不留空壳
  /* 默认只展开最近 7 个交易日：这块是回看用的、不是主信息，30 天全铺开会把推荐页压得很长。 */
  const COLLAPSED = 7;
  const shown = openAll ? dayList : dayList.slice(0, COLLAPSED);
  const mergedDays = dayList.filter((d) => d.batches > 1).length;

  return (
    <div className="panel" style={{ marginTop: 12, padding: '10px 14px' }}>
      <div className="verify-title">历史荐股记录（近 {days} 天 · 每天一行）</div>
      <div className="verify-body">
        {mergedDays > 0 && (
          <div className="verify-note" style={{ marginTop: 0 }}>
            其中 {mergedDays} 天当天跑过多批，已并成一组，同票只记最新一次。
          </div>
        )}
        {shown.map((d) => (
          <div
            key={d.day}
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'baseline',
              flexWrap: 'wrap',
              fontSize: 12,
              lineHeight: 1.7,
              padding: '2px 0',
              borderTop: '1px dashed var(--line)'
            }}
          >
            <b
              style={{ flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' }}
              title={d.batches > 1 ? d.day + '：当天共 ' + d.batches + ' 批，已合并去重' : d.day}
            >
              {d.day.slice(5)}
            </b>
            {d.empty ? (
              <span style={{ color: 'var(--text-dim)' }}>冰点未出票</span>
            ) : (
              <>
                <span style={{ color: 'var(--text-dim)', flex: '0 0 auto' }}>{d.rows.length} 只</span>
                {d.rows.map((r) => (
                  <span
                    key={r.code}
                    style={{ display: 'inline-flex', gap: 3, alignItems: 'baseline' }}
                    title={tipOf(r)}
                  >
                    <span className="td-name">{r.name}</span>
                    {r.state === 'ok' ? (
                      <b className={r.nextPct >= 0 ? 'up' : 'down'}>
                        {r.nextPct >= 0 ? '+' : ''}
                        {r.nextPct.toFixed(2)}%
                      </b>
                    ) : (
                      <span style={{ color: 'var(--text-dim)' }}>
                        {r.state === 'pending' ? '待收盘' : '缺'}
                      </span>
                    )}
                  </span>
                ))}
              </>
            )}
          </div>
        ))}
        {dayList.length > COLLAPSED && (
          <button
            className="btn btn-sm"
            style={{ marginTop: 8 }}
            onClick={() => setOpenAll((v) => !v)}
          >
            {openAll ? '收起' : '展开近 ' + dayList.length + ' 个交易日'}
          </button>
        )}
      </div>
    </div>
  );
}
