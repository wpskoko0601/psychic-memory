/**
 * CallAuctionPanel.tsx —— **竞价情绪快照 · 开盘档位预判** 展示（2026-10-15 任务卡）
 *
 * 展示内容：
 *   ① 今日开盘档位预判（REGIME_ICON + REGIME_CN，复用 regimeConfig 四档口径）
 *   ② 原始计数：高开 / 低开 / 平开家数、涨停 / 跌停竞价封板家数、竞价成交额 + 近5日放量倍数
 *   ③ 历史快照回看（逐日列表）
 *
 * ⚠️ **纯展示**：数据来自 callAuctionStore（localStorage 逐日快照），不读行情、不算阈值。
 *   ⚠️ **拉不到如实缺省**：竞价额 NaN →「未取到」；放量倍数基线不足 →「样本不足」；
 *      非纯竞价窗口抓到的 → 标「含连续竞价」。
 *   ⚠️ **不接荐股引擎 / 不动风控**：本面板只读展示数。
 */
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useMarket } from '../../data/store';
import {
  getAll,
  getByDate,
  captureSnapshot,
  hasToday,
  subscribe,
  isAuctionCaptureTime,
  HIST_MAX
} from '../../lib/callAuctionStore';
import { REGIME_CN, REGIME_ICON, type Regime } from '../../lib/regimeConfig';
import { ymdLocal } from '../../utils/tradingCalendar';
import { fmtSmart, fmtYi } from '../../utils/format';
import type { CallAuctionSnapshot } from '../../lib/callAuction';

// 缺值降级（#21 / A25）：不用破折号占位符；取不到就返回空串，由调用处决定整项隐藏或留空
function pct(x: number): string {
  return Number.isFinite(x) ? x.toFixed(1) + '%' : '';
}
function ratio(x: number): string {
  return Number.isFinite(x) ? x.toFixed(2) + '倍' : '';
}
function amount(x: number): string {
  return Number.isFinite(x) && x > 0 ? fmtYi(x) : '未取到';
}

function TodayCard({ snap }: { snap: CallAuctionSnapshot }) {
  return (
    <div className="ca-today">
      {/* 开盘热度预判 —— 【2026-11-02 定名】这里按「高开占比」映射档位刻度，是**开盘那刻的预判**；
          与情绪行的**实时档位**（上涨占比口径）不同基。把「档位」一词让给实时档位，
          这里改叫「热度」，避免同屏两个「档位」数值打架（甲方授权：怎么合理怎么来）。 */}
      <div className="ca-regime">
        <span className="ca-icon">{REGIME_ICON[snap.regime]}</span>
        <span className="ca-regime-name">{REGIME_CN[snap.regime]}</span>
        {Number.isFinite(snap.upRatio) && (
          <span
            className="ca-sub"
            title="按 09:26 集合竞价高开占比映射到档位刻度，是开盘预判；实时档位看上方情绪行（上涨占比口径）"
          >
            开盘热度预判（高开占比 {pct(snap.upRatio)}）
          </span>
        )}
        {snap.source === 'manual' && <span className="ca-tag">手动</span>}
        {/* 卡103 P1：引擎抓的那张要能一眼认出来 —— 区别在于"关掉页面它也在" */}
        {snap.source === 'engine' && (
          <span className="ca-tag ca-tag-engine" title="本机引擎 09:26 定时抓取（页面没开也在抓），页面只读">
            引擎
          </span>
        )}
      </div>

      {/* 原始计数 */}
      <div className="ca-grid">
        <div className="ca-cell">
          <b className="up">{snap.upCount.toLocaleString()}</b>
          <span>高开</span>
        </div>
        <div className="ca-cell">
          <b className="down">{snap.downCount.toLocaleString()}</b>
          <span>低开</span>
        </div>
        <div className="ca-cell">
          <b className="flat">{snap.flatCount.toLocaleString()}</b>
          <span>平开</span>
        </div>
        <div className="ca-cell">
          <b className="up">{snap.limitUpCount.toLocaleString()}</b>
          <span>涨停封板</span>
        </div>
        <div className="ca-cell">
          <b className="down">{snap.limitDownCount.toLocaleString()}</b>
          <span>跌停封板</span>
        </div>
      </div>

      <div className="ca-meta">
        <span>
          竞价成交额 <b className="flat">{amount(snap.callAmount)}</b>
        </span>
        <span>
          近5日放量 {Number.isFinite(snap.callAmountRatio) && <b className="flat">{ratio(snap.callAmountRatio)}</b>}
          {snap.ratioBaseDays === 0 ? '（样本不足）' : `（基线${snap.ratioBaseDays}日）`}
        </span>
        <span>抓取于 {fmtSmart(new Date(snap.capturedAt))}</span>
      </div>

      {/* 【卡101 第7项】这句以前是 ⚠ 警告色，但它描述的往往只是「用户手动刷新了一下」——
          不是异常，是设计。改成中性说明（灰字、无警示符），把事实说清：
          这张快照是几点抓的、成交额里含了什么。真正的调度错误已在
          `isAuctionCaptureTime` 里修掉（旧判据缺上界，盘后也会自动抓）。 */}
      {!snap.pureAuction && (
        <div className="ca-note ca-note-quiet">
          抓取时已过纯竞价窗口（09:25~09:30），成交额含连续竞价成交 —— 这是当时取到的快照，不是竞价额
        </div>
      )}
    </div>
  );
}

/**
 * 快照时间轴 —— **今日 + 历史合并一条横排**（2026-10-18 任务卡 079）
 *
 * 「今日竞价窗口…」说明行与「历史快照（N 个交易日）」区块退役：
 * 今日快照（有则当日徽章，未抓取则灰字占位）在最左，历史徽章接续其后，一行横滑。
 * 徽章样式 / 横滑 / 10 上限 / 存储逻辑全不动，只动布局。
 * 【卡126】说明行（交易日 09:26 自动抓取…）也撤了 —— 甲方：没用的小字别放上面。
 */
function chipTitle(s: CallAuctionSnapshot): string {
  return (
    `${s.date} ${REGIME_CN[s.regime]}` +
    ` · 高开 ${s.upCount.toLocaleString()}（${pct(s.upRatio)}）` +
    ` · 涨停 ${s.limitUpCount} / 跌停 ${s.limitDownCount}` +
    ` · 竞价额 ${amount(s.callAmount)}` +
    (Number.isFinite(s.callAmountRatio) ? ` · 近5日放量 ${ratio(s.callAmountRatio)}` : '')
  );
}

function TimelineStrip({ all, today }: { all: CallAuctionSnapshot[]; today: string }) {
  const recent = [...all].reverse().slice(0, HIST_MAX); // 新 → 旧（10 上限逻辑不动）
  const todaySnap = all.find((s) => s.date === today) ?? null;
  const chips = recent.filter((s) => s.date !== today); // 今日已在最左，历史里去重
  return (
    <div className="ca-hist">
      {/* 【卡126 甲方裁决】「逐日快照：交易日 09:26 自动抓取…」说明行撤掉 —— 没用的小字。
          抓取机制看板面自明（今日未抓取占位里就写着 09:26），悬停徽章看明细照旧。 */}
      <div className="ca-hist-strip" role="list">
        {todaySnap ? (
          <span className="ca-hist-chip" role="listitem" title={chipTitle(todaySnap)}>
            <span className="ca-hist-date">今日</span>
            <span className="ca-hist-icon">{REGIME_ICON[todaySnap.regime]}</span>
            <span className="ca-hist-name">{REGIME_CN[todaySnap.regime]}</span>
          </span>
        ) : (
          <span className="ca-hist-chip is-miss" role="listitem">
            {/* 【卡128】未抓取时必须标出「这不是今天的盘面」。日期字面按甲方 13:23 指令撤除
                （顶栏 #clock 是唯一可见日期），口径由「未抓取」三字兜底 + 历史格坐标仍在。 */}
            {(() => {
              const last = all.length > 0 ? all.reduce((a, b) => (a.date > b.date ? a : b)) : null;
              return last
                ? `今日 · 未抓取（09:26 起、交易日）· 以下为最近快照`
                : '今日 · 未抓取（09:26 起、交易日）· 暂无历史快照';
            })()}
          </span>
        )}
        {chips.map((s) => (
          <Fragment key={s.date}>
            <span className="ca-hist-sep" aria-hidden="true">
              ｜
            </span>
            <span className="ca-hist-chip" role="listitem" title={chipTitle(s)}>
              <span className="ca-hist-date">{s.date.slice(5)}</span>
              <span className="ca-hist-icon">{REGIME_ICON[s.regime]}</span>
              <span className="ca-hist-name">{REGIME_CN[s.regime]}</span>
            </span>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

export function CallAuctionPanel() {
  const market = useMarket();
  const all = useSyncExternalStore(subscribe, getAll);
  const today = ymdLocal(new Date());
  const snap = all.find((s) => s.date === today) ?? null;

  const canCapture = isAuctionCaptureTime() && market.stocks.length > 0;

  /* 【2026-11-02 甲方：「都几点了也没见集合竞价去抓取」】—— 抓取本身没坏，是**线上拿不到**：
     引擎 09:26 抓完只会同步到本机 publish/deploy-src 目录，而线上是远端静态站，
     只有「发版」才会把产物传上去（当天实测：本地 09:26:01 已落快照，线上 hist 还停在 10-30）。
     ⇒ 页面自己兜一次：只在纯竞价窗口（09:26:00~09:30:10）且今天还没有快照时抓一张。
       窗口外绝不抓（成交额已混入连续竞价 = 脏数）；页面没开的那天仍由引擎兜底，等下次发版补进历史。 */
  useEffect(() => {
    if (!isAuctionCaptureTime()) return;
    if (hasToday(today)) return;
    if (market.stocks.length === 0) return;
    captureSnapshot(market.stocks, Date.now(), 'auto');
  }, [market.stocks, today]);

  /* 【2026-10-18 H5】「刷新」的可见反馈（audit B14 登记项）：
   *   原实现点下去只有快照被覆盖 —— 快照的「抓取于」是**分钟级**（fmtSmart 今天只显示时:分），
   *   同一分钟内连点两次界面**看不出任何变化**，正是 B14 要防的「点了像没反应」。
   *   ⇒ 补一个 1.5 秒的按钮态文案「已刷新」（点完立刻可见，与时间戳更新叠加，不替代它）。 */
  const [refreshing, setRefreshing] = useState(false);
  const [justRefreshed, setJustRefreshed] = useState(false);
  const refreshTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
  }, []);
  /* 抓取本身是同步的（读 store 里已加载的行情算一遍），所以：
   * ① 先置「正在刷新…」并让 React 把这一帧画出去（setTimeout 0 = 让出当前宏任务）；
   * ② 再做抓取、翻成「已刷新」1.5 秒 ⇒ 点下去**立刻**有字面变化，同分钟内连点也看得见。 */
  const onRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    window.setTimeout(() => {
      if (market.stocks.length > 0) captureSnapshot(market.stocks, Date.now(), 'manual');
      setRefreshing(false);
      setJustRefreshed(true);
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => setJustRefreshed(false), 1500);
    }, 0);
  };
  const onCaptureToday = () => {
    if (market.stocks.length > 0) captureSnapshot(market.stocks, Date.now(), 'auto');
  };

  return (
    <div className="panel call-auction">
      <h4 className="panel-title">
        <span className="bar" />
        竞价情绪快照 · 开盘热度预判
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {canCapture && !snap && (
            <button className="mini-btn" onClick={onCaptureToday}>
              抓取今日
            </button>
          )}
          <button className="mini-btn" onClick={onRefresh} disabled={!market.stocks.length || refreshing}>
            {refreshing ? '正在刷新…' : justRefreshed ? '已刷新' : '刷新'}
          </button>
        </span>
      </h4>

      {snap && <TodayCard snap={snap} />}

      {/* 今日 + 历史合并一条时间轴（今日未抓取时灰字占位，替代旧「今日竞价窗口…」说明行） */}
      <TimelineStrip all={all} today={today} />
    </div>
  );
}
