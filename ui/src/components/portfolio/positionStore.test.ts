/* 持仓防腰斩判据 `isWipeWrite`（2026-10-28）
 *
 * 为什么要有这个文件：
 *   2026-10-27 出过一起事故 —— 上游数据异常把列表写成空/极少，「62 笔 → 0 笔」被原样写回，
 *   记录一起消失（见 paperAccount.saveSnapshot 的同款防护注释）。持仓 `savePositions`
 *   当时没有护栏，是最该守却没守的一份。这次把判据抽成纯函数落成机器判据，
 *   以后谁改口径/改阈值，这里会红。
 *
 * 口径（与 positionStore.savePositions 一致，移植自 saveSnapshot）：
 *   ① 旧 ≥ 5 只、新 < 旧/2 ⇒ 拦（一步腰斩，疑似异常写入）；
 *   ② 旧 < 5 只 ⇒ 一律放行（小组合法清仓很常见，不拦）；
 *   ③ 不减/增长 ⇒ 放行。
 * 边界动机：持仓会因"卖一只删一只"合法变少，所以不能用 recLogStore 那种"变少就拒"的严口径。
 */
import { describe, expect, it } from 'vitest';
import { isWipeWrite } from './positionStore';

describe('isWipeWrite · 持仓防腰斩判据', () => {
  it('≥5 只一步砍到不足一半 → 拦（疑似异常写入）', () => {
    expect(isWipeWrite(10, 4)).toBe(true);
    expect(isWipeWrite(5, 2)).toBe(true);
    expect(isWipeWrite(6, 2)).toBe(true);
    expect(isWipeWrite(5, 0)).toBe(true); // 5→0 一步清空也拦
  });

  it('正常逐只删除的第一步（5→4）放行', () => {
    expect(isWipeWrite(5, 4)).toBe(false);
  });

  it('少于 5 只的小组合法清仓放行（不拦正常清仓）', () => {
    expect(isWipeWrite(4, 0)).toBe(false);
    expect(isWipeWrite(3, 0)).toBe(false);
    expect(isWipeWrite(1, 0)).toBe(false);
  });

  it('持平或增长一律放行', () => {
    expect(isWipeWrite(5, 5)).toBe(false);
    expect(isWipeWrite(5, 6)).toBe(false);
    expect(isWipeWrite(0, 3)).toBe(false); // 从空/坏数据起步
  });

  it('临界点：恰好一半不算腰斩（6→3 放行，6→2 拦）', () => {
    expect(isWipeWrite(6, 3)).toBe(false);
    expect(isWipeWrite(6, 2)).toBe(true);
  });
});
