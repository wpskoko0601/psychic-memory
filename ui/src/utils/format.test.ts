import { describe, expect, it } from 'vitest';
import { fmtDateTime, fmtHm, fmtMdHm, fmtSmart, fmtYmd, isSameDay } from './format';

describe('format.ts Beijing time (UTC+8) unification', () => {
  it('formats UTC midnight crossings using fixed UTC+8 regardless of machine timezone', () => {
    // 2026-11-27T16:05:09Z === 2026-11-28 00:05:09 CST (Beijing)
    const d = new Date('2026-11-27T16:05:09.000Z');
    expect(fmtYmd(d)).toBe('2026年11月28日');
    expect(fmtHm(d)).toBe('00:05');
    expect(fmtMdHm(d)).toBe('11-28 00:05');
    expect(fmtDateTime(d)).toBe('2026年11月28日 00:05');
  });

  it('compares calendar days in UTC+8 in isSameDay and fmtSmart', () => {
    const bjJustBeforeMidnight = new Date('2026-11-27T15:59:00.000Z'); // 23:59 BJT on Nov 27
    const bjJustAfterMidnight = new Date('2026-11-27T16:01:00.000Z');  // 00:01 BJT on Nov 28
    const bjNoonNov28 = new Date('2026-11-28T04:00:00.000Z');          // 12:00 BJT on Nov 28

    expect(isSameDay(bjJustBeforeMidnight, bjJustAfterMidnight)).toBe(false);
    expect(isSameDay(bjJustAfterMidnight, bjNoonNov28)).toBe(true);
    expect(fmtSmart(bjJustAfterMidnight, bjNoonNov28)).toBe('00:01');
    expect(fmtSmart(bjJustBeforeMidnight, bjNoonNov28)).toBe('11月27日 23:59');
  });

  it('returns placeholder for null, undefined, or invalid dates', () => {
    expect(fmtYmd(null)).toBe('--');
    expect(fmtHm(undefined)).toBe('--');
    expect(fmtMdHm(new Date('invalid'))).toBe('--');
    expect(fmtDateTime(new Date('invalid'))).toBe('--');
    expect(fmtSmart(new Date('invalid'))).toBe('--');
    expect(isSameDay(new Date('invalid'), new Date())).toBe(false);
  });
});
