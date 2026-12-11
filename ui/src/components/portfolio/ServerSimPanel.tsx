/* 服务器模拟账户面板（2026-12-11）—— 挂在「持仓」页纸上模拟账户的上方。
 *
 * 【这一块回答什么】「服务器每天记的那本模拟账，现在长什么样？比同期沪深300 强不强？」
 *   数据全部来自 /api/caiyuan/simulation（日更链 simulation 步 → export_online_data 导出），
 *   本文件不重算任何一笔成交；收益、回撤由逐日净值推出（simSeriesOf + rawStats）。
 *
 * 【与下方「纸上模拟账户」的关系】
 *   纸上模拟账户读浏览器本机台账，只有本机跑过荐股才有数；本机不再跑荐股后它长期为空。
 *   两者规则不同（服务器按买卖计划轮动；本机按 8% 止损 + 三档止盈），数值不可换算，并列展示。
 */
import { useEffect, useState } from 'react';
import { BENCH_NAME, BENCH_TX, indexReturnOf } from '../../lib/paperBenchmark';
import { rawStats } from '../../lib/systemOverview';
import { fetchServerSim, simNotesOf, simOpenCount, simSeriesOf, type ServerSim } from '../../lib/serverSim';
import { fetchKline } from '../../data/api';
import type { KlineBar } from '../../types';
import { money, pct, price, tone } from './paperAccountCore';

export function ServerSimPanel({ active }: { active?: boolean }) {
  const [sim, setSim] = useState<ServerSim | null | undefined>(undefined);
  const [idxBars, setIdxBars] = useState<KlineBar[] | null>(null);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void fetchServerSim().then((s) => {
      if (!disposed) setSim(s);
    });
    void fetchKline('000300', 'day', BENCH_TX, { adjust: 'none' })
      .then((b) => {
        if (!disposed) setIdxBars(b);
      })
      .catch(() => {
        if (!disposed) setIdxBars(null);
      });
    return () => {
      disposed = true;
    };
  }, [active]);

  if (sim === undefined) return null;
  const series = simSeriesOf(sim);
  const run = sim?.run ?? null;

  return (
    <div className="panel">
      <div className="panel-title">
        <span className="bar" />
        服务器模拟账户（每日自动记账）
        <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-faint)', fontWeight: 400 }}>模拟仓，非投资建议</span>
      </div>
      <div className="panel-desc" style={{ marginBottom: 8 }}>
        服务器每天收盘后，把买卖计划从起点开始整段重放一遍、逐笔记账。换电脑、清浏览器数据都不会丢，也不需要你打开页面才记。
      </div>
      {!run || series.length === 0 ? (
        <div className="empty">
          <div className="big">◉</div>
          暂无记录 —— 服务器还没有导出模拟账户的数据（日更完成后自动出现）。
        </div>
      ) : (
        <>
          <div className="verify-grid">
            <div className="verify-card">
              <div className="verify-title">收益与对照</div>
              <div className="verify-body">
                <div className="verify-row">
                  <span>起止日期</span>
                  <b>
                    {run.start_date} 至 {series[series.length - 1].d}
                  </b>
                </div>
                <div className="verify-row">
                  <span>初始资金</span>
                  <b>{Math.round(run.initial_cash).toLocaleString('zh-CN')} 元</b>
                </div>
                <div className="verify-row">
                  <span>当前权益</span>
                  <b>{Math.round(series[series.length - 1].nav * run.initial_cash).toLocaleString('zh-CN')} 元</b>
                </div>
                <div className="verify-row">
                  <span>累计收益</span>
                  <b className={tone(rawStats(series).totalPct ?? NaN)}>{pct(rawStats(series).totalPct ?? NaN)}</b>
                </div>
                <div className="verify-row">
                  <span>最大回撤</span>
                  <b>{'−' + ((rawStats(series).mdd || 0) * 100).toFixed(2) + '%'}</b>
                </div>
                <SimBenchRow startDate={series[0].d} asOf={series[series.length - 1].d} totalPct={rawStats(series).totalPct ?? NaN} idxBars={idxBars} />
              </div>
            </div>
            <div className="verify-card">
              <div className="verify-title">持仓与进度</div>
              <div className="verify-body">
                <div className="verify-row">
                  <span>累计成交</span>
                  <b>{run.trade_count} 笔</b>
                </div>
                <div className="verify-row">
                  <span>现持有</span>
                  <b>{simOpenCount(sim)} 只</b>
                </div>
                <div className="verify-row">
                  <span>当前仓位</span>
                  <b>
                    {Number.isFinite(run.total_value) && run.total_value > 0
                      ? ((run.position_value / run.total_value) * 100).toFixed(1) + '%'
                      : ''}
                  </b>
                </div>
                <div className="verify-row">
                  <span>数据导出时间</span>
                  <b>{(sim?._meta?.exportedAt ?? '').replace('T', ' ')}</b>
                </div>
                <div className="verify-note">
                  初始资金没有全部买成股票，账户里留着的现金也算在收益里；指数那一边是满仓买入后不动。所以仓位低的时候，这一对比对账户偏严。
                </div>
              </div>
            </div>
          </div>
          <SimNotes notes={simNotesOf(run.note)} />
          <SimTrades trades={sim?.trades ?? []} positions={sim?.positions ?? []} />
        </>
      )}
    </div>
  );
}

/** 同期沪深300 + 账户比指数（指数日线由浏览器实时取；取不到如实显示「暂无」） */
function SimBenchRow({
  startDate,
  asOf,
  totalPct,
  idxBars
}: {
  startDate: string;
  asOf: string;
  totalPct: number;
  idxBars: KlineBar[] | null;
}) {
  const b = idxBars ? indexReturnOf(idxBars, startDate, asOf) : null;
  const has = !!b && Number.isFinite(b.indexPct);
  const diff = has ? totalPct - b!.indexPct : NaN;
  return (
    <>
      <div className="verify-row">
        <span>同期{BENCH_NAME}</span>
        <b className={tone(has ? b!.indexPct : NaN)}>
          {has ? (
            <>
              {pct(b!.indexPct)}
              <em className="tv-hint" style={{ marginLeft: 6 }}>
                起算日收盘买入后一直不动
              </em>
            </>
          ) : (
            <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>{idxBars ? '暂无（截止日没有指数日线）' : '暂无（指数日线取不到）'}</span>
          )}
        </b>
      </div>
      <div className="verify-row">
        <span>账户比{BENCH_NAME}</span>
        <b className={tone(diff)}>
          {Number.isFinite(diff) ? pct(diff) + '（' + (diff >= 0 ? '跑赢' : '跑输') + '）' : '—'}
        </b>
      </div>
    </>
  );
}

/** 模拟层自己记下的「没成交 / 被拒」明细（默认折叠，不藏） */
function SimNotes({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null;
  return (
    <details className="verify-more" style={{ marginTop: 8 }}>
      <summary>有 {notes.length} 条没成交或被跳过的记录（点开看原因）</summary>
      <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.8, color: 'var(--text-dim)' }}>
        {notes.slice(0, 30).map((n, i) => (
          <div key={i}>· {n}</div>
        ))}
        {notes.length > 30 ? <div>· 其余 {notes.length - 30} 条见服务器日志</div> : null}
      </div>
    </details>
  );
}

/** 逐笔成交（最近 40 笔）+ 当前持有 */
function SimTrades({ trades, positions }: { trades: ServerSim['trades']; positions: ServerSim['positions'] }) {
  const open = positions.filter((p) => p.status === 'open');
  const shown = trades.slice(-40).reverse();
  return (
    <>
      <details className="verify-more" style={{ marginTop: 8 }}>
        <summary>现持有 {open.length} 只（点开看）</summary>
        <div style={{ overflowX: 'auto', marginTop: 6 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ color: 'var(--text-dim)', fontSize: 12 }}>
                {['股票', '建仓日', '股数', '成本价', '成本金额'].map((h) => (
                  <th key={h} style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {open.map((p) => (
                <tr key={p.code} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '6px 8px' }}>
                    <b>{p.name}</b> <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{p.code}</span>
                  </td>
                  <td style={{ padding: '6px 8px' }}>{p.open_date}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{p.shares}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{price(p.cost_price)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{Math.round(p.cost_value).toLocaleString('zh-CN')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <details className="verify-more" style={{ marginTop: 8 }}>
        <summary>逐笔成交（共 {trades.length} 笔，显示最近 {shown.length} 笔）</summary>
        <div style={{ overflowX: 'auto', marginTop: 6 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ color: 'var(--text-dim)', fontSize: 12 }}>
                {['日期', '股票', '方向', '股数', '成交价', '金额', '手续费', '已实现盈亏', '说明'].map((h) => (
                  <th key={h} style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((t, i) => (
                <tr key={t.trade_date + t.code + t.side + i} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '6px 8px' }}>{t.trade_date}</td>
                  <td style={{ padding: '6px 8px' }}>
                    <b>{t.name}</b> <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{t.code}</span>
                  </td>
                  <td style={{ padding: '6px 8px' }}>{t.side === 'buy' ? '买入' : '卖出'}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{t.shares}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{price(t.price)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{Math.round(t.amount).toLocaleString('zh-CN')}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{t.fee.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }} className={tone(t.realized_pnl ?? NaN)}>
                    {t.realized_pnl != null ? money(t.realized_pnl) : ''}
                  </td>
                  <td style={{ padding: '6px 8px', fontSize: 12, color: 'var(--text-dim)', maxWidth: 320 }} title={t.reason}>
                    {t.reason.length > 40 ? t.reason.slice(0, 40) + '…' : t.reason}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}
