/**
 * 名单互通 store（2026-12-02 甲方「多窗盯盘要跟 AI 荐股和集成荐股相通」）
 *
 * 【为什么单独一个 store】AI 荐股的结果已经在 `data/pickStore.ts` 里广播（荐股页现算），
 *   多窗盯盘直接读那份即可；但**集成荐股**（EnsembleTab 从 `/api/pick/ensemble` 拉的
 *   后端批次）结果是组件内部 state，别的页面看不到 —— 多窗盯盘只能看到「引擎名单 / 自选股 / 手输」。
 *   ⇒ 这里把集成荐股跑出来的代码表也广播出来，多窗盯盘切到「集成荐股」来源时直接跟它走。
 *
 * 口径：只传**代码 + 运行时刻 + 模式名**，不带价格分（价格由盯盘页自己的实时行情渲染），
 *   避免两个页面各存一份可能过期的价格。
 */
import { useSyncExternalStore } from 'react';

export type PickListSnapshot = { codes: string[]; ranAt: number | null; label: string };

const EMPTY: PickListSnapshot = { codes: [], ranAt: null, label: '' };
let snap: PickListSnapshot = EMPTY;
const subs = new Set<() => void>();

export function publishEnsemblePicks(codes: string[], ranAt: number | null, label: string): void {
  const same = codes.length === snap.codes.length && codes.every((c, i) => c === snap.codes[i]);
  if (same && ranAt === snap.ranAt && label === snap.label) return;
  snap = { codes, ranAt, label };
  for (const s of subs) s();
}

export function useEnsemblePicks(): PickListSnapshot {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
    () => snap
  );
}
