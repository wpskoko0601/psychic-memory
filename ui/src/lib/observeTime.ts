/**
 * observeTime.ts —— 「这份判断是哪一刻的」唯一真源（卡122）
 *
 * 【甲方原话】「数字不动谁知道是哪天的产物，一打开今天只能开几只，那都是啥时候的事情了，
 *   不应该是每天的显示嘛」。结论条（TodayVerdict）只给了档位/预算/只数三个数，
 *   **没有一个字说明这批数是哪一刻的** —— 那它和一张三天前截图没有区别。
 *
 * 【为什么不直接显示刷新时刻】
 *   行情仓库的 `updatedAt` 每 10 秒（盘中）/ 60 秒（其余）成功拉一次就更一次，它只是
 *   「最后一次成功拉取」，**不是这批价格所属的交易日**。收盘后 16:00 刷新成功，
 *   updatedAt = 16:00，但价格仍是当日收盘价 —— 直接显示 16:00，会让人以为盘还在跳。
 *   所以归属日必须按「交易日历 + 时段」推，不能拿刷新时刻冒充。
 *
 * 【日期显示规则（与 utils/format.ts 的 fmtSmart / staleDateBadge 同一口径）】
 *   同一天 ⇒ 不显示年月日（铁律：可见年月日只允许顶栏 #clock 一处），只给时分；
 *   跨天   ⇒ 必须显示月日（否则看不出是隔夜的数）。
 *   两处口径必须一致 —— 指数卡「数据日期」徽标走 staleDateBadge，这里走同一套判断。
 *
 * 【为什么放 lib 而不是组件里】
 *   TodayVerdict 的红线是「一个数都不算」。时段判断属于口径，落在组件里就是第二份副本，
 *   迟早出现「条上说今日、指数卡说 10月22日」的同屏打架。
 */
import { fmtDateTime, fmtHm, isSameDay } from '../utils/format';
import { beijingParts, isTradingDay } from '../utils/tradingCalendar';

export type ObservePhase =
  /** 今天、正在交易时段 → 这批价是活的 */
  | 'live'
  /** 今天、已收盘（或午休）→ 这批价是今天收盘/当下的定数 */
  | 'closed-today'
  /** 不是今天 → 拿的是上一交易日的收盘价 */
  | 'closed-prev'
  /** 一次都没成功拉到 */
  | 'unknown';

export interface ObservedAt {
  phase: ObservePhase;
  /** 屏面上那几个字：`今日 10:27` / `今收` / `10月22日 收盘` / `数据未到` */
  text: string;
  /** 悬停完整说明（手机看不到 title，所以屏面文字本身必须能自洽） */
  title: string;
}

/** 9:30-11:30 / 13:00-15:00（含边界，与行情轮询节奏同一口径，固定北京时间 UTC+8） */
function inSession(now: Date): boolean {
  const { hour, minute } = beijingParts(now);
  const t = hour * 60 + minute;
  return (t >= 9 * 60 + 30 && t <= 11 * 60 + 30) || (t >= 13 * 60 && t <= 15 * 60);
}

/** 从 d 往前（不含 d 当天）找最近一个交易日 */
function prevTradingDay(d: Date): Date {
  let ts = d.getTime();
  for (let i = 0; i < 30; i++) {
    ts -= 86400 * 1000;
    const p = new Date(ts);
    if (isTradingDay(p)) return p;
  }
  return new Date(ts);
}

function md(d: Date): string {
  const { month, date } = beijingParts(d);
  return `${month}月${date}日`;
}

/**
 * 结论条的「观测时刻」标注。
 *
 * @param refreshedAt 行情最后一次成功刷新的时刻（`useMarket().updatedAt`）
 * @param now 注入用（测试传固定时刻，页面不传 = 当前时钟）
 */
export function observedAtLabel(refreshedAt: Date | null, now: Date = new Date()): ObservedAt {
  if (!refreshedAt) {
    return {
      phase: 'unknown',
      text: '数据未到',
      title: '行情一次都没拉成功 —— 上面的档位/预算不会显示，因为样本不足不判档',
    };
  }

  const trading = isTradingDay(now);

  /* ① 今天 + 交易时段：这批价就是此刻的活数（前提：刷新时刻也在今天，否则是隔夜缓存） */
  if (trading && inSession(now)) {
    if (isSameDay(refreshedAt, now)) {
      return {
        phase: 'live',
        text: `今日 ${fmtHm(refreshedAt)}`,
        title: `实时行情：${fmtDateTime(refreshedAt)} 拉取 · 盘中每 10 秒刷新一次`,
      };
    }
    /* 盘中却拿着不是今天的数据 —— 这是异常，必须显式说，不许装作实时 */
    return {
      phase: 'closed-prev',
      text: `${md(refreshedAt)} ${fmtHm(refreshedAt)}`,
      title: `⚠ 现在是交易时段，但行情最后一次成功拉取在 ${md(refreshedAt)}，不是今天 —— 数字可能不是最新的`,
    };
  }

  /* ② 今天、已收盘（15:00 之后，北京时间）：价格是今天收盘 */
  const { hour, minute } = beijingParts(now);
  if (trading && hour * 60 + minute > 15 * 60) {
    return {
      phase: 'closed-today',
      text: '今收',
      title: `今日收盘价 · 界面最后一次刷新 ${fmtHm(refreshedAt)}（收盘后价格不再变，刷新只是复核）`,
    };
  }

  /* ③ 盘前（今天还没开盘）/ 非交易日：拿到的一定是上一交易日收盘 */
  const prev = prevTradingDay(now);
  return {
    phase: 'closed-prev',
    text: `${md(prev)} 收盘`,
    title: `非交易时段：价格属于上一交易日 ${md(prev)} 的收盘价 · 界面最后一次刷新 ${fmtHm(refreshedAt)}`,
  };
}

/**
 * 情绪合并行右端的时刻标（2026-10-24 甲方拍板口径）：
 *   开市（盘中且数据是今天的）→「实时」；其余 →「休市 · 基于 10-23 收盘」。
 * 基准日与 observedAtLabel 同一套判断（不另立口径）：
 *   今收（收盘后当天）→ 今天；隔夜 → 上一个交易日。
 */
export function observeTag(refreshedAt: Date | null, now: Date = new Date()): { text: string; title: string } {
  const obs = observedAtLabel(refreshedAt, now);
  /* 基准日：今收 → 今天；其余（盘前/周末/隔夜）→ 上一交易日。
     ⚠️ 不能拿 refreshedAt 当基准 —— 它是「最后一次成功刷新」的时刻（周六刷新成功也是周六），
     价格所属的交易日必须按日历推（observedAtLabel ③ 支同口径）。 */
  if (obs.phase === 'live') return { text: '实时', title: '盘中实时行情，每 10 秒刷新' };
  if (obs.phase === 'closed-today') return { text: `休市 · 基于 ${md(now)} 收盘`, title: obs.title };
  if (obs.phase === 'closed-prev') {
    const d = prevTradingDay(now);
    return { text: `休市 · 基于 ${md(d)} 收盘`, title: obs.title };
  }
  return { text: obs.text, title: obs.title };
}
