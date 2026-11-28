/* 个股详情状态 hook —— 自 StockDetail 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useMemo, useState } from 'react';
import type { KlinePeriod, StockRow } from '../../types';
import { useKline, useMarket, useMinute } from '../../data/store';
import type { SubIndicator } from '../kline/KlineChart';
import { computeTech } from '../../utils/indicators';
import { aggregateYear } from '../../utils/aggregate';
import { buildSellPlan, buildVerdict, decideEntry, entryBannerOf, entryRowsOf, forecastFromBars, intradayBlockView, intradayEntryOf, sellViewOf, type IntradayPlan } from '../../lib/recommend';
import { fmtBig, fmtPct, fmtPrice, rsiWord, trendClass } from '../../utils/format';
import { fetchMoneyFlow, type MoneyFlowItem } from '../../data/api';
import { useApp } from '../../context';
import { PLEDGE_OF } from '../../data/pledgeNum';

export type ChartTab = 'minute' | KlinePeriod | 'year';

export const TAB_LABEL: Record<ChartTab, string> = {
  minute: '分时',
  day: '日K',
  week: '周K',
  month: '月K',
  year: '年K'
};

export const SUB_LABEL: Record<SubIndicator, string> = { macd: 'MACD', kdj: 'KDJ', rsi: 'RSI' };

export type TechView = ReturnType<typeof computeTech>;
export type DetailPlan = {
  entry: ReturnType<typeof decideEntry>;
  sell: ReturnType<typeof buildSellPlan>;
  verdict: ReturnType<typeof buildVerdict>;
  forecast: ReturnType<typeof forecastFromBars>;
  banner: ReturnType<typeof entryBannerOf>;
};
export type IntradayView = ReturnType<typeof intradayBlockView>;
export type SellView = ReturnType<typeof sellViewOf>;

// 当前视口宽度：手机把图表降矮，避免一屏只看得到半张图（抽屉本身可滚动）
function useViewportWidth() {
  const [w, setW] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth
  );
  useEffect(() => {
    const onResize = () => setW(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return w;
}

// 当前视口高度：图表按「视口高 − 头部占用」实算（见下方 klineH 注释）
function useViewportHeight() {
  const [h, setH] = useState(() =>
    typeof window === 'undefined' ? 900 : window.innerHeight
  );
  useEffect(() => {
    const onResize = () => setH(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return h;
}

export function useStockDetail(stock: StockRow) {
  const { stocks } = useMarket();
  const { watchlist, riskList } = useApp();
  const fresh = stocks.find((s) => s.code === stock.code) ?? stock;
  // 质押笔数（**仅作风险提示**，判决出处 reports/pledge-factor-20261011162155.md 第七节）：
  // 该因子常规三重判据全不过，但条件判据 3/3 全过（下跌日 IC=−0.0349 / t=−14.68；上涨日 h=20 时 t 仅 0.18）
  // ⇒「上行时无害、下行时有害」⇒ 只做提示，**不进任何排序 / 筛选 / 荐股逻辑**。
  // 数据缺失或超龄（快照与全池最新期差 >10 天）时整行不渲染（不显示「0 笔」）。
  // 同判决明确：pledgeRatio / pledgeChange「也不作风险提示」，故此处不引用任何其他质押指标。
  const pledge = PLEDGE_OF[fresh.code];
  // 默认打开"日K"并记忆上次选择（交易者习惯直接看K线，分时可选）
  const [tab, setTab] = useState<ChartTab>(() => {
    try {
      const v = localStorage.getItem('ss_detail_tab');
      return v === 'day' || v === 'week' || v === 'month' || v === 'year' || v === 'minute' ? (v as ChartTab) : 'day';
    } catch {
      return 'day';
    }
  });
  const [sub2, setSub2] = useState<SubIndicator>('macd');
  /* 【2026-11-28】复权口径开关：
     qfq 前复权 = 界面默认，除权日不出现假跳空（看形态、画趋势用）；
     none 不复权 = 真实成交价，核对"当时实际价位"、复盘历史买卖点用。
     不做 hfq —— 腾讯 ifzq 只给 qfq / 不复权两档，硬造后复权等于自欺。
     ⚠️ 只作用于**图**；结论与买卖计划固定吃前复权日线（见 kDayQfq），否则同一只票
        切个开关就换了个结论。 */
  const [adjust, setAdjustState] = useState<'qfq' | 'none'>(() => {
    try {
      return localStorage.getItem('ss_detail_adj') === 'none' ? 'none' : 'qfq';
    } catch {
      return 'qfq';
    }
  });
  const setAdjust = (a: 'qfq' | 'none') => {
    setAdjustState(a);
    try {
      localStorage.setItem('ss_detail_adj', a);
    } catch {
      /* ignore */
    }
  };
  const switchTab = (t: ChartTab) => {
    setTab(t);
    try {
      localStorage.setItem('ss_detail_tab', t);
    } catch {
      /* ignore */
    }
  };

  /* 引擎口径恒前复权（kDayQfq）；kDay 只给图看，跟随复权开关。
     按需取数：只有当前 tab 需要的周期才发请求（原先一次预拉 日/周/月 三条，腾讯 ifzq 会限流）。 */
  const kDayQfq = useKline(fresh.code, 'day', 'qfq');
  const kDayNone = useKline(fresh.code, 'day', 'none', adjust === 'none');
  const kDay = adjust === 'none' ? kDayNone : kDayQfq;
  const kWeek = useKline(fresh.code, 'week', adjust, tab === 'week');
  const kMonth = useKline(fresh.code, 'month', adjust, tab === 'month' || tab === 'year');
  // 年K：前端由月线聚合（腾讯无 year 周期），随 kMonth 的 adjust/数据自动更新
  const kYear = useMemo(() => aggregateYear(kMonth.bars), [kMonth.bars]);
  const minute = useMinute(fresh.code);

  const tech = useMemo(
    () => (kDayQfq.bars.length > 30 ? computeTech(kDayQfq.bars, fresh) : null),
    [kDayQfq.bars, fresh]
  );

  // 买卖时机参考（技术面 + 历史统计）
  const tradePlan = useMemo(() => {
    if (!tech || kDayQfq.bars.length < 60) return null;
    const entry = decideEntry(fresh, tech);
    const sell = buildSellPlan(kDayQfq.bars, fresh, tech, entry);
    const verdict = buildVerdict(fresh, tech);
    const forecast = forecastFromBars(kDayQfq.bars, fresh.price);
    // 结论徽章：唯一真源，与荐股卡片共用（原来详情页自己一套、卡片一套，同档位会给出相反结论）
    const banner = entryBannerOf(entry, fresh.price);
    return { entry, sell, verdict, forecast, banner };
  }, [tech, kDayQfq.bars, fresh]);

  /* 卖出参考那一列：出价与否走 sellViewOf 唯一真源（判据 = 结论徽章的 showPrice）。
   * 观望/破位档徽章与左列已写「今日不出价」，右列再挂三个卖价 + 止损价就是同框自相矛盾，
   * 且与荐股卡片「今天不出价 → 还没买就谈不上卖」跨页打架（2026-10-16 实跑 10 只命中 5 只）。 */
  const sellView = useMemo(
    () => (tradePlan ? sellViewOf(tradePlan.banner.showPrice, tradePlan.sell) : null),
    [tradePlan]
  );

  // 日内实时进场参考（分时均价线/当日高低，随实时价刷新 —— 价格取自行情总览那份，开市时每 10 秒一轮，
  // 解决大涨日"日线参考滞后于现价"问题）
  const intraday: IntradayPlan = useMemo(() => intradayEntryOf(fresh, minute.points), [fresh, minute.points]);
  // 日内子块展示（与日线结论协调的唯一真源）：日线非 go 档时日内只报事实、不给价、不给行动词，
  // 否则徽章"别追高，等回踩再买"、日内却红字"日内参考进场 32.63"，一个框两个进场价（2026-09-25 用户实抓）
  const intradayView = useMemo(
    () => (tradePlan ? intradayBlockView(tradePlan.banner.cls, intraday) : null),
    [tradePlan, intraday]
  );

  const watched = watchlist.has(fresh.code);
  const risked = riskList.has(fresh.code);
  const cls = trendClass(fresh.pct);

  // 资金动向（最近交易日，新浪按日接口）：主力/超大单净流入。按日数据拉一次即可，无需轮询；
  // 拉不到（接口失败/停牌/无记录）整块隐藏，不摆 "--" 当噪声。
  const [mf, setMf] = useState<MoneyFlowItem | null>(null);
  useEffect(() => {
    let disposed = false;
    setMf(null);
    fetchMoneyFlow([fresh.code])
      .then((m) => {
        if (!disposed) setMf(m.get(fresh.code) ?? null);
      })
      .catch(() => {
        /* 静默：资金流拿不到就整块不显示 */
      });
    return () => {
      disposed = true;
    };
  }, [fresh.code]);


  // 手机屏较矮，图表降高，保证一屏能看全（抽屉本身可滚动）
  const vw = useViewportWidth();
  const vh = useViewportHeight();
  const isNarrow = vw <= 620;
  // 2026-10-29 甲方令「一屏看不全」：定高 560/320 在常见笔记本视口下，
  // K 线第三段（MACD 副图）被裁出屏外（实测截图：主图+成交量占满，副图只见顶）。
  // 改为按视口实算：宽屏预留 230px 给头部（报价行+tabs+指标 chips+副 tabs+padding），
  // 窄屏预留 260；分时图少一行指标 chips，余量取 250/330。
  // ⚠️ 只改图表高度，不碰统计网格等任何其它布局 —— v1.1.49「网格 4→6 列压扁」
  // 的方案甲方已否决（「紧贴着快重叠到一起」），不得借本次改动恢复。
  const klineH = Math.max(isNarrow ? 300 : 380, Math.min(isNarrow ? 430 : 560, vh - (isNarrow ? 260 : 230)));
  const minuteH = Math.max(isNarrow ? 260 : 300, Math.min(isNarrow ? 380 : 460, vh - (isNarrow ? 330 : 250)));

  // 报价速览：取不到数据的项整项隐藏（原来摆一个 "--" 甚至 "--%" 当噪声）；
  // 最高/最低按「与昨收之差」着色（A股红涨绿跌）——原来硬编码 最高=红、最低=绿，
  // 于是最高价低于昨收的下跌日（如紫金矿业 昨收31.41/最高31.02，"最高"照样显示红色）。
  const quoteItems: { label: string; value: string; cls?: string }[] = (
    [
      { label: '今开', num: fresh.open, value: fmtPrice(fresh.open), cls: trendClass(fresh.open - fresh.prevClose) },
      { label: '昨收', num: fresh.prevClose, value: fmtPrice(fresh.prevClose) },
      { label: '最高', num: fresh.high, value: fmtPrice(fresh.high), cls: trendClass(fresh.high - fresh.prevClose) },
      { label: '最低', num: fresh.low, value: fmtPrice(fresh.low), cls: trendClass(fresh.low - fresh.prevClose) },
      { label: '成交额', num: fresh.amount, value: fmtBig(fresh.amount) },
      { label: '换手率', num: fresh.turnover, value: fresh.turnover.toFixed(2) + '%' },
      { label: '量比', num: tech?.volumeSurge, value: tech ? tech.volumeSurge.toFixed(2) : '' },
      { label: '振幅', num: fresh.amplitude, value: fresh.amplitude.toFixed(2) + '%' },
      // PE≤0（亏损股）显示「亏损」而不是 "-179.55"：负市盈率对普通股民是噪声，
      // 且荐股卡片同一只票写的是「亏损」，两页必须同一口径（2026-09-30 实抓：前400只里 99 只 pe≤0）
      { label: '市盈率(动)', num: fresh.pe, value: fresh.pe > 0 ? fresh.pe.toFixed(2) : '亏损' },
      { label: '市净率', num: fresh.pb, value: fresh.pb.toFixed(2) },
      { label: '总市值', num: fresh.totalMv, value: fmtBig(fresh.totalMv) },
      {
        label: '60日涨跌',
        num: tech?.chg60d,
        value: tech ? fmtPct(tech.chg60d) : '',
        cls: tech ? trendClass(tech.chg60d) : undefined
      }
    ] as { label: string; num?: number; value: string; cls?: string }[]
    // 原来写成 `q.num === undefined || Number.isFinite(q.num)`：K线不足 30 根时 tech 为 null，
  // 「量比」「60日涨跌」的 num 是 undefined → 被这个条件放进列表、value 又是空串，
  // 界面上留下两个只有标题没有数字的空格子。取不到就整项隐藏。
  ).filter((q) => Number.isFinite(q.num));

  return {
    fresh, cls, watched, risked, watchlist, riskList,
    pledge, quoteItems,
    tab, switchTab, minute, kDay, kWeek, kMonth, kYear, adjust, setAdjust, klineH, minuteH, sub2, setSub2,
    tradePlan, tech, mf, intraday, intradayView, sellView
  };
}
