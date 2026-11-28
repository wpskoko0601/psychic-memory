/**
 * 因子判决台账 —— 「因子台账」页面的数据源（2026-10-12 建）
 *
 * ══════════════════════════════════════════════════════════════════
 * 【为什么有这个文件】
 * 想知道「某个因子现在到底是什么状态」，此前要同时翻两处：
 *   · `src/lib/factorLibrary.ts` —— 25 个因子的口径/方向/数据源（630 行）
 *   · `FACTOR-REGISTRY.md`       —— 验证结论账本（211KB / 3360 行）
 * 两处都翻不动，而且**判决藏在 caveat 的散文里**（一条 caveat 常有 10 行以上）。
 * ⇒ 本文件只做一件事：把 25 个因子的**判决**压成一张能一屏看完的表。
 *
 * 【纪律一：本表不许自己下结论】
 * 每行的 `verdict` / `note` / `report` 都必须**照抄** `factorLibrary.ts` 的 caveat
 * 或 `FACTOR-REGISTRY.md` 的结论原文，不许在此处重新判断一次 ——
 * 否则同一个因子会有两个判决来源（项目已因「同一件事两处实现算出不同数」吃过亏）。
 * 守卫：`scripts/audit.mjs` 的 **B29** 钉住「本表 id 集合 == FACTOR_DEFS 的 id 集合」，
 * 多一条少一条都会报警 —— 新因子登记了却没写判决，这里就过不去。
 *
 * 【纪律二：出处必须可查】
 * `report` 指向 `reports/` 下的真实文件名，B29 会**逐个断言文件存在**。
 * 空字符串 = 该报告已不在工作区（照实标「出处缺失」，不许编一个名字填上）。
 *
 * 【三层判据（项目口径，不是本文件发明的）】
 *   因子层 = 两段同向 + 两段 t>2 + 多重比较（Holm）校正后仍显著
 *   强度层 = IC_IR 够不够（不够 ⇒ 方向对也撑不起权重）
 *   增量层 = 加进现有技术分合成后，IC 有没有真的提升（配对检验）
 *   ⚠️ 「单独有区分度」推不出「加进工具会更好」—— 项目混淆过三次。
 * ══════════════════════════════════════════════════════════════════
 */

/** 单因子总判决 */
export type LedgerVerdict =
  /** ⚠️ 部分层过关、卡在某一层 ⇒ 已验证但暂不进排序 */
  | 'blocked'
  /** ⏳ 判了，但确认段样本量不足 ⇒ 既不能说通过也不能说无效 */
  | 'insufficient'
  /** ❌ 验证未通过 */
  | 'failed'
  /** ⏸ 算得出值，但还没验 */
  | 'untested'
  /** 🚫 连值都拿不到（数据源缺） */
  | 'nodata';

/** 单层判据结果。`na` = 该层未测 / 不适用（不许用 `pass` 冒充「没测」） */
export type LayerVerdict = 'pass' | 'fail' | 'na';

export interface FactorLedgerRow {
  /** 必须与 `factorLibrary.FACTOR_DEFS` 的 id 完全一致（B29 守） */
  id: string;
  verdict: LedgerVerdict;
  factor: LayerVerdict;
  strength: LayerVerdict;
  increment: LayerVerdict;
  /** 一句话判决（照抄原文结论，不许重新判断） */
  note: string;
  /** 当前在工具里的用途 */
  use: string;
  /** 判决日期 */
  date: string;
  /** 出处报告（相对项目根）；'' = 工作区里已找不到 */
  report: string;
}

export const LEDGER_VERDICT_CN: Record<LedgerVerdict, string> = {
  blocked: '卡在强度层',
  insufficient: '样本不足',
  failed: '未通过',
  untested: '未验证',
  nodata: '数据源缺'
};

/* 【2026-10-24 甲方调色板】原来这套是 Tailwind 默认色（#d97706/#a16207/#dc2626/#6b7280），
   不在八色之内 —— 统一换：负面判定=红 #FF5D52、待定/样本不足=金 #E0B64C、
   中性未检验=#A8B8D8、无数据=灰 #8A94A8。 */
export const LEDGER_VERDICT_COLOR: Record<LedgerVerdict, string> = {
  blocked: '#E0B64C',
  insufficient: '#E0B64C',
  failed: '#FF5D52',
  untested: '#A8B8D8',
  nodata: '#8A94A8'
};

export const LAYER_CN: Record<LayerVerdict, string> = {
  pass: '过',
  fail: '不过',
  na: '未测'
};

/**
 * 25 个已登记因子的判决。
 * 顺序与 `FACTOR_DEFS` 一致，便于人工对照。
 */
export const FACTOR_LEDGER: FactorLedgerRow[] = [
  /* ───────────── 价值类 ───────────── */
  {
    id: 'pe',
    verdict: 'insufficient',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note:
      '定向后四档差全为负（−0.162/−0.296/−0.396pp）；把 sign 翻转后探索段 t 显著（3.18/2.07），' +
      '但 TTM 需去年同期 + 去年年报两条记录，早期凑不齐 ⇒ 只有确认段 130 天可判，样本不足以支撑两段 t>2。' +
      '判「同向但样本不足」，**不是「无效」**；也绝不能当「买贵的」用（存续股偏差系统性夸大贵票）。',
    use: '未使用（亏损股 PE 为负，必须裁掉；不能单独用，须配 PB/PS 交叉验证）',
    date: '2026-10-11',
    report: 'reports/valuation-factor-20261011073130.md'
  },
  {
    id: 'pb',
    verdict: 'insufficient',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note:
      '定向后四档差全为负（−0.250/−0.407/−0.685pp），翻转后探索段 t=5.42/4.37/3.67 全过，' +
      '但确认段 t 只有 0.85/0.60/0.12 ⇒ 按两段纪律判不通过，原因是确认段样本不足。',
    use: '**PB>8 剔除**（落地结论：重放平均差 +0.420pp，远大于往返成本 0.202%，保留）—— ' +
      '**阈值 8 已于 2026-10-14 完成标定**（`FACTOR_REGISTRY` §二十三）：阈值 5/6/7/8/9/10/12 **七档全部成立**、' +
      '差 0.236~0.254pp **整段平坦**，θ=12 名义最优也只高 0.016pp（不够一条成本线）⇒ **维持 8**。',
    date: '2026-10-11',
    report: 'reports/filter-verdict-20261011190148.md'
  },
  {
    id: 'ps',
    /* ⚠️ 2026-10-13 由 `nodata` 改为 `untested` —— 原判定「连值都拿不到（数据源缺）」
     *   建立在**一句错话**上（见 note）。市值字段一直都在 ⇒ 它是「算得出值，但还没验」。 */
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note:
      '⚠️ **2026-10-13 更正**：原文写「`StockRow` 没有总市值字段 ⇒ 分母缺失，算不出来」——' +
      '**这句是错的**。`totalMv`（总市值，元）**自首次入库就在** `src/types.ts:23`，' +
      '且 `src/lib/screener.ts` 一直按「亿元」在用它（筛选预设「低估值蓝筹」的 `总市值>500亿` 条件就是它，' +
      '`screener.ts:88` 明确把 `totalMv` 折成亿元）。⇒ 市值可得、财务层有营收 ⇒ **本因子可算，是「未验」，不是「算不出来」**。' +
      '（重验须走确认段预注册，另立一轮。）⚠️ 别拿成交额当市值。',
    use: '无',
    date: '2026-10-13',
    report: ''
  },
  {
    id: 'pcf',
    verdict: 'untested', // 同 `ps`：理由不成立 ⇒ 未验（可算），见下
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note:
      '⚠️ **2026-10-13 更正**：随 `ps` 一并更正 —— 市值字段**存在**（`src/types.ts:23`），' +
      '原「缺市值 ⇒ 算不出来」的理由**不成立** ⇒ 归入「未验（可算）」。' +
      '⚠️ 它其实是「质量 + 价值」的混合口径，别当纯价值用。',
    use: '无',
    date: '2026-10-13',
    report: ''
  },
  {
    id: 'divYield',
    /* ⚠️ 2026-10-17：由 `nodata` 改为 `untested`。
     *   原判「连值都拿不到（数据源缺）」建立在**过时事实**上 —— 分红数据 2026-10-15 已接通、个股页已在展示。
     *   但「有数据源」≠「验证通过」：**正向口径（高股息=好）没做过收益检验**；
     *   做过的是避雷线（D1 低/零股息）框架且**已判否**（`FACTOR-REGISTRY` §三十三）
     *   ⇒ 落 `untested`（算得出值、未验证），不是 `failed`，也不是 `nodata`。 */
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note:
      '✅ **已接通 · 在产展示**（2026-10-15）：`在产股息率（快照口径，2026-10-15 接通）`，' +
      '源 = 东财 `RPT_SHAREBONUS_DET`（`PRETAX_BONUS_RMB` ÷ 10） ÷ 腾讯现价（`qt.gtimg.cn` 报价 field[3]）；' +
      '个股页展示，**纯展示：不进排序 / 不进风控 / 不参与任何打分**。' +
      '❌ 正向口径（`sign: +1`，高股息=好）**未验证**；⚠️ 已做的是**避雷线（D1 低/零股息剔除）**框架，' +
      '**判否、封卷**（探索段主判据窗 |t|=0.38；确认段 h=5 **+0.013pp / t=0.02 反向** ⇒ §3.3 判否，`FACTOR-REGISTRY` §三十三）' +
      '—— 判否的是 D1 剔除线，**不是**本因子的正向口径，不构成翻案依据（要追须另立卡、另预注册、另计 m）。',
    use: '个股页展示（纯展示：不进排序 / 不进风控 / 不参与打分）',
    date: '2026-10-17',
    report: ''
  },

  /* ───────────── 质量类 · 基本面 ───────────── */
  {
    id: 'netMargin',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '三版 IC 全部不同号（原始 +0.0027 / 裁剪 −0.0011 / RankIC −0.0065）⇒ 完全由尾部与幅度驱动，不可用。已计入多重比较 m=27。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  /* ───────────── 成长类 ───────────── */
  {
    id: 'revYoY',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '裁剪 IC −0.0044（t=−1.54），两段反向。⚠️ 同比的基期也必须当时已披露，否则是未来函数。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'profitYoY',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '裁剪 IC −0.0036（t=−1.41）。⚠️ 基期为负数时同比增长率数学上无意义，必须返回 NaN 而不是硬算。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'cagr',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '三版 IC 符号打架（原始 Pearson +0.0227 vs Spearman −0.0125），因子极度右偏（少数票几百个百分点）。⚠️ 要三年年报，早期样本严重不足；每只票可用年数不同，横截面上不可直接比。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'roe',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '裁剪 IC −0.0079（t=−1.88），三版同号但全为负 —— 定向后高分股收益反而更低。⚠️ 高杠杆会让 ROE 虚高；银行/地产不可比。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'roa',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '裁剪 IC −0.0090（t=−1.77）。杠杆扭曲小于 ROE、跨行业可比性更好 —— 若只拿一个质量指标，优先 ROA。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'grossMargin',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '裁剪 IC −0.0066（t=−1.75）。⚠️ 行业差异极大（白酒 ~90% vs 零售 ~20%），必须行业中性化；且实测 lg(总资产) 与行业共线 ⇒ 这类因子的中性化效果最不可信。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'debtRatio',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note: '三版 IC 不同号（原始 −0.0025 / 裁剪 −0.0007 / RankIC +0.0056）⇒ 结论由尾部驱动。⚠️ 银行/保险天然高杠杆（90%+），必须按行业分别取分位数。',
    use: '不进排序',
    date: '2026-10-10',
    report: ''
  },
  {
    id: 'accrual',
    verdict: 'blocked',
    factor: 'pass',
    strength: 'na',
    increment: 'fail',
    note:
      '**因子层唯一全过的因子**：裁剪 IC +0.0110(t=3.85, 5日) / +0.0213(t=3.26, 20日)，四档单调 3/3，Holm 校正后仍显著，两段同向且 t 均 >2。' +
      '但增量层做过了：与 `techCompositeIC` 共线仅 −0.0109（信息不重复），线性加权后 IC 只从 0.0236 到 0.0238，配对差 t=0.09(p=0.93) ⇒ **无增量**。' +
      '改进版再测 0/9 未通过，接入路线再次否定。',
    use: '不进排序（登记为「已验证但无增量」）',
    date: '2026-10-11',
    report: 'reports/fund-factor-improved-20261011062758.md'
  },

  /* ───────────── 质量类 · 股权质押（价格之外的第三类数据源）───────────── */
  {
    id: 'pledgeRatio',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note:
      '四档差全为负看着像方向对，但三版 IC 不同号（裁剪 −0.0042 / RankIC +0.0031）⇒ 由极值主导，方向判断作废。' +
      '条件判据也不合逻辑：下跌日 IC **为正**（+0.0137）⇒ 判为与公司规模共线造成的假象。',
    use: '不进排序，也不作风险提示（条件判据方向错 ⇒ 连风险提示都不能用）',
    date: '2026-10-11',
    report: 'reports/pledge-factor-20261011162155.md'
  },
  {
    id: 'pledgeChange',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note:
      '唯一三版 IC 同号的质押因子（h=10 裁剪 IC −0.0032, t=−2.33），但四档差只有 −0.066pp 且档差 t=−1.39 不显著；' +
      '两段纪律下确认段方向消失（t=−0.62）。正面意义：反证「10 天取值滞后不会造成大问题」。',
    use: '不进排序，也不作风险提示',
    date: '2026-10-11',
    report: 'reports/pledge-factor-20261011162155.md'
  },
  {
    id: 'repayCover',
    verdict: 'blocked',
    factor: 'pass',
    strength: 'fail',
    increment: 'pass',
    note:
      '**目前最接近可用的「价格之外」因子**。因子层三档全过（探索 t=6.14/5.86/6.08、确认 t=3.90/3.08/2.55），增量层三档全过（配对 t=5.19/4.83/5.03）。' +
      '⚠️ 2026-10-14 更正：确认段三条 t 经自相关修正后为 **1.80 / 1.52 / 1.36（全部掉出 2）** ⇒ 「因子层三档全过」不再成立，卡点含因子层确认段。' +
      '卡点：强度层 IC_IR = 0.1324/0.1710/0.2392 < 门槛 0.2715。' +
      '后续实测否掉了两个辩护 —— 自相关修正对技术分与因子同比例缩放（比值不变）救不了它；门槛基准口径确实有 bug，但修正后应为 0.3172 ⇒ 差距反而从 −12% 扩大到 −58%。三种口径下都判不过，是真实差距。',
    use: '不进排序（登记为「已验证但暂不进排序」，与限售解禁同类）',
    date: '2026-10-11',
    report: 'reports/ic-autocorr-20261011164004.md'
  },
  {
    id: 'pledgeDealNum',
    verdict: 'failed',
    factor: 'fail',
    strength: 'fail',
    increment: 'fail',
    note:
      '常规三重判据全不过。**但条件判据 3/3 全过**：下跌日 IC = −0.0349(t=−14.68)/−0.0311/−0.0247，上涨日 IC 到 h=20 时 t 只剩 0.18。' +
      '形状是「上行时无害、下行时有害」—— 典型的**风险属性**。常规平均收益下正负抵消 ⇒ 必然判无效，而那是判据的错不是因子的错。',
    use: '**风险提示**（个股页显示「该股质押 N 笔，下跌行情历史表现弱于同池」），不进排序',
    date: '2026-10-11',
    report: 'reports/pledge-factor-20261011162155.md'
  },

  /* ───────────── 动量类 ───────────── */
  {
    id: 'chg60d',
    verdict: 'failed',
    factor: 'fail',
    strength: 'na',
    increment: 'na',
    note:
      '项目最严格口径（中性化 + 极端值裁剪 + 按决策日聚类）下聚类 t = 1.290 < 2，四档不单调。' +
      '这一条是「价格里榨不出东西」这个项目级结论的**主要证据**。列在这里是为了完整，不是为了用。',
    use: '不进排序',
    date: '2026-10-09',
    report: ''
  },
  {
    id: 'mom12_1',
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note: '计算已实现（需 250 根 bar），但未纳入本轮检验 —— 本轮只验了 9 个基本面因子，动量类沿用既有结论（无稳定预测力）。⚠️ 必须剔除最近 1 个月，不要用 12 个月整段。',
    use: '无',
    date: '',
    report: ''
  },

  /* ───────────── 波动率类 ───────────── */
  {
    id: 'histVol20',
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note: '计算已实现，未纳入检验。高波动 ≠ 高收益（A 股实证上高波动股长期跑输）。⚠️ 波动率与市值、行业强相关，必须中性化后才可用。',
    use: '无',
    date: '',
    report: ''
  },
  {
    id: 'ivol',
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note: '计算已实现，但**未纳入任何一轮检验**。⚠️ **2026-10-17 更正**：原写「缺指数序列未实跑」**已过时** —— 上证 `000001` / 深成指 `399001` / 创业板指 `399006` 三份长历史已于 **2026-10-12** 落盘 `_cache/index-kline` ⇒ 缺的是检验，不是数据。比总波动率更干净（剔掉了市场 beta），代价是多一条数据链。',
    use: '无',
    date: '',
    report: ''
  },

  /* ───────────── 流动性类 ───────────── */
  {
    id: 'turnover',
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note: '未验证。双刃剑：换手高 = 流动性好（好），也 = 投机性强（坏）⇒ 更可能被当作「风险」而非「机会」，方向要看市场环境。',
    use: '无',
    date: '',
    report: ''
  },
  {
    id: 'amount',
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note: '未验证。⚠️ 规模因子，与市值高度共线；中性化时若不剥离规模，会把它误当成 alpha。',
    use: '无',
    date: '',
    report: ''
  },
  {
    id: 'amihud',
    verdict: 'untested',
    factor: 'na',
    strength: 'na',
    increment: 'na',
    note: '未验证。⚠️ long-kline 无成交额字段，实现里用 `volume × close` 作代理 —— 别跟市值混用。值越大越难成交，学术上与收益负相关，但 A 股实证弱。',
    use: '无',
    date: '',
    report: ''
  }
];

/**
 * 已否决的**研究方向** —— 不在 `FACTOR_DEFS` 里（不是"因子"，是"一条路"），
 * 所以不参与 B29 的 id 集合守卫，单独列出。
 *
 * 为什么值得单列：这些是「试过、走死了」的路，**避免重复劳动**。
 * 判据写在这里，下次有人（包括我）想再试，先看这里。
 */
export interface RejectedTrack {
  name: string;
  verdict: string;
  why: string;
  report: string;
}

export const REJECTED_TRACKS: RejectedTrack[] = [
  {
    name: '技术分甜区 60~89',
    verdict: '已撤销',
    why: '样本外甜区 +0.087% ＜ 全信号 +0.166%；被掐掉的 ≥90 反而最好（+0.213%）。分档 × 年代形状不稳定（t≈1.3）。',
    report: ''
  },
  {
    name: '股东户数因子',
    verdict: '已判否（检验不成立）',
    /* ⚠️ 2026-10-18 更正（H3）：原文「数据源判死 / 数据源本身不可用」一句话背了两个含义 ——
     *   把「**数据拿不到**」与「**拿到了但检验不成立**」混成一句。实测数据源是**可得**的
     *   （`_cache/holder-num` 884 只 / 81,191 条 / 14 年，披露日 100% 齐全），失败在检验。
     *   ⇒ 拆成两句写，判决值不升（仍是判否），真要重试必须另立卡换判据/换度量。 */
    why: '**数据可得，失败在检验**（两件事分开记）：' +
      '① 可得性 —— 已落盘 `_cache/holder-num` **884 只 × 81,191 条 × 14 年（2013–2026）**，' +
      '`noticeDate` 披露日 **81,191/81,191 = 100% 齐全**，可做防前视验证；' +
      '② 检验结论 —— 三重判据 **0/9 全灭**、三版 IC **9 个组合里 7 个不同号**、强度层最高 0.2092 未达门槛、' +
      '披露滞后 p25 仅 5 天（信息几天内被消化）⇒ **判否**。' +
      '⚠️ 别读成「拿不到数据」；要重试须另立卡、换判据或换度量、另预注册，不得直接复用本节结论。',
    report: ''
  },
  {
    name: '限售解禁因子',
    verdict: '有信号但未达门槛',
    why: '与 `repayCover` 同类：卡在强度层。⚠️ 自相关修正救不了（同比例缩放，比值不变）；' +
      '⚠️ **2026-10-14 门槛口径统一**（`FACTOR_REGISTRY` §二十四）：门槛基准由「探索段 0.1810」改为**同口径全样本**' +
      ' 0.2132 ⇒ 门槛 0.2715 → **0.3198**（更严、结论不放松），解禁强度层由 7/12 降为 **4/12**。',
    report: ''
  },
  {
    name: 'ML 路线',
    verdict: '已判决',
    why: '见 `FACTOR-REGISTRY.md` 四l。',
    report: ''
  },
  {
    name: 'ARIMA / GARCH 预测',
    verdict: '已补跑',
    why: '见 `FACTOR-REGISTRY.md` 四q。',
    report: ''
  },
  {
    name: '策略自动调参',
    verdict: '已停用',
    why: '判定为「一台过拟合机器」，2026-10-08 主动撤下。',
    report: ''
  },
  {
    name: '19 条规矩',
    verdict: '已删除',
    why: '逐条实测后按甲方指令删除（三条实测理由，不是「不喜欢」）。',
    report: ''
  }
];

/* ══════════════════════════════════════════════════════════════════════
 * 风险层判决（**不是因子**，是"风控参数怎么定"的判决）
 *
 * 【为什么单列一块】因子台账记的是「**选股**用的因子」；而"情绪档位 → 风控预算"
 * 改的是**仓位与止损**，不参与选股排序 ⇒ 混进 `FACTOR_LEDGER` 会让"25 个因子"的口径变糊。
 * 但它同样**必须有出处、必须有判决** —— 所以单列一张，判据格式与因子台账一致。
 * ══════════════════════════════════════════════════════════════════════ */
export interface RiskLedgerRow {
  id: string;
  verdict: 'pass' | 'fail' | 'insufficient';
  /** 落地结论（人话，写清方向与数字） */
  use: string;
  /** 实测口径与关键数字 */
  evidence: string;
  /** 明确的限制（不许淡化） */
  limit: string;
  date: string;
  report: string;
}

export const RISK_LEDGER: RiskLedgerRow[] = [
  {
    id: 'regime_budget',
    verdict: 'pass',
    use:
      '**情绪档位 → 风控预算自适应**：单只上限 / 最多持有 / 总风险预算 三项按五档自动取值，' +
      '方向 = **越冷越给（冰点 0.20/10/0.08）· 越热越收（亢奋 0.10/5/0.025）**；' +
      '中间档（发酵期）取 `DEFAULT_RISK_RULES` 现值作锚点（0.15/8/0.05）⇒ 存量行为不变。',
    evidence:
      '10.5 万笔逐笔（1996-08~2026-08，1168 只），按 `sentimentOf` 阈值分五档，' +
      '统计「相对同池等权闭眼买」的超额（次日开盘买→持5日收盘卖→扣 0.202%）：' +
      '冰点 +1.907pp / 修复 +0.136pp / 发酵 −0.363pp / 高潮 −0.944pp / 亢奋 −1.412pp。' +
      '**单调递减**，跨度 **+3.319pp**（> 成本 0.202%），探索段与确认段两段同向 5/5 ⇒ 三条判据全过。',
    limit:
      '① 样本 = **今天存续的 1168 只**跨 30 年 ⇒ 幸存者偏差极重，只能比"哪一档更好"，不能当"能赚多少"；' +
      '② +1.907pp 是**相对超额**不是绝对收益 —— 冰点期闭眼买大概率仍是负收益，只是"跌得比基准少"；' +
      '③ 「指数相对 MA20」这一维**已单独验过，是噪音**（抹平档位后边际差仅 −0.053pp，档位内 3/5 方向不一致）' +
      '⇒ 「双指标取保守值」**判定不加**（`probe-regime2.mjs`）；' +
      '④ **出票开关的冲突已裁决**（`FACTOR_REGISTRY` §二十二，2026-10-14）：**维持 `sentimentOf.topN=0`** —— ' +
      '冰点期出票的**绝对**收益 ≈ 0（探索段日均 −0.112%、t=−0.71）、回撤**更深**（MDD 85.4% vs 不筛档位 78.0%）、' +
      '年代不稳（三个年代桶仅 1 桶为正）⇒ 本行那条「冰点超额最高 +1.907pp」是**避损参照**（风险预算的依据），' +
      '**不是入场信号**。两条链分家：出票纪律按当日实测**即时**判定，风险档位按防抖确认后才切换。',
    date: '2026-10-12',
    report: 'scripts/probe-regime.mjs'
  }
];
