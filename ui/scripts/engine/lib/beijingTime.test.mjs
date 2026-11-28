import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beijingYmd,
  beijingHhmm,
  beijingSecOfDay,
  beijingWeekday,
  beijingYear,
  beijingAt,
  beijingStamp,
  parseBeijingClock
} from './beijingTime.mjs';

test('beijingTime converts UTC instant around midnight boundary cleanly to UTC+8', () => {
  // 2026-10-20 01:26:05Z = Beijing 2026-10-20 09:26:05 (while America/Los_Angeles is 2026-10-19 18:26:05)
  const d = new Date('2026-10-20T01:26:05Z');
  assert.equal(beijingYmd(d), '2026-10-20');
  assert.equal(beijingHhmm(d), '09:26');
  assert.equal(beijingSecOfDay(d), 9 * 3600 + 26 * 60 + 5);
  assert.equal(beijingWeekday(d), 2); // Tuesday in Beijing
  assert.equal(beijingYear(d), 2026);
  assert.equal(beijingStamp(d), '2026-10-20 09:26:05');

  // Late UTC evening: 2026-10-20 17:30:00Z = Beijing 2026-10-21 01:30:00
  const late = new Date('2026-10-20T17:30:00Z');
  assert.equal(beijingYmd(late), '2026-10-21');
  assert.equal(beijingHhmm(late), '01:30');
  assert.equal(beijingWeekday(late), 3); // Wednesday in Beijing
});

test('beijingAt constructs exact UTC+8 instant regardless of host timezone', () => {
  const day = new Date('2026-10-20T01:26:05Z'); // Beijing 2026-10-20
  const due = beijingAt(day, '09:26');
  assert.equal(due.toISOString(), '2026-10-20T01:26:00.000Z');

  const close = beijingAt(day, '15:45');
  assert.equal(close.toISOString(), '2026-10-20T07:45:00.000Z');
});

test('parseBeijingClock assumes +08:00 when offset omitted and preserves explicit offset', () => {
  assert.equal(parseBeijingClock('2026-10-20T08:00').toISOString(), '2026-10-20T00:00:00.000Z');
  assert.equal(parseBeijingClock('2026-10-20T08:00:00+08:00').toISOString(), '2026-10-20T00:00:00.000Z');
  assert.equal(parseBeijingClock('2026-10-20T08:00:00Z').toISOString(), '2026-10-20T08:00:00.000Z');
});
