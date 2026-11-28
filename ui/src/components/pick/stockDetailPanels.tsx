/* 个股详情展示面板 —— 自 StockDetail 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useState, type ReactNode } from 'react';
import { fmtBig, fmtPrice, rsiWord, trendClass } from '../../utils/format';
import { SealNote } from '../common/SealNote';
import { entryRowsOf, entryStepsOf, type IntradayPlan } from '../../lib/recommend';
import { loadFlowSnapshotCached, type FlowSnapshot } from '../../lib/fundFlowSnapshot';
import type { MoneyFlowItem } from '../../data/api';
import type { StockRow } from '../../types';
import type { DetailPlan, IntradayView, SellView, TechView } from './useStockDetail';

/* 技术指标（日线）：先说状态（走势怎么样），行动结论在下方「买卖时机参考」 */
export function TechIndicatorsPanel({ tech, tradePlan }: { tech: TechView | null; tradePlan: DetailPlan | null }) {
  return (
    <div className="panel" style={{ marginTop: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <h4 className="panel-title" style={{ margin: 0 }}>
          <span className="bar" />
          技术指标（日线）
        </h4>
        {/* 技术评级归这里：它回答"技术面怎么样"，
            与下方「买卖时机参考」回答的"今天能不能动手"是两个不同问题，先状态后行动 */}
        {tradePlan && (
          <span
            className={'verdict verdict-' + tradePlan.verdict.cls}
            title={'技术面评级依据：' + tradePlan.verdict.reason}
          >
            技术面 · {tradePlan.verdict.label}
          </span>
        )}
      </div>
      {tech ? (
        <div className="ind-chips">
          <div className="ind-chip">
            <div className="ic-label">MA5 / MA10</div>
            <div className="ic-value">
              {fmtPrice(tech.ma5)} / {fmtPrice(tech.ma10)}
            </div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">MA20 / MA60</div>
            <div className="ic-value">
              {fmtPrice(tech.ma20)} / {fmtPrice(tech.ma60)}
            </div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">MACD 金叉/死叉</div>
            <div className={'ic-value ' + (tech.macdCross === 'gold' ? 'ok' : tech.macdCross === 'death' ? 'bad' : '')}>
              {tech.macdCross === 'gold' ? '金叉' : tech.macdCross === 'death' ? '死叉' : '无交叉'}
            </div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">DIF / DEA</div>
            <div className="ic-value">
              {tech.dif.toFixed(3)} / {tech.dea.toFixed(3)}
            </div>
          </div>
          {Number.isFinite(tech.rsi) && (
            <div className="ind-chip">
              <div className="ic-label">RSI(14)</div>
              <div className="ic-value">
                {tech.rsi.toFixed(1)}
                <i className="hint">{rsiWord(tech.rsi)}</i>
              </div>
            </div>
          )}
          <div className="ind-chip">
            <div className="ic-label">KDJ K / D / J</div>
            <div className="ic-value">
              {tech.kVal.toFixed(1)} / {tech.dVal.toFixed(1)} / {tech.jVal.toFixed(1)}
            </div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">均线多头排列</div>
            <div className={'ic-value ' + (tech.maAlign ? 'ok' : 'bad')}>{tech.maAlign ? '是' : '否'}</div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">站上 MA20 / MA60</div>
            <div className="ic-value">
              {tech.aboveMa20 ? '是' : '否'} / {tech.aboveMa60 ? '是' : '否'}
            </div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">放量突破20日高</div>
            <div className={'ic-value ' + (tech.breakHigh ? 'ok' : '')}>{tech.breakHigh ? '是' : '否'}</div>
          </div>
          <div className="ind-chip">
            <div className="ic-label">涨跌停状态</div>
            <div className={'ic-value ' + (tech.limitState === 'up' ? 'ok' : tech.limitState === 'down' ? 'bad' : '')}>
              {tech.limitState === 'up' ? '涨停' : tech.limitState === 'down' ? '跌停' : '正常'}
            </div>
          </div>
        </div>
      ) : (
        <div className="chart-loading" style={{ height: 60 }}>
          指标计算中…
        </div>
      )}
    </div>
  );
}

/* 资金动向：主力/超大单净流入（最近交易日）+ 融资融券 + 北向持股。
   三块都在回答「钱往哪走」，但数据源和口径完全不同，所以分组显示、各带数据日期：
   · 主力净流入 = 当日逐笔大单（T 日收盘即有）
   · 融资融券   = 两融余额（T+1 披露，日期必然比上面晚一天）
   · 北向持股   = 沪深港通持股（按月更新，实测滞后 3~4 周）
   ⚠️ 不分组、不标日期，用户会把三个不同时点的数字当成同一天看。 */
function FlowSubHead({ label, asOf, note }: { label: string; asOf: string; note?: string }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'baseline',
        gap: 8,
        margin: '12px 0 6px',
        fontSize: 12,
        color: 'var(--text-faint)'
      }}
    >
      <span style={{ color: 'var(--text-dim)' }}>{label}</span>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{asOf || '日期未知'}</span>
      {note && <span style={{ color: 'var(--warn)' }}>{note}</span>}
    </div>
  );
}

export function MoneyFlowPanel({ mf, code }: { mf: MoneyFlowItem | null; code: string }) {
  /* 资金层快照（引擎产物）：读不到就是没有，不兜底成 0。
     整个详情抽屉共用一份缓存，见 fundFlowSnapshot.loadFlowSnapshotCached。 */
  const [flow, setFlow] = useState<FlowSnapshot | null>(null);
  useEffect(() => {
    let alive = true;
    loadFlowSnapshotCached().then((v) => {
      if (alive) setFlow(v);
    });
    return () => {
      alive = false;
    };
  }, []);

  const mg = flow ? flow.margin.rows.get(code) ?? null : null;
  const nb = flow ? flow.north.rows.get(code) ?? null : null;
  /* 主力资金来自当日盘口，两融/北向来自引擎快照 —— 三个独立数据源。
     【2026-10-26 修】外层原先写 `mf && Number.isFinite(mf.mainNet) && <MoneyFlowPanel/>`，
     等于主力资金接口一失败，两融和北向陪着一起消失。数据源互不相关，不该互相拖累。 */
  const hasMain = !!mf && Number.isFinite(mf.mainNet);
  if (!hasMain && !mg && !nb) return null;

  /* 缺值不摆占位符（项目口径：A16/A25 —— 破折号是空值噪声，用户分不清
     「没有数据」和「数据是 0」）。整项隐藏，分组头也只在有项时出现。 */
  const mgChips: { label: string; node: ReactNode }[] = [];
  if (mg) {
    if (mg.fin != null) mgChips.push({ label: '融资余额', node: <div className="ic-value">{fmtBig(mg.fin)}</div> });
    if (mg.netBuy != null) {
      mgChips.push({
        label: '融资净买入',
        node: (
          <div
            className="ic-value"
            style={{ color: mg.netBuy === 0 ? undefined : mg.netBuy > 0 ? 'var(--up)' : 'var(--down)' }}
          >
            {fmtBig(mg.netBuy)}
            <i className="hint">{mg.netBuy > 0 ? '杠杆在加' : '杠杆在撤'}</i>
          </div>
        )
      });
    }
    if (mg.chg3d != null) {
      mgChips.push({
        label: '融资余额 3日',
        node: (
          <div
            className="ic-value"
            style={{ color: mg.chg3d === 0 ? undefined : mg.chg3d > 0 ? 'var(--up)' : 'var(--down)' }}
          >
            {(mg.chg3d > 0 ? '+' : '') + mg.chg3d.toFixed(2) + '%'}
          </div>
        )
      });
    }
    if (mg.buyRatio != null) {
      mgChips.push({ label: '融资买入占比', node: <div className="ic-value">{mg.buyRatio.toFixed(1) + '%'}</div> });
    }
  }

  const nbChips: { label: string; node: ReactNode }[] = [];
  if (nb) {
    if (nb.ratio != null) {
      nbChips.push({
        label: '占流通股',
        node: (
          <div className="ic-value">
            {nb.ratio.toFixed(2) + '%'}
            <i className="hint">{nb.mutualType === '001' ? '沪股通' : nb.mutualType === '003' ? '深股通' : ''}</i>
          </div>
        )
      });
    }
    if (nb.mcap != null) nbChips.push({ label: '持股市值', node: <div className="ic-value">{fmtBig(nb.mcap)}</div> });
    if (nb.chgRate != null) {
      nbChips.push({
        label: '持股数较上期',
        node: (
          <div
            className="ic-value"
            style={{ color: nb.chgRate === 0 ? undefined : nb.chgRate > 0 ? 'var(--up)' : 'var(--down)' }}
          >
            {(nb.chgRate > 0 ? '+' : '') + nb.chgRate.toFixed(2) + '%'}
          </div>
        )
      });
    }
  }

  return (
    <div className="panel" style={{ marginTop: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <h4 className="panel-title" style={{ margin: 0 }}>
          <span className="bar" />
          资金动向
        </h4>
        {hasMain && mf && (
          <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>{mf.date} 收盘</span>
        )}
      </div>
      {/* 【2026-11-03 甲方：都挤左边，右边空那么大】重排为三列均分整行：
          主力 / 融资融券 / 北向 各占一列（mf-grid），组内数值 auto-fit 平铺填满列宽；
          缺哪组少一列，剩余列自动变宽。只动排版，数据与口径一字未动。 */}
      <div className="mf-grid">
        {hasMain && mf && (
          <section className="mf-group">
            <FlowSubHead label="主力资金" asOf={mf.date + ' 收盘'} />
            <div className="ind-chips">
              <div className="ind-chip">
                <div className="ic-label">主力净流入</div>
                <div className="ic-value" style={{ color: mf.mainNet > 0 ? 'var(--up)' : mf.mainNet < 0 ? 'var(--down)' : undefined }}>
                  {fmtBig(mf.mainNet)}
                  <i className="hint">
                    {Math.abs(mf.mainRatio) < 2 ? '主力没怎么动' : mf.mainNet > 0 ? '主力在买' : '主力在卖'}
                  </i>
                </div>
              </div>
              <div className="ind-chip">
                <div className="ic-label">占成交额</div>
                <div className="ic-value" style={{ color: mf.mainRatio > 0 ? 'var(--up)' : mf.mainRatio < 0 ? 'var(--down)' : undefined }}>
                  {(mf.mainRatio > 0 ? '+' : '') + mf.mainRatio.toFixed(1) + '%'}
                </div>
              </div>
              {Number.isFinite(mf.r0Net) && (
                <div className="ind-chip">
                  <div className="ic-label">超大单净额</div>
                  <div className="ic-value" style={{ color: mf.r0Net > 0 ? 'var(--up)' : mf.r0Net < 0 ? 'var(--down)' : undefined }}>
                    {fmtBig(mf.r0Net)}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {/* ── 融资融券（T+1 披露）── 查不到 = 不是两融标的，整块不出现 */}
        {mgChips.length > 0 && (
          <section className="mf-group">
            <FlowSubHead
              label="融资融券"
              asOf={flow ? flow.margin.date : ''}
              note={flow && !flow.margin.complete ? '该日截面未入库完整' : undefined}
            />
            <div className="ind-chips">
              {mgChips.map((c) => (
                <div className="ind-chip" key={c.label}>
                  <div className="ic-label">{c.label}</div>
                  {c.node}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* ── 北向持股（按月更新，日期必须显示）── */}
        {nbChips.length > 0 && (
          <section className="mf-group">
            <FlowSubHead
              label="北向持股"
              asOf={flow ? flow.north.date : ''}
              note={flow && flow.north.chgComputable === 0 ? '接口不开放历史，环比暂不可算' : undefined}
            />
            <div className="ind-chips">
              {nbChips.map((c) => (
                <div className="ind-chip" key={c.label}>
                  <div className="ic-label">{c.label}</div>
                  {c.node}
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/* 买卖时机参考：技术面在上方给了状态，这里回答"今天动不动手"（行动结论唯一出口）。
   外层条件（tab !== 'minute' && tradePlan）留在主组件。 */
export function TradePlanBox({
  tradePlan,
  fresh,
  intraday,
  intradayView,
  sellView
}: {
  tradePlan: DetailPlan;
  fresh: StockRow;
  intraday: IntradayPlan;
  intradayView: IntradayView | null;
  sellView: SellView | null;
}) {
  return (
    <div className="trade-box">
      <div className="trade-head">
        <h4 style={{ margin: 0, fontSize: 13 }}>
          <span className="bar" />
          买卖时机参考（日内实时 + 日线）
        </h4>
        <span
          className={'act act-' + tradePlan.banner.tone}
          title={tradePlan.banner.hint}
        >
          {tradePlan.banner.label}
        </span>
      </div>
      {/* 具体价位。操作结论已提到框头徽章（唯一结论），这里不再重复第二遍 */}
      <div style={{
        background: 'rgba(255,255,255,0.04)',
        border: '1px solid var(--border)',
        borderRadius: 6,
        padding: '10px 12px',
        marginBottom: 10,
        fontSize: 13,
        lineHeight: 1.7,
      }}>
        <div>
          买：
          {/* 传现价进去：到没到买点走 arrivedAtRef 唯一口径，
              否则框头徽章说「回踩到位·符合买入条件」、这行却还在说「别追现价」 */}
          {entryStepsOf(tradePlan.entry, fresh.price).map((s, i) =>
            s.num === undefined ? (
              <span key={i}>{s.text}</span>
            ) : (
              <b
                key={i}
                style={{
                  color:
                    s.tone === 'up'
                      ? 'var(--up)'
                      : s.tone === 'down'
                        ? 'var(--down)'
                        : 'inherit'
                }}
              >
                {s.text}
              </b>
            )
          )}
        </div>
        {/* 「卖」这一行删掉：右列「卖出参考」已经给了同样的两个目标价，
            同一框里同一个数说两遍是噪声（2026-09-25 挑刺） */}
      </div>
      {/* 今日封涨停的前瞻提示：与荐股卡片同一个词（SealNote 共用，audit B 口径） */}
      <SealNote s={fresh} price={fresh.price} />
      <div className="trade-grid">
        <div className="trade-col">
          <div className="trade-title trade-buy">日内实时 · 现在能不能进</div>
          <div className="trade-row">
            <span>当前状态</span>
            <b style={{ maxWidth: '60%', textAlign: 'right', fontSize: 12, fontWeight: 500, color: intradayView && intradayView.stateTone === 'up' ? 'var(--up)' : intradayView && intradayView.stateTone === 'warn' ? 'var(--warn)' : 'var(--text-dim)' }}>
              {intradayView?.stateLabel ?? intraday.label}
            </b>
          </div>
          {/* 分时均价取不到时不摆 "--"：该半项直接不显示，只留当日低 */}
          <div className="trade-row">
            <span>{Number.isFinite(intraday.avg) ? '分时均价 / 当日低' : '当日低'}</span>
            <b>
              {Number.isFinite(intraday.avg) ? fmtPrice(intraday.avg) + ' / ' : ''}
              {fmtPrice(intraday.dayLow)}
            </b>
          </div>
          <div className="trade-row">
            <span>日内参考进场</span>
            {/* 展示文本全部来自 intradayBlockView（与日线结论协调的唯一真源）：
                日线非 go 档 → 灰字"以日线计划为准"，不给第二个进场价 */}
            <b
              style={{ color: intradayView?.priceTone === 'up' ? 'var(--up)' : 'var(--text-dim)' }}
              title={intradayView?.priceHint || undefined}
            >
              {/* 兜底也不许摆 "--"（项目口径：空值是噪声），给一句话 */}
              {intradayView?.priceValue ?? '暂不给价'}
            </b>
          </div>
          {intradayView?.advice && <div className="trade-note">{intradayView.advice}</div>}
          <div className="trade-title trade-buy" style={{ marginTop: 10 }}>日线波段 · {tradePlan.entry.tag}</div>
          {/* 价位行按进场模式给（唯一真源）：观望档一个价都不给，
              避免框里刚说"不给买入价"、下面又冒出"买入价 X 元" */}
          {entryRowsOf(tradePlan.entry, fresh.price).map((r) => (
            <div className="trade-row" key={r.label} title={r.hint}>
              <span>{r.label}</span>
              <b
                style={{
                  maxWidth: '60%',
                  textAlign: 'right',
                  color:
                    r.tone === 'up' ? 'var(--up)' : r.tone === 'down' ? 'var(--down)' : undefined
                }}
              >
                {r.value}
              </b>
            </div>
          ))}
          <div className="trade-note">{tradePlan.entry.advice}</div>
        </div>
        <div className="trade-col">
          <div className="trade-title trade-sell">
            {sellView && sellView.rows.length > 1 ? '卖出参考 · 止盈离场' : '卖出参考'}
          </div>
          {/* 三档名与顺序一律来自 sellViewOf（与荐股卡片「何时卖」同一口径）；
              不给价时这一列只写「今日不出价」，不再冒出三个卖价 */}
          {sellView?.rows.map((row) => (
            <div className="trade-row" key={row.label}>
              <span>{row.label}</span>
              <b
                style={{
                  color: row.tone === 'up' ? 'var(--up)' : row.tone === 'down' ? 'var(--down)' : undefined
                }}
              >
                {row.value}
              </b>
            </div>
          ))}
          {sellView && <div className="trade-note">{sellView.note}</div>}
          {/* A股 T+1 铁律（2026-09-30 用户实问）："我在4.80买了，今天再跌能止损走不能？"
              答案是不能——当天买入的当天不能卖。这条不写出来，用户会以为止损随时可执行 */}
          <div className="trade-note" style={{ color: 'var(--warn)' }}>
            A股 T+1：今天买入的今天不能卖，最快明天开盘才能止损/止盈
          </div>
        </div>
      </div>
      {/* 历史上涨频率只在结论是「可买」时展示：
          上面说别买/等回踩、下面一排红色的"10日65%"等于给了第二个相反结论
          （2026-09-25 实跑：紫金矿业「先别急着买」+ 10日 65.5% 全红、海康威视「别追高」+ 65.5% 红） */}
      {tradePlan.forecast && tradePlan.banner.cls === 'go' && (
        <div className="trade-forecast">
          <span>历史上涨频率：</span>
          <b className={trendClass(tradePlan.forecast.p3 - 50)}>3日 {tradePlan.forecast.p3}%</b>
          <b className={trendClass(tradePlan.forecast.p5 - 50)}>5日 {tradePlan.forecast.p5}%</b>
          <b className={trendClass(tradePlan.forecast.p10 - 50)}>10日 {tradePlan.forecast.p10}%</b>
          <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
            10日区间 {fmtPrice(tradePlan.forecast.target10[0])}~{fmtPrice(tradePlan.forecast.target10[1])} · {tradePlan.forecast.samples} 个不重叠样本
          </span>
        </div>
      )}
    </div>
  );
}
