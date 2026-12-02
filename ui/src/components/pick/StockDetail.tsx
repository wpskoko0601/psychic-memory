// 个股详情抽屉：报价速览 + 分时/K线（多技术指标副图）+ 买卖时机参考
// 状态/取数在 useStockDetail，三块面板在 stockDetailPanels（P2-4，2026-10-23，只搬不改）
import { useCallback, useEffect, useRef, useState } from 'react';
import type { StockRow } from '../../types';
import { KlineChart, MinuteChart, type SubIndicator } from '../kline/KlineChart';
import { fmtPct, fmtPrice, plainIndustry } from '../../utils/format';
import { useStockDetail, TAB_LABEL, SUB_LABEL, type ChartTab } from './useStockDetail';
import { TechIndicatorsPanel, MoneyFlowPanel, TradePlanBox } from './stockDetailPanels';

export function StockDetail({ stock, onClose }: { stock: StockRow; onClose: () => void }) {
  const {
    fresh, cls, watched, risked, watchlist, riskList,
    pledge, quoteItems,
    tab, switchTab, minute, kDay, kWeek, kMonth, kYear, adjust, setAdjust, klineH, minuteH, sub2, setSub2,
    tradePlan, tech, mf, intraday, intradayView, sellView
  } = useStockDetail(stock);

  /* 当前 tab 对应的 K 线数据 / 周期（kYear 是月线聚合的年K，状态同源 kMonth；minute 时走 kDay 兜底） */
  const curBars = tab === 'week' ? kWeek.bars : tab === 'month' ? kMonth.bars : tab === 'year' ? kYear : kDay.bars;
  const curStatus = tab === 'week' ? kWeek.status : tab === 'month' ? kMonth.status : tab === 'year' ? kMonth.status : kDay.status;
  const kPeriod: 'day' | 'week' | 'month' | 'year' =
    tab === 'week' || tab === 'month' || tab === 'year' ? tab : 'day';

  /* 【2026-10-29 二修 K 线看不全】v1.1.47 的 clamp(vh-230) 在甲方屏上仍裁 MACD 副图
     —— 拍脑袋余量扛不住浏览器缩放/头部行数变化。改容器实测：图表高度 =
     抽屉滚动区可视高 − 图表容器真实顶部偏移（off 含头部 tabs 全部行高，
     与视口大小、缩放、K线/分时行数差异全部无关）。实测值 0 时退回 clamp 兜底。 */
  const chartBoxRef = useRef<HTMLDivElement | null>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  const [chartBoxH, setChartBoxH] = useState(0);
  const measureChartBox = useCallback(() => {
    const el = chartBoxRef.current;
    const body = el?.closest('.drawer-body') as HTMLElement | null;
    if (!el || !body) return;
    const er = el.getBoundingClientRect();
    const br = body.getBoundingClientRect();
    const off = er.top - br.top + body.scrollTop;
    setChartBoxH(Math.max(240, Math.floor(body.clientHeight - off - 12)));
  }, []);
  /* 【2026-10-29 三修 看不全】v1.1.48 的量法在真机仍裁 MACD 副图，根因：
     measure 只在 [tab] 变化时跑一次 + 200/900ms 两个定时器，而图表容器是
     **K线数据到位才挂载**的（加载态只渲染占位行，ref 为 null）——数据晚于
     900ms 到达时容器才第一次出现；挂在 drawer-body 上的 ResizeObserver 因
     滚动容器自身高度不变而不触发 ⇒ measure 从此再没跑过 ⇒ 图表一直用
     兜底高度，底部被视口裁掉。改回调 ref：容器一挂载立刻量 + 给容器自己
     挂 ResizeObserver（observe 首帧必触发一次，此后容器尺寸变化跟着重测）；
     卸载/换节点时断开。 */
  const attachChartBox = useCallback(
    (el: HTMLDivElement | null) => {
      roRef.current?.disconnect();
      roRef.current = null;
      chartBoxRef.current = el;
      if (!el) return;
      measureChartBox();
      const ro = new ResizeObserver(measureChartBox);
      ro.observe(el);
      roRef.current = ro;
    },
    [measureChartBox]
  );
  useEffect(() => {
    window.addEventListener('resize', measureChartBox);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const t1 = setTimeout(measureChartBox, 200);
    const t2 = setTimeout(measureChartBox, 900);
    return () => {
      window.removeEventListener('resize', measureChartBox);
      window.removeEventListener('keydown', onKey);
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [tab, measureChartBox, onClose]);
  const boxH = chartBoxH > 0 ? chartBoxH : 0;

  return (
    <div className="drawer-mask" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <span className="dh-name">{fresh.name}</span>
          <span className="dh-code">{fresh.code}</span>
          <span className={'badge ' + (cls === 'up' ? 'badge-up' : cls === 'down' ? 'badge-down' : 'badge-flat')}>
            {fmtPct(fresh.pct)}
          </span>
          <span className="dh-price" style={{ color: cls === 'up' ? 'var(--up)' : cls === 'down' ? 'var(--down)' : undefined }}>
            {fmtPrice(fresh.price)}
          </span>
          <span className="dh-industry">{plainIndustry(fresh.industry)}</span>
          <div className="dh-actions">
            <button
              className={'btn btn-sm ' + (watched ? 'btn-ghost' : 'btn-primary')}
              onClick={() => (watched ? watchlist.remove(fresh.code) : watchlist.add(fresh.code))}
            >
              {watched ? '★ 已自选' : '☆ 加自选'}
            </button>
            {/* 加入风控名单（2026-10-01）：详情页是最自然的入口 —— 用户"点开看了觉得可以"的那一刻，
             *   顺手就能把它丢进风控算该买多少股（自选只管看，风控管算，是两件事）。 */}
            <button
              className={'btn btn-sm ' + (risked ? 'btn-ghost' : '')}
              onClick={() => (risked ? riskList.remove(fresh.code) : riskList.add(fresh.code))}
              title={risked ? '从风控名单移出' : '加入风控名单（去风控页算该买多少股）'}
            >
              {risked ? '◈ 已入风控' : '◈ 加风控'}
            </button>
            <button className="drawer-close" onClick={onClose}>
              ✕
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {/* 【2026-10-29 首屏主次重排】K线/分时是主角，统计是配角：
              原顺序把 12 格统计 + 股息率 + 质押警告全堆在图前面，首屏 40% 高度给了静态数字，
              用户点开一只票要下滑三、四屏才看到走势。⇒ 图表整块上移到统计网格之前，
              让用户进来三秒内看到图；统计网格原样保留在图下方（信息一项没删）。 */}
          <div className="chart-tabs">
            <div className="seg">
              {(Object.keys(TAB_LABEL) as ChartTab[]).map((t) => (
                <button key={t} className={tab === t ? 'active' : ''} onClick={() => switchTab(t)}>
                  {TAB_LABEL[t]}
                </button>
              ))}
            </div>
            {tab !== 'minute' && (
              /* 【2026-11-28】复权口径：只在 K 线视图出现。前复权除权日无假跳空（看形态用）；
                 不复权是真实成交价（核对历史价位用）。只影响图，不改结论与买卖计划。 */
              <div className="seg">
                <button className={adjust === 'qfq' ? 'active' : ''} onClick={() => setAdjust('qfq')}>
                  前复权
                </button>
                <button className={adjust === 'none' ? 'active' : ''} onClick={() => setAdjust('none')}>
                  不复权
                </button>
              </div>
            )}
            <span style={{ marginLeft: 'auto', color: 'var(--text-faint)', fontSize: 12 }}>
              {/* ⚠️ 2026-10-10：原先这里会标「分时(演示)」/「K线(演示)」。演示数据模式已整体删除，
                  取不到就是取不到；口径已由上面的复权开关表达，这里只在异常时出声。 */}
              {tab === 'minute'
                ? minute.status === 'error' ? '分时（取不到）' : ''
                : curStatus === 'error' ? 'K线（取不到）' : curStatus === 'loading' ? '加载中…' : ''}
            </span>
          </div>

          {tab === 'minute' ? (
            minute.points.length > 1 ? (
              <div ref={attachChartBox} style={{ width: '100%' }}>
                <MinuteChart points={minute.points} preClose={minute.preClose} height={boxH || minuteH} />
              </div>
            ) : (
              <div className="chart-loading">
                {minute.status === 'error' ? '分时数据暂不可用（行情源未返回或限流）' : '分时数据加载中…'}
              </div>
            )
          ) : (
            curBars.length > 1 ? (
              <>
                <div className="chart-tabs" style={{ marginTop: 4 }}>
                  <div className="seg">
                    {(Object.keys(SUB_LABEL) as SubIndicator[]).map((s) => (
                      <button key={s} className={sub2 === s ? 'active' : ''} onClick={() => setSub2(s)}>
                        {SUB_LABEL[s]}
                      </button>
                    ))}
                  </div>
                  <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>
                    BOLL/MA 主图 · B=买点 S=卖点
                  </span>
                </div>
                <div ref={attachChartBox} style={{ width: '100%' }}>
                  <KlineChart
                    bars={curBars}
                    height={boxH || klineH}
                    sub2={sub2}
                    period={kPeriod}
                  />
                </div>
              </>
            ) : (
              <div className="chart-loading">
                {curStatus === 'error' ? 'K线数据暂不可用（行情源未返回或限流）' : 'K线数据加载中…'}
              </div>
            )
          )}

          <div className="detail-grid">
            {quoteItems.map((q) => (
              <div className="detail-item" key={q.label}>
                <div className="detail-label">{q.label}</div>
                <div className="detail-value" style={q.cls ? { color: q.cls === 'up' ? 'var(--up)' : q.cls === 'down' ? 'var(--down)' : undefined } : undefined}>
                  {q.value}
                </div>
              </div>
            ))}
            {pledge && (
              /* 【2026-10-16 视觉活力·第2刀】质押风险行加淡黄底（警告语义）——
                 颜色只是加强：「质押风险」标签 + 正文说明文字都还在，色弱也能读懂。
                 淡黄沿用本仓既有 amber 色阶 rgba(255,167,38,…)（与 --warn 同源），未自创新色值。
                 ⚠️ 「数据截至」这枚小字原用最暗三级灰 --text-faint，叠上黄底后对比度会掉到 2.2:1
                 ⇒ 本行内提到 --text-dim（对黄底 4.7:1 达标）；仅此一处，不动全局 .detail-label/其它行。 */
              <div className="detail-item detail-item--pledge" style={{ gridColumn: '1 / -1' }}>
                <div className="detail-label">质押风险</div>
                <div className="detail-value" style={{ fontWeight: 400, fontSize: 13, lineHeight: 1.5 }}>
                  该股质押 {pledge.n} 笔，历史上下跌行情里表现弱于同类股
                  <span style={{ color: 'var(--text-dim)', fontSize: 12, fontWeight: 400, marginLeft: 6 }}>
                    数据截至 {pledge.d}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* 技术指标（日线）与资金动向、买卖时机参考三块面板在 stockDetailPanels.tsx */}
          <TechIndicatorsPanel tech={tech} tradePlan={tradePlan} />

          {/* 资金动向：主力/超大单净流入 + 融资融券 + 北向持股。
              三块是三个独立数据源（当日盘口 / T+1 / 按月），各自有数据就各自显示 ——
              外层不再用「主力资金有没有」当总开关，否则主力接口一挂连带两融北向一起消失。 */}
          <MoneyFlowPanel mf={mf} code={fresh.code} />

          {/* 买卖时机参考：技术面在上方给了状态，这里回答"今天动不动手"（行动结论唯一出口） */}
          {tab !== 'minute' && tradePlan && (
            <TradePlanBox
              tradePlan={tradePlan}
              fresh={fresh}
              intraday={intraday}
              intradayView={intradayView}
              sellView={sellView}
            />
          )}


          <p style={{ color: 'var(--text-faint)', fontSize: 12, marginTop: 10 }}>
            公开行情数据计算，可能存在延迟；预测为统计推演，不构成投资建议。
          </p>
        </div>
      </div>
    </div>
  );
}
