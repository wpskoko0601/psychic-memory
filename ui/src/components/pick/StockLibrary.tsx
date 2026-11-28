/**
 * StockLibrary.tsx —— 选股库（2026-10-24 合并：原「全市场」+「条件选股」二合一）
 *
 * 【为什么合并】导航里「全市场 / 条件选股」本质都是同一份股票列表的不同入口，占两个坑位。
 *   合并成一个「选股库」，顶部分段开关切「全市场 / 条件选股」即可，导航少一个坑。
 *
 * 【功能不丢】两个子组件（StockTable / ScreenerPanel）原样保留、各自的全部功能与内部状态不动 ——
 *   只是把它们从两个独立 page 收进一个 page 的两个视图。用 display 切换而非卸载，
 *   切换回来时各自筛选条件/排序不丢。
 *
 * 【自选股独立】自选股（Watchlist）是独立 page，不并进此处（甲方 2026-10-24 拍板）。
 */
import { useState } from 'react';
import { StockTable } from './StockTable';
import { ScreenerPanel } from './ScreenerPanel';

type LibView = 'market' | 'screener';

export function StockLibrary() {
  const [view, setView] = useState<LibView>('market');
  return (
    <div className="stock-lib v2-scope">
      <div className="sl-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'market'}
          className={'chip' + (view === 'market' ? ' active' : '')}
          onClick={() => setView('market')}
        >
          全市场
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'screener'}
          className={'chip' + (view === 'screener' ? ' active' : '')}
          onClick={() => setView('screener')}
        >
          条件选股
        </button>
      </div>
      <div style={{ display: view === 'market' ? undefined : 'none' }}>
        <StockTable />
      </div>
      <div style={{ display: view === 'screener' ? undefined : 'none' }}>
        <ScreenerPanel />
      </div>
    </div>
  );
}
