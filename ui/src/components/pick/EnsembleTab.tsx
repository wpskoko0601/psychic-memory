/* 集成模型荐股页面（只读后端 daily_selection 名单，前端只做展示 + 实时价叠加） */
import { useEffect, useMemo, useState } from 'react';
import { useMarket } from '../../data/store';
import { useApp } from '../../context';
import { LoadingState } from '../common/LoadingState';
import { EnsembleCard } from './EnsembleCard';

interface EnsemblePick {
  rank: number;
  code: string;
  name: string;
  predictedReturn: number;
  close: number;
  /** 【2026-11-27】后端给出的挑选依据（事实型，非归因） */
  reasons?: string[];
}

/** 【1.2.4】后端产出的市场状态闸（daily_selection 写 data/flags/market_gate.json） */
interface MarketGate {
  date: string;
  breadth: number | null;
  dispersion: number | null;
  threshold_breadth: number;
  action: 'trade' | 'watch';
  suggest_position: number;
  rule: string;
}

function EnsembleTabInner() {
  /* useMarket() 返回扁平的 stocks/status（没有 .market/.quoteOk）；openStock 在 useApp() 里。 */
  const { stocks } = useMarket();
  const { openStock } = useApp();

  const [results, setResults] = useState<EnsemblePick[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'ensemble' | 'authority'>('ensemble');
  const [gate, setGate] = useState<MarketGate | null>(null);

  const liveMap = useMemo(() => {
    const m = new Map<string, { price: number; pct: number }>();
    for (const s of stocks) m.set(s.code, { price: s.price, pct: s.pct });
    return m;
  }, [stocks]);

  const run = async () => {
    if (running) return;
    setRunning(true);
    setError(null);
    try {
      const url = mode === 'ensemble' ? '/api/pick/ensemble' : '/api/pick/authority';
      const resp = await fetch(url);
      const data = await resp.json();
      if (data.ok && data.picks) {
        setResults(data.picks);
        setGate(data.gate ?? null);
      } else {
        setError(data.reason || '获取失败');
        setResults(null);
      }
    } catch (e) {
      setError(String(e));
      setResults(null);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    void run();
    // mode 切换即重跑；run 用最新闭包，无需列依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const openOf = (p: EnsemblePick) => {
    const s = stocks.find((x) => x.code === p.code);
    if (s) openStock(s);
  };

  const exportCsv = () => {
    if (!results || results.length === 0) return;
    const head = '排名,代码,名称,预测10日超额%,收盘价,挑选依据';
    const lines = results.map((r) =>
      [r.rank, r.code, r.name, Number(r.predictedReturn).toFixed(2), r.close,
       '"' + (r.reasons || []).join('；').replace(/"/g, '""') + '"'].join(',')
    );
    const blob = new Blob(['\ufeff' + [head, ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `集成模型荐股_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="rec-page v2-scope">
      <div className="panel" style={{ padding: '10px 14px' }}>
        <div className="rec-head">
          <h3 className="panel-title" style={{ margin: 0, fontSize: 13 }}>
            {mode === 'ensemble' ? '集成模型荐股' : '权威引擎荐股'}
          </h3>
          <span className="chip">
            {mode === 'ensemble' ? 'LGB + XGB 集成 · 10日超额' : '引擎权威 · 10日持有'}
          </span>
          <span className="chip">后端模型 · 收盘后运行</span>
          <span className="rec-actions">
            <select
              className="btn btn-sm"
              value={mode}
              onChange={(e) => setMode(e.target.value as 'ensemble' | 'authority')}
            >
              <option value="ensemble">集成模型 (LGB+XGB)</option>
              <option value="authority">权威引擎</option>
            </select>
            <button className="btn rec-run" disabled={running} onClick={() => void run()}>
              {running ? '刷新中…' : '刷新'}
            </button>
          </span>
        </div>
      </div>

      {error && <div className="rec-notice" style={{ color: 'var(--warn)' }}>{error}</div>}

      {/* 【1.2.4 择时闸】状态由后端算好（同一个判断只有一个来源），前端只展示 */}
      {mode === 'ensemble' && gate && (
        <div
          className="rec-notice"
          style={{
            marginTop: 8,
            borderLeft: `3px solid ${gate.action === 'trade' ? 'var(--ok, #2f9e44)' : 'var(--warn)'}`,
            color: gate.action === 'trade' ? 'var(--text)' : 'var(--warn)'
          }}
        >
          <b>{gate.action === 'trade' ? '今日状态：可出手' : '今日状态：观望'}</b>
          <span style={{ color: 'var(--text-dim)', marginLeft: 8 }}>
            上涨家数 {gate.breadth == null ? '—' : (gate.breadth * 100).toFixed(0)}%
            · 阈值 {(gate.threshold_breadth * 100).toFixed(0)}%
            {gate.dispersion != null ? ` · 分化 ${gate.dispersion.toFixed(3)}` : ''}
            {gate.action === 'watch' ? ' —— 这一档历史上是负超额，建议轻仓或不出手' : ''}
          </span>
        </div>
      )}

      {running && <LoadingState state="loading" variant="cards" />}

      {!running && results && results.length > 0 && (
        <>
          <div className="panel" style={{ marginTop: 8, padding: '10px 14px' }}>
            <span className="chip chip-ok">已就绪</span>
            <span style={{ marginLeft: 8, color: 'var(--text-dim)' }}>共 {results.length} 只</span>
            <span style={{ marginLeft: 8, color: 'var(--text-dim)', fontSize: 12 }}>
              预测值为相对全池均值的超额（已横截面去均值）
            </span>
            <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={exportCsv}>
              导出 CSV
            </button>
          </div>
          <div className="rec-grid">
            {results.map((r, i) => (
              <EnsembleCard
                key={r.code}
                r={r}
                rank={i + 1}
                onOpen={() => openOf(r)}
                live={liveMap.get(r.code)}
              />
            ))}
          </div>
        </>
      )}

      {!running && (!results || results.length === 0) && !error && (
        <div className="empty">
          <div className="big">◉</div>
          暂无名单，点击「刷新」获取，或等待后端收盘后运行。
        </div>
      )}
    </div>
  );
}

export function EnsembleTab() {
  return <EnsembleTabInner />;
}
