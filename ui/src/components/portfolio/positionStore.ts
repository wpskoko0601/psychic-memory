/* 持仓页本地存储与草稿模型 —— 自 PositionPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import type { Position } from '../../lib/portfolio';
import { DEFAULT_RISK_RULES, type RiskRules } from '../../lib/risk';
import { capitalBase } from '../../lib/humanize';

export const POS_KEY = 'ss_positions';
export const RULES_KEY = 'ss_risk_rules';

export const yuan = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString('zh-CN') : '');
/** 带正负号的金额（A 股口径：涨=红、跌=绿，见 styles.css 的 .up/.down） */
export const yuanSigned = (n: number) =>
  Number.isFinite(n) ? (n >= 0 ? '+' : '') + Math.round(n).toLocaleString('zh-CN') : '';
export const pct = (n: number) => (Number.isFinite(n) ? (n >= 0 ? '+' : '') + n.toFixed(2) + '%' : '');

/** 涨跌配色（A 股口径：正=红 up、负=绿 down） */
export const tone = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : '');

/** 读持仓：坏数据一律丢弃单条（宁少一条，不要把乱码算进市值） */
export function loadPositions(): Position[] {
  try {
    const raw = localStorage.getItem(POS_KEY);
    if (!raw) return [];
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    const isPosition = (p: unknown): p is Position => {
      if (!p || typeof p !== 'object') return false;
      const o = p as Record<string, unknown>;
      return (
        typeof o.code === 'string' &&
        /^\d{6}$/.test(o.code) &&
        Number.isFinite(o.cost as number) &&
        (o.cost as number) > 0 &&
        Number.isFinite(o.shares as number) &&
        (o.shares as number) > 0
      );
    };
    return v.filter(isPosition);
  } catch {
    return [];
  }
}
/** 防腰斩判据（纯函数，进 vitest）：新只数不到旧只数一半、且旧只数 ≥ 5 只 ⇒ 判为异常写入。
 *  口径移植自 `paperAccount.saveSnapshot` 的「2026-10-27 事故防护」：
 *  事故原型是上游数据异常把列表写成空/极少，「62 笔 → 0 笔」被原样写回、记录一起消失。
 *  【为什么不是"变少就拒"】持仓会因"卖一只删一只"合法变少（recLogStore 的严口径会误伤正常删除）；
 *  【为什么阈值是 5】少于 5 只的小组合法清仓很常见，不拦；≥ 5 只被一步砍到不足一半才拦。 */
export function isWipeWrite(prevCount: number, nextCount: number): boolean {
  return prevCount >= 5 && nextCount < prevCount / 2;
}

export function savePositions(list: Position[]) {
  try {
    if (!Array.isArray(list)) return;
    /* 防腰斩护栏（2026-10-28）：与 paperAccount.saveSnapshot 同款。
     * 只拦"一步从 ≥5 只砍到不足一半"；正常逐只删除（5→4→…→0）不受影响 ——
     * 跨过 5 之后 prevCount<5，判据自动失效。确需整批清空走 clearPositions()（显式、绕过护栏）。 */
    const raw = localStorage.getItem(POS_KEY);
    if (raw) {
      let prevCount = 0;
      try {
        const prev = JSON.parse(raw);
        if (Array.isArray(prev)) prevCount = prev.length;
      } catch {
        prevCount = 0; // 旧值损坏：放行，让新值覆盖坏数据
      }
      if (isWipeWrite(prevCount, list.length)) {
        try {
          console.warn(
            '[positionStore] 拒绝腰斩写入：现有 ' + prevCount + ' 只 → 新 ' + list.length +
              ' 只（疑似数据异常，原持仓保留；确需清空请用「清空持仓」）'
          );
        } catch {
          /* 静默 */
        }
        return;
      }
    }
    localStorage.setItem(POS_KEY, JSON.stringify(list));
  } catch {
    /* 隐私模式静默 */
  }
}

/** 显式清空持仓（「清空持仓」按钮用；绕过防腰斩护栏 —— 用户意图明确，不是数据异常）。只删自己的 key。 */
export function clearPositions() {
  try {
    localStorage.removeItem(POS_KEY);
  } catch {
    /* 隐私模式静默 */
  }
}
/** 读风控规则（总资金用于算"占总资金%"；本页不重新定义规则，只借用） */
export function loadCapital(): number {
  try {
    const raw = localStorage.getItem(RULES_KEY);
    if (!raw) return DEFAULT_RISK_RULES.capital;
    const v = JSON.parse(raw) as Partial<RiskRules>;
    return typeof v.capital === 'number' && Number.isFinite(v.capital) && v.capital > 0
      ? v.capital
      : DEFAULT_RISK_RULES.capital;
  } catch {
    return DEFAULT_RISK_RULES.capital;
  }
}

/** 录入/编辑一张持仓的表单状态（字符串存，便于输入中间态） */
export interface Draft {
  id: string | null; // null = 新增
  code: string;
  name: string;
  cost: string;
  shares: string;
  stopLoss: string;
  note: string;
}

export const EMPTY_DRAFT: Draft = { id: null, code: '', name: '', cost: '', shares: '', stopLoss: '', note: '' };

/** 从荐股页交接来的名单里，取一只填进表单（省得用户手敲代码） */
export function draftFromPick(p: { code: string; name: string; price: number; stopLoss: number }): Draft {
  return {
    id: null,
    code: p.code,
    name: p.name,
    cost: String(p.price > 0 ? p.price : ''),
    shares: '100',
    stopLoss: String(p.stopLoss > 0 ? p.stopLoss : ''),
    note: ''
  };
}

