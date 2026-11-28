/* 历史荐股记录「按天合并」判据（2026-10-26）
 *
 * 为什么要有这个文件：
 *   用户报「历史荐股记录多次重复」。根因是分组粒度 —— 记录按**批次**存，一天可以有多个批次
 *   （点两次重新推荐 / 定时任务跑完又手动补跑），按批次分组就会同一日期重复 N 组、同票重复 N 行。
 *   改成按自然日合并之后，"同一天多批并成一组、同票只留最新一次"这条规则只写在实现里，
 *   以后谁改回去都不会报错，只会重新长出重复行。⇒ 把规则变成机器判据。
 *
 * 口径（与实现一致）：
 *   ① 分组单位是天，不是批次；
 *   ② 同一天多批合并，batches 记真实批次数（界面只在 title 里体现）；
 *   ③ 同一只票当天出现多次 → 留**批次时间最新**那次的字段；
 *   ④ 全部批次都空 items 的一天 → empty=true（冰点未出票，仍要留痕）；
 *   ⑤ 窗口外的旧记录不进来；结果按时间倒序。
 */
import { describe, expect, it } from 'vitest';
import { buildHistoryDays, type HistItem, type HistLog } from './RecHistory';

/** 固定"今天"：2026-10-26 15:00 (+08:00)，避免跑测试的机器时区影响日期归属 */
const NOW = Date.parse('2026-10-26T15:00:00+08:00');

function ts(day: string, hhmm = '10:00'): number {
  return Date.parse(`2026-${day}T${hhmm}:00+08:00`);
}

function item(code: string, name: string, tag = ''): HistItem {
  return { code, name, price: 10, tag };
}

function log(id: string, time: number, items: HistItem[]): HistLog {
  return { id, time, items };
}

describe('buildHistoryDays · 按自然日合并', () => {
  it('同一天 3 批 → 1 组，batches 记 3', () => {
    const logs = [
      log('a', ts('10-20', '09:40'), [item('600519', '贵州茅台')]),
      log('b', ts('10-20', '10:30'), [item('000001', '平安银行')]),
      log('c', ts('10-20', '14:10'), [item('300750', '宁德时代')])
    ];
    const days = buildHistoryDays(logs, new Map(), NOW);
    expect(days).toHaveLength(1); // ← 之前这里是 3（同一日期重复三组）
    expect(days[0].day).toBe('2026-10-20');
    expect(days[0].batches).toBe(3);
    /* 组内顺序 = 批次由新到旧（当天最后一次跑的那批排前面，它才是"当天最终的名单"），
       老批次里独有的票接在后面。不是按代码/名称排序。 */
    expect(days[0].rows.map((r) => r.code)).toEqual(['300750', '000001', '600519']);
    expect(days[0].empty).toBe(false);
  });

  it('同票同一天出现多次 → 只留最新批次那次（tag 作指纹）', () => {
    const logs = [
      log('old', ts('10-21', '09:40'), [item('600519', '贵州茅台', '旧标签')]),
      log('new', ts('10-21', '13:30'), [item('600519', '贵州茅台', '新标签')])
    ];
    const days = buildHistoryDays(logs, new Map(), NOW);
    expect(days).toHaveLength(1);
    expect(days[0].rows).toHaveLength(1);
    expect(days[0].rows[0].tag).toBe('新标签');
    expect(days[0].time).toBe(ts('10-21', '13:30')); // 组时间取当天最后一次
  });

  it('冰点批次与有票批次同日 → 不算冰点', () => {
    const logs = [
      log('empty', ts('10-22', '09:30'), []),
      log('has', ts('10-22', '11:00'), [item('600519', '贵州茅台')])
    ];
    const days = buildHistoryDays(logs, new Map(), NOW);
    expect(days).toHaveLength(1);
    expect(days[0].empty).toBe(false);
    expect(days[0].rows).toHaveLength(1);
  });

  it('一整天都没出票 → empty=true，仍留一组', () => {
    const days = buildHistoryDays([log('e', ts('10-23'), [])], new Map(), NOW);
    expect(days).toHaveLength(1);
    expect(days[0].empty).toBe(true);
    expect(days[0].rows).toHaveLength(0);
  });

  it('窗口外（30 天前）不进来，单日仍倒序在前', () => {
    const logs = [
      log('old', ts('08-01'), [item('600519', '贵州茅台')]), // 远超 30 天
      log('d1', ts('10-24'), [item('000001', '平安银行')]),
      log('d2', ts('10-25'), [item('300750', '宁德时代')])
    ];
    const days = buildHistoryDays(logs, new Map(), NOW, 30);
    expect(days.map((d) => d.day)).toEqual(['2026-10-25', '2026-10-24']);
  });
});
