/* 集成模型荐股卡片（轻量版：仅显示必要字段） */
import type { StockRow } from '../../types';
import { fmtPct, fmtPrice, trendClass } from '../../utils/format';
import { SealNote } from '../common/SealNote';

interface EnsemblePick {
  rank: number;
  code: string;
  name: string;
  predictedReturn: number;
  close: number;
  /** 【2026-11-27】后端给的「为什么选它」事实依据（动量/量能/区间位置），无数据时为空 */
  reasons?: string[];
}

export function EnsembleCard({ 
  r, 
  rank, 
  onOpen, 
  live 
}: { 
  r: EnsemblePick; 
  rank: number; 
  onOpen: () => void; 
  live?: { price: number; pct: number } 
}) {
  const livePrice = live && Number.isFinite(live.price) ? live.price : r.close;
  const livePct = live && Number.isFinite(live.pct) ? live.pct : 0;

  return (
    <div className="rec-card v2-scope">
      <div className="rec-card-head" onClick={() => onOpen()}>
        <span className="rec-rank">{rank}</span>
        <span className="rec-code">{r.code}</span>
        <span className="rec-name">{r.name}</span>
        <span className={`rec-pct ${trendClass(livePct)}`}>{fmtPct(livePct)}</span>
        <span className="rec-price">{fmtPrice(livePrice)}</span>
        <span className="rec-pred" title="10日超额收益预测">预 +{r.predictedReturn.toFixed(2)}%</span>
      </div>
      <div className="rec-body" style={{ paddingTop: 6 }}>
        {r.reasons && r.reasons.length > 0 && (
          <div className="rec-reasons" style={{ margin: '2px 0 6px', color: 'var(--text-dim)', fontSize: 12, lineHeight: 1.6 }}>
            {r.reasons.map((t, i) => (
              <div key={i}>· {t}</div>
            ))}
          </div>
        )}
        <div className="rec-meta">
          <span className="rec-tag">集成模型 (LGB+XGB)</span>
          <span className="rec-tag" style={{ background: 'rgba(59,130,246,.15)' }}>10日超额</span>
        </div>
        <div className="rec-actions">
          <button className="btn btn-sm" onClick={() => onOpen()}>
            查看详情
          </button>
        </div>
      </div>
    </div>
  );
}