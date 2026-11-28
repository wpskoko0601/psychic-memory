/* 未建仓块「按 (信号日, 代码) 归并」判据（2026-10-26）
 *
 * 为什么要有这个文件：
 *   用户报「未建仓也是多出重复」。根因与历史荐股记录那次完全相同 —— 台账的
 *   `id = logId + ':' + code` 按**批次**记，一天跑两批（手动重跑 / 定时任务跑完又补跑）
 *   就会生成两笔「信号日 + 代码」相同、id 不同的记录，表里同一只票就出现两行。
 *   归并规则只写在实现里的话，以后谁改回去都不会报错，只会重新长出重复行。
 *   ⇒ 把规则变成机器判据。
 *
 * 口径（与实现一致）：
 *   ① 分组单位是「信号日」，不是批次；
 *   ② 同日同票出现多次 → 留**批次更晚**的那条（最后一批才是当天最终的名单与预算结果）；
 *   ③ 被归并掉的条数记在 dupes 里（界面只在提示里体现）；
 *   ④ 不同信号日的同一只票**不**归并 —— 那是两次独立信号，本来就该两行；
 *   ⑤ 结果按信号日倒序（最近的在最上面）。
 */
import { describe, expect, it } from 'vitest';
import { buildOthersDays } from './paperAccountParts';
import type { PaperTrade } from '../../lib/paperAccount';

/** 构造一笔未建仓记录。只填本块用到的字段，其余用断言不到的默认值顶上。 */
function trade(
  recDay: string,
  code: string,
  name: string,
  state: string,
  logId: string,
  why = '按纪律未开仓：预算不足'
): PaperTrade {
  return {
    id: logId + ':' + code,
    logId,
    code,
    name,
    tag: '',
    recDay,
    refPrice: 10,
    rules: {} as never,
    state: state as never,
    why,
    buyDate: null,
    buyPrice: null,
    shares: 0,
    amount: 0,
    riskAmount: 0,
    stopPct: 0.08,
    stopLine: NaN,
    stopAtr: NaN,
    plan: null,
    legs: [],
    sharesLeft: 0,
    markDate: null,
    markPrice: null,
    netPct: NaN,
    profit: 0,
    exitText: why,
    exitHint: '',
    exitHintHit: false
  } as unknown as PaperTrade;
}

/** 批次时间：与 useRecommendRun 的 `r<毫秒>-xxxx` 同形，便于测「取更晚批次」 */
function batch(day: string, hhmm: string): string {
  return 'r' + Date.parse(`2026-${day}T${hhmm}:00+08:00`) + '-abcd';
}

describe('buildOthersDays · 同信号日同票归并', () => {
  it('同一天两批出同一只票 → 一行，dupes 记 1', () => {
    const days = buildOthersDays([
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', batch('10-20', '09:40')),
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', batch('10-20', '14:10'))
    ]);
    expect(days).toHaveLength(1);
    expect(days[0].rows).toHaveLength(1); // ← 归并前这里是 2（同一只票两行）
    expect(days[0].dupes).toBe(1);
  });

  it('同一天 3 批 → dupes 记 2，只留一行', () => {
    const days = buildOthersDays([
      trade('2026-10-20', '600519', '贵州茅台', 'nodata', batch('10-20', '09:40')),
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', batch('10-20', '11:00')),
      trade('2026-10-20', '600519', '贵州茅台', 'missed', batch('10-20', '14:10'))
    ]);
    expect(days[0].rows).toHaveLength(1);
    expect(days[0].dupes).toBe(2);
    /* 留的是**最后一批**的结果：最后一批才反映当天最终的名单与预算分配 */
    expect(days[0].rows[0].state).toBe('missed');
  });

  it('同一天不同票不归并（那是当天的完整名单）', () => {
    const days = buildOthersDays([
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', batch('10-20', '09:40')),
      trade('2026-10-20', '000001', '平安银行', 'missed', batch('10-20', '09:40')),
      trade('2026-10-20', '300750', '宁德时代', 'nodata', batch('10-20', '09:40'))
    ]);
    expect(days[0].rows.map((r) => r.code)).toEqual(['600519', '000001', '300750']);
    expect(days[0].dupes).toBe(0);
  });

  it('不同信号日的同一只票**不**归并（两次独立信号，本来就该两行）', () => {
    const days = buildOthersDays([
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', batch('10-20', '09:40')),
      trade('2026-10-21', '600519', '贵州茅台', 'skipped', batch('10-21', '09:40'))
    ]);
    expect(days).toHaveLength(2);
    expect(days.every((d) => d.rows.length === 1)).toBe(true);
  });

  it('结果按信号日倒序（最近的在最上面）', () => {
    const days = buildOthersDays([
      trade('2026-10-18', 'A', '甲', 'skipped', batch('10-18', '09:40')),
      trade('2026-10-22', 'B', '乙', 'skipped', batch('10-22', '09:40')),
      trade('2026-10-20', 'C', '丙', 'skipped', batch('10-20', '09:40'))
    ]);
    expect(days.map((d) => d.day)).toEqual(['2026-10-22', '2026-10-20', '2026-10-18']);
  });

  it('logId 解析不出批次时间时，退化为「入参靠后者更新」', () => {
    const days = buildOthersDays([
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', 'unknown-id-1', '前一批'),
      trade('2026-10-20', '600519', '贵州茅台', 'skipped', 'unknown-id-2', '后一批')
    ]);
    expect(days[0].rows).toHaveLength(1);
    expect(days[0].rows[0].why).toBe('后一批');
  });
});
