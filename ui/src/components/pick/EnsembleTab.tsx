/* 集成模型荐股页面（只读后端 daily_selection / authority 名单，前端只做展示 + 实时价叠加） */
import { useEffect, useMemo, useState } from 'react';
import { useMarket } from '../../data/store';
import { useApp } from '../../context';
import { fmtSmart } from '../../utils/format';
import { ymdLocal as ymdBeijing } from '../../utils/tradingCalendar';
import { buildPicksCsv, type BackendPickRow, type PickSourceMode } from '../../utils/pickDisplay';
import { publishEnsemblePicks } from '../../data/pickListsStore';
import { LoadingState } from '../common/LoadingState';
import { EnsembleCard } from './EnsembleCard';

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

  const [results, setResults] = useState<BackendPickRow[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<PickSourceMode>('ensemble');
  const [gate, setGate] = useState<MarketGate | null>(null);
  const [stopNote, setStopNote] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);

  const liveMap = useMemo(() => {
    const m = new Map<string, { price: number; pct: number }>();
    for (const s of stocks) m.set(s.code, { price: s.price, pct: s.pct });
    return m;
  }, [stocks]);

  const reqSeq = useMemo(() => ({ v: 0 }), []);

  const formatBackendError = (reason?: string): string => {
    switch (reason) {
      case 'db-unavailable':
        return '当前环境未挂载本地量化数据库（quant_data.db），集成/权威选股结果需在连接离线数据仓库后查看。';
      case 'no-run':
        return '暂无已生成的模型推理批次，请在收盘后运行每日选股流程。';
      case 'empty':
        return '当前批次未产出符合条件的候选标的。';
      default:
        return reason || '获取选股结果失败';
    }
  };

  const run = async () => {
    const seq = ++reqSeq.v;
    setRunning(true);
    setError(null);
    setStopNote(null);
    try {
      const url = mode === 'ensemble' ? '/api/pick/ensemble' : '/api/pick/authority';
      const resp = await fetch(url);
      if (seq !== reqSeq.v) return;
      const data = await resp.json().catch(() => ({ ok: false, reason: `HTTP ${resp.status}` }));
      if (seq !== reqSeq.v) return;
      if (data.ok && Array.isArray(data.picks)) {
        setResults(data.picks);
        setGate(data.gate ?? null);
        setStopNote(data.stopRecommended ? data.stopNote || '冰点期停荐' : null);
      } else {
        setError(formatBackendError(data?.reason));
        setResults(null);
        setGate(null);
      }
    } catch (e) {
      if (seq !== reqSeq.v) return;
      setError('请求后端选股服务失败：' + String((e as Error)?.message || e));
      setResults(null);
      setGate(null);
    } finally {
      if (seq === reqSeq.v) {
        setRunning(false);
        setRefreshedAt(Date.now());
      }
    }
  };

  useEffect(() => {
    void run();
    // mode 切换即重跑；run 用最新闭包，无需列依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  /* 【2026-12-02】把集成荐股名单广播给「多窗盯盘」：盯盘页切到「集成荐股」来源时
   * 直接跟上这里跑出来的代码（只传代码，价格由盯盘页自己的实时行情渲染）。
   * 只在 ensemble 模式下广播；切到「权威引擎」时不覆盖，免得多窗悄悄换了另一份名单。 */
  useEffect(() => {
    if (mode !== 'ensemble') return;
    const codes = (results ?? []).map((p) => p.code).filter(Boolean);
    publishEnsemblePicks(codes, refreshedAt, '集成模型荐股');
  }, [results, refreshedAt, mode]);

  const openOf = (p: BackendPickRow) => {
    const s = stocks.find((x) => x.code === p.code);
    if (s) openStock(s);
  };

  const exportCsv = () => {
    if (!results || results.length === 0) return;
    const csv = buildPicksCsv(results, mode);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const prefix = mode === 'ensemble' ? '集成模型荐股' : '权威引擎荐股';
    a.download = `${prefix}_${ymdBeijing(new Date())}.csv`;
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
              aria-label="选择荐股模型来源"
              value={mode}
              onChange={(e) => setMode(e.target.value as PickSourceMode)}
            >
              <option value="ensemble">集成模型 (LGB+XGB)</option>
              <option value="authority">权威引擎</option>
            </select>
            <button type="button" className="btn rec-run" disabled={running} onClick={() => void run()}>
              {running ? '刷新中…' : '刷新'}
            </button>
            {refreshedAt && !running && (
              <span style={{ fontSize: 12, color: 'var(--text-dim)', marginLeft: 8 }}>
                刷新于 {fmtSmart(new Date(refreshedAt))}
              </span>
            )}
          </span>
        </div>
      </div>

      {error && <div className="rec-notice" style={{ color: 'var(--warn)' }}>{error}</div>}
      {stopNote && (
        <div className="rec-notice" style={{ color: 'var(--warn)', marginTop: 8 }}>
          今日停荐：{stopNote}
        </div>
      )}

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
            {gate.breadth != null ? `上涨家数 ${(gate.breadth * 100).toFixed(0)}% · ` : ''}
            阈值 {(gate.threshold_breadth * 100).toFixed(0)}%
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
              {mode === 'ensemble'
                ? '预测值为相对全池均值的超额（已横截面去均值）'
                : '权威库决策名单（按得分降序）'}
            </span>
            <button type="button" className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={exportCsv}>
              导出 CSV
            </button>
          </div>
          <div className="rec-grid">
            {results.map((r, i) => (
              <EnsembleCard
                key={r.code}
                r={r}
                rank={i + 1}
                mode={mode}
                onOpen={() => openOf(r)}
                live={liveMap.get(r.code)}
              />
            ))}
          </div>
        </>
      )}

      {!running && (!results || results.length === 0) && !error && !stopNote && (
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
