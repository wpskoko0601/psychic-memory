import { describe, it, expect } from 'vitest';
import {
  beijingParts,
  isMarketHoliday,
  isTradingDay,
  mergeTradingHolidays,
  ymdLocal
} from './tradingCalendar';

describe('tradingCalendar (UTC+8 Beijing Time)', () => {
  it('computes Beijing date across UTC midnight boundary', () => {
    // 2026-05-01T16:30:00Z = 北京时间 2026-05-02 00:30（周六）
    const d = new Date('2026-05-01T16:30:00.000Z');
    const p = beijingParts(d);
    expect(p.ymd).toBe('2026-05-02');
    expect(p.hour).toBe(0);
    expect(p.minute).toBe(30);
    expect(p.day).toBe(6); // 周六
    expect(ymdLocal(d)).toBe('2026-05-02');
    expect(isTradingDay(d)).toBe(false);
  });

  it('recognizes early morning Beijing weekday when UTC is previous day', () => {
    // 2026-05-05T17:00:00Z = 北京时间 2026-05-06 01:00（周三，非假期）
    const d = new Date('2026-05-05T17:00:00.000Z');
    expect(ymdLocal(d)).toBe('2026-05-06');
    expect(isMarketHoliday(d)).toBe(false);
    expect(isTradingDay(d)).toBe(true);
  });

  it('treats builtin 2026 workday holidays as non-trading days', () => {
    // 2026-10-01 北京 10:00（国庆假期周四）
    const d = new Date('2026-10-01T02:00:00.000Z');
    expect(isMarketHoliday(d)).toBe(true);
    expect(isTradingDay(d)).toBe(false);
  });

  it('merges synced holidays dynamically', () => {
    const future = new Date('2027-01-01T02:00:00.000Z'); // 2027-01-01 周五
    expect(isTradingDay(future)).toBe(true);
    const added = mergeTradingHolidays(['2027-01-01', 'invalid-date']);
    expect(added).toBe(1);
    expect(isMarketHoliday(future)).toBe(true);
    expect(isTradingDay(future)).toBe(false);
  });
});
