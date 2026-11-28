// 冰点期自选股盘点面板：空仓期不硬凑新票，改为盘点"我们自己选过的票"
// A 面（现在）：自选池内排序 → 谁最值得关注和推荐
// B 面（当初）：加入价 → 现价，这批票整体选得对不对
import type { WatchReview, WatchReviewRow } from '../../lib/watchReview';
import {  fmtBig, fmtPct, fmtPrice, trendClass, fmtSmart, plainIndustry } from '../../utils/format';

const TIER_META: Record<WatchReviewRow['tier'], { label: string; cls: string; hint: string }> = {
  focus: { label: '可继续关注', cls: 'chip-ok', hint: '现价仍在均线上方、资金与位置配合' },
  watch: { label: '观察', cls: 'chip', hint: '暂不符合推荐条件，留在池中观察' },
  broken: { label: '已走坏', cls: 'chip-warn', hint: '跌破止损纪律或趋势转空，建议清出' }
};

function Row({ r, rank, onOpen, onRemove }: { r: WatchReviewRow; rank: number; onOpen: (c: string) => void; onRemove: (c: string) => void }) {
  const tm = TIER_META[r.tier];
  // 【2026-10-16 视觉活力·第2刀】被「已验证过滤器」挡下 ⇒ 淡红底加强「扫一眼可见」。
  // 判定沿用既有信号（filterLabels 非空 = 挡下），本组件不新增任何判断逻辑；
  // 颜色只是加强 —— 卡片里那句「… · 不推荐」文字 chip 仍在（色弱/色盲不靠色辨）。
  // 卡片的底色/边框收进了 .wv-row 的 CSS（原内联值一字未改，只为让 --blocked 变体干净覆盖），
  // 此处内联保留的仍全是布局属性。
  const blocked = r.filterLabels.length > 0;
  return (
    <div
      className={'wv-row' + (blocked ? ' wv-row--blocked' : '')}
      style={{
        padding: '8px 10px',
        display: 'flex',
        flexDirection: 'column',
        gap: 5
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--text-dim)', fontSize: 12, minWidth: 18 }}>{rank}</span>
        <b className="td-name" style={{ cursor: 'pointer' }} onClick={() => onOpen(r.code)}>
          {r.name}
        </b>
        <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{r.code}</span>
        <span className={tm.cls} style={{ fontSize: 12, padding: '1px 7px' }} title={tm.hint}>
          {tm.label}
        </span>
        <span className={trendClass(r.pct)} style={{ fontSize: 13, fontWeight: 700 }}>
          {fmtPrice(r.price)} {fmtPct(r.pct)}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'baseline', gap: 4 }}>
          <b style={{ fontSize: 13, color: 'var(--text)' }}>{r.score}</b>
          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>关注分</span>
        </span>
      </div>

      {/* 缺值项整项隐藏，不摆 "--"；五维写全称（「司 / 位」这种单字缩写看不懂） */}
      <div style={{ display: 'flex', gap: 10, fontSize: 12, color: 'var(--text-dim)', flexWrap: 'wrap' }}>
        <span>技术{r.techScore}</span>
        <span>公司{r.companyScore}</span>
        <span>政策{r.policyScore}</span>
        <span>资金{r.moneyScore}</span>
        {Number.isFinite(r.positionScore) && <span>位置{r.positionScore}</span>}
        <span>成交 {fmtBig(r.amount)}</span>
        {Number.isFinite(r.turnover) && <span>换手 {r.turnover.toFixed(1) + '%'}</span>}
        <span>{plainIndustry(r.industry)}</span>
      </div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
        <span className="chip" style={{ fontSize: 12, padding: '1px 7px' }}>
          {r.entry.tag}
        </span>
        {r.entry.mode !== 'watch' && (
          <span style={{ color: 'var(--text-dim)' }}>
            买入价 {fmtPrice(r.entry.entryRef)} · 止损 {fmtPrice(r.entry.stopLoss)}（{r.entry.supportNote}）
          </span>
        )}
        {Number.isFinite(r.retFromAdded) && (
          <span>
            <span style={{ color: 'var(--text-dim)' }}>加入 {fmtPrice(r.addedPrice!)} → 现 {fmtPrice(r.price)} </span>
            <b className={trendClass(r.retFromAdded!)}>{fmtPct(r.retFromAdded!)}</b>
            {Number.isFinite(r.excess) && (
              <span className={trendClass(r.excess!)} style={{ marginLeft: 4, fontSize: 12 }}>
                {r.excess! >= 0 ? '跑赢' : '跑输'}大盘 {Math.abs(r.excess!).toFixed(1)}%
              </span>
            )}
          </span>
        )}
        {r.signalOk === false && (
          <span style={{ color: 'var(--warn)', fontSize: 12 }}>
            当初信号「{r.originTag}」已切换为「{r.entry.tag}」
          </span>
        )}
        {r.signalOk === true && <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>当初信号仍成立</span>}
      </div>

      <div style={{ fontSize: 12, color: 'var(--text-dim)', lineHeight: 1.55 }}>{r.reasons.join('　|　')}</div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 12, color: r.tier === 'broken' ? 'var(--warn)' : 'var(--text-dim)' }}>{r.note}</span>
        {/* 【2026-10-12】被「已验证过滤器」挡下的票：仍然列出，但标明原因 ——
            不许无声消失（产品灵魂），也不许和「走坏」混为一谈。 */}
        {r.filterLabels.length > 0 && (
          <span
            title={'依据（台账判决原文）：' + r.blockedBy.map((b) => b.verdict).join('；')}
            style={{
              fontSize: 12,
              padding: '1px 6px',
              borderRadius: 8,
              background: 'rgba(255,167,38,0.14)',
              color: 'var(--warn)',
              border: '1px solid rgba(255,167,38,0.35)',
              whiteSpace: 'nowrap'
            }}
          >
            {r.filterLabels.join('、')} · 不推荐
          </span>
        )}
        {/* 【2026-10-13】不在全市场选股池的票（金融/高价/ST…）：照样盘点，但必须说清为什么。
            不说的话用户会以为「工具把它当候选推荐了」——而荐股引擎永远不会选它（池外）。
            依据来自 lib/stockPool.ts，本组件只显示短名，不自己判。 */}
        {r.outOfPool.length > 0 && (
          <span
            title="这类票在「数据入口第一道门」就被挡在全市场选股池外（market.stocks 里没有它们），因此荐股引擎不会选它；但这是你自己加的自选股，盘点照常列出"
            style={{
              fontSize: 12,
              padding: '1px 6px',
              borderRadius: 8,
              background: 'rgba(128,160,255,0.14)',
              color: 'var(--text-dim)',
              border: '1px solid rgba(128,160,255,0.35)',
              whiteSpace: 'nowrap'
            }}
          >
            不在选股池（{r.outOfPool.join('、')}）
          </span>
        )}
        {r.tier === 'broken' && (
          <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => onRemove(r.code)}>
            移出自选
          </button>
        )}
      </div>
    </div>
  );
}

export function WatchReviewPanel({
  review,
  upRatio,
  limitUpCount,
  sentLabel,
  running,
  progress,
  ranAt,
  onOpen,
  onRemove,
  onRerun
}: {
  review: WatchReview;
  upRatio: number;
  limitUpCount: number;
  sentLabel: string;
  running: boolean;
  progress: { done: number; total: number } | null;
  /** 上一次盘点完成的时刻。没有它，"重新盘点"跑得快 + 结果与上次一样时用户看不出反应
   *  （2026-09-30 B14：凡重新/刷新/重跑类按钮必须留下一定会变的痕迹） */
  ranAt: Date | null;
  onOpen: (c: string) => void;
  onRemove: (c: string) => void;
  onRerun: () => void;
}) {
  const { pick, pickQualified } = review;
  return (
    <>
      {/* 空仓期说明：说清为什么不出新票，以及现在在做什么 */}
      <div className="panel" style={{ padding: '10px 14px', marginTop: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <h3 className="panel-title" style={{ margin: 0, fontSize: 13 }}>
            冰点期 · 自选股盘点与优选
          </h3>
          <span className="chip" style={{ fontSize: 12, padding: '2px 9px' }}>
            {/* 上涨占比取不到时整项隐藏（与荐股页同一口径），不摆 "--%" */}
            {sentLabel} ·{' '}
            {Number.isFinite(upRatio) && <span>上涨占比 {upRatio.toFixed(1)}% · </span>}
            涨停 {limitUpCount} 家
          </span>
          <button className="btn btn-sm" style={{ marginLeft: 'auto' }} disabled={running} onClick={onRerun}>
            {running ? '分析中…' : '重新盘点'}
          </button>
        </div>
        {/* 【卡111 P2-12】原来这三句和荐股页的提示、空态块说的是同一件事，三段叠罗汉。
            现在只留一句「在做什么」；为什么不出票已经在上方提示里说过了。 */}
        <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 6, lineHeight: 1.6 }}>
          下面是自选股的逐只盘点，在这批票里挑出现在最值得关注的那只。
        </div>
        {running && progress && (
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 6 }}>
            已分析 {progress.done} / {progress.total}
          </div>
        )}
        {ranAt && !running && (
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 6 }}>
            本次盘点 {fmtSmart(ranAt)}
          </div>
        )}
      </div>

      {/* 最值得关注 / 优先推荐 */}
      {pick ? (
        <div
          className="panel"
          style={{
            padding: '10px 14px',
            marginTop: 12,
            borderColor: pickQualified ? 'rgba(46,204,113,.45)' : undefined
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={pickQualified ? 'chip chip-ok' : 'chip chip-warn'} style={{ fontSize: 12, padding: '2px 10px' }}>
              {pickQualified ? '最值得关注 · 优先推荐' : '未达推荐标准（相对最强，仅供观察）'}
            </span>
            <b style={{ fontSize: 13 }}>{pick.name}</b>
            <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{pick.code}</span>
            <span className={trendClass(pick.pct)} style={{ fontSize: 13, fontWeight: 700 }}>
              {fmtPrice(pick.price)} {fmtPct(pick.pct)}
            </span>
            <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'baseline', gap: 4 }}>
              <b style={{ fontSize: 15 }}>{pick.score}</b>
              <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>关注分</span>
            </span>
          </div>

          <div className="trade-grid" style={{ marginTop: 8 }}>
            <div>
              <i>买入价</i>
              <b style={{ color: 'var(--up)' }}>{fmtPrice(pick.entry.entryRef)}</b>
            </div>
            <div>
              <i>支撑位</i>
              <b>{fmtPrice(pick.entry.support)}</b>
            </div>
            <div>
              <i>止损价</i>
              <b style={{ color: 'var(--down)' }}>{fmtPrice(pick.entry.stopLoss)}</b>
            </div>
          </div>

          <div style={{ fontSize: 12, marginTop: 6, lineHeight: 1.7 }}>
            <div>
              <span style={{ color: 'var(--text-dim)' }}>进场：</span>
              {pick.entry.advice}
            </div>
            <div>
              <span style={{ color: 'var(--text-dim)' }}>支撑出处：</span>
              {pick.entry.supportNote}
            </div>
            <div>
              <span style={{ color: 'var(--text-dim)' }}>风险：</span>
              {pick.entry.risk}
            </div>
            {pick.sell && (
              <div>
                <span style={{ color: 'var(--text-dim)' }}>卖出参考：</span>
                {pick.sell.signal}
              </div>
            )}
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 6, lineHeight: 1.6 }}>
            {pick.reasons.join('　|　')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 6 }}>
            注：这是<b>自选池内的相对优选</b>，不是全市场买入信号 —— 冰点期仍不建议重仓，情绪转暖后优先看它。
          </div>
        </div>
      ) : (
        <div className="panel" style={{ padding: '10px 14px', marginTop: 12 }}>
          <div style={{ fontSize: 13 }}>
            自选股里当前<b>没有</b>达到推荐标准的标的（全部跌破均线或趋势转空）。冰点期宁可空仓，不硬推。
          </div>
        </div>
      )}

      {/* 三档清单 */}
      {[
        { key: 'focus' as const, list: review.focus },
        { key: 'watch' as const, list: review.watch },
        { key: 'broken' as const, list: review.broken }
      ].map(({ key, list }) => {
        if (list.length === 0) return null;
        const tm = TIER_META[key];
        return (
          <div className="panel" key={key} style={{ padding: '10px 14px', marginTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
              <span className={tm.cls} style={{ fontSize: 12, padding: '2px 10px' }}>
                {tm.label} {list.length} 只
              </span>
              <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>{tm.hint}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {list.map((r, i) => (
                <Row key={r.code} r={r} rank={i + 1} onOpen={onOpen} onRemove={onRemove} />
              ))}
            </div>
          </div>
        );
      })}

      {review.noData.length > 0 && (
        <div className="panel" style={{ padding: '10px 14px', marginTop: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            有 {review.noData.length} 只自选股未匹配到行情，未纳入盘点：{review.noData.join('、')}
          </div>
        </div>
      )}

      {/* B 面：这批票整体选得对不对 */}
      <div className="panel" style={{ padding: '10px 14px', marginTop: 12 }}>
        <div className="verify-title" style={{ marginBottom: 6 }}>这批自选股的复盘成绩单（当初选得对不对）</div>
        {review.reviewed > 0 ? (
          <div className="verify-grid">
            <div className="verify-card">
              <div className="verify-body">
                <div className="verify-row">
                  <span>有加入价可结算</span>
                  <b>{review.reviewed} 只</b>
                </div>
                <div className="verify-row">
                  <span>其中盈利 / 亏损</span>
                  <b>
                    <b className="up">{review.correct}</b>
                    <span style={{ color: 'var(--text-dim)', margin: '0 3px' }}>/</span>
                    <b className="down">{review.reviewed - review.correct}</b>
                  </b>
                </div>
              </div>
            </div>
            <div className="verify-card">
              <div className="verify-body">
                {/* 取不到就整行隐藏，不摆 "--" */}
                {Number.isFinite(review.avgRet) && (
                  <div className="verify-row">
                    <span>平均收益（相对加入价）</span>
                    <b className={trendClass(review.avgRet)}>{fmtPct(review.avgRet)}</b>
                  </div>
                )}
                {Number.isFinite(review.avgExcess) && (
                  <div className="verify-row">
                    <span>跑赢上证指数（同期对照）</span>
                    <b className={trendClass(review.avgExcess)}>
                      {fmtPct(review.avgExcess)}
                      <em style={{ fontStyle: 'normal', color: 'var(--text-dim)', fontSize: 12, marginLeft: 4 }}>
                        （{review.excessN} 只有指数对照）
                      </em>
                    </b>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="verify-note">
            自选股里没有带加入价的标的，无法做"当初选得对不对"的结算（加入价只在"加自选"时记下 —— 直接粘代码导入的清单不带加入价、也不带加入时间）。
            等 AI 荐股恢复出票（荐股会自动写入进场价）后，这里就会有成绩单。
          </div>
        )}
        <div className="verify-note" style={{ marginTop: 6 }}>
          今日自选表现：{review.rows.length} 只，涨 {review.up} / 跌 {review.down} / 平 {review.flat}
          {Number.isFinite(review.avgPct) && <span>，平均 {fmtPct(review.avgPct)}</span>}。
          加入价来自自选股加入时的快照（`ss_watch_meta`）与荐股记录里当时的进场价，均为当时真实价格。
        </div>
      </div>
    </>
  );
}
