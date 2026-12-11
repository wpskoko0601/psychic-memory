/* 体系总览展示块（三卡片 + 口径出处）—— 自 SystemOverviewPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import {
  BACKTEST_METRICS,
  BACKTEST_SERIES,
  SELF_MDD,
  SHADOW_START,
  SRC_MISMATCH,
  SYS_SRC,
  TRACTOR_PAPER_SERIES
} from '../../data/systemLines';
import { LINE_META, fullDate, moneyText, pctText } from '../../lib/systemOverview';
import type { ShadowState, RawStatsView } from './useSystemOverview';

/* ── 三卡片：各自最新权益 / 累计% / 最大回撤（一条线一张，不合并） ── */
export function SysCardsNode({
  shadow,
  shadowFull,
  shadowCardEquity,
  tractorLast,
  tractorFull,
  btFull,
  staleDays
}: {
  shadow: ShadowState;
  shadowFull: RawStatsView;
  shadowCardEquity: number | null;
  tractorLast: { equity: number; pct: number };
  tractorFull: RawStatsView;
  btFull: RawStatsView;
  staleDays: boolean;
}) {
  return (
    <div className="sys-cards">
      <div className="sys-card">
        <div className="sys-card-h">
          <i style={{ background: LINE_META.shadow.color }} />
          影子仓（合纵量化）
          <span className="sys-card-tag">{shadow.src === 'server' ? '服务器' : '本机'}</span>
        </div>
        {shadow.phase === 'ready' || shadow.phase === 'loading' ? (
          <>
            <div className="sys-card-v">{moneyText(shadowCardEquity)}</div>
            <div className="sys-card-rows">
              <span>累计</span>
              <b className={shadowFull.totalPct != null && shadowFull.totalPct < 0 ? 'down' : 'up'}>
                {pctText(shadowFull.totalPct)}
              </b>
            </div>
            <div className="sys-card-rows">
              <span>最大回撤</span>
              <b>{shadowFull.mdd > 0 ? '−' + (shadowFull.mdd * 100).toFixed(2) + '%' : '0.00%'}</b>
            </div>
            <div className="sys-card-foot">
              {shadow.src === 'server'
                ? shadow.opened + ' 笔成交（现持有 ' + shadow.open + ' 只）'
                : shadow.opened + ' 笔已建仓（持 ' + shadow.open + ' / 清 ' + shadow.closed + '）'}
              {' · '}
              {shadow.asOf ? '数据 ' + shadow.asOf : '行情数据未取到'}
              {shadowFull.mddAt ? ' · 回撤谷 ' + shadowFull.mddAt : ''}
            </div>
          </>
        ) : (
          <>
            <div className="sys-card-v dim">暂无记录</div>
            <div className="sys-card-rows">
              <span>累计</span>
              <b>—</b>
            </div>
            <div className="sys-card-rows">
              <span>最大回撤</span>
              <b>—</b>
            </div>
            <div className="sys-card-foot">{shadow.msg || '持仓页推进后这里才有曲线'}</div>
          </>
        )}
      </div>

      <div className="sys-card">
        <div className="sys-card-h">
          <i style={{ background: LINE_META.tractor.color }} />
          研究线模拟盘
          <span className="sys-card-tag">跨仓只读</span>
        </div>
        <div className="sys-card-v">{moneyText(tractorLast.equity)}</div>
        <div className="sys-card-rows">
          <span>累计</span>
          <b className={tractorLast.pct < 0 ? 'down' : 'up'}>{pctText(tractorLast.pct)}</b>
        </div>
        <div className="sys-card-rows">
          <span>最大回撤</span>
          <b>−{(tractorFull.mdd * 100).toFixed(2)}%</b>
        </div>
        <div className="sys-card-foot">
          数据 {fullDate(TRACTOR_PAPER_SERIES[TRACTOR_PAPER_SERIES.length - 1][0])} ·
          与曲线同一来源（{SYS_SRC.paper.n} 个交易日）
          {staleDays ? ' · 今天无新一期' : ''}
        </div>
      </div>

      <div className="sys-card">
        <div className="sys-card-h">
          <i style={{ background: LINE_META.backtest.color }} />
          回测基准
          <span className="sys-card-tag">历史回测</span>
        </div>
        <div className="sys-card-v">{moneyText(btFull.last ? btFull.last.nav * 1e6 : null)}</div>
        <div className="sys-card-rows">
          <span>累计</span>
          <b className={(btFull.totalPct ?? 0) < 0 ? 'down' : 'up'}>{pctText(btFull.totalPct)}</b>
        </div>
        <div className="sys-card-rows">
          <span>最大回撤</span>
          <b>−{(btFull.mdd * 100).toFixed(2)}%</b>
        </div>
        <div className="sys-card-foot">
          {fullDate(BACKTEST_SERIES[0][0])} ~ {fullDate(BACKTEST_SERIES[BACKTEST_SERIES.length - 1][0])}
          {' '}· 已停更（不再向前延伸）
        </div>
      </div>
    </div>
  );
}

/* ── 口径与出处（默认收起，用的是 087 的 .sum-fold 折叠样式） ── */
export function SysSrcNode() {
  return (
    <details className="panel sum-fold sys-src">
      <summary className="panel-title">
        <span className="bar" />
        口径与出处（点开看）
      </summary>
      <div className="sys-src-body">
        <div>
          · <b>区间</b>：默认按卡面 = 影子仓上线日 {SHADOW_START} 起；「全历史」= 三条线共同覆盖的
          2024-01-02 起。窗口起点统一归一到 0%，否则不同起点的净值不可比。
        </div>
        <div>
          · <b>影子仓</b>：优先取<b>服务器模拟账户</b>（日更每天按买卖计划逐笔记账，导出 <code>simulation.json</code>）；服务器取不到时才读本机 <code>ss_paper_account</code> 台账复算。
          本页只读、不推进、不写回（推进由持仓页独占）。与持仓页「账户权益」同一套算式，末点应逐分一致。
        </div>
        <div>
          · <b>研究线模拟盘</b>：跨仓只读转述。源 = 研究线源仓 <code>{SYS_SRC.paper.file}</code>
          （正是公示栏 <code>board.json</code> 自己声明的 <code>equity_csv</code>），
          指纹 {SYS_SRC.paper.md5.slice(0, 8)} · 共 {SYS_SRC.paper.n} 个交易日。研究线源仓一行未改。
          <b>卡片与曲线同源</b>（同一个末日、同一份 CSV）—— 不拿两个不同时间的数拼一张卡。
        </div>
        <div>
          · <b>回测基准</b>：<code>{SYS_SRC.bt.file}</code>，{SYS_SRC.bt.n} 个交易日，止于 2025-12-31。
          它与研究线模拟盘的重叠期仅 {BACKTEST_METRICS.nOverlap} 天，重叠期末偏离{' '}
          {(BACKTEST_METRICS.devLast * 100).toFixed(2)}pp（源 metrics 原值，最大偏离{' '}
          {(BACKTEST_METRICS.devMaxAbs * 100).toFixed(2)}pp）。
        </div>
        {SRC_MISMATCH.stale && (
          <div className="sys-src-warn">
            · <b>源侧不同步（如实列出，不替源仓裁决）</b>：公示栏 <code>board.json</code> 自报权益{' '}
            {moneyText(SRC_MISMATCH.boardEquity)}、回撤 {(SRC_MISMATCH.boardMdd * 100).toFixed(2)}%
            （生成于 {SRC_MISMATCH.boardGeneratedAt.slice(11, 16)}）；而它声明的 equity_csv
            末值为 {moneyText(SRC_MISMATCH.csvEquity)}、回撤 {(SRC_MISMATCH.csvMdd * 100).toFixed(2)}%
            （生成于 {SRC_MISMATCH.csvMtime.slice(11, 16)} UTC），相差{' '}
            {moneyText(SRC_MISMATCH.equityDiff)}。本页曲线与摘要<b>取 CSV（较新，且 verify 7/7 通过）</b>；
            board 自报值就列在上面这两句里，与本页口径并列，不合并、不平均。
          </div>
        )}
        <div>
          · <b>卡片 vs 图的口径</b>：<b>卡片是各线全期、以「本金 = 1.0」原值算</b>
          （影子仓自 2026-10-16、研究线 2024-01-02 起、回测 2024-01-02 至 2025-12-31），
          回答「这条线从生下来到现在如何」；
          <b>图是当前窗口、起点归一到 0%</b>，回答「这个区间里三条线怎么走」。
          两者数不同不是矛盾，是不同问题；混用会让「权益少了 700 元、累计却 0.00%」自相矛盾。
        </div>
        <div>
          · <b>回撤</b>：按收盘净值的 running peak 计算（卡片的 0.00% 表示确实没跌破过起点，
          不是没算）。回测卡片用源 metrics 自报值；本条按序列重算得{' '}
          {(SELF_MDD.backtest.mdd * 100).toFixed(2)}%，两者一致。
        </div>
        <div>
          · <b>本页不做的事</b>：不评分、不排序、不给结论、不给买卖建议；数据不进荐股/因子/排序/结算任何管线。
        </div>
      </div>
    </details>
  );
}
