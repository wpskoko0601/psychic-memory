// 智能荐股引擎：技术面 + 政策面 + 公司面 + 资金面 四维评分，输出入场候选与统计推演
// 全部指标来自公开行情/政策检索；"涨势预测"为历史数据统计推演，不构成收益承诺。
import type { IndustryStat, KlineBar, MinutePoint, StockRow } from '../types';
import type { MoneyFlowItem } from '../data/api';
import { computeTechSeries, techAt, atr, lastAtrOf } from '../utils/indicators';
import type { TechSignals } from '../utils/indicators';
import { clamp } from '../utils/format';
import { limitBandOf, limitDetectOf } from '../utils/flags';
import { ROUND_TRIP_COST, HOLD_DAYS } from './recSettle';
import { currentRegime, MIN_REGIME_SAMPLE, upRatioOf } from './regimeConfig';

/* ---------------- 政策面：行业政策热度映射（2026-09 公开政策检索） ---------------- */

export interface PolicySector {
  score: number; // 0-100 政策热度
  theme: string; // 政策主题标签
  note: string;  // 政策依据（来源/要点）
}

export const POLICY_SECTORS: Record<string, PolicySector> = {
  "计算机、通信和其他电子设备制造业": {
    score: 98,
    theme: 'AI算力·半导体·6G',
    note: '集成电路列六大新兴支柱产业之首；工信部信息通信"十五五"规划：2030年信息基础设施累计投资3.8万亿元，6G列为重中之重'
  },
  "软件和信息技术服务业": {
    score: 95,
    theme: '人工智能+·数字经济',
    note: '2026政府工作报告"深化拓展人工智能+"；七部门《数字化绿色化协同转型实施方案(2026-2030)》'
  },
  "铁路、船舶、航空航天和其他运输设备制造业": {
    score: 96,
    theme: '低空经济·商业航天',
    note: '低空经济、航空航天列新兴支柱产业；发改委：2030年六大新兴支柱产值较2025年翻番至10万亿以上'
  },
  "医药制造业": {
    score: 90,
    theme: '生物医药·创新药',
    note: '生物医药列新兴支柱产业；政府工作报告提出开放生物医药应用场景'
  },
  "电气机械和器材制造业": {
    score: 92,
    theme: '新型储能·电网设备',
    note: '新型储能列新兴支柱产业；"十五五"能源基建与新质生产力三大主线之一'
  },
  "专用设备制造业": {
    score: 93,
    theme: '智能机器人·设备更新',
    note: '智能机器人列新兴支柱产业；发改委布局人形机器人实训基地与中试平台；设备更新政府投资超5万亿'
  },
  "通用设备制造业": {
    score: 86,
    theme: '设备更新·高端制造',
    note: '"两重"建设与设备更新投资超5万亿元，高端智能制造列新兴支柱产业'
  },
  "仪器仪表制造业": {
    score: 85,
    theme: '具身智能·传感器',
    note: '具身智能首次写入政府工作报告未来产业；人形机器人产业链上游'
  },
  "汽车制造业": {
    score: 88,
    theme: '智能网联汽车',
    note: '新能源汽车与智能终端、机器人联动；AI应用商业化规模化落地重点行业'
  },
  "有色金属冶炼和压延加工业": {
    score: 80,
    theme: '新材料·资源',
    note: '新材料列新兴支柱产业；镍等供给收缩预期升温'
  },
  "化学原料和化学制品制造业": {
    score: 78,
    theme: '新材料·化工',
    note: '新材料列新兴支柱产业，基础化工顺周期景气'
  },
  "非金属矿物制品业": {
    score: 74,
    theme: '新材料',
    note: '新材料列新兴支柱产业'
  },
  // 「农、林、牧、渔业」是证监会「门类」名，而 stockList 的行业字段是「大类」名，
  // 用门类名永远匹配不上（模糊匹配也救不了），故展开到实际大类
  "农业": { score: 72, theme: '乡村振兴·内需', note: '乡村振兴政策主线持续；内需消费提振方向' },
  "林业": { score: 72, theme: '乡村振兴·内需', note: '乡村振兴政策主线持续；内需消费提振方向' },
  "畜牧业": { score: 72, theme: '乡村振兴·内需', note: '乡村振兴政策主线持续；内需消费提振方向' },
  "渔业": { score: 72, theme: '乡村振兴·内需', note: '乡村振兴政策主线持续；内需消费提振方向' },
  "农、林、牧、渔服务业": { score: 72, theme: '乡村振兴·内需', note: '乡村振兴政策主线持续；内需消费提振方向' },
  "酒、饮料和精制茶制造业": {
    score: 70,
    theme: '消费提振',
    note: '扩大内需、促消费政策；"中国服务"品牌培育'
  },
  "食品制造业": {
    score: 68,
    theme: '消费提振',
    note: '扩大内需、服务业开放'
  },
  "批发业": {
    score: 72,
    theme: '消费提振·内需',
    note: '扩大内需战略，商贸零售顺周期活跃'
  },
  "零售业": {
    score: 72,
    theme: '消费提振·内需',
    note: '扩大内需战略，商贸零售顺周期活跃'
  },
  "电力、热力生产和供应业": {
    score: 75,
    theme: '新型电力系统',
    note: '"十五五"能源基建与新质生产力配置主线'
  },
  "研究和试验发展": {
    score: 80,
    theme: '硬科技服务',
    note: '国家中小企业发展基金二期"投早投小投硬科技"；科技成果转化改革'
  },
  "文教、工美、体育和娱乐用品制造业": {
    score: 62,
    theme: '消费',
    note: '内需消费提振'
  },
  "橡胶和塑料制品业": {
    score: 64,
    theme: '基础制造',
    note: '设备更新与制造业景气外溢'
  },
  "金属制品业": {
    score: 76,
    theme: '高端制造·设备更新',
    note: '设备更新与高端制造外溢'
  },
  "废弃资源综合利用业": {
    score: 66,
    theme: '循环经济',
    note: '数字化绿色化协同转型方案'
  }
};

const DEFAULT_POLICY = { score: 55, theme: '一般行业', note: '政策直接催化有限，按行业景气与公司面评估' };

/** 行业名 → 政策分。
 *  正常情况下精确匹配即可 —— POLICY_SECTORS 的键与 industryMap 的行业名同源（都是证监会大类名）。
 *  保留一层**保守**的包含匹配（两侧都 ≥4 字、且一方完整包含另一方），用于行业名日后微调时的容错。
 *  注意不要退回「截前 4 字比较」的写法：那会让「体育」命中「文教、工美、体育和娱乐用品制造业」，
 *  把没有产业政策支撑的行业硬套成有政策支撑，分数虚高。 */
export function policyScoreOf(industry: string, industries: IndustryStat[]): { score: number; theme: string; note: string; sectorPct: number } {
  let p: PolicySector | null = null;
  const ind = (industry || '').trim();
  if (ind) {
    p = POLICY_SECTORS[ind] ?? null;
    if (!p && ind.length >= 4) {
      for (const [k, v] of Object.entries(POLICY_SECTORS)) {
        if (k.length >= 4 && (ind.includes(k) || k.includes(ind))) {
          p = v;
          break;
        }
      }
    }
  }
  const base = p ?? DEFAULT_POLICY;
  // 行业当日表现加成（相对强弱）
  const stat = industries.find((s) => s.name === ind);
  const sectorPct = stat ? stat.avgPct : NaN;
  let bonus = 0;
  if (Number.isFinite(sectorPct)) {
    if (sectorPct >= 1.5) bonus = 10;
    else if (sectorPct >= 0.5) bonus = 6;
    else if (sectorPct >= 0) bonus = 3;
    else if (sectorPct <= -2) bonus = -8;
    else if (sectorPct <= -1) bonus = -4;
  }
  return { score: clamp(base.score + bonus, 0, 100), theme: base.theme, note: base.note, sectorPct };
}

/* ---------------- 技术面评分 ---------------- */

export function techScoreOf(t: TechSignals, stock: StockRow): number {
  // 第二步（2026-10-08）按样本内(2022-2024)逐条实测超额重定符号：正号 +5 / 负号 −5 / 方向不一或三档 |超额| 全 < 0.02pp → 移除。
  // 判定表见《选股能力改进执行方案_修订版.md》4.3；逐条数字见 reports/rule-signs-20261008090052.md。
  // 关键结论：原"强势/动量"面（均线多头、站上均线、RSI中性、近期涨幅）样本内三档超额**全负** → 改负号；
  // "超卖/深跌/温和放量"样本内三档超额**全正** → 正号。整体是**反向(均值回复)**信号，不再是动量信号。
  // 样本外(2025-2026,只读一次)前10%等权组合每笔超额 +0.30pp（涨段 +0.31 / 跌段 +0.29，均正），验收达标。
  // ⚠️ 此改动推翻了项目此前"技术因子打分无选股能力"的结论——那结论只针对原动量符号；反向符号下确有样本外能力。
  let s = 50;
  if (t.maAlign) s -= 5;                                       // R03 均线多头（原 +12 → 反向）
  if (t.aboveMa60) s -= 5;                                     // R04 站上60日（原 +8 → 反向）
  if (Number.isFinite(t.rsi)) {
    if (t.rsi >= 40 && t.rsi <= 60) s -= 5;                    // R06 RSI中性（原 +8 → 反向）
    else if (t.rsi > 60 && t.rsi <= 75) s -= 5;                // R08 RSI偏高（原 +4 → 反向）
    else if (t.rsi > 80) s -= 5;                               // R09 RSI超买（原 −12，保持负）
    else if (t.rsi < 25) s += 5;                               // R10 RSI超卖（原 −8 → 反向）
    // R07 RSI30~40：样本内三档超额方向不一（−0.02/+0.03/+0.46）→ 移除（原 +4）
  }
  if (Number.isFinite(t.chg60d)) {
    if (t.chg60d >= 0 && t.chg60d <= 40) s -= 5;               // R11 60日涨0~40（原 +10 → 反向）
    else if (t.chg60d > 40 && t.chg60d <= 60) s -= 5;          // R12 60日涨40~60（原 +4 → 反向）
    else if (t.chg60d > 60) s -= 5;                            // R13 60日涨>60（原 −10，保持负）
    else if (t.chg60d < -20) s += 5;                           // R14 60日跌>20（原 −8 → 反向）
  }
  if (Number.isFinite(t.volumeSurge)) {
    if (t.volumeSurge >= 1 && t.volumeSurge <= 2.5) s += 5;    // R15 温和放量（原 +8，保持正）
    else if (t.volumeSurge > 2.5 && t.volumeSurge <= 3.5) s -= 5; // R16 放量（原 +4 → 反向）
    else if (t.volumeSurge > 4) s -= 5;                        // R17 巨量（原 −5，保持负）
    // R18 量比<0.6：样本内三档超额方向不一（−0.10/−0.11/+0.05）→ 移除（原 −6）
  }
  // R01 MACD金叉 / R02 MACD死叉：样本内三档超额方向不一 → 移除（原 +15 / −10）
  // R05 站上20日：样本内三档超额方向不一（+0.004/−0.031/−0.342）→ 移除（原 +6）
  if (Number.isFinite(stock.pct) && stock.pct >= limitDetectOf(stock.code, stock.name)) s -= 5; // R19 当日涨停（原 −8，保持负）
  return Math.round(clamp(s, 0, 100));
}

/* ---------------- 第三步（2026-10-08）：IC 加权综合分 ---------------- */
// 权重不再手拍：每条"入选规则"（样本内 2022-2024，门槛 |t|≥2.0）权重 = |IC_i| / Σ|IC_j|(入选项)，符号取第二步定死符号。
// 逐条 IC / t / w 见 reports/weights-20261008092621.md §1。13 条入选；R11(60日涨0~40) 虽符号为 −5 但 |t|=1.700<2.0 → 不入选(权重 0)。
// 综合分（5.3.4 写死）= 50 + 50·clamp( Σ_i w_i·dir_i·(x_i − p_i)/σ_i , −1, 1 )，
//   x_i=规则 0/1 触发，p_i=当日池内触发比例，σ_i=√(p_i(1−p_i))。
// 三因子（公司/政策/资金）未通过独立检验 → 综合分仍只由技术面组成（wEvidence=1.0，其余 0）。
export const TECH_IC_WEIGHTS: { id: string; test: (t: TechSignals, s: StockRow) => boolean; sign: number; w: number }[] = [
  { id: 'R03', test: (t) => t.maAlign === true, sign: -1, w: 0.133 },
  { id: 'R04', test: (t) => t.aboveMa60 === true, sign: -1, w: 0.136 },
  { id: 'R06', test: (t) => Number.isFinite(t.rsi) && t.rsi >= 40 && t.rsi <= 60, sign: -1, w: 0.033 },
  { id: 'R08', test: (t) => Number.isFinite(t.rsi) && t.rsi > 60 && t.rsi <= 75, sign: -1, w: 0.112 },
  { id: 'R09', test: (t) => Number.isFinite(t.rsi) && t.rsi > 80, sign: -1, w: 0.085 },
  { id: 'R10', test: (t) => Number.isFinite(t.rsi) && t.rsi < 25, sign: 1, w: 0.023 },
  { id: 'R12', test: (t) => Number.isFinite(t.chg60d) && t.chg60d > 40 && t.chg60d <= 60, sign: -1, w: 0.099 },
  { id: 'R13', test: (t) => Number.isFinite(t.chg60d) && t.chg60d > 60, sign: -1, w: 0.120 },
  { id: 'R14', test: (t) => Number.isFinite(t.chg60d) && t.chg60d < -20, sign: 1, w: 0.042 },
  { id: 'R15', test: (t) => Number.isFinite(t.volumeSurge) && t.volumeSurge >= 1 && t.volumeSurge <= 2.5, sign: 1, w: 0.018 },
  { id: 'R16', test: (t) => Number.isFinite(t.volumeSurge) && t.volumeSurge > 2.5 && t.volumeSurge <= 3.5, sign: -1, w: 0.054 },
  { id: 'R17', test: (t) => Number.isFinite(t.volumeSurge) && t.volumeSurge > 4, sign: -1, w: 0.054 },
  { id: 'R19', test: (t, s) => Number.isFinite(s.pct) && s.pct >= limitDetectOf(s.code, s.name), sign: -1, w: 0.089 },
];

export function techActsIC(t: TechSignals, stock: StockRow): number[] {
  return TECH_IC_WEIGHTS.map((r) => (r.test(t, stock) ? 1 : 0));
}

// poolPrev：每条规则在"当日池"内的触发比例(0~1)，长度 = TECH_IC_WEIGHTS.length。
// 不传则 p=0.5（σ=0.5），退化为"等权方向分"兜底（仅当无池上下文时，不应在荐股主流程出现）。
// weightScale（卡2③，可选）：与权重表同长同序的**乘性缩放**；缺省/不传 = 全 1（原行为逐字不变）。
//   用途：情绪分位 >80 时把 sign=+1（逆向/超跌低吸类）规则的权重渐进压制 ——
//   只乘合成时的权重，因子定义 / 阈值 / IC 权重本体**一个字不动**（不碰策略因子）。
export function techCompositeIC(t: TechSignals, stock: StockRow, poolPrev?: number[], weightScale?: readonly number[]): number {
  let comp = 0;
  for (let i = 0; i < TECH_IC_WEIGHTS.length; i++) {
    const p = poolPrev && Number.isFinite(poolPrev[i]) ? poolPrev[i] : 0.5;
    const sig = Math.sqrt(p * (1 - p));
    if (!(sig > 0)) continue;
    const x = TECH_IC_WEIGHTS[i].test(t, stock) ? 1 : 0;
    const w = weightScale && Number.isFinite(weightScale[i]) ? TECH_IC_WEIGHTS[i].w * weightScale[i] : TECH_IC_WEIGHTS[i].w;
    comp += w * TECH_IC_WEIGHTS[i].sign * (x - p) / sig;
  }
  return Math.round(clamp(50 + 50 * clamp(comp, -1, 1), 0, 100));
}

/* ---------------- 公司面评分 ---------------- */

export function companyScoreOf(stock: StockRow): number {
  let s = 40;
  const amountYi = stock.amount / 1e8;
  const mvYi = stock.totalMv / 1e8;
  const fmvYi = stock.floatMv / 1e8;
  // 流动性
  if (amountYi >= 5) s += 15;
  else if (amountYi >= 1) s += 10;
  else if (amountYi >= 0.3) s += 5;
  else s -= 5;
  // 估值
  if (Number.isFinite(stock.pe)) {
    if (stock.pe > 0 && stock.pe <= 30) s += 12;
    else if (stock.pe > 30 && stock.pe <= 60) s += 6;
    else if (stock.pe > 60 && stock.pe <= 100) s -= 3;
    else if (stock.pe > 100) s -= 10;
    else if (stock.pe <= 0) s -= 12; // 亏损
  }
  if (Number.isFinite(stock.pb)) {
    if (stock.pb > 0 && stock.pb <= 3) s += 8;
    else if (stock.pb > 3 && stock.pb <= 8) s += 3;
    else if (stock.pb > 8) s -= 6;
    else if (stock.pb <= 0) s -= 8;
  }
  // 市值结构
  if (mvYi >= 100 && mvYi <= 2000) s += 10;
  else if (mvYi > 2000 && mvYi <= 10000) s += 6;
  else if (mvYi > 10000) s += 3;
  else if (mvYi > 0 && mvYi < 50) s -= 8;
  // 换手活跃度
  if (Number.isFinite(stock.turnover)) {
    if (stock.turnover >= 3 && stock.turnover <= 12) s += 8;
    else if (stock.turnover > 12 && stock.turnover <= 20) s += 3;
    else if (stock.turnover > 25) s -= 8;
    else if (stock.turnover < 1) s -= 6;
  }
  return Math.round(clamp(s, 0, 100));
}

/* ---------------- 进场时机 ---------------- */

export interface EntryPlan {
  tag: string;
  mode: 'direct' | 'pullback' | 'watch'; // 进场模式：直接进场 / 回踩低吸（左侧埋伏） / 观望
  advice: string;
  time: string;     // 进场时间建议
  entryRef: number; // 参考进场价（direct=现价；pullback=回踩目标价/低吸价）
  support: number;  // 支撑位（低吸参考价）
  stopLoss: number; // 止损参考
  risk: string;
  supportNote: string; // 支撑位出处说明（依据哪条均线/前低）
}

/** 支撑位合理性保护：MA 均线与现价偏差超过 ±50% 视为失真（K线/复权异常），回退基于现价的合理支撑 */
function guardSupport(price: number, ma: number, fallback: number): number {
  if (!Number.isFinite(ma) || ma <= 0) return fallback;
  const ratio = ma / price;
  if (ratio > 1.5 || ratio < 0.5) return fallback;
  return ma;
}

/** 近20日最低价（真实前低，作为支撑出处之一） */
function low20Of(bars?: { low: number }[]): number | null {
  if (!bars || bars.length < 5) return null;
  const lows = bars.slice(-20).map((b) => b.low).filter((v) => Number.isFinite(v) && v > 0);
  if (lows.length === 0) return null;
  return Math.min(...lows);
}

/** 进场信号判定 —— 全项目唯一真源。
 *  界面（decideEntry 决定进场类型）与回测（backtestSignal 统计胜率）都必须走这里；
 *  任何一处单独改条件，都会让"卡片上写的信号"与"回测统计的信号"再次分家。
 *  返回 null 表示当日无明确信号（界面显示"等待信号"，回测不计入样本）。
 *  if 顺序即优先级：先强势启动，再趋势，再金叉，最后左侧抄底。 */
export function classifySignalTag(t: TechSignals): string | null {
  /* 【2026-10-01 下线两个劣质入口：放量突破、超卖反弹】
   * 依据（scripts/probe-entry.mjs + probe-entry-sim.mjs，33 年 147k 信号）：
   *   放量突破  样本外 +0.004%（19995 笔）｜样本内 +0.101%，两段同向低于全信号均值（−0.161）
   *   超卖反弹  样本外 +0.062%（46926 笔）｜样本内 −0.116%（−0.104）
   *   两者合计占信号池 **45%**，且各自由负贡献因子驱动（突破新高 −0.272、KDJ金叉 −0.615）。
   * 模拟效果（下界估计）：删掉后信号池 样本外 +0.166%→+0.291%、样本内 +0.123%→+0.285%，两段同向改善，
   *   且仍保留 44% 的样本量。
   * 若要恢复：把下面两行取消注释，但**必须先拿到"两段同向为正 + 同池超额为正"的新证据**
   *   （用 scripts/probe-entry-recheck.mjs —— 直接跑 probe-entry.mjs 是双信号口径，与下线记录不可比）。
   * 【2026-10-01 复核】外部报告质疑"误杀"（其口径超卖反弹 10 日 +2.232% 四类唯一为正）→ 复核结论维持下线：
   *   H=10 下超卖反弹确是四类里唯一超额不为负的（干净段 −0.000%≈0 / 样本内 +0.256% 已作废段），
   *   但干净段非正、两段同向为正不成立。详见 FACTOR-REGISTRY.md 四d-2。
   *
  * 信号入口演进：原"趋势跟随"（均线多头）于 2026-10-24 随技术面方向统一下线——
  *   均线多头在均值回复（反向）体系下是减分/卖出信号，不再是买点；保留 MACD金叉（两段同向为正，最优入口）。
  *   aboveMa20 在反向体系下不得作为买入触发条件，已从 MACD金叉 判定中移除（金叉仅由 macdCross==='gold' 触发）。
  * if 顺序即优先级：金叉优先。 */
  // if (t.breakHigh && Number.isFinite(t.volumeSurge) && t.volumeSurge >= 1.2) return '放量突破'; // 已下线 2026-10-01
  if (t.macdCross === 'gold') return 'MACD金叉';
  // 【已下线 2026-09-23】原「超跌修复」= aboveMa60 && !aboveMa20 && chg60d < -10 —— 条件自相矛盾：
  //   "60日跌超10%"与"站在MA60上方"几乎不可能同时成立（实测逐日命中：去掉 chg60d 时 361 次，加上后归零），
  //   界面上几乎不出现、回测永远"样本不足"。经用户确认下线。若要恢复，把下面这行加回来即可：
  //   if (t.aboveMa60 && !t.aboveMa20 && Number.isFinite(t.chg60d) && t.chg60d < -10) return '超跌修复';
  // if (t.kdjCross === 'gold' && Number.isFinite(t.rsi) && t.rsi < 45) return '超卖反弹'; // 已下线 2026-10-01
  return null;
}

/** 进场时机分型（交易员视角）：
 *  - direct   强势启动（放量突破）：现价即买点，追突破；
 *  - pullback 左侧埋伏（低位/金叉/趋势但现价高于支撑）：买回踩，等回踩到低吸区再进，不追现价；
 *  - watch    信号不明确：观望。
 *  支撑位出处：MA20 / MA60 / 近20日前低，三者取有效且贴近者；止损 = 支撑下方（破位即判断错）。 */
export function decideEntry(stock: StockRow, t: TechSignals, bars?: { high?: number; low: number; close?: number }[]): EntryPlan {
  const price = stock.price;
  // 脏数据护栏：现价缺失/停牌（NaN/0/负数）时直接给观望档、一个价都不给——
  // 否则下游所有文案（entry.time/advice/stopLoss）都会被 NaN 污染成 "--"（E2 教训）。
  if (!Number.isFinite(price) || price <= 0) {
    return {
      tag: '等待信号',
      mode: 'watch',
      advice: '行情数据异常或停牌，今天不给任何参考价；等行情恢复后再看',
      time: '行情数据异常，今日不给参考价',
      entryRef: NaN,
      support: NaN,
      stopLoss: NaN,
      risk: '行情数据异常，无法评估风险',
      supportNote: ''
    };
  }
  // ATR 波动率自适应止损（2026-10-11 补齐缺口）：
  // 止损 = 基准价 − 2×ATR(14)，带宽约束在基准下方 3%~15%。
  // 为什么改掉固定百分比：低波动票（ATR 小）固定 8% 止损会被 2% 噪声扫掉、高波动票又太窄
  // 正常波动就离场；ATR 让止损随真实波幅缩放（专业交易的标准做法）。
  // 保守层：仍保证止损严格低于买入价与加仓价（audit A3/A4），数据拿不到 ATR 时回退原固定系数。
  const atrVal = bars && bars.length >= 2 ? lastAtrOf(bars as Array<{ high: number; low: number; close: number }>) : NaN;
  const atrStopOf = (base: number): number => {
    if (!Number.isFinite(atrVal) || atrVal <= 0 || !(base > 0)) return NaN;
    const raw = base - 2 * atrVal;
    const lo = base * 0.85; // 止损最宽 15%（相对基准，防过度宽止损失去意义）
    const hi = base * 0.97; // 止损最窄 3%（相对基准，防低波动票被噪声扫掉）
    return Math.round(Math.min(Math.max(raw, lo), hi) * 100) / 100;
  };
  const stopOr = (base: number, fallback: number): number => {
    const s = atrStopOf(base);
    return Number.isFinite(s) && s > 0 ? s : fallback;
  };
  const ma20raw = t.ma20 > 0 ? t.ma20 : price;
  const ma60raw = t.ma60 > 0 ? t.ma60 : price;
  const g20 = guardSupport(price, ma20raw, price * 0.95); // 校验后的 MA20 支撑
  const g60 = guardSupport(price, ma60raw, price * 0.93); // 校验后的 MA60 支撑
  const l20 = low20Of(bars);
  // 支撑位=MA20 与 前低 中更贴近现价者（更近的支撑先接）；距现价>20% 的支撑视为"过远无实操意义"（主升中），改用统计支撑并明示风险
  const distPct = (v: number) => (price / v - 1) * 100;
  const supportCand = [g20, l20 ?? NaN].filter((v) => Number.isFinite(v) && v > 0 && v < price && distPct(v) <= 20);
  let s1: number;
  let supportNote: string;
  if (supportCand.length > 0) {
    s1 = Math.max(...supportCand);
    supportNote = s1 === l20 && Number.isFinite(l20) ? '近20日前低 ' + fmt(s1) : '20日均线 ' + fmt(s1);
  } else {
    s1 = price * 0.92;
    supportNote = '近端无有效支撑（距均线/前低过远，主升追高风险高），统计支撑 ' + fmt(s1);
  }
  const risk = buildRisk(stock, t);
  // 现价距支撑多远：≤2% 视为贴着支撑（现价进+回踩加仓都行）；>2% 且左侧形态 → 等回踩低吸
  const distSupport = (price / s1 - 1) * 100;
  const pullbackEntry = (tag: string, advice: string): EntryPlan => ({
    tag,
    mode: 'pullback',
    time: '现价 ' + fmt(price) + ' 高于低吸区，等回踩 ' + fmt(s1) + ' 附近低吸；不追现价，跌破止损价放弃',
    advice,
    entryRef: s1, // 买入价 = 回踩目标价（左侧埋伏买在低位）
    support: s1,
    // ATR 止损（回踩档买入价 = s1）；拿不到 ATR 时回退原固定系数
    stopLoss: Math.min(stopOr(s1, s1 * 0.96), price * 0.9),
    risk,
    supportNote
  });
  const directEntry = (tag: string, advice: string): EntryPlan => ({
    tag,
    mode: 'direct',
    // 「可加仓」只在真的存在更低一档时才说（支撑与现价显示同值时不提加仓，见 addableAt）
    time:
      '今日现价即可进场（强势启动不深回踩）' +
      (addableAt(price, s1) ? '，回踩 ' + fmt(s1) + ' 可加仓' : '') +
      '，跌破止损价离场',
    advice,
    entryRef: price,
    support: s1,
    // 止损价必须严格低于加仓价（支撑位）：支撑本身要给一点破位缓冲。
    // 原来写 Math.min(s1, price*0.92) —— 现价离支撑超过 8% 时 min 取到 s1，
    // 于是"跌到 8.09 元加仓"和"跌破 8.09 元立刻卖"同价同时成立，用户没法执行。
    // ATR 档用 min(stopOr(price,…), s1×0.97)：s1×0.97 恒低于加仓价，守住 A4。
    stopLoss: Math.min(stopOr(price, price * 0.92), s1 * 0.97),
    risk,
    supportNote
  });
  // 信号判定统一走 classifySignalTag（唯一真源），此处只决定"直接进场 / 等回踩"
  const sig = classifySignalTag(t);
  // 强势启动：放量突破 —— 追突破，直接进场
  if (sig === '放量突破') {
    return directEntry('放量突破', '放量突破20日高点，趋势转强；现价' + fmt(price) + '进场，回踩不破' + fmt(s1) + '可加仓（支撑：' + supportNote + '）');
  }
  // 均线多头趋势 —— 贴支撑可直接进，离支撑远则等回踩
  if (sig === '趋势跟随') {
    if (distSupport <= 2) {
      return directEntry('趋势跟随', '均线多头排列且现价贴着支撑（' + supportNote + '），现价' + fmt(price) + '进场，跌破止损离场');
    }
    return pullbackEntry('趋势跟随', '均线多头但现价高于支撑（' + supportNote + '）' + fmt(distSupport) + '%，等回踩低吸，不追高');
  }
  // MACD金叉 + 站上MA20 —— 标准左侧埋伏：等回踩低吸（金叉后常见回踩确认）
  if (sig === 'MACD金叉') {
    if (distSupport <= 2) {
      return directEntry('MACD金叉', 'MACD金叉且站上MA20，现价贴支撑（' + supportNote + '），现价' + fmt(price) + '进场，回踩' + fmt(s1) + '加仓');
    }
    return pullbackEntry('MACD金叉', 'MACD金叉但现价高于低吸区（支撑：' + supportNote + '，现价高出' + fmt(distSupport) + '%），等回踩' + fmt(s1) + '附近低吸，不追高');
  }
  // 超卖反弹 —— 左侧抄底：回踩低吸（原「超跌修复」已于 2026-09-23 下线，原因见 classifySignalTag 注释）
  if (sig === '超卖反弹') {
    return pullbackEntry('超卖反弹', 'KDJ金叉且RSI低位，等回踩' + fmt(s1) + '（支撑：' + supportNote + '）附近低吸，严格止损破前低离场');
  }
  return {
    tag: '等待信号',
    mode: 'watch',
    time: '今日信号不明确暂观望，等信号明确或回踩企稳后再进',
    advice: '当前技术信号不明确，建议今日观望；等信号明确或回踩支撑企稳后再介入',
    entryRef: s1,
    support: s1,
    stopLoss: Math.min(stopOr(price, price * 0.93), s1 * 0.95), // 止损必低于买入价（观望档无买入价，低于支撑即可）
    risk,
    supportNote
  };
}

/** 详情页「买」那一行的分段文案（唯一真源：界面与验收脚本共用，避免两处各写一套）
 *
 *  【为什么要有这个函数】原来 StockDetail 无论哪种模式都无条件拼
 *  「买：entryRef 元附近买；跌到 support 元加仓」——
 *  而 pullback/watch 两档里 entryRef 和 support 被赋成了同一个 s1，
 *  于是必然输出「19.67 元附近买；跌到 19.67 元加仓」：同一个价说两遍，恒真、零信息。
 *  加仓的真实含义是"比第一笔更低的一档"，所以只有 direct 档才存在加仓价；
 *  pullback 档只有一个进场价，watch 档根本不该给价。 */
export interface EntryStep {
  /** 数字段（会加粗上色）；纯文字段没有 num */
  num?: number;
  tone?: 'up' | 'down' | 'flat';
  text: string;
}

/** 是否已在计划买点上（唯一口径）
 *
 *  【为什么必须有这个常量/函数】原来三处各判一次「到没到买点」，阈值还不一样：
 *   ① entryBannerOf 用 px <= ref*1.015（带 1.5% 容差）
 *   ② plainCardOf 用 px <= ref（严格）
 *   ③ entryStepsOf 压根不看现价
 *  结果同一只票、同一张卡片里：徽章说「回踩到位·现在可以买」，下面却说「现价 X 元别追 → 等跌到 Y 再买」
 *  （2026-09-25 实跑 8 只真实股命中 3 只：中国平安 53.25/52.88、五粮液 69.67/68.87、中信证券 26.29/26.08）。
 *  现在三处共用本函数，口径不可能打架。 */
export function arrivedAtRef(entry: EntryPlan, price?: number): boolean {
  const px = Number(price);
  const ref = Number(entry.entryRef);
  if (!Number.isFinite(px) || !Number.isFinite(ref) || ref <= 0) return false;
  // 1.5% 容差：A股一档挂单加滑点，高于计划买点 1.5% 以内仍算"到位"
  //（这是项目一直以来的口径，A7/A10 审计断言按它验证；三处共用后不许各自再改）
  return px <= ref * 1.015;
}

/** direct 档「加仓价」那一档是否成立（唯一口径：界面三处共用，不许各自再判）
 *
 *  【为什么判据要带上显示精度】加仓的真实含义是"比第一笔更低的一档"。
 *  而支撑价（MA20 / 前低）与买入价（现价）天然近邻——两者只差几厘时 toFixed(2)
 *  后是同一个数字，用户看到的就是「现价 11.50 元买；跌到 11.50 元加仓」：恒真句、零信息。
 *  （2026-10-14 实抓：平安银行 000001「现价 11.50 元买；跌到 11.50 元加仓；跌破 11.08 元立刻卖」，
 *   audit A1/A2 报 P0；与更早的「19.67 元附近买、跌到 19.67 元加仓」同一类。）
 *  ⇒ 显示不出差别的档位一律不给：不给价、不提"加仓"这个词。 */
function addableAt(ref: number, sup: number): boolean {
  const r = Number(ref);
  const s = Number(sup);
  if (!Number.isFinite(r) || !Number.isFinite(s) || r <= 0 || s <= 0) return false;
  return s < r && fmt(s) !== fmt(r);
}

export function entryStepsOf(entry: EntryPlan, price?: number): EntryStep[] {
  // 脏数据护栏：关键价位缺失（NaN/≤0）时绝不吐 "--"（E2 教训：极端输入下
  // 文案出现"回踩到 -- 元附近买"），降级为明说"今天不给买入价"。
  const priceOk = (v: number) => Number.isFinite(v) && v > 0;
  if (entry.mode === 'direct') {
    if (!priceOk(entry.entryRef) || !priceOk(entry.support) || !priceOk(entry.stopLoss)) {
      return [{ text: '今天不给买入价：关键价位数据不完整，等行情数据恢复后再看' }];
    }
    // 直接进场：现价进第一笔，回踩支撑补第二笔，破位走
    // 支撑与买入价显示成同一个数（差几厘）时不给"加仓"那一档 —— 否则就是恒真句（见 addableAt）
    return [
      { text: '现价 ' },
      { num: entry.entryRef, tone: 'up', text: fmt(entry.entryRef) },
      ...(addableAt(entry.entryRef, entry.support)
        ? ([
            { text: ' 元买；跌到 ' },
            { num: entry.support, tone: 'flat', text: fmt(entry.support) },
            { text: ' 元加仓；跌破 ' }
          ] as EntryStep[])
        : ([{ text: ' 元买；跌破 ' }] as EntryStep[])),
      { num: entry.stopLoss, tone: 'down', text: fmt(entry.stopLoss) },
      { text: ' 元立刻卖' }
    ];
  }
  if (entry.mode === 'pullback') {
    if (!priceOk(entry.entryRef) || !priceOk(entry.stopLoss)) {
      return [{ text: '今天不给买入价：关键价位数据不完整，等行情数据恢复后再看' }];
    }
    // 左侧埋伏：只有一个进场价（就是回踩目标），没有第二笔可加的位置。
    // 现价已经跌进低吸区时必须改口——否则框头徽章写着「回踩到位·现在可以买」，
    // 同一框里这行还在说「别追现价」，两个结论打架（与 arrivedAtRef 共用同一口径）。
    if (arrivedAtRef(entry, price)) {
      return [
        { text: '现价 ' },
        { num: Number(price), tone: 'up', text: fmt(Number(price)) },
        { text: ' 元已到低吸区，按计划买；买入后跌破 ' },
        { num: entry.stopLoss, tone: 'down', text: fmt(entry.stopLoss) },
        { text: ' 元 → 止损卖出，不恋战' }
      ];
    }
    return [
      { text: '别追现价；回踩到 ' },
      { num: entry.entryRef, tone: 'up', text: fmt(entry.entryRef) },
      { text: ' 元附近买；买入后跌破 ' },
      { num: entry.stopLoss, tone: 'down', text: fmt(entry.stopLoss) },
      { text: ' 元 → 止损卖出；没买到的就别接了' }
    ];
  }
  // 观望：信号没出来就不该给价位，给了就是自相矛盾
  return [{ text: '今天信号不明确，不给买入价；等信号明确或回踩站稳再看' }];
}

/** 操作结论（唯一真源）
 *
 *  【为什么要有这个函数】详情页「买卖时机参考」框头原来挂的是 buildVerdict 的**技术评级**
 *  （buildVerdict 现已改为只给状态词：多头强势/偏多/中性/偏空…），框内挂的是按进场模式给的**操作结论**。
 *  两套判断并排 → 同一只票上一个写"买入"、一个写"别追高，等回踩再买"，
 *  用户不知道该听哪个（定语被省略，评级被误读成"现在就买"）。
 *
 *  统一口径：这个框只回答**"今天这个价位能不能动手"**，答案只由进场模式（entry.mode）决定；
 *  技术评级归「技术指标（日线）」面板，两者职责分开。 */
export type ActionTone = 'up' | 'warn' | 'dim' | 'down';

/** 荐股快照是否已过期：跨自然日 = 过期；无时间戳的旧记录 = 未知时点，一律按过期处理（保守）。
 *  【为什么按自然日不按 24 小时】荐股结论的输入是「当日行情」（均线/支撑/日线指标），
 *  过一个交易日这些输入就换了一代；周末生成的荐股周一也必须重算，不能拿周五的形态指导周一。 */
export function entryStaleOf(generatedAt: number | undefined, now = Date.now()): boolean {
  if (!Number.isFinite(generatedAt as number) || (generatedAt as number) <= 0) return true;
  const d = new Date(generatedAt as number);
  const n = new Date(now);
  return (
    d.getFullYear() !== n.getFullYear() ||
    d.getMonth() !== n.getMonth() ||
    d.getDate() !== n.getDate()
  );
}

/** 本地时区的 YYYY-MM-DD（不用 toISOString —— 那是 UTC，晚上生成的会显示成前一天） */
export function ymdLocalOf(ts: number): string {
  const d = new Date(ts);
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  );
}

/** 进场结论（荐股卡片徽章 + 个股详情页框头胶囊，同一份） */
export interface EntryBanner {
  /** 样式档：go=可进场 / wait=等回踩 / hold=别碰 */
  cls: 'go' | 'wait' | 'hold';
  /** 结论标签 */
  label: string;
  tone: ActionTone;
  /** 一行短说明（卡片副文案 / 详情页不加） */
  desc: string;
  /** 悬停说明：这个结论是怎么来的 */
  hint: string;
  /** 是否给买入价。破位档与观望档一律 false——上面写着"别碰/别买"，
   *  下面再挂一个红色买入价就是自相矛盾（用户在详情页抓出的那类毛病）。 */
  showPrice: boolean;
}

/** 进场结论的唯一真源（荐股卡片与个股详情页必须共用它）
 *
 *  【为什么必须有这个函数】原来三套结论并行：
 *   ① 详情页 `actionOf()` —— 只看 entry.mode，**不看现价**（3 档）
 *   ② 荐股卡片里的匿名 `entryBanner` —— 看现价（5 档）
 *   ③ `plainCardOf.action` —— 从未被任何地方渲染的死字段（3 档）
 *
 *  后果是**真的跨页矛盾**：同一只等回踩档的股票，现价已跌进低吸区时，
 *  卡片说「回踩到位·现在进场」（可以买），详情页却说「别追高，等回踩再买」（别买）。
 *  同一个人、同一只票、两个页给的结论相反。
 *
 *  现在两页共用本函数，口径不可能打架，且两处都考虑现价与关键价的相对位置。 */
export function entryBannerOf(entry: EntryPlan, price: number): EntryBanner {
  const px = Number(price);
  const ref = Number(entry.entryRef);
  const sup = Number(entry.support);

  // 1) 已跌破支撑：技术信号再好也先别碰，且不给买入价
  if (Number.isFinite(px) && Number.isFinite(sup) && sup > 0 && px < sup) {
    return {
      cls: 'hold',
      label: '破位观望',
      tone: 'down',
      desc:
        '现价 ' + fmt(px) + ' 已跌破支撑 ' + fmt(sup) + '（' + entry.supportNote + '），暂停进场，等企稳信号',
      hint:
        '现价已跌破 ' + fmt(sup) + ' 支撑（' + entry.supportNote + '），此时进场等于接下跌的刀，等重新站稳再看。',
      showPrice: false
    };
  }

  // 2) 直接买档：现价即可进第一笔
  if (entry.mode === 'direct') {
    // 荐股卡片用的是荐股那一刻的快照计划价（direct 档 entryRef = 荐股时现价）。
    // 实时价已高出计划买点 2% 以上时，"现在可以买"已过期——照现价追等于抬高成本，
    // 徽章却还红字喊买（2026-09-25 用户实抓"红字买入 + 买入价19.6 + 现价21.3"那类矛盾）。
    if (Number.isFinite(px) && Number.isFinite(ref) && ref > 0 && px > ref * 1.02) {
      return {
        cls: 'wait',
        label: '高于买点，等回踩',
        tone: 'warn',
        desc: entry.time,
        hint:
          '计划买点 ' + fmt(ref) + '，现价 ' + fmt(px) + ' 已高出 ' + ((px / ref - 1) * 100).toFixed(1) +
          '%，现在买等于追高；等回踩计划买点附近再进。',
        showPrice: true
      };
    }
    return {
      cls: 'go',
      label: '现价符合买入条件',
      tone: 'up',
      desc: entry.time,
      hint: '技术信号明确（' + entry.tag + '），且现价离支撑不远，今天这个价位可以直接进第一笔。',
      showPrice: true
    };
  }

  // 3) 等回踩档：按现价与计划买点的相对位置分两种说法
  //    （原来不看现价，会出现"现价已经跌进低吸区了，还叫人等跌到 X 元再买"的废话）
  if (entry.mode === 'pullback') {
    // 唯一口径：到没到买点一律走 arrivedAtRef（与 plainCardOf / entryStepsOf 共用）
    if (arrivedAtRef(entry, px)) {
      return {
        cls: 'go',
        label: '回踩到位·符合买入条件',
        tone: 'up',
        desc: '现价 ' + fmt(px) + ' 已到计划买点 ' + fmt(ref) + '，可以按计划进',
        hint:
          '现价 ' + fmt(px) + ' 已跌进低吸区（计划买点 ' + fmt(ref) + '），原计划可以执行了。',
        showPrice: true
      };
    }
    return {
      cls: 'wait',
      label: '高于买点，等回踩',
      tone: 'warn',
      desc: entry.time,
      hint:
        Number.isFinite(px) && Number.isFinite(ref) && ref > 0
          ? '技术面偏多（' + entry.tag + '），但现价 ' + fmt(px) + ' 高于低吸区 ' + fmt(ref) +
            '，现在买等于追高；等回踩到 ' + fmt(ref) + ' 附近再进。'
          : '技术面偏多（' + entry.tag + '），但现价已高出计划买点，现在买等于追高；等回踩到计划买点附近再进。',
      showPrice: true
    };
  }

  // 4) 观望档：没有可执行的进场时机，一个价都不给
  return {
    cls: 'hold',
    label: '条件未齐，再看看',
    tone: 'dim',
    desc: entry.time,
    hint: '今天没有明确的技术信号，进场时机不成立，所以不给买入价。',
    showPrice: false
  };
}

/** 日线波段那一列的价位行（唯一真源：界面不再自己拼，避免与上方结论打架）
 *
 *  【为什么要有这个函数】原来这一列无条件渲染三样东西：
 *   ① "进场时间"长文案 —— 里面已经写了价（"等回踩 52.88 附近低吸"）；
 *   ② 价位行「买入价 / 支撑位 / 止损参考」；
 *   ③ advice 说明。
 * 三样里 ①② 是同一个价说两遍；且 ② 在等回踩档 entryRef 与 support 同值（再重复一次），
 * 在观望档更离谱——框里刚说"不给买入价"，下面照样列"买入价 X 元"，自相矛盾。
 *
 *  现在的口径：这一列**只给数字**（价位行的职责），解释交给下方 advice 一句。
 *   - 直接买档：有第二档更低价，所以有"加仓价"；
 *   - 等回踩档：只有一个进场价（回踩目标），没有加仓价；
 *   - 观望档：一个价都不给，只写明"今日不出价"。 */
export interface EntryRow {
  label: string;
  value: string;
  tone?: 'up' | 'down';
  hint?: string;
}

export function entryRowsOf(entry: EntryPlan, price?: number): EntryRow[] {
  // 已跌破支撑：与上方徽章「破位观望」保持一致——一个价都不给。
  // （否则徽章说别碰、下面照样挂一个买入价，又是自相矛盾）
  const px = Number(price);
  const sup = Number(entry.support);
  if (Number.isFinite(px) && Number.isFinite(sup) && sup > 0 && px < sup) {
    return [
      { label: '买入价', value: '今日不出价', hint: '现价已跌破支撑 ' + fmt(sup) + '，先等企稳' }
    ];
  }
  if (entry.mode === 'direct') {
    const rows: EntryRow[] = [
      { label: '买入价', value: fmt(entry.entryRef), tone: 'up', hint: '按现价进第一笔' }
    ];
    // 支撑与买入价显示同值（差几厘）时不给「加仓价」—— 同一行两个一样的数=恒真句（见 addableAt）
    if (addableAt(entry.entryRef, entry.support)) {
      rows.push({ label: '加仓价', value: fmt(entry.support), hint: entry.supportNote });
    }
    rows.push({ label: '止损参考', value: fmt(entry.stopLoss), tone: 'down' });
    return rows;
  }
  if (entry.mode === 'pullback') {
    return [
      { label: '回踩买点', value: fmt(entry.entryRef), tone: 'up', hint: entry.supportNote },
      { label: '止损参考', value: fmt(entry.stopLoss), tone: 'down' }
    ];
  }
  // 观望档：不给价，但要把"不给"写明，否则看上去像没加载出来
  return [
    { label: '买入价', value: '今日不出价，等信号', hint: '今天没有明确的技术信号，进场时机不成立' }
  ];
}

/** 详情页「卖出参考」那一列的展示（唯一真源：与荐股卡片「何时卖」同一口径）
 *
 *  【为什么要有这个函数】原来详情页无条件渲染「止盈参考 / 第一目标 / 第二目标」三个价，
 *  再挂一句含止损价的 advice —— 而同一只票的荐股卡片在观望/破位档写的是
 *  「今天不出价 → 还没买就谈不上卖」（plainCardOf 的 hold 分支）。
 *  于是同一个人、同一只票：卡片说"还没买谈不上卖"；详情页左列「买入价 今日不出价」旁边
 *  照样挂着 284.39 / 288.83 / 361.04 和「跌破 257.68 止损离场」——
 *  同一个框里刚说"今日不出价"，右列又给出四个价（2026-10-16 实跑 10 只真实股命中 5 只：
 *  宁德时代 300750 / 中国平安 601318 / 中信证券 600030 / 紫金矿业 601899 / 比亚迪 002594）。
 *
 *  出价与否的唯一判据 = entryBanner.showPrice（与 entryRowsOf / plainCardOf / entryStepsOf 同一份），
 *  不在这里另判一遍档位。 */
export interface SellRow {
  label: string;
  value: string;
  tone?: 'up' | 'down';
}
export interface SellView {
  rows: SellRow[];
  note: string;
}

export function sellViewOf(showPrice: boolean, sell: SellPlan): SellView {
  if (!showPrice) {
    return {
      rows: [{ label: '卖出参考', value: '今日不出价' }],
      note: '今天不出价 → 还没买就谈不上卖，等买点出现后再看卖点'
    };
  }
  // 三档按价位从低到高（止盈参考 → 第一目标 → 第二目标），与 buildSellPlan 的强制递增同源
  return {
    rows: [
      { label: '止盈参考', value: fmt(sell.stopUp) },
      { label: '第一目标', value: fmt(sell.target), tone: 'up' },
      { label: '第二目标', value: fmt(sell.target2), tone: 'up' }
    ],
    note: sell.signal + ' · ' + sell.advice
  };
}

function buildRisk(stock: StockRow, t: TechSignals): string {
  const risks: string[] = [];
  if (Number.isFinite(t.rsi) && t.rsi > 75) risks.push('RSI超买，追高回撤风险大');
  if (Number.isFinite(t.chg60d) && t.chg60d > 50) risks.push('60日涨幅已高，注意获利盘兑现');
  if (Number.isFinite(stock.pe) && stock.pe <= 0) risks.push('公司亏损，估值支撑弱');
  if (Number.isFinite(stock.turnover) && stock.turnover > 25) risks.push('换手过热，短线博弈剧烈');
  if (Number.isFinite(stock.amplitude) && stock.amplitude > 8) risks.push('日内振幅大，波动风险高');
  return risks.length > 0 ? risks.join('；') : '常规波动风险，注意仓位控制';
}

/* ---------------- 卖出时机（止盈/离场参考） ---------------- */

export interface SellPlan {
  target: number;  // 第一目标位（近期压力）
  target2: number; // 第二目标位（强压力/统计目标）
  stopUp: number;  // 止盈参考（浮盈兑现位）
  signal: string;  // 卖出触发信号描述
  advice: string;
}

/** 基于真实K线/行情构建卖出参考：压力位 + 止盈档 + 离场信号 */
export function buildSellPlan(bars: KlineBar[], stock: StockRow, t: TechSignals, entry: EntryPlan): SellPlan {
  const price = stock.price;
  const closes = bars.map((b) => b.close);
  // 60日最高/最低
  const highs = bars.slice(-61, -1).map((b) => b.high);
  const lows = bars.slice(-61, -1).map((b) => b.low);
  const high60 = highs.length ? Math.max(...highs) : price;
  const low60 = lows.length ? Math.min(...lows) : price;
  // BOLL 上轨（近期压力）
  const b = bollOf(closes);
  const bollUp = Number.isFinite(b.up[b.up.length - 1]) ? b.up[b.up.length - 1] : NaN;
  // 第一目标：取高于现价的最近压力（BOLL上轨 / 60日高 / 现价+4%）；压力位超现价 3 倍视为失真剔除
  const candidates = [bollUp, high60, price * 1.04].filter(
    (v) => Number.isFinite(v) && v > price && v < price * 3
  );
  const target = candidates.length > 0 ? Math.min(...candidates) : price * 1.05;
  // 第二目标（时间轴≤半个月）：真实阻力（120日高点）优先 —— 统计区间外推没有依据，
  // 真实前期高点才是"看高至哪里"的依据；无上方阻力时退化统计区间。
  // 恒 ≥ 第一目标的 1.06 倍，保住「止盈参考 < 第一目标 < 第二目标」的顺序（audit B6）。
  const highs120 = bars
    .slice(-121, -1)
    .map((b) => b.high)
    .filter((v) => Number.isFinite(v) && v > 0);
  const high120 = highs120.length ? Math.max(...highs120) : NaN;
  const t2Resist = Number.isFinite(high120) && high120 > price ? Math.min(high120, price * 1.3) : price * 1.15;
  const t2Fallback = Number.isFinite(entry.entryRef) && entry.entryRef > 0 ? entry.entryRef * 1.12 : price * 1.12;
  const target2 = Math.min(Math.max(t2Resist, t2Fallback, target * 1.06), price * 1.3);
  // 止盈参考必须落在「现价 → 第一目标」之间。
  // 原来写 max(price*1.05, entryRef*1.05)，而第一目标恒 ≤ price*1.04（price*1.04 必在候选里），
  // 于是三档恒为 第一目标 < 止盈参考 < 第二目标 —— 界面上"涨到 11.71 卖一半"之后
  // 又冒出一句"浮盈达 11.87 可先兑现一部分"，顺序不成立、用户没法执行（2026-09-25 实跑 8/8 命中）。
  const stopUp = Math.round((price + (target - price) * 0.6) * 100) / 100;

  // 【展示层去重】三档在界面上（卡片人话 / 详情页长句 / 三档参考）一律印 2 位小数，
  // 若两档四舍五入后落到同一个价，用户看到的是「涨到 11.75 元 → 先卖一点落袋；
  // 涨到 11.75 元 → 卖一半」—— 同一价位挂两档操作，等于没给参考。
  // 故先把三档对齐到 2 位小数，再强制严格递增：止盈参考 < 第一目标 < 第二目标。
  // （2026-10-12 实跑抓出：平安银行 现价紧贴第一目标时，0.6 分位与目标位在小数第二位撞上）
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const sellT2 = round2(target2);
  const sellT1 = round2(target) < sellT2 ? round2(target) : round2(sellT2 - 0.01);
  const sellSU = round2(stopUp) < sellT1 ? round2(stopUp) : round2(sellT1 - 0.01);

  const bits: string[] = [];
  if (Number.isFinite(t.rsi) && t.rsi > 80) bits.push('RSI超买（>80）');
  if (t.macdCross === 'death') bits.push('MACD死叉');
  if (t.breakHigh === false && Number.isFinite(t.ma20) && price < t.ma20) bits.push('跌破MA20');
  if (Number.isFinite(t.chg60d) && t.chg60d > 60) bits.push('60日涨幅偏高，谨防获利兑现');
  const signal =
    bits.length > 0
      ? bits.join(' 或 ') + ' 时应减仓/离场'
      : '触及目标位分批止盈，跌破止损价或MACD死叉时离场';
  // 【顺序必须按价位从低到高】stopUp(止盈参考) < target(第一目标) < target2(第二目标)。
  // 原来写成「站稳 target 可看高至 target2；浮盈达 stopUp 可先兑现一部分」——
  // 上方卖出三档是按 22.84 → 23.19 → 24.58 从低到高排的，这句却先说 23.19 再说 22.84，
  // 同一个框里两种相反的顺序（2026-10-09 实跑：水羊股份 卡片 22.84/23.19/24.58，
  // 长句却是「站稳 23.19 可看高至 24.58；浮盈达 22.84 可先兑现一部分」）。
  const advice =
    '涨到 ' +
    fmt(sellSU) +
    ' 可先兑现一部分；站稳 ' +
    fmt(sellT1) +
    ' 可看高至 ' +
    fmt(sellT2) +
    // 止损口径统一指向 entry.stopLoss：它已经不等于支撑位了，
    // 此处若继续说"跌破支撑"，就会和左列「止损参考」打架
    '；跌破 ' +
    fmt(entry.stopLoss) +
    ' 止损离场。';
  return { target: sellT1, target2: sellT2, stopUp: sellSU, signal, advice };
}

function fmt(v: number): string {
  return Number.isFinite(v) ? v.toFixed(2) : '--';
}

/* ---------------- 日内实时进场参考（分时） ----------------
   日线买卖时机参考是"波段级"（支撑=MA20/前低，大涨日现价会脱离支撑，看起来滞后）；
   盘中用户要的是"现在能不能进、什么价进"——用分时均价线/当日高低给出实时可执行参考 */
export interface IntradayPlan {
  ok: boolean;
  avg: number;      // 分时均价线（当日持仓成本）
  distAvg: number;  // 现价相对分时均价偏离 %
  dayLow: number;
  dayHigh: number;
  state: 'now' | 'pullback' | 'far' | 'weak' | 'limit' | 'none';
  label: string;
  refPrice: number; // 日内参考进场价
  advice: string;
}

export function intradayEntryOf(stock: StockRow, points: MinutePoint[]): IntradayPlan {
  const price = stock.price;
  const dayLow = Number.isFinite(stock.low) && stock.low > 0 ? stock.low : price;
  const dayHigh = Number.isFinite(stock.high) && stock.high > 0 ? stock.high : price;
  const empty = (label: string, advice = ''): IntradayPlan => ({
    ok: false, avg: NaN, distAvg: NaN, dayLow, dayHigh, state: 'none', label, refPrice: price, advice
  });
  if (!points || points.length < 2) return empty('分时数据未就绪', '稍后自动刷新；当前先参考下方日线买卖时机');
  // 分时均价 = 总成交额 / 总成交量
  // 腾讯分时接口 volume/amount 为「截至该分钟的累计值」→ 直接取最后一根即精确均价；
  // mock/增量形态（amount=0）退化为价格加权均价
  let lastAmt = 0;
  let lastVol = 0;
  for (const p of points) {
    if (Number.isFinite(p.amount) && p.amount > 0 && p.volume > 0) {
      lastAmt = p.amount;
      lastVol = p.volume;
    }
  }
  let avg = 0;
  if (lastAmt > 0 && lastVol > 0) {
    avg = lastAmt / (lastVol * 100); // volume 单位=手（1手=100股）
  } else {
    let wAmt = 0;
    let wVol = 0;
    for (const p of points) {
      wAmt += p.price * p.volume;
      wVol += p.volume;
    }
    avg = wVol > 0 ? wAmt / (wVol * 100) : 0;
  }
  if (!(avg > 0)) return empty('分时量能不足', '');
  const distAvg = (price / avg - 1) * 100;
  // 涨跌幅限制：只由板块决定（创业板 20%，其余 10%）。
  // 2026-07-06 起沪深主板 ST 与 *ST 已由 5% 改为 10%，故不再按风险警示降档（见 utils/flags.ts）。
  // （⚠️ 别写成「S T 斜杠星 S T」那种串：行注释里出现块注释开头符号，会让"剥注释"的断言把后面的代码整段吃掉）
  const limitPct = limitBandOf(stock.code, stock.name);
  const nearLimit = Number.isFinite(stock.pct) && stock.pct >= limitPct - 0.8;
  const s = (v: number) => fmt(v);
  const sign = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
  if (nearLimit) {
    return { ok: true, avg, distAvg, dayLow, dayHigh, state: 'limit', label: '接近涨停·不追高', refPrice: price,
      advice: '现价 ' + s(price) + '（+' + (stock.pct ?? 0).toFixed(1) + '%）已接近涨停，无法按常态价进场；若盘中打开涨停可观察回封强度，或等次日竞价再决策' };
  }
  if (distAvg < -1.5) {
    return { ok: true, avg, distAvg, dayLow, dayHigh, state: 'weak', label: '跌破分时均价·观望', refPrice: dayLow,
      advice: '现价 ' + s(price) + ' 跌破分时均价 ' + s(avg) + '（-' + Math.abs(distAvg).toFixed(1) + '%），短线转弱；等收复均价或回踩当日低点 ' + s(dayLow) + ' 企稳再考虑，破新低离场' };
  }
  if (distAvg <= 2.5) {
    return { ok: true, avg, distAvg, dayLow, dayHigh, state: 'now', label: '日内可进场（贴均价）', refPrice: price,
      advice: '现价 ' + s(price) + ' 贴近分时均价 ' + s(avg) + '（' + sign(distAvg) + '），日内可分批进场；跌破当日低点 ' + s(dayLow) + ' 离场' };
  }
  if (distAvg <= 8) {
    return { ok: true, avg, distAvg, dayLow, dayHigh, state: 'pullback', label: '强势·回踩均价低吸', refPrice: avg,
      advice: '现价 ' + s(price) + ' 高于分时均价 ' + s(avg) + '（+' + distAvg.toFixed(1) + '%），等回踩均价 ' + s(avg) + ' 附近低吸，不追高；回踩不破可进' };
  }
  return { ok: true, avg, distAvg, dayLow, dayHigh, state: 'far', label: '远离均价·严禁追高', refPrice: avg,
    advice: '现价 ' + s(price) + ' 偏离分时均价 ' + s(avg) + '（+' + distAvg.toFixed(1) + '%）过大，追高风险极高；仅激进者放量突破当日高点 ' + s(dayHigh) + ' 可小仓试探，否则等回踩' };
}

/** 日内实时块怎么展示 —— 与日线结论协调的唯一真源。
 *
 *  【为什么要有这个函数】详情页「买卖时机参考」框的最终行动结论在框头徽章（entryBannerOf），
 *  而「日内实时」子块有自己按分时均价算的一套战术价。两套各说各的，2026-09-25 用户实抓：
 *  徽章「别追高，等回踩再买」、买行「别追现价；回踩到 32.10 附近买」，
 *  日内却红字「日内参考进场 32.63」——同一框两个进场价，用户没法决定"21.3 进场还是 19.6 附近买"。
 *
 *  统一口径：只有日线说"可以买"（go 档）时，日内子块才允许给自己的战术进场价；
 *  日线说"等回踩/别买"（wait/hold 档）时，日内只报事实（相对均价、均价本身），
 *  不给价、不给"可进场/低吸"之类行动词，明示"以日线计划为准"。 */
export interface IntradayBlock {
  /** 「当前状态」行的展示文本 */
  stateLabel: string;
  stateTone: 'up' | 'warn' | 'dim';
  /** 「日内参考进场」行的展示文本 */
  priceValue: string;
  priceTone: 'up' | 'dim';
  priceHint: string;
  /** 块底说明文字；日线非 go 档必须为空（原文含"日内可分批进场"等行动词，与徽章打架） */
  advice: string;
}

export function intradayBlockView(dayCls: 'go' | 'wait' | 'hold', p: IntradayPlan): IntradayBlock {
  // 日内"给价"状态：now(贴均价可进)/pullback(回踩均价低吸)/far(远离均价等回踩)
  const gives = p.state === 'now' || p.state === 'pullback' || p.state === 'far';
  if (dayCls === 'go') {
    // 日线已说"可以买"：日内战术价可正常给；分时偏弱/临近涨停/未就绪仍不挂价
    const show = gives && Number.isFinite(p.refPrice);
    return {
      stateLabel: p.label,
      stateTone: p.state === 'now' ? 'up' : 'warn',
      priceValue: show ? fmt(p.refPrice)
        : p.state === 'none' ? '分时未就绪'
          : p.state === 'weak' ? '分时偏弱·暂不给价'
            : p.state === 'limit' ? '临近涨停·不追高' : '暂不给价',
      priceTone: show ? 'up' : 'dim',
      priceHint: '',
      advice: p.advice
    };
  }
  // 日线没说"现在买"：日内子块只报事实，不给第二个进场价（2026-09-25 用户实抓的那类矛盾）
  const facts: Record<string, string> = {
    now: '贴近分时均价',
    pullback: '高于分时均价',
    far: '远离分时均价',
    weak: '跌破分时均价',
    limit: '接近涨停',
    none: '分时未就绪'
  };
  const dist = Number.isFinite(p.distAvg)
    ? '（相对均价 ' + (p.distAvg >= 0 ? '+' : '') + p.distAvg.toFixed(1) + '%）'
    : '';
  return {
    stateLabel: (facts[p.state] ?? p.label) + dist,
    stateTone: 'dim',
    priceValue: '以日线计划为准',
    priceTone: 'dim',
    priceHint: '日线计划价见下方「日线波段」；日内分时状态仅作观察，不单独给进场价',
    advice: ''
  };
}

function bollOf(closes: number[]) {
  const n = 20;
  const up: number[] = [];
  const low: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < n - 1) {
      up.push(NaN);
      low.push(NaN);
      continue;
    }
    let sum = 0;
    for (let j = i - n + 1; j <= i; j++) sum += closes[j];
    const m = sum / n;
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (closes[j] - m) * (closes[j] - m);
    const sd = Math.sqrt(v / n);
    up.push(m + 2 * sd);
    low.push(m - 2 * sd);
  }
  return { up, low };
}

/* ---------------- 综合技术状态评级（只描述状态，不给行动结论） ---------------- */

export interface Verdict {
  label: string; // 多头强势 / 偏多 / 温和偏多 / 中性 / 偏空 / 空头强势
  cls: 'strong-buy' | 'buy' | 'hold' | 'sell' | 'strong-sell';
  reason: string;
}

export function buildVerdict(stock: StockRow, t: TechSignals): Verdict {
  let score = 0;
  if (t.macdCross === 'gold') score += 3;
  else if (t.macdCross === 'death') score -= 3;
  /* 【2026-10-01 同步移除】KDJ金叉(+1)、突破新高(+2)：与 techScoreOf 同源依据，
   *   这两条在 33 年数据上是负贡献（probe-factors.mjs），评级里也不该给它们加权。
   * 【2026-10-24 方向统一】均线多头/站上MA20/站上MA60 的原多头加分（+2/+1/+1）下线：
   *   技术面已统一为均值回复（反向），均线多头是减分信号，评级不得再当多头加分。 */
  if (Number.isFinite(t.rsi)) {
    if (t.rsi < 30) score += 1; // 超卖
    else if (t.rsi > 80) score -= 3;
    else if (t.rsi > 70) score -= 1;
  }
  // 标签只允许"状态词"，禁止出现 买入/卖出/持有 等行动词——
  // 行动结论全站唯一出口是 entryBannerOf（买卖时机参考）。
  // 否则同一页"技术面·强烈买入"与"别追高，等回踩再买"互相打架（2026-09-24 用户实抓）。
  const grade =
    score >= 7
      ? ({ label: '多头强势', cls: 'strong-buy' } as const)
      : score >= 4
        ? ({ label: '偏多', cls: 'buy' } as const)
        : score >= 1
          ? ({ label: '温和偏多', cls: 'hold' } as const)
          : score <= -4
            ? ({ label: '空头强势', cls: 'strong-sell' } as const)
            : score <= -1
              ? ({ label: '偏空', cls: 'sell' } as const)
              : ({ label: '中性', cls: 'hold' } as const);
  const bits: string[] = [];
  if (t.macdCross === 'gold') bits.push('MACD金叉');
  if (t.macdCross === 'death') bits.push('MACD死叉');
  if (t.maAlign) bits.push('均线多头');
  if (!t.maAlign && t.aboveMa60 && !t.aboveMa20) bits.push('均线纠缠');
  if (t.breakHigh) bits.push('放量突破');
  if (Number.isFinite(t.rsi) && t.rsi > 80) bits.push('RSI超买');
  if (Number.isFinite(t.rsi) && t.rsi < 30) bits.push('RSI超卖');
  return {
    label: grade.label,
    cls: grade.cls,
    reason: bits.length > 0 ? bits.slice(0, 3).join('、') : '技术信号中性'
  };
}

/* ---------------- 涨势预测（历史统计推演，时间轴≤10个交易日=半个月） ---------------- */

export interface Forecast {
  p3: number; // 3日后上涨的历史频率 %（去重叠取样，非预测概率）
  p5: number; // 5日（一周）后上涨的历史频率 %
  p10: number; // 10日（半个月）后上涨的历史频率 %
  p20: number; // 20日（一个月）后上涨的历史频率 %（中线趋势参考）
  target3: [number, number];
  target5: [number, number];
  target10: [number, number]; // 半个月目标区间（上沿封顶 +25%）
  target20: [number, number]; // 一个月目标区间
  samples: number;
  vol: number; // 20日年化波动率参考
}

/**
 * 基于个股历史日K的滚动收益统计：3/5/10/20 个交易日后「上涨频率」与 25%~75% 分位目标区间。
 *
 * ⚠️ 口径说明（重要）：
 *  1. 这是**无条件历史频率**，不是预测模型 —— 它不看信号、不看估值，任何票都能算出数字，
 *     长期上涨的票天然高概率。展示时必须以「历史频率」而非「预测概率」来理解。
 *  2. 取样**按周期步长去重叠**（h=10 就每 10 个交易日取一个起点）。此前是每个交易日都计一次，
 *     3/5/10/20 日窗口彼此高度重叠 —— 同一个行情被反复计数，概率被系统性抬高；
 *     而回测口径本身是去重叠的，两处不一致会让"预测"看起来比"回测胜率"漂亮得多。
 *  3. 为保住 ≥20 个不重叠样本，回看窗口放宽到 600 个交易日；上市不足约 11 个月的票不出预测（宁可空着）。
 */
export function forecastFromBars(bars: KlineBar[], price: number): Forecast | null {
  const closes = bars.map((b) => b.close).filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 230) return null; // 10 日不重叠样本需 ≥20 个 → 至少 ~221 根
  const n = closes.length;
  const horizon = Math.min(600, n - 21);

  /** 按 h 个交易日为步长取样（窗口互不重叠）：返回上涨标记与区间收益 */
  const series = (h: number) => {
    const wins: number[] = [];
    const rets: number[] = [];
    for (let i = n - horizon; i + h <= n - 1; i += h) {
      const base = closes[i];
      const fwd = closes[i + h];
      if (!(base > 0) || !Number.isFinite(fwd)) continue;
      rets.push(fwd / base - 1);
      wins.push(fwd > base ? 1 : 0);
    }
    return { wins, rets };
  };
  const s3 = series(3);
  const s5 = series(5);
  const s10 = series(10);
  const s20 = series(20);
  if (s10.wins.length < 20) return null;
  const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const pct = (a: number[]) => Math.round(avg(a) * 1000) / 10;
  const q = (arr: number[], qv: number) => {
    const s = [...arr].sort((a, b) => a - b);
    const idx = Math.min(s.length - 1, Math.max(0, Math.round(qv * (s.length - 1))));
    return s[idx];
  };
  const target3: [number, number] = [price * (1 + q(s3.rets, 0.25)), price * (1 + q(s3.rets, 0.75))];
  const target5: [number, number] = [price * (1 + q(s5.rets, 0.25)), price * (1 + q(s5.rets, 0.75))];
  // 10日（半个月）区间上沿封顶 +25%（时间轴≤半个月，不做远期夸张外推）；20日上沿封顶 +40%
  const target10: [number, number] = [price * (1 + q(s10.rets, 0.25)), Math.min(price * (1 + q(s10.rets, 0.75)), price * 1.25)];
  const target20: [number, number] = [price * (1 + q(s20.rets, 0.25)), Math.min(price * (1 + q(s20.rets, 0.75)), price * 1.4)];
  // 20日波动率（年化）
  const rets = closes.slice(-41).map((c, i, a) => (i === 0 ? 0 : c / a[i - 1] - 1)).filter((v) => v !== 0);
  const mean = avg(rets);
  const varSum = rets.reduce((s, v) => s + (v - mean) * (v - mean), 0) / Math.max(1, rets.length - 1);
  const vol = Math.round(Math.sqrt(varSum) * Math.sqrt(252) * 1000) / 100;
  return { p3: pct(s3.wins), p5: pct(s5.wins), p10: pct(s10.wins), p20: pct(s20.wins), target3, target5, target10, target20, samples: s10.wins.length, vol };
}

/* ---------------- 信号历史胜率回测（真实历史K线） ---------------- */

export interface BacktestStat {
  signalName: string;
  win3: number;  // %
  win5: number;
  win10: number; // 10日（半个月）胜率，作为验证/升级基准
  win20: number; // 20日（一个月）胜率，中线趋势验证
  bigGain10: number; // 10日（半个月）涨幅≥8% 占比 %（大涨占比，验收标准）
  bigGain20: number; // 20日（一个月）涨幅≥8% 占比 %
  samples: number; // 历史信号次数
  avgR3: number;   // 3日均收益 %
  avgR5: number;
  avgR10: number;  // 10日（半个月）均收益 %
  avgR20: number;  // 20日（一个月）均收益 %
}

/** 原 signalGoldCross / signalBreakout / signalTrend / signalOversold / signalRecover
 *  五个独立简化实现已删除 —— 它们与界面触发条件口径不一致（最典型：回测把"MACD金叉"写成
 *  DIF 上穿零轴，与界面用的 DIF 上穿 DEA 不等价），导致卡片上"信号历史胜率"统计的不是该信号。
 *  回测现在与界面共用 classifySignalTag（唯一真源）。 */

function avg(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

/** 回测最小样本数：少于该次数不显示胜率（原先 ≥2 次就报胜率，噪声远大于信息） */
export const BT_MIN_SAMPLES = 20;
/** 去重叠窗口（交易日）：与 10 日持有期一致 —— 同一波信号在持仓期内不重复计数 */
export const BT_COOLDOWN = 10;
/** 预热根数：前 60 根只用于指标成形、不产生样本（改这里等于改样本集，唯一真源） */
export const BT_WARMUP = 60;
/** 最长持有期（交易日）：20 日 = 一个月，也是全部回测窗口的上限 */
export const BT_MAX_HORIZON = 20;

/** 用真实历史K线回测某信号的胜率（信号确认后 3/5/10/20 个交易日的上涨比例与净收益）
 *
 *  与旧实现的本质区别（这才是"信号历史胜率"第一次真正成立）：
 *  ① 判定口径与界面同源 —— 逐 bar 用 computeTechSeries 取指标、再调 classifySignalTag，
 *     不再各自维护一套简化公式（旧版把"MACD金叉"回测成 DIF 上穿零轴，与界面不等价）；
 *  ② 只在信号"从无到有"那一刻计入 —— 信号会连续多日成立，逐日计入会导致样本严重自相关；
 *  ③ 去重叠 —— 距上次计入不足 BT_COOLDOWN 个交易日的同一信号跳过（持仓期内不重复开仓）；
 *  ④ 样本门槛 BT_MIN_SAMPLES —— 不足直接返回 null，界面显示"样本不足"。
 *
 *  【2026-10-08 修 P0-2：交易口径与实盘对账（lib/recSettle.ts）对齐】
 *  旧版把"信号当日收盘价"当买入价、且不扣任何交易成本 —— 但信号要收盘后才成立，
 *  现实中最早只能**次日开盘**成交。于是同一张卡片上「信号历史回测」与「实盘对账」
 *  并排却用两套算法给出两个 5 日胜率，前者系统性偏乐观。
 *  现在一律走 recSettle 的唯一真源：
 *    · 入场 = 信号确认日(i)之后第一个交易日(i+1)的**开盘价**
 *    · 出场 = 再持有 h 个交易日后的**收盘价**
 *    · 收益 = 毛收益 − ROUND_TRIP_COST(0.202%)，胜率按**扣成本后的净收益**判定
 *    · 次日一字板（开=高=低 且 涨幅达板块阈值）= 买不到，该样本不计入
 *  ⚠️ 数字会比旧版难看（这正是修它的目的）—— 不许为了让数字好看改回去。 */
export function backtestSignal(bars: KlineBar[], tag: string, code: string, name?: string): BacktestStat | null {
  const HORIZONS = [3, 5, 10, 20] as const;
  if (bars.length < 90) return null;
  const series = computeTechSeries(bars);
  const win: Record<number, number[]> = { 3: [], 5: [], 10: [], 20: [] };
  const ret: Record<number, number[]> = { 3: [], 5: [], 10: [], 20: [] };
  const gain: Record<number, number[]> = { 10: [], 20: [] }; // 大涨（≥8%）样本
  let prevTag: string | null = null; // 上一根 bar 的信号，用于识别"从无到有"
  let lastHit = -Infinity;           // 上次计入样本的索引，用于去重叠
  // 上界保证 20 个交易日也走得完：买入日 i+1 + 持有 20 日 ≤ 末根
  for (let i = BT_WARMUP; i < bars.length - 1 - BT_MAX_HORIZON; i++) {
    const cur = classifySignalTag(techAt(series, i));
    const isNewAppear = cur !== null && cur !== prevTag;
    prevTag = cur;
    if (!isNewAppear || cur !== tag) continue;
    if (i - lastHit < BT_COOLDOWN) continue; // 与上一波间隔过近：同一波，跳过
    lastHit = i;
    const buyBar = bars[i + 1];
    const buy = buyBar.open;
    if (!Number.isFinite(buy) || buy <= 0) continue;
    // 次日一字板买不到（与 recSettle 同判据）→ 该样本不计入
    const prevClose = bars[i].close;
    if (Number.isFinite(prevClose) && prevClose > 0) {
      const oneWord = buyBar.open === buyBar.high && buyBar.high === buyBar.low;
      if (oneWord && (buy / prevClose - 1) * 100 >= limitDetectOf(code, name)) continue;
    }
    for (const h of HORIZONS) {
      const sell = bars[i + 1 + h]?.close;
      if (!Number.isFinite(sell) || sell <= 0) continue;
      const net = (sell / buy - 1) * 100 - ROUND_TRIP_COST; // 扣往返成本后的净收益 %
      win[h].push(net > 0 ? 1 : 0);
      ret[h].push(net);
      if (h === 10 || h === 20) gain[h].push(net >= 8 ? 1 : 0);
    }
  }
  if (win[3].length < BT_MIN_SAMPLES) return null; // 样本不足：不显示胜率（旧版 ≥2 次即报，噪声大）
  const pct = (a: number[]) => Math.round((a.reduce((s, v) => s + v, 0) / a.length) * 1000) / 10;
  const avgA = (a: number[]) => Math.round((a.reduce((s, v) => s + v, 0) / a.length) * 100) / 100;
  return {
    signalName: tag,
    win3: pct(win[3]),
    win5: pct(win[5]),
    win10: pct(win[10]),
    win20: pct(win[20]),
    bigGain10: pct(gain[10]),
    bigGain20: pct(gain[20]),
    samples: win[3].length,
    avgR3: avgA(ret[3]),
    avgR5: avgA(ret[5]),
    avgR10: avgA(ret[10]),
    avgR20: avgA(ret[20])
  };
}

/* ---------------- 组合级回测（2026-10-11 补齐缺口） ---------------- */

/** 一笔逐笔信号样本（组合回测用）。口径与 backtestSignal 完全同源：
 *  次日开盘买 → 持 HOLD_DAYS 收盘卖 → 扣 ROUND_TRIP_COST → 次日一字板剔除。 */
export interface SignalTrade {
  code: string;
  name: string;
  tag: string;
  buyDate: string;
  sellDate: string;
  buyPrice: number;
  sellPrice: number;
  netRet: number; // 扣成本后净收益 %
  idxRet: number; // 同期上证 %（指数缺失则 NaN）
  excess: number; // 超额 = netRet − idxRet %
}

/** 收集某信号的全部逐笔样本（从无到有 + 去重叠 + 预热，与 backtestSignal 同一循环），
 *  组合回测需要逐笔（日期、收益、超额），聚合统计算不出净值/回撤/夏普。
 *  idxBars 为同期上证指数K线（可选）：按日期对齐计算同期基准收益。 */
export function collectSignalTrades(
  bars: KlineBar[],
  tag: string,
  code: string,
  name?: string,
  idxBars?: KlineBar[]
): SignalTrade[] {
  const out: SignalTrade[] = [];
  if (bars.length < 90) return out;
  const series = computeTechSeries(bars);
  const idxByDate = new Map<string, KlineBar>();
  if (idxBars) for (const b of idxBars) idxByDate.set(b.date, b);
  let prevTag: string | null = null; // 上一根 bar 的信号，用于识别"从无到有"
  let lastHit = -Infinity; // 上次计入样本的索引，用于去重叠
  for (let i = BT_WARMUP; i < bars.length - 1 - BT_MAX_HORIZON; i++) {
    const cur = classifySignalTag(techAt(series, i));
    const isNewAppear = cur !== null && cur !== prevTag;
    prevTag = cur;
    if (!isNewAppear || cur !== tag) continue;
    if (i - lastHit < BT_COOLDOWN) continue; // 与上一波间隔过近：同一波，跳过
    lastHit = i;
    const buyBar = bars[i + 1];
    const buy = buyBar.open;
    if (!Number.isFinite(buy) || buy <= 0) continue;
    // 次日一字板买不到（与 recSettle 同判据）→ 该样本不计入
    const prevClose = bars[i].close;
    if (Number.isFinite(prevClose) && prevClose > 0) {
      const oneWord = buyBar.open === buyBar.high && buyBar.high === buyBar.low;
      if (oneWord && (buy / prevClose - 1) * 100 >= limitDetectOf(code, name)) continue;
    }
    // 只取主持有期（HOLD_DAYS=5）口径：组合回测的持有窗口与实盘对账一致
    const sellBar = bars[i + 1 + HOLD_DAYS];
    if (!sellBar) continue;
    const sell = sellBar.close;
    if (!Number.isFinite(sell) || sell <= 0) continue;
    const netRet = (sell / buy - 1) * 100 - ROUND_TRIP_COST;
    const iBuy = idxByDate.get(buyBar.date)?.open;
    const iSell = idxByDate.get(sellBar.date)?.close;
    const idxRet =
      Number.isFinite(iBuy) && Number.isFinite(iSell) && iBuy! > 0 ? (iSell! / iBuy! - 1) * 100 : NaN;
    out.push({
      code,
      name: name ?? '',
      tag,
      buyDate: buyBar.date,
      sellDate: sellBar.date,
      buyPrice: buy,
      sellPrice: sell,
      netRet,
      idxRet,
      excess: Number.isFinite(idxRet) ? netRet - idxRet : NaN
    });
  }
  return out;
}

/* ---------------- 策略版本与自动升级（准确率<70%自动升级荐股水平） ---------------- */

export interface StrategyConfig {
  version: number;
  label: string;
  poolSize: number;            // 候选池大小（成交额前N）
  wTech: number;
  wCompany: number;
  wPolicy: number;
  wMoney: number;              // 资金面权重（主力净流入确认，短线爆发的核心维度）
  minTech: number;             // 技术分门槛（下限）—— 见 TECH_BAND_MIN/MAX
  maxTech: number;             // 技术分上限（**必须给**：见 TECH_BAND_MIN/MAX 说明）
  needStrongForm: boolean;     // 是否要求强形态（金叉/突破/多头之一）
  minP10: number;              // 10日（半个月）上涨概率门槛
  minP60?: number;             // 旧调优配置遗留字段：60日上涨概率门槛（只读兼容，不再写入）
  excludedSignals?: string[];  // 诊断后剔除的低胜率进场信号
}

/**
 * ⛔ 已作废：技术分「甜区」60~89 —— **未通过样本外检验**（2026-10-01）。
 *
 * 这两个常量保留了历史探索结论（`scripts/probe-timing.mjs`，349 只 / 2025-06~2026-09 / 5456 笔），
 * 当时看到技术分呈**倒 U 型**：<60 与 ≥90 的每笔都是负的、60~89 两段同向为正，加上限后 -0.09% → +0.56%。
 *
 * 但那份结论完全建立在 S-1 段（2025-06~2026-09）上，而该段**已被反复使用 ≥5 次**（见 FACTOR-REGISTRY.md），
 * 按样本外标准早已作废。用从未使用过的 33 年历史（1993~2025-04、131751 笔信号、706 只、hfq 后复权）复核：
 *
 *   口径                样本外(33年)   样本内(已作废)
 *   全部信号             +0.166%        +0.123%
 *   甜区 60~89           +0.087% ←更差   +0.337%
 *   ≥90                  +0.213% ←最好   +0.160%
 *
 * **结论：甜区在样本外不成立**（比全信号还差 0.079 个百分点），而且我们掐掉的上界 90，
 * 在样本外砍掉的恰恰是**所有档里最好的一档**。分档 × 年代交叉表进一步显示形状不稳定：
 * 50~69 在三段年代全为负或零，≥70 在最近两段为正，但 0-39 档在 2015-2024 高达 +3.527%
 * （核查后确认是 2015-07 股灾底、2024-02 微盘股崩盘底的抄底反弹，非数据错误）——
 * 这些差异在统计上**都不显著（t≈1.3）**，不足以支撑任何阈值。
 *
 * 🔒 因此：**不得**用它们做过滤，也**不得**拿刚用过的样本外段去挑一个新阈值（那是同一错误的重演）。
 *    新阈值必须在**尚未使用过的新数据段**上验证通过，才准落地（FACTOR-REGISTRY.md 第 3 条）。
 *    证据：`reports/oos-*.md`。
 */
export const TECH_SWEET_MIN = 60;
export const TECH_SWEET_MAX = 90;

/**
 * 实际生效的技术分区间（**唯一真源**）。
 *
 * ── 2026-10-01 ~ 2026-10-11：**不设区间**（0 ~ 999）──
 * 原因见上面 TECH_SWEET_MIN/MAX 的作废说明：
 * 旧的 60~89 只在被反复使用过的 S-1 段成立，在干净的 33 年样本外反而是负贡献，
 * 而它掐掉的 ≥90 在样本外是最好的档。既没证据支持、又有干净证据反对 → 撤下。
 *
 * ── 2026-10-11：**下限启用 50；上限仍为 999（永不触发）** ──
 * 这次与上次（拍脑袋换一个阈值）**有本质区别**：阈值是**在写死判据之后扫出来的**，
 * 且**没有用被用烂的样本外段挑**——判据要求「探索段与确认段**都**显著」，
 * 两段中任何一段不过关就作废。证据：`reports/calib-mintech-20261011174406.md`
 *
 *   扫描 8 个候选（0/10/…/70），**四条判据全过**的只有 50 / 60 / 70：
 *     · 两段配对差都为负（= 低分票收益更低 = 剔对了）
 *     · 两段 |t| 都 > 2
 *     · 「省下的」超过往返成本 0.202%
 *     · 砍掉比例在 2%~60%
 *   取**最小的 50**（放弃「最优」换「最稳」，理由同 `paramLock.ts` 的 PICK_BAND_LO/HI）。
 *
 *   实测（`minTech = 50`）：
 *     砍掉 3.43% 的票
 *     全样本 被剔−保留 = **−0.526pp（t=−7.50）**
 *     探索段 −0.516pp（t=−6.88，2357 天）　确认段 −0.574pp（t=−3.05，497 天）
 *
 *   ⚠️ **特别注意：`40` 不过关**（确认段 t 仅 −1.52）——
 *      而 `probe-filters.mjs` 早先正是拿 40 当示例值测的。
 *      ⇒ 若照抄 40 上线就是错的。这是「先标定再启用」的价值所在。
 *
 *   ⚠️ 上限为什么仍是 999：技术分 ≥70/80/90 组相对其余组分别是
 *      **+0.229pp（t=8.06）/ +0.139pp（t=5.04）/ +0.096pp（t=3.77）** —— 全是**正**的，
 *      即「高分票反而更好」⇒ **砍高分的动作是错的**（`filter-verdict.mjs` 判 F10「该删」）。
 *      且倒 U 型的顶点在 **50~60 分位**（`reports/attrib-*.md`），头部反转出现在最高分档。
 *
 * 保留字段本身（而不是删掉）的理由：老用户 localStorage 里有这组字段，删了会静默失效。
 */
export const TECH_BAND_MIN = 50;
export const TECH_BAND_MAX = 999;

export const STRATEGIES: StrategyConfig[] = [
  { version: 1, label: '基准策略', poolSize: 250, wTech: 0.32, wCompany: 0.28, wPolicy: 0.2, wMoney: 0.2, minTech: TECH_BAND_MIN, maxTech: TECH_BAND_MAX, needStrongForm: false, minP10: 0 },
  { version: 2, label: '精选加强', poolSize: 180, wTech: 0.36, wCompany: 0.2, wPolicy: 0.24, wMoney: 0.2, minTech: TECH_BAND_MIN, maxTech: TECH_BAND_MAX, needStrongForm: false, minP10: 0 },
  { version: 3, label: '形态优选', poolSize: 120, wTech: 0.4, wCompany: 0.16, wPolicy: 0.24, wMoney: 0.2, minTech: TECH_BAND_MIN, maxTech: TECH_BAND_MAX, needStrongForm: true, minP10: 50 },
  // v4 是刻意更严的一档 —— 严在**票池与形态**（poolSize 80 / 强形态 / minP10 55），不再靠技术分区间
  { version: 4, label: '极致精选', poolSize: 80, wTech: 0.4, wCompany: 0.16, wPolicy: 0.24, wMoney: 0.2, minTech: TECH_BAND_MIN, maxTech: TECH_BAND_MAX, needStrongForm: true, minP10: 55 }
];

const VER_KEY = 'ss_strategy_ver';
const TUNED_KEY = 'ss_strategy_tuned';
const TARGET_WIN = 70; // 目标准确率（%）：信号回测10日（半个月）胜率（务实区间 65-75，不承诺必涨）
const MAX_VER = 25;    // 调优迭代上限（v5+ 为诊断调优；v16 起为左侧埋伏重构后的持续迭代）

/** 【2026-10-08 停用自动升级】策略版本恒为 1（基准策略）。
 *
 * 为什么不再读 localStorage 里的 `ss_strategy_ver`：
 *   界面上从来没有"选择策略版本"的入口（只有一个只读的版本号展示），
 *   也就是说 v2 ~ v25 从来不是用户选的，是"自动升级"机制自己爬上去的
 *   （实测证据：`scripts/probe-auto-upgrade.mjs` —— v1 连锁 25 跳，无一跳达标）。
 *   既然该机制已停用（理由见 `shouldUpgrade`），继续沿用它的产物，等于让被停用的机制
 *   继续悄悄影响用户看到的候选池（v1 票池 250 只 → v4 仅 80 只）。
 *
 * 保留函数与本存储 key：老用户 localStorage 里的旧值留着无害；将来若真在**从未用过的新数据段**
 *   上验证出可用的分档策略，在此恢复读取即可（改这一行就够）。
 */
export function loadStrategyVer(): number {
  return 1;
}

export function saveStrategyVer(v: number) {
  try {
    localStorage.setItem(VER_KEY, String(v));
  } catch {
    /* 静默 */
  }
}

/** 读取诊断调优配置（v5+） */
export function loadTuned(): StrategyConfig | null {
  try {
    const raw = localStorage.getItem(TUNED_KEY);
    if (!raw) return null;
    const t = JSON.parse(raw);
    if (!t || typeof t.version !== 'number') return null;
    return t as StrategyConfig;
  } catch {
    return null;
  }
}

export function saveTuned(t: StrategyConfig) {
  try {
    localStorage.setItem(TUNED_KEY, JSON.stringify(t));
  } catch {
    /* 静默 */
  }
}

export function strategyOf(ver: number): StrategyConfig {
  if (ver <= STRATEGIES.length) return STRATEGIES[Math.max(ver, 1) - 1];
  const t = loadTuned();
  if (t && t.version === ver) {
    // 钳制旧调优配置的过严门槛（v10 曾 minTech75+强形态+minP60 60 → 沪深候选全被滤光）
    const clamped: StrategyConfig = { ...t };
    if (clamped.minTech > 68) clamped.minTech = 68;
    // 技术分区间统一收口到 TECH_BAND_MIN/MAX：
    // 老配置里的 0/60/70 都是"当年以为有效"的阈值，而那份证据（S-1 段）已作废 ——
    // 所以这里**强制归位到当前唯一真源**，不跟着老配置走。
    // ⚠️ 2026-10-11：TECH_BAND_MIN 已由标定改为 **50**（见其常量注释），
    //    这条兜底会让老用户自动跟上新下限；上限仍 999（永不触发）。
    if (!Number.isFinite(clamped.minTech)) clamped.minTech = TECH_BAND_MIN;
    if (!Number.isFinite(clamped.maxTech) || clamped.maxTech <= 0) clamped.maxTech = TECH_BAND_MAX;
    if ((clamped.minP10 ?? 0) > 55) clamped.minP10 = 55;
    if (clamped.minP60 && !clamped.minP10) clamped.minP10 = Math.min(clamped.minP60, 55);
    if (clamped.poolSize < 60) clamped.poolSize = 60;
    clamped.needStrongForm = false;
    // 调优剔除信号上限 2 个：超过说明排除过度导致候选枯竭（v15 曾累计剔除 5 种信号只剩 1 种）
    if (clamped.excludedSignals && clamped.excludedSignals.length > 2) {
      clamped.excludedSignals = clamped.excludedSignals.slice(0, 2);
    }
    return clamped;
  }
  // 兜底：在 v4 基础上叠加调优字段
  return { ...STRATEGIES[STRATEGIES.length - 1], version: ver, label: '诊断调优 v' + ver, excludedSignals: [] };
}

/** 【2026-10-08 停用自动升级】判断"是否该换一套策略参数" —— 现在恒为 false，只做评估展示。
 *
 * 为什么停用（四条，全部来自本项目自己的记录与规矩）：
 *  1. 三条验收线（10日胜率≥70% / 10日均收益≥8% / 大涨占比≥25%）与实测能力差着量级：
 *     现行两个信号实测 10日胜率 48~50%、均收益 0.72%、大涨占比 16~18%
 *     （FACTOR-REGISTRY 四j；探针 `scripts/probe-auto-upgrade.mjs`）。
 *     → 任何一次运行都会判"不合格"，机制实质是"永远不合格 → 不断换规则"。
 *  2. FACTOR-REGISTRY 三·规矩 3 明文禁止「在刚用过的段上'换个数字再来一次'」——
 *     自动升级正是这个动作的自动化版本，属项目自己定义的流程失效。
 *  3. FACTOR-REGISTRY 四i 参数登记簿要求"改受锁参数必须显式留痕"；自动升级会静默改变
 *     用户看到的候选池（v1 票池 250 只 → v4 仅 80 只），而界面没有版本选择入口，
 *     用户只能被动接受。
 *  4. FACTOR-REGISTRY 四f 已判定"技术分本身没有正向排序能力" → "把胜率调到 70%"
 *     在数学上不可能，只能过拟合。
 *
 * 保留函数（不删）的原因：`run()` 仍在调用它，返回值里的 reason 用于**诚实展示**
 *（"实测 X%，距参考线还差多少"），但**不再产生任何副作用**：不写版本号、不调优、不重跑。
 */
export function shouldUpgrade(
  ver: number,
  aggWin10: number | null,
  aggSamples: number,
  trackWin: number | null,
  trackSamples: number,
  aggAvgR10: number | null = null,
  aggBigGain: number | null = null
): { upgrade: boolean; nextVer: number; reason: string } {
  const misses: string[] = [];
  if (aggSamples >= 3 && aggWin10 !== null && aggWin10 < TARGET_WIN) {
    misses.push('信号回测10日胜率 ' + aggWin10 + '% < 参考线 ' + TARGET_WIN + '%');
  }
  if (aggSamples >= 3 && aggAvgR10 !== null && aggAvgR10 < 8) {
    misses.push('10日均收益 ' + aggAvgR10 + '% < 参考线 8%');
  }
  if (aggSamples >= 3 && aggBigGain !== null && aggBigGain < 25) {
    misses.push('10日大涨(≥8%)占比 ' + aggBigGain + '% < 参考线 25%');
  }
  if (trackSamples >= 3 && trackWin !== null && trackWin < TARGET_WIN) {
    misses.push('实盘跟踪胜率 ' + trackWin + '% < 参考线 ' + TARGET_WIN + '%');
  }
  const reason =
    misses.length === 0
      ? '自动调参已停用（策略 v' +
        ver +
        ' / 历史上限 v' +
        MAX_VER +
        '）：本轮无足够样本或未触发参考线，不做任何参数变更'
      : '实测未达参考线（' +
        misses.join('；') +
        '）—— 自动调参已于 2026-10-08 停用，不做参数变更';
  return { upgrade: false, nextVer: ver, reason };
}

/* ---------------- 准确率诊断拆解（多维度定位低胜率根因） ---------------- */

export interface SignalDiag {
  tag: string;
  win10: number;   // 该信号历史10日（半个月）胜率（候选内多只平均，%）
  avgR10: number;  // 平均10日收益 %
  samples: number;
  weak: boolean;   // win10 < 60 视为拖累信号
}

export interface FactorDiag {
  factor: 'tech' | 'company' | 'policy' | 'money';
  corr: number;       // 因子值与10日收益的近似相关性 -1..1
  weak: boolean;      // |corr| < 0.12 视为弱有效
  direction: string;  // 正相关/弱/负相关描述
}

export interface PredDiag {
  hiWin10: number; // p10>=60 组的实际10日胜率
  loWin10: number; // p10<60 组的实际10日胜率
  calibrated: boolean; // hi > lo 说明概率有区分度
}

export interface Diagnosis {
  signals: SignalDiag[];
  weakSignals: string[];
  factors: FactorDiag[];
  weakFactors: string[];
  pred: PredDiag;
  summary: string; // 拆解结论
}

interface DiagItem {
  tag: string;
  factors: { tech: number; company: number; policy: number; money: number };
  backtest: BacktestStat | null;
  p10: number;
}

/** 多维度诊断：信号胜率排行 + 因子有效性 + 预测校准，定位准确率低的根因（时间轴10日/半个月） */
export function diagnoseRecommendations(items: DiagItem[]): Diagnosis {
  const valid = items.filter((it) => it.backtest && Number.isFinite(it.backtest.win10));
  const signals: SignalDiag[] = [];
  const byTag = new Map<string, { w: number[]; r: number[] }>();
  for (const it of valid) {
    const b = it.backtest!;
    const rec = byTag.get(it.tag) ?? { w: [], r: [] };
    rec.w.push(b.win10);
    rec.r.push(Number.isFinite(b.avgR10) ? b.avgR10 : 0);
    byTag.set(it.tag, rec);
  }
  for (const [tag, rec] of byTag) {
    const win10 = Math.round((rec.w.reduce((s, v) => s + v, 0) / rec.w.length) * 10) / 10;
    const avgR10 = Math.round((rec.r.reduce((s, v) => s + v, 0) / rec.r.length) * 100) / 100;
    signals.push({ tag, win10, avgR10, samples: rec.w.length, weak: win10 < 60 });
  }
  signals.sort((a, b) => a.win10 - b.win10);
  const weakSignals = signals.filter((s) => s.weak).map((s) => s.tag);

  // 因子有效性：因子值分组对比实际10日收益（近似相关性）
  const factors: FactorDiag[] = (['tech', 'company', 'policy', 'money'] as const).map((factor) => {
    const vals = valid.map((it) => ({ v: it.factors[factor], r: it.backtest!.avgR10 ?? 0 }));
    const n = vals.length;
    if (n < 4) return { factor, corr: 0, weak: true, direction: '样本不足' };
    const sorted = [...vals].sort((a, b) => a.v - b.v);
    const med = sorted[Math.floor(n / 2)].v;
    const hi = vals.filter((x) => x.v >= med).map((x) => x.r);
    const lo = vals.filter((x) => x.v < med).map((x) => x.r);
    const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
    const hiM = mean(hi);
    const loM = mean(lo);
    const scale = Math.max(1, Math.abs(hiM) + Math.abs(loM));
    const corr = Math.round(clamp(((hiM - loM) / scale) * 2, -1, 1) * 100) / 100;
    const weak = Math.abs(corr) < 0.12;
    const direction = weak ? '弱相关' : corr > 0 ? '正相关' : '负相关';
    return { factor, corr, weak, direction };
  });
  const weakFactors = factors.filter((f) => f.weak).map((f) => f.factor);

  // 预测校准：p10 高分 vs 低分的实际10日胜率
  const hiP = valid.filter((it) => it.p10 >= 60);
  const loP = valid.filter((it) => it.p10 < 60);
  const winOf = (arr: DiagItem[]) =>
    arr.length > 0 ? Math.round((arr.reduce((s, it) => s + it.backtest!.win10, 0) / arr.length) * 10) / 10 : NaN;
  const pred: PredDiag = { hiWin10: winOf(hiP), loWin10: winOf(loP), calibrated: winOf(hiP) > winOf(loP) };

  // 拆解结论
  const bits: string[] = [];
  if (weakSignals.length > 0) bits.push('低胜率信号拖累：' + weakSignals.join('、') + '（10日胜率<60%）');
  else if (signals.length > 0) bits.push('各进场信号胜率均在60%以上，信号层无显著拖累');
  const negFactors = factors.filter((f) => f.corr < 0).map((f) => f.factor);
  if (negFactors.length > 0) bits.push('负相关因子：' + negFactors.join('、') + '（与后续涨幅负相关，将降权）');
  else if (weakFactors.length > 0) bits.push('弱相关因子：' + weakFactors.join('、') + '（与后续涨幅相关性弱，将降权）');
  else bits.push('四维因子均正相关，因子层有效');
  if (valid.length >= 4 && !pred.calibrated) bits.push('10日概率对短期胜率区分度不足');
  const summary = bits.length > 0 ? bits.join('；') : '样本过少，暂无法拆解';

  return { signals, weakSignals, factors, weakFactors, pred, summary };
}

/** 基于诊断结果自动调优：剔除弱信号、弱因子降权、提高门槛，生成下一版配置 */
export function autoTune(prev: StrategyConfig, diag: Diagnosis): StrategyConfig {
  const excluded = [...(prev.excludedSignals ?? []), ...diag.weakSignals].filter((t, i, a) => a.indexOf(t) === i);
  // 因子权重：负相关或弱相关因子降权 30%，余量按比例归给正相关强因子（归一化）
  const corrOf = (f: string) => diag.factors.find((x) => x.factor === f)?.corr ?? 0;
  let wTech = prev.wTech;
  let wCompany = prev.wCompany;
  let wPolicy = prev.wPolicy;
  if (corrOf('tech') < 0.12) wTech *= 0.7;
  if (corrOf('company') < 0.12) wCompany *= 0.7;
  if (corrOf('policy') < 0.12) wPolicy *= 0.7;
  let wMoney = typeof prev.wMoney === 'number' && prev.wMoney > 0 ? prev.wMoney : 0.2;
  if (corrOf('money') < 0.12) wMoney *= 0.7;
  const sum = wTech + wCompany + wPolicy + wMoney;
  if (sum > 0) {
    wTech = Math.round((wTech / sum) * 1000) / 1000;
    wCompany = Math.round((wCompany / sum) * 1000) / 1000;
    wPolicy = Math.round((wPolicy / sum) * 1000) / 1000;
    wMoney = Math.round((wMoney / sum) * 1000) / 1000;
  }
  // 门槛收紧只动**票池大小**与**10日上涨概率**这两个"多严"的旋钮。
  // 技术分区间不再由调优抬高：它是被样本外检验否掉的那一项（见 TECH_BAND_MIN/MAX），
  // 历史实现是 `max(prev.minTech, 60) + 8` —— 那等于每一版都重新用被否掉的甜区下限，故撤掉。
  const minTech = TECH_BAND_MIN;
  const maxTech = TECH_BAND_MAX;
  const minP10 = Math.min(55, (prev.minP10 ?? 0) + 6);
  const poolSize = Math.max(60, Math.round(prev.poolSize * 0.75));
  return {
    ...prev,
    version: prev.version + 1,
    label: '诊断调优 v' + (prev.version + 1),
    poolSize,
    wTech,
    wCompany,
    wPolicy,
    wMoney,
    minTech,
    maxTech,
    minP10,
    excludedSignals: excluded,
    needStrongForm: true
  };
}

/* ---------------- 妖股/主升候选因子（左侧埋伏+右侧确认；时间轴≤半个月） ---------------- */

export interface MonsterFactors {
  zt3: boolean;        // 3个交易日内有过涨停（含今日）
  lianban: number;     // 连板数（连续涨停天数，0=无）
  openPct: number;     // 开盘涨跌幅 %（9:25 竞价/开盘快照）
  bidTurn: number;     // 竞价/开盘换手率 %（9:25 为真实竞价换手，盘中为当日换手近似）
  bidRatio: number;    // 竞价委比 %（(买一量-卖一量)/总量；正=买盘强于卖盘）
  mvOk: boolean;       // 总市值 ≤ 300亿
  monsterProb: number; // 妖股/主升概率 0-100
}

/** 涨停判定阈值（主板10%/创业板20%，留 0.3 点容差；2026-07-06 起主板 ST 亦为 10%） */
function limitUpOf(code: string, name?: string): number {
  return limitDetectOf(code, name);
}

/** 妖股因子：涨停记忆/连板/竞价强度/市值，输出妖股概率评分 */
export function monsterFactorsOf(bars: KlineBar[], stock: StockRow): MonsterFactors {
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const up = limitUpOf(stock.code, stock.name);
  let zt3 = false;
  let lianban = 0;
  // 涨停记忆：最近 3 个交易日（含今日）涨幅≥阈值
  for (let i = Math.max(0, n - 3); i < n; i++) {
    if (i === 0) continue;
    const prev = closes[i - 1];
    if (Number.isFinite(prev) && prev > 0 && (closes[i] / prev - 1) * 100 >= up) zt3 = true;
  }
  // 连板数：从最近一日往前连续涨停
  for (let i = n - 1; i >= 1; i--) {
    const prev = closes[i - 1];
    if (Number.isFinite(prev) && prev > 0 && (closes[i] / prev - 1) * 100 >= up) lianban++;
    else break;
  }
  const prevClose = Number.isFinite(stock.prevClose) && stock.prevClose > 0 ? stock.prevClose : closes[n - 2] ?? stock.price;
  const openPct = Number.isFinite(stock.open) && prevClose > 0 ? (stock.open / prevClose - 1) * 100 : NaN;
  // 竞价/开盘换手：直接采用腾讯官方换手率 turnover（f38；9:25 竞价时即竞价换手，盘中为当日累计近似）
  const bidTurn = Number.isFinite(stock.turnover) ? stock.turnover : NaN;
  const bv = typeof stock.bid1Vol === 'number' && Number.isFinite(stock.bid1Vol) ? stock.bid1Vol : 0;
  const av = typeof stock.ask1Vol === 'number' && Number.isFinite(stock.ask1Vol) ? stock.ask1Vol : 0;
  const bidRatio = bv + av > 0 ? ((bv - av) / (bv + av)) * 100 : NaN;
  const mvYi = Number.isFinite(stock.totalMv) ? stock.totalMv / 1e8 : NaN;
  const mvOk = Number.isFinite(mvYi) && mvYi <= 300;

  // 妖股/主升概率评分（0-100）
  let p = 35;
  if (zt3) p += 22;
  p += Math.min(lianban * 9, 27);
  if (Number.isFinite(openPct)) {
    if (openPct >= 15) p += 16;
    else if (openPct >= 10) p += 14;
    else if (openPct >= 5) p += 10;
    else if (openPct >= 0) p += 4;
    else if (openPct < -3) p -= 10;
  }
  if (Number.isFinite(bidTurn)) {
    if (bidTurn > 5) p += 14;
    else if (bidTurn > 2) p += 10;
    else if (bidTurn > 1) p += 5;
  }
  if (Number.isFinite(bidRatio)) {
    if (bidRatio > 20) p += 10;
    else if (bidRatio > 0) p += 8;
    else if (bidRatio < -10) p -= 8;
  }
  if (Number.isFinite(stock.volumeRatio)) {
    if (stock.volumeRatio >= 1.5 && stock.volumeRatio <= 3) p += 8;
    else if (stock.volumeRatio > 3 && stock.volumeRatio <= 5) p += 5;
    else if (stock.volumeRatio > 6) p -= 5;
  }
  if (mvOk) p += 6;
  const monsterProb = Math.round(clamp(p, 0, 100));
  return { zt3, lianban, openPct, bidTurn, bidRatio, mvOk, monsterProb };
}

/* ---------------- 资金/量能确认（主力净流入；短线爆发的核心维度） ---------------- */

export interface MoneyScore {
  score: number;     // 0-100
  mainNet: number;   // 主力净流入（元）
  mainRatio: number; // 主力净流入 / 成交额 %
  date: string;      // 该笔资金流所属交易日（YYYY-MM-DD；接口按日给，盘中拿到的是上一交易日）
  note: string;      // 一句话人话（资金认/资金不认）
}

/** 资金/量能确认评分：主力净流入为正且占比健康 → 高分；大幅流出 → 低分（资金不认的形态不推荐）。
 *  注意：数据源是按日接口，取最近一个有数据的交易日 —— 盘中看到的是「上一交易日」的资金流，
 *  所以 note 必须带上日期，否则用户会误以为是今天的主力动向（"倒推验证"里有一条就依赖它）。 */
export function moneyScoreOf(mf: MoneyFlowItem | null, stock: StockRow): MoneyScore {
  if (!mf || !Number.isFinite(mf.mainNet)) {
    return { score: 55, mainNet: NaN, mainRatio: NaN, date: '', note: '主力资金数据未取到，本项不参与评分' };
  }
  let sc = 50;
  const ratio = Number.isFinite(mf.mainRatio) ? mf.mainRatio : 0;
  const net = mf.mainNet;
  const netYi = net / 1e8;
  if (ratio >= 8) sc += 22;
  else if (ratio >= 5) sc += 18;
  else if (ratio >= 2) sc += 12;
  else if (ratio >= 0) sc += 6;
  else if (ratio >= -3) sc -= 4;
  else if (ratio >= -8) sc -= 14;
  else sc -= 22;
  if (netYi >= 3) sc += 8;
  else if (netYi >= 1) sc += 5;
  else if (netYi <= -3) sc -= 8;
  else if (netYi <= -1) sc -= 4;
  // 量能配合：换手与量比健康时加分（资金进场需要承接盘）
  if (Number.isFinite(stock.turnover) && stock.turnover >= 2 && stock.turnover <= 15) sc += 6;
  if (Number.isFinite(stock.volumeRatio) && stock.volumeRatio >= 1 && stock.volumeRatio <= 3) sc += 5;
  const score = Math.round(clamp(sc, 0, 100));
  const yi = (v: number) =>
    Math.abs(v) >= 1e8 ? (v / 1e8).toFixed(1) + ' 亿' : (v / 1e4).toFixed(0) + ' 万';
  const dt = mf.date ? '（' + mf.date.slice(5) + '）' : '';
  const note =
    net >= 0
      ? '主力净流入 ' + yi(net) + '（占成交 ' + ratio.toFixed(1) + '%）' + dt + '，资金在买'
      : '主力净流出 ' + yi(net) + '（占成交 ' + ratio.toFixed(1) + '%）' + dt + '，资金在跑';
  return { score, mainNet: net, mainRatio: ratio, date: mf.date || '', note };
}

/* ---------------- 倒推验证：半个月涨15%需要满足的条件 ---------------- */
export interface ConditionsCheck {
  total: number;       // 总条件数（4）
  passed: number;      // 满足条件数
  ratio: number;       // 满足度 %
  details: string[];   // 人话清单
  pass: boolean;       // 满足 >=3/4 才推荐
}

/** 倒推验证：不是"金叉了所以买"，是"半个月涨15%需要哪些条件，现在满足了几条"
 *  四个条件：技术面多头、资金面流入、位置不高、量能配合 */
export function conditionsCheck(stock: StockRow, money: MoneyScore | null): ConditionsCheck {
  const details: string[] = [];
  let passed = 0;
  const total = 4;

  // 1. 技术面：涨幅>0（今日不是阴线）+ 换手健康（2-15%）
  const pctOk = Number.isFinite(stock.pct) && stock.pct > 0;
  const toOk = Number.isFinite(stock.turnover) && stock.turnover >= 2 && stock.turnover <= 15;
  const techOk = pctOk && toOk;
  if (techOk) { passed++; details.push('技术面：今日上涨+换手健康（' + (stock.turnover || 0).toFixed(1) + '%）'); }
  // 不满足时必须说清是哪一条不满足（原来一句"平盘/下跌，或换手异常"把两种可能都写上，等于没说）
  else details.push('技术面：' + (!pctOk ? '今日平盘/下跌' : '换手不在 2%~15%') + '，未确认');

  // 2. 资金面：主力净流入为正
  const moneyOk = money && Number.isFinite(money.mainRatio) && money.mainRatio > 0;
  if (moneyOk) { passed++; details.push('资金面：主力净流入为正（' + money!.mainRatio.toFixed(1) + '%）'); }
  else details.push('资金面：主力未确认流入');

  // 3. 位置面：不是高位（涨幅<7%，排除已大涨的）
  const posOk = Number.isFinite(stock.pct) && stock.pct < 7;
  // 「有上行空间」原来只由「今日没大涨」推出：跌 4.5% 的票照样说"有上行空间"（2026-09-25 实跑 8/8 命中），
  // 是把"没大涨"当成了"要涨"，属于误导。现在按今日实际涨跌给状态词。
  if (posOk) {
    passed++;
    const pctTxt = stock.pct.toFixed(1) + '%';
    // ⚠️ 跌的那一档必须用绝对值：pct 自带负号，写成「已跌 -5.0%」是"跌了个负五"，
    //   普通股民读起来是句不通的话（2026-10-15 巡检实抓）。
    // ⚠️ 结论词必须打头（「不算高位」/「不在高位」），跌幅放在括号里：
    //   本条计入「满足」，如果整句读作"未见止跌"，用户会数不清「条件 3/4」里到底哪三条算满足。
    // ⚠️ 括号里**只许放位置事实，不许夹带"跌势还没止住"这类趋势判断**（2026-10-20 巡检实抓：
    //   宁德时代 300750 今日跌 3.6%，明细写「位置面：不在高位（今日跌 3.6%，跌势还没止住）」——
    //   前半句把它算进"满足的 2/4"，后半句却说还要跌，同一行里自相矛盾。
    //   而"今天在跌、没确认"这件事**技术面那一行已经说了**（「技术面：今日平盘/下跌，未确认」），
    //   位置面再讲一遍趋势，既越界又打架 ⇒ 位置面只回答"位置高不高"。）
    const dropTxt = Math.abs(stock.pct).toFixed(1) + '%';
    details.push(
      '位置面：' +
        (stock.pct < -2
          ? '不在高位（今日跌 ' + dropTxt + '）'
          : stock.pct < 0
            ? '位置不高（今日小跌 ' + dropTxt + '）'
            : '不算高位（今日涨幅 ' + pctTxt + '）')
    );
  }
  else details.push('位置面：今日已大涨（' + stock.pct.toFixed(1) + '%），追高风险');

  // 4. 量能面：量比健康（1-3 倍）
  const volOk = Number.isFinite(stock.volumeRatio) && stock.volumeRatio >= 1 && stock.volumeRatio <= 3;
  if (volOk) { passed++; details.push('量能面：量比健康（' + (stock.volumeRatio || 0).toFixed(2) + '）'); }
  else details.push('量能面：量比异常（缩量或过度放量）');

  return {
    total,
    passed,
    ratio: Math.round(passed / total * 100),
    details,
    pass: passed >= 3, // 4条里满足3条才推荐
  };
}

/** 「条件没达标但被放宽轮次放进来」—— 唯一真源（audit A36 直接调它）
 *
 *  候选不足时 buildOut 会走放宽轮（looseFund），那一轮的 3/4 条件门槛是被跳过的，
 *  于是卡片上可能同时出现红字「现在可以买」与绿字「条件 2/4」—— 两个相反的信号。
 *  卡片据此写明「门槛已放宽」，把两者的关系交代清楚；判定阈值本身一个字不动。 */
export function isLooseRelaxed(r: { loose?: boolean; conditions?: ConditionsCheck | null }): boolean {
  return !!r.loose && !!r.conditions && !r.conditions.pass;
}

/* ---------------- 情绪周期分档（市场宽度；替代单一指数强弱过滤） ---------------- */

export interface SentimentEnv {
  phase: 'freeze' | 'repair' | 'warm' | 'hot' | 'froth';
  label: string;        // 冰点期/修复期/发酵期/高潮期/亢奋期
  advice: string;       // 仓位与操作建议（人话）
  upRatio: number;      // 上涨占比 %
  limitUpCount: number; // 涨停家数（按各板块阈值判定：主板 10% / 创业板 20%，ST 与普通股同）
  topN: number;         // 建议荐股只数（冰点0=不出新票改盘点自选股/修复3/发酵起5）
}

/** 情绪周期分档：用全市场样本的上涨占比 + 涨停家数判断赚钱效应，冰点轻仓、发酵重仓、退潮空仓 */
export function sentimentOf(stocks: StockRow[]): SentimentEnv {
  /* 上涨占比：全项目唯一计算点（regimeConfig.upRatioOf），
   * 与 useRegime.ts / RegimeBar / RiskPanel 取的是同一个数字。 */
  const upRatio = upRatioOf(stocks);
  const valid = stocks.filter((s) => Number.isFinite(s.pct));
  const limitUpCount = valid.filter((s) => s.pct >= limitDetectOf(s.code, s.name)).length;
  /* ⚠️⚠️ 判档**唯一入口** = `regimeConfig.currentRegime()`（2026-10-13 甲方立）。
   *
   * 【这里原先自己写了一整条阈值链（<30/<45/<60/<75）—— 已删，别再写回来】
   * 那条链是 `regimeOfUpRatio` 的**第二份副本**，两份靠"注释里要求逐字一致"维持同步。
   * 2026-10-13 甲方实抓「两页档位打架」，毛病正是这类副本：改一处、忘一处，不报错、静默算错。
   * ⇒ 现在：**阈值链只有一处**（`regimeConfig.regimeOfUpRatio`），本函数只负责
   *   「档位 → 人话建议」（文案层），并**直接取用**共享函数给的档位与出票只数。
   *
   * ⚠️ 用 `theoretical`（理论档）而不是 `effective`（生效档）：**这是故意的**。
   *   本函数管的是**出票纪律** —— 今天该不该出票必须**即时**生效，不能等防抖确认；
   *   风险预算（风控页）走 `effective`，那条线才需要防抖。两条链在"刚转档的头几天"
   *   会显示不同档位名，这是**设计**，不是 bug（界面另有文字说明，见 RecommendTab）。
   *   传 `[]` 当历史：出票这条线本来就不看跨日记忆。 */
  const env = currentRegime(upRatio, []);
  const phase = env.theoretical;
  /* 档位 → 文案（**只写人话，不含任何数字/阈值** —— 数字一律来自 shared 函数） */
  const map: Record<SentimentEnv['phase'], { label: string; advice: string }> = {
    freeze: { label: '冰点期', advice: '市场普跌，赚钱效应枯竭，空仓观望等转暖，不硬推股票' },
    repair: { label: '修复期', advice: '赚钱效应刚回来，轻仓试探，只做有资金确认的低位启动' },
    warm: { label: '发酵期', advice: '情绪升温，正常仓位，优先政策+资金+技术三层共振' },
    hot: { label: '高潮期', advice: '情绪亢奋，追高风险加大，只做回踩低吸不追高位' },
    froth: { label: '亢奋期', advice: '过热了，压缩到 2 只，警惕大面积获利兑现，不追高' }
  };
  const m = map[phase];
  /* ⚠️ `upRatio` 返回**原值**（不四舍五入）—— 原先 `Math.round` 会让荐股页 chip 显示
   *   "22.0%"、档位条显示 "21.9%"（同一个占比两个数）。同一个数只许有一种写法。 */
  return { phase, label: m.label, advice: m.advice, upRatio, limitUpCount, topN: env.topN };
}

/* ---------------- 位置层：250日分位（左侧埋伏：低位横盘才有主升空间） ---------------- */

/** 当前价在近250日价格区间的分位（0-100）：20%-40% 低位起涨区最高分，>80% 高位追高最低分 */
export function positionScoreOf(bars: KlineBar[], price: number): number {
  const closes = bars.map((b) => b.close);
  const look = closes.slice(-250);
  if (look.length < 60 || !Number.isFinite(price) || price <= 0) return NaN;
  const sorted = [...look].sort((a, b) => a - b);
  let rank = 0;
  for (const v of sorted) if (v <= price) rank++;
  const pct = (rank / sorted.length) * 100;
  // 分位区间打分：20-40% 主升浪起涨区 → 90；40-60% 中位 → 70；<20% 超跌区 → 60（防价值陷阱）；
  // 60-80% → 40；>80% 高位 → 15（追高风险）
  if (pct >= 20 && pct <= 40) return 90;
  if (pct > 40 && pct <= 60) return 70;
  if (pct < 20) return 60;
  if (pct > 60 && pct <= 80) return 40;
  return 15;
}

/* ---------------- 综合输出 ---------------- */

export interface RecommendResult {
  stock: StockRow;
  tech: TechSignals;
  factors: { tech: number; policy: number; company: number; position: number; money: number };
  money: MoneyScore; // 资金/量能确认
  total: number; // 综合分 0-100
  entry: EntryPlan;
  sell: SellPlan;
  verdict: Verdict;
  forecast: Forecast | null;
  backtest: BacktestStat | null;
  monster: MonsterFactors; // 妖股/主升候选因子
  reasons: string[]; // 三层面结论要点
  policyTheme: string; // 政策主题标签
  conditions?: ConditionsCheck; // 倒推验证：半个月涨15%需要满足的条件
  riskReward?: string; // 盈亏比（目标涨幅/止损跌幅）
  /** 本只票是否来自「候选不足」的放宽轮次（兜底放宽时 `conditions` 的 3/4 门槛会被跳过）。
   *  【为什么必须带出来】放宽轮放进来的票可能是「条件 2/4」，而行动徽章照旧给「现在可以买」——
   *  同一张卡片一个红结论、一个绿分数，用户不知道该信哪个。带上这个标记，界面才能写明
   *  「已放宽」，把两个结论的关系讲清（2026-10-20 巡检）。 */
  loose?: boolean;
  /** 荐股生成时刻（毫秒时间戳）。
   *  【为什么必须有】荐股卡片的 entry/sell 是生成那一刻的快照，详情页却是每次打开都按最新K线实时重算
   *  —— 隔天之后两边必然分叉：2026-10-12 实抓巨力索具 002342，荐股快照 mode=direct「现在可以买 7.39」、
   *  详情页实时重算 mode=pullback「别追高，等回踩 6.77」，同一只票两个页结论相反。
   *  快照跨自然日一律判过期（entryStaleOf），过期卡片不再给任何可执行价与动作词。 */
  generatedAt?: number;
}

/** 政策面评分（含行业当日表现） */
export function policyScoreOfStock(stock: StockRow, industries: IndustryStat[]): { score: number; theme: string; note: string } {
  const r = policyScoreOf(stock.industry, industries);
  return { score: r.score, theme: r.theme, note: r.note };
}

export function buildReasons(stock: StockRow, t: TechSignals, pol: { score: number; theme: string; note?: string }, factors: { tech: number; policy: number; company: number }): string[] {
  const reasons: string[] = [];
  // 技术
  const techBits: string[] = [];
  if (t.macdCross === 'gold') techBits.push('MACD金叉');
  if (t.kdjCross === 'gold') techBits.push('KDJ金叉');
  if (t.maAlign) techBits.push('均线多头');
  if (t.breakHigh) techBits.push('放量突破20日高');
  if (t.aboveMa60) techBits.push('站上MA60');
  reasons.push(
    techBits.length > 0
      ? '技术面：' + techBits.slice(0, 3).join('、') + '，形态偏强'
      : '技术面：信号中性，尚无明确突破/金叉确认'
  );
  // 政策（用真实行业名对应的政策依据，而不是笼统一句"政策催化行业"；
  // 未命中政策映射的行业会显示"政策直接催化有限"，这是事实而不是掩饰）
  // 只给政策依据与主题：原来的「热度 XX」是内部评分，摆在用户面前既不产生动作也看不出好坏
  reasons.push('政策面：' + (pol.note || pol.theme) + '（' + pol.theme + '）');
  // 公司
  const mvYi = stock.totalMv / 1e8;
  const amtYi = stock.amount / 1e8;
  // PE 缺失必须说"未披露"：原来写成"亏损/无PE"，等于把"没数据"说成"公司亏损"
  const peTxt = !Number.isFinite(stock.pe) ? 'PE 未披露' : stock.pe > 0 ? 'PE ' + stock.pe.toFixed(1) : '亏损';
  reasons.push('公司面：' + (mvYi >= 100 ? '市值 ' + mvYi.toFixed(0) + ' 亿' : '市值 ' + mvYi.toFixed(1) + ' 亿') + '，今日成交 ' + amtYi.toFixed(1) + ' 亿，' + peTxt);
  return reasons;
}

/* ---------------- 人话卡片（普通人一眼看懂：为什么买/何时买/何时卖 + 三个数字） ---------------- */

export interface PlainCard {
  why: string;   // 为什么买（一句话，无术语）
  when: string;  // 什么时候买（人话）
  exit: string;  // 什么时候卖（人话）
  entry3: [number, number, number]; // 买入价 / 目标价 / 止损价
  // 【已删除】原 action / actionColor 两个字段：从未被任何组件渲染，且是第三套结论
  // （另两套 = 详情 actionOf + 卡片匿名 entryBanner），留着只会被人改错地方。
  // 结论一律取 entryBannerOf(entry, price)，卡片与详情页共用。
}

const f2 = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : '--');

/** 把完整推荐结果翻译成"人话三句话 + 三个数字"
 *  opts.stale=true：荐股快照已跨自然日（entryStaleOf），三句话整体降级为「看详情页」，
 *  不给价、不给动作词 —— 与详情页实时重算从根上不可能打架（2026-10-12 巨力索具实抓）。 */
export function plainCardOf(r: RecommendResult, opts?: { stale?: boolean }): PlainCard {
  if (opts?.stale) {
    const day =
      Number.isFinite(r.generatedAt as number) && (r.generatedAt as number) > 0
        ? ymdLocalOf(r.generatedAt as number)
        : '旧版本批次';
    return {
      why: '这是 ' + day + ' 荐股时的快照理由，今天的行情可能已经变了',
      when: '荐股结论已过期 → 点开这只票的详情页，看今天实时重算的进出场参考',
      exit: '同上：卖点也以详情页最新参考为准，不沿用荐股当天的旧价',
      entry3: [NaN, NaN, NaN]
    };
  }
  const { stock, entry, sell, money } = r;
  // 「一般行业」是未命中政策映射时的占位主题，不能拼成"一般行业在风口上"这种假话
  const polTheme = r.policyTheme || '';
  const hasPolicy = polTheme !== '' && polTheme !== '一般行业';
  // 资金数据缺失时必须说"未取到"：原来 net 兜底成 0 → 输出"资金没动"，
  // 把"没数据"说成了"主力今天没动作"这个事实断言（同一张卡片另一处还写着"资金数据未取到"，自相矛盾）
  const hasMoney = Number.isFinite(money.mainNet);
  const net = hasMoney ? money.mainNet : 0;
  // 缺资金数据时必须带上时点词：卡片上的资金结论是**荐股那一刻**抓的（新浪按日接口，盘中常还没有当日数据），
  // 而详情页是打开抽屉时现拉的 —— 同一只票会出现「卡片：资金数据未取到」+「详情：主力净流入 379.46 万」
  // 两个说法打架（2026-10-09 实跑：水羊股份 300740 两页各说一套）。写清时点，矛盾就消失了。
  const moneyTxt = !hasMoney ? '荐股那一刻没取到资金数据' : net > 0 ? '主力在买' : net < 0 ? '主力在跑' : '资金没动';
  // 现价与关键价的相对位置先算出来，技术状态词必须跟着它走
  // （否则现价还在低吸区上方时也说"在回踩低吸区"，与"何时买：别追"打架）
  const px = Number(stock.price);
  const belowAdd = entry.mode === 'direct' && Number.isFinite(px) && Number.isFinite(entry.support) && px <= entry.support;
  // direct 档快照价已被涨过：实时价高出计划买点（荐股时现价）2% 以上，"直接买"说法过期——
  // 与 entryBannerOf 的 wait 改口共用同一口径，否则徽章说"别追高"、卡片三句话还说"直接买"
  const chased =
    entry.mode === 'direct' && Number.isFinite(px) && Number.isFinite(entry.entryRef) &&
    entry.entryRef > 0 && px > entry.entryRef * 1.02;
  // 到没到回踩位共用 arrivedAtRef（1.5% 容差）——与 entryBannerOf / entryStepsOf 同一口径
  const atRef = entry.mode === 'pullback' && arrivedAtRef(entry, px);
  const techTxt =
    entry.mode === 'direct'
      ? chased
        ? '已高出计划买点'
        : belowAdd
          ? '已跌到加仓位下方'
          : '技术刚启动'
      : entry.mode === 'pullback'
        ? atRef
          ? '在回踩低吸区'
          : '还没回到低吸区'
        : '信号还没确认';
  /* ⚠️「——三层都占」只在**技术那一层也站得住**时才许写（2026-10-15 巡检实抓）。
   * 原来它是无条件挂在句尾的：于是「还没回到低吸区」「信号还没确认」「已高出计划买点」
   * 这三种**不该买**的状态，句子结尾照样断言「三层都占」——
   * 而同一张卡片的标题此时写的是「为什么先不买」，同一行里结论自相矛盾。
   * 判据：techTxt 只有「技术刚启动」「在回踩低吸区」两种是站在买的一边的。 */
  const techInFavor = techTxt === '技术刚启动' || techTxt === '在回踩低吸区';
  const why = hasPolicy
    ? net > 0
      ? polTheme + '在风口上，' + moneyTxt + '，' + techTxt + (techInFavor ? '——三层都占' : '')
      : polTheme + '在风口上，' + techTxt + '，但' + moneyTxt + '，等资金确认再重仓'
    : net > 0
      ? '行业无直接政策催化，但' + moneyTxt + '、' + techTxt + '，看资金与形态'
      : '行业无直接政策催化，' + techTxt + '，' + moneyTxt;
  // 买：三步法（现在买/加仓/止损）
  // 【为什么必须看现价与关键价的相对位置】原来只看 mode 硬拼文案，会出现两类废话：
  //   ① direct 档现价已在加仓位下方 → 还说"跌到 X 元加仓"（早就跌破了，等于没说）
  //   ② pullback 档现价已到/低于回踩位 → 还说"等跌到 X 元再买"（等于让它涨回去再买）
  //   两者与用户在详情页抓出的「19.67 元附近买、跌到 19.67 元加仓」是同一类恒真句。
  // px / belowAdd / atRef 已在上方统一算好（与 techTxt、entryBannerOf 共用同一口径）。
  const when =
    entry.mode === 'direct'
      ? chased
        ? '现价 ' + f2(px) + ' 元已高出计划买点 ' + f2(entry.entryRef) + ' 元 → 别追 → 等回踩 ' + f2(entry.entryRef) + ' 元附近再买；买入后跌破 ' + f2(entry.stopLoss) + ' 元止损走'
        : belowAdd && addableAt(entry.entryRef, entry.support)
          ? '现价 ' + f2(px) + ' 元已在加仓位 ' + f2(entry.support) + ' 元下方 → 先别加仓；跌破 ' + f2(entry.stopLoss) + ' 元 → 立刻卖'
          : '现价 ' + f2(stock.price) + ' 元 → 直接买；' +
            // 支撑与买入价显示同值时不提"加仓"（否则「现价 11.50 买；跌到 11.50 加仓」恒真，见 addableAt）
            (addableAt(entry.entryRef, entry.support) ? '跌到 ' + f2(entry.support) + ' 元 → 加仓；' : '') +
            '跌破 ' + f2(entry.stopLoss) + ' 元 → 立刻卖'
      : entry.mode === 'pullback'
        ? atRef
          ? '现价 ' + f2(px) + ' 元已到回踩位（' + f2(entry.entryRef) + ' 元）→ 可以按计划买；买入后跌破 ' + f2(entry.stopLoss) + ' 元止损走'
          : '现价 ' + f2(stock.price) + ' 元别追 → 等跌到 ' + f2(entry.entryRef) + ' 元再买；买入后跌破 ' + f2(entry.stopLoss) + ' 元止损走，没买到的就别接了'
        : '今天先别买 → 等信号明确或跌透了再考虑';

  // 卖：三步法（先兑现 → 卖一半 → 全卖；破位无条件走）
  // 【三档必须齐全】原来只写 target/target2 两档，把 sell.stopUp（止盈参考）漏了 —— 而同一张卡片
  // 下方的「卖出参考」三档是 22.84 / 23.19 / 24.58：人话说「涨到 23.19 卖一半」、专业区说「22.84 先兑现」，
  // 同一张卡片两个卖点（2026-10-09 实跑：水羊股份 300740）。
  const exit =
    '涨到 ' + f2(sell.stopUp) + ' 元 → 先卖一点落袋；涨到 ' + f2(sell.target) + ' 元 → 卖一半；涨到 ' +
    f2(sell.target2) + ' 元 → 全卖；持有期间跌破 ' + f2(entry.stopLoss) + ' 元 → 无条件立刻走';

  // 【观望/破位档一个价都不给】徽章已写「先别急着买，再看看 / 破位观望」、价位区已写「今日不出价」，
  // 若「何时卖」照旧挂「涨到 X 元卖一半、跌破 Y 元无条件走」，同一张卡片就同时给了两个相反的行动
  // （2026-10-08 实跑 8 只真实股 8/8 命中：贵州茅台 徽章「先别急着买，再看看」+
  //   「何时卖：涨到 1299.89 元 → 卖一半落袋；…跌破 1162.40 元 → 无条件立刻走」）。
  // 出价与否的唯一真源 = entryBannerOf（与徽章、entryRowsOf、entryStepsOf 同一份），不在这里另判一遍。
  const bannerCls = entryBannerOf(entry, px).cls;
  if (bannerCls === 'hold') {
    return {
      why,
      when: '今天不出价 → 先别买，等信号明确或跌透了再考虑',
      exit: '今天不出价 → 还没买就谈不上卖，等买点出现后再看卖点',
      entry3: [NaN, NaN, NaN]
    };
  }

  return { why, when, exit, entry3: [entry.entryRef, sell.target, entry.stopLoss] };
}
