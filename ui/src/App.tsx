// 应用壳：数据仓库 + 全局状态（详情抽屉 / 自选股 / K线全局范围）+ 页面路由 + AI 助手
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MarketProvider, useMarket, isAShareTradingNow } from './data/store';
import { pullEngineCallAuction } from './lib/engineCallAuction';
import { matchKeyword } from './lib/searchMatch';
import { fmtDateTime } from './utils/format';
import { fetchKline } from './data/api';
import { fetchDailyKSwitch } from './data/caiyuan';
import type { KlineBar } from './types';
import { AppProvider, KlineRangeContext, useKlineRange, useWatchlist, useRiskList } from './context';
/* 卡117：8 域 barrel 收口 —— 页面路由只从域 index 取组件，不再点名单文件 */
import { Header } from './components/common';
import { navIcon } from './components/common/NavIcons';
import { ParamGuard, RiskPanel } from './components/risk';
import { EngineStatus, FactorLedgerPanel, SystemOverviewPanel } from './components/system';
import { MarketOverview, SectorPanorama } from './components/market';
import { StockLibrary, RecommendTab, Watchlist, StockDetail, EnsembleTab } from './components/pick';
import { PositionPanel, PositionBoundary, PaperAccountPanel } from './components/portfolio';
import { AiAssistant } from './components/ai';
import { renderSnapshot, TAB_LABELS, toYi, type SnapshotWatch, type TabKey } from './lib/aiContext';
import { wencaiCall } from './lib/iwencai';
import type { StockRow } from './types';
import type { PickRow } from './context';

// 页面清单：key 与中文名都取自 aiContext（唯一来源）
//
// 【设计基线版式硬指令（2026-10-24 甲方工单）】导航从顶部横条改为**左侧固定侧边栏**，
// 按「行情 / 交易 / 研究」三组归位；顶部横条导航取消；导航项全部用 button。
//   行情 = 总览 / 选股库 / 行业全景 / 自选股
//   交易 = AI 荐股 / 风控 / 持仓
//   研究 = 条件选股 / 因子台账
// （「预测」页签 2026-10-26 按用户要求整体移除：本地 Kronos 模型预测属纯展示慢查询、
//   不进口径也不参与决策，K5 结算 IC_IR 0.074 早已判否 —— 见 CHANGELOG 1.2.0。
//   体系总览 / 游资围观两个退役 key 的历史决策见 git log —— tab key 仍留在 TabKey 里，
//   aiContext 页面清单是唯一来源，删 key 会连带影响智能助手的页面识别。）
const NAV_GROUPS: { title: string; keys: TabKey[] }[] = [
  { title: '行情', keys: ['overview', 'library', 'sector', 'watch'] },
  { title: '交易', keys: ['recommend', 'ensemble', 'risk', 'position'] },
  { title: '研究', keys: ['ledger'] }
];
const TAB_ORDER: TabKey[] = NAV_GROUPS.flatMap((g) => g.keys);
/* TAB_ORDER 保留给 RETIRED 映射 / mountedTabs 初始化等按序遍历用；导航渲染直接走 NAV_GROUPS。 */

/* 【版式硬指令 2026-10-24】卡098 活3 的「低频页逐格轻标记」随顶部横条导航一起退役：
   分组侧边栏本身就是新的信息层级（行情/交易/研究），字色再降一档反而打乱分组语义。 */

/** 给模型看的当前时间（含星期 —— 它需要知道今天是不是交易日） */
function nowText(): string {
  const d = new Date();
  const w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  return d.toLocaleString('zh-CN', { hour12: false }) + '（周' + w + '）';
}

/** 日K摘要：给助手回答"最近走势如何/在高位吗/放量了吗"用（它自己不能算，只能读） */
async function klineSummary(code: string, days: number) {
  const bars: KlineBar[] = (await fetchDailyKSwitch<KlineBar>(code, () => fetchKline(code, 'day'))).bars;
  if (!bars || bars.length < 5) throw new Error('K线数据不足');
  const n = Math.max(5, Math.min(240, days || 60));
  const seg = bars.slice(-n);
  const first = seg[0];
  const last = seg[seg.length - 1];
  const hi = Math.max(...seg.map((b) => b.high));
  const lo = Math.min(...seg.map((b) => b.low));
  const ma = (k: number): number | null =>
    bars.length >= k ? +(bars.slice(-k).reduce((a, b) => a + b.close, 0) / k).toFixed(2) : null;
  const v5 = bars.slice(-5).reduce((a, b) => a + b.volume, 0) / 5;
  const prev20 = bars.slice(-25, -5);
  const v20 = prev20.length ? prev20.reduce((a, b) => a + b.volume, 0) / prev20.length : null;
  return {
    代码: code,
    区间: first.date + ' 至 ' + last.date + '（' + seg.length + ' 个交易日）',
    区间涨跌幅_pct: +(((last.close / first.close) - 1) * 100).toFixed(2),
    最新收盘: last.close,
    区间最高: hi,
    区间最低: lo,
    距区间最高_pct: +(((last.close / hi) - 1) * 100).toFixed(2),
    MA5: ma(5),
    MA10: ma(10),
    MA20: ma(20),
    MA60: ma(60),
    收盘高于MA20_pct: ma(20) ? +(((last.close / (ma(20) as number)) - 1) * 100).toFixed(2) : null,
    近5日均量_手: Math.round(v5),
    前20日均量_手: v20 ? Math.round(v20) : null,
    量能比_近5日比前20日: v20 ? +(v5 / v20).toFixed(2) : null
  };
}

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
     逐只拉日 K、拖慢首页；改成切到「AI 荐股」时再挂载并自动运行。 */
  const [mountedTabs, setMountedTabs] = useState<Set<TabKey>>(() => new Set<TabKey>(['overview']));
  useEffect(() => {
    setMountedTabs((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [tab]);
  const mounted = (k: TabKey) => mountedTabs.has(k);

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
      if (TAB_LABELS[k]) setTab(RETIRED[k] ? 'overview' : k);
    };
    window.addEventListener('ss:goto-tab', h as EventListener);
    return () => window.removeEventListener('ss:goto-tab', h as EventListener);
  }, []);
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
      setToday((prev) =>
        now.getFullYear() !== prev.getFullYear() ||
        now.getMonth() !== prev.getMonth() ||
        now.getDate() !== prev.getDate()
          ? now
          : prev
      );
    }, 60_000);
    return () => clearInterval(t);
  }, []);
  const [selected, setSelected] = useState<StockRow | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  /* 荐股页 → 风控页的名单交接（2026-10-01）。
   * 【为什么不是风控页自己算】候选名单与买点/止损价必须只有一处分身，
   *   否则会出现"荐股页说止损 9.2、风控页按 9.5 算仓位"这种两个数字打架。
   * 【为什么只放内存】推荐结果是当天实时算的，隔天必须重跑；持久化只会让用户
   *   拿昨天的名单配今天的价 —— 那比没有名单更危险。 */
  const [picks, setPicks] = useState<PickRow[]>([]);
  const watchlist = useWatchlist();
  // 手动加进风控的股票清单（持久化；与荐股名单 picks 分开、生命周期不同，见 context.tsx 注释）
  const riskList = useRiskList();
  const market = useMarket();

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

  /* ---------------- AI 助手接线（2026-10-08） ----------------
   * 【为什么用 ref 存最新状态】工具的闭包会活到下一次提问，而行情每 10 秒刷新一次。
   *   若把 stocks 直接写进 useCallback 依赖，工具要么拿着过期数据、要么整个重建。
   *   用 ref 让"读到的一定是此刻的"。 */
  const aiState = useRef({ market, watchCodes: watchlist.codes, picks, riskCodes: riskList.codes, tab, openStockName: '' });
  aiState.current = {
    market,
    watchCodes: watchlist.codes,
    picks,
    riskCodes: riskList.codes,
    tab,
    openStockName: detailOpen && selected ? selected.name + '(' + selected.code + ')' : ''
  };

  /* ══ AI 已下线（2026-10-09，用户决定）══
   * 下面 buildContext / runTool / aiOpen 现在**没有任何调用点**（入口 JSX 已摘除）。
   * 源码刻意保留：额度回来就能恢复，且省去重写 2380 行已验证代码的成本。
   * 目前它们只是每次行情刷新时多构造两个闭包 —— 代价可忽略，**不值得为省这点算力去动结构**，
   * 动结构反而容易改错（本次就因为数不清 useCallback 的闭合行号而放弃了清理）。
   * 恢复入口见文件末尾那段注释。 */
  /** 生成【此刻的应用状态】——每次提问现算，绝不缓存（行情在变）。⚠️ AI 已下线，当前无调用点 */
  const buildContext = useCallback(() => {
    const s = aiState.current;
    const byCode = new Map(s.market.stocks.map((x) => [x.code, x]));
    const watch: SnapshotWatch[] = [];
    const missing: string[] = [];
    for (const c of s.watchCodes) {
      const q = byCode.get(c);
      if (q) watch.push({ code: c, name: q.name, price: q.price, pct: q.pct });
      else missing.push(c);
    }
    const src =
      s.market.status === 'live' ? '实时'
        : s.market.status === 'loading' ? '正在加载'
          : '获取失败（未显示任何模拟数据）';
    return renderSnapshot({
      now: nowText(),
      tab: s.tab,
      marketStatus: src,
      /* ⚠️ 2026-10-10：带年月日。快照会被复制/存档，只时分无法判断是哪天的数据 */
      updatedAt: s.market.updatedAt ? fmtDateTime(s.market.updatedAt) : '',
      indices: s.market.indices.map((i) => ({ name: i.name, price: i.price, pct: i.pct })),
      stats: s.market.stats,
      industries: s.market.industries,
      watchlist: watch,
      picks: s.picks,
      riskCodes: s.riskCodes,
      openStock: s.openStockName || undefined,
      missingWatch: missing
    });
  }, []);

  /** 工具执行器：AI 的"手"。⚠️ AI 已下线，当前无调用点。
   *  【边界】只有可逆的单个动作（见 lib/aiTools.ts 的说明）。这里再兜一层：
   *   所有写操作都必须先能查到这只票，查不到就不动 —— 宁可不做，不能做错。 */
  const runTool = useCallback(async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const s = aiState.current;
    const code = String(args.code ?? '').trim();
    const byCode = new Map(s.market.stocks.map((x) => [x.code, x]));
    const q = byCode.get(code);

    const needQuote = () => {
      if (!q) return { ok: false, error: '行情列表里没有代码 ' + code + '，先确认代码对不对（用 search_stock 搜名称）' };
      return null;
    };

    switch (name) {
      case 'get_stock_quote': {
        const bad = needQuote();
        if (bad) return bad;
        const x = q as StockRow;
        return {
          ok: true,
          data: {
            代码: x.code, 名称: x.name, 最新价: x.price, 涨跌幅_pct: x.pct,
            今开: x.open, 最高: x.high, 最低: x.low, 昨收: x.prevClose,
            成交额: toYi(x.amount), 换手率_pct: x.turnover, 量比: x.volumeRatio,
            市盈率: x.pe, 市净率: x.pb, 总市值: toYi(x.totalMv), 流通市值: toYi(x.floatMv),
            近60日涨跌幅_pct: x.chg60d, 主力净流入: toYi(x.mainInflow), 所属行业: x.industry
          }
        };
      }

      case 'search_stock': {
        const kw = String(args.keyword ?? '').trim();
        if (!kw) return { ok: false, error: '没给关键词' };
        const hit = s.market.stocks
          .filter((x) => matchKeyword(x, kw))
          .slice(0, 10)
          .map((x) => ({ 代码: x.code, 名称: x.name, 最新价: x.price, 涨跌幅_pct: x.pct }));
        return hit.length
          ? { ok: true, data: hit }
          : { ok: false, error: '没搜到「' + kw + '」，换个关键词试试' };
      }

      case 'get_top_movers': {
        const dir = args.direction === 'down' ? 'down' : 'up';
        const lim = Math.max(1, Math.min(30, Number(args.limit) || 10));
        const sorted = s.market.stocks.slice().sort((a, b) => (dir === 'up' ? b.pct - a.pct : a.pct - b.pct));
        return {
          ok: true,
          data: sorted.slice(0, lim).map((x) => ({
            代码: x.code, 名称: x.name, 最新价: x.price, 涨跌幅_pct: x.pct, 成交额: toYi(x.amount), 行业: x.industry
          }))
        };
      }

      case 'get_industry_ranking': {
        const lim = Math.max(1, Math.min(20, Number(args.limit) || 8));
        if (!s.market.industries.length) return { ok: false, error: '行业数据还没算出来' };
        const asc = s.market.industries.slice().sort((a, b) => b.avgPct - a.avgPct);
        const fmt = (i: { name: string; avgPct: number; upCount: number; totalCount: number }) => ({
          行业: i.name, 平均涨跌_pct: +i.avgPct.toFixed(2), 上涨家数: i.upCount + '/' + i.totalCount
        });
        return { ok: true, data: { 最强: asc.slice(0, lim).map(fmt), 最弱: asc.slice(-lim).reverse().map(fmt) } };
      }

      case 'get_kline_summary': {
        if (!code) return { ok: false, error: '没给代码' };
        try {
          return { ok: true, data: await klineSummary(code, Number(args.days) || 60) };
        } catch (e) {
          return { ok: false, error: 'K线取不到：' + String((e as Error)?.message || e) };
        }
      }

      /* 问财（外部数据源）：原样透传，由 AI 组织成人话（问财规范要求透明传递）。 */
      case 'wencai_query': {
        try {
          return { ok: true, data: await wencaiCall(String(args.kind ?? ''), String(args.query ?? '')) };
        } catch (e) {
          return { ok: false, error: String((e as Error)?.message || e) };
        }
      }
      case 'wencai_search': {
        try {
          return { ok: true, data: await wencaiCall(String(args.kind ?? ''), String(args.query ?? '')) };
        } catch (e) {
          return { ok: false, error: String((e as Error)?.message || e) };
        }
      }

      case 'add_to_watchlist': {
        const bad = needQuote();
        if (bad) return bad;
        const x = q as StockRow;
        if (s.watchCodes.includes(x.code)) {
          return { ok: true, done: x.name + ' 本来就在自选股里，没重复加', data: { code: x.code, already: true } };
        }
        watchlist.add(x.code, x.price, 15);
        return {
          ok: true,
          done: '已把 ' + x.name + '(' + x.code + ') 加进自选股',
          data: { code: x.code, name: x.name, 加入价: x.price, 自选股总数: s.watchCodes.length + 1 }
        };
      }

      case 'remove_from_watchlist': {
        if (!s.watchCodes.includes(code)) {
          return { ok: false, error: code + ' 不在自选股里，没动' };
        }
        const nm = byCode.get(code)?.name || code;
        watchlist.remove(code);
        return { ok: true, done: '已把 ' + nm + '(' + code + ') 移出自选股', data: { code } };
      }

      case 'add_to_risk_list': {
        const bad = needQuote();
        if (bad) return bad;
        const x = q as StockRow;
        if (s.riskCodes.includes(x.code)) {
          return { ok: true, done: x.name + ' 本来就在风控名单里', data: { code: x.code, already: true } };
        }
        riskList.add(x.code);
        return { ok: true, done: '已把 ' + x.name + '(' + x.code + ') 加进风控名单', data: { code: x.code } };
      }

      case 'remove_from_risk_list': {
        if (!s.riskCodes.includes(code)) return { ok: false, error: code + ' 不在风控名单里，没动' };
        const nm = byCode.get(code)?.name || code;
        riskList.remove(code);
        return { ok: true, done: '已把 ' + nm + '(' + code + ') 移出风控名单', data: { code } };
      }

      case 'open_stock': {
        const bad = needQuote();
        if (bad) return bad;
        const x = q as StockRow;
        openStock(x);
        return { ok: true, done: '已打开 ' + x.name + ' 的详情页', data: { code: x.code } };
      }

      case 'switch_tab': {
        const t = String(args.tab ?? '') as TabKey;
        if (!TAB_LABELS[t]) return { ok: false, error: '没有这个页面：' + t };
        if (RETIRED[t]) {
          const dest = RETIRED[t] as TabKey;
          setTab(dest);
          if (dest === 'overview') {
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent('ss:board-focus', { detail: t }));
            }, 60);
          }
          return {
            ok: true,
            done: '「' + TAB_LABELS[t] + '」已并入「' + TAB_LABELS[dest] + '」，已带你过去',
            data: { tab: dest }
          };
        }
        setTab(t);
        return { ok: true, done: '已切到「' + TAB_LABELS[t] + '」', data: { tab: t } };
      }

      default:
        return { ok: false, error: '没有这个工具：' + name };
    }
  }, [watchlist, riskList, openStock]);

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
            {/* 各Tab常驻挂载（非活动用CSS隐藏），保证智能荐股打开页面即自动运行 */}
            <div style={{ display: tab === 'overview' ? undefined : 'none' }}>
              {/* 任务卡100：健康简报 / 体系总览 并入本页底部状态板，独立页签退役改跳转。
                  卡101 闭环版：游资围观页同样并入（摘要卡 + 通栏明细）。
                  卡102 尾刀：游资围观导航格撤掉，只剩摘要卡「展开明细」这一个开关。 */}
              <MarketOverview active={tab === 'overview'} onGoTab={(t) => setTab(t as TabKey)} />
            </div>
            {mounted('library') && (
              <div style={{ display: tab === 'library' ? undefined : 'none' }}>
                <StockLibrary />
              </div>
            )}
            {/* 行业全景（2026-10-11 新增 / 2026-10-12 加实时层）：事实聚合屏。
                ⚠️ `active` 只在切到本页时为真 —— 各 Tab 是**常驻挂载**，不给这个开关的话
                   用户在别的页面上也会每 10 秒打一次 /api/sector（白烧流量）。 */}
            {mounted('sector') && (
              <div style={{ display: tab === 'sector' ? undefined : 'none' }}>
                <SectorPanorama active={tab === 'sector'} />
              </div>
            )}
            {mounted('recommend') && (
              <div style={{ display: tab === 'recommend' ? undefined : 'none' }}>
                <RecommendTab />
              </div>
            )}
            {mounted('ensemble') && (
              <div style={{ display: tab === 'ensemble' ? undefined : 'none' }}>
                <EnsembleTab />
              </div>
            )}
            {mounted('risk') && (
              <div style={{ display: tab === 'risk' ? undefined : 'none' }}>
                <RiskPanel />
              </div>
            )}
            {mounted('position') && (
              <div style={{ display: tab === 'position' ? undefined : 'none' }}>
                <PositionPanel />
                {/* 【版式硬指令 2026-10-24】模拟盘数据区（影子仓 / 研究线 / 回测基准 三线速览）
                    按工单第 3 条从行情总览状态板挪到持仓页 —— 数据是好东西，但放错了页。
                    ⚠️ 只在切到本页时推进（`active`），不在后台空转拉数。 */}
                <SystemOverviewPanel active={tab === 'position'} />
                {/* 纸上模拟账户（2026-10-16）：零真钱的影子跟踪仓，挂在持仓页下方。
                    ⚠️ 只在切到本页时推进（`active`）—— 各 Tab 常驻挂载，不给这个开关会在别的页面上白拉日K。 */}
                <PaperAccountPanel active={tab === 'position'} />
                {/* 持仓页边界说明（任务卡086）：从 PositionPanel 内部搬到**交易日志区之后**，
                    即本页 DOM 末节；默认折叠，展开前不占首屏。文案零改动。 */}
                <PositionBoundary />
              </div>
            )}
            {mounted('watch') && (
              <div style={{ display: tab === 'watch' ? undefined : 'none' }}>
                <Watchlist />
              </div>
            )}
            {mounted('ledger') && (
              <div style={{ display: tab === 'ledger' ? undefined : 'none' }}>
                <FactorLedgerPanel />
              </div>
            )}
          </main>
          <footer className="app-footer">
            新浪财经/腾讯证券公开行情 · 实时 · 仅供学习研究，不构成投资建议 ·
            v__APP_VERSION__ · 构建 __BUILD_TS__
          </footer>
        </div>
        {detailOpen && selected && <StockDetail stock={selected} onClose={closeDetail} />}
        {/* ── AI 助手已下线（2026-10-09，用户决定）────────────────────────────
         * 原因：接入的 Agnes 账号额度为 0（`insufficient_user_quota`，剩余额度 0.000000），
         * 而修好「额度不足被误报成密钥无效」需要用户去服务商充值 —— 主人不愿为一个工具充值。
         *
         * **源码全部保留**（`src/components/AiAssistant.tsx`、`AiSettings.tsx`、`AiAnalysis.tsx`、
         * `src/lib/ai*.ts`、`iwencai.ts`），要恢复只需删掉本段注释并解掉下面两行注释。
         * 保留的理由：① 2380 行已验证过的代码，比重写便宜；
         * ② 额度是会回来的（充值 / 换服务商 / 额度重置），恢复只需几分钟；
         * ③ `aiProvider.ts` 里那两条真实教训（/models 被CDN 间歇缓存会报假绿灯、
         *    max_tokens:1 会让有效密钥被误判为无效）已经写进注释与交接文档，不随删除丢失。
         *
         * 恢复方式：
         *   1. 恢复下面两行 JSX（`<button className="ai-fab">` + `<AiAssistant …>`）
         *   2. 恢复文件顶部 `import { AiAssistant } …` 与 `const [aiOpen, setAiOpen] = useState(false)`
         *   3. 修复 `src/lib/cloud.ts` 里 endpoint 指向的云服务（换域名后 origin 白名单不匹配，
         *      AI 的工具闭环会 403 —— 这个坑 2026-10-09 踩过，没修）
         *
         * ⚠️ 注意：`src/lib/cloud.ts` **不能删** —— 账号登录与自选股云同步还在用它。
         */}
      </AppProvider>
    </KlineRangeContext.Provider>
  );
}

export default function App() {
  return (
    <MarketProvider>
      <Shell />
    </MarketProvider>
  );
}
