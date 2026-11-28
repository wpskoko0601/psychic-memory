/**
 * regimeConfig.ts —— **情绪档位 → 风险预算自适应**（2026-10-12 建）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这个文件解决什么】
 *
 * 风控页那三个参数（单只上限 / 最多持有 / 总风险预算）此前是**手填的死数**——
 * 不管你今天是普跌还是普涨，风控旋钮纹丝不动。本文件让它们**跟着市场档位转**。
 *
 * ⚠️ **不换选股逻辑、不换信号** —— 只让风控层动。错了随时能回滚（改 `ENABLED` 一个字）。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【映射表的方向 —— 实测推翻直觉，这是本文件最值钱的一段】
 *
 * 方案初稿（外部给的那版）写的映射是 **「冷=空仓、热=重仓」**（冰点 0%预算、强势 15%）。
 * **我们把它验了，结论是反的。**
 *
 * `scripts/probe-regime.mjs`（10.5 万笔逐笔、1996-08~2026-08、1168 只样本）实测
 * **各档「相对同池等权」的超额**（口径：次日开盘买→持5日收盘卖→扣 0.202%）：
 *
 * | 档位 | 超额 | 探索段 | 确认段 |
 * |---|---|---|---|
 * | ❄️ 冰点期（占比<30%） | **+1.907pp** | +1.980 | +1.252 |
 * | 🌧️ 修复期（30~45%） | +0.136pp | +0.107 | +0.334 |
 * | ⛅ 发酵期（45~60%） | −0.363pp | −0.391 | −0.164 |
 * | ☀️ 高潮期（60~75%） | −0.944pp | −0.987 | −0.699 |
 * | 🔥 亢奋期（≥75%） | **−1.412pp** | −1.475 | −0.395 |
 *
 * - **单调递减**（越冷越强），跨度 **+3.319pp**，远超往返成本 0.202%
 * - **探索段与确认段两段同向**（5/5 档符号一致）
 * ⇒ 按项目判据**三条全过** ⇒ **档位有区分度，方向是「越冷越强」**。
 *
 * ⚠️ **一个必须明说的限制**：样本池 = 今天存续的 1168 只，跨 30 年 ⇒ **幸存者偏差极重**，
 *   所有正数都偏乐观。可用来**比哪一档更好**，**不能当「能赚多少」用**。
 *   且「冰点期 +1.9pp」有相当部分来自「普跌时基准更跌」的**分母效应**，
 *   不代表冰点期闭眼买就能赚 —— 它只说明**冰点期相对基准更值得出手**。
 *
 * ⇒ **结论落到映射上**：冷的时候敢拿（预算高）、热的时候收手（预算低）。
 *   这与「冰点期空仓」的旧直觉**相反** —— 但旧直觉从没被验过，这条验过了。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【防抖（关键，方案提的这条是对的）】
 *
 * 现状：档位**每次刷新即时判定**，市场在临界值（如上涨占比 29%↔31%）附近波动时
 * 会一天来回跳，风控参数跟着抖 ⇒ 用户按昨天档位下的单，今天参数全变。
 *
 * 规则（本文件实现）：
 *   ① **连续 N 天满足新档条件才切换**（默认 `CONFIRM_DAYS = 2`）
 *   ② **降级（转冷）比升级（转热）多要求一天**（3 天 vs 2 天）—— 转冷是风险信号，
 *      多要一天是为了**少被单日波动骗**：早一天切过去会白收一次预算。
 *      ⚠️ 方向词按**档位序号**说（序号变小 = 降级 = 往冰点走），与用户口径一致；
 *        本节早期写成「升级（转冷）」，措辞是反的，已改 —— **天数与行为一个字没动**。
 *   ③ 待确认期间**沿用旧档**（不是"取保守"，是"不抖"）
 *
 * ⚠️ 防抖需要**跨日记忆** ⇒ 落在 localStorage（键 `ss_regime_hist_v1`），只存最近 10 天档位与计数。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【双指标取保守值 —— 方案提的这条，已用数据**否决**，不是"没做"】
 *
 * 方案说：上涨占比 22%（冰点）但涨停 44 家（局部赚钱），应「双指标取更悲观的」。
 *
 * `scripts/probe-regime2.mjs` 做了二维分块（10.5 万笔，档位 × 指数MA20），实测：
 *
 * | 档位 | 指数在MA20上 | 指数在MA20下 | 上−下 |
 * |---|---|---|---|
 * | ❄️ 冰点期 | +2.447pp | +1.374pp | **+1.073pp** |
 * | 🌧️ 修复期 | +0.108pp | +0.192pp | −0.084pp |
 * | ⛅ 发酵期 | −0.362pp | −0.367pp | +0.006pp |
 * | ☀️ 高潮期 | −0.946pp | −0.939pp | −0.007pp |
 * | 🔥 亢奋期 | −1.264pp | −1.796pp | +0.532pp |
 *
 * - **抹平档位后，指数维度边际差只有 −0.053pp**（MA20上 −0.339 vs MA20下 −0.287）
 *   ⇒ 远小于往返成本 0.202% ⇒ **这一维整体是噪音**
 * - 档位内「上 > 下」只成立 **3/5**（修复期、高潮期反向）
 * - 档位内 |上−下| ≥ 成本 的只有 **2/5**（冰点、亢奋）
 * ⇒ 按项目判据 **两条不过** ⇒ **不该加进判档**。
 *
 * ⚠️ 冰点档那 +1.073pp 看着诱人，但**单档显著 = 多重比较问题**：
 *   5 个档位挑出最亮的一个，等于试了 5 次只报最好那次。
 *   本项目 `SELECTION-CRITERIA.md` 第 6 条（多重比较校正）明确禁止这种读法。
 *
 * ⇒ **本版保持单指标**（只认上涨占比），与现有 `sentimentOf` 口径完全一致，零新增假设。
 *    「双指标」不列入待验证清单 —— **它已经验过，结论是「不加」**。
 *    若将来要再加维度（涨停家数 / 成交额 / 北向），按 `probe-regime2.mjs` 的二维分块法重验。
 */
import type { RiskRules } from './risk';
import { budgetAtPctl, contrarianFactorOf } from './sentimentCurve';

/* ------------------------------------------------------------------ *
 * 档位定义 —— **必须与 `recommend.ts` 的 `sentimentOf` 阈值逐字一致**
 * ⚠️ 改这里必须同改 `sentimentOf`，否则「荐股页显示冰点、风控页按修复算」= 两页打架。
 * ------------------------------------------------------------------ */

export type Regime = 'freeze' | 'repair' | 'warm' | 'hot' | 'froth';

export const REGIME_CN: Record<Regime, string> = {
  freeze: '冰点期',
  repair: '修复期',
  warm: '发酵期',
  hot: '高潮期',
  froth: '亢奋期'
};

export const REGIME_ICON: Record<Regime, string> = {
  freeze: '❄️',
  repair: '🌧️',
  warm: '⛅',
  hot: '☀️',
  froth: '🔥'
};

/** 档位序（0 = 最冷）—— 防抖的「升级/降级」按这个比 */
export const REGIME_ORDER: Regime[] = ['freeze', 'repair', 'warm', 'hot', 'froth'];

/** 按上涨占比定档 —— **逐字照抄 `recommend.ts:sentimentOf` 的阈值链** */
export function regimeOfUpRatio(upRatio: number): Regime {
  if (!Number.isFinite(upRatio)) return 'warm'; // 数据不足按 warm（与 sentimentOf 同）
  if (upRatio < 30) return 'freeze';
  if (upRatio < 45) return 'repair';
  if (upRatio < 60) return 'warm';
  if (upRatio < 75) return 'hot';
  return 'froth';
}

/** 各档的**上边界**（上涨占比 %）—— 与 `regimeOfUpRatio` 的阈值链**同一组数**，
 *  这里只是让界面能算「距下一档还差几个点」，不允许另起一套数。 */
export const REGIME_UP_BOUND: Record<Regime, number | null> = {
  freeze: 30,
  repair: 45,
  warm: 60,
  hot: 75,
  froth: null // 无上限：再热也还是亢奋期
};
/** 往「更热」一档的邻居（界面文案用；froth 已到顶为 null） */
export const REGIME_UP_NEXT: Record<Regime, Regime | null> = {
  freeze: 'repair',
  repair: 'warm',
  warm: 'hot',
  hot: 'froth',
  froth: null
};

/* ------------------------------------------------------------------ *
 * 映射表 —— 方向来自实测（越冷越强），数字取项目既有默认值的**档位化**
 *
 * ⚠️ 数字怎么来的（不许拍）：
 *   · `maxPerStock` / `maxTotalRisk` / `maxPositions` 的**中位档（发酵期）取
 *     `DEFAULT_RISK_RULES` 的现值**（0.15 / 0.05 / 8）—— 存量行为不变，用户无感
 *   · 冷档往上调、热档往下调，**按实测跨度的比例分配**（+3.319pp 跨度分 4 段）
 *   · `warm` 档是**锚点**：它必须等于现值，否则"改了之后默认行为变了"
 * ------------------------------------------------------------------ */

export interface RegimeBudget {
  /** 单只上限（占总资金比例，0~1） */
  maxPerStock: number;
  /** 最多同时持有只数 */
  maxPositions: number;
  /** 总风险预算（占总资金比例，0~1） */
  maxTotalRisk: number;
  /**
   * 本档位是否**出全市场新票**。
   *
   * ⚠️⚠️ **这一栏与外部方案冲突，冲突已解，理由必须读完**：
   *
   * 方案要求「冰点/弱势停票」（冰点 `emitStocks=false` ⇒ 空仓）。
   * 但那版方案**没有数据支撑** —— 而实测数据是**反的**：
   * 冰点期超额 **+1.907pp**（五档里最高），亢奋期 **−1.412pp**（最低）。
   *
   * **两种读法必须分清**：
   *   · 读法A（方案的直觉）：冰点 = 市场差 ⇒ 别买。**这条从没被验过。**
   *   · 读法B（数据的读法）：冰点 = 基准更差 ⇒ **相对**基准更容易赢。
   *     注意 +1.907pp 是**相对同池等权的超额**，不是绝对收益 ——
   *     冰点期闭眼买的**绝对**收益大概率还是负的（普跌），只是**跌得比基准少**。
   *
   * ⇒ **两个读法不矛盾，但它们指向的动作不同**：
   *   · 「绝对收益」视角：冰点期确实不该满仓 —— 方案是对的
   *   · 「超额/选股能力」视角：冰点期正是差距最大、选股最值钱的时候 —— 数据是对的
   *
   * **本版的处理（保守且可回滚）**：
   *   · `emitStocks` **五档全为 `true`** —— 即**不改动现有的出票开关**
   *     （现有行为是 `sentimentOf.topN`：冰点 0 / 修复 3 / 其余 5）
   *   · 也就是说本版**只让风控预算随档位走，不动出票与否**
   *   · 理由：① 出票开关是**用户看得见的行为**（空仓 vs 有票），改它属 E4 级；
   *     ② 现行为（冰点不出票）**是保守的**，保守的默认不该被一份"只有相对超额"的
   *        证据推翻；③ 「冰点该不该出票」需要一份**绝对收益 + 最大回撤**的验证，
   *        现有 `oos-trades.json` 只够算相对超额 ⇒ **证据不足就别动**。
   *
   * ⇒ 结论：`emitStocks` 这一栏**先留着不接线**，作为"下一轮验证的接口"。
   *   要改它，先补一份「冰点期绝对收益 / 回撤 / 空仓机会成本」的验证报告。
   */
  emitStocks: boolean;
}

export const REGIME_MAP: Record<Regime, RegimeBudget> = {
  // 最冷：实测超额最高（+1.907pp）⇒ 敢拿，预算最足
  // ⚠️ 但注意这是**相对**超额；绝对收益在冰点期大概率仍为负（见 emitStocks 注释）
  freeze: { maxPerStock: 0.20, maxPositions: 10, maxTotalRisk: 0.08, emitStocks: true },
  // 偏冷：超额 +0.136pp（刚过 0）⇒ 略高于锚点
  repair: { maxPerStock: 0.18, maxPositions: 9, maxTotalRisk: 0.065, emitStocks: true },
  // 锚点 = 现值（DEFAULT_RISK_RULES）：0.15 / 8 / 0.05 —— **必须等于现值**
  warm: { maxPerStock: 0.15, maxPositions: 8, maxTotalRisk: 0.05, emitStocks: true },
  // 偏热：超额 −0.944pp ⇒ 开始收手
  hot: { maxPerStock: 0.12, maxPositions: 6, maxTotalRisk: 0.035, emitStocks: true },
  // 最热：实测超额最差（−1.412pp）⇒ 收得最紧
  froth: { maxPerStock: 0.10, maxPositions: 5, maxTotalRisk: 0.025, emitStocks: true }
};

/* ------------------------------------------------------------------ *
 * 防抖
 * ------------------------------------------------------------------ */

/** 连续满足新档条件的天数门槛 */
export const CONFIRM_DAYS = 2;
/**
 * 转冷（升级）比转热（降级）多要求一天。
 * ⚠️ 理由：转冷是**风险信号**（该收手/该谨慎），早确认一天的代价小于晚确认。
 *   注意方向 —— 这里的「升级」指的是**档位序号变小**（变冷），不是变大。
 */
export const CONFIRM_DAYS_COOLING = CONFIRM_DAYS + 1;

export interface RegimeState {
  /** 当前生效档位（防抖后） */
  current: Regime;
  /** 正在被计数的新档位（还没生效） */
  pending: Regime | null;
  /** 该新档位已连续满足多少天 */
  pendingDays: number;
  /** 上次判定日期（YYYY-MM-DD，CST）—— 同一天重复调用不重复计数 */
  lastDate: string;
}

export function initialRegimeState(): RegimeState {
  return { current: 'warm', pending: null, pendingDays: 0, lastDate: '' };
}

/**
 * 防抖推进：给「今天观测到的原始档位」，返回**防抖后应生效**的新状态。
 * 纯函数（不读 localStorage、不取时间）—— 便于探针断言。
 *
 * @param state  上一次的状态
 * @param raw    今天按上涨占比算出的原始档位
 * @param today  今天日期 YYYY-MM-DD（CST）
 */
export function advanceRegime(state: RegimeState, raw: Regime, today: string): RegimeState {
  // 同一天重复调用：只更新原始观测，不推进计数（否则刷新几次就把天数刷够了）
  if (state.lastDate === today) {
    return state.pending === raw ? { ...state } : { ...state, pending: raw, pendingDays: 0 };
  }

  // 原始档位 == 当前档位 ⇒ 直接清掉 pending
  if (raw === state.current) {
    return { current: state.current, pending: null, pendingDays: 0, lastDate: today };
  }

  // 新档位开始累计 / 继续累计
  const days = state.pending === raw ? state.pendingDays + 1 : 1;
  const cooling = REGIME_ORDER.indexOf(raw) < REGIME_ORDER.indexOf(state.current);
  const need = cooling ? CONFIRM_DAYS_COOLING : CONFIRM_DAYS;

  if (days >= need) {
    return { current: raw, pending: null, pendingDays: 0, lastDate: today };
  }
  return { current: state.current, pending: raw, pendingDays: days, lastDate: today };
}

/** 从 `from` 档切到 `to` 档需要连续几天 */
export function daysNeededFor(from: Regime, to: Regime): number {
  const cooling = REGIME_ORDER.indexOf(to) < REGIME_ORDER.indexOf(from);
  return cooling ? CONFIRM_DAYS_COOLING : CONFIRM_DAYS;
}

/* ------------------------------------------------------------------ *
 * 跨日重放 —— ⚠️⚠️ 这里修掉过一个**会把档位判错的真 bug**，理由必须读完
 * ------------------------------------------------------------------ */

/** localStorage 里存的一条观测（一天一条） */
export interface RegimeHistRec {
  /** CST 日期 YYYY-MM-DD */
  date: string;
  /** 当天按上涨占比算出的原始档位 */
  raw: Regime;
}

/**
 * 从历史记录重放出「当前生效状态」（纯函数，可被探针直接测）。
 *
 * ⚠️⚠️ **锚点必须是 `hist[0]`，不是 `initialRegimeState()` 的 `warm`。**
 *
 * 2026-10-12 用户实抓：页面写「当前 发酵期 · 全市场上涨占比 21.9% · 风险预算自动降为 5%」——
 * 21.9% 明明 < 30%，该判 ❄️冰点期（8%）。用真代码复现，根因就在锚点：
 *
 * | 步骤 | 旧写法（锚点 = warm） | 现写法（锚点 = hist[0]） |
 * |---|---|---|
 * | 首日，只有今天一条 `freeze` | `advanceRegime(warm, freeze)` ⇒ 转冷要 3 天 ⇒ **停在 warm** | 直接采纳 ⇒ **freeze** ✅ |
 * | 页面显示 | 发酵期 · 5% 预算（**判错**） | 冰点期 · 8% 预算 ✅ |
 *
 * · 谁会被这条坑到：**任何人第一次打开**（新设备 / 清过缓存 / 本功能上线第一天）
 *   —— 因为 localStorage 里一天只存一条，第一天**必然只有一条**。
 * · 危险方向：冷市场显示 warm 只是"偏保守"（5% < 8%，少投钱）；
 *   但**热市场**（🔥亢奋期 2.5%）同样会显示成 warm（5%）⇒ **用户按更高的预算下单**。
 *
 * ⇒ 正确语义：**第一天没有"昨天"，就没有"连续"可言** ⇒ 直接采纳当天观测，
 *   从第二天起才防抖。用 `hist[0]` 作锚点恰好表达这一点，并让
 *   **「重放结果 ≡ 逐日实时推进结果」**（旧写法两者不等 —— 一个隐蔽的不自洽：
 *   实时路径第一天直接采纳，重放路径第一天却要确认，同一个系统两套事实）。
 */
export function replayRegime(hist: RegimeHistRec[]): RegimeState {
  if (hist.length === 0) return initialRegimeState();
  const first = hist[0];
  let st: RegimeState = { current: first.raw, pending: null, pendingDays: 0, lastDate: first.date };
  for (let i = 1; i < hist.length; i++) st = advanceRegime(st, hist[i].raw, hist[i].date);
  return st;
}

/* ═══════════════════════════════════════════════════════════════════════
 * ✦ 唯一入口：currentRegime() —— 所有页面只许读它（2026-10-13 甲方立）
 *
 * 【为什么要抽这一个函数】甲方 2026-10-13 抓到的两只虫，是同一件事的两面：
 *   ① 荐股页写「当前 发酵期 · 上涨占比 21.9% · 风险预算自动降为 5%」——
 *      21.9% < 30% 该判 ❄️冰点期，是 `replayRegime` 锚点错（另修，见上）；
 *   ② **同一时刻**荐股页说「❄️冰点期 8%」、风控页说「发酵期 5%」= 两页打架。
 *
 * 两只虫的**共同毛病**：「现在是哪一档」被算了不止一次 ——
 *   判定的每一份副本（`sentimentOf` 里那条阈值链、每个 hook 实例的 `useState` 副本）
 *   都是一个**可以单独漂移**的点，而且漂移时不报错、只是静默算错。
 *
 * ⇒ 甲方原话：「抽一个统一的 currentRegime() 纯函数，返回：上涨占比 → 理论档、
 *   防抖进度（第N天/需N天）、生效档、生效风险预算。两个页面只读这一个函数，禁止各自判断。」
 *   ⇒ 本函数就是它。**纯函数**：不读 localStorage、不取时间、不读全局
 *     （所以探针能直接 import 真源码做断言，不必复刻逻辑）。
 *
 * 【两条链**故意不同**，这不是 bug】
 *   · `theoretical`（理论档）= 按占比**即时**判定，不走防抖
 *     ⇒ **出票纪律**用它（今天该不该出票，必须立刻生效，不能等确认）
 *   · `effective`（生效档）= 过完**跨日防抖**、真正生效的那一档
 *     ⇒ **风险预算**用它（钱的事不许一天一抖，见文件顶部「防抖」一节）
 *   两者在「刚转档的头几天」**必然不同名** —— 界面必须**分别说明**
 *   （`RegimeBar` 三态分写），不许抹平成一个词。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 样本下限：低于此数视为"行情没到齐"，**不给档位**（与旧 `sentimentOf` 同为 20） */
export const MIN_REGIME_SAMPLE = 20;

/* ------------------------------------------------------------------ *
 * **上涨占比的唯一计算点**（2026-10-13 甲方立规）
 *
 * 全市场「有效报价里 pct>0 的占比」。原先 useRegime.ts 与
 *   recommend.ts:sentimentOf 各写了一遍，两处在样本边界上分叉过一次
 *   （荐股页 22.0% vs 档位条 21.9%）。
 * 现在只许这一处，所有页面拿到的是同一个数字。
 * ------------------------------------------------------------------ */
export interface StockPct {
  pct: number;
}

/* 样本不足返回 NaN —— 调用方（界面）拿到 NaN 时整项隐藏，
 * 不许渲染「上涨占比 NaN%」。样本下限与 MIN_REGIME_SAMPLE 同源。 */
export function upRatioOf(stocks: readonly StockPct[]): number {
  const valid = stocks.filter((s) => Number.isFinite(s.pct));
  if (valid.length < MIN_REGIME_SAMPLE) return NaN;
  return (valid.filter((s) => s.pct > 0).length / valid.length) * 100;
}
/** 各档的**出票只数**（单一来源 —— 原先这份表在 `sentimentOf` 里，是第二份副本） */
export const REGIME_TOPN: Record<Regime, number> = {
  freeze: 0, // 冰点：按纪律不出新票，改盘点自选股
  repair: 3,
  warm: 5,
  hot: 5,
  froth: 2 // 过热：压缩到 2 只
};

/** `currentRegime()` 的返回 —— **页面要的东西一次给全**，页面上不许再算任何一项 */
export interface CurrentRegime {
  /** 上涨占比（%）；样本不足时 NaN */
  upRatio: number;
  /** 行情样本是否够（够才允许报档位；不够时的档位是兜底值，不是判定结果） */
  ready: boolean;
  /** **理论档**：按占比即时判定（出票纪律用这一档） */
  theoretical: Regime;
  /** **生效档**：过完跨日防抖后实际生效（风险预算用这一档） */
  effective: Regime;
  /** 生效档对应的风险预算（三参数 + 出票开关）—— 从 `REGIME_MAP` 一处取出 */
  budget: RegimeBudget;
  /** **理论档**对应的风险预算 —— 只用于「确认中」时说明"切过去会是多少" */
  theoryBudget: RegimeBudget;
  /** 正在等确认的目标档（无待确认时 null）—— 恒等于 `theoretical` 或 null */
  pending: Regime | null;
  /** 目标档已连续满足多少天（第 N 天） */
  pendingDays: number;
  /** 该方向需要的连续天数（需 N 天）；无待确认时 0 */
  daysNeeded: number;
  /** 是否处于「防抖未满」的中间态（= `pending !== null`，受 `ready` 约束） */
  confirming: boolean;
  /** 理论档对应的出票只数（= `REGIME_TOPN[theoretical]`） */
  topN: number;
  /**
   * **情绪分位**（0~100，卡2 连续化）：给了这个值时 `budget` 走平滑曲线
   * （`sentimentCurve.budgetAtPctl`），没给（NaN/缺省）⇒ 走原查档表 —— 行为逐字不变。
   * 分位窗不足 3 年时调用方必须传 NaN（不许拿短窗分位驱动预算）。
   */
  pctl?: number;
  /** 逆向信号权重系数（卡2③）：p≤80 恒 1；80→95 线性压到 `SUPPRESS_FLOOR`。没算分位时 = 1 */
  contrarianFactor?: number;
}

/**
 * **唯一入口**：给「上涨占比 + 跨日观测历史」，返回档位与预算的全部信息。
 *
 * @param upRatio 上涨占比（%）。样本不足时传 `NaN`（不许传兜底值 —— 那会把兜底值当事实）
 * @param hist    跨日观测历史（`regimeStore` 的那一份；出票纪律可传 `[]`，它不看防抖）
 * @param pctl    **可选**情绪分位（0~100，卡2 连续化）。给了有限值 ⇒ `budget` 走
 *                `sentimentCurve.budgetAtPctl` 平滑曲线；缺省/NaN ⇒ 原查档表（行为逐字不变）
 */
export function currentRegime(upRatio: number, hist: RegimeHistRec[], pctl?: number): CurrentRegime {
  const ready = Number.isFinite(upRatio);
  /* 理论档：NaN 交给 `regimeOfUpRatio` 兜底成 warm（但 `ready=false` 时界面不许报档位） */
  const theoretical = regimeOfUpRatio(ready ? upRatio : NaN);
  const st = replayRegime(hist);
  /* 待确认目标 = 历史里正在累计的那一档；历史还没有今天那条（首帧）时，
   * 用理论档补上 —— 否则首帧会报「确认中」却给不出目标档（`pendingDays` 会是 0）。
   *
   * ⚠️ 整体**受 `ready` 约束**：行情样本不足时**一律不报待确认**。
   *   那一刻 `upRatio` 是 NaN、档位是兜底值 ⇒ 若还写一句「今日按占比应为 XX」，
   *   就是"**拿兜底值当事实**"（与 2026-10-12 那只锚点虫同一类毛病）。
   *   （探针 `probe-current-regime.mjs` ⑤ 节专门盯这条。） */
  const pending: Regime | null = ready ? (st.pending ?? (st.current !== theoretical ? theoretical : null)) : null;
  /* 卡2：分位给了有限值 ⇒ 预算走平滑曲线（中位锚点 = 查表 warm 现值，存量行为不变）；
   * 其余字段（档位名 / 防抖 / 出票只数 / 理论档预算）**全部照旧** —— 连续计算、离散展示。 */
  const useCurve = Number.isFinite(pctl);
  const factor = useCurve ? contrarianFactorOf(pctl as number) : 1;
  return {
    upRatio,
    ready,
    theoretical,
    effective: st.current,
    budget: useCurve ? budgetAtPctl(pctl as number) : REGIME_MAP[st.current],
    theoryBudget: REGIME_MAP[theoretical],
    pending,
    pendingDays: pending ? st.pendingDays : 0,
    daysNeeded: pending ? daysNeededFor(st.current, pending) : 0,
    confirming: pending !== null,
    topN: REGIME_TOPN[theoretical],
    pctl: useCurve ? (pctl as number) : NaN,
    contrarianFactor: factor
  };
}

/**
 * 防抖中间态的**规范文案**（两个页面都用它渲染，不许各自拼一句）。
 *
 * 甲方 2026-10-12 原话：「文案必须显示"降级确认中（1/2天）"，不能直接写"当前发酵期"」。
 *
 * ⚠️ 方向词按**档位高低**（`REGIME_ORDER` 序号）说，与用户口径一致：
 *   **序号变小 = 降级**（往冰点走，防抖要 3 天）；序号变大 = 升级（往亢奋走，2 天）。
 *   （本文件早期注释把"转冷"写成「升级」，措辞与用户口径相反，已在防抖一节改正 —— 只改措辞，
 *    行为与天数一个字没动。）
 */
export function confirmBadge(info: CurrentRegime): string {
  if (!info.pending) return '';
  const cold = REGIME_ORDER.indexOf(info.pending) < REGIME_ORDER.indexOf(info.effective);
  return '⏳ ' + (cold ? '降级' : '升级') + '确认中（第' + info.pendingDays + '天/需' + info.daysNeeded + '天）';
}

/* ------------------------------------------------------------------ *
 * 应用：档位 → 风控规则
 * ------------------------------------------------------------------ */

/** 用户手动覆盖的痕迹（尊重用户，但记录他改了） */
export interface RegimeOverride {
  /** 被覆盖的字段 */
  keys: (keyof RegimeBudget)[];
  /** 覆盖时的档位 */
  regime: Regime;
  /** 覆盖发生时刻 */
  at: number;
}

/**
 * 把档位预算套到用户风险规则上。
 *
 * ⚠️ **只改三个字段**（`maxPerStock` / `maxPositions` / `maxTotalRisk`），
 *   `capital` 与 `stopLossPct` **一律不动** —— 本金是用户的钱，止损幅度是他的风险偏好，
 *   都不该由市场档位替他决定。
 *
 * @param rules     用户当前规则
 * @param regime    生效档位
 * @param override  手动覆盖（非空则**只覆盖它列出的字段**，其余仍按档位）
 */
export function applyRegime(rules: RiskRules, regime: Regime, override?: RegimeOverride | null): RiskRules {
  const b = REGIME_MAP[regime];
  const out: RiskRules = { ...rules, maxPerStock: b.maxPerStock, maxPositions: b.maxPositions, maxTotalRisk: b.maxTotalRisk };
  if (override && override.regime === regime) {
    for (const k of override.keys) {
      if (k === 'maxPerStock') out.maxPerStock = rules.maxPerStock;
      else if (k === 'maxPositions') out.maxPositions = rules.maxPositions;
      else if (k === 'maxTotalRisk') out.maxTotalRisk = rules.maxTotalRisk;
    }
  }
  return out;
}

/** 找出用户当前规则相对档位默认值的偏离字段（用于「留痕」显示） */
export function overrideKeysOf(rules: RiskRules, regime: Regime): (keyof RegimeBudget)[] {
  const b = REGIME_MAP[regime];
  const keys: (keyof RegimeBudget)[] = [];
  if (Math.abs(rules.maxPerStock - b.maxPerStock) > 1e-9) keys.push('maxPerStock');
  if (rules.maxPositions !== b.maxPositions) keys.push('maxPositions');
  if (Math.abs(rules.maxTotalRisk - b.maxTotalRisk) > 1e-9) keys.push('maxTotalRisk');
  return keys;
}

/**
 * 一句话摘要（UI 用）。
 *
 * 【卡101 第1项：口径统一】⚠️ 参数从 `Regime` 改成 `CurrentRegime` ——
 *   旧签名只拿档位名去查 `REGIME_MAP`，报的永远是**表里那一格**（如修复期 6.5%）；
 *   而卡2 起「总风险预算」实际生效值是**情绪分位曲线**给的（如 5.4%）。
 *   于是同屏出现三个数：档位表 6.5% / 荐股页正文 5.4% / 风控页 6.5%。
 *   ⇒ 现在只认 `info.budget`（生效值），与荐股页正文、风控参数**同一个对象**。
 */
export function regimeSummary(info: CurrentRegime): string {
  return `风险预算自动取为 ${pctText(info.budget.maxTotalRisk)}%`;
}

/** 把 0.054 这种小数写成 5.4（保留一位，去掉多余的 .0） */
export function pctText(v: number): string {
  const n = Math.round(v * 1000) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * 自适应调整说明（卡101 第1项）：基础（档位表）与生效（分位曲线）不一致时，
 * 把两个数一起摆出来，不许只在某一处默默取小。
 * @returns 形如「含自适应调整（基础 6.5% → 生效 5.4%）」；两者一致时返回空串
 */
export function budgetAdjustNote(info: CurrentRegime): string {
  const base = REGIME_MAP[info.effective].maxTotalRisk;
  const eff = info.budget.maxTotalRisk;
  /* 相位差小于 0.05pp 视为一致（曲线在档位中点时正好等于表值） */
  if (Math.abs(base - eff) < 0.0005) return '';
  return '含自适应调整（基础 ' + pctText(base) + '% → 生效 ' + pctText(eff) + '%）';
}
