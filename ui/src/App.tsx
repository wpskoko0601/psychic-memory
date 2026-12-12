// 应用壳：数据仓库 + 全局状态（详情抽屉 / 自选股 / K线全局范围）+ 页面路由
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MarketProvider, useMarket, isAShareTradingNow } from './data/store';
import { pullEngineCallAuction } from './lib/engineCallAuction';
import { AppProvider, KlineRangeContext, useKlineRange, useWatchlist, useRiskList } from './context';
import { Header, LoadingState } from './components/common';
import { navIcon } from './components/common/NavIcons';
import { ParamGuard } from './components/risk';
import { EngineStatus } from './components/system';
import { AlertProvider } from './components/system/alertContext';
import { MarketOverview } from './components/market';
import { TAB_LABELS, type TabKey } from './lib/aiContext';
import { ymdLocal as ymdBeijing, isTradingDay } from './utils/tradingCalendar';
import type { StockRow } from './types';
import type { PickRow } from './context';

const StockLibrary = lazy(() => import('./components/pick/StockLibrary').then((m) => ({ default: m.StockLibrary })));
const SectorPanorama = lazy(() => import('./components/market/SectorPanorama').then((m) => ({ default: m.SectorPanorama })));
const RecommendTab = lazy(() => import('./components/pick/RecommendTab').then((m) => ({ default: m.RecommendTab })));
const EnsembleTab = lazy(() => import('./components/pick/EnsembleTab').then((m) => ({ default: m.EnsembleTab })));
const RiskPanel = lazy(() => import('./components/risk/RiskPanel').then((m) => ({ default: m.RiskPanel })));
const PositionPanel = lazy(() => import('./components/portfolio/PositionPanel').then((m) => ({ default: m.PositionPanel })));
const PositionBoundary = lazy(() => import('./components/portfolio/PositionPanel').then((m) => ({ default: m.PositionBoundary })));
const SystemOverviewPanel = lazy(() => import('./components/system/SystemOverviewPanel').then((m) => ({ default: m.SystemOverviewPanel })));
const SelfHealCard = lazy(() => import('./components/system/SelfHealCard').then((m) => ({ default: m.SelfHealCard })));
const PaperAccountPanel = lazy(() => import('./components/portfolio/PaperAccountPanel').then((m) => ({ default: m.PaperAccountPanel })));
const Watchlist = lazy(() => import('./components/pick/Watchlist').then((m) => ({ default: m.Watchlist })));
const MultiGridPage = lazy(() => import('./components/kline/MultiGridPage').then((m) => ({ default: m.MultiGridPage })));
const RotationPage = lazy(() => import('./components/market/RotationPage').then((m) => ({ default: m.RotationPage })));
const FactorLedgerPanel = lazy(() => import('./components/system/FactorLedgerPanel').then((m) => ({ default: m.FactorLedgerPanel })));
const StockDetail = lazy(() => import('./components/pick/StockDetail').then((m) => ({ default: m.StockDetail })));

const NAV_GROUPS: { title: string; keys: TabKey[] }[] = [
  { title: '行情', keys: ['overview', 'library', 'sector', 'watch', 'multigrid', 'rotation'] },
  { title: '交易', keys: ['recommend', 'ensemble', 'risk', 'position'] },
  { title: '研究', keys: ['ledger'] }
];
const TAB_ORDER: TabKey[] = NAV_GROUPS.flatMap((g) => g.keys);
void TAB_ORDER;

/* ══════════════════════════════════════════════════════════════════════════
 * 收盘冻结（2026-10-28 · F7）
 *
 * 【为什么必须有】收盘后行情不再变化，但页面上那 52~64 个"数据节拍"动画还在转：
 *   数据包沿链路流、LIVE 点呼吸、迷你图描边闪、卡片扫光……
 *   用户看到的是"它在动 = 数据在来"，而实际上数据是 15:00 的。**动效在撒谎。**
 *
 * 【为什么不全停（不能用 CSS 一刀切）】
 *   入场动画（`animation: proIn 320ms both`）是从 `opacity:0` 起步的。
 *   若全局 `animation-play-state: paused`，这些元素会**永远停在 0% 帧 = 看不见**。
 *   ⇒ 只暂停 `iterations === Infinity` 的循环动画（数据空转那一类），
 *     有限时长的 UI 反馈（进入/闪变/高亮）照常播完。
 *
 * 【为什么用 JS 而不是只改 CSS】
 *   跑马灯是 WAAPI（`track.animate(...)`, iterations: Infinity），CSS 管不到它。
 *   `document.getAnimations()` 同时覆盖 CSS 动画与 WAAPI，一处收口。
 */
const frozenAnims = new Set<Animation>();
function freezeInfiniteLoops() {
  for (const a of document.getAnimations()) {
    const timing = a.effect && 'getTiming' in a.effect ? a.effect.getTiming() : null;
    if (!timing || timing.iterations !== Infinity) continue; // 只碰无限循环
    if (a.playState !== 'running') continue;
    a.pause();
    frozenAnims.add(a);
  }
}
function resumeFrozenLoops() {
  for (const a of frozenAnims) {
    try {
      a.play();
    } catch {
      /* 元素已被卸载的动画 play() 会抛，忽略即可 */
    }
  }
  frozenAnims.clear();
}

/** 当前是否处于「休市」：交易时段之外一律算 */
function useMarketClosed(): boolean {
  const [closed, setClosed] = useState(() => !isAShareTradingNow());
  useEffect(() => {
    const tick = () => setClosed(!isAShareTradingNow());
    tick();
    /* 30 秒判一次足够：跨越 11:30/13:00/15:00 边界最多晚半分钟，
       而页面上的"休市"标签本来也是分钟级精度。 */
    const t = window.setInterval(tick, 30_000);
    const onVis = () => tick();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  return closed;
}

function Shell() {
  const [tab, setTab] = useState<TabKey>('overview');
  /* v2 外壳开关：给 <html> 挂 data-v2，shell.css 全部规则以此为作用域。
     与旧视觉并存 —— 摘掉这个属性即回 v1 外壳，页面内容不受影响。 */
  const marketClosed = useMarketClosed();
  useEffect(() => {
    document.documentElement.dataset.v2 = '';
    return () => {
      delete document.documentElement.dataset.v2;
    };
  }, []);
  useEffect(() => {
    document.body.classList.toggle('mkt-closed', marketClosed);

    if (!marketClosed) {
      resumeFrozenLoops();
      return;
    }

    freezeInfiniteLoops();
    /* CSS 动画在开始时补一次清扫（animationstart 只对 CSS 动画触发）。 */
    const onAnimStart = () => freezeInfiniteLoops();
    document.addEventListener('animationstart', onAnimStart, true);

    /* WAAPI 动画（跑马灯 `track.animate(...)`）不会触发 animationstart —— 它由
       ResizeObserver 在窗口变化/内容变化时**重新创建**，所以上面那层扫不到它。
       这里在收盘期间临时包一层 Element.prototype.animate：新建的无限循环动画
       立刻暂停。恢复开盘时还原原型方法，运行期零残留。 */
    const proto = Element.prototype as unknown as {
      animate: (k: Keyframe[] | PropertyIndexedKeyframes | null, o?: number | KeyframeAnimationOptions) => Animation;
      __v2orig?: unknown;
    };
    const original = proto.animate;
    const wrapped = function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions
    ) {
      const anim = original.call(this, keyframes, options);
      const it = typeof options === 'object' && options ? options.iterations : undefined;
      if (it === Infinity) {
        anim.pause();
        frozenAnims.add(anim);
      }
      return anim;
    } as typeof proto.animate;
    proto.__v2orig = original;
    proto.animate = wrapped;

    return () => {
      document.removeEventListener('animationstart', onAnimStart, true);
      if (proto.animate === wrapped) proto.animate = original;
      delete proto.__v2orig;
    };
  }, [marketClosed]);


  /* 【P2-5（2026-10-23）】页签懒挂载：首屏只挂 overview，其余切到才挂、
     挂过后保持常驻（display:none 隐藏）—— 状态不丢、已拉的数据不重拉。
     2026-10-27：recommend 不再预挂 —— 它一挂载就会在后台自动跑全市场荐股，
     逐只拉日 K、拖慢首页；改成切到「AI 荐股」时再挂载并自动运行。
     2026-11-30 修「AI 荐股必须点一下才跑」：上面那条把自动荐股连同挂载一起推迟了 ——
     闸门（交易日/行情就绪/有成交额）写在 RecommendTab 的 useEffect 里，不挂载永远不触发，
     开盘后"自动出票"实际变成"点了页签才出票"。
     ⇒ 行情里一出现真实成交额（开盘后才有，盘前/竞价全 0）就把 recommend 预挂上：
       盘前/休市不挂，首页照旧轻量（10-27 的初衷保住）；
       开盘后打开页面不用点即自动荐股；挂过后常驻，与其他页签一致。 */
  const [mountedTabs, setMountedTabs] = useState<Set<TabKey>>(() => new Set<TabKey>(['overview']));
  useEffect(() => {
    setMountedTabs((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [tab]);
  const mounted = (k: TabKey) => mountedTabs.has(k);
  const market = useMarket();
  const hasDeal = market.stocks.some((s) => Number.isFinite(s.amount) && s.amount > 0);
  useEffect(() => {
    if (!hasDeal) return;
    setMountedTabs((prev) => (prev.has('recommend') ? prev : new Set(prev).add('recommend')));
  }, [hasDeal]);

  /* 【2026-12-02 甲方实抓】「AI 荐股还得点一下」：预挂载只是把荐股页挂在后台算，
   *   首屏仍停在总览 ⇒ 用户必须点「AI 荐股」页签才看得到正在跑/已出票的名单。
   *   ⇒ 与 useRecommendRun 的自动闸门**同口径**（交易日 + 有真实成交额）时，
   *     首次打开直接把当前页落到「AI 荐股」；不满足就照旧落总览（盘前/休市不抢）。
   *   两个边界：① 只在打开页面后的 120 秒内跳一次，用户已经自己逛别处就不抢页；
   *   ② 跳过一次即锁死，之后行情怎么刷都不再改当前页签。 */
  const bootAt = useRef(Date.now());
  const autoJumped = useRef(false);
  useEffect(() => {
    if (autoJumped.current || !hasDeal || tab !== 'overview') return;
    if (Date.now() - bootAt.current > 120000) return;
    if (!isTradingDay(new Date())) return;
    autoJumped.current = true;
    setTab('recommend');
  }, [hasDeal, tab]);

  /* 退役页的跳转处理。
     【卡101 闭环版】游资围观退役成状态板内的通栏明细（回总览 + 定位）。
     【卡103 P1 小活】体系总览导航格撤掉。
     【版式硬指令 2026-10-24】三线速览（影子仓/研究线/回测基准）从总览状态板**挪到持仓页**
     （工单第 3 条：模拟盘数据区放错页）⇒ 体系总览退役落点从「总览状态板」改为「持仓页」。
     这里保留映射只为兼容 `ss:goto-tab` 的老调用（智能助手仍可能报这两个页面名），
     不至于落到空白页。 */
  const RETIRED: Partial<Record<TabKey, TabKey>> = {
    system: 'position',
    hotmoney: 'overview',
    /* 2026-10-24 合并：全市场/条件选股 → 选股库（兼容 AI 与历史 deep-link） */
    market: 'library',
    screener: 'library'
  };
  const go = useCallback((key: TabKey) => {
    const retired = RETIRED[key];
    if (retired) {
      setTab(retired);
      if (retired === 'overview') {
        window.setTimeout(() => {
          window.dispatchEvent(new CustomEvent('ss:board-focus', { detail: key }));
        }, 60);
      }
      return;
    }
    setTab(key);
  }, []);

  /* 页面内「今日荐股 N 只 →」等跳转走这个事件 */
  useEffect(() => {
    const h = (e: Event) => {
      const k = String((e as CustomEvent).detail || '') as TabKey;
      if (TAB_LABELS[k]) go(k);
    };
    window.addEventListener('ss:goto-tab', h as EventListener);
    return () => window.removeEventListener('ss:goto-tab', h as EventListener);
  }, [go]);
  /* 任务卡090：行情总览页的壳层底色（#070d18 + 网格/噪点）挂在 body 上 ——
   * .ov-page 常驻挂载（切页只是 display:none），CSS :has 判不了「可见」，
   * 所以由 tab 状态同步一个类。这是**状态标记**不是动画逻辑：动画仍全在 CSS。 */
  useEffect(() => {
    document.body.classList.toggle('ov-active', tab === 'overview');
  }, [tab]);
  /* 页脚「今天日期」—— 2026-10-10 用户要求「实时显示每天的日期」。
   * ⚠️ 之前页脚只有一个 `__BUILD_TS__`（构建时刻，打包时写死）⇒
   *   用户看到的永远是「发布那天」，而不是今天 ⇒ 那是错的。
   *   ⇒ 改成**运行时取当天**，并在跨零点时自动刷新（见下方 useEffect）。 */
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    /* 每 60 秒查一次；跨了日界就setState → 日期自动更新。
     * ⚠️ 不写「只在零点更新」是因为那要用 setTimeout 对齐到下一个零点，
     *   页面被挂起/休眠后容易错过 ⇒ 轮询更简单也更不容易漏。 */
    const t = setInterval(() => {
      const now = new Date();
      setToday((prev) => (ymdBeijing(now) !== ymdBeijing(prev) ? now : prev));
    }, 60_000);
    return () => clearInterval(t);
  }, []);
  const [selected, setSelected] = useState<StockRow | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  /* 荐股页 → 风控页的名单交接（2026-10-01） */
  const [picks, setPicks] = useState<PickRow[]>([]);
  const watchlist = useWatchlist();
  const riskList = useRiskList();

  /* 【任务卡091 → 版式硬指令 2026-10-24】顶栏现在只剩 Logo/引擎读数一行（导航在左侧
     侧边栏、顶部行情条已按工单取消）。高度测量保留：侧边栏 top 与正文 padding 都依赖
     --topbar-h，手机上字体落地仍会顶行高。 */
  const topbarRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = topbarRef.current;
    if (!el) return;
    let last = -1;
    const apply = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0 && h !== last) {
        last = h;
        document.documentElement.style.setProperty('--topbar-h', h + 'px');
      }
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', apply);
    /* 挂载后按帧核 120 帧（≈2s）：字体/引擎读数都是之后才落位的 */
    let raf = 0;
    let left = 120;
    const tick = () => {
      apply();
      if (--left > 0) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    try { document.fonts?.ready?.then?.(apply); } catch { /* */ }
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', apply);
      window.removeEventListener('orientationchange', apply);
      cancelAnimationFrame(raf);
    };
  }, []);

  /* 【版式硬指令 2026-10-24】顶部行情条（tb-tape + 折叠开关）按工单取消：
     「异动信息并入异动滚动栏」—— MarketTape 整体挪进行情总览页（见 MarketOverview.tsx）。
     tapeFolded/tapePicks/toggleTape 三件套随之删除；`ss_tape_fold` localStorage 键作废不迁移。 */

  /* ── 竞价快照：**到点自抓已退役**（卡103 P1 / 方案 I1）──
   * 旧行为：行情变 live 且处竞价窗口、当天未抓 → 页面上抓一张。
   *   问题就写在前提里：**页面得开着**。9:26 那一刻没开页面，那天的时间轴就空着，
   *   而"开着才准、不开就断"正是卡103 要消灭的形态。
   * 现在：09:26 由本机引擎抓（`scripts/engine/jobs/call-auction.mjs`）落盘 → 页面
   *   在引擎状态条就绪后把产物读进来（见下方 pullEngineCallAuction）。
   *   页面侧只留「刷新」这一个手动动作（用户自己要一张当下快照）。 */
  const enginePulled = useRef(false);
  useEffect(() => {
    if (enginePulled.current) return;
    enginePulled.current = true;
    /* 只拉一次：产物按日粒度更新，轮询没有意义；用户点「刷新」走的是页面自己那张。 */
    void pullEngineCallAuction();
  }, []);

  const openStock = useCallback((s: StockRow) => {
    setSelected(s);
    setDetailOpen(true);
  }, []);

  const closeDetail = useCallback(() => setDetailOpen(false), []);

  const ctxValue = useMemo(
    () => ({ openStock, watchlist, picks, setPicks, riskList }),
    [openStock, watchlist, picks, riskList]
  );
  const klineRange = useKlineRange(); // 全局K线显示范围（一处修改全局生效 + 持久化）

  return (
    <KlineRangeContext.Provider value={klineRange}>
      <AppProvider value={ctxValue}>
        <div className="app">
          {/* 【版式硬指令 2026-10-24】顶栏只剩品牌/引擎读数一行。导航在下面的左侧侧边栏
              （aside.sidenav，按行情/交易/研究三组，导航项全部 button）；顶部横条导航与
              行情条已按工单取消。 */}
          <div className="app-topbar" ref={topbarRef}>
            <Header />
          </div>
          {/* 左侧固定侧边栏（设计基线版式硬指令）：分组导航，全部 button。
              窄屏（<1024）降级为顶部分组横条（同一 DOM，CSS 换排布）——
              手机上没有可收起的侧栏空间，分组语义保持不变。 */}
          <aside className="sidenav" aria-label="主导航">
            {NAV_GROUPS.map((g) => (
              <div key={g.title} className="nav-group">
                {/* 2026-10-27 专业版：恢复「行情/交易/研究」分组小标题。
                    8 个平铺项需要一级语义；窄屏由 pro.css 自动隐藏。 */}
                <div className="nav-group-title">{g.title}</div>
                {g.keys.map((k) => (
                  <button
                    key={k}
                    type="button"
                    className={'nav-item' + (tab === k ? ' active' : '')}
                    aria-current={tab === k ? 'page' : undefined}
                    onClick={() => go(k)}
                  >
                    {navIcon(k)}
                    {TAB_LABELS[k]}
                  </button>
                ))}
              </div>
            ))}
          </aside>
          {/* 卡103：引擎状态条。页面只读 engine/state.json；这里不产生任何业务数字。
              【卡111 P1-7】右下角小圆点（position:fixed），必须挂在 topbar 外面
              （topbar 自带 transform，fixed 子项会被它截留）。 */}
          <EngineStatus />
          {/* 参数登记簿看门狗（2026-10-06）：参数被改动时全站顶部报警。
              放在这里而不是某个页面里 —— 参数影响的是每一个数字，只在一处提示等于没提示。 */}
          <ParamGuard />
          <main className="content">
            {/* 页面级标题：8 个路由共用同一个 <h1>合纵量化</h1> 时，读屏器大纲里每页都叫
                "合纵量化"（F6）。这里给每屏一个语义标题，视觉上隐藏——真正的可见页头
                在 W2 逐页迁移时补，避免现在为了过判据把版式挤变形。 */}
            <h1 className="v2-sr" data-page-title>
              {TAB_LABELS[tab]}
            </h1>
            {/* 各Tab懒挂载、挂过后常驻（非活动用 CSS 隐藏，见上方 mountedTabs）。
                recommend 在行情出现成交额后自动预挂（2026-11-30），开盘后打开页面即自动荐股。 */}
            <div style={{ display: tab === 'overview' ? undefined : 'none' }}>
              {/* 任务卡100：健康简报 / 体系总览 并入本页底部状态板，独立页签退役改跳转。
                  卡101 闭环版：游资围观页同样并入（摘要卡 + 通栏明细）。
                  卡102 尾刀：游资围观导航格撤掉，只剩摘要卡「展开明细」这一个开关。 */}
              <MarketOverview active={tab === 'overview'} onGoTab={(t) => go(t as TabKey)} />
            </div>
            {mounted('library') && (
              <div style={{ display: tab === 'library' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="table" />}>
                  <StockLibrary />
                </Suspense>
              </div>
            )}
            {mounted('sector') && (
              <div style={{ display: tab === 'sector' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <SectorPanorama active={tab === 'sector'} />
                </Suspense>
              </div>
            )}
            {mounted('recommend') && (
              <div style={{ display: tab === 'recommend' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <RecommendTab />
                </Suspense>
              </div>
            )}
            {mounted('ensemble') && (
              <div style={{ display: tab === 'ensemble' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <EnsembleTab />
                </Suspense>
              </div>
            )}
            {mounted('risk') && (
              <div style={{ display: tab === 'risk' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <RiskPanel />
                </Suspense>
              </div>
            )}
            {mounted('position') && (
              <div style={{ display: tab === 'position' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <PositionPanel />
                  <SelfHealCard active={tab === 'position'} />
                  <SystemOverviewPanel active={tab === 'position'} />
                  <PaperAccountPanel active={tab === 'position'} />
                  <PositionBoundary />
                </Suspense>
              </div>
            )}
            {mounted('watch') && (
              <div style={{ display: tab === 'watch' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="table" />}>
                  <Watchlist />
                </Suspense>
              </div>
            )}
            {/* 多窗盯盘（2026-12-01）：active=false 时 codes 置空、不拉 K 线，切走零开销 */}
            {mounted('multigrid') && (
              <div style={{ display: tab === 'multigrid' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <MultiGridPage active={tab === 'multigrid'} />
                </Suspense>
              </div>
            )}
            {/* 相对轮动（2026-12-01）：独立页签，独立加载，不挂在 SectorPanorama 里 */}
            {mounted('rotation') && (
              <div style={{ display: tab === 'rotation' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <RotationPage />
                </Suspense>
              </div>
            )}
            {mounted('ledger') && (
              <div style={{ display: tab === 'ledger' ? undefined : 'none' }}>
                <Suspense fallback={<LoadingState state="loading" variant="cards" />}>
                  <FactorLedgerPanel />
                </Suspense>
              </div>
            )}
          </main>
          <footer className="app-footer">
            新浪财经/腾讯证券公开行情 · 实时 · 今日 {ymdBeijing(today)} · 仅供学习研究，不构成投资建议 ·
            v__APP_VERSION__ · 构建 __BUILD_TS__
          </footer>
        </div>
        {detailOpen && selected && (
          <Suspense fallback={null}>
            <StockDetail stock={selected} onClose={closeDetail} />
          </Suspense>
        )}
      </AppProvider>
    </KlineRangeContext.Provider>
  );
}

export default function App() {
  return (
    <MarketProvider>
      {/* AlertProvider 要读 useMarket（stocks/updatedAt），所以必须挂在 MarketProvider 里面；
          Header 在 Shell 里用 useAlert，所以它要在 Shell 外面。 */}
      <AlertProvider>
        <Shell />
      </AlertProvider>
    </MarketProvider>
  );
}
