// 行情总览 —— 版式硬指令重排（2026-10-24 甲方工单，设计稿骨架）：
//   情绪档位卡 → 核心指数三卡 → 异动滚动栏 → 大盘涨跌概览 → 市场状态板（含结论文字）
//   → 游资动向 / 健康检测（可折叠明细）。
// 沿革：任务卡100 把健康/游资/体系并入状态板；卡101 游资恢复摘要+明细开关；
//   【版式硬指令】顶部行情条取消（MarketTape 改为异动滚动栏，2026-10-24 甲方拍板贴顶）；模拟盘数据区
//   （三线速览 = 影子仓/研究线/回测基准）挪到持仓页（工单第 3 条），体系格随之撤除。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMarket } from '../../data/store';
import { LoadingState } from '../common/LoadingState';
import { CallAuctionPanel } from './CallAuctionPanel';
import { TradingTimeline } from '../kline/TradingTimeline';
import { HealthBrief } from '../system/HealthBrief';
import { OvRecTrack } from './OvRecTrack';
import { REGIME_CN, REGIME_ICON, REGIME_ORDER } from '../../lib/regimeConfig';
import { HotMoneyWatchPanel, type HotMoneySummary } from '../system/HotMoneyWatchPanel';
/* 【2026-10-24 甲方拍板】情绪卡（TodayVerdict）整卡撤除，与情绪横条合并成一行；
   时刻标口径走 lib/observeTime.observeTag（与原结论条同一套判断，不另立口径）。 */
import { observeTag } from '../../lib/observeTime';
import { useRegime } from '../../lib/useRegime';
import { useFrontPicks } from '../../data/pickStore';
import { FlashNum } from '../common/FlashNum';
import type { IndustryStat } from '../../types';
import { useApp } from '../../context';
import { ampWord, chgWord, fmtPct, fmtPrice, fmtSign, fmtYi, limitDownWord, limitWord, staleDateBadge, volWord, ymdOfCompact, plainIndustry } from '../../utils/format';
/* DataFlowBand 已于 2026-10-31 由 DataPipeline 接管（保留∈ history，界面不再挂载）。 */
import { DataPipeline } from './DataPipeline';
import { MarketTape, indTempOf } from './MarketTape';
export { MarketTape, indTempOf };

/* 迷你走势视窗：卡面写死「宽 100 高 32」，不得自调（原来按容器 132×52 画，
   属自行调参，2026-10-18 按卡面改回）。 */export function MarketOverview({ active = true, onGoTab }: { active?: boolean; onGoTab?: (t: string) => void }) {
  const market = useMarket();
  const { picks } = useApp();
  const regime = useRegime();

  /* ── 状态板（任务卡100）：三块站点的摘要由各自组件上报，这里只负责摆位 ──
     为什么用上报而不是在这里重算：判据/取数各有唯一真源（096 探头库、088 龙虎榜、
     089 三线模块），在总览页再算一遍就是第二套口径 —— 迟早分叉。 */
  const [hmSum, setHmSum] = useState<HotMoneySummary | null>(null);
  /* 【卡101 闭环版】游资明细默认收起（状态板只留摘要卡）；导航「游资围观」或点
     游资格时展开成通栏明细并定位 —— 独立 tab 已撤销，内容不能丢。
     【版式硬指令】工单要求「游资动向/健康检测 = 可折叠模块」：游资本就带明细开关，
     外层再包一层 <details>（默认展开）统一两种折叠形态。 */
  const [hotOpen, setHotOpen] = useState(false);
  const onHot = useCallback((x: HotMoneySummary) => setHmSum(x), []);

  const boardRef = useRef<HTMLElement | null>(null);
  const hotRef = useRef<HTMLDivElement | null>(null);

  /** 跳到别的 tab（荐股直达）。走自定义事件，避免为了一个跳转去改 context 的公开面 */
  const goto = useCallback((key: string) => {
    window.dispatchEvent(new CustomEvent('ss:goto-tab', { detail: key }));
  }, []);

  /** 状态板内定位（导航里退役的两个 tab 指到这里）。
   *  【卡100 修订③】闪烁反馈之前是给容器画一圈 2px 白影——容器比视口高时上缘在屏外，
   *  加上滚动同时进行，肉眼根本看不到 ⇒ 改成盖在内容上面的整块蓝晕（::after 叠加层，
   *  z-index 3、pointer-events none），从亮到暗 1.8s 渐隐，reduced-motion 下退化为静态高亮
   *  （类摘掉即消失，不动带位移的动画）。重复点击先摘类再强制 reflow，动画从头重播。 */
  const focus = useCallback((which: 'health' | 'hot') => {
    /* 游资：先把通栏明细展开出来（内容在明细里，不展开就没东西可定位） */
    if (which === 'hot') setHotOpen(true);
    const el: HTMLElement | null =
      which === 'health' ? document.querySelector<HTMLElement>('.hb-lights') : hotRef.current;
    boardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (el instanceof HTMLElement) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    /* 展开是异步渲染：落点等一帧再滚到明细顶部（否则滚的是还没变高的旧布局） */
    if (which === 'hot') {
      window.setTimeout(() => {
        const full = document.getElementById('hm-full');
        full?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 80);
    }
    if (el) {
      el.classList.remove('sb-flash');
      void el.offsetWidth; /* 强制 reflow：同格连点也要让动画从头播 */
      el.classList.add('sb-flash');
      window.setTimeout(() => el.classList.remove('sb-flash'), 1900);
    }
  }, []);

  /* 退役 tab 的导航与助手 switch_tab 都发 ss:board-focus。
     【版式硬指令】'system'（体系总览）退役分支撤除 —— 三线速览已整体挪到持仓页，
     总览页不再有可定位的体系区。 */
  useEffect(() => {
    const h = (e: Event) => {
      const k = String((e as CustomEvent).detail || '');
      if (k === 'hotmoney') focus('hot');
    };
    window.addEventListener('ss:board-focus', h as EventListener);
    return () => window.removeEventListener('ss:board-focus', h as EventListener);
  }, [focus]);

  const s = market.stats;
  /* 「上涨占比」——【卡111 P0-2】这里**不再自己算一遍**，直接取 `useRegime()` 给的值。
   *   旧版本页 `upRatioOf(market.stocks)`、荐股页 `sentimentOf()`、风控页 `useRegime()`
   *   各调一次，各自在自己的渲染时刻取快照 ⇒ 同屏出现 24.0% / 24.9% / 24.3% 三个数。
   *   现在全站只有 `useRegime()` 这一条链（→ `upRatioOf`），所有页面读同一个值。
   *   样本不足时是 NaN ⇒ 界面整项隐藏（不许渲染「上涨占比 NaN%」）。 */
  const upRatio = regime.upRatio;
  /* 上涨占比：直接走 FlashNum 闪灯（不再用滚动补间，避免「一跳一跳」）。 */

  /* 一并显示的风控项：全部取自 useRegime 同一个 info，本页不做任何换算/取舍。
     「最多持有」2026-11-02 已从本行撤掉，只留出票只数。
     【2026-11-12 统一口径】「今日荐股 N 只」与荐股页同一份：读前端现算引擎结果
     （`useFrontPicks`，荐股页 `useRecommendRun` 在浏览器里用盘中实时行情现算、开盘自动跑）。
     前端引擎未运行 / 计算中 / 0 候选 / 冰点期，本行一一对应；引擎权威名单只保留在
     「引擎昨日名单（候选）」与荐股页「与引擎名单对照」两处对照展示，不再作为头条口径。 */
  const fp = useFrontPicks();
  /* 行业榜（任务卡100 第 3 条）：原 12 行列表压成一行读数，完整榜单在「行业全景」tab */
  const indTemp = useMemo(() => indTempOf(market.industries), [market.industries]);

  /* 【版式硬指令】异动滚动栏取数：涨幅榜前排 12 只（原顶部行情条同口径，
     2026-10-24 甲方拍板整体贴顶 = 页面第一行）。 */
  const tapePicks = useMemo(
    () => [...market.stocks].filter((s) => Number.isFinite(s.price)).sort((a, b) => b.pct - a.pct).slice(0, 12),
    [market.stocks]
  );

  /* 数据管道左栏：直接喂全市场个股（market.stocks），
     具体取多少只在 DataPipeline 内部按 TICKER_MAX 卡，这里不再砍成 8 只。 */

  /* ── 加载态统一（任务11-A）：三种状态由 LoadingState 一个组件出 ────────────
   * 判据为什么这么切（⚠️ 顺序不能颠倒）：
   *   ① status==='loading' 且**没有任何数据** ⇒ 首次加载（或失败后重试）⇒ 整页骨架屏
   *   ② status==='loading' 且**已有数据**     ⇒ 用户点了「刷新行情」：store 的 refresh(true)
   *       会把 status 置 loading 但**不清空** stocks ⇒ 只挂顶部细条，
   *       已加载的数据继续可见（不白屏、不闪断）
   *   ③ status==='error'                      ⇒ 首屏失败（store 已把 stocks 清空、不给假数据）
   *       ⇒ 整页「行情源无响应，点击刷新」+ 刷新按钮
   *   ④ 其余（live）                          ⇒ 正常渲染
   * ⚠️ 必须先判「有没有数据」再判状态，否则刷新那一瞬整页会跳成骨架屏（闪断）。
   */
  /* 骨架屏淡出开关（任务卡090）：首屏骨架走完就置 true 挂一层淡出壳，
     600ms 后卸载。只触发一次，后续刷新走 refreshing 细条，不再出整页骨架。 */
  const skelArmed = useRef(false);
  const [skelMounted, setSkelMounted] = useState(false);
  useEffect(() => {
    if (market.status === 'loading' && market.stocks.length === 0) {
      skelArmed.current = true;
      return;
    }
    if (!skelArmed.current) return;
    skelArmed.current = false;
    setSkelMounted(true);
    const t = window.setTimeout(() => setSkelMounted(false), 620);
    return () => window.clearTimeout(t);
  }, [market.status, market.stocks.length]);

  const refreshing = market.status === 'loading' && market.stocks.length > 0;
  if (market.status === 'error') {
    return <LoadingState state="error" onRetry={() => market.refresh(true)} />;
  }
  if (market.status === 'loading' && market.stocks.length === 0) {
    return <LoadingState state="loading" progress={market.progress} onRetry={() => market.refresh(true)} />;
  }

  return (
    <div className="ov-page">
      {/* 骨架屏 0.5s 淡出（任务卡090）：首屏数据到位后，灰块原地淡出再卸载，
          避免「灰块 → 内容」硬切那一下闪。CSS 播完即走，无 JS 计时参与视觉。 */}
      {skelMounted && (
        <div className="ov-skel" aria-hidden="true">
          <LoadingState state="loading" progress={market.progress} />
        </div>
      )}
      {/* 刷新中：不清空已有内容，只在顶部挂一条细条（任务11-A） */}
      {refreshing && <LoadingState state="refreshing" />}

      {/* ══════ 模块顺序（2026-10-24 甲方工单「改动 1~7」）：决策卡置顶 → 异动滚动栏
           → 时间轴 → 情绪档位卡 → 指数三卡 → 三灯（探头） → 情绪横条（合并涨跌概览）
           → 昨日荐股结果表 → 状态板（市场微观默认折叠）。════════ */}

      {/* ⓪.5 异动滚动栏（12:51 拍板贴顶，位于决策卡之下） */}
      <div className="ov-tape-row">
        <MarketTape indices={market.indices} picks={tapePicks} />
      </div>

      {/* 交易时间轴光带（任务卡097/097b；卡125 挪位）：横贯全宽。纯本机时钟驱动。
          2026-11-01 甲方：位置是「行情滚动条的下面」—— 顺序表在 src/styles/pro.css
          的 data-rf095 order 一节（改这里没用，视觉顺序只认那张表）。 */}
      <TradingTimeline />

      {/* 2026-10-31：数据带（行情数据流）换成「数据管道」——
          左 5 张数据源卡 → 中心 JevTorus 分析核心 → 右 3 层验证漏斗；
          三个大盘指数从车道里还原成管道图上方的独立一行三列，不随替换丢失。
          管道仍是主视觉，但排在 滚动条 → 时间轴 → 情绪行 之后。 */}
      <DataPipeline
        quoteCount={market.stocks.length}
        indices={market.indices}
        barsByCode={market.indexSpark}
      />

      {/* ① 市场情绪合并行（2026-10-24 甲方拍板：原情绪档位卡 + 情绪横条并成一行）：
          🔥 亢奋期  ❄️──🌧️──⛅──☀️──🔥◀  上涨占比 x% · 涨停n/跌停n  （右端时刻标）
          时刻标：开市=「实时」；休市=「休市 · 基于 X日收盘」。数据全部来自 useRegime 唯一入口。 */}
      <div className="breadth-panel ov-pulse-row">
        {/* 【2026-11-02 甲方：「信息到底统一不，到底应该是什么期？」】
            实抓：占比 82.0%（≥75% = 亢奋区间）旁边 chip 却写「❄️冰点期」——
            那是防抖机制记的旧档（换档要连续几天确认，生效档滞后于实时占比），
            同屏三个信号（占比说亢奋、档位说冰点、预算 2.5% 按亢奋取值）互相打架。
            定案：**本行统一跟实时占比走**（chip 与 ◀ 都指 theoretical，不加任何新符号），
            防抖/暂按哪档记账的解释只放悬停 title；完整的防抖文案仍在风控页/荐股页档位条。 */}
        <b className="pulse-now" title="档位唯一入口 useRegime()，与风控/荐股同一份">
          {regime.ready ? (
            <span
              title={
                regime.pending
                  ? '上涨占比 ' + (Number.isFinite(upRatio) ? upRatio.toFixed(1) + '%' : '无数据') +
                    ' 落在' + REGIME_CN[regime.theoretical] + '区间；换档需连续确认，风控暂按' +
                    REGIME_CN[regime.effective] + '记账，确认满后自动切换（详见风控页档位条）。'
                  : '当前档位 ' + REGIME_CN[regime.effective] + (Number.isFinite(upRatio) ? '（上涨占比 ' + upRatio.toFixed(1) + '%）' : '')
              }
            >
              {REGIME_ICON[regime.theoretical]} {REGIME_CN[regime.theoretical]}
            </span>
          ) : (
            '◌ 样本不足'
          )}
        </b>
        <div className="pulse-regime" aria-label="市场温度五档">
          {REGIME_ORDER.map((r) => (
            <span key={r} className={'pulse-node' + (regime.ready && regime.theoretical === r ? ' on' : '')}>
              {REGIME_ICON[r]}
              {regime.ready && regime.theoretical === r && <i className="pulse-cur">◀</i>}
            </span>
          ))}
        </div>
        {Number.isFinite(upRatio) && (
          <span className="pulse-kv pulse-upratio">
            上涨占比 <b><FlashNum v={upRatio} fmt={(n) => n.toFixed(1) + '%'} /></b>
          </span>
        )}
        {s && (
          <span className="pulse-kv pulse-limits">
            涨停 <b className="up">{s.limitUp}</b> / 跌停 <b className="down">{s.limitDown}</b>
          </span>
        )}
        {/* 档位带来的风控数（甲方 2026-10-24 点名要回）：原在情绪卡右列，随卡一并撤过，
            现就地并进本行。风险预算取 useRegime 唯一入口，本行零计算。
            今日荐股 2026-11-12 统一走前端现算引擎（useFrontPicks），与荐股页同一份，理论 topN 不再上墙。 */}
        <span className="pulse-kv">
          风险预算 <b>{((regime.budget?.maxTotalRisk ?? 0) * 100).toFixed(1)}%</b>
        </span>
        <span className="pulse-kv">
          {fp.running ? (
            <span title="前端引擎正在用盘中实时行情计算今日名单（浏览器内现算，与荐股页同一份）。">
              荐股计算中…
            </span>
          ) : fp.results === null ? (
            <span title="前端引擎尚未运行；开盘后（9:30 有成交）会自动荐股，或点「去荐股页」手动跑。与荐股页同一份名单。">
              今日名单生成中
            </span>
          ) : fp.results.length === 0 ? (
            fp.topN === 0 ? (
              <span title="全市场上涨占比低于冰点期线（30%），按纪律不出票、不持仓。与荐股页同一份纪律。">
                ❄️ 冰点期停荐 · 今日不出票
              </span>
            ) : (
              <span title="前端引擎本轮未筛出符合条件的候选（与荐股页同一份结果）。">
                今日无符合条件的票
              </span>
            )
          ) : (
            <>今日荐股 <b>{fp.results.length} 只</b></>
          )}
        </span>
        {/* 「最多持有 N 只」2026-11-02 从本行撤掉（甲方：「放上面有没有什么实际意义？」）：
            它是**组合同时持仓上限**，不决定今天买什么；空仓 + 今日不出票时它对今天零约束，
            摆在这里就是噪音。真正的用法在风控页（「单只上限 × 最多持有 = 满仓覆盖」），
            那里能看、能改，不丢信息。 */}
        <span className="pulse-tag" title={observeTag(market.updatedAt).title}>
          {observeTag(market.updatedAt).text}
        </span>
        <button
          type="button"
          className="btn btn-sm pulse-cta"
          onClick={() => goto('recommend')}
        >
          {fp.results && fp.results.length > 0 ? `看名单 ${fp.results.length} 只 →` : '去荐股页 →'}
        </button>
      </div>

      {/* ①.5 竞价情绪快照（原与情绪卡合一条框，卡撤后独占一框） */}
      <CallAuctionPanel />

      {/* ② 核心指数已并入数据链路带（DataFlowBand），不再单独占一排卡片。 */}

      {/* ③ 昨日荐股结果（2026-10-24 甲方拍板挪到探头上面；空态也保留区块） */}
      <OvRecTrack active={active} />

      {/* ③.5 探头三灯：信号/数据/回测偏离一行三卡，
          长口径收进「详情」折叠；样本不足亮黄不亮绿。 */}
      <HealthBrief active={active} compact />

      {/* ══════════════ ④ 市场状态板（2026-10-24 甲方拍板整块撤除）════════════
          原 sb-strip 四格（探头 / 档位 / 集中度 / 游资）与上面的读数重复：
            探头 → 三灯就在上面一格；档位 → 情绪合并行；
            集中度 → 行业全景 tab；游资 → 下面整块。
          游资内容就地独立成块保留：不再包「市场微观（游资动向 / 龙虎榜）」折叠 ——
          那个 summary 与面板自带的「游资围观」标题重复，正是甲方看到的重复。 */}
      <HotMoneyWatchPanel
        active={active}
        compact
        onSummary={onHot}
        detailOpen={hotOpen}
        onToggleDetail={() => setHotOpen((v) => !v)}
        anchorRef={hotRef}
      />
    </div>
  );
}
