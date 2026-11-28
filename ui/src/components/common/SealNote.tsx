// 「明日可能买不到」前瞻提示 —— 荐股卡片与个股详情页共用（两页必须同一个词，audit B 口径）。
//
// 【为什么要有它 · 2026-10-01 手册对照清单】
// 回测/对账口径早就有「次日一字板买不到，不计入胜率」（recSettle.ts 'missed' 档），
// 但界面上没有任何事前提示 —— 用户看着荐股卡片上的买入价，遇到一字板根本买不进，
// 系统只会在事后的成绩单里悄悄记一笔「买不到」。把已认定的口径提前说出来。
//
// 【定位】只报事实，不给行动结论（不说"别买"也不给价）：
//   判定 = isSealedAtLimitUp（flags.ts 唯一真源）：当前价钉死在涨停价上。
//   盘中封板时出现、炸板后自动消失 —— 它描述的是"现在"，不是预测。

import type { StockRow } from '../../types';
import { isSealedAtLimitUp } from '../../utils/flags';

export function SealNote({ s, price }: { s: StockRow; price: number }) {
  if (!isSealedAtLimitUp(s.code, s.prevClose, price)) return null;
  return (
    <div className="seal-note">
      <span className="seal-badge">明日可能买不到</span>
      <span className="seal-desc">
        今日已封涨停：若明日开盘仍封死一字板，实际买不进（按对账口径这笔记「买不到」，不计入胜率）
      </span>
    </div>
  );
}
