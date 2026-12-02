/* 荐股运行逻辑 hook —— 自 RecommendTab 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为：状态、效应、run()/buildReview()/导出导入 全部逐字保留，
 * 主组件只消费返回值。口径与判据注释一律未动。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMarket } from '../../data/store';
import type { StockRow, KlineBar } from '../../types';
import type { MoneyFlowItem } from '../../data/api';
import { readWatchMeta, useApp } from '../../context';
import {
  fetchCrossQuotes, fetchDirectQuoteRows, fetchIndustries, fetchIndexKline,
  fetchIndices, fetchKline, fetchLhb, fetchMoneyFlow, fetchQuote
} from '../../data/api';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import { computeTech, type TechSignals } from '../../utils/indicators';
import {
  autoTune,
  backtestSignal,
  buildReasons,
  buildSellPlan,
  buildVerdict,
  companyScoreOf,
  decideEntry,
  diagnoseRecommendations,
  forecastFromBars,
  loadStrategyVer,
  moneyScoreOf,
  conditionsCheck,
  monsterFactorsOf,
  policyScoreOfStock,
  positionScoreOf,
  saveStrategyVer,
  saveTuned,
  sentimentOf,
  shouldUpgrade,
  STRATEGIES,
  strategyOf,
  techCompositeIC,
  techActsIC,
  TECH_IC_WEIGHTS,
  collectSignalTrades,
  type Diagnosis,
  type RecommendResult,
  type SignalTrade,
  type StrategyConfig
} from '../../lib/recommend';
import { portfolioBacktest, type PortfolioStat } from '../../lib/portfolioBacktest';
import { fmtPct } from '../../utils/format';
import { limitDetectOf } from '../../utils/flags';
import { errMsg } from '../../utils/errMsg';
import { isTradingDay } from '../../utils/tradingCalendar';
import { buildWatchReview, type OriginRecord, type WatchReview } from '../../lib/watchReview';
import {
  settleRecLogs,
  ymdOf,
  type SettleLog,
  type SettleStats
} from '../../lib/recSettle';
import { gateOf, GATE_RULE_TEXT } from '../../lib/gate';
import { HOLD_DAYS, ROUND_TRIP_COST } from '../../lib/recSettle';
import { signScaleOf } from '../../lib/sentimentCurve';
import { TOP_N, pickBand } from '../../lib/paramLock';
import { ctrlSeedOf, pickRandomFromPool, randomControlOf, type RandomControlResult } from '../../lib/randomControl';
import { publishPicks } from '../../data/pickStore';
import {
  applyVerifiedFilters,
  type FilterDecision
} from '../../lib/verifiedFilters';
import { useRegime } from '../../lib/useRegime';
import { loadLogs, saveLogs, type RecLog } from './recLogStore';
import { detectEnv, getBars, type EnvState } from './recEnv';

export function useRecommendRun() {
  const market = useMarket();
  /* 【2026-10-08，10-10 更新】行情是否**真的取到了**：状态正常 + 至少一只票有有限价格。
   *   · ⚠️ 2026-10-10：原注释写的 `status === 'mock'`（拉取失败后拿假数据顶上）**已不存在**，
   *     演示模式整体删除，失败就是 error + 空列表；
   *   · 全 NaN 的骨架数据（api.ts 已改为直接抛错，这里是双保险）也不算。
   * 用途：把「盘前无成交」与「行情根本没取到」这两件完全不同的事分开 —— 旧版混成一句
   * "当前为盘前/集合竞价时段"，行情源不可达（预览窗口 CSP / 公司网 / 断网）时会**谎报盘前**。 */
  const quoteOk = useMemo(
    () => market.status === 'live' && market.stocks.some((s) => Number.isFinite(s.price)),
    [market.status, market.stocks]
  );
  const { openStock, watchlist, setPicks } = useApp();
  const [results, setResults] = useState<RecommendResult[] | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [logs, setLogs] = useState<RecLog[]>([]);
  const [notice, setNotice] = useState('');
  const [strategy, setStrategy] = useState<StrategyConfig>(() => strategyOf(loadStrategyVer()));
  const [upgraded, setUpgraded] = useState(false);
  const [diag, setDiag] = useState<Diagnosis | null>(null);
  const [lhbMap, setLhbMap] = useState<Map<string, number>>(new Map());
  const [env, setEnv] = useState<EnvState | null>(null);
  const [sent, setSent] = useState<{ label: string; advice: string; upRatio: number; limitUpCount: number; phase: string } | null>(null);
  /* 【卡111 P0-2】页面上显示的「情绪/上涨占比/涨停」必须**跟着行情走**，不是「上次运行那一刻」的快照。
   *   旧版只显示 `sent`（run() 里 set 一次）⇒ 盘中行情刷新后，这里写 24.9%、状态板和风控页已经 24.0%/24.3%。
   *   `sentimentOf()` 本身就是唯一计算入口（内部走 upRatioOf），拿它算实时值即可，不多造口径。
   *   `sent` 仍保留：首帧没有行情时用它兜底，run() 里判档/出票逻辑也仍用当次运行的值。 */
  const liveSent = useMemo(
    () => (market.stocks.length > 0 ? sentimentOf(market.stocks) : null),
    [market.stocks]
  );
  /** 页面显示用的情绪：实时优先，没行情时退回上次运行的快照（不会出现两块空） */
  const sentView = liveSent ?? sent;
  /* 档位（2026-10-12 加 · 2026-10-13 改为"唯一入口"）：与风控页**同一个纯函数**
   * （`regimeConfig.currentRegime()`，经 `useRegime` 接进来）。
   * ⚠️ 本页**只读**它，不自己判档 —— 页面上出现的每个档位数字/名字都来自这一个对象。
   *   出票纪律用它的 `theoretical`（即时），风险预算用它的 `effective`（防抖后）。 */
  const regimeInfo = useRegime();
  /* 卡2③：逆向信号渐进压制 —— 情绪分位 >80 起把 sign=+1（超跌低吸类）规则权重线性压到 95 封底。
   * 系数来自 `regimeInfo.contrarianFactor`（唯一入口派生，本页不算分位）；
   * ref 是因为 buildOut 在异步回调里执行，取**跑那一刻**的最新系数（render 时刷新）。
   * 缺省全 1 = 不压制（分位没算出来 / 市场不过热时，打分与原来逐字一致）。 */
  const contraFactor = regimeInfo.contrarianFactor ?? 1;
  const contraScaleRef = useRef<number[]>(TECH_IC_WEIGHTS.map(() => 1));
  const prevContraRef = useRef<number>(1);
  if (contraFactor !== prevContraRef.current) {
    prevContraRef.current = contraFactor;
    contraScaleRef.current = contraFactor === 1
      ? TECH_IC_WEIGHTS.map(() => 1)
      : signScaleOf(contraFactor, TECH_IC_WEIGHTS.map((r) => r.sign));
  }
  const [idxNow, setIdxNow] = useState<number | null>(null);
  const [topN, setTopN] = useState(TOP_N);
  // 冰点期自选股盘点结果（空仓期的替代视图）
  const [review, setReview] = useState<WatchReview | null>(null);
  // 盘点落款时刻：让「重新盘点」点下去一定看得见"刚跑过"（B14 规矩）
  const [reviewAt, setReviewAt] = useState<Date | null>(null);
  /* 【2026-10-13】池外直取行情（全市场池取不到的自选股，如金融/高价股）。
   * 存成 ref 而不是 state：① 它只喂盘点本轮的 K 线/评分与"点名字开详情"，
   * 不需要触发重渲染（盘点结果 setReview 已经会渲染）；② 免得再引一条 state 链。 */
  const extraRowsRef = useRef<Map<string, StockRow>>(new Map());
  /* 本批被「已验证过滤器」剔除的票（透明度 UI，2026-10-12 新增）。
   * 产品灵魂：被剔的票**不能无声消失**，否则又变回黑箱。
   * 每轮荐股时由 `buildOut` 填充；用户可点开看名单与依据（引用台账判决原文）。 */
  const [dropped, setDropped] = useState<{ code: string; name: string; by: FilterDecision[] }[]>([]);
  /* ⚠️ `buildOut` 是闭包内函数、且在 `useEffect` 里被调用多次（主路径 + 逐级兜底），
   *   直接 `setDropped` 会在同一次效应里被覆盖多次 ⇒ 用一个**可变引用**累计，
   *   效应末尾一次性 `setDropped([...ref])`。 */
  const droppedByVerified: { code: string; name: string; by: FilterDecision[] }[] = [];
  // 荐股落款时刻：同理 —— 结果与上次一样时，没有时间戳用户就分不清"跑了"还是"没跑"
  const [ranAt, setRanAt] = useState<Date | null>(null);
  // 实盘对账结果（唯一口径见 lib/recSettle.ts）：次日开盘买 → 持 5 个交易日收盘卖 → 扣成本
  const [settle, setSettle] = useState<SettleStats | null>(null);
  /* 对账已拉好的日K（不复权）——历史荐股记录的「次日涨跌」**复用同一份**，
   * 不另开数据源、不重复请求（次日涨跌与对账用的本来就是同一批K线）。 */
  const [barsMap, setBarsMap] = useState<Map<string, KlineBar[]>>(new Map());
  // 随机对照组（唯一口径见 lib/randomControl.ts）：同池同法随机抽 → 回答"是不是运气"
  const [rand, setRand] = useState<RandomControlResult | null>(null);
  // 组合级回测（2026-10-11 补齐缺口）：本轮候选全部信号的逐笔样本 → 净值/回撤/年化/夏普
  const [portStat, setPortStat] = useState<PortfolioStat | null>(null);
  // 妖股/主升因子开关（2026-10-11 补齐缺口）：稳健模式默认隐藏追强信息——
  // 妖股因子（涨停记忆/连板/竞价强度）与主信号（低位反弹/均值回复）方向相反，
  // 摆在同一张卡会让用户以为推荐逻辑在追强。开关默认「稳健」，打开才显示，且明确标注不影响排序。
  const [monsterMode, setMonsterMode] = useState<'robust' | 'monster'>(() =>
    localStorage.getItem('ss_monster_mode') === 'monster' ? 'monster' : 'robust'
  );
  const toggleMonsterMode = () => {
    setMonsterMode((m) => {
      const next = m === 'robust' ? 'monster' : 'robust';
      localStorage.setItem('ss_monster_mode', next);
      return next;
    });
  };
  const [settling, setSettling] = useState(false);
  // 「重新对账」的计数器：自增即触发重跑（并绕开 K 线缓存，真的重新拉）
  const [settleTick, setSettleTick] = useState(0);
  // 对账落款时刻：让「重新对账」点下去一定看得见「刚跑过」（B14 规矩）
  const [settleAt, setSettleAt] = useState<Date | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const autoRan = useRef(false);

  useEffect(() => {
    setLogs(loadLogs());
    // 拉取当前上证指数点位，用于荐股记录"跑赢大盘"对照
    (async () => {
      try {
        const idxs = await fetchIndices();
        const sh = idxs.find((i) => i.code === '000001');
        if (sh && Number.isFinite(sh.price)) setIdxNow(sh.price);
      } catch {
        /* 静默 */
      }
    })();
  }, []);

  // 荐股记录对账：拉不复权日K（对账必须用真实成交价，前复权会篡改历史价）+ 上证指数日K
  useEffect(() => {
    if (logs.length === 0) {
      setSettle(settleRecLogs([], new Map(), []));
      setRand(randomControlOf([], new Map(), []));
      return;
    }
    let cancelled = false;
    // 用户点「重新对账」时绕开 5 分钟 K 线缓存，真的重新拉一遍（否则数字一字不变＝看着像没反应）
    const fresh = settleTick > 0;
    (async () => {
      setSettling(true);
      try {
        // 真实推荐票 + 随机对照票一起拉行情（对照组走的是同一个接口、同一套参数，
        // 否则"同口径"就只是嘴上说说 —— 资料来源不同本身就会造出差异）
        const codes = [
          ...new Set([
            ...logs.flatMap((l) => l.items.map((i) => i.code)),
            ...logs.flatMap((l) => l.ctrl || [])
          ])
        ];
        const barsMap = new Map<string, KlineBar[]>();
        /* 【2026-11-16 修「数据暂缺」】结算按**日期覆盖**拿 K（rowOf 按日期精确匹配荐股日那根），
           每只要覆盖到它自己最近一次荐股日 —— 否则旧引擎快照（对池外票停更）凭 60 根旧 K
           骗过「≥30 根」判定，荐股日那根不在里面 ⇒ 整块结算「数据暂缺」。缺该日就退腾讯。 */
        const needDayOf = new Map<string, string>();
        for (const l of logs) {
          const d = ymdOf(l.time);
          for (const c of [...l.items.map((i) => i.code), ...(l.ctrl || [])]) {
            const cur = needDayOf.get(c);
            if (!cur || d > cur) needDayOf.set(c, d);
          }
        }
        const queue = [...codes];
        const worker = async () => {
          while (queue.length) {
            const c = queue.shift()!;
            try {
              const bars = (await fetchDailyKSwitch(c, () => fetchKline(c, 'day', undefined, { adjust: 'none', fresh }), { needThrough: needDayOf.get(c) })).bars;
              if (bars && bars.length > 0) barsMap.set(c, bars);
            } catch {
              /* 单只K线失败不影响整体对账 */
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, codes.length) }, () => worker()));
        let idxBars: KlineBar[] = [];
        try {
          idxBars = await fetchIndexKline('000001', 140);
        } catch {
          /* 指数缺失时超额留空，不影响胜率 */
        }
        if (!cancelled) {
          setBarsMap(barsMap); // 供「历史荐股记录」算次日涨跌（同一份K线，不再拉一遍）
          setSettle(settleRecLogs(logs as unknown as SettleLog[], barsMap, idxBars));
          setRand(randomControlOf(logs, barsMap, idxBars));
          setSettleAt(new Date());
        }
      } finally {
        if (!cancelled) setSettling(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [logs, settleTick]);

  // 打开页面自动运行。三道闸门，缺一不可：
  //   ① 今天是交易日（判断走唯一真源 utils/tradingCalendar.ts）—— 2026-10-06 用户拍板：
  //      休市日拿到的行情是**上一交易日的旧数据**，照它自动产出的「推荐」推荐日落在假期里、
  //      买卖价也是陈旧的，既不真实又会把荐股台账搞脏；
  //   ② 行情已就绪；
  //   ③ 有真实成交额（盘前/竞价阶段成交额全 0，自动荐股会产生失真记录）。
  // ⚠️ 手动「重新荐股」按钮**不受这三道闸门限制**（用户休市日想看看上一交易日的情况，就让他看）。
  useEffect(() => {
    if (autoRan.current) return;
    if (market.stocks.length > 0) {
      if (!isTradingDay(new Date())) {
        autoRan.current = true; // 本轮的自动流程到此为止，免得每次行情刷新都重复弹提示
        setNotice('今天休市，不自动荐股。想看上一交易日的数据，可以点「重新荐股」。');
        return;
      }
      const hasDeal = market.stocks.some((s) => Number.isFinite(s.amount) && s.amount > 0);
      if (market.status === 'error') {
        /* ⚠️ 2026-10-10：**演示数据模式已删除** ⇒ 这里不再有「已切换为演示数据」这种状态。
         *
         *   旧行为：行情没取到时机制会切到假数据，然后荐股照跑，
         *   拿模拟价格算出「推荐理由」，用户根本不知道那是编的。
         *
         *   ⇒ 现在失败就是失败：不自动荐股，直接说清「没取到实时行情」+ 给重试入口。
         */
        autoRan.current = true;
        setNotice('没取到实时行情，本次不荐股 —— 点下面的「重新获取行情」重试。');
      } else if (hasDeal) {
        autoRan.current = true;
        run();
      } else if (market.status === 'loading') {
        // 还在加载：不表态，等结果出来再判（免得刚打开就报"盘前"）
      } else if (!quoteOk) {
        setNotice('没取到实时行情（行情源不可达或被网络限制），本次没有自动荐股。点下面的「重新获取行情」再试。');
      } else {
        setNotice('当前为盘前/集合竞价时段，暂无成交数据。开盘后（9:30）将自动荐股，或点击"重新荐股"。');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  /* 【2026-11-12 修·自动出票不触发】原依赖只有 `market.stocks.length` 与 `market.status`：
   *   开盘后行情实时刷新**只改 `amount`**（stocks.length 不变、status 仍是 'live'），
   *   依赖不重跑 ⇒ 有成交后永不再自动 run() ⇒ 用户必须手动点「AI 荐股」才出票
   *   （正是甲方 11-12 实抓的「不自动出票、点开才出」）。
   * ⇒ 补 `market.updatedAt`：store 每次行情 tick 都更新它（observeTag 同字段），
   *   开盘那一刻必然触发重判，配合 `autoRan.current` 锁保证只自动跑一次。 */
  }, [market.stocks.length, market.status, market.updatedAt]);

  /* 前端荐股结果对外广播（模块级 store）：让总览页心跳行 / 数据管道「今日荐股」/ 中心圆环
     与荐股页读同一份现算结果（2026-11-12 甲方「去统一去」统一口径）。
     仅当这几个值变化时广播，避免每帧重渲染。 */
  useEffect(() => {
    publishPicks({ results, running, topN, ranAt: ranAt ? ranAt.getTime() : null });
  }, [results, running, topN, ranAt]);

  const aggBacktest = useMemo(() => {
    if (!results || results.length === 0) return null;
    const valid = results.filter((r) => r.backtest && Number.isFinite(r.backtest.win3));
    if (valid.length === 0) return null;
    const avg = (f: (b: { win3: number; win5: number; win10: number }) => number) =>
      Math.round((valid.reduce((s, r) => s + f(r.backtest!), 0) / valid.length) * 10) / 10;
    return {
      n: valid.length,
      win3: avg((b) => b.win3),
      win5: avg((b) => b.win5),
      win10: avg((b) => b.win10),
      avgR10: Math.round((valid.reduce((s, r) => s + (r.backtest?.avgR10 ?? 0), 0) / valid.length) * 100) / 100,
      bigGain: Math.round((valid.reduce((s, r) => s + (r.backtest?.bigGain10 ?? 0), 0) / valid.length) * 10) / 10,
      samples: valid.reduce((s, r) => s + (r.backtest?.samples ?? 0), 0)
    };
  }, [results]);

  async function run(useVer?: number, keepNotice = false, upCount = 0) {
    const ver = useVer ?? strategy.version;
    setRunning(true);
    setResults(null);
    // 组合级回测需要同期上证指数算超额；拉失败不阻断主流程（excess 记 NaN，组合统计照常出）
    let idxBars: KlineBar[] | null = null;
    try {
      idxBars = await fetchIndexKline('000001', 140);
    } catch {
      idxBars = null;
    }
    setPortStat(null);
    if (!keepNotice) {
      setNotice('');
      setUpgraded(false);
    }
    try {
      /*⚠️ 2026-10-10：原先这里有一段「当前为演示数据模式，荐股结论基于模拟行情」，
       * 演示模式已整体删除 ⇒ 该分支去掉。
       *⚠️ 且**不再允许任何情况下的假数据荐股** —— 演示模式存在的最后入口在此，已封。 */
      if (market.stocks.length === 0) {
        setNotice('行情数据尚未就绪，请稍后重试');
        return;
      }
      // 情绪周期分档（框架②）：市场宽度（上涨占比/涨停家数）决定荐股只数与仓位——冰点0（空仓，改盘点自选股）/修复3/发酵起5
      const sentEnv = sentimentOf(market.stocks);
      setSent({ label: sentEnv.label, advice: sentEnv.advice, upRatio: sentEnv.upRatio, limitUpCount: sentEnv.limitUpCount, phase: sentEnv.phase });
      // 环境过滤（框架第5层保留）：大盘20日线下=弱势再压一档（冰点/修复期只留 1-3 只），线上按情绪分档
      const envState = await detectEnv();
      setEnv(envState);
      /* 「采集专用」开关（2026-10-12 加）—— 唯一置位者是 `scripts/forward-auto.mjs` 的无头浏览器。
       *
       * 【为什么需要它】前向台账（`_cache/forward/`）要的是「**每个交易日**一份当日池子快照」，
       *   判定日 2027-01-14 用。而冰点期按纪律不出票 ⇒ 早 return ⇒ **池子根本不构造** ⇒
       *   台账在冷市里永远是空的，白等 60 个交易日。偏偏冰点期是最需要前向证据的时候
       *   （`REGIME_MAP.emitStocks` 那个悬置：冰点期到底该不该出票，缺的正是绝对收益）。
       *
       * 【它不破纪律】纪律管的是「**给用户看什么**」；本开关管的是「**要不要为研究多算一遍池子**」。
       *   ⇒ 采集模式下，凡是用户可见的写入（名单 / 风控候选 / 自选股 / 荐股记录）**一律被挡**
       *     （见下方各处 `!COLLECT`），只在最后多挂一份 `kind:'collect'` 的快照。
       *     ⚠️ 那条快照在台账里与真实推荐**分开记**（`index.csv` 的 `kind` 列），
       *        绝不许混进"推荐战绩"（未出票日的票 ≠ 我们推过的票）。
       *   ⇒ 真实用户走不到这条分支；采集环境是 headless + 独立 profile。 */
      const COLLECT = (window as unknown as Record<string, unknown>).__ss_collect === true;
      const topN = COLLECT && sentEnv.topN === 0
        ? TOP_N // 采集：冰点期也把池子算出来（但**不出票** —— 出票相关的写入全在下方被挡）
        : Math.min(TOP_N, envState && !envState.strong ? Math.min(sentEnv.topN, 3) : sentEnv.topN);
      setTopN(topN);
      // 冰点期（topN=0）：按纪律不出全市场新票 —— 不再空跑 4900 只的全市场抓取，
      // 改为盘点自选股（我们自己选出来的票），在这批票里挑出现在最值得关注和推荐的那只。
      if (topN === 0) {
        setResults([]);
        setPicks([]); // 冰点期不出新票 → 风控页必须同步清空，否则会拿着上一轮名单让人下单
        setReview(null);
        setNotice(
          /* 【卡111 P2-12】原来是三段话叠罗汉（长提示 + 盘点面板导语 + 空态块），说的都是同一件事。
           *   现在只留一句；判据串「按纪律不出新票」**必须保留**（采集链按它认冰点，见 audit B28）。
           *   ⚠️ 出票纪律按**当日实测占比即时判定**、风险档位走**防抖确认**，两者本来就是两条链；
           *      下方档位条会把「确认中」写清楚，这句提示不再复读。 */
          '今天' + sentEnv.label + '，按纪律不出新票。'
        );
        /* 历史荐股记录留痕（2026-10-14）——「**不出票 ≠ 那天没跑**」。
         * 冰点期按纪律不出票，此前**不写任何记录** ⇒ 回看列表里这一天凭空消失，
         * 用户分不清「空仓躲过一跌」和「程序没运行」。这里补一条空记录（items 为空 = 冰点未出票）。
         * ⚠️ 采集模式必须挡：`ss_recommend_logs` 是用户可见战绩的数据源，
         *    collect 的票是"若出票会买什么"，混进去就是伪造战绩（与上方各处同一道 `!COLLECT` 闸门）。
         * ⚠️ 幂等：同一天已有记录就不再写 —— 否则连点几次「重新荐股」会刷出一串空记录。 */
        if (!COLLECT) {
          const cur = loadLogs();
          const today = ymdOf(Date.now());
          if (!cur.some((l) => ymdOf(l.time) === today)) {
            const empty: RecLog = { id: 'x' + Date.now(), time: Date.now(), items: [] };
            const next = [empty, ...cur];
            saveLogs(next);
            setLogs(next);
          }
        }
        await buildReview(sentEnv, envState);
        return;
      }
      const cfg = strategyOf(ver);
      const effCfg =
        envState && !envState.strong
          ? { ...cfg, minTech: Math.min(68, cfg.minTech + 8), minP10: Math.min(55, (cfg.minP10 ?? 0) + 10) }
          : cfg;
      // 风险警示股整体排除：ST 与 *ST 退市风险高、退市整理股随时停牌摘牌，
      // （⚠️ 别写成「S T 斜杠星 S T」那种串：行注释里出现块注释开头符号，会让"剥注释"的断言把后面的代码整段吃掉）
      // 既不能按常态价进出、也不属于"可交易候选"。这是交易纪律，不做成可调参数。
      // （注：排除理由不是"涨跌停只有 5%"——主板 ST 自 2026-07-06 起已与普通股同为 10%）
      /* ⚠️⚠️ **硬约束（用户 2026-10-10 原话）**：
 *   「以后所有的动向只能在这些池子里的股票中选」
 *
 *   ⇒ 荐股候选**只能**来自 `market.stocks`（数据入口第一道门之后），
 *     不得从任何其它数据源取票（自选股、行业榜、龙虎榜…）。
 *
 * ✅ **本行的数据源天然满足这条约束** —— `market.stocks` 已经在
 *   `fetchMarketList`（api.ts）与 `store.tsx` 里过了门：
 *   ST/*ST/退市、科创板/北交所/新三板、创业板、资源类、金融杠杆、高价股全部挡掉。
 *   ⇒ **只要不改数据源，约束自动成立。**
 *
 * ⚠️⚠️ **原来的 `Math.max(effCfg.poolSize, 120)` 已删除（2026-10-10）**
 *   它会在 `poolSize` 被调小时**强行拉回 120 只** ——
 *   等于绕过用户设置、把本该被排除的票重新放回候选。
 *   ⇒ 池子大小现在就是 `poolSize`，配多少是多少；候选不足就少推，不许硬凑。
 */
      const tradable = market.stocks;
      // 候选池：成交额前 N（**不做下限兜底** —— 见上方「硬约束」注释）
      let pool = [...tradable].sort((a, b) => b.amount - a.amount).slice(0, effCfg.poolSize);

      // 用最新实时行情刷新候选池（避免使用页面加载时的过期快照：竞价/盘中成交额与价格会变化，
      // 过期快照会导致候选池乱序或全被基本面过滤）
      try {
        const qm = await fetchQuote(pool.map((s) => s.code));
        pool = pool.map((s) => {
          const q = qm.get(s.code);
          if (!q) return s;
          return {
            ...s,
            price: q.price ?? s.price,
            pct: q.pct ?? s.pct,
            chg: q.chg ?? s.chg,
            amount: q.amount ?? s.amount,
            turnover: q.turnover ?? s.turnover,
            pe: q.pe ?? s.pe,
            pb: q.pb ?? s.pb,
            high: q.high ?? s.high,
            low: q.low ?? s.low,
            open: q.open ?? s.open,
            prevClose: q.prevClose ?? s.prevClose,
            totalMv: q.totalMv ?? s.totalMv,
            floatMv: q.floatMv ?? s.floatMv,
            volume: q.volume ?? s.volume,
            amplitude: q.amplitude ?? s.amplitude,
            volumeRatio: q.volumeRatio ?? s.volumeRatio,
            bid1Vol: q.bid1Vol ?? s.bid1Vol,
            ask1Vol: q.ask1Vol ?? s.ask1Vol
          };
        });
        // 刷新后按最新成交额重排（无成交额时以换手率/成交量兜底，NaN 归 0 避免乱序）
        const liq = (s: StockRow): number => {
          if (Number.isFinite(s.amount) && s.amount > 0) return s.amount;
          if (Number.isFinite(s.turnover) && s.turnover > 0) return s.turnover * 1e6;
          if (Number.isFinite(s.volume) && Number.isFinite(s.price) && s.price > 0) return s.volume * s.price;
          return 0;
        };
        pool.sort((a, b) => liq(b) - liq(a));
      } catch {
        /* 刷新失败则使用现有快照 */
      }

      // 妖股候选池补充：成交额居前池（流动性）之外，补入"市值≤300亿且换手活跃"的小盘股，
      // 保证市值≤300亿约束下候选充足（否则池子过窄，主流小盘候选缺失）
      try {
        const smallCapActive = tradable
          .filter(
            (s) =>
              Number.isFinite(s.totalMv) && s.totalMv <= 300e8 &&
              Number.isFinite(s.turnover) && s.turnover >= 3 &&
              Number.isFinite(s.amount) && s.amount > 0
          )
          .sort(
            (a, b) =>
              b.turnover * Math.log10(1 + b.amount / 1e6) -
              a.turnover * Math.log10(1 + a.amount / 1e6)
          )
          .slice(0, 60);
        for (const s of smallCapActive) {
          if (!pool.some((p) => p.code === s.code)) pool.push(s);
        }
      } catch {
        /* 补充池失败不影响主池 */
      }

      // 左侧埋伏池补充（核心优化）：候选池不再只由"当日已放量/已启动"的股票构成，
      // 补入"未大涨(涨幅<5%) + 温和放量(换手1~15%) + 小市值(≤300亿)"的启动前股票，
      // 保证推荐的是还没涨、具备启动空间的低位标的，而不是涨停后才进场的追高标的
      try {
        const lowStarters = tradable
          .filter(
            (s) =>
              Number.isFinite(s.pct) && s.pct >= -3 && s.pct < 5 &&
              Number.isFinite(s.totalMv) && s.totalMv <= 300e8 &&
              Number.isFinite(s.turnover) && s.turnover >= 1 && s.turnover <= 15 &&
              Number.isFinite(s.amount) && s.amount > 0
          )
          .sort(
            (a, b) =>
              b.turnover * Math.log10(1 + b.amount / 1e6) -
              a.turnover * Math.log10(1 + a.amount / 1e6)
          )
          .slice(0, 100);
        for (const s of lowStarters) {
          if (!pool.some((p) => p.code === s.code)) pool.push(s);
        }
      } catch {
        /* 左侧池失败不影响主池 */
      }

      // 行业统计数据：正常路径下首页加载时已由内置行业映射本地聚合好，零网络依赖。
      // 此前判据是「池里有票缺行业 或 无统计」，会因少数几只无行业映射的票就触发整棵
      // 新浪证监会行业树抓取（~130 个请求）；现在只在完全没有统计时才兜底拉一次。
      let indStats = market.industries;
      if (indStats.length === 0) {
        try {
          indStats = (await fetchIndustries()).stats;
        } catch {
          /* 行业数据不可用时按空处理 */
        }
      }
      const codeMap: Record<string, string> = {};
      const industryOf = (code: string, fallback: string) => codeMap[code] || fallback || '';

      setProgress({ done: 0, total: pool.length });
      let done = 0;
      const queue = [...pool];
      const techMap = new Map<string, TechSignals>();
      const barsMap = new Map<string, KlineBar[]>();
      const worker = async () => {
        while (queue.length) {
          const s = queue.shift()!;
          try {
            const bars = await getBars(s.code);
            if (bars) {
              const tech = computeTech(bars, s);
              techMap.set(s.code, tech);
              barsMap.set(s.code, bars);
            }
          } catch {
            /* 跳过K线异常的个股 */
          }
          done++;
          setProgress({ done, total: pool.length });
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, pool.length) }, () => worker()));
      setProgress(null);

      // 资金/量能确认（框架①）：对可能通过硬过滤的候选预拉主力净流入（新浪按日接口，6并发，取最近交易日）
      const moneyMap = new Map<string, MoneyFlowItem>();
      try {
        const preCandidates = pool
          .filter(
            (s) =>
              Number.isFinite(s.pct) && s.pct < limitDetectOf(s.code, s.name) &&
              (!Number.isFinite(s.pe) || s.pe > 0) &&
              (!Number.isFinite(s.totalMv) || s.totalMv <= 300e8)
          )
          .slice(0, 130);
        const mf = await fetchMoneyFlow(preCandidates.map((x) => x.code));
        for (const [k, v] of mf) {
          moneyMap.set(k, v);
        }
      } catch {
        /* 资金流接口不可用时按中性处理（不影响荐股主流程） */
      }

      const buildOut = (c: StrategyConfig, looseFund = false): RecommendResult[] => {
        const arr: RecommendResult[] = [];
        /* 本批被「已验证过滤器」（`verifiedFilters.ts`）剔除的票 —— 只用于**透明度 UI**。
         * ⚠️ 每次 `buildOut` 调用都会重置：兜底分支重跑时，以**最后一次**为准（避免重复计数）。 */
        droppedByVerified.length = 0;
        // 第三步（2026-10-08）：IC 加权综合分所需的"当日池内每条规则触发比例" p_i（5.3.4 写死 p_i=池内触发比例）
        const poolPrev: number[] = (() => {
          const cnt = new Array(TECH_IC_WEIGHTS.length).fill(0);
          let n = 0;
          for (const s of pool) {
            const tech = techMap.get(s.code);
            if (!tech) continue;
            n++;
            const acts = techActsIC(tech, s);
            for (let i = 0; i < acts.length; i++) if (acts[i]) cnt[i]++;
          }
          return cnt.map((c2) => (n ? c2 / n : 0));
        })();
        for (const s of pool) {
          const tech = techMap.get(s.code);
          if (!tech) continue;
          const sInd = industryOf(s.code, s.industry);
          const pol = policyScoreOfStock({ ...s, industry: sInd }, indStats);
          const bars = barsMap.get(s.code)!;
          const mf = moneyMap.get(s.code) ?? null;
          const money = moneyScoreOf(mf, s);
          // 资金硬过滤（框架①执行）：主力净流入占比 < -8% 视为资金不认，剔除；兜底放宽到 -15%
          if (mf && Number.isFinite(money.mainRatio) && money.mainRatio < (looseFund ? -15 : -8)) continue;
          const factors = {
            tech: techCompositeIC(tech, s, poolPrev, contraScaleRef.current), // 第三步：IC 加权综合分（取代原手拍 flat-sum 技术分）；卡2③：过热时逆向规则渐进压制
            policy: pol.score,
            company: companyScoreOf(s),
            position: positionScoreOf(bars, s.price),
            money: money.score
          };
          const entry = decideEntry(s, tech, bars);
          const forecast = forecastFromBars(bars, s.price);
          const backtest = backtestSignal(bars, entry.tag, s.code, s.name);
          const monster = monsterFactorsOf(bars, s);
          const sell = buildSellPlan(bars, s, tech, entry);
          const verdict = buildVerdict(s, tech);
          const strongForm = tech.macdCross === 'gold' || tech.breakHigh || tech.maAlign;
          // 进场纪律硬过滤（核心优化·左侧埋伏）：已涨停/大涨的股票不推荐——
          // 涨停(按板块阈值)买不进、当日大涨(≥7%)追高风险高，推荐=给出现在能进的进场价，不是让你追高
          if (Number.isFinite(s.pct) && s.pct >= limitDetectOf(s.code, s.name)) continue; // 涨停/接近涨停：始终剔除（无法按推荐价进场）
          if (!looseFund && Number.isFinite(s.pct) && s.pct >= 7) continue; // 大涨当日：剔除（兜底时放宽至9%）
          if (looseFund && Number.isFinite(s.pct) && s.pct >= 9) continue;
          // 基本面硬过滤
          //
          // 【2026-10-11 删掉 `PE > 100` 那道（F05）】
          // 依据 `reports/filter-verdict-20261011173131.md`：
          //   被剔组与保留组的收益差只有 **+0.003pp**（5/10/20 日 +0.008/+0.037/−0.035，平均 +0.003）
          //   —— 远在往返成本 0.202% 以内 ⇒ **白砍**（每天砍掉票，但对收益毫无影响）。
          //   实测样本：被剔 18.6 万笔 / 保留 23.9 万笔（5 日窗口），不是样本不足。
          // ⇒ 删掉它，候选池变大，收益不变。
          //
          // ⚠️⚠️ **但另外几道「没用」的过滤**（下面是 F04 `PE≤0`、上面 F08「等待信号」）
          //   **故意保留**。理由：**「统计上没用」不等于「该删」**——
          //   · `PE≤0`（亏损股）：它还承担**风险提示**职责（`recommend.ts` 里
          //     `companyScoreOf` 扣分、`buildVerdict` 生成「公司亏损，估值支撑弱」），
          //     删掉等于放行亏损股，这是**产品决策**不是统计决策；
          //   · 「等待信号」：用户要的是「现在能进的价」，等待信号**没有进场时机**
          //     —— 这是**产品定义**，不是可以用 t 值推翻的统计假设。
          //   ⇒ **拿统计结论去覆盖产品定义，是比"白砍一道过滤"更严重的错误。**
          //
          // PB>8（F06）判「保留」：被剔组显著更差 0.420pp（2 倍成本）⇒ 继续用。
          if (Number.isFinite(s.pe) && s.pe <= 0) continue;
          /* 【2026-10-12】PB>8 改为走 `verifiedFilters` 注册表（单一事实来源），
           *   并且**兜底分支同样生效** —— 修掉此前「注释说同一条闸、代码却跳过」的不一致：
           *   原写法 `if (!looseFund) { if (pb>8) continue }` ⇒ `buildOut(fb, true)` 时这道闸被跳过，
           *   而下方注释（第 636 行）当时就写着「兜底时改用与主路径**同一条** PB>8」——
           *   **注释与代码不一致 = 这道闸在兜底路径上是失效的**（与「写进 state 的过滤要数入口」同类坑）。
           *   ⇒ 现在两条路径统一走注册表，兜底时不再放宽估值质量门。
           *   ⚠️ 被剔的票要**记下来给用户看**（透明度，不许无声消失）：见 `droppedByVerified`。 */
          {
            const hit = applyVerifiedFilters(s);
            if (hit.length > 0) {
              droppedByVerified.push({ code: s.code, name: s.name, by: hit });
              continue;
            }
          }
          // ⚠️ 兜底分支的 `PE > 150` 一并删除：它与被删的 F05（PE>100）是同一类
          //    （同一因子、只是阈值更松），没有单独证据支持它，留着就是「换个数字继续白砍」。
          //    兜底时用与主路径**同一条** PB>8（已在上面统一执行），不够就延长池子，而不是放宽质量门。
          // 策略门槛过滤
          if (c.excludedSignals && c.excludedSignals.includes(entry.tag)) continue; // 诊断剔除的低胜率信号
          // 观望信号永不推荐：用户要的是"现在进场的时机和价格"，等待信号无进场时机
          if (entry.tag === '等待信号') continue;
          if (factors.tech < c.minTech) continue;
          // 技术分上限：**当前不设**（TECH_BAND_MAX = 999）。原「≥90 不买」的依据来自已被用烂的 S-1 段，
          // 33 年样本外复核反对它（≥90 在样本外 +0.213%，是所有档里最好的），故撤下。详见 recommend.ts。
          if (Number.isFinite(c.maxTech) && c.maxTech > 0 && factors.tech >= c.maxTech) continue;
          if (c.needStrongForm && !strongForm) continue;
          if (forecast && c.minP10 > 0 && forecast.p10 < c.minP10) continue;
          // 【2026-10-01 移除「低位埋伏」打分链】原先这里有三项：
          //   ① 位置分 ×0.35 直接进综合分（与技术分权重 0.32~0.40 几乎等量，而位置分只有 5 个离散取值）
          //   ② 低位(位置分≥60) + 今日未大涨(<5%) → 加 6 分
          //   ③ 低位 + 近3日有涨停记忆(zt3) → 加 5 分
          // 移除依据（scripts/probe-timing.mjs → reports/timing-*.md，甜区口径 2012 笔）：
          //   · 位置分五档**后段全部为负**（无区分度）；
          //   · 拿掉后，甜区内「每天取前 5 只」每笔 +0.315% → +0.397%，
          //     且**后段由 +0.006%（≈0，不成立）转为 +0.207%（成立）**。
          //   · ⚠️ 边界：不设甜区过滤时拿掉位置分反而更差（前 1 只 −0.598% → −0.875%），
          //     所以这条只在**已过滤到技术分 60~89** 的前提下成立——与线上一致。
          // 位置分仍保留在 factors 里（详情页展示"价格位置"），只是不再参与打分与排序。
          /* 【2026-10-01 重大修正】综合分不再由「公司分/政策分/资金分」决定。
           *
           * 改前：total = 技术×0.32 + 公司×0.28 + 政策×0.20 + 资金×0.20
           *   ⇒ **综合分的 68% 由三个从未被验证过的因子决定**，唯一有历史证据的技术分只占 32%。
           *
           * 改动依据（两条，缺一不可）：
           *   ① 外部独立复现报告（2022-04~2026-09，218 决策日、49190 笔、3280 只、无未来函数）明确指出：
           *      这三块「没有公开的逐日历史数据，复现时只能近似或干脆没算」→ 它们**从来没有被验证过**。
           *      而本项目铁律：没证据的因子不许进打分（KDJ金叉/突破新高就是这么砍的）。
           *   ② 本机复核 `scripts/probe-unverified.mjs`（706 只 hfq 长历史、138932 笔、6773 决策日）：
           *      用"当日成交量"当这三层的代理去排序（A 组，复刻 0.32/0.68 权重现状），
           *      「每天取前 5 只」的收益为 前段 −0.115% / 后段 −0.098%（**两段同向为负**），
           *      比「什么都不挑」（+0.086% / +0.093%）**还差** —— 与外部报告的"比同池随机还差"互相印证。
           *      把这三层权重拿掉（B 组）后：前段 −0.007% / 后段 +0.030%，**两段同向改善 +0.108%**。
           *
           * ⚠️ 必须同时说清的边界（不许淡化）：
           *   · 拿掉权重**不等于**变成正收益。B 组全体仍是 −0.006%（约等于 0），
           *     且对照组 C（技术分**反着排**）是 +0.129%，比正着排更好
           *     ⇒ **技术分本身也没有正向排序能力**。综合分现在是"中性排序"，不是"能赚钱的排序"。
           *   · 三层因子的**历史真值本机拿不到**，上面用的是代理值 → 只能证明"用活跃度排序没用"，
           *     不能证明"公司/政策/资金分本身没用"。它们现在的身份是**未验证信息**，不是"已证伪"。
           *
           * 保留下来的部分（为什么不是全删）：
           *   · 三层的**计算与展示全部保留**（卡片仍显示"公司/政策/资金"分数与理由），
           *     因为它们给用户的是"这只票是什么情况"的信息，这本身有用；只是**不再影响排序**。
           *   · 资金面硬过滤（mainRatio < −8% 剔除）保留 —— 那是"排除异常"的纪律，不是打分。
           *   · 综合分保留一个占位权重（wEvidence），使综合分数值仍在 0~100 且与各因子分量可比。 */
          const wEvidence = 1.0; // 唯一有历史证据的因子：技术面（其分值本身已由第三步改为 IC 加权综合分）。三层未验证因子权重 = 0。
          const techRaw = factors.tech * wEvidence;
          const total = Math.round(Math.max(0, Math.min(100, techRaw)));
          void c.wCompany; void c.wPolicy; void c.wMoney; // 保留配置字段以免破坏旧配置读取，但不再参与计算
          // 妖股约束（用户指定，可执行）：市值 ≤ 300亿 硬过滤；3日涨停记忆/竞价强度/连板作为妖股概率加分（候选不足时以加分代替硬过滤）
          if (Number.isFinite(s.totalMv) && s.totalMv > 300e8) continue;
          const stockWithInd = { ...s, industry: sInd };
          // 倒推验证：半个月涨15%需要满足4个条件（技术/资金/位置/量能），满足3个才推荐
          const conditions = conditionsCheck(stockWithInd, money);
          if (!looseFund && !conditions.pass) continue; // 正常模式：不满足3条直接剔除
          // 盈亏比 = (目标涨幅) / (止损跌幅)
          const targetUp = forecast && forecast.p10 > 0 ? forecast.p10 : 15;
          const stopDown = entry.stopLoss > 0 ? ((stockWithInd.price - entry.stopLoss) / stockWithInd.price * 100) : 5;
          // 算不出盈亏比时给空串（界面 `r.riskReward &&` 会整项隐藏）—— 摆一个「—:1」是空值噪声
          const rr = stopDown > 0 ? (targetUp / stopDown).toFixed(1) : '';
          arr.push({
            stock: stockWithInd,
            tech,
            factors,
            money,
            total,
            entry,
            sell,
            verdict,
            forecast,
            backtest,
            monster,
            policyTheme: pol.theme,
            conditions,
            riskReward: rr,
            // 放宽轮次标记：卡片上的「条件 N/4」据此写明"已放宽"，
            // 免得与同卡的行动徽章（可能写「现在可以买」）各说一套
            loose: looseFund,
            reasons: buildReasons(stockWithInd, tech, pol, factors),
            // 荐股生成时刻：卡片用它判快照是否过期（跨自然日 ⇒ 不再给买入价与动作词，指向详情页）
            generatedAt: Date.now()
          });
        }
        return arr;
      };
      let out = buildOut(effCfg);
      // 候选不足 topN 只时逐级放宽门槛兜底（剔除/形态/分数门槛逐级让位，亏损硬剔除保留，估值档位放宽，保证输出足量候选）
      const fallbacks = [
        { ...effCfg, minTech: Math.max(0, effCfg.minTech - 10), minP10: Math.max(0, effCfg.minP10 - 5), needStrongForm: false, excludedSignals: [] },
        { ...effCfg, minTech: 40, minP10: Math.max(0, effCfg.minP10 - 20), needStrongForm: false, excludedSignals: [] },
        { ...effCfg, minTech: 20, minP10: 0, needStrongForm: false, excludedSignals: [] },
        { ...effCfg, minTech: 0, minP10: 0, needStrongForm: false, excludedSignals: [] }
      ];
      for (const fb of fallbacks) {
        if (out.length >= topN) break;
        out = buildOut(fb, true);
      }
      if (out.length === 0) {
        setResults([]); // 置空结果，避免界面永远停在"正在加载…"（原来只 setNotice，推荐区会一直转）
        setPicks([]); // 本轮无候选 → 同步清空，风控页不能拿着过期名单
        setDropped([...droppedByVerified]); // 全被挡时更要显示剔了谁（否则用户只看到「暂无候选」）
        setNotice('暂无符合条件的候选：当前时段成交与估值数据不足（盘前/刚开盘），或全部被基本面硬规则（亏损/高估值）挡下。建议开盘半小时后点击"重新荐股"再试。');
        return;
      }
      // 半个月（10个交易日）大涨概率优先：综合分 × 信号历史胜率加权 + 妖股概率加成（诊断闭环：低胜率信号自动降权）
      const signalBoost = (r: RecommendResult) =>
        r.backtest && Number.isFinite(r.backtest.win10) ? 0.6 + (0.4 * r.backtest.win10) / 100 : 1;
      // MACD金叉降权（本轮新增·执行收盘后策略分析的纠正）：该信号历史错误 29/64（胜率不足）且为中高位触发，排序打 0.9 折
      const macdPenalty = (r: RecommendResult) =>
        r.entry.tag === 'MACD金叉' && (!Number.isFinite(r.factors.position) || r.factors.position < 60) ? 0.9 : 1;
      out.sort((a, b) => {
        /* 【2026-10-01 修正】移除「妖股概率 ×0.12」加分。
         * 依据 scripts/probe-unverified.mjs（706 只 hfq、138932 笔、6773 决策日，两段判据）：
         *   有涨停记忆（近3日涨停）的票 前段 +0.020% / 后段 +0.066%
         *   无涨停记忆的票           前段 +0.225% / 后段 +0.171%
         *   差 = **−0.206% / −0.105%，两段同向为负** ⇒ 「近期涨停过」的票后面 5 天更差。
         * 这与"追涨"的直觉相反，但两段同向且样本量足够（5874 vs 133058 笔），按铁律当结论用。
         * ⚠️ 只验证了可拿到历史值的那部分（涨停记忆/连板）；委比、竞价换手无历史值，未验证。
         *    monsterProb 的**计算与展示保留**（卡片仍显示"妖股概率"），只是不再参与排序。
         * 保留的两项（有据可依，不动）：
         *   · signalBoost（×该信号自己的历史胜率）：来自实盘对账口径，是"信号间相对优劣"，非新因子；
         *   · macdPenalty（MACD金叉在非低位时 0.9 折）：来自显式记录的 29/64 错误率统计。 */
        const sa = a.total * signalBoost(a) * macdPenalty(a);
        const sb = b.total * signalBoost(b) * macdPenalty(b);
        if (sb !== sa) return sb - sa;
        const pa = a.forecast?.p10 ?? 0;
        const pb = b.forecast?.p10 ?? 0;
        if (pb !== pa) return pb - pa;
        // 中线趋势辅助：20日上涨概率次优先（时间窗延长：短线为主、中线为辅）
        const p20a = a.forecast?.p20 ?? 0;
        const p20b = b.forecast?.p20 ?? 0;
        return p20b - p20a || b.stock.amount - a.stock.amount;
      });
      // 行情交叉校验（第二源复核，2026-10-01 立）：
      // 同一只票两个源价格对不上 → 判「数据存疑」，这一批暂不推荐。
      // 单源抽风时宁可少推，也不能拿错价去算买点和止损。
      let crossDropped: string[] = [];
      try {
        const priceMap = new Map<string, number>();
        // 校验范围必须与展示范围一致（2026-10-01：展示不再截断，若只校验前几只，
        // 没校验过的票也会推出去 —— 那就等于"数据存疑不推"这条规矩对后面那批失效了）
        for (const r of out) {
          if (Number.isFinite(r.stock.price) && r.stock.price > 0) priceMap.set(r.stock.code, r.stock.price);
        }
        const cc = await fetchCrossQuotes([...priceMap.keys()], priceMap);
        if (cc.suspect.length > 0) {
          const bad = new Set(cc.suspect.map((s) => s.code));
          crossDropped = cc.suspect.map((s) => {
            const r = out.find((x) => x.stock.code === s.code);
            return (r?.stock.name ?? s.code) + '（两源差 ' + s.diffPct.toFixed(2) + '%）';
          });
          out = out.filter((r) => !bad.has(r.stock.code));
        }
      } catch {
        /* 第二源整体不可用时静默跳过：不能因为复核源挂了就否定主源 */
      }
      // 自选股 / 荐股记录的取数（跟踪样本，取 topN 只）
      /* ⚠️⚠️ 2026-10-10：**不再 `slice(0, topN)`**（取最高分 = 实测最差，0.0 百分位）。
       *改取第 20~40 百分位（`pickBand`，理由见该函数注释）。
       * ⚠️ 若候选不足 topN 只，**宁可少推也不退回取最高分** —— 已在 pickBand 里保证。 */
      const { picked: top } = pickBand(out, topN);
      if (top.length === 0 && crossDropped.length > 0) {
        setResults([]);
        setPicks([]); // 交叉校验两源打架 → 整批判不推，名单必须一起作废
        setNotice('这轮候选的报价，腾讯和东方财富两个源对不上，无法确认哪个准，本轮先不推票：' + crossDropped.join('、'));
        return;
      }
      /* 展示口径（2026-10-01 改）：符合条件**全部列出**，不再截到 topN。
       * 依据（技术分甜区 60~89，2012 笔，前段/后段同向且随 N 单调）：
       *   全买 +0.631% / 胜率 51.5% ＞ 前5 +0.315% / 48.5% ＞ 前3 +0.075% / 47.3% ＞ 前1 −0.192% / 45.7%
       * → 「从合格候选里再按分掐掉大部分」这个动作本身在减分，不是"推得少更精"。
       * 若日后要改回截断，必须先跑 scripts/probe-timing.mjs 拿前后段双重证据。 */
      if (!COLLECT) setResults(out);
      /* 透明度（2026-10-12）：把本批被「已验证过滤器」剔除的票刷进 state ——
       * 用户点开能看到「谁被剔了、依据是哪条台账判决」，不用猜。 */
      if (!COLLECT) setDropped([...droppedByVerified]);
      /* 组合级回测（2026-10-11 补齐缺口）：本轮候选全部信号的逐笔样本 → 组合净值/回撤/年化/夏普。
       * 口径与信号历史回测同源（collectSignalTrades 复用 backtestSignal 同一循环）。
       * ⚠️ 采集模式下整块跳过：它只产出用户看的净值曲线，跑一遍要几秒，采集中白算。 */
      if (!COLLECT) {
        try {
          const trades: SignalTrade[] = [];
          for (const r of out) {
            const bars = barsMap.get(r.stock.code);
            if (!bars || bars.length < 90) continue;
            trades.push(
              ...collectSignalTrades(bars, r.entry.tag, r.stock.code, r.stock.name, idxBars ?? undefined)
            );
          }
          setPortStat(portfolioBacktest(trades));
        } catch {
          setPortStat(null);
        }
      }
      /* 交接给风控页（2026-10-01）：把"今天真要下手的几笔"连同**荐股页自己算出的价位**一起送过去。
       * 用 `top`（前 topN 只）而不是全量 `out`：风控要的是"20 万能买下的那几笔"，
       *   全量推十几只过去反而让用户以为要全买（TOP_N 的语义见文件头注释）。 */
      if (!COLLECT) {
        setPicks(
          top.map((r) => ({
            code: r.stock.code,
            name: r.stock.name,
            price: r.entry.entryRef,
            stopLoss: r.entry.stopLoss,
            score: Math.round(r.total * 10) / 10,
            tag: r.entry.tag
          }))
        );
        setStrategy(cfg);
        setRanAt(new Date()); // 荐股落款：点「重新荐股」后一定看得见"刚跑过"
      }
      // 数据存疑的票被拿掉这件事必须说出来 —— 少推了却不说，等于让用户以为"策略今天没票"
      if (crossDropped.length > 0) {
        setNotice('以下 ' + crossDropped.length + ' 只本轮先不推荐（腾讯与东方财富两个源报价对不上，无法确认哪个准）：' + crossDropped.join('、'));
      }

      // 自动加入自选股（用户指定：荐股后自动跟踪；重复添加自动去重）
      /* ⚠️ 采集模式下必须挡住：它**写用户的自选股**（持久化）。
       *   冰点期采出来的票是"若出票会买的票"，不是推荐票 —— 塞进自选股等于伪造跟踪名单。 */
      if (!COLLECT) watchlist.importCodes(top.map((r) => r.stock.code));

      // 昨日龙虎榜资金流向（盘后发布，展示上一交易日榜单中与今日候选重合的个股净买方向）
      try {
        const lhb = await fetchLhb();
        const m = new Map<string, number>();
        for (const row of lhb.rows) m.set(row.code, row.netAmt);
        setLhbMap(m);
      } catch {
        /* 龙虎榜不可用时静默 */
      }

      // 保存荐股记录用于后续跟踪验证
      const logTime = Date.now();
      /* 随机对照票（2026-10-06 加）—— **在荐股这一刻**从同一候选池里闭眼抽同样只数。
       * 【为什么要现在抽】事后抽 = 看着结果挑对照票，等于给自己留作弊空间；
       *   此刻抽 + 立刻落盘，对照组就在"结果还不知道"的时候已经定死了。
       * 【抽签种子】用本批次的记录时间 → 同一批记录永远抽出同一组票，可复现、可核对。
       * 口径与结算全部走 lib/randomControl.ts + lib/recSettle.ts（唯一真源，不另写一套）。 */
      const poolCodes = pool.map((s) => s.code);
      const ctrl = pickRandomFromPool(poolCodes, top.length, ctrlSeedOf(logTime));
      const log: RecLog = {
        id: 'r' + logTime + '-' + Math.random().toString(36).slice(2, 6),
        time: logTime,
        items: top.map((r) => ({
          code: r.stock.code,
          name: r.stock.name,
          price: r.entry.entryRef,
          tag: r.entry.tag,
          reason: r.reasons[1] ?? '',
          idx: envState?.idxClose ?? undefined
        })),
        ctrl,
        poolSize: poolCodes.length
      };
      const next = [log, ...loadLogs()];
      /* ⚠️ 采集模式下必须挡住：`ss_recommend_logs` 是**用户可见的荐股记录**（成绩单的数据源）。
       *   冰点期采出来的票不是"我们推过的票" —— 混进去就是伪造战绩。 */
      if (!COLLECT) {
        saveLogs(next);
        setLogs(next);
      }

      /* 前向记录（`scripts/forward-log.mjs`）的数据源 —— 2026-10-12 加。
       * 【为什么必须在页面里留】gen 需要「当日全池 + 每只的 tech 信号」，而这两样只存在于
       *   荐股当刻的浏览器内存里（`pool` 与 `techMap`），落盘的 RecLog 只存 topN 的 code/name，
       *   拿不到 tech。详见 `FACTOR-REGISTRY.md` §四o / §四n（前向记录长期 0 条的根因就在这）。
       * 【怎么用】盘后由 `scripts/forward-auto.mjs` 起无头浏览器打开本页、点一次荐股，
       *   然后经 CDP 读走 `window.__forwardPool`（或 localStorage 备通道）。
       * ⚠️ 主通道为什么挂 window 而不是 localStorage：首版只写 localStorage，**实测采不到**
       *   —— 本页历史荐股记录（LOG_MAX=200 批）已把配额吃掉大半，几百只票的全池快照写不进去，
       *   而 setItem 的异常被 catch 吞掉 ⇒ 场上表现为「按钮变『重新荐股』但快照不见」。
       *   window 不占配额、且 CDP 可直接取回。 */
      try {
        const dNow = new Date();
        const p2 = (n: number) => String(n).padStart(2, '0');
        const fwdSnap = {
          date: dNow.getFullYear() + '-' + p2(dNow.getMonth() + 1) + '-' + p2(dNow.getDate()),
          at: dNow.getTime(),
          /* ⚠️ 快照分两类，台账里**分开记**（`index.csv` 的 kind 列）：
           *   · `rec`     = 正常出票日的**真实推荐**，是"我们的战绩"；
           *   · `collect` = 采集模式下的**未出票日**（冰点期等），记的是"**若按同一规则出票会买什么**"
           *                —— 它是**对照数据**，用来回答「冰点期到底该不该出票」，
           *                **不是**推荐战绩，绝不许混进成绩单。 */
          kind: COLLECT ? 'collect' : 'rec',
          pool: pool.map((s) => ({
            code: s.code,
            name: s.name,
            pct: s.pct,
            tech: techMap.get(s.code) ?? null
          }))
        };
        (window as unknown as Record<string, unknown>).__forwardPool = fwdSnap;
        try {
          localStorage.setItem('ss_forward_pool', JSON.stringify(fwdSnap));
        } catch {
          /* 配额不足：主通道（window）已就位，不影响采集 */
        }
      } catch (e) {
        /* 把失败原因暴露给采集脚本，别静默 —— 静默过一次（2026-10-12 首跑采不到） */
        (window as unknown as Record<string, unknown>).__forwardErr = String(
          (e as Error)?.message ?? e
        );
      }

      // 准确率评估（只评估、不升级）：参考线=10日胜率≥70% 且 10日均收益≥8% 且 大涨(≥8%)占比≥25%。
      // 【2026-10-08 停用自动调参】下方 if (dec.upgrade) 分支因此**不再进入**，保留为死代码便于恢复。
      // 原因：三条线实测无一可达（48~50% / 0.72% / 16~18%），机制实质是"永远不合格 → 不断换规则"，
      // 违反 FACTOR-REGISTRY 三·规矩 3（禁止在同一段数据上换个数字再来一次）。证据：scripts/probe-auto-upgrade.mjs
      const agg = top
        .filter((r) => r.backtest && Number.isFinite(r.backtest.win3))
        .reduce(
          (acc, r) => {
            acc.samples += r.backtest!.samples;
            acc.win10 += r.backtest!.win10;
            acc.avgR10 += r.backtest!.avgR10;
            acc.bigGain += r.backtest!.bigGain10;
            acc.n += 1;
            return acc;
          },
          { samples: 0, win10: 0, avgR10: 0, bigGain: 0, n: 0 }
        );
      const aggWin10 = agg.n > 0 ? Math.round((agg.win10 / agg.n) * 10) / 10 : null;
      const aggAvgR10 = agg.n > 0 ? Math.round((agg.avgR10 / agg.n) * 100) / 100 : null;
      const aggBigGain = agg.n > 0 ? Math.round((agg.bigGain / agg.n) * 10) / 10 : null;
      // 荐股记录实盘对账（近 15 个自然日内的批次）：口径与界面完全一致 ——
      // 次日开盘价买入、持有满 HOLD_DAYS 个交易日收盘卖出、扣往返成本。
      // 【2026-10-01 修正】此前这里用「实时价 vs 荐股参考价」且不扣成本，等于拿一个用户
      // 买不到的价格去判策略好坏 —— 现在只认「已结算」样本，样本不够就不给结论。
      let trackWin: number | null = null;
      let trackSamples = 0;
      try {
        const cutoff = Date.now() - 15 * 24 * 3600 * 1000;
        const recent = next.filter((l) => l.time >= cutoff);
        const codes = [...new Set(recent.flatMap((l) => l.items.map((it) => it.code)))];
        if (codes.length > 0) {
          const barsMap = new Map<string, KlineBar[]>();
          /* 【2026-11-16 修「数据暂缺」】同上：按日期覆盖取 K，每只要覆盖到自己最近一次荐股日。 */
          const needDayOf = new Map<string, string>();
          for (const l of recent) {
            const d = ymdOf(l.time);
            for (const it of l.items) {
              const cur = needDayOf.get(it.code);
              if (!cur || d > cur) needDayOf.set(it.code, d);
            }
          }
          const q = [...codes];
          const w = async () => {
            while (q.length) {
              const c = q.shift()!;
              try {
                const b = (await fetchDailyKSwitch(c, () => fetchKline(c, 'day', undefined, { adjust: 'none' }), { needThrough: needDayOf.get(c) })).bars;
                if (b && b.length > 0) barsMap.set(c, b);
              } catch {
                /* 单只失败跳过 */
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(6, codes.length) }, () => w()));
          let idxBars: KlineBar[] = [];
          try {
            idxBars = await fetchIndexKline('000001', 140);
          } catch {
            /* 指数缺失时只算收益不算超额 */
          }
          const st = settleRecLogs(recent as unknown as SettleLog[], barsMap, idxBars);
          trackSamples = st.settled.length;
          if (st.settled.length >= 3 && Number.isFinite(st.rate)) trackWin = st.rate;
        }
      } catch {
        /* 对账网络异常时静默，仅由历史回测驱动 */
      }
      const dec = shouldUpgrade(ver, aggWin10, agg.n, trackWin, trackSamples, aggAvgR10, aggBigGain);
      // 无论是否升级都做一次多维度诊断拆解（供展示）
      const diagnosis = diagnoseRecommendations(
        top.map((r) => ({ tag: r.entry.tag, factors: r.factors, backtest: r.backtest, p10: r.forecast?.p10 ?? 0 }))
      );
      setDiag(diagnosis);
      if (dec.upgrade) {
        if (upCount >= 2) {
          // 单轮最多连续升级 2 级，避免重跑风暴；保留当前策略，下次运行继续评估
          setUpgraded(true);
          setNotice(
            '验证准确率低于70%（' +
              dec.reason +
              '）。诊断拆解：' +
              diagnosis.summary +
              '。本轮已连续升级 ' +
              upCount +
              ' 级仍未达标，保留当前策略 v' +
              ver +
              '，下次运行自动继续评估升级。'
          );
        } else if (dec.nextVer > STRATEGIES.length) {
          // 诊断调优阶段（v5+）：按拆解结果针对性调优——剔除低胜率信号、弱因子降权、门槛收紧
          const tuned = autoTune(effCfg, diagnosis);
          saveTuned(tuned);
          saveStrategyVer(dec.nextVer);
          setUpgraded(true);
          setNotice(
            '验证准确率低于70%（' +
              dec.reason +
              '）。诊断拆解：' +
              diagnosis.summary +
              '。已针对性调优：停用低胜率信号[' +
              (tuned.excludedSignals && tuned.excludedSignals.length > 0 ? tuned.excludedSignals.join('、') : '无') +
              ']、弱因子降权、门槛上调，升级至 v' +
              dec.nextVer +
              '，正在用调优后策略重新荐股…'
          );
          await run(dec.nextVer, true, upCount + 1);
        } else {
          saveStrategyVer(dec.nextVer);
          setUpgraded(true);
          // 注：自动调参已于 2026-10-08 停用（shouldUpgrade 恒 false），本分支当前不会进入；
          // 文案因此不再写"已自动升级"——写了就是一句兑现不了的承诺（2026-10-09 挑刺）。
          setNotice('验证准确率低于70%（' + dec.reason + '），本轮评估不达标（自动调参已停用，策略 v' + ver + ' 保持不变）');
          await run(dec.nextVer, true, upCount + 1);
        }
      } else {
        setNotice(dec.reason);
      }
    } catch (e) {
      setNotice('荐股运行失败：' + (errMsg(e) || '未知错误'));
    } finally {
      setRunning(false);
    }
  }

  /** 冰点期盘点自选股：拉 K 线 + 资金流 → 复用荐股引擎的因子口径评分排序。
   *  只覆盖自选池（通常 10-30 只），请求量远小于全市场抓取（约 4900 只 / 80+ 请求）。 */
  async function buildReview(
    sentEnv: { label: string; advice: string; upRatio: number; limitUpCount: number; phase: string },
    envState: EnvState | null
  ) {
    try {
      const codes = watchlist.codes.slice(0, 40);
      const byCode = new Map(market.stocks.map((s) => [s.code, s]));
      let rows = codes.map((c) => byCode.get(c)).filter((x): x is StockRow => !!x);
      /* 【2026-10-13 甲方实抓】池外补齐 ——
       *   全市场池过了「数据入口第一道门」（ST/板块/资源类/金融/高价全被挡），
       *   而**自选股是用户自己加的票**：加了银行、加了茅台，盘点却只显示"未匹配到行情"。
       *   ⇒ 对**池子里取不到的代码**直取报价（同一数据源，只是不过选股池那道门）。
       *   ⚠️ 只喂本次盘点，**不写回 `market.stocks`** —— 否则等于绕开第一道门，
       *     「所有动向只能在这些池子里的股票中选」这条硬约束就破了。
       *   ⚠️ 直取失败（网络/源站）→ 照旧如实报「未匹配到行情」，不假装有数据。 */
      const missing = codes.filter((c) => !byCode.has(c));
      extraRowsRef.current = new Map(); // 每轮盘点重置：不留上一轮的旧行（自选变了就得跟着变）
      if (missing.length > 0) {
        try {
          const extra = await fetchDirectQuoteRows(missing);
          // 存进 ref：点名字要能打开详情页 —— 下面 onOpen 只查 market.stocks 会查不到（点击变哑）
          extraRowsRef.current = extra;
          rows = rows.concat([...extra.values()]);
        } catch {
          /* 取不到就维持原样：noData 会如实列出 */
        }
      }
      // 「未纳入盘点」的判据 = **两条路都没取到**（池里没有 + 直取也没有），不是"不在池里"
      const got = new Set(rows.map((r) => r.code));
      const noData = codes.filter((c) => !got.has(c));
      if (rows.length === 0) {
        setReview(null);
        setNotice('自选股为空或未匹配到行情，无法盘点。可先在自选股里添加标的。');
        return;
      }

      setProgress({ done: 0, total: rows.length });
      const barsMap = new Map<string, KlineBar[]>();
      const queue = [...rows];
      let done = 0;
      const worker = async () => {
        while (queue.length) {
          const s = queue.shift()!;
          try {
            const bars = (await fetchDailyKSwitch<KlineBar>(s.code, () => fetchKline(s.code, 'day'))).bars;
            if (bars && bars.length >= 60) barsMap.set(s.code, bars);
          } catch {
            /* 单只 K 线失败不影响整体盘点 */
          }
          done++;
          setProgress({ done, total: rows.length });
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, rows.length) }, () => worker()));
      setProgress(null);

      // 资金/量能：与荐股引擎同一接口（新浪按日，取最近交易日）
      const moneyMap = new Map<string, MoneyFlowItem>();
      try {
        const mf = await fetchMoneyFlow(rows.map((r) => r.code));
        for (const [k, v] of mf) moneyMap.set(k, v);
      } catch {
        /* 资金流不可用时按中性处理 */
      }

      let indStats = market.industries;
      if (indStats.length === 0) {
        try {
          indStats = (await fetchIndustries()).stats;
        } catch {
          /* 行业数据不可用时按空处理 */
        }
      }

      // 荐股记录里的"当初"：每只取最近一次推荐（logs 按时间倒序）
      const origins = new Map<string, OriginRecord>();
      for (const log of logs) {
        for (const it of log.items) {
          if (!origins.has(it.code)) origins.set(it.code, { time: log.time, price: it.price, tag: it.tag, idx: it.idx });
        }
      }

      setReview(
        buildWatchReview({
          rows,
          barsMap,
          moneyMap,
          industries: indStats,
          meta: readWatchMeta(),
          origins,
          idxNow: idxNow ?? envState?.idxClose ?? null,
          noData
        })
      );
      // 盘点落款：赶上网速快的时候，"已分析 n/N" 一闪而过、结果又恰好与上次相同，
      // 用户会以为「重新盘点」没反应。留一条一定会变的时间戳（2026-09-30 B14 定的规矩）。
      setReviewAt(new Date());
    } catch (e) {
      setNotice('自选股盘点失败：' + (errMsg(e) || '未知错误'));
    }
  }

  /** 重新对账：重跑结算流程（会绕开 K 线 5 分钟缓存，真的重新拉一遍不复权日K）。
   *  留一条「已按最新收盘价重新对账」的可见反馈 —— B14 规矩：重跑类按钮必须看得见反应。 */
  function verifyNow() {
    setSettleTick((t) => t + 1);
    setNotice('正在按最新收盘价重新对账…');
  }

  /** 导出今日推荐名单（CSV）—— 给「下一层」用：拿到手的名单要能直接进 Excel / 别的程序。
   *
   * 【为什么导出的是这些字段】
   *   ① 身份：代码/名称/市场/行业 —— 下一层靠它对齐自己的数据
   *   ② 打分：综合分 + 四层因子分 —— 下一层可以按自己的偏好重新排序/过滤
   *   ③ 价位：现价、参考进场价、止损 —— 下一层要执行就必须知道价
   *   ④ 口径：持有窗口、成本、数据时间 —— 不知道口径的数字是没法用的（本项目铁律：每个数字都要能说清怎么算的）
   *   ⑤ 来源：本工具不承诺收益，导出件里带一句免责 + 口径，避免脱离上下文被误用
   *
   * 【格式】CSV + UTF-8 BOM（否则 Excel 打开中文是乱码）。故意不用 xlsx —— 单文件应用不引库，
   *   而 CSV 是唯一所有下一层都能读的格式。 */
  function exportPicks() {
    try {
      if (!results || results.length === 0) {
        setNotice('今日没有可导出的推荐名单');
        return;
      }
      const esc = (v: unknown) => {
        const s = v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const d = new Date();
      const p2 = (n: number) => String(n).padStart(2, '0');
      const exportStamp = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
      const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '');
      const head = [
        '排名', '代码', '名称', '市场', '行业', '综合分',
        '技术分', '公司分', '政策分', '资金分', '位置分',
        '现价', '涨跌幅%', '参考进场价', '止损价', '进场模式',
        '技术面评级', '持有窗口(交易日)', '往返成本%', '数据时间', '政策主题'
      ];
      const lines = [head.join(',')];
      results.forEach((r, i) => {
        const s = r.stock;
        lines.push([
          i + 1, s.code, s.name, s.market === 'SH' ? '沪' : s.market === 'SZ' ? '深' : '北', s.industry, num(r.total, 1),
          num(r.factors.tech, 0), num(r.factors.company, 0), num(r.factors.policy, 0), num(r.factors.money, 0), num(r.factors.position, 0),
          num(s.price), num(s.pct), num(r.entry.entryRef), num(r.entry.stopLoss),
          r.entry.mode === 'direct' ? '直接进场' : r.entry.mode === 'pullback' ? '回踩低吸' : '观望',
          r.verdict.label, HOLD_DAYS, ROUND_TRIP_COST.toFixed(3), exportStamp, r.policyTheme || ''
        ].map(esc).join(','));
      });
      // 口径与免责附在文件尾（用 # 前缀，Excel/程序都可跳过）
      lines.push('');
      lines.push('# 口径：推荐日次日开盘买 → 持 ' + HOLD_DAYS + ' 个交易日收盘卖 → 扣往返 ' + ROUND_TRIP_COST.toFixed(3) + '%；次日一字板记「买不到」不计入。');
      lines.push('# 免责：本名单由合纵量化按公开行情数据计算，仅为工具输出，不构成投资建议，不承诺收益。');
      lines.push('# 导出时间：' + exportStamp + '｜数据源：腾讯行情 + 东财交叉校验');
      const csv = '\uFEFF' + lines.join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '合纵量化-今日名单-' + ymdOf(Date.now()) + '.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      setNotice('已导出今日名单 ' + results.length + ' 只（CSV）');
    } catch (e) {
      setNotice('导出失败：' + (errMsg(e) || '浏览器不支持'));
    }
  }

  /** 导出本机荐股记录（跨设备留存的载体：手机导出、电脑导入，样本才能累积） */
  function exportLogs() {
    try {
      const payload = { v: 1, exportedAt: Date.now(), logs };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '合纵量化-荐股记录-' + ymdOf(Date.now()) + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      setNotice('已导出 ' + logs.length + ' 批荐股记录');
    } catch (e) {
      setNotice('导出失败：' + (errMsg(e) || '浏览器不支持'));
    }
  }

  /** 导出逐笔对账明细（CSV）—— 让用户把每一笔拿去行情软件核对。
   *
   * 【为什么必须有这个导出】2026-10-05 用户质询「如何验证？不能你说了算吧」时查出的真缺陷：
   *   页面此前只有汇总数字（胜率 / 平均收益），导出的记录里也只有推荐当时的参考价，
   *   **不含实际成交价** —— 用户无法独立核对任何一笔，等于只能选择相信汇总数字。
   *   本导出把买入日 / 买入价 / 卖出日 / 卖出价 / 同期指数 / 超额全部落盘，可对上任意行情软件。
   * 【口径】价格取自**不复权**日K（腾讯）；入场 = 次日开盘、出场 = 持有满窗口收盘、扣往返成本；
   *   与页面数字同源（都出自 lib/recSettle.ts），**不许在这里另算一套**。 */
  function exportSettleCsv() {
    try {
      const rows = settle ? settle.rows : [];
      if (rows.length === 0) {
        setNotice('暂无对账明细可导出（还没有荐股记录）');
        return;
      }
      const esc = (v: unknown) => {
        const s = v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const num = (v: number | null, d = 2) => (v !== null && Number.isFinite(v) ? v.toFixed(d) : '');
      const stateText = (s: string) =>
        s === 'settled' ? '已结算' : s === 'holding' ? '持有中' : s === 'missed' ? '买不到' : '数据缺失';
      const head = [
        '推荐日', '代码', '名称', '信号', '状态',
        '买入日', '买入价', '卖出日', '卖出价',
        '净收益%', '同期上证%', '超额%', '已持有交易日', '说明'
      ];
      const lines = [head.join(',')];
      for (const r of rows) {
        lines.push(
          [
            ymdOf(r.recTime), r.code, r.name, r.tag, stateText(r.state),
            r.buyDate ?? '', num(r.buyPrice), r.sellDate ?? '', num(r.sellPrice),
            Number.isFinite(r.ret) ? r.ret.toFixed(2) : '',
            Number.isFinite(r.idxRet) ? r.idxRet.toFixed(2) : '',
            Number.isFinite(r.excess) ? r.excess.toFixed(2) : '',
            r.days, r.why
          ].map(esc).join(',')
        );
      }
      /* 随机对照票一并导出（2026-10-06）：同一段代码算出来的，用户要能核对照组 ——
       * 否则"随机抽的"只是我一句话，核不了。信号列标「随机对照」以便与真实组区分。 */
      const ctrlRows = rand ? rand.stats.rows : [];
      for (const r of ctrlRows) {
        lines.push(
          [
            ymdOf(r.recTime), r.code, r.name, '随机对照', stateText(r.state),
            r.buyDate ?? '', num(r.buyPrice), r.sellDate ?? '', num(r.sellPrice),
            Number.isFinite(r.ret) ? r.ret.toFixed(2) : '',
            Number.isFinite(r.idxRet) ? r.idxRet.toFixed(2) : '',
            Number.isFinite(r.excess) ? r.excess.toFixed(2) : '',
            r.days, r.why
          ].map(esc).join(',')
        );
      }
      lines.push('');
      lines.push('# 口径：推荐日次日开盘价买入 → 持有 ' + HOLD_DAYS + ' 个交易日收盘价卖出 → 扣往返成本 ' + ROUND_TRIP_COST.toFixed(3) + '%。');
      lines.push('# 买入价/卖出价均为不复权日K原始价，可直接拿去行情软件逐笔对照。');
      lines.push('# 「持有中」= 未满 ' + HOLD_DAYS + ' 个交易日；「买不到」= 次日一字板；两者都不计入胜率。');
      lines.push('# 判定规则（事先写死、到点自动出结论）：' + GATE_RULE_TEXT);
      if (ctrlRows.length > 0) {
        lines.push(
          '# 下方「随机对照」组的票来自同一天的同一候选池、随机抽取的同样只数，买卖规则与上方完全相同' +
            '（对照票在荐股那一刻抽定入档，事后不可挑）。它的用途是回答"这套信号是不是运气"。'
        );
      }
      lines.push('# 导出时间：' + ymdOf(Date.now()) + '｜数据源：腾讯行情日K（不复权）');
      const csv = '\uFEFF' + lines.join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '合纵量化-对账明细-' + ymdOf(Date.now()) + '.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      setNotice(
        '已导出对账明细 ' + rows.length + ' 笔（含随机对照 ' + ctrlRows.length + ' 笔）（CSV）'
      );
    } catch (e) {
      setNotice('导出失败：' + (errMsg(e) || '浏览器不支持'));
    }
  }

  /** 导入并合并（按 id 去重）：两台设备各存一份，合并后才是完整样本 */
  function importLogs(file: File) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const j = JSON.parse(String(reader.result));
        const incoming = Array.isArray(j) ? j : j && j.logs;
        if (!Array.isArray(incoming)) throw new Error('文件格式不对（应有 logs 数组）');
        const cur = loadLogs();
        const seen = new Set(cur.map((l) => l.id));
        let added = 0;
        for (const l of incoming) {
          if (!l || typeof l.id !== 'string' || !Array.isArray(l.items) || !Number.isFinite(l.time)) continue;
          if (seen.has(l.id)) continue;
          seen.add(l.id);
          cur.push(l);
          added++;
        }
        cur.sort((a, b) => b.time - a.time);
        saveLogs(cur);
        setLogs(cur);
        setNotice('已导入 ' + added + ' 批（去重后共 ' + cur.length + ' 批）');
      } catch (e) {
        setNotice('导入失败：' + (errMsg(e) || '文件无法解析'));
      }
    };
    reader.readAsText(file);
  }

  return {
    market, quoteOk, openStock, watchlist,
    results, running, progress, notice, strategy, upgraded, diag, lhbMap, env,
    sentView, regimeInfo, idxNow, topN, review, setReview, reviewAt, dropped,
    ranAt, settle, barsMap, rand, portStat, monsterMode, toggleMonsterMode,
    settling, settleAt, fileRef, logs, setLogs,
    run, verifyNow, exportPicks, exportLogs, exportSettleCsv, importLogs, aggBacktest,
    extraRowsRef
  };
}
