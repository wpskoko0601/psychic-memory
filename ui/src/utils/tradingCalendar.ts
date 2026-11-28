/**
 * A 股交易日历：只回答一个问题 —— 「今天是不是法定节假日休市」。
 *
 * 口径：统一按北京时间（UTC+8，无夏令时）计算日期与星期，
 * 避免浏览器/容器所在时区非东八区时出现跨日或开休市误判。
 * 同时支持从后端 `/api/calendar` 同步 `trade_calendar_holidays.csv`，
 * 以交易所节假日表作为唯一动态来源，本地内置 2026 表作离线兜底。
 */

const BASE_WORKDAY_HOLIDAYS = [
  '2026-01-01', '2026-01-02',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23',
  '2026-04-06',
  '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19',
  '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07'
] as const;

const WORKDAY_HOLIDAYS = new Set<string>(BASE_WORKDAY_HOLIDAYS);

/** 内置兜底表覆盖到的最后一年 */
export const HOLIDAY_TABLE_MAX_YEAR = 2026;

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

export interface BeijingDateParts {
  year: number;
  month: number;
  date: number;
  /** 0=周日 .. 6=周六 */
  day: number;
  hour: number;
  minute: number;
  second: number;
  ymd: string;
}

/** 将任意 Date 转换为北京时间（UTC+8）各字段，不依赖运行环境本地时区 */
export function beijingParts(d: Date = new Date()): BeijingDateParts {
  const bj = new Date(d.getTime() + BEIJING_OFFSET_MS);
  const year = bj.getUTCFullYear();
  const month = bj.getUTCMonth() + 1;
  const date = bj.getUTCDate();
  const day = bj.getUTCDay();
  const hour = bj.getUTCHours();
  const minute = bj.getUTCMinutes();
  const second = bj.getUTCSeconds();
  const ymd = `${year}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
  return { year, month, date, day, hour, minute, second, ymd };
}

/** 合并外部节假日表（YYYY-MM-DD 数组），返回新增条数 */
export function mergeTradingHolidays(holidays: readonly string[]): number {
  let added = 0;
  for (const h of holidays) {
    const s = String(h || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) && !WORKDAY_HOLIDAYS.has(s)) {
      WORKDAY_HOLIDAYS.add(s);
      added++;
    }
  }
  return added;
}

let calendarSyncPromise: Promise<void> | null = null;

/** 从同源 `/api/calendar` 同步最新节假日清单（Node 无全局 fetch 时静默跳过） */
export function syncTradingCalendar(): Promise<void> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return Promise.resolve();
  }
  if (calendarSyncPromise) return calendarSyncPromise;
  calendarSyncPromise = (async () => {
    try {
      const resp = await fetch('/api/calendar');
      if (!resp.ok) return;
      const data = (await resp.json()) as { ok?: boolean; holidays?: unknown };
      if (data?.ok && Array.isArray(data.holidays)) {
        mergeTradingHolidays(data.holidays.map((x) => String(x)));
      }
    } catch {
      /* 离线或代理未就绪时沿用内置兜底表 */
    }
  })();
  return calendarSyncPromise;
}

/** 交易日期 → 'YYYY-MM-DD'（固定按北京时间 UTC+8，不受浏览器/服务器本地时区影响） */
export function ymdLocal(d: Date = new Date()): string {
  return beijingParts(d).ymd;
}

/** 是否法定节假日休市（不含周末） */
export function isMarketHoliday(d: Date): boolean {
  return WORKDAY_HOLIDAYS.has(ymdLocal(d));
}

/**
 * 今天是不是交易日（北京时间工作日且非法定节假日）。只回答「今天开不开市」，不看几点钟。
 */
export function isTradingDay(d: Date): boolean {
  const { day } = beijingParts(d);
  if (day === 0 || day === 6) return false;
  return !isMarketHoliday(d);
}
