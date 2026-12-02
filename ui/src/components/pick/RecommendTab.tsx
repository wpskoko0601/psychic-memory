// AI 荐股（工单定名，原名智能荐股）：技术面 + 政策面 + 公司面 多层分析 → 5 只候选（时间轴≤半个月/10个交易日）
// 打开页面自动运行；含进场时机(现在)/买入价/卖出参考/10日涨势预测/妖股因子/信号回测/记录跟踪验证
// 准确率只评估、不自动升级（自动调参 2026-10-08 停用，见 recommend.ts shouldUpgrade）；资金面确认 + 情绪周期分档仓位
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMarket } from '../../data/store';
import type { StockRow } from '../../types';
import type { MoneyFlowItem } from '../../data/api';
import { readWatchMeta, useApp } from '../../context';
import { fetchCrossQuotes, fetchDirectQuoteRows, fetchIndustries, fetchIndexKline, fetchIndices, fetchKline, fetchLhb, fetchMoneyFlow, fetchQuote } from '../../data/api';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import { computeTech, type TechSignals } from '../../utils/indicators';
import {
  autoTune,
  backtestSignal,
  BT_MIN_SAMPLES,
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
  isLooseRelaxed,
  monsterFactorsOf,
  entryBannerOf,
  entryRowsOf,
  entryStaleOf,
  ymdLocalOf,
  plainCardOf,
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
  type EntryBanner,
  type RecommendResult,
  type SignalTrade,
  type StrategyConfig
} from '../../lib/recommend';
import { portfolioBacktest, type PortfolioStat } from '../../lib/portfolioBacktest';
import type { KlineBar } from '../../types';
import { fmtPct, trendClass, fmtSmart } from '../../utils/format';
import { isRiskWarnName, limitDetectOf } from '../../utils/flags';
import { errMsg } from '../../utils/errMsg';
import { isTradingDay } from '../../utils/tradingCalendar';
import { buildWatchReview, pruneWatchReview, type OriginRecord, type WatchReview } from '../../lib/watchReview';
import { SealNote } from '../common/SealNote';
import {
  HOLD_DAYS,
  ROUND_TRIP_COST,
  settleRecLogs,
  ymdOf,
  type SettleLog,
  type SettleStats
} from '../../lib/recSettle';
import { GATE_RULE_TEXT, gateOf } from '../../lib/gate';
import { signScaleOf } from '../../lib/sentimentCurve';
import { TOP_N, pickBand } from '../../lib/paramLock';
import { ctrlSeedOf, pickRandomFromPool, randomControlOf, type RandomControlResult } from '../../lib/randomControl';
import { WatchReviewPanel } from './WatchReview';
import { applyVerifiedFilters, type FilterDecision } from '../../lib/verifiedFilters';
import { useRegime } from '../../lib/useRegime';
import { RegimeBar } from '../market/RegimeBar';
import { LoadingState } from '../common/LoadingState';
import { RecHistory } from './RecHistory';
/* 任务卡107 · M3：昨日名单今日表现（显眼入口；数据与历史记录同源，零新口径） */
import { YesterdayTrack } from './YesterdayTrack';

import { RecCreed, DroppedTransparency, VerifyPanel, StrategyReviewPanel, DiagPanel, buildStrategyReview, buildWatchStats } from './RecEvidencePanels';
import { PoolBacktestCard } from './PoolBacktestCard';
import { useRecommendRun } from './useRecommendRun';
/* 荐股记录持久化 / 大盘环境探测 / 个股日K —— 已拆至 recLogStore.ts / recEnv.ts（P2-4，2026-10-23）。
 * 这里 re-export 维持 `pick/index.ts` 的既有出口（export * from './RecommendTab'）不变；
 * 拆分只搬代码不改行为，键名与口径见各自文件。 */
export { loadLogs, saveLogs, type RecLog, type RecLogItem } from './recLogStore';
export { detectEnv, type EnvState } from './recEnv';
import { loadLogs, saveLogs, type RecLog } from './recLogStore';
import { detectEnv, getBars, type EnvState } from './recEnv';
import { RecCard } from './RecCard';
import { AuthorityBar } from './AuthorityBar';

export function RecommendTab() {
  /* 运行逻辑全部在 useRecommendRun（P2-4 拆分）：本组件只做展示与把 props 传给子组件。 */
  const {
    market, quoteOk, openStock, watchlist,
    results, running, progress, notice, strategy, upgraded, diag, lhbMap, env,
    sentView, regimeInfo, topN, review, setReview, reviewAt, dropped,
    ranAt, settle, barsMap, rand, portStat, monsterMode, toggleMonsterMode,
    settling, settleAt, fileRef, logs, setLogs,
    run, verifyNow, exportPicks, exportLogs, exportSettleCsv, importLogs, aggBacktest,
    extraRowsRef
  } = useRecommendRun();

  /* ---------------- 荐股记录跟踪验证 ---------------- */
  const liveMap = useMemo(() => {
    const m = new Map<string, { price: number; pct: number }>();
    for (const s of market.stocks) m.set(s.code, { price: s.price, pct: s.pct });
    return m;
  }, [market.stocks]);

  /* 荐股记录对账 —— 数字一律来自 settle（lib/recSettle.ts，唯一口径）。
   * 【2026-10-01 删除旧实现】此前的 logStats 用「此刻实时价 ÷ 荐股参考价」算胜率，三个毛病：
   *   ① 盘中一直跳、没有收盘定格；② 参考价可能是「回踩买点」或「别追高」档，用户根本买不到
   *   却按它算盈亏（系统性乐观）；③ 不扣成本、当天刚推的也计入。已整块移除，改走实盘对账。 */

  /* ---------------- 收盘后策略分析：对荐股+自选股判定对错并给出纠错建议 ---------------- */
  const strategyReview = useMemo(() => buildStrategyReview(settle), [settle]);

  /* 判定门槛 —— 规则**事先写死**（唯一真源 lib/gate.ts），到点自动出结论。
   * 2026-10-05 用户质询「如何验证这套东西管用？不能你说了算吧」：
   * 判据若能在看完数据之后再定，就等于谁掌握解释权谁说了算 → 因此阈值与规则原文都固定在 lib/gate.ts，
   * 本组件只负责显示，不允许在这里调整数字或改写结论。 */
  const gate = useMemo(
    () => gateOf(settle ? settle.settled.length : 0, settle ? settle.avgExcess : NaN),
    [settle]
  );

  /* 自选股今日表现（并入策略分析：荐股已自动加自选，自选股即荐股跟踪池） */
  const watchStats = useMemo(
    () => buildWatchStats(watchlist.codes, liveMap),
    [watchlist.codes, liveMap]
  );

  /* ---------------- 渲染 ---------------- */
  /* 【总览决策卡】监听「手动荐股」事件：与上面按钮同一个 run()，不复制逻辑。
     决策卡常在总览页，本组件常驻挂载（display:none 也活着），由这里代跑。 */
  useEffect(() => {
    const h = () => {
      if (!running) void run();
    };
    window.addEventListener('ov:manual-recommend', h);
    return () => window.removeEventListener('ov:manual-recommend', h);
  }, [run, running]);

  return (
    <div className="rec-page v2-scope">
      {/* 任务卡107 · M3：昨日名单 · 今日表现（显眼入口，置顶） */}
      <div className="panel" style={{ padding: '10px 14px' }}>
        <div className="rec-head">
          <h3 className="panel-title" style={{ margin: 0, fontSize: 13 }}>
            AI 荐股
          </h3>
          <span className="chip" style={{ background: 'rgba(255,255,255,.06)' }}>
            策略 v{strategy.version} · {strategy.label}
            {strategy.excludedSignals && strategy.excludedSignals.length > 0 && (
              <em style={{ fontStyle: 'normal', color: 'var(--warn)', marginLeft: 4 }}>
                （已停用 {strategy.excludedSignals.join('、')}）
              </em>
            )}
          </span>
          {/* 【2026-10-26 C-3】常驻身份标签：这份名单是前端引擎在浏览器里现算的，
              不是 `src/quant/signals` 的引擎结论。不标 ⇒ 用户以为两个数是一回事。
              位置：紧挨标题，比任何说明文字都靠前；下方「口径对照」给差异明细。 */}
          <span
            className="chip"
            style={{ background: 'rgba(178,106,0,.20)' }}
            title="本页名单由浏览器端引擎用盘中实时行情现算（展示池 / 取前 5 / 持有 5 日）。后端引擎另有一份权威名单：权威池、T 收盘价、取前 10 / 持有 10 日 —— 见下方「这份名单是谁算的」。"
          >
            前端引擎 · 盘中实时
          </span>
          {/* 自动调参已于 2026-10-08 停用（shouldUpgrade 恒 false）→ upgraded 永不置位，本 chip 不可达；
              文案同步去掉"已自动升级"的承诺说法（2026-10-09 挑刺）。 */}
          {upgraded && <span className="chip chip-warn" >本轮评估不达标（策略未变）</span>}
          {env && (
            <span
              className={env.strong ? 'chip chip-ok' : 'chip chip-warn'}
              title={`计划只数 = 情绪档位给的上限（弱势再压一档）；实际只数 = 本轮真正筛出的候选数，二者不是一回事。冰点期计划 0 ⇒ 按纪律不出票。当前：计划 ${topN} 只，本轮${results === null ? '尚未运行' : `实际筛出 ${results.length} 只`}。`}
            >
              {/* 【2026-11-10 甲方实抓】旧文案「降档荐 3 只」把**计划上限**说成已出票数：
                  同屏「本轮未筛出符合条件的候选」= 0 只，chip 却写 3 只。
                  ⇒ 计划/实际分开写。⚠️ 390px 手机宽度下这枚 chip 不能太长：
                  完整解释放 title，正文压到「计划 N / 实际 M 只」（F2 越界守卫实测过）。 */}
              {env.strong ? '强势' : '弱势'} {env.idxClose.toFixed(0)}/{env.ma20.toFixed(0)} ·{' '}
              {topN === 0
                ? '冰点期不出票'
                : results === null
                  ? `计划${topN} 未运行`
                  : `计划${topN}/实际${results.length}`}
            </span>
          )}
          {sentView && (
            <span
              className={
                sentView.phase === 'freeze'
                  ? 'chip'
                  : sentView.phase === 'repair' || sentView.phase === 'warm'
                    ? 'chip chip-ok'
                    : 'chip chip-warn'
              }
              
              title={sentView.advice}
            >
              {/* 上涨占比缺数据（全市场 pct 取不到）时整项隐藏：不守卫会直接渲染出「上涨占比 NaN%」 */}
              情绪{sentView.label}
              {Number.isFinite(sentView.upRatio) && <span> · 上涨占比 {sentView.upRatio.toFixed(1)}%</span>}
              <span> · 涨停 {sentView.limitUpCount} 家</span>
            </span>
          )}
          {market.mode === 'live' ? (
            <span className="chip chip-ok" >实时行情</span>
          ) : (
            /* ⚠️ 2026-10-10：原标签是「演示数据」，演示模式已删除 ⇒ 改为「行情不可用」。
               这里**不能**再出现「演示」二字 —— 否则用户会以为页面上是模拟数据，
               而实际上现在显示的一律是真数据或空白。 */
            <span className="chip" style={{ background: '#5b3a00' }}>
              行情不可用
            </span>
          )}
          <span className="rec-actions">
            <button className="btn rec-run" disabled={running} onClick={() => run()}>
              {running ? '分析中…' : results ? '重新荐股' : 'AI 荐股'}
            </button>
            {/* 总览决策卡的「手动荐股」走同一入口：本组件常驻挂载，代为执行（零第二份逻辑） */}
            {running && progress && (
              <span className="rec-prog-txt">已分析 {progress.done} / {progress.total}</span>
            )}
            {ranAt && !running && (
              <span className="rec-ran">本次荐股 {fmtSmart(ranAt)}</span>
            )}
          </span>
        </div>
        {notice && <div className="rec-notice">{notice}</div>}
        {/* 透明度（2026-10-12）：被「已验证规则」剔掉的票**不能无声消失** —— 否则又变回黑箱。
            只显示一行摘要，点开能看名单与依据（依据照抄台账判决原文，不重新判断）。 */}
<DroppedTransparency dropped={dropped} running={running} />
        {running && (
          <div className="progress-bar" style={{ marginTop: 8 }}>
            <i style={{ width: (progress ? progress.done / Math.max(1, progress.total) : 0) * 100 + '%' }} />
          </div>
        )}
        {/* 档位条（2026-10-12 加）：把"情绪档位"从离散名词变成一条可读的刻度，
            并直接标出每档对应的风控预算 —— 与风控页同一映射表，两页不会打架。
            ⚠️ 只陈述档位与参数，不含任何买卖建议字样。
            ⚠️ 2026-10-13 甲方立规：**只传一个 info**（= `currentRegime()` 的输出）。
               旧写法传 6 个字段，两页各取各的 ⇒ 取错一处就成"两页打架"；现在没有取错的空间了。 */}
        <RegimeBar info={regimeInfo} />
      </div>

      {/* 【2026-10-27 IA 重排】“这份名单是谁算的”属于口径说明，从名单前下沉到
          页面底部的“复盘与口径”区：用户先看今天买什么，再核对两份名单的差异。 */}

      {/* 名单计算中：主区必须占位，不能整块消失让“复盘与口径”顶到第一屏。 */}
      {running && !results && (
        <div className="panel rec-loading">
          <div className="rec-loading-head">正在计算今日名单</div>
          <div className="rec-loading-desc">
            {progress
              ? '已分析 ' + progress.done + ' / ' + progress.total + ' 只，算完自动出名单。'
              : '正在分析全市场，算完自动出名单。'}
          </div>
        </div>
      )}

      {/* 【2026-10-08 修，10-10 改】空态分三种：
          ① 行情没取到（拦/不可达）→ 说清真实原因 + 给「重新获取行情」按钮；
          ② 还在加载 → 转圈（这个才是真的在加载）；
          ③ 行情已就绪但今天还没成交额（真·盘前）→ 说明开盘后会自动跑。
          ⚠️ 2026-10-10：演示数据模式已删除，状态里不再有 'mock'。 */}
      {!results && !running && (
        market.status === 'error' || (market.status !== 'loading' && !quoteOk) ? (
          /* ⚠️ 这两串字面量是**采集链与探针的判据**，换组件也必须一字不改：
           *   `forward-auto.mjs` 的 noQuote 认「没取到实时行情」；
           *   `probe-quote-fail.mjs` C1 认「没取到实时行情」、C2 认按钮「重新获取行情」。 */
          <LoadingState
            state="error"
            errorText="没取到实时行情（行情源不可达或被网络限制），所以这里是空的 —— 不是今天没票，是行情没拿到。"
            retryText="重新获取行情"
            onRetry={() => market.refresh(true)}
          />
        ) : quoteOk ? (
          <div className="empty">
            <div className="big">◉</div>
            行情已就绪，开盘后（9:30）会自动荐股。也可以现在点「AI 荐股」按钮手动跑一次。
          </div>
        ) : (
          /* ⚠️ note 那句同样是判据（`forward-auto.mjs` / `probe-rand-e2e.mjs` / `probe-quote-fail.mjs` /
           *   `verify-watch-review-live.mjs` 都按「正在加载全市场行情」判"页面还在加载"）
           *   ⇒ 统一成组件后由 `note` 原样渲染，字面量一个字符都不许动。 */
          <LoadingState state="loading" variant="cards" note="正在加载全市场行情并自动 AI 荐股…" />
        )
      )}

      {/* 冰点期：不出新票，改为盘点自选股（我们自己选出来的票） */}
      {results && results.length === 0 && review && sentView && (
        <WatchReviewPanel
          review={review}
          upRatio={sentView.upRatio}
          limitUpCount={sentView.limitUpCount}
          sentLabel={sentView.label}
          running={running}
          progress={progress}
          ranAt={reviewAt}
          onOpen={(c) => {
            // 池外的票不在 market.stocks 里（被第一道门挡了），只查池子会导致点名字没反应。
            // 兜底查本轮盘点直取到的那份行情（`extraRowsRef`），保证"看得见就点得开"。
            const s = market.stocks.find((x) => x.code === c) ?? extraRowsRef.current.get(c);
            if (s) openStock(s);
          }}
          onRemove={(c) => {
            // 移出自选的同时，把该票从盘点快照里同步剪掉（否则"已走坏"清单残留幽灵票，
            // 不重新盘点就不消失）。pruneWatchReview 会连 pick/三档清单/统计一起重算。
            watchlist.remove(c);
            setReview((r) => (r ? pruneWatchReview(r, c) : r));
          }}
          onRerun={() => run()}
        />
      )}

      {results && results.length === 0 && !review && (
        <div className="empty">
          <div className="big">◉</div>
          {topN === 0
            ? running
              ? '今天冰点期，按纪律不出新票（正在盘点自选股…）'
              : '今天冰点期，按纪律不出新票（暂无自选股可盘点，可在自选股中添加标的）'
            : '本次未筛出符合条件的候选（原因见上方提示）'}
        </div>
      )}

      {/* 【2026-10-12 修·战绩证据链】原来只有「出票日」才渲染这一整块（旧条件 `results.length > 0`），
       * 而**实盘对账 + 逐笔对账台账**就挂在这里面 —— 它们只依赖 localStorage 里的荐股记录（`logs`）
       * 与结算结果（`settle`），**与"今天出不出票"毫无关系**。
       * ⇒ 后果：冰点期 / 无候选 / 休市日，整个战绩证据链凭空消失。
       *   实测证据：`scripts/probe-settle-ledger.mjs`（注入两批真实记录）在冰点期直接
       *   FAIL「台账没渲染出来」，`ledger:false`；而出票日的同一页面它能通过。
       * ⚠️ 这恰恰是最该看到历史战绩的时候 —— **不出票 ≠ 没有成绩单**。
       * ⇒ 条件放宽为：**只要有荐股/对账记录，证据链在任何档位都可见**。
       *   （`results !== null` 保留：下方「导出名单」按钮要读 `results.length`，null 会崩。） */}
      {results !== null && (results.length > 0 || logs.length > 0) && (
        <>
          {/* ⛔ 事实声明条（2026-10-01 立）—— 放在名单正上方，用户第一眼看到的就是它。
           * 【为什么要放在这】外部独立复现报告（2022-04~2026-09，218 决策日、49190 笔、3280 只、
           *   无未来函数）结论：信号池持 5 天 −0.118%（扣费 −0.320%）、胜率 44.4%，
           *   同池随机 +0.135%、沪深300 +0.038%，超额 −0.145%（5日）/ −0.207%（10日），t≈−3.8。
           *   即 "它选出来的比同池随机还差、比大盘也差"。
           * 【为什么不能只在下面的"成绩单"里写】成绩单在名单下方、且要滚动才看得到；
           *   用户扫一眼名单就可能去下单了。这条必须挡在名单前面 —— 位置本身就是信息。
           * 【为什么写死这四个数而不动态取】它们来自外部独立复现，本机复现不出来那一段历史
           *   （票池/口径不同）；写死 + 标注来源，比让用户以为是我们算的更好。
           *   与本机结论方向一致：脚本 probe-unverified.mjs 拿活跃度代理复刻现状权重，
           *   前段 −0.115% / 后段 −0.098%（两段同向为负），也比"什么都不挑"差。 */}
          {/* 【卡098 活4】声明条从 4 行收成 1 行常驻小字（原 095 卡「证词收一行」）。
              ⚠️ 只压版面，不删信息：三句原话逐字搬进下方「查看依据」折叠区（原文仍在 DOM），
                 一行里保留四个关键短句（筛出来的 / 平均是亏的 / 反而更好 / 不是「财神」）
                 —— 那是用户扫一眼就必须看见的部分，不能被折叠吞掉。
              ⚠️ 警示色描边保留：这条是劝退声明，长得像"普通提示"就失去意义。 */}
<RecCreed />
          {/* 列出口径说明（2026-10-01）：展示不再截断，用户需要知道当天一共几只、跟踪了哪几只。
              跟踪只数必须用**实际值 topN**，不能用上限常量 TOP_N —— 两者在修复期/亢奋期不相等
              （sentEnv.topN 冰点0/修复3/发酵5/高潮5/亢奋2，弱势还会再压到 3），
              写死 TOP_N 会让界面多报跟踪只数，属诚实线缺陷（2026-10-05 独立复核发现并修复）。 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '0 0 8px 2px' }}>
            <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>
              {/* 【卡111 P2-12】0 只的时候不许再说「前 0 只已自动加入」—— 没加入就说没加入 */}
              {results.length > 0
                ? '今日符合条件 ' + results.length + ' 只，全部列出；前 ' + Math.min(results.length, topN) + ' 只已自动加入自选股跟踪'
                : '今天没有符合条件的票'}
            </span>
            <button className="btn btn-sm" onClick={exportPicks} title="导出成表格文件（含代码、名称、打分、买入价与止损价），可用 Excel 打开或交给别的程序">
              导出名单{results.length > 0 ? '（' + results.length + '）' : ''}
            </button>
            {/* 妖股/主升因子开关（2026-10-11 补齐缺口）：稳健模式默认隐藏追强信息。
                妖股因子（涨停记忆/连板/竞价强度）与主信号（低位反弹）方向相反，
                默认不显示，避免用户把"追强"当成推荐逻辑；打开时也明确标注它不影响排序。 */}
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span style={{ color: 'var(--text-dim)' }}>妖股/主升因子</span>
              <button
                className={'btn btn-sm ' + (monsterMode === 'monster' ? '' : 'btn-ghost')}
                onClick={toggleMonsterMode}
                style={{ padding: '1px 10px' }}
              >
                {monsterMode === 'monster' ? '显示中' : '隐藏（稳健）'}
              </button>
            </span>
          </div>
          {/* 【卡098 活4】三句话模板图例（全页只此一次）：卡片里只剩 ①②③ 三个序号，
              含义在这里一次说清 —— 8 张卡各印一遍模板是复读，不是说明。 */}
          <div className="rec-legend">
            每张卡里三句话：<b>① 为什么</b>选它 · <b>② 怎么买</b>（现价还是等回踩）· <b>③ 怎么卖</b>（分批与止损）；
            价位明细看卡片下方「买入参考 / 卖出参考」。
          </div>
          <div className="rec-grid">
            {results.map((r, i) => (
              <RecCard key={r.stock.code} r={r} rank={i + 1} onOpen={() => openStock(r.stock)} watchlist={watchlist} lhb={lhbMap.get(r.stock.code)} live={liveMap.get(r.stock.code)} monsterMode={monsterMode} />
            ))}
          </div>

          {/* 验证准确率（压缩） */}
<div className="panel" style={{ marginTop: 12, padding: '10px 14px' }}>
<VerifyPanel
  aggBacktest={aggBacktest} settle={settle} settling={settling} gate={gate}
  rand={rand} settleAt={settleAt} logs={logs} fileRef={fileRef} portStat={portStat}
  verifyNow={verifyNow} exportSettleCsv={exportSettleCsv} exportLogs={exportLogs}
  importLogs={importLogs} setLogs={setLogs}
/>
            {/* 收盘后策略分析：判定荐股/自选股对错 + 纠错建议（用户要求：证明动向对错，错误给纠正方向） */}
<StrategyReviewPanel
  strategyReview={strategyReview}
  watchStats={watchStats}
  env={env}
  shTodayPct={market.indices.find((i) => i.code === '000001')?.pct}
/>
            {/* 准确率诊断拆解（信号/因子/预测校准 三维度） */}
<DiagPanel diag={diag} />
            {/* 历史荐股记录（2026-10-14 加）：每天一组 + 每票次日涨跌 + 冰点日留痕。
                只读同一份荐股记录（logs）与对账已拉好的日K（barsMap）—— 不新开数据源、
                不做任何排序/筛选建议（纯展示）。详见 components/RecHistory.tsx 文件头。 */}
            <RecHistory logs={logs} barsMap={barsMap} />
          </div>
        </>
      )}

      {/* 【2026-10-27 IA 重排】复盘与口径放在今日名单之后：
          先看“今天买什么”，再看“昨天选得怎么样 / 两套名单为什么不同”。
          计算中先收起附录，避免等待时被口径说明占满第一屏。 */}
      {!running && (
        <>
          <div className="rec-section-label">复盘</div>
          <YesterdayTrack logs={logs} barsMap={barsMap} />
          <AuthorityBar codes={(results ?? []).map((r) => r.stock.code)} topN={topN} />
        </>
      )}

      {/* ★ 「样本外观察」—— 2026-10-26 甲方要求：整块放到荐股区**最下面**。
          它回答的是「这套策略过去到底赚不赚钱」（池化组合口径 + 三层基准），
          与「今天出什么票」无关，属于看完名单再核对的附录 ⇒ 排在名单、对账、历史记录之后。
          ⚠️ 仍然挂在条件块**之外**（2026-10-24 甲方拍板）：它是策略级事实，
             冰点期/无候选/休市日更该看它。放进条件块会重蹈「不出票 ⇒ 战绩凭空消失」的覆辙
             （同款病 2026-10-12 已在对账台账上修过一次，这里不能再犯）。
          ⚠️ 标题写「样本外观察」不写「胜率/成绩单」：它是 observation 级、且本身很弱，
             挂成"成绩单"等于把观察值包装成已验证能力。 */}
      {!running && (
        <div className="panel" style={{ marginTop: 12, padding: '10px 14px' }}>
          <PoolBacktestCard />
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════════════
 * 【选样区间：为什么不取分数最高的 N 只】—— 2026-10-10 立
 *
 * ⚠️⚠️⚠️ 本项目最贵的一个发现。**取最高分是最差的选择。**
 *
 * 实测（`scripts/probe-bandfix.mjs` / `probe-pstability.mjs`，全区间 2010–2026、
 * 4024 个可选日、24 万笔，每格自带 300 次随机对照）：
 *
 *   把当日候选池按综合分从高到低排成 20 个等分档，看每档的次日开盘买入、
 *   持 10 日收盘卖出的平均收益：
 *
 *     档位   0(最高)    1        2        3       4(最优)   5        6      …   18      19(最低)
 *     每笔   0.149%   0.553%  0.424%  0.514%  0.604%  0.595%  0.572%  …  0.243%   0.133%
 *     t      1.11      4.70    3.80    4.61    5.48     5.30    5.10  …  2.15     1.13
 *
 *   ⇒ **倒U 型**：分数最高的档 t 只有 1.11（不显著），最优在第 4 档（t=5.48）。
 *   ⇒ **P=0（取最高分）落在随机分布的 0.0 百分位** —— 比闭眼随机挑还差。
 *
 * 【病灶的机制】
 *   `techCompositeIC` 的 19 条规则符号已在 2026-10-08 整体重定为**反向
 *   （均值回复）**信号（`recommend.ts`：「不再是动量信号」）。
 *   分数高 = 已跌得最狠 = 最可能出现均值回复 ⇒ 本该取最高档。
 *   但实测倒 U ⇒ **跌得最狠的那一批已经跌过头了，继续跌。**
 *   ⇒ 分数已反转成反向信号，**再取最高档等于把反转又反转一次**，落在下降段。
 *
 * 【为什么用「区间」而不是「最优 P」】
 *   扫描「取第 P 百分位」后，探索段最优 P=40 能到 100 百分位，
 *   但同一组参数拿到确认段只剩 77.3 ⇒ **那是选择偏差，不是能力**
 *   （从 120 个组合里挑最高，纯运气期望就有 99.2）。
 *   ⇒ 改成**取P 区间**：只有 **20~40** 这个区间在探索段(97.7)与确认段(96.0)
 *   **都 ≥95 百分位**。⇒ 只能下「区间级」结论，不能下「最优 P=40」。
 *
 * 【与其他结论的一致性】
 *   · 与 `factor-eval` 「技术分四档不单调」是同一现象的两面
 *   · 与旧「F10（技术分≥60）帮倒忙」是同一根因：门槛砍高分票（帮倒忙），
 *     排序又专取高分票（也帮倒忙）—— **两处在砍同一类票**
 *
 * 【口径（与 probe-bandfix 一致，不另起一套）】
 *   池 250 / TECH_BAND_MIN=0 / MAX=999 / 次日开盘买 / 扣 0.202% / 剔次日一字板
 *   ⇒ 任何改动都必须重跑 `probe-bandfix.mjs` 确认两段仍 ≥95，否则回滚。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 选样区间：第 20~40 百分位（分数从高到低排）。已写进 paramLock，确认段不得再调 */
export { PICK_BAND_LO, PICK_BAND_HI, pickBand } from '../../lib/paramLock';
