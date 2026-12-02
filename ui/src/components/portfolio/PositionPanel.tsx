/* 持仓监控页 —— 「我买了这几只，现在该不该走」。
 *
 * 【这一页为什么存在（2026-10-01 用户问题链的最后一环）】
 *   用户原话：「在有限资金内我不可能全部去买，肯定会去挑几个，这个挑的策略和动作如何做到完美」。
 *   前几轮的答案已经确定：**挑本身没有能力**（scripts/probe-unverified.mjs：技术分反着排更好、
 *   未验证三层权重拿掉后两段同向改善）→ "挑得更准"这条路走到头了。
 *   能真正改善结果的只剩两头：买之前管住仓位（风控页 RiskPanel）、**买之后管住离场（本页）**。
 *   本页与"信号准不准"完全无关 —— 它是纪律，不是预测。
 *
 * 【与风控页的分工（不许重叠）】
 *   · 风控页 = 买之前：这批候选各买多少股、亏到哪走（picks 由荐股页交接）。
 *   · 本页   = 买之后：我已经买了的票，现价多少、浮亏多少、该不该按止损走。
 *   两页数据来源不同（一个来自荐股名单，一个来自用户自己录入），但**都用同一份行情**。
 *
 * 【唯一真源】止损判定、浮盈亏、级别、护栏全部来自 `lib/portfolio.ts`（全项目唯一定义）。
 *   本页**不自己算**这些数 —— 否则会出现"页面说没跌破、模块说跌破了"两个数字打架。
 *
 * 【诚实线（本项目铁律，必须写在界面上）】
 *   ① 触发止损 ≠ 事后一定更低。这是纪律执行，不是预测。
 *   ② 跌停/停牌卖不出去 → "已跌破止损"是事实，"能不能卖掉"是另一件事。
 *   ③ 不做网格/加仓/摊平建议：没有优势的前提下加仓只会放大风险。
 *   ④ 本页不预测涨跌、不提高胜率。它只保证"一次判断失误不致命"。
  */
import { Field } from './positionParts';
import { yuan, yuanSigned, pct, tone, draftFromPick, EMPTY_DRAFT } from './positionStore';
import { fmtSmart } from '../../utils/format';
import { cushionText, pnlText } from '../../lib/humanize';
import { usePositionMonitor } from './usePositionMonitor';
import { PositionBoundary } from './positionParts';
import { LocalBackupBar } from '../common/LocalBackupBar';

export { PositionBoundary };

export function PositionPanel() {
  /* 运行逻辑全部在 usePositionMonitor（P2-4 拆分）：本组件只做渲染。 */
  const {
    picks,
    openStock,
    stocks,
    updatedAt,
    positions,
    setPositions,
    draft,
    setDraft,
    errors,
    setErrors,
    flash,
    setFlash,
    movingId,
    setMovingId,
    moveTo,
    setMoveTo,
    capital,
    extra,
    setExtra,
    askedRef,
    liveMap,
    summary,
    states,
    resolveCode,
    applyIdentify,
    submit,
    edit,
    remove,
    clearAll,
    moveStopTo,
    suggestStop,
    stopped,
    near
  } = usePositionMonitor();
  return (
    <div className="position-page v2-scope">
      {/* ── 标题与定位 ── */}
      <div className="panel" style={{ marginTop: 0 }}>
        <div className="panel-title">
          <span className="bar" />
          我的持仓（买之后该不该走）
        </div>
        <div className="panel-desc" style={{ marginBottom: 8 }}>
          风控页管「买之前买多少」，这一页管「买之后什么时候走」。把实际买入的票填进来，
          它会盯着现价、算浮亏、到止损就提醒你。这一页<b>不预测涨跌</b>，它只管纪律。
        </div>

        {/* 整批清空（逃生口）：防腰斩护栏会拦住"一步清空 ≥5 只"，这里给一个显式、带确认的入口。
            删单只仍用每行的「删除」，不受影响。 */}
        {positions.length > 0 && (
          <div style={{ textAlign: 'right', margin: '2px 0 8px' }}>
            <button
              type="button"
              className="pos-op pos-del"
              title="清空本页全部持仓（不可恢复；只想删某一只请用每行「删除」）"
              onClick={() => {
                if (window.confirm('确定清空全部 ' + positions.length + ' 只持仓？此操作不可撤销。')) clearAll();
              }}
            >
              清空持仓
            </button>
          </div>
        )}

        {/* ── 警示条：有票跌破/接近止损时挡在最上面 ── */}
        {summary.stoppedCount > 0 && (
          <div
            style={{
              border: 'none',
              borderLeft: '3px solid var(--down)',
              borderRadius: 8,
              background: 'rgba(38,166,154,0.05)',
              padding: '9px 12px',
              marginBottom: 10,
              fontSize: 13,
              lineHeight: 1.7
            }}
          >
            <b style={{ color: 'var(--down)' }}>
              有 {summary.stoppedCount} 只已跌破止损价
            </b>
            <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 3 }}>
              {stopped.map((s) => s.p.name + '（' + s.p.code + '）').join('、')}
              —— 按纪律应当离场。这是<b>执行纪律</b>，不是预测"后面还会跌"；
              跌破止损后立刻反弹也是常事。真正的问题是：不止损的那一次，会把前面十次的利润全亏掉。
            </div>
          </div>
        )}
        {summary.stoppedCount === 0 && summary.nearCount > 0 && (
          <div
            style={{
              border: 'none',
              borderLeft: '3px solid var(--warn)',
              borderRadius: 8,
              background: 'rgba(224,182,76,0.05)',
              padding: '9px 12px',
              marginBottom: 10,
              fontSize: 13,
              lineHeight: 1.7
            }}
          >
            <b style={{ color: 'var(--warn)' }}>有 {summary.nearCount} 只已接近止损价</b>
            <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 3 }}>
              {/* 距止损取不到就只留名字，不摆 "--%" */}
              {near
                .map(
                  (s) =>
                    s.p.name +
                    (Number.isFinite(s.s.toStopPct)
                      ? '（距止损 ' + s.s.toStopPct.toFixed(2) + '%' +
                        (cushionText(s.s.toStopPct) ? ' · ' + cushionText(s.s.toStopPct) : '') +
                        '）'
                      : '')
                )
                .join('、')}
              —— 提前想好跌破就走，不要等到破了再临场决定。
            </div>
          </div>
        )}
      </div>

      {/* ── 总账 ── */}
      <div className="panel pos-ledger-panel">
        <div className="panel-title">
          <span className="bar" />
          持仓总账
        </div>
        {positions.length === 0 ? (
          <div className="empty" style={{ padding: '14px 12px' }}>
            还没有持仓记录 —— 在下面把实际买入的票填进来。
            <div style={{ fontSize: 12, marginTop: 4, color: 'var(--text-faint)' }}>
              没有持仓也是好事：这一页的作用是让你"少亏"，不是让你"多买"。
            </div>
          </div>
        ) : (
          <>
            <div className="verify-grid" style={{ marginTop: 8 }}>
              <div className="verify-card">
                <div className="verify-title">浮动盈亏</div>
                <div className="verify-body">
                  <div className="verify-row">
                    <span>当前市值</span>
                    <b>{Number.isFinite(summary.value) ? `${yuan(summary.value)} 元` : '待行情'}</b>
                  </div>
                  <div className="verify-row">
                    <span>投入成本</span>
                    <b>{yuan(summary.cost)} 元</b>
                  </div>
                  <div className="verify-row">
                    <span>浮动盈亏</span>
                    <b className={tone(summary.pnl)}>
                      {Number.isFinite(summary.pnl)
                        ? `${yuanSigned(summary.pnl)} 元${
                            Number.isFinite(summary.pnlPct)
                              ? `（${pct(summary.pnlPct)}）`
                              : '（部分缺行情）'
                          }`
                        : '待行情'}
                    </b>
                    {/* 任务卡107 · M2：人话翻译（盈利/亏损都翻，不只翻赚钱那侧） */}
                    {Number.isFinite(summary.pnl) && (
                      <em className="tv-hint" style={{ marginLeft: 6 }}>
                        {pnlText(summary.pnl)}
                      </em>
                    )}
                  </div>
                  <div className="verify-note">
                    持仓 {summary.count} 只
                    {summary.stoppedCount > 0 ? ' · 已跌破 ' + summary.stoppedCount + ' 只' : ''}
                    {summary.nearCount > 0 ? ' · 接近止损 ' + summary.nearCount + ' 只' : ''}
                    {Number.isFinite(summary.cost) && summary.cost > 0
                      ? ' · 占总资金 ' + ((summary.cost / capital) * 100).toFixed(1) + '%'
                      : ''}
                  </div>
                </div>
              </div>
              <div className="verify-card">
                <div className="verify-title">这些数字怎么来的</div>
                <div className="verify-body">
                  <div style={{ fontSize: 12, lineHeight: 1.75 }}>
                    · 浮动盈亏 =（现价 − 实际买入价）× 实际股数，用的是<b>你填的真实成交价</b>，
                    不是参考价。
                    <br />· 组合盈亏% = 市值 ÷ 成本 − 1，<b>只有取到行情的持仓才计入</b> ——
                    取不到行情的按"未知"单列，不按 0 算（否则浮亏会被稀释，看着亏得比实际少）。
                  </div>
                  <div className="verify-note">
                    {/* 拿不到刷新时间就整句不摆（不输出「行情刷新时间：——」这种空值噪声） */}
                    {updatedAt && <>行情刷新时间：{fmtSmart(updatedAt)}</>}
                    （交易时段约 10 秒一次，非交易时段 60 秒）
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* ── 逐只状态 ── */}
      {positions.length > 0 && (
        <div className="panel pos-list-panel">
          <div className="panel-title">
            <span className="bar" />
            逐只状态
          </div>
          <div className="panel-desc" style={{ marginBottom: 8 }}>
            判定规则全项目只在 <code>lib/portfolio.ts</code> 定义一次，页面只负责显示。
            止损判定用 <b>现价 ≤ 止损价</b>（等于即算触发 —— 差一分钱漏报止损是灾难性错误）。
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ color: 'var(--text-dim)', fontSize: 12 }}>
                  <th style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>股票</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>买入价</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>现价</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>浮盈亏</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>止损价</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>距止损</th>
                  <th style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>状态</th>
                  <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {states.map(({ p, s }) => {
                  const stopFlag = s.level === 'stop';
                  const nearFlag = s.level === 'near';
                  return (
                    <tr
                      key={p.id}
                      style={{
                        borderTop: '1px solid var(--border)',
                        background: stopFlag ? 'rgba(38,166,154,0.07)' : nearFlag ? 'rgba(224,182,76,0.06)' : undefined
                      }}
                    >
                      <td style={{ padding: '7px 8px' }}>
                        <b
                          style={{ cursor: 'pointer' }}
                          title="点开看这只的详细行情"
                          onClick={() => {
                            const found = stocks.find((x) => x.code === p.code);
                            if (found) openStock(found);
                          }}
                        >
                          {p.name}
                        </b>{' '}
                        <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{p.code}</span>
                        <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>
                          {p.shares} 股{p.note ? ' · ' + p.note : ''}
                        </div>
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {p.cost.toFixed(2)}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {Number.isFinite(s.price) && s.price > 0 ? s.price.toFixed(2) : ''}
                      </td>
                      <td
                        style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}
                        className={tone(s.pnl)}
                      >
                        {Number.isFinite(s.pnl) ? (
                          <>
                            <b>{yuanSigned(s.pnl)}</b>
                            <div style={{ fontSize: 12 }}>{pct(s.pnlPct)}</div>
                          </>
                        ) : (
                          ''
                        )}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--down)' }}>
                        {/* 没设止损就留空：摆一个「—」是空值噪声（项目口径：拿不到数据整项隐藏） */}
                        {Number.isFinite(p.stopLoss) && p.stopLoss > 0 ? p.stopLoss.toFixed(2) : ''}
                      </td>
                      <td
                        style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}
                        className={tone(Number.isFinite(s.toStopPct) ? s.toStopPct : 0)}
                      >
                        {Number.isFinite(s.toStopPct) ? pct(s.toStopPct) : ''}
                      </td>
                      <td
                        style={{
                          textAlign: 'left',
                          padding: '7px 8px',
                          fontSize: 12,
                          color: stopFlag ? 'var(--down)' : nearFlag ? 'var(--warn)' : 'var(--text-dim)'
                        }}
                      >
                        {s.text}
                      </td>
                      <td style={{ padding: '7px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {s.level === 'profit' && (
                          <button
                            className="btn btn-sm"
                            title={'把止损价从 ' + p.stopLoss.toFixed(2) + ' 移到成本价 ' + p.cost.toFixed(2) + '（保本），之后跌回成本就走，不再亏钱'}
                            onClick={() => moveStopTo(p, p.cost)}
                            style={{ marginRight: 4 }}
                          >
                            移到保本
                          </button>
                        )}
                        {/* 【任务卡095 第11条】摘掉 .btn 基类（它是 !important 的冲突源）：
                            纯 .pos-op = 透明底灰字，hover 才变色，样式只在 portfolio.css */}
                        <button className="pos-op" onClick={() => edit(p)} style={{ marginRight: 4 }} title="修改买入价/股数/止损价">
                          改
                        </button>
                        <button className="pos-op pos-del" onClick={() => remove(p)} title="从持仓里删掉（已卖出时用）">
                          删
                        </button>
                        {movingId === p.id && (
                          <div style={{ marginTop: 4 }}>
                            <input
                              value={moveTo}
                              onChange={(e) => setMoveTo(e.target.value)}
                              placeholder="新止损价"
                              style={{
                                width: 80,
                                background: 'var(--bg-soft)',
                                color: 'var(--text)',
                                border: '1px solid var(--border-light)',
                                borderRadius: 6,
                                padding: '3px 6px',
                                fontSize: 12
                              }}
                            />
                            <button className="btn btn-sm" style={{ marginLeft: 4 }} onClick={() => moveStopTo(p, Number(moveTo))}>
                              确认
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── 录入 / 编辑 ── */}
      <div className="panel pos-form-panel">
        <div className="panel-title">
          <span className="bar" />
          {draft.id ? '修改这一条持仓' : '记一笔持仓'}
        </div>
        {/* 从荐股名单一键带入（有候选名单时才出现） */}
        {picks.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 4 }}>
              从今天的荐股名单里选一只带进来（买入价/止损价会自动填好，你再改成实际成交价）：
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {picks.slice(0, 12).map((p) => (
                <button
                  key={p.code}
                  className="chip"
                  style={{ cursor: 'pointer' }}
                  title={'买入价 ' + p.price.toFixed(2) + ' · 止损 ' + suggestStop(p).toFixed(2)}
                  onClick={() => {
                    setDraft(draftFromPick({ ...p, stopLoss: suggestStop(p) }));
                    setErrors([]);
                  }}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="pos-form">
          <Field
            label="股票代码 / 名称"
            value={draft.code}
            onChange={(v) => setDraft({ ...draft, code: v })}
            onBlur={applyIdentify}
            placeholder="600519 或 贵州茅台"
            hint="记不住代码就直接打名称（如「平安银行」），离开输入框会自动识别成代码"
            width={132}
          />
          <Field label="名称（可留空·自动带出）" value={draft.name} onChange={(v) => setDraft({ ...draft, name: v })} placeholder="贵州茅台" width={118} />
          <Field label="买入价" value={draft.cost} onChange={(v) => setDraft({ ...draft, cost: v })} placeholder="1700.00" suffix="元" />
          <Field label="股数" value={draft.shares} onChange={(v) => setDraft({ ...draft, shares: v })} placeholder="100" suffix="股" />
          <Field label="止损价" value={draft.stopLoss} onChange={(v) => setDraft({ ...draft, stopLoss: v })} placeholder="1564.00" suffix="元" />
          <Field label="备注（可留空）" value={draft.note} onChange={(v) => setDraft({ ...draft, note: v })} placeholder="荐股第 2 只" width={130} />
          <button className="btn btn-primary" onClick={submit}>
            {draft.id ? '保存修改' : '加入持仓'}
          </button>
          {draft.id && (
            <button className="btn" onClick={() => { setDraft(EMPTY_DRAFT); setErrors([]); }}>
              取消
            </button>
          )}
          {flash && <span style={{ fontSize: 12, color: 'var(--up)' }}>{flash}</span>}
        </div>

        {errors.length > 0 && (
          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--warn)', lineHeight: 1.7 }}>
            {errors.map((e, i) => (
              <div key={i}>· {e}</div>
            ))}
          </div>
        )}

        <div className="verify-note" style={{ marginTop: 8 }}>
          持仓记录存在本机浏览器（不上传任何地方），下次打开还在。
          股数必须是 100 的整数倍 —— A 股按手交易，这一点在录入时就会拦住。
        </div>
        <LocalBackupBar />

        {/* ── 说明下沉（任务卡086 修复 085 漏改）：原文一字未删，只从表单上方移到下方
             并默认收起，首屏让给录入区 ── */}
        <details className="tj-notes pos-form-notes">
          <summary>怎么填 · 填错会怎样（点开看）</summary>
          <div className="tj-notes-body">
            <div className="panel-desc" style={{ marginBottom: 8 }}>
              填<b>实际成交价</b>和<b>实际股数</b>（不是参考价）。止损价填你决定"跌到这里就走"的价位
              —— 它必须<b>低于买入价</b>，否则一买入就等于已触发止损。
              <br />
              第一栏<b>代码或名称都行</b>：记不住代码就直接打「平安银行」，离开输入框会自动识别，「名称」栏也会自动带出来。
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}

/** 持仓页尾部「这一页能做到和做不到的」——**从 PositionPanel 里搬出来单独导出**，
 *  由 App 在影子账户/交易日志之后渲染，落到持仓页最末（任务卡086）。
 *  为什么不在 PositionPanel 内部：交易日志挂在 PaperAccountPanel（兄弟组件），
 *  同一父级才能排到它后面；用 CSS order 无效（父级不是 flex）。
 *  文案一字未动，只把外框换成 <details> 默认收起、标题留「务必看」+ 首次使用角标。 */
