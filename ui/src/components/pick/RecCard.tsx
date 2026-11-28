/* 单只推荐卡片（紧凑版：保留交易决策必需数据）—— 自 RecommendTab 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为：所有口径注释逐字保留。 */
import type { RecommendResult, EntryBanner } from '../../lib/recommend';
import {
  entryBannerOf,
  entryRowsOf,
  entryStaleOf,
  isLooseRelaxed,
  ymdLocalOf,
  plainCardOf,
  BT_MIN_SAMPLES
} from '../../lib/recommend';
import { ROUND_TRIP_COST } from '../../lib/recSettle';
import { fmtBig, fmtPct, fmtPrice, trendClass } from '../../utils/format';
import { SealNote } from '../common/SealNote';

/** 长文本截断（进场时机/卖出信号等一句摘要，完整文案放 title 悬浮查看） */
function shortText(t: string | undefined, n = 13): string {
  if (!t) return '';
  const s = t.replace(/；/g, '；').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}


/** 五维评分条形（设计基线 §3.1）：一行 = 标签 + 轨道 + 数值。
 *  数据全部来自 RecommendResult.factors 真源（五个评分函数各自实现见 lib/recommend.ts，
 *  均有样本内/样本外实测依据或公开数据口径，无编造）。
 *  取不到的维度整行不渲染（A25 口径：空值整项隐藏，不摆「—」占位）。 */
function FactorBars({ factors }: { factors: RecommendResult['factors'] }) {
  const rows: Array<{ label: string; v: number }> = [
    { label: '技术', v: factors.tech },
    { label: '资金', v: factors.money },
    { label: '政策', v: factors.policy },
    { label: '公司', v: factors.company },
    { label: '位置', v: factors.position }
  ].filter((row) => Number.isFinite(row.v));
  if (!rows.length) return null;
  return (
    <div className="fb-grid">
      {rows.map((row) => (
        <div className="fb-row" key={row.label}
          title={row.label + '评分：' + row.v + ' / 100'}>
          <span className="fb-label">{row.label}</span>
          <span className="fb-track"><span className="fb-fill" style={{ width: Math.max(3, Math.min(100, row.v)) + '%' }} /></span>
          <span className="fb-val">{row.v}</span>
        </div>
      ))}
    </div>
  );
}

export function RecCard({ r, rank, onOpen, watchlist, lhb, live, monsterMode }: { r: RecommendResult; rank: number; onOpen: () => void; watchlist: { has: (c: string) => boolean; add: (c: string) => void; remove: (c: string) => void }; lhb?: number; live?: { price: number; pct: number }; monsterMode: 'robust' | 'monster' }) {
  const s = r.stock;
  // 实时行情覆盖：荐股卡片头部现价/涨跌幅/破位判断用行情总览那一份最新价
  // （开市时每 10 秒一轮；页面切到后台会暂停、切回可见立刻补拉，见 data/store.tsx），计划价（买入/目标/止损）保持不变
  const livePrice = live && Number.isFinite(live.price) ? live.price : s.price;
  const livePct = live && Number.isFinite(live.pct) ? live.pct : s.pct;
  const f = r.forecast;
  const b = r.backtest;
  const m = r.monster;
  const watched = watchlist.has(s.code);
  const sellSignalShort = shortText(r.sell.signal, 14);
  const mvYi = Number.isFinite(s.totalMv) ? s.totalMv / 1e8 : NaN;
  // 【过期门】r.entry / r.sell 是荐股那一刻的快照；详情页每次打开都按最新K线实时重算，
  // 隔天（或没记时间的旧批次）两边必然分叉 —— 2026-10-12 实抓巨力索具 002342：
  // 卡片「现在可以买 7.39」vs 详情页「别追高，等回踩 6.77」，同一只票两个页结论相反。
  // ⇒ 跨自然日的快照一律判过期：徽章/三句话/价位区整体降级为「看详情页」，不给价、不给动作词。
  const stale = entryStaleOf(r.generatedAt);
  const genDay =
    Number.isFinite(r.generatedAt as number) && (r.generatedAt as number) > 0
      ? ymdLocalOf(r.generatedAt as number)
      : '';
  // 人话三句话用实时价生成：卡片报头是 10 秒轮询的实时价，而 r.stock.price 是荐股那一刻的快照，
  // 用快照价会说出「现价 26.29 元别追」而报头写着 26.35 —— 同一张卡片两个现价。
  const plain = plainCardOf({ ...r, stock: { ...r.stock, price: livePrice } }, { stale });
  // 进场提示（交易员视角·四态）：直接进场 / 回踩低吸 / 破位观望 / 观望；均带支撑出处说明
  // 结论徽章：与个股详情页共用同一个 entryBannerOf，两页口径不可能打架
  const entryBanner: EntryBanner = stale
    ? {
        cls: 'hold',
        label: '荐股结论已过期',
        tone: 'dim',
        desc: genDay
          ? '荐股生成于 ' + genDay + '，今天的形态可能已变化 —— 点开看详情页的最新参考'
          : '这批荐股没记生成时间（旧版本），进出场以详情页实时重算为准',
        hint:
          '荐股结论基于生成那一刻的行情快照；隔了交易日之后均线/支撑/买卖点都可能不同。' +
          '过期后本卡不再给任何买入价与动作词，进出场一律以详情页实时重算为准。',
        showPrice: false
      }
    : entryBannerOf(r.entry, livePrice);
  // 徽章上那句「XX 价」的名字必须取自 entryRowsOf（与下方价位区同一个真源）——
  // 原来徽章硬写「买入价」、价位区叫「回踩买点」，同一张卡片同一个 21.36 两个名字
  // （2026-10-09 实跑：水羊股份 300740 徽章「买入价 21.36」+ 价位区「回踩买点 21.36」）。
  const entryRows = entryRowsOf(r.entry, livePrice);
  /* 放宽轮次放进来的票：条件门槛（3/4）在这一轮是被跳过的，所以「条件 2/4」与
     同卡行动徽章（可能写「现在可以买」）会读出两个相反的信号。
     这里只负责把"已放宽"讲出来，判定阈值一个字不动。 */
  const looseRelaxed = isLooseRelaxed(r);
  return (
    <div className="rec-card">
      <div className="rec-head">
        <div className="rec-rank">{rank}</div>
        <div className="rec-name">
          <div>
            <b>{s.name}</b>
            <span style={{ color: 'var(--text-dim)', marginLeft: 6, fontSize: 12 }}>{s.code}</span>
            {r.policyTheme && <em className="rec-theme">{r.policyTheme}</em>}
          </div>
        </div>
        <div className="rec-score" style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
          <span className="rec-score-num" style={{ fontSize: 15 }}>{r.total}</span>
          <span className="rec-score-label">综合分</span>
        </div>
      </div>

      <div className="rec-quote">
        <span className={trendClass(livePct)} style={{ fontSize: 15, fontWeight: 700 }}>
          {fmtPrice(livePrice)}
        </span>
        <span className={trendClass(livePct)}>{fmtPct(livePct)}</span>
        {/* 缺值项整项隐藏：原来换手摆 "--"、PE 取不到直接写成「亏损」（把没数据说成公司亏损） */}
        <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
          成交 {fmtBig(s.amount)}
          {Number.isFinite(s.turnover) && <span> · 换手 {s.turnover.toFixed(1) + '%'}</span>}
          {Number.isFinite(s.pe) && <span> · {s.pe > 0 ? 'PE ' + s.pe.toFixed(1) : '亏损'}</span>}
        </span>
      </div>

      {/* 五维评分条形（设计基线 §3.1）：数据 = RecommendResult.factors 真源——
          技术 techScoreOf（样本内实测符号定案，probe-factors 复算）
          资金 moneyScoreOf（主力净流入+换手/量比）· 政策 policyScoreOf（行业政策热度+板块涨幅）
          公司 companyScoreOf（PE/PB/流动性/市值）· 位置 positionScoreOf（250日分位）。
          无值整行置灰不编数。 */}
      <FactorBars factors={r.factors} />

      {entryBanner && (
        <div className={'entry-banner entry-' + entryBanner.cls}>
          <span className="entry-banner-badge">{entryBanner.label}</span>
          {/* 破位档/观望档不给买入价：徽章上写着"别碰/别买"，再挂一个红色买入价就是自相矛盾 */}
          {entryBanner.showPrice && (
            <span className="entry-banner-price">{entryRows[0]?.label ?? '买入价'} {fmtPrice(r.entry.entryRef)}</span>
          )}
          <span className="entry-banner-desc" title={entryBanner.hint}>{entryBanner.desc}</span>
        </div>
      )}

      {/* 今日封涨停的前瞻提示：明日若一字板则实际买不进（与 recSettle「买不到」口径同源） */}
      <SealNote s={s} price={livePrice} />

      {/* 【卡098 活4】人话三句：标签收进页面顶部图例（见 .rec-legend），卡内只留 ①②③。
          背景：8 张卡把「为什么买 / 何时买 / 何时卖」各印 8 遍 —— 三句话是**同一套模板**，
          复读 8 次不增加信息，只把每张卡的可读区往下推。判据：同一模板标签全页 ≤1 次。
          ⚠️ 结论句本身一个字没动（plain.why/when/exit 原样输出），删的只是重复标签。 */}
      <div className="plain-card">
        <div className="plain-row">
          <span className="plain-k" title={stale ? '当时为什么推荐' : entryBanner.cls === 'go' ? '为什么买' : '为什么先不买'}>①</span>
          <span className="plain-v">{plain.why}</span>
        </div>
        <div className="plain-row">
          <span className="plain-k" title="何时买">②</span>
          <span className="plain-v">{plain.when}</span>
        </div>
        <div className="plain-row">
          <span className="plain-k" title="何时卖">③</span>
          <span className="plain-v">{plain.exit}</span>
        </div>
      </div>

      {/* 丁元英框架：倒推验证条件满足度 + 盈亏比
          ⚠️ 颜色按 A 股口径：条件满足（偏多）= 涨色 var(--up)，不满足 = 跌色 var(--down)。
          原来硬编码 #2ecc71(绿) 表示满足、#e74c3c(红) 表示不满足 —— 与全项目唯一口径相反
          （styles.css：`.ok{color:var(--up)}` / `.bad{color:var(--down)}`），
          普通股民按 A 股读色会把"条件满足"读成"不行"（2026-10-14 巡检）。 */}
      {r.conditions && (
        <div style={{ display: 'flex', gap: 8, fontSize: 12, opacity: 0.85, margin: '6px 0' }}>
          {/* 「条件 3/4」是裸分数：conditionsCheck 已算好 4 条人话明细（技术面/资金面/位置面/量能面
              各满足没满足），不挂出来用户只知道个数字、不知道差哪一条 —— 明细就此一处消费。 */}
          <span
            style={{ background: r.conditions.pass ? 'rgba(239,83,80,0.12)' : 'rgba(38,166,154,0.12)', color: r.conditions.pass ? 'var(--up)' : 'var(--down)', padding: '2px 8px', borderRadius: 4 }}
            title={
              '半个月涨 15% 要满足的 ' + r.conditions.total + ' 个条件：' + r.conditions.details.join('；') +
              /* 候选不足时这一批是放宽放进来的（3/4 门槛跳过）：不明说，同一张卡片上
                 红字的「现在可以买」和绿字的「条件 2/4」就是两个相反的信号（2026-10-20 巡检）。 */
              (looseRelaxed ? '　（本批候选不足，这条门槛已放宽，没到 3/4 也放进来）' : '')
            }
          >
            条件 {r.conditions.passed}/{r.conditions.total}
            {looseRelaxed && ' · 门槛已放宽'}
          </span>
          {r.riskReward && (
            <span style={{ background: 'rgba(52,152,219,0.15)', color: '#3498db', padding: '2px 8px', borderRadius: 4 }}>
              盈亏比 {r.riskReward}:1
            </span>
          )}
        </div>
      )}

      {/* 「三个数字」这一块删掉：买入价/目标价/止损价与下方 entry-grid、sell-grid 完全同值，
          同一张卡片里 6 个数字重复 3 个，且同一个价还叫两个名字（回踩买点 / 买入价） */}
      <div className="rec-main2">
        {stale ? (
          <div
            style={{
              gridColumn: '1 / -1',
              padding: '10px 12px',
              border: '1px dashed var(--border)',
              borderRadius: 8,
              color: 'var(--text-dim)',
              fontSize: 12
            }}
          >
            荐股当时{genDay ? '（' + genDay + '）' : ''}的买入/卖出参考已过期 —— 均线、支撑、买卖点每个交易日都会变。
            点开这张卡看<b style={{ color: 'var(--text)' }}>详情页实时重算</b>的最新进出场参考。
          </div>
        ) : (
          <>
            <div className="entry-box">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="entry-tag">{r.entry.tag}</span>
              </div>
              {/* 价位行一律取 entryRowsOf（与个股详情页同一个真源），不再自己手写「买入价/支撑位」格：
                  原来手写会踩两个坑（2026-09-30 实抓）：
                  ① pullback 档 entryRef === support → 同一格里「买入价 1228.10 / 支撑位 1228.10」，同一个数说两遍；
                  ② 观望/破位档徽章写着"别买"，下面照样挂「支撑位 11.48 / 止损参考 10.69」两个价（详情页同档一个都不给）；
                  ③ 同一价位两页两个名字：详情页叫「加仓价」、卡片叫「支撑位」。 */}
              <div className="entry-grid">
                {entryRows.map((row) => (
                  <div key={row.label} title={row.hint}>
                    <i>{row.label}</i>
                    <b
                      style={{
                        color:
                          row.tone === 'up'
                            ? 'var(--up)'
                            : row.tone === 'down'
                              ? 'var(--down)'
                              : /^\d/.test(row.value)
                                ? undefined
                                : 'var(--text-dim)',
                        fontSize: /^\d/.test(row.value) ? undefined : 12
                      }}
                    >
                      {row.value}
                    </b>
                  </div>
                ))}
              </div>
            </div>

            <div className="sell-box">
              <div className="sell-head">
                <span className="sell-title">卖出参考</span>
                <span className={'verdict verdict-' + r.verdict.cls}>{r.verdict.label}</span>
              </div>
              {/* 顺序按价位从低到高：止盈参考（最低）必须排在第一目标之前。
                  原来卡片把它排在第二目标之后 → 同一张卡片读作「1290.63 卖一半 / 1375.47 全卖 / 1270.77 先兑现」，
                  最低的价排在最后，读成"卖一半之后才兑现"，而详情页已经按价位排好（两页两种顺序） */}
              <div className="sell-grid">
                <div>
                  <i>止盈参考</i>
                  <b>{fmtPrice(r.sell.stopUp)}</b>
                </div>
                <div>
                  <i>第一目标</i>
                  <b style={{ color: 'var(--up)' }}>{fmtPrice(r.sell.target)}</b>
                </div>
                <div>
                  <i>第二目标</i>
                  <b style={{ color: 'var(--up)' }}>{fmtPrice(r.sell.target2)}</b>
                </div>
              </div>
              {sellSignalShort && (
                <div className="sell-signal" style={{ fontSize: 12 }} title={r.sell.signal}>
                  {sellSignalShort}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      <details className="rec-more">
        <summary>
          专业数据（信号回测 · 妖股因子 · 目标位）{r.money.note && <span style={{ marginLeft: 6 }}>{r.money.note}</span>}
        </summary>
      <div className="forecast-box" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {/* 悬停长解释去掉（项目口径：不负责教学）；「历史频率」改成一眼读懂的「10日上涨」 */}
          {f && (
            <span className="forecast-title" style={{ flex: 'none' }}>
              10日上涨 <b className={trendClass(f.p10 - 50)}>{f.p10}%</b>
              <span style={{ color: 'var(--text-dim)' }}> · 20日 {f.p20}%</span>
              <span className="forecast-targets" style={{ color: 'var(--text-dim)' }}>
                {' '}区间 {fmtPrice(f.target10[0])}~{fmtPrice(f.target10[1])}（{fmtPct((f.target10[1] / s.price - 1) * 100)}）
              </span>
            </span>
          )}
          {b ? (
            <span className="bt-box" style={{ padding: '2px 8px', fontSize: 12, flex: 'none' }}>
              信号胜率 3日 <b>{b.win3}%</b> · 5日 <b>{b.win5}%</b> · 10日{' '}
              <b className={trendClass(b.win10 - 70)}>{b.win10}%</b>
              {/* 20日胜率缺样本时整项隐藏，不摆 "--%" */}
              <span style={{ color: 'var(--text-dim)' }}>
                {Number.isFinite(b.win20) && (
                  <>
                    {' · '}20日 <b className={trendClass(b.win20 - 70)}>{b.win20}%</b>
                  </>
                )}
                {' '}· 大涨≥8%占 <b className={trendClass(b.bigGain10 - 25)}>{b.bigGain10}%</b>（{b.samples}
                样本 · 次日开盘买·已扣{ROUND_TRIP_COST.toFixed(3)}%）
              </span>
            </span>
          ) : (
            <span className="bt-box" style={{ padding: '2px 8px', fontSize: 12, flex: 'none', color: 'var(--text-dim)' }}>
              信号胜率 <b style={{ color: 'var(--warn)' }}>样本不足</b>
              （该信号历史上出现不足 {BT_MIN_SAMPLES} 次，不足以判断，故不报数字）
            </span>
          )}
        </div>

      {/* 妖股/主升候选因子（右侧确认：涨停记忆·连板·竞价强度·市值；竞价条件盘中为开盘快照近似）。
          稳健模式（默认）整块隐藏：妖股因子是"追强"信息，与主信号"低位反弹"方向相反，
          不显示就不存在"这票为什么被推"的误读；打开显示时也仅是参考，不参与打分排序。 */}
      {monsterMode === 'monster' && (
      <div className="monster-box" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
        <span style={{ color: 'var(--text-dim)' }}>
          {/* 「—」是空值噪声（项目口径：拿不到数据整项隐藏）；且普通股民看不懂一个横杠是"有"还是"没有" */}
          3日涨停 <b className={m.zt3 ? 't-up' : ''}>{m.zt3 ? '有' : '无'}</b>
          {m.lianban > 0 && <span className="lhb-badge" style={{ marginLeft: 6 }}>连板 {m.lianban}</span>}
          {m.lianban === 0 && <span style={{ marginLeft: 6 }}>未连板</span>}
        </span>
        {/* 缺值项整项隐藏，不摆 "--"；「（竞价时点）」的悬停解释属于教学，去掉 */}
        <span style={{ color: 'var(--text-dim)' }}>
          {Number.isFinite(m.openPct) && <span>开盘 {(m.openPct >= 0 ? '+' : '') + m.openPct.toFixed(1) + '%'}</span>}
          {Number.isFinite(m.bidTurn) && <span> · 换手 {m.bidTurn.toFixed(1) + '%'}</span>}
          {Number.isFinite(m.bidRatio) && <span> · 委比 {(m.bidRatio >= 0 ? '+' : '') + m.bidRatio.toFixed(0) + '%'}</span>}
          {Number.isFinite(mvYi) && <span> · 市值 {mvYi.toFixed(0) + '亿'}</span>}
        </span>
        {lhb !== undefined && (
          <span className="lhb-badge" style={{ marginLeft: 'auto', flex: 'none' }}>
            昨日龙虎榜 {lhb >= 0 ? '净买' : '净卖'} {fmtBig(Math.abs(lhb))}
          </span>
        )}
      </div>
      )}
      </details>

      <div className="rec-actions">
        <button className="btn btn-sm" onClick={onOpen}>
          查看详情
        </button>
        <button
          className={'btn btn-sm ' + (watched ? 'btn-ghost' : '')}
          onClick={() => (watched ? watchlist.remove(s.code) : watchlist.add(s.code))}
        >
          {watched ? '已加自选 ✓' : '加自选'}
        </button>
      </div>
    </div>
  );
}
