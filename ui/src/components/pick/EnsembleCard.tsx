/* 集成模型 / 权威引擎荐股卡片（兼容两套数据源，缺失数值不崩溃） */
import { fmtPct, fmtPrice, trendClass } from '../../utils/format';
import {
  pickMetricBadge,
  pickReasonsOf,
  type BackendPickRow,
  type PickSourceMode
} from '../../utils/pickDisplay';

export function EnsembleCard({
  r,
  rank,
  mode = 'ensemble',
  onOpen,
  live
}: {
  r: BackendPickRow;
  rank: number;
  mode?: PickSourceMode;
  onOpen: () => void;
  live?: { price: number; pct: number };
}) {
  const livePrice = live && Number.isFinite(live.price) ? live.price : r.close;
  const livePct =
    live && Number.isFinite(live.pct)
      ? live.pct
      : typeof r.pctChg === 'number' && Number.isFinite(r.pctChg)
        ? r.pctChg
        : 0;
  const badge = pickMetricBadge(r, mode);
  const reasons = pickReasonsOf(r);

  return (
    <div className="rec-card v2-scope">
      <div className="rec-card-head" onClick={() => onOpen()}>
        <span className="rec-rank">{rank}</span>
        <span className="rec-code">{r.code}</span>
        <span className="rec-name">{r.name}</span>
        <span className={`rec-pct ${trendClass(livePct)}`}>{fmtPct(livePct)}</span>
        <span className="rec-price">{fmtPrice(livePrice)}</span>
        <span className="rec-pred" title={badge.title}>
          {badge.text}
        </span>
      </div>
      <div className="rec-body" style={{ paddingTop: 6 }}>
        {reasons.length > 0 && (
          <div className="rec-reasons" style={{ margin: '2px 0 6px', color: 'var(--text-dim)', fontSize: 12, lineHeight: 1.6 }}>
            {reasons.map((t, i) => (
              <div key={i}>· {t}</div>
            ))}
          </div>
        )}
        <div className="rec-meta">
          <span className="rec-tag">{mode === 'ensemble' ? '集成模型 (LGB+XGB)' : '权威引擎'}</span>
          <span className="rec-tag" style={{ background: 'rgba(59,130,246,.15)' }}>
            {mode === 'ensemble' ? '10日超额' : r.signalType || '10日持有'}
          </span>
        </div>
        <div className="rec-actions">
          <button type="button" className="btn btn-sm" onClick={() => onOpen()}>
            查看详情
          </button>
        </div>
      </div>
    </div>
  );
}