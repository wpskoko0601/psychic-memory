import { describe, it, expect } from 'vitest';
import { parseSinaMoneyFlowText } from './api';

describe('parseSinaMoneyFlowText', () => {
  it('parses plain JSON array response', () => {
    const rows = parseSinaMoneyFlowText('[{"opendate":"2026-11-27","trade":"12.34","netamount":"100000"}]');
    expect(rows).toHaveLength(1);
    expect(rows[0].opendate).toBe('2026-11-27');
    expect(rows[0].netamount).toBe('100000');
  });

  it('strips legacy JSONP callback wrapper safely without eval', () => {
    const rows = parseSinaMoneyFlowText('var cb123=([{"opendate":"2026-11-26","netamount":"-500"}]);');
    expect(rows).toHaveLength(1);
    expect(rows[0].opendate).toBe('2026-11-26');
  });

  it('returns empty array on malformed or empty text', () => {
    expect(parseSinaMoneyFlowText('')).toEqual([]);
    expect(parseSinaMoneyFlowText('not json')).toEqual([]);
    expect(parseSinaMoneyFlowText('{"a":1}')).toEqual([]);
  });
});
