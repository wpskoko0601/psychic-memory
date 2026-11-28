/**
 * 参数登记簿告警条（2026-10-06，移植自 JEVBRAIN 的 guard_params 机制）。
 *
 * 只在 `guardParams()` 判定"有参数被改动"时出现；一切正常时渲染 null（不留噪声）。
 *
 * 【为什么放在最顶部、而不是塞进某个页面里】
 * 参数被改动影响的是**全站每一个数字**（判定门槛、持有窗口、成本、涨跌停档位…），
 * 只在一处提示等于没提示。而且这条告警的第一读者其实是**我自己**：
 * 只要参数与登记簿不一致，用户在任何一页都能一眼看见"这里的数字不能信了"。
 */

import { guardParams } from '../../lib/paramLock';

export function ParamGuard() {
  const g = guardParams();
  if (g.clean) return null;
  return (
    <div className="param-guard" role="alert">
      <b>⚠ 参数登记簿核对不通过</b>
      <span className="param-guard-text">{g.text}</span>
      <span className="param-guard-hint">
        改参数必须<strong>同时</strong>改 <code>src/lib/paramLock.ts</code> 的登记簿 —— 这一步是故意留的，
        目的是让"有人在动判定标准"这件事留下痕迹，而不是悄悄换掉一个数字。
      </span>
    </div>
  );
}
