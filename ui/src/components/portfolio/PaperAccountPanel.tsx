/* 纸上模拟账户面板（影子跟踪仓）—— 挂在「持仓」页，展示一份<b>零真钱</b>的对照账户。
 *
 * 【这一页要回答的问题】「荐股信号照着纪律做，到底会怎样？」
 *   风控页回答"买之前买多少"，持仓页回答"买之后什么时候走"，<b>本页回答"如果每一条荐股都照做"</b>。
 *   它是<b>执行口径的示范</b>，不是预测工具，也不是第二套荐股 —— 所以它一条自己的阈值都不定义。
 *
 * 【为什么单独一个面板、不并进持仓页】
 *   持仓页记的是<b>用户真实买入</b>（用户自己填成交价）；本页记的是<b>按纪律假想执行</b>（信号一出即建仓）。
 *   两者数据源、生命周期、含义都不同，混在一张表里会让"我的持仓"和"模拟的持仓"互相污染认知。
 *
 * 【口径全部在 `src/lib/paperAccount.ts`，本文件只负责"拉数据 + 显示"】
 *   页面里<b>不许</b>出现任何 8% / 5% / 0.202% 之类的数字，也不许自己算收益 —— 那会让"页面显示的数"
 *   与"复算出来的数"分家（本项目 E2 教训）。所有数字一律来自 `paperAccount` 的返回。
 *
 * 【「在产离场提示」那一列（2026-10-16 收窄）】退出判定收窄为「8% 止损 + 三档止盈 + 判定日」，
 *   荐股卡片上那组离场信号降为**展示列**（`PaperTrade.exitHint`）、**不驱动交易** ——
 *   理由见 `paperAccount.signalHintsAt` 与预注册 §4.2.4 / §十二（实测 61.1% 退化的证据）。
 *
 * 【诚实线（写在界面上，不许省）】
 *   ① 零真钱、不接券商、不产生任何真实委托；
 *   ② 数据只作对照展示，<b>不反向哺育引擎</b>（不因模拟盈亏改任何参数/因子）；
 *   ③ 买入端与 S1~S4 同口径（次日开盘），<b>卖出端不同</b> ⇒ 数值不可换算，只能并列看。
 *
 * 拆分（P2-4，2026-10-23）：状态在 usePaperAccount，工具在 paperAccountCore，
 * 四块展示（总账/逐笔/未建仓/边界）在 paperAccountParts。只搬不改。
 */
import {
  PAPER_DEADLINE_SEED,
  PAPER_DISCLAIMER,
  PAPER_START_DATE,
} from '../../lib/paperAccount';
import { TradeJournalPanel } from './TradeJournalPanel';
import { usePaperAccount } from './usePaperAccount';
import { ServerSimPanel } from './ServerSimPanel';
import { PaperStatsPanel, PaperTradesTable, PaperOthersTable, PaperBoundaryPanel } from './paperAccountParts';

export function PaperAccountPanel({ active }: { active?: boolean }) {
  const {
    snap, trades, stats, bench, busy, note, err, refresh, reset,
    rows, others, liveQ, anomalyMap, anomalyN
  } = usePaperAccount({ active });

  return (
    <div>
      {/* ── 标题 + 免责 ── */}
      <div className="panel">
        <div className="panel-title">
          <span className="bar" />
          纸上模拟账户（影子跟踪仓）
        </div>
        <div className="panel-desc" style={{ marginBottom: 8 }}>
          荐股信号一出，就在这份<b>零真钱</b>的账户里按纪律记一笔，看看「照着纪律做，账会长成什么样」。
        </div>
        {/* 087：黄框整块下沉折叠（原文一字未删），折叠条保留标题语义「模拟仓，非投资建议」 */}
        <details
          className="sum-fold sum-fold-warn"
          style={{
            border: '1px solid var(--warn)',
            borderLeft: '4px solid var(--warn)',
            borderRadius: 8,
            background: 'rgba(224,182,76,0.07)',
            padding: '8px 11px',
            fontSize: 12,
            lineHeight: 1.75
          }}
        >
          <summary>
            <b style={{ color: 'var(--warn)' }}>{PAPER_DISCLAIMER}</b>
          </summary>
          <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 2 }}>
            · 口径：仓位走风控页的<code> planBuys </code>、成交走<b>次日开盘</b>（与 S1~S4 成绩单同口径）、
            止损走<b>固定 8%</b>；它不预测涨跌，只示范「照着纪律做，账会长成什么样」。
            <br />· 不接券商、不产生任何真实委托，也不接支付；全部数字在<b>本机浏览器</b>里算出来的。
            <br />· 模拟仓数据<b>只作对照展示</b> —— 不会、也不许反过来去调任何参数或因子。
            <br />· 起算日 <b>{snap?.startDate ?? PAPER_START_DATE}</b>（之前的荐股信号<b>不补建仓</b>：那是事后挑起点，
            不是纪律）；判定日 <b>{(snap?.deadlineSeed ?? PAPER_DEADLINE_SEED)} 起第一个交易日</b>。
          </div>
        </details>
        <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-sm" onClick={() => void refresh(true)} disabled={busy}>
            {busy ? '正在推进…' : '推进到最新'}
          </button>
          <button className="btn btn-sm" onClick={reset} disabled={busy} title="清掉本机的模拟仓台账，下次进来从荐股记录重新推导（不影响荐股记录本身）">
            重置台账
          </button>
          {note && <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>{note}</span>}
        </div>
        {err && <div style={{ marginTop: 6, fontSize: 12, color: 'var(--warn)' }}>{err}</div>}
      </div>

      {/* ── 服务器模拟账户（2026-12-11）：日更每天记账的那一本，优先展示 ── */}
      <ServerSimPanel active={active} />

      {/* ── 账户总账 ── */}
      {stats && <PaperStatsPanel stats={stats} bench={bench} />}
      {stats && stats.opened + stats.closed === 0 && (
        <div className="panel-desc" style={{ marginTop: -4, marginBottom: 8 }}>
          上面的纸上模拟账户读的是<b>本机浏览器</b>里的台账，只有本机运行过荐股才会有记录。本机不再运行荐股后它一直是空的 ——
          每天自动记账的是上方的「服务器模拟账户」。
        </div>
      )}

      {/* ── 逐笔 ── */}
      <PaperTradesTable rows={rows} anomalyMap={anomalyMap} anomalyN={anomalyN} liveQ={liveQ} />

      {/* ── 未建仓的（诚实列出来，不藏） ── */}
      {others.length > 0 && <PaperOthersTable others={others} />}

      {/* ── 交易日志（2026-10-18 任务卡081）：「你 vs 系统」偏差账。
          挂在本面板内 —— 对照所需的影子仓逐笔（开仓日/平仓腿/被挡原因）直接复用
          本页已推进的 trades/stats，不重复拉日K、不重算。 */}
      <TradeJournalPanel trades={trades} shadowStats={stats} />

      {/* ── 边界（任务卡 085，原文见 paperAccountParts.PaperBoundaryPanel） ── */}
      <PaperBoundaryPanel snap={snap} stats={stats} />
    </div>
  );
}
