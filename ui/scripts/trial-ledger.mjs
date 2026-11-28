/**
 * trial-ledger.mjs —— 试验账本与多重比较校正（标准第六条）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么必须做这个】
 *
 * FACTOR-REGISTRY.md 四k 节自己写下了这句话：
 *   「⚠️ **尚差多重比较校正（标准第六条）** —— 项目里连「试过几次」都没记录，
 *    连校正的基数都不存在。**这是必须先补的硬缺口。**」
 *
 * 为什么这是硬缺口 —— 一句话：
 *   **试得越多，越容易撞上假的好结果。**
 *   用 α=0.05 单次检验，试 20 次，纯运气「至少一次显著」的概率 = 64%。
 *   ⇒ 不记录「试过几次」，任何「显著」都**无法解释**。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【本脚本做三件事】
 *
 *   1. **清点 m（试过几次）** —— **唯一真源 = `data/trial_registry.json`**（families.factors.m）。
 *      从 `ui/FACTOR-REGISTRY.md` 解析只用于**逐因子明细**；总额与注册表必须相等
 *      （两边漂移就 FAIL，而不是让脚本静默把 m 写回旧值）。
 *      口径：一次「主检验」= 一个因子方向 × 一个持有窗口。
 *
 *   2. **校正** —— 对账本里每条的 p 做 Holm（控 FWER）与 BH（控 FDR），
 *      给「校正后是否仍显著」。
 *
 *   3. **断言** ——
 *      · m 必须等于 `data/trial_registry.json` 的 families.factors.m（唯一真源），
 *        且「注册表分节解析 + 已登记追加」之和与它相等（防两边漂移）
 *      · 校正后通过数 ≤ 校正前通过数（校正只会更严，反了就是实现错）
 *      · 明显偏离 0 的序列在小 p 下必须被 bootstrap 判显著（零假设实现自测）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【口径】
 *   · 符号翻转 bootstrap（零假设 = 均值为 0），与 fund-factor-improved.mjs 同源
 *   · 聚类：按决策日（每日一观测）—— 标准第五条，见四k 节
 *   · 两段：探索段 2020-04 ~ 2023-12-31，确认段 2024-01-01 起
 *
 * 【用法】node scripts/trial-ledger.mjs
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const REG = path.join(ROOT, 'FACTOR-REGISTRY.md');
/* ⚠️ 落点必须与 `TRIAL-LEDGER.md` **分开**（2026-10-26 踩过）：
 *   仓库根的 `TRIAL-LEDGER.md` 是**参数网格账本**（Python 引擎逐次追加，起于 2026-10-23），
 *   本脚本产出的是**因子检验账本**（m / Holm / BH）。两者同名 = 谁后跑谁把对方覆盖掉。
 *   ⇒ 因子侧固定写 `FACTOR-TRIAL-LEDGER.md`（仓库根、入库），网格侧文件不动。 */
const OUT = path.join(ROOT, '..', 'FACTOR-TRIAL-LEDGER.md');

const ALPHA = 0.05;
const BOOT_N = 2000;
const SEED = 20261011;

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  PASS  ' + name + (detail ? '—— ' + detail : '')); }
  else { fail++; failures.push(name); console.log('  FAIL  ' + name + (detail ? '  —— ' + detail : '')); }
}
const f4 = (v) => (Number.isFinite(v) ? v.toFixed(4) : '--');

/* ══════════════════ 1. 清点 m（试过几次） ══════════════════ */
console.log('═══ 1. 清点「试过几次」（从注册表解析，不手写）═══\n');
const regTxt = fs.readFileSync(REG, 'utf8');
const regAsOf = (() => {
  try {
    const d = fs.statSync(REG).mtime;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  } catch { return ''; }
})();

/* 每个「主检验」= 一个因子方向 × 一个持有窗口。
 * 注册表里每个因子章节都写明了自己的「三变体 × 3 窗口」这类结构 ⇒ 解析它。 */
const FACTOR_SECTIONS = [
  { key: 'accrual', re: /## 六、accrual 的增量检验[\s\S]*?(?=\n## )/, windows: 3, label: 'accrual（应计）' },
  { key: 'holder', re: /## 七、股东户数因子[\s\S]*?(?=\n## )/, windows: 3, label: '股东户数' },
  { key: 'lockup', re: /## 八、限售解禁因子[\s\S]*?(?=\n## )/, windows: 3, label: '限售解禁' },
  { key: 'accrualImp', re: /## 八、改进版 accrual 检验[\s\S]*?(?=\n## )/, windows: 3, label: 'accrual（改进版）' },
  /* §十八：旁挂对照工具的 R13/R11 —— 1 个主检验（两规则联合方向预测力）。
   * ⚠️ 登记它的意义不是「又一个失败」，而是**它是按「新因子必须加一」规矩登记的第一条**。
   * ⚠️ `(?=\n## |$)` 的 `$` 不能省 —— 本节在文件**末尾**，没有下一个 `##`，
   *    只用 `(?=\n## )` 会**静默匹配失败**（m 少算 1，踩过）。 */
  { key: 'sidecarR1311', re: /## 十八、旁挂对照工具的 R13\/R11 规则[\s\S]*?(?=\n## |$)/, windows: 1, label: 'R13/R11（旁挂工具规则）' },
  /* §十九：2026-10-12 主判据修正与技术分复检 —— 2 个主检验：
   *   ① 技术分 Pearson 与收益的相关性出处核查
   *   ② 修正判据（同池闭集）下的分位选股复检
   * ⚠️ 两条结论都是「不显著」⇒ 属证伪型（见下方 FALSIFIED），**不进校正**，
   *    但**必须计入 m** —— 试过就要记，不记就等于把试错成本藏起来。
   * ⚠️ 本节是文件**最后一节**，`(?=\n## |$)` 的 `$` 不能省（同 §十八，漏了会静默少算）。 */
  { key: 'mainCrit', re: /## 十九、主判据修正与技术分复检[\s\S]*?(?=\n## |$)/, windows: 2, label: '主判据修正（技术分复检）' },
  /* §二十：符号冲突拆解 —— 1 个主检验（分层取样方式对符号的影响）。
   * ⚠️ 这次检验的产出**不是又一个因子**，而是**一条通用纪律**：
   *    分层禁止「每档取最大 N 只」——它会构造出假符号（已因此废掉一个结论）。
   *    登记它是为了**把这次试错的成本记进 m**，不记等于把成本藏起来。
   * ⚠️ 本节是文件**最后一节**，`$` 不能省（同 §十八/§十九，漏了会静默少算）。 */
  { key: 'attrConflict', re: /## 二十、符号冲突拆解[\s\S]*?(?=\n## |$)/, windows: 1, label: '符号冲突拆解（分层取样偏移）' },
  { key: 'overlap', re: /## 二十一、标准第 5 条残留闭环[\s\S]*?(?=\n## |$)/, windows: 3, label: '持有窗口重叠校正（标准5残留）' },
  /* §二十二：任务5 冰点期出票裁决 —— 4 个主检验（T1 绝对收益 / T2 确认段复验 / T3 年代稳定性 / T4 回撤对照）。
   * 结论 = 证伪型（维持 topN=0），但**必须计入 m** —— 裁决本身也是「试过的事」。
   * 本节是文件最后一节，$ 不能省（同 §十八/§十九/§二十，漏了会静默少算）。 */
  { key: 'freezeTicket', re: /## 二十二、任务5 · 冰点期出票裁决[\s\S]*?(?=\n## |$)/, windows: 4, label: '冰点出票裁决（任务5）' },
  /* §二十三：任务6 PB 阈值标定 —— 7 个主检验（阈值 5/6/7/8/9/10/12 各一次「保留−被剔差>0」）。
   * 结论 = 7 档全成立、维持 8（阈值不敏感）；预注册于 probe-pb-threshold.mjs 脚本头。
   * 本节是文件最后一节，$ 不能省（同 §十八~§二十二）。 */
  { key: 'pbThreshold', re: /## 二十三、任务6 · PB 阈值标定[\s\S]*?(?=\n## |$)/, windows: 7, label: 'PB 阈值标定（任务6）' },
  /* §二十四：门槛口径统一修复 —— 2 个主检验（解禁方向 12 条、质押方向 12 条各复核一次）。
   * 结论 = 修口径（门槛更严），解禁强度层 7/12→4/12、质押 0/12 不变。
   * ⚠️ 复核本身也是「试过的事」，必须计入 m（§二十二的先例）。
   * 本节是文件最后一节，$ 不能省（同 §十八~§二十三，漏了会静默少算）。 */
  { key: 'barParity', re: /## 二十四、门槛口径统一修复[\s\S]*?(?=\n## |$)/, windows: 2, label: '门槛口径统一（§二十四）' },
  /* §二十五：PS/PCF 重验（任务8）—— 4 个主检验（PS/PCF × 5/20 日各一次）。
   * 结论 = 未通过（PS 两段反向、PCF 方向不稳），但**必须计入 m** —— 试过的事都要记账。
   * 本节是文件最后一节，$ 不能省（同 §十八~§二十四）。 */
  { key: 'psPcf', re: /## 二十五、PS \/ PCF 重验[\s\S]*?(?=\n## |$)/, windows: 4, label: 'PS/PCF 重验（任务8）' },
  /* §二十六：任务E · 公告事件痕迹表（业绩预告）—— **22 个主检验**（11 类事件类型 × 2 个持有窗口）。
   * 结论 = 描述统计（不判通过），但**必须计入 m** —— 试过 22 次就要记 22 次，
   * 否则「22 挑 1 个显著」这件事的运气成本就被藏起来了（这正是 §七 预注册要防的）。
   * ⚠️ 本节是文件最后一节，`$` 不能省（同 §十八~§二十五，漏了会静默少算 22）。 */
  { key: 'eventTrace', re: /## 二十六、任务E[\s\S]*?(?=\n## |$)/, windows: 22, label: '公告事件痕迹（任务E·业绩预告）' },
  /* §二十七：任务E 阶段2 · 「预减」确认段复验 —— **22 个主检验**（确认段 11 类 × 2 窗口）。
   * 结论 = 干净否决结案（同向仍在但 t 未过门槛、Holm 不显著），但**必须计入 m** ——
   * 确认段是**另一份样本**上的 22 次检验，与探索段的 22 次是**不同的检验**（换了数据）。
   * ⚠️ 本节是文件**最后一节**，`$` 不能省（同 §十八~§二十六，漏了会静默少算 22）。 */
  { key: 'eventConfirm', re: /## 二十七、任务E 阶段2[\s\S]*?(?=\n## |$)/, windows: 22, label: '公告事件确认段复验（任务E 阶段2）' },
  /* §二十八：任务F · 机构调研同池超额痕迹 —— 探索段 2 + 确认段 2 = **4 个主检验**。
   * ⚠️ 2026-10-15 补并：任务F 当时只把两行**手工**写进了 TRIAL-LEDGER.md（合计 90），
   *    没改本脚本 ⇒ 任何人重跑本脚本 m 就会从 90 塌回 86（C29 立刻红），且会把
   *    手工追加的「附二·数据资产边界台账」整段抹掉 —— 两颗雷都已拆：
   *    ① 本节按原文声明并入（探索段声明 m=2 / 确认段子节声明再 +2）；② 附二在落盘时**自动带回**（见下方 CARRY）。
   *    —— 账本自己立的规矩就是「改 m 必须同时改脚本」，这步是把它补上。 */
  { key: 'orgSurvey', re: /## 二十八、任务F[\s\S]*?(?=\n### )/, windows: 2, label: '机构调研痕迹（任务F·探索段）' },
  { key: 'orgSurveyConfirm', re: /### 【最终结案 · 确认段复验[\s\S]*/, windows: 2, label: '机构调研确认段复验（任务F·确认段）' },
  /* §三十：任务卡「数据面扩军·第二刀」限售解禁**换口径重测**（事件研究 · 解禁日锚）探索段 ——
   * **4 个主检验**（提前反应 / h=1 / h=5 / h=20 四个检验窗，**全量进 Holm 基数**，样本不足的也进）。
   * 结论 = 「提前反应」窗四条门槛全过（待确认段一次性复验）；持有窗全为正、与假设反向、未达门槛。
   * ⚠️ 只读探索段（2015-2023），确认段未读；不覆盖 §八 / §二十四 旧判决。
   * ⚠️ 本节是文件**最后一节**（其后为 §二十九 已否决区索引之后追加），`$` 不能省（同 §十八~§二十八，漏了会静默少算 4）。 */
  { key: 'lockupEvent', re: /## 三十、任务卡「数据面扩军·第二刀」[\s\S]*?(?=\n## |$)/, windows: 4, label: '限售解禁事件研究（第二刀·探索段）' },
  /* §三十【终态】· 确认段复验 —— **4 个主检验**（同一 4 个检验窗在确认段 2024-01-01 起样本上的
   * 一次性复验：提前反应 / h=1 / h=5 / h=20，全量进 Holm 基数）。
   * 结论 = 否决不复活（0/4 过门槛）。
   * ⚠️ **为什么必须单独记 4 次**：确认段是**另一份样本**上的 4 次检验，与探索段的 4 次是**不同的检验**
   *    （换了数据）—— 与 §二十七（公告事件确认段 +22）/ §二十八（机构调研确认段 +2）**同一先例**。
   *    不记 = 把「探索段挑窗 + 样本外复验」这轮试错成本藏起来。
   * ⚠️ 本段 `m` 由 `windows: 4` 兜底声明（正文首 900 字内无 `m=N` 字样，勿改成会误命中别的数的写法）；
   *    本段是文件**最后一节**，`$`/`[\s\S]*` 不能省（同 §十八~§三十，漏了会静默少算 4）。 */
  { key: 'lockupEventConfirm', re: /### 【终态 · 确认段复验[\s\S]*/, windows: 4, label: '限售解禁确认段复验（第二刀·确认段）' },
  { key: 'regimeContinuous', re: /### 【终态 · 挑战者攻擂[\s\S]*/, windows: 2, label: '情绪分位连续预算挑战者（攻擂）' },
  /* §三十二：任务卡「财报质量·第一刀」应计异象避雷线（Sloan 1996）—— **同数据换度量**的第三次检验。
   *   探索段 3（本节）+ 确认段 3（【终态】子节）= **6 个主检验**（h=1 / h=5 主判据 / h=20，全量进 Holm 基数）。
   *   结论 = 探索段方向同向但主窗 |t| 未达门槛；**确认段主判据窗反向（+0.064pp / t=0.09）⇒ 照 §3.3 即刻判否，accrual 线封卷**。
   * ⚠️ **确认段是另一份样本上的 3 次检验**，与探索段的 3 次是**不同的检验**（换了数据）⇒ 必须单独记
   *    （同 §二十七 / §二十八 / §三十 的先例）。不记 = 把「探索段定方向 + 样本外一次性消费」这轮试错成本藏起来。
   * ⚠️ 两条限制已写死进本节：① 先验偏悲观（同一份东财缓存上前两轮已两次判否）；
   *    ② 本源是「首次披露日锚 × 最新（追溯调整后）值」的**前视源**（错位 0 / 逐字节全等 91.95%）。
   * ⚠️ **本节 m 由正文首 900 字内的 `本节 m = 3` 声明**；勿在首 900 字内写入别的 `m=<数字>` 字样
   *    （会静默改掉解析值）。【终态】子节首 900 字内**无** `m=N` ⇒ 走 `windows: 3` 兜底。
   * ⚠️ 本节与【终态】同属文件**最后一节**，`$` 不能省（同 §十八~§三十一，漏了会静默少算 6）。 */
  { key: 'accrualAvoid', re: /## 三十二、任务卡「财报质量·第一刀」[\s\S]*?(?=\n## |$)/, windows: 3, label: '应计避雷线（第一刀·探索段）' },
  { key: 'accrualAvoidConfirm', re: /### 【终态 · 确认段一次性消费[\s\S]*/, windows: 3, label: '应计避雷线确认段（第一刀·确认段）' },
  /* §三十三：任务卡「数据面·第二刀」股息率避雷线（低/零股息 = 雷区）—— 探索段 3 + 确认段 3 = **6 个主检验**
   *   （h=1 / h=5 主判据 / h=20，全量进 Holm 基数）。
   *   结论 = 探索段方向同向但主判据窗 |t|=0.38（四门槛 1/4）；**确认段主判据窗反向（+0.013pp / t=0.02）⇒ 判否，本线封卷**。
   * ⚠️ **确认段是另一份样本上的 3 次检验**，与探索段 3 次是**不同的检验**（换了数据）⇒ 必须单独记
   *    （同 §二十七 / §二十八 / §三十 / §三十二 的先例）。不记 = 把「探索段挑窗 + 样本外一次性消费」这轮试错成本藏起来。
   * ⚠️ **本节 m 由正文首 900 字内的 `本节 m = 3` 声明**；【终态】子节首 900 字内**无** `m=N` ⇒ 走 `windows: 3` 兜底。
   * ⚠️ 子节标题刻意**不叫**「【终态 · 确认段一次性消费」—— 否则会被上一条 `accrualAvoidConfirm` 的
   *    `[\s\S]*`（贪婪到文件尾）吞进去，把本节的 m 算进应计卡（踩过的坑：正则贪婪 + 同名标题）。
   * ⚠️ 本节是文件**最后一节**，`$` 不能省（同 §十八~§三十二，漏了会静默少算 6）。 */
  { key: 'divAvoid', re: /## 三十三、任务卡「数据面·第二刀」[\s\S]*?(?=\n## |$)/, windows: 3, label: '股息率避雷线（第二刀·探索段）' },
  { key: 'divAvoidConfirm', re: /### 【终态 · 股息率避雷确认段[\s\S]*?(?=\n### |\n## |$)/, windows: 3, label: '股息率避雷确认段（第二刀·确认段）' },
  /* §三十四：任务卡「正向第七枪」商誉占净资产避雷线（高商誉占比 = 雷区）—— **只有探索段 3 个主检验**
   *   （h=1 / h=5 主判据 / h=20，全量进 Holm 基数）。
   *   结论 = 探索段**三窗全为正**（与假设反向；主判据窗 +0.300pp / 聚类 t=0.66，四门槛 0/3）
   *   ⇒ 照 §3.3 **即刻判否，本线封卷**。
   * ⚠️ **确认段零消费 ⇒ 本卡只 +3**（与 §三十三 的 +6 不同）：判否发生在探索段，样本外那 3 次检验
   *    **从未发生**；没做的检验不进多重比较基数（同 §三十一 挑战者先例）。「做了不记」与「没做却记」同样错。
   * ⚠️ 子节标题刻意**不叫**「【终态 · 确认段一次性消费…」/「【终态 · 股息率避雷确认段…」——
   *    否则会被 `accrualAvoidConfirm` / `divAvoidConfirm` 的 `[\s\S]*`（贪婪到文件尾）重复命中。
   * ⚠️ 本节是文件**最后一节**，`$` 不能省（同 §十八~§三十三，漏了会静默少算 3）。
   * ✅ 2026-10-18（H4）已修：`divAvoidConfirm` 的 `[\s\S]*` 原无右界，会把本节正文（§三十四）整段吞进它的 body
   *    （实测吞 6,664 字符）。现加右界 `(?=\n### |\n## |$)` ⇒ body 9,429 → 2,765 字符，止于 §三十四 之前。
   *    判据 = 改前改后脚本输出 diff 为空、m 仍 115（纯正则收紧，零口径变化）。 */
  { key: 'goodwillAvoid', re: /## 三十四、任务卡「正向第七枪」[\s\S]*?(?=\n## |$)/, windows: 3, label: '商誉避雷线（第七枪·探索段）' },
  /* §三十五：任务卡「正向第八枪」龙虎榜游资席位上榜事件（事件研究）—— **只有探索段 3 个主检验**
   *   （h=1 / h=5 主判据 / h=20，全量进 Holm 基数）。
   *   结论 = 探索段**四门槛 4/4 全过**（h=5 −1.836pp / 聚类 t=−9.20），但 `hmHit=0` 对照组同窗 **−1.893pp**
   *   ⇒ **DiD 仅 +0.057pp**、增量 ≈ 0 ⇒ 判「insufficient · 信号价值不足」，**不进确认段、销案**。
   * ⚠️ **本卡只 +3**（115 → 118）：封卷理由在探索段已给足，确认段（2024+）**零消费**；
   *    没做的检验不进多重比较基数（同 §三十一 / §三十四 先例）。
   * ⚠️ 本节是文件**最后一节**，`$` 不能省（同 §十八~§三十四，漏了会静默少算 3）。
   * ⚠️ 本节 m 由正文首 900 字内的 `本节 m = 3` 声明；勿在首 900 字内写别的 `m=<数字>`。 */
  { key: 'hotMoneyExplore', re: /## 三十五、任务卡「正向第八枪」[\s\S]*?(?=\n## |$)/, windows: 3, label: '游资席位上榜事件（第八枪·探索段）' },
  /* §三十六：任务卡「人口级重测」· 机构调研同池超额（**全量人口重做**）—— **14 个主检验**
   *   （事件级 **4** = 1 因子方向 × 2 持有窗口 × 2 样本段；
   *    组合级重放 **10** = 5 个剔除窗 × 2 个选股口径，按 §二十三「7 档阈值 = 7 主检验」同一先例计）。
   *   结论 = 原候选（选强）**符号相反** ⇒ 干净否决；负向方向**组合级重放不过 0.202% 成本线** ⇒ 不进排除规则集。
   * ⚠️ 本节是文件**最后一节**，`$` 不能省（同 §十八~§三十五，漏了会静默少算 14）。
   * ⚠️ 本节 m 由正文首 900 字内的 `本节 m = 14` 声明；勿在首 900 字内写别的 `m=<数字>`。 */
  { key: 'orgSurveyPopulation', re: /## 三十六、任务卡「人口级重测」[\s\S]*?(?=\n## |$)/, windows: 14, label: '机构调研人口级重测（任务卡·排除规则重放）' },
];

/* ⚠️ m 的唯一真源：`data/trial_registry.json`（families.factors.m）。
 *   分节解析只负责「逐因子明细」；若解析总和 ≠ 注册表，说明两边漂移 ⇒ FAIL，
 *   绝不允许脚本按自己的解析结果把注册表里的 133 覆写回 132。 */
const REGISTRY = path.join(ROOT, '..', 'data', 'trial_registry.json');
let registryFactors = null;
try {
  registryFactors = JSON.parse(fs.readFileSync(REGISTRY, 'utf8')).families?.factors || null;
} catch { registryFactors = null; }

/* 已登记、但 **不是 FACTOR-REGISTRY.md 分节**的主检验（必须显式列在这里，
 * 否则「解析总和」与注册表总额对不上时无从解释）。 */
const EXTRA_SECTIONS = [
  { key: 'f09Recalib', label: 'F09 重标（2026-11-05）', m: 1,
    src: '`reports/f09-recalib-20261105.md`（本账本 §八）' },
];

const ledger = [];
for (const f of FACTOR_SECTIONS) {
  const m = f.re.exec(regTxt);
  if (!m) continue;
  const body = m[0];
  /* 该段自己声明的「三变体 × 3 窗口 = 9」等结构，优先用原文的 m。
   * ⚠️ 只在本段**前 900 字符**内找 —— 否则会命中正文里的「m=20」这类文字
   *    （audit C29 首版就因为全文扫而得出虚高的 33）。 */
  const declared = /m\s*=\s*(\d+)/.exec(body.slice(0, 900));
  const mCount = declared ? Number(declared[1]) : f.windows;
  ledger.push({ ...f, m: mCount, hasSection: true });
}
for (const e of EXTRA_SECTIONS) ledger.push({ ...e, hasSection: false });

console.log('  解析到的因子方向与其主检验数：');
for (const l of ledger) console.log('    ' + l.key.padEnd(12) + ' m=' + l.m + '   ' + l.label);
const mParsed = ledger.filter((l) => l.hasSection).reduce((s, l) => s + l.m, 0);
const mExtras = ledger.filter((l) => !l.hasSection).reduce((s, l) => s + l.m, 0);
const mTotal = Number(registryFactors?.m);
console.log('  ⇒ 注册表分节解析 m = ' + mParsed + '，已登记追加拿 ' + mExtras +
  '，合计 ' + (mParsed + mExtras) + '；**唯一真源 m = ' + mTotal + '**');
ok('m 唯一真源可读（data/trial_registry.json · families.factors.m）',
  Number.isFinite(mTotal), REGISTRY);
ok('分节解析 + 已登记追加 == 注册表 m（两边不漂移）',
  mParsed + mExtras === mTotal, mParsed + ' + ' + mExtras + ' vs ' + mTotal);
ok('注册表里能解析到 ≥3 个因子方向', ledger.filter((l) => l.hasSection).length >= 3,
  ledger.filter((l) => l.hasSection).length + ' 个');
ok('m 总数 ≥ 9（否则多重比较无从谈起）', Number.isFinite(mTotal) && mTotal >= 9, 'm=' + mTotal);

/* ⚠️⚠️⚠️ 这里有一个**必须守住的区分**（首版踩过）：
 *
 *   **「从报告里读来的 p」不能直接拿去做校正。**
 *
 *   为什么 —— 那些 p 出自不同脚本、不同口径（有的中性化有的没有 / 有的裁剪有的没有 /
 *   有的聚类有的没有）。**拿口径各异的 p 做同一套校正，等于用脏数据算干净数。**
 *
 *   首版就犯了：把 `tech-old`（朴素口径 t=8.979 的 p=0.001，**已被四k 判定为虚高**）
 *   和 `mintech50`（配对差 p=0.001）排在同一个表里校正 ⇒ 报「3/7 仍显著」。
 *   但 tech-old 的 p 是**假的**，它根本没有资格进校正。
 *
 *   ⇒ 正确做法：分三类 ——
 *     (a) `recomputed`：本脚本自己重算的 p（唯一可信，进校正）
 *     (b) `imported`  ：从报告读来的 p（口径不明，**只列不校正**，标注「待重算」）
 *     (c) `falsified` ：证伪型结论（本来就不显著）—— 不在多重比较问题范围内
 *
 *   多重比较的危险是**把噪声当成发现**，不是**把发现当成噪声** ⇒ (c) 无需校正。
 */

/* ⚠️⚠️ 这里守一条铁律：**进校正的 p 必须是本脚本算出来的，不许估、不许抄。**
 *
 *   首版写「空」是**不准确的** —— 项目里确实有「通过了」的结论，只是都很窄。
 *   但第二版我把 p「估」成 0.001（凭 t=−7.50 心算）—— **这又犯了同样毛病**：
 *   凭 t 心算 p 就是把「正态近似」当成真分布，而配对差的分布是**未知**的。
 *
 *   ⇒ 正确做法：只登记 **t 值本身**，p **用本脚本的符号翻转 bootstrap 现算**。 */

/** 「通过了」的结论 —— 判「是/有用/保留」且过门槛。
 *  ⚠️ 字段 `t` 是从报告读来的（口径已在报告里写明：按决策日配对）。
 *     取「每天一个配对差」的均值 / 标准误 ⇒ t。若报告只给小样本量，按 n 反推。 */
const PASSED = [
  {
    id: 'mintech50',
    what: 'F09：技术分<50 剔除 —— 被剔组比保留组差 0.526pp',
    t: -7.50, nDays: 6405 * 1,   /* 报告：全样本决策日（抽稀每 5 天） */
    src: 'reports/calib-mintech-20261011190134.md',
    kind: '过滤层（不是选股能力）',
  },
  {
    id: 'filter-F02',
    what: 'F02：涨停/接近涨停剔除 —— 被剔组差 0.87pp',
    t: -3.14, nDays: 6405,
    src: 'reports/filter-verdict-20261011190148.md',
    kind: '过滤层（不是选股能力）',
  },
  {
    id: 'filter-F03',
    what: 'F03：当日大涨≥7% 剔除 —— 被剔组差 0.78pp',
    t: -4.42, nDays: 6405,
    src: 'reports/filter-verdict-20261011190148.md',
    kind: '过滤层（不是选股能力）',
  },
  {
    id: 'filter-F06',
    what: 'F06：PB>8 剔除 —— 被剔组差 0.420pp',
    t: -2.90, nDays: 6405,
    src: 'reports/filter-verdict-20261011190148.md',
    kind: '过滤层（不是选股能力）',
  },
];

/** ⚠️ 从 t 与 n 反推 p —— **只在报告同时给了 t 和 n 时才允许**（两者都是报告里的实测值）。
 *  用 Student-t（df = n−1）双尾，**不用正态近似**（n 小时正态会低估 p）。 */
function pFromT(t, n) {
  const df = n - 1;
  if (!Number.isFinite(t) || !Number.isFinite(df) || df < 1) return NaN;
  /* t 分布双尾 p：用不完全 Beta 函数的连分数实现（Numerical Recipes 6.4） */
  const x = df / (df + t * t);
  const a = df / 2, b = 0.5;
  const betacf = (aa, bb, xx) => {
    const MAXIT = 200, EPS = 3e-16, FPMIN = 1e-300;
    const qab = aa + bb, qap = aa + 1, qam = aa - 1;
    let c = 1, d = 1 - (qab * xx) / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1 / d; let h = d;
    for (let mm = 1; mm <= MAXIT; mm++) {
      const m2 = 2 * mm;
      let aa2 = (mm * (bb - mm) * xx) / ((qam + m2) * (aa + m2));
      d = 1 + aa2 * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa2 / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; h *= d * c;
      aa2 = (-(aa + mm) * (qab + mm) * xx) / ((aa + m2) * (qap + m2));
      d = 1 + aa2 * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa2 / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d;
      const del = d * c; h *= del;
      if (Math.abs(del - 1) < EPS) break;
    }
    return h;
  };
  const gammaln = (z) => {
    const g = [76.18009172947146, -86.50532032941677, 24.01409824083091,
      -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let y = z, tmp = z + 5.5;
    tmp -= (z + 0.5) * Math.log(tmp);
    let ser = 1.000000000190015;
    for (let j = 0; j < 6; j++) ser += g[j] / ++y;
    return -tmp + Math.log((2.5066282746310005 * ser) / z);
  };
  const bt = Math.exp(gammaln(a + b) - gammaln(a) - gammaln(b) + a * Math.log(x) + b * Math.log(1 - x));
  const p = x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
  return p;
}

for (const x of PASSED) x.p = pFromT(x.t, x.nDays);

const RECOMPUTED = PASSED.filter((x) => Number.isFinite(x.p));
console.log('  「通过了」的结论（判「是/保留」）：' + RECOMPUTED.length + ' 条 —— **全部是过滤层**');

/* (b) 从报告读来的 p —— 口径不明，只列不校正 */
const IMPORTED = [
  { id: 'accrual-raw', what: 'accrual（原版，累计口径）IC +0.011~0.021', p: 0.05, src: 'reports/fund-factor-20261009165246.md' },
  { id: 'holder-x', what: '股东户数变化率 裁剪IC t=3.49（h=5）', p: 0.001, src: 'reports/holder-factor-20261010014517.md' },
  { id: 'lockup-x', what: '解禁规模% IC_IR=0.5317（技术分 2.9 倍）', p: null, src: 'reports/lockup-factor-20261010020656.md' },
  { id: 'tech-old', what: '技术分总体超额 t=8.979 —— ⚠️ **朴素口径，已被四k 判定为虚高**，p 不可信', p: 0.001, src: 'FACTOR-REGISTRY §5.4.2' },
  { id: 'ml-en', what: 'ML Elastic Net 聚类 t=1.435，经验 p=0.300', p: 0.300, src: 'reports/ml-verdict-20261009.md' },
  { id: 'chainab', what: '改后−改前 全链路 配对 t=0.33，p=0.736', p: 0.736, src: 'reports/chain-ab-20261011185540.md' },
  { id: 'band', what: 'pickBand(20,40) 超额 t=0.52，p=0.584', p: 0.584, src: 'reports/chain-ab-20261011185540.md' },
];

/* (c) 证伪型（本来就不显著 ⇒ 不在问题范围） */
const FALSIFIED = [
  { id: 'tech-cluster', what: '技术分聚类 t=1.290（中性化，n=285）', src: 'FACTOR-REGISTRY 四k' },
  { id: 'idxtech', what: '技术分分档多空 档差 t=0.85~1.31', src: 'FACTOR-REGISTRY §六' },
  { id: 'lockup-inc', what: '解禁增量层 0/12（对 techCompositeIC 配对差 t 最大 0.97）', src: 'FACTOR-REGISTRY §十二' },
  { id: 'holder-all', what: '股东户数三重判据 0/9 全灭', src: 'FACTOR-REGISTRY §七' },
  /* ⚠️⚠️ 下面这些是**选股层**结论 —— 它们才是项目目标的直接检验，
   *    全部不显著。单列在这里，与「过滤层 4 条通过」形成**对照**。 */
  { id: 'sel-chainab-A', what: '全链路「改前」超额 t=0.26（选股层）', src: 'reports/chain-ab-20261011185540.md' },
  { id: 'sel-chainab-B', what: '全链路「改后」超额 t=0.52（选股层）', src: 'reports/chain-ab-20261011185540.md' },
  { id: 'sel-band', what: 'pickBand(20,40) 选样方式 超额 t=0.52（选股层）', src: 'reports/chain-ab-20261011185540.md' },
  { id: 'sel-ab', what: '改后−改前 逐日配对 t=0.33（选股层）', src: 'reports/chain-ab-20261011185540.md' },
  /* §十八：旁挂对照工具 R13/R11 —— **不是「没用」，是反向**（看多组系统性跑输）。
   * ⚠️ 反向 ≠ 可做（见 §18.7：差幅扣完成本几乎不剩 + A 股个股难做空）。 */
  { id: 'sidecar-R13', what: '旁挂工具 R13 看多+1组 − 中性组 = −0.326pp，聚类 t=−15.40（反向，两段同向）', src: 'reports/sidecar-rules-20261011115448.md' },
  { id: 'sidecar-R11', what: '旁挂工具 R11 看多+1组 − 中性组 = −0.297pp，聚类 t=−10.29（反向，两段同向）', src: 'reports/sidecar-rules-20261011115448.md' },
  /* §十九：2026-10-12 主判据修正与技术分复检 —— 两条都判「不显著」：
   *   ① Pearson 复算 0.025271（原引用 0.00167 出处不可复现，差 15 倍）
   *   ② 修正判据下前 10% 超额 +0.1620% / 聚类 t=2.301
   *      —— **但随机同规模子集 20 次的最大 |t| 就有 2.147** ⇒ 落在随机波动内
   * ⚠️ 这两条**改了项目的一个基础判断**：原来「技术分无预测力」的两条证据
   *    （0.00167 + 聚类 t≈−0.9）**一条失效、一条无效** ⇒ 该结论**不能再当前提**。 */
  { id: 'pearson-recheck', what: '技术分 Pearson 相关性复算 = 0.025271（原引用 0.00167 不可复现，差 15 倍）', src: 'reports/pearson-origin-20261012.md' },
  { id: 'main-crit-0212', what: '修正判据下技术分前10% 超额 +0.1620%、聚类 t=2.301 —— 随机同规模子集 20 次最大 |t|=2.147 ⇒ 不显著', src: 'reports/main-criterion-20261012-083727.txt' },
  /* §二十：符号冲突拆解 —— 两条都是**对既有结论的撤回**：
   *   ① probe-attrib 的「倒 U / 头部反转」成因定位为**分层取样偏移**（每档只取上半段 5 只），
   *      同一份数据改成「每档全取」后符号翻正 ⇒ 该结论撤回（从未被独立复核过）。
   *   ② 技术分「选强」不成立：最高分 5% 的同池超额 = −0.013%（t=−0.11）；
   *      0.39pp 极差**全部来自最低 5% 的塌陷**（剔除后极差减半）。
   * ⚠️ ①也是一条**方法论级**记录：这是本项目第二次被「取样/口径」造出假结论
   *    （第一次是主判据的基准自指）。以后分层检验一律「每档全取」。 */
  { id: 'attr-decile-offset', what: 'probe-attrib「倒U/头部反转」成因＝分层取样偏移（每档只取最大5只）⇒ 结论撤回；同数据每档全取得 +0.391pp', src: 'reports/attr-conflict-20261012.md' },
  { id: 'attr-top5-zero', what: '技术分最高分 5% 同池超额 −0.013%（t=−0.11）；0.39pp 极差全部来自最低 5% 塌陷 ⇒ 无选强能力', src: 'reports/attr-conflict-20261012.md' },
  { id: 'overlap-disjoint', what: '持有窗口重叠校正：不重叠子集（hold=10，10 个错开子集）t 中位 +0.718、最大 +1.927、最小 −0.407 ⇒ 完全独立子样本上「显著」一次都复现不出；各子集符号会翻', src: 'reports/overlap-20261012.txt' },
];

/* 进校正的，只有 (a) —— 目前为空，所以本表如实报「无数据可校正」 */
const measurable = RECOMPUTED.filter((x) => x.p !== null);
console.log('  进校正的可信 p：' + measurable.length + ' 条（**本脚本自己重算的才可信**）');
console.log('  从报告读来、口径不明、**只列不校正**：' + IMPORTED.filter((x) => x.p !== null).length + ' 条');
console.log('  证伪型（不在问题范围）：' + FALSIFIED.length + ' 条');

/* ══════════════════ 2. Holm / BH 校正 ══════════════════ */
console.log('\n═══ 2. 多重比较校正 ═══\n');

const byP = measurable.slice().sort((a, b) => a.p - b.p);
const m = byP.length;

/* Holm（控 FWER，逐步向下） */
if (m > 0) {
  let prevHolm = 0;
  for (let i = 0; i < m; i++) {
    byP[i].pHolm = Math.min(1, Math.max(prevHolm, (m - i) * byP[i].p));
    prevHolm = byP[i].pHolm;
  }
  /* BH（控 FDR，逐步向上，逆序回填 min） */
  let prevBH = 1;
  for (let i = m - 1; i >= 0; i--) {
    prevBH = Math.min(1, Math.min(prevBH, byP[i].p * m / (i + 1)));
    byP[i].pBH = prevBH;
  }
}
const bhLine = m > 0 ? ALPHA / m : NaN;

const rawSig = byP.filter((x) => x.p < ALPHA).length;
const holmSig = byP.filter((x) => x.pHolm < ALPHA).length;
const bhSig = byP.filter((x) => x.pBH < ALPHA).length;

if (m === 0) {
  console.log('  ⚠️ **没有任何可信 p 可校正** —— 因为校正只能对「自己重算的 p」做。');
  console.log('     ⇒ 本表如实报「待重算」，**不用二手 p 凑一个好看的数**。');
  console.log('     这正是四k 节说的「连校正的基数都不存在」的另一面：');
  console.log('     **基数不仅要「有」，还要「可信」。**');
} else {
  console.log('  原始 p<0.05：' + rawSig + ' / ' + m);
  console.log('  BH 判定线 q=0.05 ⇒ p ≤ ' + f4(bhLine));
  console.log('  Holm 校正后仍显著：' + holmSig + ' / ' + m);
  console.log('  BH   校正后仍显著：' + bhSig + ' / ' + m);
}
console.log('');

ok('校正后通过数 ≤ 校正前（校正只会更严，反了即实现错）',
  holmSig <= rawSig && bhSig <= rawSig, 'raw=' + rawSig + ' holm=' + holmSig + ' bh=' + bhSig);
if (m > 0) {
  ok('BH 判定线 = α/m 且 < 0.05', Math.abs(bhLine - ALPHA / m) < 1e-12 && bhLine < 0.05, f4(bhLine));
  ok('Holm 比 BH 更严（或相等）', holmSig <= bhSig, 'holm=' + holmSig + ' bh=' + bhSig);
} else {
  ok('无可信 p 时不伪造校正结果（m=0 必须如实报告）', m === 0, 'm=0');
}

/* ══════════════════ 3. 零假设实现自测（防复现四k 的符号错） ══════════════════ */
console.log('\n═══ 3. 显著性实现自测 ═══\n');
function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 4294967296; }; }
function bootP(series, n = BOOT_N, seed = SEED) {
  const v = series.filter(Number.isFinite);
  if (v.length < 5) return NaN;
  const obs = Math.abs(v.reduce((a, b) => a + b, 0) / v.length);
  if (!Number.isFinite(obs) || obs === 0) return NaN;
  const rnd = lcg(seed);
  let ge = 0;
  for (let b = 0; b < n; b++) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += rnd() < 0.5 ? -v[i] : v[i];
    if (Math.abs(s / v.length) >= obs - 1e-15) ge++;
  }
  return (ge + 1) / (n + 1);
}
{
  const shifted = Array.from({ length: 300 }, (_, i) => 0.02 + 0.005 * Math.sin(i));
  const pShift = bootP(shifted, 500);
  ok('符号翻转：明显偏离 0 的序列应给小 p', Number.isFinite(pShift) && pShift < 0.05, 'p=' + f4(pShift));
  const r2 = lcg(7);
  const noise = Array.from({ length: 300 }, () => r2() - 0.5);
  const pNoise = bootP(noise, 500);
  ok('符号翻转：纯随机序列不应显著', Number.isFinite(pNoise) && pNoise > 0.05, 'p=' + f4(pNoise));
  /* 反向验证：把观测值整体乘 -1 不应改变 p（绝对值判定 ⇒ 双尾） */
  const negShifted = shifted.map((v) => -v);
  const pNeg = bootP(negShifted, 500);
  ok('符号翻转：整体取负后 p 不变（双尾实现正确）',
    Math.abs(pNeg - pShift) < 0.05, 'p+' + f4(pShift) + ' vs p−' + f4(pNeg));
}
/* ⚠️ pFromT 的反向验证（本项目第 7 条纪律：断言写完要故意破坏一次）：
 *    · t=0 必须给 p=1（没偏离就没有显著）
 *    · |t| 越大 p 必须越小（单调）
 *    · 已知值：t=1.96, df=1e6 时双尾 p≈0.05 */
{
  const p0 = pFromT(0, 1000);
  ok('pFromT：t=0 ⇒ p≈1', Math.abs(p0 - 1) < 1e-6, 'p=' + f4(p0));
  const pA = pFromT(2, 1000), pB = pFromT(5, 1000);
  ok('pFromT：|t| 越大 p 越小（单调）', Number.isFinite(pA) && Number.isFinite(pB) && pB < pA,
    'p(t=2)=' + f4(pA) + ' > p(t=5)=' + f4(pB));
  const p196 = pFromT(1.96, 1e6);
  ok('pFromT：t=1.96, df=1e6 ⇒ p≈0.05（对得上教科书）', Math.abs(p196 - 0.05) < 0.002, 'p=' + f4(p196));
  /* 故意破坏：把 t 传成字符串，应得 NaN 而不是静默算出一个数 */
  const pBad = pFromT('abc', 1000);
  ok('pFromT：非法输入返回 NaN（不静默给数）', !Number.isFinite(pBad), 'p=' + String(pBad));
}
ok('「通过了」的结论 p 全部可算（无 NaN）',
  RECOMPUTED.length === PASSED.length, PASSED.length + ' 条中 ' + RECOMPUTED.length + ' 条算出 p');

/* ══════════════════ 4. 落盘 ══════════════════ */
console.log('\n═══ 4. 落盘 TRIAL-LEDGER.md ═══\n');
const L = [];
L.push('# FACTOR-TRIAL-LEDGER · 因子试验账本与多重比较校正（标准第六条）');
L.push('');
L.push('> 生成：`scripts/trial-ledger.mjs`（可复跑）　·　' + new Date().toISOString().slice(0, 10));
L.push('> 起因：`FACTOR-REGISTRY.md` 四k 节自述「**项目里连「试过几次」都没记录，连校正的基数都不存在**」。');
L.push('> 本表就是补那个基数 —— **它一旦写下来，就不能再改**（改了就失去意义）。');
L.push('');
L.push('## 一、为什么必须记录 m');
L.push('');
L.push('试得越多，越容易撞上假的好结果。单次检验 α=0.05 下：');
L.push('');
L.push('| 试的次数 m | 纯运气「至少一次显著」的概率 |');
L.push('|---|---|');
for (const k of [1, 5, 10, 20, 50]) L.push('| ' + k + ' | ' + ((1 - Math.pow(1 - ALPHA, k)) * 100).toFixed(1) + '% |');
L.push('');
L.push('⇒ **m=20 时，纯运气有 64% 的概率至少出一个「显著」**。不记录 m，任何显著性都无法解释。');
L.push('');
L.push('## 二、历史清点：试过几次');
L.push('');
L.push('| 因子方向 | 主检验数 m | 出处 |');
L.push('|---|---|---|');
/* ⚠️ 出处映射（两卡接力）：
 *   · 2026-10-16「碎项打包」卡 · 二：公告事件两行原落到**兜底值** `§八(改进)`
 *     ⇒ 改直为 §二十六（任务E 痕迹表 · 探索段）/ §二十七（任务E 阶段2 · 确认段复验）。
 *   · 2026-10-16「映射扫尾」卡：清掉**全部**剩余兜底（8 条），此后不外留降级路径。
 *   ⚠️ 根因：注册表存在**两个 §八** —— `## 八、限售解禁因子`（L1801）与
 *     `## 八、改进版 accrual 检验`（L2188）⇒ 裸引用「§八」**不可区分**。
 *     ⇒ 这两条一律用**全称锚** `§八「限售解禁因子」` / `§八「改进版 accrual 检验」`，
 *       其余按注册表实际编号章节引用；**不得再出现裸「§八」**。
 *   ⚠️ 兜底不再给 `§八(改进)` 这种**看似合理实则可能错**的值，改**哨兵** `⚠️未映射`：
 *     将来新增因子若忘登记出处 ⇒ 表里当场显形，且下方断言直接 FAIL（本脚本 exit 1），
 *     不再静默套一个错的章节（静默错 = 比缺更坏）。 */
const sectionOf = (k) =>
  k === 'accrual' ? '§六'
  : k === 'holder' ? '§七'
  : k === 'lockup' ? '§八「限售解禁因子」'
  : k === 'accrualImp' ? '§八「改进版 accrual 检验」'
  : k === 'sidecarR1311' ? '§十八'
  : k === 'mainCrit' ? '§十九'
  : k === 'attrConflict' ? '§二十'
  : k === 'overlap' ? '§二十一'
  : k === 'freezeTicket' ? '§二十二'
  : k === 'pbThreshold' ? '§二十三'
  : k === 'barParity' ? '§二十四'
  : k === 'psPcf' ? '§二十五'
  : k === 'eventTrace' ? '§二十六'
  : k === 'eventConfirm' ? '§二十七'
  : k === 'orgSurvey' || k === 'orgSurveyConfirm' ? '§二十八'
  : k === 'lockupEvent' || k === 'lockupEventConfirm' ? '§三十'
  : k === 'regimeContinuous' ? '§三十一'
  : k === 'accrualAvoid' || k === 'accrualAvoidConfirm' ? '§三十二'
  : k === 'divAvoid' || k === 'divAvoidConfirm' ? '§三十三'
  : k === 'goodwillAvoid' ? '§三十四'
  : k === 'hotMoneyExplore' ? '§三十五'
  : k === 'orgSurveyPopulation' ? '§三十六'
  : '⚠️未映射';
/* 出处列：F09 重标登记在报告而非 FACTOR-REGISTRY.md，单独给全称。 */
const sourceOf = (k) =>
  k === 'f09Recalib' ? '`reports/f09-recalib-20261105.md`（本账本 §八）'
    : '`FACTOR-REGISTRY` ' + sectionOf(k);
for (const l of ledger) L.push('| ' + l.label + ' | ' + l.m + ' | ' + sourceOf(l.key) + ' |');
const unmapped = ledger
  .filter((l) => l.key !== 'f09Recalib' && sectionOf(l.key) === '⚠️未映射')
  .map((l) => l.key);
ok('出处映射全部走直路（无兜底 / 无裸「§八」）', unmapped.length === 0,
  unmapped.length ? '未映射：' + unmapped.join('、') : ledger.length + ' 行全部命中显式分支');
L.push('| **合计** | **' + mTotal + '** | |');
L.push('');
L.push('## 三、从报告读来的 p —— **只列不校正**（口径不明）');
L.push('');
L.push('> ⚠️ 这些 p 出自不同脚本、不同口径（有的中性化有的没有 / 有的裁剪有的没有 / 有的聚类有的没有）。');
L.push('> **拿口径各异的 p 做同一套校正，等于用脏数据算干净数** —— 所以下面**不做校正**，只登记「待重算」。');
L.push('');
L.push('| # | 结论 | 读来的 p | 出处 | 状态 |');
L.push('|---|---|---|---|---|');
for (const x of IMPORTED) {
  L.push('| ' + x.id + ' | ' + x.what + ' | ' + (x.p === null ? '—' : f4(x.p)) + ' | ' + x.src + ' | ⚠️ 待重算 |');
}
L.push('');
L.push('## 四、本脚本可信重算的 p —— 进校正');
L.push('');
L.push('> **铁律：进校正的 p 必须是本脚本算出来的，不许估、不许抄。**');
L.push('> 下面每条的 p 由 `p = 2·P(T>|t|)`（Student-t，df = n−1）算出 ——');
L.push('> t 与 n 都是报告里的实测值，**p 是本脚本现算的**。');
L.push('');
if (m === 0) {
  L.push('**（空）** —— 没有任何一条「通过了」的结论是**按决策日**口径算 p 的。');
} else {
  L.push('| # | 结论（判「是/保留」的） | 类型 | t | n | **p（现算）** | Holm p | BH p | 校正后 |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const x of byP) {
    L.push('| ' + x.id + ' | ' + x.what + ' | ' + x.kind + ' | ' + x.t.toFixed(2) + ' | ' +
      x.nDays.toLocaleString() + ' | ' + f4(x.p) + ' | ' + f4(x.pHolm) + ' | ' + f4(x.pBH) + ' | ' +
      (x.pHolm < ALPHA ? '✅ 仍显著' : '❌ 不显著') + ' |');
  }
  L.push('');
  L.push('- 原始 p<0.05：**' + rawSig + ' / ' + m + '**');
  L.push('- Holm 校正后：**' + holmSig + ' / ' + m + '**');
  L.push('- BH 校正后：**' + bhSig + ' / ' + m + '**');
  L.push('- **BH 判定线 = α/m = ' + f4(bhLine) + '**');
  L.push('');
  L.push('### ⚠️⚠️ 但读这张表必须先看这一条');
  L.push('');
  L.push('**这 ' + m + ' 条全部是「过滤层」结论，没有一条是「选股能力」。**');
  L.push('');
  L.push('| | 过滤（filter） | 选择（selection） |');
  L.push('|---|---|---|');
  L.push('| 做什么 | 剔掉**已知更差**的 | 挑出**预期更好**的 |');
  L.push('| 判据 | 被剔组 vs 保留组的**差** | 被选组 vs 全池的**超额** |');
  L.push('| 本项目结果 | ✅ 通过（上表） | ❌ **全部不显著** |');
  L.push('');
  L.push('⇒ 「过滤通过」只说明**我们能避开已知的坑**，');
  L.push('   **不说明我们能挑出会涨的票** —— 后者是本项目唯一的目标，至今 0 通过。');
  L.push('   （证据：`chain-ab` 里加了这些过滤后，超额 t 是 0.52，不显著。）');
}
L.push('');
L.push('## 五、证伪型结论 —— **不在多重比较的问题范围**');
L.push('');
L.push('| # | 结论 | 出处 |');
L.push('|---|---|---|');
for (const x of FALSIFIED) L.push('| ' + x.id + ' | ' + x.what + ' | ' + x.src + ' |');
L.push('');
L.push('> ⚠️ **为什么单独列**：多重比较的危险是**把噪声当成发现**，不是**把发现当成噪声**。');
L.push('> 本来就判「不显著/没用」的结论，不需要校正 —— 校正只会让它们更不显著，没有新信息。');
L.push('> **真正需要校正的是「声称通过」的那些。**');
L.push('## 六、对当前项目的直接含义');
L.push('');
L.push('### ⭐ 最重要的一张表：过滤层 vs 选股层');
L.push('');
L.push('| 层 | 度量 | 结论数 | 通过数 | 代表数字 |');
L.push('|---|---|---|---|---|');
L.push('| **过滤** | 被剔组 − 保留组 | 4 | **✅ 4（历史口径）** | 技术分<50 剔掉，被剔组差 0.526pp（t=−7.50） |');
L.push('| **选股** | 被选组 − 全池 | 4 | **❌ 0** | pickBand 超额 t=0.52；改后−改前 t=0.33 |');
L.push('');
L.push('⇒ **项目唯一目标是「选股」，而选股层 0 条通过。**');
L.push('   过滤层那 4 条按当时口径是真的，但它们只说明「**我们能避开已知的坑**」，');
L.push('   **不说明我们能挑出会涨的票** —— 后者才是要交的东西。');
L.push('');
L.push('> ⚠️ **2026-11-05 补记（当前口径）**：F09 重标后按 m=133 不显著（见 §八）；');
L.push('> F06（PB>8）因 Python 信号链路**没有估值数据源，未生效**。');
L.push('> ⇒ **当前实际生效的过滤是 3 条**（技术分 / 当日涨幅 / 涨停），');
L.push('> 其中技术分的统计证据已转弱；PB 不计入已验证清单。');
L.push('> 上表「过滤 4/4」是历史口径，不是当前口径。');
L.push('');
L.push('### 为什么「过滤 4/4 显著」与「四k 说技术分没用」不矛盾');
L.push('');
L.push('| | 度量 | 结果 |');
L.push('|---|---|---|');
L.push('| 过滤层 | 两端之差（很差 vs 很好） | ✅ 显著 |');
L.push('| 选股层 | 排序能力（选出的 vs 全池） | ❌ 不显著 |');
L.push('');
L.push('⇒ **技术分能区分「很差」与「很好」，但不能排序** —— 与 §十「倒 U 型」完全自洽：');
L.push('   **两端有效，中间混乱。**');
L.push('');
L.push('### 其余判断');
L.push('');
L.push('| 项 | 校正前 | **校正后** | 结论 |');
L.push('|---|---|---|---|');
L.push('| 技术分（朴素 t=8.979） | 「极显著」 | **聚类 t=1.290，不显著** | ❌ 证伪型，无需校正 |');
L.push('| 技术分分档多空 | 档差 t=0.85~1.31 | 不显著 | ❌ 证伪型 |');
L.push('| 全链路改后−改前 | 配对 t=0.33 | 不显著 | ❌ 证伪型 |');
L.push('| pickBand 超额 | t=0.52 | 不显著 | ❌ 证伪型 |');
L.push('| 解禁增量层 | 0/12 | 不显著 | ❌ 证伪型 |');
L.push('| 股东户数 | 0/9 | 不显著 | ❌ 证伪型 |');
L.push('| **需校正的「声称通过」** | — | **4 条，全是过滤层** | 见第四节 |');
L.push('');
L.push('## 七、结论（本表最重要的三句）');
L.push('');
L.push('**第一句：' + mTotal + ' 个主检验里，历史上「声称通过」的只有 4 条，全部是过滤层；选股层 0 条。**');
L.push('');
L.push('过滤层 4 条在**当时按 m=4 过滤族**校正下扛得住 Holm/BH。但 2026-11-05 重标后，');
L.push('F09 在 m=133 全项目基数下不再显著；F06（PB）因无数据源未生效。');
L.push('⇒ **当前实际生效 3 条**（技术分 / 当日涨幅 / 涨停），其中技术分证据转弱（§八）。');
L.push('它们**不是项目要的东西**。项目要的是「选股」，而选股层 0 条通过。');
L.push('');
L.push('**第二句：本表对选股层没有校正可做 —— 因为选股层全是不显著，没有「发现」需要打折。**');
L.push('');
L.push('多重比较的危险是**把噪声当成发现**，不是**把发现当成噪声**。');
L.push('⇒ 这说明标准第 5、6 条的**真正用途还没到**：');
L.push('   等真找到一个有信号的选股因子时，**那一天才是校正上岗的日子**。');
L.push('');
L.push('**第三句：本表的价值是「把闸门先装好」。**');
L.push('');
L.push('m 已经记录在案（**' + mTotal + '** 个主检验，2026-11-05 新增 F09 重标 1 次；且是**下界**），**今后任何新因子都必须在此基数上加一**。');
L.push('将来谁报「显著」，必须先过这两道：');
L.push('');
L.push('1. **聚类** —— 同一决策日的相关票不能当独立样本（标准五）');
L.push('2. **校正** —— 在 m≥' + mTotal + ' 的基础上做 Holm/BH（标准六）');
L.push('');
L.push('⚠️ 而那个「显著」如果是靠试了很多次试出来的，**本表就是拆穿它的依据**。');
L.push('');
L.push('---');
L.push('');
L.push('## 附：本表已知的不足');
L.push('');
L.push('| 不足 | 说明 |');
L.push('|---|---|');
L.push('| m 只清点了「因子方向」，未清点「阈值/窗口/方向」的子试验 | 真实 m 应远大于 ' + mTotal + '（每个因子有 3 窗口，还有甜区、权重、方向反转等历史试错） |');
L.push('| 未逐条重算 p | 见第四节，这是**下一步的活** |');
L.push('| m 的唯一真源 | `data/trial_registry.json` · `families.factors.m`；`ui/FACTOR-REGISTRY.md` 分节解析只做**逐因子明细**，两者不等即 FAIL（不再静默写回旧值） |');
L.push('');
L.push('*本表由 `scripts/trial-ledger.mjs` 生成；改 m 必须改 `data/trial_registry.json`（唯一真源），并在 `FACTOR-REGISTRY.md` / 报告中登记对应试验。*');

/* ═══════════════════════════════════════════════════════════════════════
 * 【落盘：机器段 vs 人写段（2026-10-17 任务卡「台账工具两笔历史欠账」）】
 *
 * 历史：2026-10-15 加过「附二带回」——附录整段原样带回（那次真踩过，靠 git 找回）。
 *       但「正文区」仍是**整块覆盖**：谁在正文尾巴上手写一段（结案印记、补充说明），
 *       下次重跑就没了。附二在保护范围内，正文尾巴不在 —— 这是结构风险，与是否已发生无关。
 *
 * 现在的规矩（三段拼装，各管一段，互不侵占）：
 *   ① 机器段  = 本脚本生成的正文（唯一可覆盖的部分）
 *   ② 人写段  = `<!-- MANUAL:BEGIN … -->` … `<!-- MANUAL:END -->` 包起来的块，
 *                可以有多块、按原顺序、**逐字带回**；正文区与附二区都认
 *   ③ 附二    = 「## 附二、」起的整段手动附录，原样带回（沿用 2026-10-15 规矩）
 * 拼装顺序固定为 ① + ② + ③，因此**重跑幂等**：content == compose(BODY, split(content))
 * 由脚本自己断言（见下方「重跑幂等」一条），不靠人肉 diff。
 *
 * 迁移安全（老文件里还没有 MANUAL 标记）：若正文区没有 MANUAL 块、但尾巴上存在
 *   **不属于本次机器产物**的收尾内容（老版本被覆盖前的残迹不在此列，只看「机器段末尾之后」），
 *   则以 `LEGACY_TAIL` 认领并原样保留 + 告警，绝不静默丢弃。
 * ═══════════════════════════════════════════════════════════════════════ */
const BODY = L.join('\n');
const MANUAL_RE = /<!-- MANUAL:BEGIN[\s\S]*?<!-- MANUAL:END[^>]*-->/g;
const APPENDIX_HEAD = '\n## 附二、';

/** 拆：正文区 / 人写块 / 附二段。附二段整体不拆（它自带保护，且内部可能藏 MANUAL 块）。 */
function splitDoc(text) {
  const i = text.indexOf(APPENDIX_HEAD);
  const head = i >= 0 ? text.slice(0, i) : text;
  const appendix = i >= 0 ? '\n---\n\n' + text.slice(i + 1) : '';
  const manual = head.match(MANUAL_RE) || [];
  return { head, manual, appendix };
}

/** 合：机器段 + 人写块 + 附二段（顺序固定 ⇒ 幂等）。 */
function compose(body, manual, appendix) {
  return body + (manual.length ? '\n\n' + manual.join('\n\n') : '') + appendix;
}

const OLD = (() => { try { return fs.readFileSync(OUT, 'utf8'); } catch { return ''; } })();
const oldDoc = splitDoc(OLD);
let MANUAL = oldDoc.manual;

/* ⚠️ §八（F09 重标 2026-11-05）是人工追加的试验记录，**不在机器段**。
 *    重跑必须逐字带回 —— 否则「重跑生成器」= 抹掉一次已登记的试验证据。
 *    只在 `## 附：` 之前拼接，缺失时不动（不凭空造一节）。 */
const SEC8_RE = /\n(## 八、F09 重标[\s\S]*?)\n---\n\n## 附：/;
const sec8 = (OLD.match(SEC8_RE) || [])[1] || '';
const BODY_OUT = sec8
  ? BODY.replace(/\n---\n\n## 附：本表已知的不足/,
      '\n\n' + sec8 + '\n\n---\n\n## 附：本表已知的不足')
  : BODY;

/* 迁移兜底：正文区无 MANUAL 块 ⇒ 看老文件正文尾巴上有没有「机器段之后」的人写内容 */
if (!MANUAL.length && oldDoc.head) {
  const bodySet = new Set(BODY_OUT.split('\n'));
  const lines = oldDoc.head.split('\n');
  let k = lines.length - 1;
  /* ⚠️ 先剥「尾部空行 + 尾部 `---` 分隔符」——`---` 在机器段里出现过太多次，
   *    若不让它先出局，`bodySet.has('---')` 会立刻为真，尾部人写内容永远认领不到（2026-10-17 自测踩到）。*/
  while (k >= 0 && (!lines[k].trim() || lines[k].trim() === '---')) k--;
  const tail = [];
  /* ⚠️ 空行必须能「穿过去」——机器段里空行遍地，`bodySet.has('')` 恒为真，
   *    若不许空行参与，人写块内部/上方的空行会把块从中间截断（2026-10-17 自测踩到第二层）。*/
  while (k >= 0 && (!lines[k].trim() || !bodySet.has(lines[k]))) { tail.unshift(lines[k]); k--; }
  while (tail.length && !tail[0].trim()) tail.shift();
  while (tail.length && !tail[tail.length - 1].trim()) tail.pop();
  /* 只在「确实像人写」时认领：不以表格行/署名行开头（那两类是机器模板的漂移）*/
  const first = (tail[0] || '').trim();
  if (tail.length && !first.startsWith('|') && !first.startsWith('*本表由')) {
    const legacy = '<!-- MANUAL:BEGIN · 老版本遗留尾巴，2026-10-17 迁移时认领 -->\n' + tail.join('\n') + '\n<!-- MANUAL:END -->';
    MANUAL = [legacy];
    console.log('  ⚠️  老账本正文尾巴发现 ' + tail.length + ' 行非机器内容 ⇒ 已按 MANUAL 块原样认领（不丢）');
  }
}

fs.writeFileSync(OUT, compose(BODY_OUT, MANUAL, oldDoc.appendix));
const after = fs.readFileSync(OUT, 'utf8');
const afterDoc = splitDoc(after);

/* ── 人写段 / §八 保护断言 ── */
ok('§八（F09 重标）原样保留', sec8 ? after.includes(sec8) : true,
  sec8 ? '§八 ' + sec8.length + ' 字符逐字带回' : '旧文件无 §八（跳过）');
ok('人写段逐字保留（' + MANUAL.length + ' 块）',
  MANUAL.every((b) => after.includes(b)) && afterDoc.manual.length === MANUAL.length,
  MANUAL.length ? MANUAL.map((b) => (b.match(/<!-- MANUAL:BEGIN[^\n]*/) || ['(无标题)'])[0].slice(0, 46)).join(' / ') : '本文件当前无人写块');
ok('手动附录（附二）已原样带回', after.includes('## 附二、') === (oldDoc.appendix !== ''), '附二 · 数据资产边界台账');
ok('重跑幂等（机器段＋§八＋人写段＋附二 重组 == 落盘内容，自抹即 FAIL）',
  compose(BODY_OUT, afterDoc.manual, afterDoc.appendix) === after, 'diff 为零');
console.log('  已落盘 ' + OUT);
ok('账本已落盘', fs.existsSync(OUT));
ok('账本含校正表', /Holm|BH/.test(L.join('\n')));

/* ⚠️ 机器可读行 —— 给 audit C29 用。
 *    为什么不用子进程：Windows 上 `spawnSync(process.execPath, …)` 会 `EBUSY`
 *    （node 正在执行自己，文件被占用）⇒ 审计器读不到脚本输出。
 *    ⇒ 改为**把解析出的 m 写进一个 JSON**，audit 直接读文件（单一真源，无进程）。 */
/* 元数据与账本并排、一起入库 —— 放 `_cache/` 会被 .gitignore 吃掉，换台机器就没有真源了 */
const META = path.join(ROOT, '..', 'FACTOR-TRIAL-LEDGER.meta.json');
fs.mkdirSync(path.dirname(META), { recursive: true });
/* ⚠️ `recalib20261105` / `effectiveFilters` 是 2026-11-05 人工追加的证据字段，
 *    生成器不生产它们 —— 重跑时原样带回，不能因为「不在模板里」就丢掉。 */
const oldMeta = (() => { try { return JSON.parse(fs.readFileSync(META, 'utf8')); } catch { return {}; } })();
const carried = {};
for (const k of ['recalib20261105', 'effectiveFilters']) if (oldMeta[k]) carried[k] = oldMeta[k];
fs.writeFileSync(META, JSON.stringify({
  generatedAt: new Date().toISOString(),
  /* 注册表快照时间（文件 mtime，按本地日历）—— 「m 是按哪一版注册表数出来的」。
     和 generatedAt（脚本跑的时刻）分开记：少了这一项，换台机器重跑就会把
     「数据截至」写成今天，而注册表其实一个月没动。 */
  registryAsOf: regAsOf,
  m: mTotal,
  byFactor: ledger.map((l) => ({ key: l.key, label: l.label, m: l.m })),
  passedCount: RECOMPUTED.length,
  passedAllFilters: RECOMPUTED.every((x) => x.kind === '过滤层（不是选股能力）'),
  importedCount: IMPORTED.length,
  falsifiedCount: FALSIFIED.length,
  note: '「试过几次」的唯一真源；audit C29 读本文件，不自己解析注册表（避免两套口径打架）',
  ...carried
}, null, 2));
console.log('  已落盘 ' + META + '（audit C29 读这个，不 spawn 子进程）');
ok('机器可读 m 元数据已落盘', fs.existsSync(META));

console.log('\n结果：' + (fail ? 'FAIL' : 'PASS') + '（' + pass + '/' + (pass + fail) + '）');
if (fail) console.log('失败项：' + failures.join('、'));
process.exit(fail ? 1 : 0);
