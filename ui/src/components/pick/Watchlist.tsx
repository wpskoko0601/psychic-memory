// 自选股：localStorage 持久化 + 腾讯实时报价轮询（每5秒自动刷新，价格实时跳动）+ 列头排序 + 破位自动剔除（可恢复）
// 拆分（P2-4，2026-10-23）：状态/轮询/破位检测在 useWatchlist，配置与 supportOf 在 watchlistCore，本文件只留展示。只搬不改。
import { fmtBig, fmtPct, fmtPrice, fmtSign, trendClass, fmtSmart, plainIndustry } from '../../utils/format';
import { ANOMALY_LABEL, gapPctOf } from '../../lib/anomaly';
import { WatchCheckup } from './WatchCheckup';
import { LoadingState } from '../common/LoadingState';
import { useWatchlist } from './useWatchlist';
import { COLUMNS, type SortKey } from './watchlistCore';
import { FlashNum } from '../common/FlashNum';

export function Watchlist() {
  const {
    market, watchlist, openStock,
    updatedAt, liveErr, hint, setHint,
    removed, showRemoved, setShowRemoved,
    codes, rows, anomalyMap, anomalySummary, sortedRows,
    sortKey, sortDir, toggleSort,
    exportWatch, importWatch, restore
  } = useWatchlist();

  /** 异动徽章（名称格内）：swing/gap 徽章色随方向（涨红/跌绿），stop 恒警示色 */
  function AnoBadges({ code }: { code: string }) {
    const hits = anomalyMap.get(code);
    if (!hits || hits.length === 0) return null;
    const r = sortedRows.find((x) => x.code === code);
    const gap = r ? gapPctOf(r) : NaN;
    return (
      <span className="an-badges">
        {hits.map((t) => {
          const dirCls =
            t === 'stop' ? 'an-stop' : t === 'swing' ? (r && r.pct > 0 ? 'an-up' : 'an-down') : gap >= 0 ? 'an-up' : 'an-down';
          const detail =
            t === 'swing'
              ? `日内 ${r ? fmtPct(r.pct) : ''}`
              : t === 'stop'
                ? `现价 ≤ 止损线（影子仓记账口径）`
                : `跳空 ${Number.isFinite(gap) ? fmtPct(gap) : ''}`;
          return (
            <span key={t} className={`an-badge ${dirCls}`} title={`${ANOMALY_LABEL[t]} · ${detail}`}>
              {ANOMALY_LABEL[t]}
            </span>
          );
        })}
      </span>
    );
  }

  /* ⚠️ 「自选股为空」与「行情还没到」是两件事（任务11-B）：
   *   有自选代码、但一行都没取到时，说"自选股为空"会让用户以为自选被清空了 ——
   *   统一交给加载/失败态（本页行数由「全市场行情 + 直取报价」两路拼出来，首屏那一下正是这个窗口）。 */
  if (codes.length > 0 && rows.length === 0 && market.status === 'loading') {
    return <LoadingState state="loading" variant="table" />;
  }
  if (codes.length > 0 && rows.length === 0 && market.status === 'error') {
    return <LoadingState state="error" onRetry={() => market.refresh(true)} />;
  }

  if (rows.length === 0) {
    return (
      <div className="empty watch-page v2-scope">
        <div className="big">★</div>
        尚未添加自选
        <div style={{ marginTop: 6, fontSize: 12 }}>
          去 AI 荐股看看，或在行情总览、全市场、选股结果中点击“加自选”即可加入。
          <span style={{ color: 'var(--warn)' }}>⚠️ 仅存本浏览器，清缓存/换设备会丢；右上角登录账号可云端备份，换设备也能取回。</span>
        </div>
        <div style={{ marginTop: 10, display: 'flex', gap: 8, justifyContent: 'center' }}>
          {/* 设计基线 §3.4：空态跳转按钮真实可用（走全站页签事件，与行情总览跳转同机制） */}
          <button
            className="btn btn-sm"
            onClick={() => window.dispatchEvent(new CustomEvent('ss:goto-tab', { detail: 'recommend' }))}
          >
            去 AI 荐股看看
          </button>
          <button className="btn btn-sm" onClick={importWatch}>
            导入备份
          </button>
        </div>
        {hint && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--warn)' }}>{hint}</div>}
      </div>
    );
  }

  return (
    <div className="watch-page v2-scope">
      <div className="toolbar">
        <h4 className="panel-title" style={{ margin: 0 }}>
          <span className="bar" />
          我的自选（{rows.length}）
        </h4>
        <span className="chip chip-ok" style={{ fontSize: 12, padding: '2px 9px' }}>
          实时刷新
        </span>
        <span className="chip" style={{ fontSize: 12, padding: '2px 9px', color: 'var(--warn)' }}>
          登录账号可云端备份自选股
        </span>
        <button className="btn btn-sm" style={{ fontSize: 12, padding: '2px 9px' }} onClick={exportWatch}>
          导出备份
        </button>
        <button className="btn btn-sm" style={{ fontSize: 12, padding: '2px 9px' }} onClick={importWatch}>
          导入备份
        </button>
        <span style={{ marginLeft: 'auto', color: liveErr ? 'var(--down)' : 'var(--text-dim)', fontSize: 12 }}>
          {liveErr
            ? '实时刷新暂不可用，显示行情快照'
            : updatedAt
              ? '实时更新于 ' + fmtSmart(updatedAt)
              : market.updatedAt
                ? '更新于 ' + fmtSmart(market.updatedAt)
                : ''}
        </span>
      </div>
      {hint && <div style={{ marginTop: 6, fontSize: 12, color: 'var(--warn)' }}>{hint}</div>}

      {/* 今日异动汇总（任务卡082）：一行说清几只、什么类型；纯页面内展示，零推送 */}
      <div className="an-summary" style={{ marginTop: 6 }}>
        <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>今日异动：</span>
        {anomalySummary.n === 0 ? (
          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>无</span>
        ) : (
          <span style={{ fontSize: 12 }}>
            <b>{anomalySummary.n}</b> 只
            {anomalySummary.cnt.swing > 0 && (
              <span className="an-badge an-swing-legend">日内±5% ×{anomalySummary.cnt.swing}</span>
            )}
            {anomalySummary.cnt.stop > 0 && (
              <span className="an-badge an-stop">触止损 ×{anomalySummary.cnt.stop}</span>
            )}
            {anomalySummary.cnt.gap > 0 && (
              <span className="an-badge an-swing-legend">跳空±3% ×{anomalySummary.cnt.gap}</span>
            )}
            <span style={{ color: 'var(--text-faint)', fontSize: 12, marginLeft: 4 }}>
              （打开页面按实时行情高亮，非推送；阈值 5% / 影子仓止损线 / 跳空 3% 已冻结）
            </span>
          </span>
        )}
      </div>

      {/* 【2026-11-03 甲方怒删】自选股页的 JevTorus 信息球是纯装饰，占一大块高度，
          自选只有几只时页面几乎全空（「谁在自选股里弄个球」）。整块拆除，
          自选表（WatchCheckup + 行表）直接顶上来。 */}

      {/* 一键体检：自选池每只票的「现在能不能买」结论拉成一列，不用一只只点开 */}
      <WatchCheckup rows={rows} onOpen={openStock} />

      {removed.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <button
            className="btn btn-sm btn-ghost"
            style={{ fontSize: 12, padding: '2px 9px', color: 'var(--down)' }}
            onClick={() => setShowRemoved((v) => !v)}
          >
            已剔除 {removed.length} 只（跌破支撑 · 可恢复）{showRemoved ? '▲' : '▼'}
          </button>
          {showRemoved && (
            <div className="table-wrap" style={{ marginTop: 6, maxHeight: 190, overflow: 'auto' }}>
              <table className="stock-table">
                <thead>
                  <tr>
                    <th>代码</th>
                    <th className="left">名称</th>
                    <th>剔除价</th>
                    <th>跌破支撑</th>
                    <th>日期</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {removed.map((r) => (
                    <tr key={r.code}>
                      <td style={{ color: 'var(--text-dim)' }}>{r.code}</td>
                      <td className="left">{r.name}</td>
                      <td>{fmtPrice(r.price)}</td>
                      <td style={{ color: 'var(--down)' }}>{fmtPrice(r.support)}</td>
                      <td style={{ color: 'var(--text-dim)' }}>{new Date(r.time).toLocaleDateString('zh-CN')}</td>
                      <td>
                        <button className="btn btn-sm btn-ghost" onClick={() => restore(r.code)}>
                          恢复
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="table-wrap">
        <table className="stock-table">
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th
                  key={c.label}
                  className={c.key ? 'sortable' + (c.label === '代码' || c.label === '名称' ? ' left' : '') : c.label === '名称' ? 'left' : ''}
                  onClick={c.key ? () => toggleSort(c.key as SortKey) : undefined}
                  title={c.key ? '点击排序' : undefined}
                >
                  {c.label}
                  {sortKey === c.key && <span style={{ fontSize: 12, marginLeft: 2 }}>{sortDir === 'desc' ? '▼' : '▲'}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sortedRows.map((r) => (
              <tr key={r.code} onClick={() => openStock(r)}>
                <td className="left" style={{ color: 'var(--text-dim)' }}>{r.code}</td>
                <td className="left td-name">
                  {r.name}
                  <AnoBadges code={r.code} />
                </td>
                <td className={trendClass(r.pct)}><FlashNum v={r.price} fmt={fmtPrice} /></td>
                <td className={trendClass(r.pct)}><FlashNum v={r.pct} fmt={fmtPct} /></td>
                <td className={trendClass(r.chg)}><FlashNum v={r.chg} fmt={fmtSign} /></td>
                <td style={{ color: 'var(--text-dim)' }}>{fmtPrice(r.open)}</td>
                <td style={{ color: 'var(--text-dim)' }}>{fmtPrice(r.high)}</td>
                <td style={{ color: 'var(--text-dim)' }}>{fmtPrice(r.low)}</td>
                <td style={{ color: 'var(--text-dim)' }}>{Number.isFinite(r.turnover) ? r.turnover.toFixed(2) + '%' : ''}</td>
                <td style={{ color: 'var(--text-dim)' }}>{Number.isFinite(r.volumeRatio) ? r.volumeRatio.toFixed(2) : ''}</td>
                <td>{fmtBig(r.amount)}</td>
                <td>{fmtBig(r.totalMv)}</td>
                <td className="td-industry">{plainIndustry(r.industry)}</td>
                <td>
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={(e) => {
                      e.stopPropagation();
                      watchlist.remove(r.code);
                      if (codes.length <= 1) setHint(''); // 删光最后一只 → 清掉顶部提示（票都没了，上一条提示就成了脏信息）
                    }}
                  >
                    移除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
