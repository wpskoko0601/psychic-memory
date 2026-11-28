import { describe, expect, it } from 'vitest';
import {
  buildPicksCsv,
  engineJobStateMeta,
  enginePhaseLabel,
  pickMetricBadge,
  pickReasonsOf,
  type BackendPickRow
} from './pickDisplay';

describe('pickDisplay', () => {
  it('formats ensemble and authority badges without throwing when predictedReturn is absent', () => {
    const ens: BackendPickRow = {
      rank: 1,
      code: '600519',
      name: '贵州茅台',
      close: 1520,
      predictedReturn: 4.125,
      reasons: ['动量延续']
    };
    expect(pickMetricBadge(ens, 'ensemble')).toEqual({
      text: '预 +4.13%',
      title: '10日超额收益预测'
    });

    const auth: BackendPickRow = {
      rank: 1,
      code: '000001',
      name: '平安银行',
      close: 11.2,
      score: 88.4,
      tradable: false,
      untradableReason: '一字涨停',
      reason: '放量突破'
    };
    expect(pickMetricBadge(auth, 'authority')).toEqual({
      text: '评分 88.4',
      title: '权威引擎综合评分'
    });
    expect(pickReasonsOf(auth)).toEqual(['放量突破', '暂不可交易：一字涨停']);
  });

  it('builds CSV safely for both ensemble and authority modes with escaping', () => {
    const authRows: BackendPickRow[] = [
      {
        rank: 1,
        code: '000001',
        name: '平安"测试"',
        close: 11.2,
        score: 88.4,
        signalType: 'breakout',
        tradable: true,
        reason: '放量,突破'
      }
    ];
    const csv = buildPicksCsv(authRows, 'authority');
    expect(csv.startsWith('\ufeff排名,代码,名称,评分,信号类型,收盘价,可交易,说明')).toBe(true);
    expect(csv).toContain('1,000001,"平安""测试""",88.40,breakout,11.2,是,"放量,突破"');
  });

  it('maps engine states and phases consistently', () => {
    expect(engineJobStateMeta('ok')).toEqual({ label: '已跑', tone: 'ok' });
    expect(engineJobStateMeta('n/a')).toEqual({ label: '未适用', tone: 'mute' });
    expect(engineJobStateMeta('absent')).toEqual({ label: '缺席', tone: 'bad' });
    expect(enginePhaseLabel('closed')).toBe('已收盘');
  });
});
