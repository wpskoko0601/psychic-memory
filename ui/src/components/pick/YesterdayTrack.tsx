/**
 * YesterdayTrack.tsx —— 昨日荐股追踪屏（任务卡107 · M3）
 *
 * 【客户原话要什么】「荐股页显眼入口：昨日名单今日表现，标题带『名单昨日固定·不可修改』，
 *   数据只来自现有对账表，零新口径，如实标『观察第 N 天』」。
 *
 * 【零新口径怎么保证】
 *   · 名单记录 = `logs`（`ss_recommend_logs`，与对账 / 逐笔台账**同一份**）；
 *   · 今日表现 = `buildHistoryDays()` 的 `nextPct` —— 即本仓既有的「次日涨跌」口径
 *     （荐股当日收盘 → 下一交易日收盘，不复权、未扣费）；
 *   · 本组件**不拉数、不算价、不排序、不给建议**，一个自造公式都没有。
 *
 * 【「观察第 N 天」怎么数，如实到什么程度】
 *   N = 该名单日期在日K序列里的位置 → 最新一根收盘日之间的**交易日根数**。
 *   取不到日K ⇒ N 不显示（本仓口径：缺值留空，不摆占位符），并明说「日K未到」。
 *   当日还没收盘（只有 pending）⇒ 明说「今日未收盘」，不把盘中价当收盘价。
 *
 * ⚠️ 只读 + 纯展示：不写 localStorage、不改 logs、不影响荐股结果。
 */
import { useMemo } from 'react';
import type { KlineBar } from '../../types';
import { buildHistoryDays, type HistLog } from './RecHistory';
import { ymdOf } from '../../lib/recSettle';

/** 与历史记录同源：绿涨红跌按本仓主题（涨=--c-up 红） */
function toneOf(v: number): string {
  if (!Number.isFinite(v)) return '';
  return v > 0 ? 'up' : v < 0 ? 'down' : '';
}

export function YesterdayTrack({
  logs,
  barsMap
}: {
  logs: HistLog[];
  barsMap: Map<string, KlineBar[]>;
}) {
  const data = useMemo(() => {
    const days = buildHistoryDays(logs, barsMap, Date.now());
    const today = ymdOf(Date.now());
    /* 「昨日名单」= 今天之前最近的一条（今天已跑过也不算，卡面要的是**已固定**的那份） */
    const target = days.find((d) => d.day < today);
    if (!target) return null;

    /* 观察第 N 天：按日K根数数（同一份 barsMap，不另起口径） */
    let n = NaN;
    let lastBarDate = '';
    const anyOk = target.rows.find((r) => r.state !== 'nodata') ?? target.rows[0];
    const bars = anyOk ? barsMap.get(anyOk.code) : undefined;
    if (bars && bars.length) {
      const i = bars.findIndex((b) => b.date === target.day);
      if (i >= 0) {
        n = bars.length - 1 - i; // 名单日之后的交易日根数
        lastBarDate = bars[bars.length - 1].date;
      }
    }
    const okRows = target.rows.filter((r) => r.state === 'ok' && Number.isFinite(r.nextPct));
    const up = okRows.filter((r) => r.nextPct > 0).length;
    const down = okRows.filter((r) => r.nextPct < 0).length;
    const avg = okRows.length ? okRows.reduce((a, r) => a + r.nextPct, 0) / okRows.length : NaN;
    return { target, n, lastBarDate, okRows, up, down, avg };
  }, [logs, barsMap]);

  if (!data) return null;

  const { target, n, lastBarDate, okRows, up, down, avg } = data;

  return (
    <div className="panel" style={{ padding: '10px 14px', marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <h3 className="panel-title" style={{ margin: 0, fontSize: 13 }}>
          昨日名单 · 今日表现
        </h3>
        <span className="chip" style={{ background: 'rgba(255,255,255,.06)', fontSize: 12, padding: '2px 9px' }}>
          名单昨日固定·不可修改
        </span>
        <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
          {target.day} 出的 {target.rows.length} 只
          {Number.isFinite(n) && n > 0 ? ' · 观察第 ' + n + ' 天' : ''}
          {Number.isFinite(n) && n === 0 ? ' · 观察第 0 天（今日未收盘）' : ''}
          {!Number.isFinite(n) ? ' · 观察天数待日K到位' : ''}
        </span>
      </div>

      {target.empty ? (
        <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 6 }}>
          昨日是冰点未出票（不出票 ≠ 没运行，记录仍在）。
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
            {target.rows.map((r) => (
              <span
                key={r.code}
                style={{
                  border: '1px solid var(--line, rgba(127,127,127,.25))',
                  borderRadius: 6,
                  padding: '3px 8px',
                  fontSize: 12,
                  display: 'inline-flex',
                  gap: 6,
                  alignItems: 'baseline'
                }}
              >
                <b style={{ fontWeight: 600 }}>{r.name || r.code}</b>
                <span className={toneOf(r.nextPct)} style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {r.state === 'ok' && Number.isFinite(r.nextPct)
                    ? (r.nextPct > 0 ? '+' : '') + r.nextPct.toFixed(2) + '%'
                    : r.state === 'pending'
                      ? '今日未收盘'
                      : ''}
                </span>
              </span>
            ))}
          </div>
          <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 6, lineHeight: 1.7 }}>
            {okRows.length > 0 ? (
              <>
                已收盘 {okRows.length} 只：涨 {up} · 跌 {down} · 平均{' '}
                <b className={toneOf(avg)} style={{ fontWeight: 600 }}>
                  {(avg > 0 ? '+' : '') + avg.toFixed(2) + '%'}
                </b>
                {lastBarDate ? `（数据截至 ${lastBarDate}）` : ''}
              </>
            ) : (
              <>今日收盘价还没到 —— 盘中不编数字，收盘后再看。</>
            )}
          </div>
        </>
      )}
    </div>
  );
}
