// 多窗盯盘页（2026-12-01）：把一组代码铺成 K 线网格，一屏同时盯。
// 名单三选一：引擎名单（荐股页交接的 picks）/ 自选股 / 手输代码。
// 守 v2 规范：字号走 var()、颜色走 var()、分位列不用红绿（这里只有涨跌幅用 --up/--down，合规）。
import { useEffect, useMemo, useState } from 'react';
import { useMarket } from '../../data/store';
import { useApp, useWatchlist } from '../../context';
import { MULTI_GRID_MAX, MultiGrid } from './MultiGrid';
import type { SubIndicator } from './KlineChart';
import type { KlinePeriod } from '../../types';

type Source = 'engine' | 'watch' | 'custom';

const PERIODS: { key: KlinePeriod; label: string }[] = [
  { key: 'day', label: '日K' },
  { key: 'week', label: '周K' },
  { key: 'month', label: '月K' }
];
const SUBS: { key: SubIndicator; label: string }[] = [
  { key: 'macd', label: 'MACD' },
  { key: 'kdj', label: 'KDJ' },
  { key: 'rsi', label: 'RSI' }
];
const COLS: { n: number; label: string }[] = [
  { n: 1, label: '1 列' },
  { n: 2, label: '2 列' },
  { n: 3, label: '3 列' },
  { n: 4, label: '4 列' }
];

/** 解析手输：空格/逗号/分号/换行分隔，只认 6 位数字 */
function parseCodes(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of raw.split(/[\s,;，；]+/)) {
    const c = tok.trim();
    if (/^\d{6}$/.test(c) && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

export function MultiGridPage({ active }: { active: boolean }) {
  const { stocks } = useMarket();
  const app = useApp();
  const watchlist = useWatchlist();
  const [source, setSource] = useState<Source>('engine');
  const [customRaw, setCustomRaw] = useState('');
  const [period, setPeriod] = useState<KlinePeriod>('day');
  const [sub2, setSub2] = useState<SubIndicator>('macd');
  const [cols, setCols] = useState(3);
  const [cellH, setCellH] = useState(360);

  // 名单随来源变；非活动页不拉数据（active=false 时 codes 置空）
  const codes = useMemo(() => {
    if (!active) return [];
    let list: string[] = [];
    if (source === 'engine') list = app.picks.map((p) => p.code);
    else if (source === 'watch') list = watchlist.codes;
    else list = parseCodes(customRaw);
    // 去重 + 截断
    const seen = new Set<string>();
    const uniq: string[] = [];
    for (const c of list) {
      if (!seen.has(c)) {
        seen.add(c);
        uniq.push(c);
      }
    }
    return uniq.slice(0, MULTI_GRID_MAX);
  }, [active, source, app.picks, watchlist.codes, customRaw]);

  const totalWanted = useMemo(() => {
    if (source === 'engine') return app.picks.length;
    if (source === 'watch') return watchlist.codes.length;
    return parseCodes(customRaw).length;
  }, [source, app.picks.length, watchlist.codes.length, customRaw]);

  // 窄屏自动降列：只改 cols 这个 UI 选择，不动用户手选的值（用 CSS 也能做，但内联 grid-template-columns 优先级更高，所以 JS 兜一层）
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const apply = () => setCols(mq.matches ? 1 : 3);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  const emptyHint =
    source === 'engine' ? '荐股页还没出票 —— 开盘后引擎跑出名单，这里自动跟上' :
    source === 'watch' ? '自选股是空的 —— 去「自选股」页加几只' :
    '在下面输入代码，空格或逗号分隔，最多 16 只';

  return (
    <section className="mg-page">
      <div className="mg-toolbar">
        <div className="mg-seg" role="tablist" aria-label="名单来源">
          {([['engine', '引擎名单'], ['watch', '自选股'], ['custom', '手输']] as [Source, string][]).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={source === k}
              className={`mg-seg__btn${source === k ? ' is-on' : ''}`}
              onClick={() => setSource(k)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="mg-seg" role="tablist" aria-label="周期">
          {PERIODS.map((p) => (
            <button
              key={p.key}
              type="button"
              role="tab"
              aria-selected={period === p.key}
              className={`mg-seg__btn${period === p.key ? ' is-on' : ''}`}
              onClick={() => setPeriod(p.key)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="mg-seg" role="tablist" aria-label="副图">
          {SUBS.map((s) => (
            <button
              key={s.key}
              type="button"
              role="tab"
              aria-selected={sub2 === s.key}
              className={`mg-seg__btn${sub2 === s.key ? ' is-on' : ''}`}
              onClick={() => setSub2(s.key)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="mg-seg" role="tablist" aria-label="列数">
          {COLS.map((c) => (
            <button
              key={c.n}
              type="button"
              role="tab"
              aria-selected={cols === c.n}
              className={`mg-seg__btn${cols === c.n ? ' is-on' : ''}`}
              onClick={() => setCols(c.n)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="mg-seg" role="tablist" aria-label="格子高度">
          {([[280, '矮'], [360, '中'], [460, '高']] as [number, string][]).map(([h, label]) => (
            <button
              key={h}
              type="button"
              role="tab"
              aria-selected={cellH === h}
              className={`mg-seg__btn${cellH === h ? ' is-on' : ''}`}
              onClick={() => setCellH(h)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {source === 'custom' && (
        <input
          className="mg-input"
          type="text"
          inputMode="numeric"
          placeholder="如：600519 000001 300750"
          value={customRaw}
          onChange={(e) => setCustomRaw(e.target.value)}
          aria-label="手输代码列表"
        />
      )}

      {totalWanted > MULTI_GRID_MAX && (
        <p className="mg-hint">名单 {totalWanted} 只，只显示前 {MULTI_GRID_MAX} 只 —— 先精简名单</p>
      )}

      {codes.length === 0 ? (
        <p className="mg-hint">{emptyHint}</p>
      ) : (
        <MultiGrid codes={codes} period={period} sub2={sub2} cols={cols} cellHeight={cellH} stocks={stocks} />
      )}
    </section>
  );
}
