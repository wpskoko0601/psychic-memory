/**
 * 因子库 —— 按参考文档 1.1(1) 的六分类建（2026-10-09）
 *
 * 【为什么有这个文件】
 * 参考文档 1.1（1）把因子分成六类：价值 / 成长 / 质量 / 动量 / 波动率 / 流动性。
 * 项目此前**只有动量一类**（16 条因子全是价量算出来的），
 * 而 2026-10-09 的实测已证明：
 *   · 即便按最严格口径（中性化 + 极端值裁剪 + 按决策日聚类），聚类 **t = 1.290 < 2**
 *   · 四档**不单调**（上升次数 2/3）
 *   ⇒ **价格里榨不出东西了**（「价格能榨的已经榨干」—— 三轮验证的结论）
 * 所以必须补上**价格之外**的那几类，这是项目方向「做成选股工具」的唯一未开采路径。
 *
 * 【每个因子必须写清三件事，缺一不可】
 *   ① 计算口径（照文档 1.1(1) 的「计算口径」列，不许自己发明）
 *   ② **方向**：+1 表示值越大越好，−1 表示值越小越好
 *   ③ **数据可得性**：能否拿到 / 从哪拿 / 拿不到时怎么办
 *   第③ 条最容易出事 —— 写进策略却拿不到值，会让「未验证」变成「假装有」。
 *   ⚠️ **2026-10-11 更新**：原写的「项目当前没有 ROE / 营收增速 / 毛利率的数据源」
 *   **已经过时** —— 这几类数据源现已接通（见下方各因子 `source`）。
 *   但「接通」只解决第③条；**能不能用仍看第②条之外的「有没有过验证门槛」**。
 *   取值时 `noticeDate <= 决策日` 这条防前视纪律对所有财报类因子一律适用。
 *
 * 【2026-10-11 下午更新：新增「股权质押」四个因子（价格之外的第三类数据源）】
 *   `pledgeRatio` / `pledgeChange` / `repayCover` / `pledgeDealNum`
 *   数据源=东财 `RPT_CSDC_LIST`（中结算周频快照，2014-03-07 起），落盘在 `_cache/pledge`。
 *   ⚠️ **周频快照、无公告日** ⇒ 取值滞后上界 10 天（`PLEDGE_MAX_AGE_DAYS = 10`），
 *   这是**状态型因子**，不是「事件型」（对比：限售解禁有事先公开的时点）。
 *   结论：**都不进排序**。`repayCover` 卡在强度层（登记为「已验证但暂不进排序」），
 *   `pledgeDealNum` 的价值在**条件判据**（下跌日更强）⇒ 用途是**风险提示**。
 *   报告：`reports/pledge-factor-20261011162155.md`。
 *
 * 【纪律：未验证的因子不许进排序】
 * 本文件只负责**算值**，不负责**用不用**。
 * 哪些因子能进合成由 `FACTOR-REGISTRY.md` 的两段同向纪律决定，
 * 没过的那一���在 `recommend.ts` 里权重为 0（这是项目既有约定，见「四f 未验证因子退出排序」）。
 *
 * 【单位与方向约定】
 *   · 所有百分比类因子一律用 **百分数数值**（如 5.2 表示 5.2%），不用小数
 *   · 收益口径：次日开盘买 → 持 h 日收盘卖 → 扣 0.202% 往返成本
 *     （原注记「与 probe-oos.mjs 一致」，但该脚本已不在工作区 —— 2026-10-25 巡检发现；
 *       同一口径现存于 `scripts/alpha_forward.py` 的 `cmd_judge` 与本文件下方各因子 caveat 的实证段）
 */

import type { StockRow } from '../types';
import type { KlineBar } from '../types';

/* ══════════════════════════════════════════════════════════════════
 * 因子定义（照文档 1.1(1) 的分类与口径）
 * ══════════════════════════════════════════════════════════════════ */

export type FactorClass = 'value' | 'growth' | 'quality' | 'momentum' | 'volatility' | 'liquidity';

export const FACTOR_CLASS_CN: Record<FactorClass, string> = {
  value: '价值',
  growth: '成长',
  quality: '质量',
  momentum: '动量',
  volatility: '波动率',
  liquidity: '流动性'
};

export interface FactorDef {
  id: string;
  name: string;
  cls: FactorClass;
  /** +1 值越大越好；−1 值越小越好 */
  sign: 1 | -1;
  /** 计算口径（文档 1.1(1) 原文） */
  formula: string;
  /** 数据来源；null 表示**当前拿不到** */
  source: string | null;
  /**
   * 拿不到时的处理：'nan' = 返回 NaN（由预处理的中位数填充接手）
   *⚠️ 不许用 0 代替 NaN —— 0 会被当成「真实的最差值」，把因子分布打歪。
   */
  onMissing: 'nan' | 'zero';
  /** 已知局限（照实写，没有就写 '（未记录）'，不许留空） */
  caveat: string;
}

/**
 * 因子登记表 —— 每一条都要能回答「数据从哪来、拿不到怎么办」。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【2026-10-10 更新：8 个「无数据源」因子已接数据源并完成历史验证】
 *
 * 此前 `roe / roa / grossMargin / netMargin / debtRatio / accrual / revYoY /
 * profitYoY / cagr / ps / pcf` 全是 `source: null` ——
 * **写在策略里但拿不到值**，等于「假装有」。
 *
 * 现状（`reports/fund-factor-20261009165246.md`，2020-04-16 ~ 2026-08，1137 只）：
 *  · 数据源已通：东财 `RPT_F10_FINANCE_MAINFINADATA`，**带 NOTICE_DATE** ⇒ 可严格防前视
 *  · 9 个基本面因子 × 3 个持有窗口 = **27 个主检验**（m 已登记，见 `FACTOR-REGISTRY` 五）
 *  · **只有 `accrual`（应计利润）通过全部门槛**：三版 IC 同号 + 两段同向 + 两段 t>2 + Holm 显著
 *  · 其余 8 个未通过（仅两段同向 12/27，扣样本不足后略高于随机期望）
 *
 * ⚠️ **「通过」指的是「横截面排序有区分度」，不是「能赚钱」**：
 *   accrual 的多空档差只有 0.19~0.71pp，扣 0.202% 往返成本后所剩无几。
 *   增量检验（与既有技术分合成）**尚未做** ⇒ 全部因子的 `source` 虽已接通，
 *   但**没有一个允许进 `recommend.ts` 的排序**（那要等walk-forward + 增量检验）。
 *
 *⚠️⚠️ **「有数据源」与「验证通过」是两件事，不许混写**
 *   本次踩到：`checkAvailability()` 按 `source === null` 判定可得性。
 *   若把source 从 null 改成有值**却不改 caveat**，
 *   `checkAvailability()` 会把它们算进 `available` ⇒看起来「这8 类因子都能用了」。
 *   ⇒ **可用性只看数据到不到；能不能进排序只看有没有过验证门槛。**
 *   后者由 `FACTOR-REGISTRY` 的登记结论决定，不在本文件。
 */
export const FACTOR_DEFS: FactorDef[] = [
  /* ───────────── 价值类 ───────────── */
  {
    id: 'pe',
    name: 'PE(动)',
    cls: 'value',
    sign: -1,
    formula: '市盈率（动）。价格相对盈利的倍数',
    source: 'StockRow.pe（腾讯报价快照，动）',
    onMissing: 'nan',
    caveat: '❌ **2026-10-11 实测：定向后为负且方向可疑**（本报告口径：TTM EPS 还原后 close ÷ EPS）。' +
      '四档差 h=5/10/20 = **−0.162 / −0.296 / −0.396pp**（全为负且随窗口拉长而增强）；' +
      '裁剪 IC t = −3.18 / −2.07 / −1.91。**把 sign 翻转（即「越贵越买」）后**：' +
      'h=5/10 的裁剪 IC 显著（t=3.18 / 2.07），但**探索段整段无法计算**' +
      '（TTM 需「去年同期 + 去年年报」两条记录，早期凑不齐）⇒ 只有确认段 130 天可判，' +
      '**样本量不足以支撑两段 t>2** ⇒ 判定「同向但样本不足」，**不是「无效」**。' +
      '⚠️ **绝不能当「买贵的」策略用** —— 票池是今天的存续股，' +
      '当年「便宜但恶化」的票大量退市不在池内 ⇒ **系统性夸大「贵票好」**。' +
      '⚠️ **亏损股 PE 为负或无意义**（预处理必须裁掉负值与极端值，' +
      '否则「亏损」会被当成「极低 PE」）。**PE 不能单独用，必须配 PB 或 PS 交叉验证。**' +
      '⚠️ 报告：`reports/valuation-factor-20261011073130.md`。'
  },
  {
    id: 'pb',
    name: 'PB',
    cls: 'value',
    sign: -1,
    formula: '市净率。价格相对净资产的倍数',
    source: 'StockRow.pb（腾讯报价快照）',
    onMissing: 'nan',
    caveat: '❌ **2026-10-11 实测：定向后为负、翻转后为正是本报告最强的信号**（口径：close ÷ 财报 BPS，' +
      '非前视，按 `noticeDate <= 决策日` 取值）。四档差 h=5/10/20 = ' +
      '**−0.250 / −0.407 / −0.685pp**（全为负且随窗口拉长而增强）。' +
      '**翻转 sign 后**：裁剪 IC 0.0124 / 0.0142 / 0.0163（t=5.47 / 4.38 / 3.56），' +
      '**探索段 t=5.42 / 4.37 / 3.67 全部过 2**，但**确认段 t 只有 0.85 / 0.60 / 0.12**' +
      '（确认段 2024-01 起仅 130 天）⇒ 按两段纪律**判定不通过**，' +
      '但结论是**「确认段样本量不足」，不是「PB 无效」**。' +
      '✅ **落地结论：线上 `PB>8 剔除` 有益，保留**（重放平均差 +0.420pp，远大于往返成本 0.202%）。' +
      '⚠️ **三点限制**：① 票池是今天存续股 ⇒ 幸存者偏差**系统性夸大「贵票好」**，' +
      '本口径**无法区分「贵票真有超额」与「便宜票输家被剔掉」**；' +
      '② 主口径 `橡胶和塑料制品业(7只)` 与 `土木工程建筑业(8只)` **区间零重叠**，结论需打折；' +
      '③ 回测用「当时可知的报告期 BPS」，线上用腾讯接口实时 PB，' +
      '**财报披露日前后会不一致** ⇒ 方向可信；**阈值 8 已于 2026-10-14 完成标定**（`FACTOR_REGISTRY` §二十三：' +
      '阈值 5~12 七档全部成立、曲线平坦 0.236~0.254pp，θ=12 仅高 0.016pp ⇒ **维持 8**）。' +
      '⚠️ 行业中性化版本（`pb_inded`）方向相同但幅度小得多（档差 −0.017/−0.112/−0.256pp），' +
      '⇒ **原始 PB 的区分度有相当一部分来自行业差异**。' +
      '⚠️ 报告：`reports/valuation-factor-20261011073130.md`。'
  },
  {
    id: 'ps',
    name: 'PS',
    cls: 'value',
    sign: -1,
    formula: '市销率。价格相对营收的倍数',
    source: '需 `StockRow` 的总市值 ÷ 营收（营收来自财务数据层）',
    onMissing: 'nan',
    /* ⚠️ 2026-10-13 更正原文 —— 原写「`StockRow` 没有总市值字段 ⇒ 算不出来」，**这句是错的**。
     *   `totalMv`（总市值，元）**自首次入库就在** `src/types.ts:23`，`src/lib/screener.ts:88`
     *   一直按「亿元」在用它（筛选预设「低估值蓝筹」的 `总市值>500亿` 条件就是它）。
     *   ⇒ 市值可得 + 财务层有营收 ⇒ **值算得出来**，属「⏸ 未验证（可算）」，不是「缺数据源」。
     *   ⚠️ 台账 `factorLedger.ts` 的 `ps`/`pcf` 同步改了 `verdict: 'nodata' → 'untested'`（两处必须一致）。
     *   ⚠️ **没有跑重验** —— 那是新开一条研究线（须预注册判据、走两段纪律），另立一轮。 */
    caveat: '⚠️ **2026-10-13 更正**：原写「`StockRow` 没有总市值字段 ⇒ 分母缺失，算不出来」——' +
      '**这句是错的**：`totalMv`（总市值，元）**自首次入库就在** `src/types.ts:23`，' +
      '`screener.ts` 一直按「亿元」在用它。⇒ 市值可得、财务层有营收 ⇒ **值算得出来**，' +
      '属「⏸ 未验证（可算）」，不是「缺数据源」。⚠️ 重验须走确认段预注册，另立一轮。' +
      '**注意别拿成交额当市值** —— 那是成交额不是规模。'
  },
  {
    id: 'pcf',
    name: 'PCF',
    cls: 'value',
    sign: -1,
    formula: '市现率。价格相对经营现金流的倍数',
    source: '需 `StockRow` 的总市值 ÷ 经营现金流',
    onMissing: 'nan',
    caveat: '⚠️ **2026-10-13 更正**：随 `ps` 一并更正 —— 市值字段**存在**（`src/types.ts:23`），' +
      '原「缺市值」的理由**不成立** ⇒ 值算得出来，属「⏸ 未验证（可算）」。' +
      '⚠️ 文档把它列在价值类，但它其实是「质量+价值」的混合口径，别当纯价值用。'
  },
  {
    id: 'divYield',
    name: '股息率',
    cls: 'value',
    sign: 1,
    formula: '分红 / 股价。现金回报',
    /* ⚠️ 2026-10-17 更正：原写 `source: null` +「**当前无数据源**（缺分红数据）」（2026-10-11 字样）——
     *   分红数据 **2026-10-15 已接通**并在个股页展示，原文案与事实相反，会误导看台账的人。
     *   ⇒ `source` 由 null 改真源（`checkAvailability()` 按 `source === null` 判可得性，不改就会被算进「缺」）。
     *   ⚠️ 「接通」只解决数据可得性，**不等于验证通过**（见 caveat：正向口径未验）。 */
    source:
      '在产股息率（快照口径，2026-10-15 接通）：东财 `RPT_SHAREBONUS_DET`（`PRETAX_BONUS_RMB` ÷ 10）' +
      ' ÷ 腾讯现价（`qt.gtimg.cn` 报价 field[3]）',
    onMissing: 'nan',
    caveat: '✅ **已接通 · 在产展示**（2026-10-15）：口径 `yield(t) = Σ perShare(exDate ∈ (t−365d, t]) ÷ px_unadj(t) × 100`，' +
      '`perShare = PRETAX_BONUS_RMB / 10`；快照 4936 只（其中 `=0` 1843 只是**真实 0 股息**，不是缺数据），' +
      '个股页 `StockDetail.tsx` 展示，**纯展示：不进排序 / 不进风控 / 不参与任何打分**。' +
      '❌ **正向口径（`sign: +1`，高股息 = 好）未验证** —— 这条的收益检验没做过。' +
      '⚠️ 做过的是**避雷线（最低十分位 D1 = 低/零股息剔除）**框架，结论**判否、封卷**' +
      '（探索段主判据窗 |t|=0.38；确认段 h=5 **+0.013pp / t=0.02 反向** ⇒ 按预注册 §3.3 判否，`FACTOR-REGISTRY` §三十三）。' +
      '⚠️ **两件事不许混读**：判否的是「D1 剔除线」，不是本因子的正向口径；要追正向须**另立卡、另写预注册、另计 m**，' +
      '§三十三 不提供任何依据（也不许拿附报「非D1 +1.114pp」翻案）。' +
      '⚠️ 缺失 ≠ 0：取不到分红或价格的票**整项隐藏**，绝不落成 0（`dividendYield.ts` 头注 / #21 / A25）。'
  },
  {
    id: 'netMargin',
    name: '净利率',
    cls: 'quality',
    sign: 1,
    formula: '销售净利率 = 净利润 / 营收 × 100',
    source: '财务层 `netMargin`（东财 XSJLL）',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**。⚠️ **2026-10-10 新增的因子**（此前未登记）。数据源已通，' +
      '❌ **验证未通过**：**三版 IC 全部不同号**（原始 +0.0027 /裁剪 −0.0011 / RankIC −0.0065）⇒ 完全由尾部与幅度驱动，不可用。' +
      '⚠️ 已计入多重比较的 m=27（若把它当「新发现」而不计入，就会绕过校正 —— 这正是校正要防的事）。' +
      '⚠️ 金融业与实体行业的净利率量级差异极大，必须行业中性化。'
  },

  /* ───────────── 成长类 ───────────── */
  {
    id: 'revYoY',
    name: '营收增速(同比)',
    cls: 'growth',
    sign: 1,
    formula: '报告期营收同比增长率 %',
    source: '财务层 `revenue`（东财 TOTALOPERATEREVE）',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**，且**同比基期也必须当时已披露**（否则是「拿后来才知道的去年同期」）。' +
      '按报告期取是未来函数（实测披露滞后中位 91 天、最大 638 天）。' +
      '✅ 数据源已通。❌ **2026-10-10 验证未通过**：裁剪 IC −0.0044（t=−1.54，5日），两段反向。**早期样本不足**（需两期数据，2020 刚开始落盘时凑不齐）。'
  },
  {
    id: 'profitYoY',
    name: '净利润增速(同比)',
    cls: 'growth',
    sign: 1,
    formula: '报告期净利润同比增长率 %',
    source: '财务层 `netProfit`（东财 PARENTNETPROFIT）',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值，基期同样必须当时已披露**。✅ 数据源已通。' +
      '❌ **2026-10-10 验证未通过**（裁剪 IC −0.0036，t=−1.41）；早期样本不足。' +
      '⚠️ **净利同比的基期容易是负数** —— 亏损转盈时同比增长率是数学上无意义的巨大值，' +
      '分母 ≤ 0 时必须返回 NaN 而不是硬算（`fundamentals.profitYoYOf` 已如此处理）。'
  },
  {
    id: 'cagr',
    name: '营收CAGR',
    cls: 'growth',
    sign: 1,
    formula: '多期复合增长率（通常取 3~5 年）',
    source: '财务层 `revenue` 需三期年报',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**，三期年报都要当时已披露。' +
      '✅ 数据源已通，但**要三年年报** ⇒ 早期样本严重不足（2026-10-10 验证时探索段整天跳过）。' +
      '❌ **验证未通过**，且**三版 IC 符号打架**（原始 Pearson +0.0227 vs Spearman −0.0125）—— ' +
      '因子极度右偏（少数票几百个百分点），典型不可用。⚠️ CAGR 对起点年份敏感，**每只票的可用年数不同** → 横截面上不可直接比。'
  },

  /* ───────────── 质量类 ───────────── */
  {
    id: 'roe',
    name: 'ROE',
    cls: 'quality',
    sign: 1,
    formula: '净资产收益率 = 净利润 / 净资产',
    source: '财务层 `roe`（东财 ROEJQ，加权口径）',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**（`fundamentals.isKnownAt`），按报告期取是未来函数（实测披露滞后中位 91 天、最大 638 天）。' +
      '✅ 数据源已通。❌ **2026-10-10 验证未通过**：裁剪 IC −0.0079（t=−1.88，5日），**三版 IC 同号但全为负** —— ' +
      '定向后的高分股收益反而更低。⚠️ 三个陷阱：① 高杠杆会让 ROE 虚高（必须配负债率一起看）；' +
      '② 银行/地产的 ROE 与其他行业不可比；③ 负净资产时无意义。' +
      '⚠️ **本项目的「负」可能是真的**：样本期 2020-04 起恰逢成长/白马风格占优，质量因子在 A 股长期跑输是有记载的现象。'
  },
  {
    id: 'roa',
    name: 'ROA',
    cls: 'quality',
    sign: 1,
    formula: '总资产收益率 = 净利润 / 总资产',
    source: '财务层 `netProfit` ÷ `totalAssets`',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**（`fundamentals.isKnownAt`）。✅ 数据源已通。' +
      '❌ **验证未通过**（裁剪 IC −0.0090，t=−1.77）。ROA 的杠杆 distortions 小于 ROE，跨行业可比性更好 —— 若只能拿一个质量指标，优先 ROA。'
  },
  {
    id: 'grossMargin',
    name: '毛利率',
    cls: 'quality',
    sign: 1,
    formula: '(营收 − 营业成本) / 营收',
    source: '财务层 `grossMargin`（东财 XSMLL）',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**。✅ 数据源已通（⚠️ 金融业不报毛利率，实测 000001 为 `undefined` ⇒ 缺失而非 0）。' +
      '❌ **验证未通过**（裁剪 IC −0.0066，t=−1.75）。' +
      '⚠️ 行业差异极大（白酒 ~90%、零售 ~20%），**必须行业中性化后才可横截面比**。' +
      '⚠️ **实测 lg(总资产) 与行业共线** ⇒ 毛利率这类行业差异极大的因子，中性化效果最不可信。'
  },
  {
    id: 'debtRatio',
    name: '资产负债率',
    cls: 'quality',
    sign: -1,
    formula: '总负债 / 总资产',
    source: '财务层 `debtRatio`（东财 ZCFZL）',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**。✅ 数据源已通。❌ **验证未通过**，' +
      '且**三版 IC 不同号**（原始 −0.0025 /裁剪 −0.0007 / RankIC +0.0056）⇒ 结论由尾部驱动，不可用。' +
      '⚠️ 银行/保险天然高杠杆（90%+ 是常态），拿它跟制造业比是错的 —— **必须按行业分别取分位数**，不能全池统一。'
  },
  {
    id: 'accrual',
    name: '应计利润',
    cls: 'quality',
    sign: -1,
    formula: '(净利润 − 经营现金流) / 总资产。衡量盈余质量',
    source: '财务层 `(netProfit − ocf) / totalAssets`',
    onMissing: 'nan',
    caveat: '⚠️ **必须按 `noticeDate <= 决策日` 取值**（`netProfit` 与 `ocf` 都取同一份已披露报告，不能一个用一个不取）。' +
      '✅ **数据源已通，且是唯一通过因子层全部门槛的因子**（2026-10-10）：' +
      '裁剪 IC +0.0110(t=3.85，5日) / +0.0213(t=3.26，20日)，四档单调 3/3，Holm 校正后仍显著，' +
      '两段（2020-04~2023-12 / 2024-01~2026-08）同向且 t 均 >2。' +
      '❌ **但增量检验已做，结论是「无增量，不得进排序」**（`reports/fund-increment-20261009230525.md`）：' +
      '与线上 `techCompositeIC` 共线性仅 −0.0109（高度独立，不是信息重复），' +
      '但强度相当（IC_IR 0.2282 vs 技术分 0.1810）⇒ 线性加权后 IC 从 0.0236 只到 0.0238，' +
      '配对差 t=0.09（p=0.93）**离显著极远**。' +
      '⚠️ **教训：「单独有区分度」推不出「加进工具会更好」** —— 项目此前混淆过三次。' +
      '⚠️ 符号：`sign = −1`，因为「值大 = 利润靠会计假设而非现金 = 差股票」（Sloan 1996 应计异象）。'
  },

  /* ───────────── 质量类 · 股权质押（2026-10-11 新增，价格之外的第三类数据源）───────────── */
  {
    id: 'pledgeRatio',
    name: '质押比例%',
    cls: 'quality',
    sign: -1,
    formula: '质押股数 ÷ 总股本 × 100。股东质押的股份占公司总股本的比例',
    source: '`_cache/pledge`（东财 `RPT_CSDC_LIST`，**中结算周频快照**，2014-03-07 起）',
    onMissing: 'nan',
    caveat: '❌ **2026-10-11 实测未通过，且方向不可信**。四档差 h=5/10/20 = −0.065 / −0.113 / −0.147pp（全为负，' +
      '看起来方向对），但**三版 IC 不同号**（裁剪 IC −0.0042 / RankIC +0.0031）⇒ **由极值主导**，方向判断作废。' +
      '条件判据也不合逻辑：下跌日 IC **+0.0137**（正）、上涨日 IC **−0.0281**（负），' +
      '即「高质押比例在下跌日反而更好」—— 判断为**与公司规模共线**造成的假象（大公司质押比例绝对值可能更高，' +
      '而大公司在下跌日更抗跌），中性化没拆干净。' +
      '❌ **不进 `recommend.ts` 排序，也不作风险提示**（条件判据方向错 ⇒ 连风险提示都不能用）。' +
      '⚠️ **周频快照、无公告日**：数据只有 `TRADE_DATE`（每周五），取值滞后上界 10 天。' +
      '⚠️ 报告：`reports/pledge-factor-20261011162155.md`。'
  },
  {
    id: 'pledgeChange',
    name: '质押比例周变化',
    cls: 'quality',
    sign: -1,
    formula: '本期质押比例 − 上一期快照的质押比例。上升 = 股东资金压力恶化',
    source: '`_cache/pledge` 前后两期快照相减',
    onMissing: 'nan',
    caveat: '❌ **2026-10-11 实测未通过**（唯一一个三版 IC 同号的质押因子 h=10：裁剪 IC −0.0032，t=−2.33，' +
      '但四档差只有 −0.066pp 且档差 t=−1.39 不显著）。' +
      '两段纪律：探索段 t=−2.28 / 确认段 t=−0.62 ⇒ **确认段方向消失**。' +
      '条件判据也全不过（下跌日 IC 都在 −0.001~−0.004，t 不显著）⇒ **无增量、无风险提示价值**。' +
      '❌ **不进 `recommend.ts` 排序，也不作风险提示**。' +
      '⚠️ 这个结果的正面意义：它反证了「10 天取值滞后不会造成大问题」—— 若滞后有害，周变化本身应该有信号。' +
      '⚠️ 报告：`reports/pledge-factor-20261011162155.md`。'
  },
  {
    id: 'repayCover',
    name: '回购覆盖度',
    cls: 'quality',
    sign: 1,
    formula: '回购余额 ÷ 质押市值。已消化的质押压力占当前质押规模的比例',
    source: '`_cache/pledge`（东财 `RPT_CSDC_LIST`，周频快照）',
    onMissing: 'nan',
    caveat: '⚠️ **2026-10-11：本项目目前最接近可用的「价格之外」因子，但卡在强度层**。' +
      '✅ **因子层三档全过**（⚠️ **2026-10-14 更正：自相关修正后确认段全部掉出 2**，见文末）：' +
      '探索段 IC 0.0169/0.0238/0.0357（t=6.14/5.86/6.08）、' +
      '确认段 IC 0.0212/0.0253/0.0309（原始 t=3.90/3.08/2.55）—— 原始口径下两段同向为正 + 两段 t>2，' +
      '且档差 +0.299/+0.503/+0.904pp **随窗口拉长而增强**（不是衰减）。' +
      '✅ **增量层三档全过**：对 `techCompositeIC` 的配对差 ΔIC = +0.0007/+0.0010/+0.0019，配对 t = 5.19/4.83/5.03。' +
      '❌ **卡点：强度层 IC_IR = 0.1324/0.1710/0.2392 < 门槛 0.2715**' +
      '（2026-10-14 口径统一后为 **0.3172**，差距更大；三种口径下都判不过）。' +
      '⚠️⚠️ **2026-10-11 后续实测（`reports/ic-autocorr-20261011164004.md`）把两个可能的辩护都否掉了**：' +
      '① 「自相关修正后门槛会降更多从而过关」—— **错**。修正对技术分与因子**同向近似同比例**' +
      '（技术分 h=5：IR 0.2115→0.1011；因子：0.1324→0.0579），**比值不变** ⇒ ' +
      '**自相关修正救不了任何一个卡在强度层的因子**（含限售解禁），不要再抱这个期望。' +
      '② 「门槛 0.2715 口径有问题」—— **确实有 bug，但方向对因子更不利**：' +
      '门槛基准 0.1810 是**探索段**，而因子 IR 是**全样本**（实测 0.2115）⇒ ' +
      '**门槛被系统性压低 16.8%**，同口径门槛应为 **0.3172** ⇒ 按此差距是 **−58%**（不是 −12%）。' +
      '⇒ **三种口径下都判「不过」⇒ 结论稳健**，且是**真实差距**，不是口径假象。' +
      '❌ **不允许进 `recommend.ts` 排序**（登记为「已验证但暂不进排序」，与 `限售解禁` 同类）。' +
      '✅ **2026-10-14 这一审做完了**（算法唯一实现 `scripts/nw-t.mjs`，复核报告 `reports/bar-parity-*.md`）：' +
      '确认段三条 t 修正后 **1.80 / 1.52 / 1.36 —— 全部掉出 2**' +
      '（同一批里 `质押比例%` 5日/10日、`质押比例周变化` 10日、`质押笔数` 5日 也从「过 2」掉出）。' +
      '⇒ **「因子层三档全过」不再成立**：卡点从「只有强度层」变成「**因子层（确认段）+ 强度层**」，' +
      '但「不进排序」的裁决不变（理由更硬，不是更软）。' +
      '⚠️ 报告：`reports/pledge-factor-20261011162155.md`。'
  },
  {
    id: 'pledgeDealNum',
    name: '质押笔数',
    cls: 'quality',
    sign: -1,
    formula: '涉及的质押交易笔数。质押分散度 / 笔数压力代理',
    source: '`_cache/pledge`（东财 `RPT_CSDC_LIST`，周频快照）',
    onMissing: 'nan',
    caveat: '❌ **常规三重判据全不过**（因子层 ✘ / 强度层 ✘ / 增量层 ✘，两段同向也不满足）。' +
      '✅ **但条件判据 3/3 全过**（2026-10-11 新增判据）：' +
      '下跌日 IC = **−0.0349（t=−14.68）/ −0.0311（t=−8.50）/ −0.0247（t=−5.30）**，' +
      '上涨日 IC = +0.0202/+0.0138/+0.0009（h=20 时 t 只剩 0.18 ⇒ 完全消失）。' +
      '⇒ 形状是「**上行时无害、下行时有害**」—— 典型的**风险属性**。' +
      '⚠️ **这就是为什么必须用条件判据**：常规平均收益下正负抵消到接近 0 ⇒ **必然判「无效」**，' +
      '而那是**判据的错，不是因子的错**（等价于问「安全气囊能提高车速吗」）。' +
      '⚠️ **正确用途是风险提示，不是排序因子**：个股页显示「该股质押 N 笔，下跌行情历史表现弱于同池」。' +
      '⚠️ 报告：`reports/pledge-factor-20261011162155.md` 第七节。'
  },

  /* ───────────── 动量类 ───────────── */
  {
    id: 'chg60d',
    name: '60日涨跌幅',
    cls: 'momentum',
    sign: 1,
    formula: '过去 60 个交易日累计收益率 %',
    source: 'StockRow.chg60d（K线计算）',
    onMissing: 'nan',
    caveat: '❌ **已验证为不可用**（项目最严格口径：中性化 + 极端值裁剪 + 按决策日聚类，**聚类 t = 1.290 < 2**，四档不单调）。' +
      '这一条是「价格里榨不出东西」这个项目级结论的**主要证据**。列在这里是为了完整，**不是为了用**。'
  },
  {
    id: 'mom12_1',
    name: '12-1月动量',
    cls: 'momentum',
    sign: 1,
    formula: '过去 12 个月收益率**剔除最近 1 个月**（文档口径：剔除最近 1 个月的中期截面收益）',
    source: '需从 K线计算（`mom12_1(bars, idx)` 已实现）',
    onMissing: 'nan',
    caveat: '✅ 计算已实现（需 250 根 bar）。❌ **2026-10-10 未纳入本轮检验** —— ' +
      '本轮只验了 9 个基本面因子，动量类仍沿用项目既有结论（无稳定预测力）。' +
      '⚠️ 剔除最近 1 个月是为了避开短期反转效应 —— 这是学术界的标准做法，**不要用 12 个月整段**。'
  },

  /* ───────────── 波动率类 ───────────── */
  {
    id: 'histVol20',
    name: '20日历史波动率',
    cls: 'volatility',
    sign: -1,
    formula: '日收益率标准差 × sqrt(250)，年化 %',
    source: '需从K线计算（`histVol20(bars, idx)` 已实现）',
    onMissing: 'nan',
    caveat: '⚠️ **未验证**（计算已实现，本轮未纳入检验）。高波动 ≠ 高收益。A 股实证上高波动股长期跑输（投机性溢价反向）。但**波动率与市值、行业强相关**，必须中性化后才可用。'
  },
  {
    id: 'ivol',
    name: '特异波动率 IVOL',
    cls: 'volatility',
    sign: -1,
    formula: '对市场回归后的残差波动率（文档：特异波动率 = 对市场回归残差波动）',
    source: '需市场指数 + K线（`ivol(bars, mkt, idx)` 已实现）；指数序列已于 2026-10-12 落盘 `_cache/index-kline`',
    onMissing: 'nan',
    caveat: '⚠️ **未验证**（计算已实现，**未纳入任何一轮检验**）。' +
      '⚠️ **2026-10-17 更正**：原写「缺指数序列未实跑」**已过时** —— 上证指数 `000001` / 深证成指 `399001` / ' +
      '创业板指 `399006` 三份长历史已于 **2026-10-12** 落盘于 `_cache/index-kline`（`scripts/fetch-index-kline.mjs`）' +
      '⇒ **缺的是检验，不是数据**。IVOL 比总波动率更干净（剔掉了市场beta），代价是多一条数据链。'
  },

  /* ───────────── 流动性类 ───────────── */
  {
    id: 'turnover',
    name: '换手率',
    cls: 'liquidity',
    sign: 1,
    formula: '成交量 / 流通股本',
    source: 'StockRow.turnover（腾讯报价快照，单位 %）',
    onMissing: 'nan',
    caveat: '⚠️ **未验证**（本轮只验基本面因子，流动性类未纳入）。双刃剑：换手高 = 流动性好（好），也 = 投机性强（坏）。**它更可能被当作「风险」而非「机会」**，方向要看市场环境。'
  },
  {
    id: 'amount',
    name: '成交额',
    cls: 'liquidity',
    sign: 1,
    formula: '当日成交金额（元）',
    source: 'StockRow.amount（腾讯报价快照）',
    onMissing: 'nan',
    caveat: '⚠️ **未验证**。⚠️ **规模因子，与市值高度共线**。⚠️ 它同时是「流动性好」和「大盘股」的代理 —— 中性化时若不剥离规模，会把它误当成 alpha。'
  },
  {
    id: 'amihud',
    name: 'Amihud 非流动性',
    cls: 'liquidity',
    sign: -1,
    formula: '|日收益率| / 成交额，衡量单位成交额推动的价格幅度（文档：冲击成本代理）',
    source: '需 K线 + 成交额（`amihud(bars, idx)` 已实现）',
    onMissing: 'nan',
    caveat: '⚠️ **未验证**。⚠️ long-kline 无成交额字段，实现里用 `volume × close` 作代理 —— **那是成交额不是市值，别混用**。' +
      '**值越大越难成交** —— 学术上与收益率负相关，但 A 股实证弱。'
  }
];

/* ══════════════════════════════════════════════════════════════════
 * 计算：从 K 线与快照算因子值
 * ══════════════════════════════════════════════════════════════════ */

/** 年化波动率（%）：日收益标准差 × sqrt(250) */
export function histVol20(bars: KlineBar[], uptoIdx: number): number {
  if (uptoIdx < 20) return NaN;
  const rets: number[] = [];
  for (let i = uptoIdx - 19; i <= uptoIdx; i++) {
    const a = bars[i - 1];
    const b = bars[i];
    if (!(a.close > 0) || !(b.close > 0)) continue;
    rets.push(b.close / a.close - 1);
  }
  if (rets.length < 20) return NaN;
  const m = rets.reduce((x, y) => x + y, 0) / rets.length;
  const v = rets.reduce((x, y) => x + (y - m) * (y - m), 0) / (rets.length - 1);
  return Math.sqrt(v) * Math.sqrt(250) * 100;
}

/** N 日涨跌幅 %（含 N=60 项目已有的口径） */
export function chgND(bars: KlineBar[], uptoIdx: number, n: number): number {
  if (uptoIdx < n) return NaN;
  const a = bars[uptoIdx - n];
  const b = bars[uptoIdx];
  if (!(a.close > 0)) return NaN;
  return (b.close / a.close - 1) * 100;
}

/** 12-1 月动量（剔除最近 1 个月，%）。约 250 − 21 个交易日。 */
export function mom12_1(bars: KlineBar[], uptoIdx: number): number {
  const BACK = 250;
  const SKIP = 21;
  if (uptoIdx < BACK) return NaN;
  const a = bars[uptoIdx - BACK];
  const b = bars[uptoIdx - SKIP];
  if (!(a.close > 0) || !(b.close > 0)) return NaN;
  return (b.close / a.close - 1) * 100;
}

/** 特异波动率：对市场做OLS 后残差的标准差，年化 % */
export function ivol(bars: KlineBar[], mkt: KlineBar[], uptoIdx: number, win = 60): number {
  if (uptoIdx < win || mkt.length < uptoIdx) return NaN;
  const rs: number[] = [];
  const rm: number[] = [];
  for (let i = uptoIdx - win + 1; i <= uptoIdx; i++) {
    const p = bars[i - 1], q = bars[i];
    const mp = mkt[i - 1], mq = mkt[i];
    if (!(p.close > 0) || !(q.close > 0) || !(mp.close > 0) || !(mq.close > 0)) continue;
    rs.push(q.close / p.close - 1);
    rm.push(mq.close / mp.close - 1);
  }
  if (rs.length < win) return NaN;
  const mx = rm.reduce((a, b) => a + b, 0) / rm.length;
  const my = rs.reduce((a, b) => a + b, 0) / rs.length;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < rs.length; i++) { sxy += (rm[i] - mx) * (rs[i] - my); sxx += (rm[i] - mx) ** 2; }
  if (sxx === 0) return NaN;
  const beta = sxy / sxx;
  const resid = rs.map((r, i) => r - my - beta * (rm[i] - mx));
  const m = resid.reduce((a, b) => a + b, 0) / resid.length;
  const v = resid.reduce((a, b) => a + (b - m) * (b - m), 0) / (resid.length - 1);
  return Math.sqrt(v) * Math.sqrt(250) * 100;
}

/** Amihud 非流动性：|日收益率| / 成交额，取窗口均值 ×1e9 使量级可读 */
export function amihud(bars: KlineBar[], uptoIdx: number, win = 20): number {
  if (uptoIdx < win) return NaN;
  const xs: number[] = [];
  for (let i = uptoIdx - win + 1; i <= uptoIdx; i++) {
    const a = bars[i - 1], b = bars[i];
    const amt = (b.volume ?? 0) * b.close;      // 手 → 元的粗略代理
    if (!(a.close > 0) || !(b.close > 0) || !(amt > 0)) continue;
    xs.push(Math.abs(b.close / a.close - 1) / amt);
  }
  if (xs.length < win) return NaN;
  return mean(xs) * 1e9;
}

/* ══════════════════════════════════════════════════════════════════
 * 快照可得的因子
 * ══════════════════════════════════════════════════════════════════ */

const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;

/**
 * 从快照（StockRow）能直接算的因子。
 *
 * ⚠️ **契约（2026-10-09 修正的真 bug）**：
 * **返回对象的键集合必须恒定** —— 无论有没有 K 线，`histVol20` / `mom12_1` / `amihud`
 * 这三个键**必须存在**，拿不到就填 NaN。
 * 初版写成「有 bars 才put」，导致无 K 线时这些键**直接消失**，
 * 调用方拿到 `undefined` —— 而 `undefined` 在排序/比较里行为与 NaN 不一致
 *（`undefined < NaN` 为 false、JSON 序列化会丢键），是个会静默出错的坑。
 *
 * @param bars 该股 K 线（用于历史类因子）
 * @param idx 信号日在 bars 中的下标
 */
export function snapshotFactors(s: StockRow, bars?: KlineBar[], idx?: number): Record<string, number> {
  const out: Record<string, number> = {};
  const put = (id: string, v: number, onMissing: 'nan' | 'zero' = 'nan') => {
    out[id] = Number.isFinite(v) ? v : (onMissing === 'zero' ? 0 : NaN);
  };

  /* 价值 */
  put('pe', s.pe);
  put('pb', s.pb);

  /* 流动性 */
  put('turnover', s.turnover);
  put('amount', s.amount);

  /* 动量 */
  put('chg60d', s.chg60d);

  /* 需要 K 线的三个：**键必须始终存在**，无数据填 NaN */
  const hasBar = !!bars && bars.length > 0 && idx !== undefined && Number.isFinite(idx);
  put('histVol20', hasBar ? histVol20(bars as KlineBar[], idx as number) : NaN);
  put('mom12_1', hasBar ? mom12_1(bars as KlineBar[], idx as number) : NaN);
  put('amihud', hasBar ? amihud(bars as KlineBar[], idx as number) : NaN);

  return out;
}

/* ══════════════════════════════════════════════════════════════════
 * 可得性体检 —— 用来如实回答「哪些因子现在拿不到」
 * ══════════════════════════════════════════════════════════════════ */

export interface AvailabilityReport {
  total: number;
  /** 当前有数据源的因子 id */
  available: string[];
  /** 无数据源的因子 id */
  missing: string[];
  byClass: Record<FactorClass, { available: number; missing: number }>;
}

/**
 * 体检：按 `source === null` 判定可得性。
 * ⚠️ 只认 `source === null` 这一个判据 —— 不去猜「也许能算」，
 * 因为「看起来有其实算不出来」比「明确没有」更危险。
 */
export function checkAvailability(): AvailabilityReport {
  const available: string[] = [];
  const missing: string[] = [];
  const byClass = {} as AvailabilityReport['byClass'];
  for (const d of FACTOR_DEFS) {
    if (!byClass[d.cls]) byClass[d.cls] = { available: 0, missing: 0 };
    if (d.source === null) { missing.push(d.id); byClass[d.cls].missing++; }
    else { available.push(d.id); byClass[d.cls].available++; }
  }
  return { total: FACTOR_DEFS.length, available, missing, byClass };
}

/** 按定义的方向取值：sign=−1 的因子自动取相反数，让「越大越好」 */
export function orient(id: string, raw: number): number {
  const d = FACTOR_DEFS.find((x) => x.id === id);
  if (!d || !Number.isFinite(raw)) return NaN;
  return d.sign === 1 ? raw : -raw;
}