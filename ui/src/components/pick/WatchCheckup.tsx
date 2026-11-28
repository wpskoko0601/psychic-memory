// 自选股一键体检：把自选池每只票的「现在能不能买」结论拉成一列，不用一只只点开看。
// 结论唯一真源 = entryBannerOf（与荐股卡片/详情页共用，绝不在本组件另写一套判断）。
import { useState } from 'react';
import type { StockRow } from '../../types';
import { fetchKline } from '../../data/api';
import { computeTech } from '../../utils/indicators';
import { decideEntry, entryBannerOf, type EntryBanner, type EntryPlan } from '../../lib/recommend';
import { fmtPct, fmtPrice, trendClass, fmtSmart } from '../../utils/format';
import { useApp } from '../../context';

interface CheckRow {
  code: string;
  name: string;
  price: number;
  pct: number;
  banner: EntryBanner | null; // null = 数据不足（K线拉不到/不足60根）
  entryRef: number;
  mode: EntryPlan['mode'] | null;
}

const CLS_ORDER: Record<string, number> = { go: 0, wait: 1, hold: 2 };

/** 价位行的词必须与详情页 entryStepsOf 一致：直接买档叫「买入价」，等回踩档叫「回踩买点」。
 *  两页同一个价用两个词，就是"文字不严谨"。 */
function refLabelOf(mode: EntryPlan['mode'] | null): string {
  if (mode === 'direct') return '买入价';
  if (mode === 'pullback') return '回踩买点';
  return '计划买点';
}

/* ⚠️ 2026-10-10：原先这里的 `hhmmss()` 只返回时分，
   已删 —— 用户要求时间戳带年月日，改用 `fmtSmart`（见 utils/format）。 */

export function WatchCheckup({ rows, onOpen }: { rows: StockRow[]; onOpen: (s: StockRow) => void }) {
  const { watchlist } = useApp();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [results, setResults] = useState<CheckRow[] | null>(null);
  const [lastRun, setLastRun] = useState<Date | null>(null);
  const [note, setNote] = useState('');

  /** fresh=true：绕过 K 线 5 分钟缓存，真的重新拉一遍网。
   *
   *  【2026-09-30 用户实抓：点「重新体检」没有任何反应】两个原因叠在一起：
   *   ① 缓存命中 → 重算结果与上一次逐字相同 → DOM 没有任何 diff；
   *   ② React 18 自动批处理把 running=true/false 并成一次渲染 → 连"体检中"都没画出来。
   *  所以：重新体检必须走 fresh，并且要落一条**一定会变**的时间戳，让用户看得见刚跑过。 */
  async function loadBars(code: string, fresh: boolean) {
    if (!fresh) return fetchKline(code, 'day');
    try {
      return await fetchKline(code, 'day', undefined, { fresh });
    } catch {
      // 重拉失败就退回缓存：宁可给"旧一点但算得出"的结论，
      // 也不能让一次网络抖动把原本好好的票变成"数据不足"（用户会以为重新体检把数据弄坏了）
      return fetchKline(code, 'day');
    }
  }
  async function run(fresh: boolean) {
    if (rows.length === 0 || running) return;
    const startedAt = new Date();
    setRunning(true);
    setNote('');
    setProgress({ done: 0, total: rows.length });
    // 让 React 先把"体检中 0/N"这一帧画出来，再开始跑（否则同一批次里被合并，看不见任何反馈）
    await new Promise((r) => setTimeout(r, 0));
    const out: CheckRow[] = [];
    try {
      for (let i = 0; i < rows.length; i++) {
        const s = rows[i];
        // 重新体检是逐只真打网，串行之间留一点间隔，避免连续打请求触发限流
        if (fresh && i > 0) await new Promise((r) => setTimeout(r, 120));
        try {
          const bars = await loadBars(s.code, fresh);
          if (bars.length >= 60 && Number.isFinite(s.price) && s.price > 0) {
            const tech = computeTech(bars, s);
            const entry = decideEntry(s, tech, bars);
            out.push({
              code: s.code,
              name: s.name,
              price: s.price,
              pct: s.pct,
              banner: entryBannerOf(entry, s.price),
              entryRef: entry.entryRef,
              mode: entry.mode
            });
          } else {
            out.push({
              code: s.code,
              name: s.name,
              price: s.price,
              pct: s.pct,
              banner: null,
              entryRef: NaN,
              mode: null
            });
          }
        } catch {
          out.push({
            code: s.code,
            name: s.name,
            price: s.price,
            pct: s.pct,
            banner: null,
            entryRef: NaN,
            mode: null
          });
        }
        setProgress({ done: i + 1, total: rows.length });
      }
      // 排序：能买的在前（go → wait → hold），数据不足垫底
      out.sort((a, b) => {
        const ca = a.banner ? CLS_ORDER[a.banner.cls] ?? 9 : 9;
        const cb = b.banner ? CLS_ORDER[b.banner.cls] ?? 9 : 9;
        return ca - cb || b.pct - a.pct;
      });
      setResults(out);
      setLastRun(startedAt);
      setNote(fresh ? '已重新按最新行情算过' : '体检完成');
    } finally {
      // 无论中途出什么事，按钮都不能卡在"体检中"（卡住就等于点了没反应）
      setRunning(false);
    }
  }

  // 体检结果是"体检那一刻"的快照；用户点「移除」后必须立刻从这份清单里消失。
  // （2026-09-30 用户实抓：点了移除还在列表里，得出去再进来才没有 —— 根因就是没按当前自选池过滤）
  const shown = results ? results.filter((r) => rows.some((x) => x.code === r.code)) : null;
  const go = shown?.filter((r) => r.banner?.cls === 'go').length ?? 0;
  const wait = shown?.filter((r) => r.banner?.cls === 'wait').length ?? 0;
  const hold = shown?.filter((r) => r.banner?.cls === 'hold').length ?? 0;
  const nodata = shown?.filter((r) => !r.banner).length ?? 0;

  return (
    <div className="panel" style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h4 className="panel-title" style={{ margin: 0 }}>
          <span className="bar" />
          自选体检
        </h4>
        <button
          className="btn btn-sm btn-primary"
          onClick={() => run(results !== null)}
          disabled={running || rows.length === 0}
        >
          {running ? '体检中 ' + progress.done + '/' + progress.total : results ? '重新体检' : '一键体检'}
        </button>
        {shown && shown.length > 0 && (
          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            共 {shown.length} 只：能买 <b style={{ color: 'var(--up)' }}>{go}</b> · 等回踩{' '}
            <b style={{ color: 'var(--warn)' }}>{wait}</b> · 先别买{' '}
            <b style={{ color: 'var(--down)' }}>{hold}</b>
            {nodata > 0 && (
              <>
                {' '}
                · 数据不足 <b style={{ color: 'var(--text-faint)' }}>{nodata}</b>
              </>
            )}
          </span>
        )}
        {lastRun && !running && (
          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            本次体检 {fmtSmart(lastRun)}
            {note ? ' · ' + note : ''}
          </span>
        )}
        <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-faint)' }}>
          结论与买卖时机参考同一口径
        </span>
      </div>

      {running && (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-dim)' }}>
          正在重新拉取日线（{progress.done}/{progress.total}）…结果出来会自动刷新
        </div>
      )}

      {!running && results !== null && shown !== null && shown.length === 0 && (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-dim)' }}>
          体检过的自选股都已移出，点上面的按钮可以按当前自选重新体检。
        </div>
      )}

      {shown && shown.length > 0 && (
        <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
          {shown.map((r) => {
            // 价格/涨跌用实时行（每5秒在刷新），结论徽章用体检时刻的判定
            const cur = rows.find((x) => x.code === r.code);
            const price = cur && Number.isFinite(cur.price) ? cur.price : r.price;
            const pct = cur && Number.isFinite(cur.pct) ? cur.pct : r.pct;
            return (
              <div
                key={r.code}
                onClick={() => {
                  const s = rows.find((x) => x.code === r.code);
                  if (s) onOpen(s);
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  background: 'var(--panel-2)',
                  border: '1px solid var(--border)',
                  borderRadius: 7,
                  padding: '8px 10px',
                  cursor: 'pointer'
                }}
              >
                {/* 列宽全部定死（.chk-col-*，见 styles.css）：
                 *  2026-10-01 用户抓「黄框歪歪扭扭」—— 原来每列按内容自适应，
                 *  价格列宽窄不一（73.89 +5.48% vs 5.05 -5.08%），黄框起点一行一个样。 */}
                <span className="chk-col-name">{r.name}</span>
                <span className="chk-col-code">{r.code}</span>
                <span className={'chk-col-price ' + trendClass(pct)}>
                  {fmtPrice(price)} {fmtPct(pct)}
                </span>
                {r.banner ? (
                  <>
                    <span className={'chk-badge chk-col-badge entry-' + r.banner.cls}>{r.banner.label}</span>
                    {r.banner.showPrice ? (
                      <span className="chk-col-ref">
                        {refLabelOf(r.mode)} {fmtPrice(r.entryRef)}
                      </span>
                    ) : (
                      <span className="chk-col-ref" style={{ color: 'var(--text-dim)' }}>今日不出价</span>
                    )}
                  </>
                ) : (
                  <span className="chk-col-nodata">日线数据不足 60 根，给不了结论</span>
                )}
                <button
                  className="btn btn-sm btn-ghost"
                  style={{ marginLeft: 'auto' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    watchlist.remove(r.code);
                  }}
                >
                  移除
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
