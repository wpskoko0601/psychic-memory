// 全市场选股池的「准入判据」—— 唯一用途：说清「这只票**为什么不在池里**」
//
// 【为什么要有这个文件】（2026-10-13）
//   自选股是**用户自己加的票**。他加了中国平安、加了贵州茅台，自选盘点里
//   却只显示一句「未匹配到行情，未纳入盘点」—— 用户看到的是"工具坏了"，
//   实际是这几只票在**数据入口第一道门**就被挡掉了（金融/高价），
//   `market.stocks` 里根本没有它们。
//   ⇒ 「能不能被**选出来**」和「能不能被**看见**」是两件事：
//     第一道门管前者（选股池准入，不改），盘点要知道后者（为什么看不见，要说得出来）。
//
// ⚠️ **本文件不新增任何规则** —— 判据一律复用既有函数（唯一真源）：
//   · `utils/flags.ts`  ：isRiskWarnName / isResourceIndustry / isHighPrice
//     ⚠️ `isLeverageIndustry`（金融/地产）**自 2026-10-13 起不再列在这里** ——
//        甲方当天决定放行金融地产，门里已无此条，本文件同步摘除
//        （留着 = 把在池的票说成不在池，正是"两页打架"）。
//   · `data/api.ts`     ：isRemovedBoardCode
//   换规则只改那些函数，这里只负责把「规则 → 人话短名」对上号。
//   对应关系必须与这两处成对：
//     ① `api.ts:fetchMarketList` 的 `ALL_STOCKS.filter(...)`（代码/名称/行业段）
//     ② `store.tsx:applyEntryGate` 的 `isHighPrice`（价段，因为读代码表时还没有报价）
//   ⚠️ 漏掉任何一条，会出现「盘点说它在池里、引擎却不选它」——正是两页打架的温床。
import { isRemovedBoardCode } from '../data/api';
import { isHighPrice, isResourceIndustry, isRiskWarnName } from '../utils/flags';

interface PoolRule {
  /** 人话短名（UI 直接显示，不另起文案） */
  label: string;
  hit: (code: string, name: string, industry: string, price: number) => boolean;
}

const RULES: PoolRule[] = [
  { label: 'ST/退市', hit: (code, name) => isRiskWarnName(name) },
  { label: '科创板/北交所', hit: (code) => isRemovedBoardCode(code) },
  { label: '资源类', hit: (_c, _n, ind) => isResourceIndustry(ind) },
  /* ⚠️⚠️ **此前的「金融/地产」一条已摘除** —— 2026-10-13 甲方：「把金融地产放进来吧」
   *   ⇒ 金融/地产已从第一道门放行，它们**在池里**。
   *   ⇒ 这条必须**同刻摘掉**：留着会让盘点把一只银行标成「不在选股池（金融/地产）」，
   *     而引擎其实是选得到它的 —— **那正是"两页打架"的形态**。
   *   ⚠️ 判据函数 `isLeverageIndustry` 仍在 `flags.ts` 保留（摘线不删判据），
   *     只是本文件不再引用它。要收回这条政策，改 `api.ts` 的门 + 这里同时加回。 */
  /* ⚠️ 价段判据与上面三条**不在同一处执行**（价要报价才有）——见文件头 ②。
   *   这里一并判，是为了回答用户"为什么它不在池里"，不是把门提前。 */
  { label: '股价≥200元', hit: (_c, _n, _i, price) => isHighPrice(price) }
];

/**
 * 代码 / 名称 / 行业 / 价 → 进不了全市场选股池的原因（人话短名）。
 * **空数组 = 在池内**；有值 = 命中哪几条就列出哪几条（可能多条同时命中）。
 */
export function poolDropReasons(code: string, name: string, industry: string, price: number): string[] {
  const out: string[] = [];
  for (const r of RULES) if (r.hit(code, name, industry, price)) out.push(r.label);
  return out;
}

/** 是否在全市场选股池内（= 一条都没命中）。与 `poolDropReasons` 同源，不另写一套。 */
export function inTradePool(code: string, name: string, industry: string, price: number): boolean {
  return poolDropReasons(code, name, industry, price).length === 0;
}
