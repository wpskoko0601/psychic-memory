/**
 * 参数登记簿 + 看门狗 —— 「写死的参数」不许被悄悄改动。
 *
 * 【为什么有这个文件 · 2026-10-06，用户要求「把这两条用到智选股」】
 * 机制移植自 JEVBRAIN（`engine.py`）的 `_LOCKED` + `guard_params()`：参数被绕过闸门改动就当场报错。
 * 智选股原来的对应物只有 `scripts/audit.mjs` —— 它是**事后**扫代码文本，防不住两类漏网：
 *   ① 参数改了但断言没跟着改（旧值仍被断言"通过"）；
 *   ② 用户打开页面时，拿到的已经是一个「按错参数算出来」的结论，而页面自己不说。
 *
 * 【机制】
 *   ① 把**实际生效的值**从各自唯一真源读出来（gate / recSettle / recommend / flags）；
 *   ② 登记簿记下这些参数的**应有值** —— 改它 = 一次显式、可被 review 的动作；
 *   ③ `guardParams()` 比对两者，不一致就**点名**报出（界面顶部红条 + console.error）；
 *   ④ `audit C21` 静态复核同一张表，让"悄悄改一个数字"在提交前就变红。
 *
 * ⚠️ 为什么不用"指纹哈希"（JEVBRAIN 用哈希）：哈希只能告诉你"变了"，说不出**改的是哪个**。
 *   给人看的告警必须点名 —— 「HOLD_DAYS 应为 5、实为 10」才有用。
 *
 * ⚠️ 登记簿里的 `actual` 必须是**引用唯一真源的标识符 / 表达式**，不许写成字面量 ——
 *   否则守卫会退化成"自己跟自己比"，永远通过。audit C21 守这一条。
 */

import { GATE_MIN_SAMPLES } from './gate';
import { HOLD_DAYS, ROUND_TRIP_COST } from './recSettle';
import { TECH_BAND_MAX, TECH_BAND_MIN } from './recommend';
import { limitBandOf } from '../utils/flags';

/* ------------------------------------------------------------------ *
 * 两个"纯策略常量"直接定义在此（它们不是从别处算出来的，没有第二处真源）
 * ------------------------------------------------------------------ */

/** 自动加入自选股 / 写入荐股记录的只数（页面上展示**不截断**，见 RecommendTab 文件头注释）。
 *  2026-10-06 从 RecommendTab.tsx 迁到这里：受锁参数必须能被登记簿读到，而组件与登记簿互相 import 会成环。 */
export const TOP_N = 5;

/** 本机保留的荐股批次数上限（20 → 200 的来历见 git 历史与 ISSUES.md）。
 *  太小会让验证样本在攒够 30 笔之前被静默滚掉。 */
export const LOG_MAX = 200;

/* ------------------------------------------------------------------ *
 * 【选样区间 —— 2026-10-10 新增，受锁参数】
 *
 * ⚠️⚠️⚠️ **取分数最高的 N 只是实测最差的选择。** 详见 `RecommendTab.tsx` 的 `pickBand` 注释。
 *
 * 全区间 2010–2026（4024 个可选日、24 万笔、每格 300 次随机对照）实测：
 *把候选池按综合分从高到低分 20 个等分档：
 *   档 0（最高分）每笔 0.149%、t=1.11（不显著）
 *   档 4（最优）    每笔 0.604%、t=5.48
 *   ⇒ **倒 U 型**，最高档−最优档 = −0.455pp
 *   ⇒ 「取最高分」落在随机分布的 **0.0 百分位**（比闭眼随机挑还差）
 *
 * 为什么是**区间**而不是「最优 P=40」：
 *   探索段最优 P=40 能到 100 百分位，但同一组参数在确认段只剩 77.3
 *   ⇒ 那是**选择偏差**（从 120 个组合里挑最高，纯运气期望就有 99.2）。
 *   ⇒ 只有 **20~40** 这个区间在探索段(97.7) 与确认段(96.0) **都 ≥95 百分位**。
 *
 * ⚠️ 改这两个数必须重跑 `scripts/probe-bandfix.mjs` 与 `probe-pstability.mjs`，
 *    确认两段仍 ≥95 百分位；否则回滚。`scripts/probe-pickband.mjs` 守着这件事。
 * ------------------------------------------------------------------ */
export const PICK_BAND_LO = 20;
export const PICK_BAND_HI = 40;

/** 从已按综合分降序排好的列表里，取第 PICK_BAND_LO~PICK_BAND_HI 百分位的 n 只。 */
export function pickBand<T>(sorted: T[], n: number): { picked: T[]; full: boolean } {
  const len = sorted.length;
  /* ⚠️⚠️ 池子极小时 `floor(len*20/100)` 会算成 0（例：len=3 ⇒ floor(0.6)=0）
   *   ⇒ **正好取到最高分那一档**，也就是实测最差的档位。
   *   ⇒ 必须 `max(1, ...)`：宁可取不到，也不退回最差选择。
   *   首版没守这条，被 `probe-pickband.mjs` 的「池 3」用例抓出来。 */
  const lo = Math.max(1, Math.floor((len * PICK_BAND_LO) / 100));
  const hi = Math.floor((len * PICK_BAND_HI) / 100);
  /* 区间太窄装不下 n 只 ⇒ 放宽到 n 只（但仍然不从 0 开始取） */
  if (hi - lo >= n) return { picked: sorted.slice(lo, lo + n), full: true };
  /* 池子本身不够大 ⇒ 只能全取；但仍不触碰最高分那一段 */
  return { picked: sorted.slice(lo, Math.min(hi, len)), full: false };
}

/* ------------------------------------------------------------------ *
 * 登记簿
 * ------------------------------------------------------------------ */

export type ParamValue = number | string | boolean;

export interface LockedParam {
  /** 参数名（必须与源码里的标识符同名，便于 grep 与告警点名） */
  key: string;
  /** 应有值 —— 人工维护，改这一行等于**显式承认**"我动了这个参数" */
  expect: ParamValue;
  /** 实际生效值 —— 必须引用唯一真源，不许写死字面量（audit C21 守） */
  actual: ParamValue;
  /** 它是什么、动了会影响什么 */
  what: string;
  /** 它凭什么值这个数（来源：用户拍板 / 交易制度 / 样本外验证） */
  why: string;
}

export const LOCKED: LockedParam[] = [
  {
    key: 'GATE_MIN_SAMPLES',
    expect: 30,
    actual: GATE_MIN_SAMPLES,
    what: '「这套信号管不管用」判定所需的最小已结算样本数',
    why: '2026-10-05 定：一天最多 5 只、持 5 个交易日 ≈ 6 周；再少分不清运气与本事'
  },
  {
    key: 'HOLD_DAYS',
    expect: 5,
    actual: HOLD_DAYS,
    what: '持有交易日数（本产品对"短线"的定义）',
    why: '2026-10-01 定；改它等于改整个产品的持有窗口与全部对账数字'
  },
  {
    key: 'ROUND_TRIP_COST',
    expect: 0.202,
    actual: ROUND_TRIP_COST,
    what: '往返交易成本 %（佣金+过户+滑点+印花税）',
    why: 'A 股现行费率算出来的，非可调参数；改它等于虚增/虚减收益'
  },
  {
    key: 'TECH_BAND_MIN',
    expect: 50,
    actual: TECH_BAND_MIN,
    what: '技术分区间下限（0 = 不过滤）',
    why: '2026-10-11 标定：扫 0~70 八个候选，四条判据（两段都为负 / 两段 |t|>2 / 省下的>成本 / 砍掉比例 2~60%）' +
      '全过的只有 50/60/70，取最小 50。实测 被剔−保留 = −0.526pp（t=−7.50），探索 −0.516（t=−6.88）/ 确认 −0.574（t=−3.05）。' +
      '证据 reports/calib-mintech-20261011174406.md。⚠️ 40 不过关（确认段 t 仅 −1.52）'
  },
  {
    key: 'TECH_BAND_MAX',
    expect: 999,
    actual: TECH_BAND_MAX,
    what: '技术分区间上限（999 = 不过滤）',
    why: '2026-10-11 复核：技术分 ≥70/80/90 组相对其余组为 +0.229（t=8.06）/ +0.139 / +0.096 —— ' +
      '全是正的 ⇒「高分票反而更好」⇒ 砍高分是错的（filter-verdict 判 F10「该删」），故保持永不触发'
  },
  {
    key: 'TOP_N',
    expect: 5,
    actual: TOP_N,
    what: '自动加自选 / 写荐股记录的只数',
    why: '跟踪要能长期积累，不能每天塞几十只进自选'
  },
  {
    key: 'LOG_MAX',
    expect: 200,
    actual: LOG_MAX,
    what: '本机保留的荐股批次数上限',
    why: '2026-10-05 从 20 放宽：原值会在攒够 30 笔之前把最早的记录顶掉'
  },
  {
    key: 'LIMIT_BAND_MAIN',
    expect: 10,
    actual: limitBandOf('600519'),
    what: '主板涨跌停幅度 %',
    why: '2026-07-06 新规：沪深主板 ST/*ST 也由 5% 改为 10%（此后只由板块决定）'
  },
  {
    key: 'LIMIT_BAND_GEM',
    expect: 20,
    actual: limitBandOf('300750'),
    what: '创业板涨跌停幅度 %（含 301/302 号段）',
    why: '交易所制度，非可调参数'
  }
];

/* ------------------------------------------------------------------ *
 * 看门狗
 * ------------------------------------------------------------------ */

export interface ParamGuardResult {
  /** 全部参数都与登记簿一致 */
  clean: boolean;
  /** 登记簿覆盖了多少项 */
  total: number;
  /** 与登记簿不一致的项 */
  changed: LockedParam[];
  /** 给用户看的一句话（人话，点名） */
  text: string;
}

function show(v: ParamValue): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : 'NaN';
  return String(v);
}

/** 核对参数登记簿。不一致时必须点名说清「哪个、应为多少、实际多少、结论为什么不可信」。 */
export function guardParams(): ParamGuardResult {
  const all = LOCKED;
  const changed = all.filter((p) => p.actual !== p.expect);
  if (changed.length === 0) {
    return { clean: true, total: all.length, changed, text: '参数登记簿核对通过（' + all.length + ' 项）' };
  }
  return {
    clean: false,
    total: all.length,
    changed,
    text:
      '参数被改动 ' +
      changed.length +
      ' 项：' +
      changed.map((p) => p.key + '（应为 ' + show(p.expect) + '，实为 ' + show(p.actual) + '）').join('；') +
      ' —— 与实际生效值不一致，据此算出的判定结论不可信。'
  };
}
