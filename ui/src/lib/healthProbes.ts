/**
 * 系统健康探头（任务卡 096「接管检测 · 三类探头」）—— 判据全在这里，面板只负责取数与显示。
 *
 * 【一句话】系统自己报告自己是否还在健康干活：三个探头各自出绿/黄/红，人只看灯。
 *
 * 【红线 · 卡面写死】
 *   ① **纯只读零写入**：本文件全是纯函数 —— 不碰 localStorage、不发请求、不落盘。
 *   ② **零自动处置**：探头只报警，不降权、不改参数、不下线信号、不做预测。
 *      动策略本体是另一张卡的事（卡面原话：「只报警不降权」）。
 *   ③ **判据先于读数冻结**：阈值全部集中在本文件 `PROBE_FROZEN`，改它 = 改卡，
 *      必须先在任务卡里写明理由；读数之后再挪阈值一律视为事后调参。
 *   ④ **样本不足不编数**（A25 惯例）：样本不够就报「样本不足」，不估、不给半截结论、不亮灯。
 *
 * 【三类探头】
 *   ① decay     信号衰减：**按信号分别算**（荐股因子：趋势跟随 / MACD金叉；
 *               避雷线：PB>8 剔除等在册剔除线）—— 滚动胜率/盈亏贡献 vs 自身历史分布，
 *               跌破下沿 P10 连续 3 个窗口 ⇒ 黄；连续 6 个窗口 **且** 最新窗口在亏钱（均值 ≤ 0）⇒ 红。
 *   ② data      数据健康：每个抓取管线当日到岗（东财/腾讯/新浪）、字段齐整率、快照时间戳新鲜度。
 *   ③ deviation 回测偏离：影子账（已结算逐笔，同口径）按日聚合 vs 回测每笔均值，
 *               日均偏离 ≥1pp 连续 3 个交易日 ⇒ 红。
 *
 * 【为什么阈值不登记进 paramLock】paramLock 守的是**会改变资金行为**的策略参数（仓位/止损/持有期）。
 *   本文件的数只影响「亮什么颜色的灯」，不进任何交易路径；把它们锁进登记簿会让登记簿混入两种性质。
 *   替代约束：阈值集中在 `PROBE_FROZEN` 一处 + 卡面写死 + 单测 `scripts/probe-096-probes.mjs` 钉住。
 */

export type HealthLevel = 'green' | 'yellow' | 'red';
export type ProbeKey = 'decay' | 'data' | 'deviation';

/* ══════════════════════════════════════════════════════════════════
 * 一、冻结阈值（改这里 = 改卡，先写理由再动手）
 * ══════════════════════════════════════════════════════════════════ */

export const PROBE_VERSION = '096-v1 · 2026-10-19';

export const PROBE_FROZEN = {
  decay: {
    /** 滚动窗口（已结算笔数）。20 笔 ≈ 4 个交易日出票量：更短单笔权重 >5%，更长对衰减迟钝。 */
    window: 20,
    /** 判定前要求的历史窗口数（分位分布至少要 30 个点才立得住，与 gate 同底线）。 */
    minHist: 30,
    /** 下沿 = 自身历史滚动分布的 P10（P5 一年触发不了几次，P20 把正常波动当衰减）。 */
    lowerPct: 10,
    /** 卡面写死：跌破下沿连续 3 次 ⇒ 黄灯。 */
    warnStreak: 3,
    /** 红 = 黄灯一直没修（连续 2×N 窗口）+ 最新窗口已经在亏钱（均值 ≤ 0）。 */
    redStreak: 6,
    redMaxAvg: 0,
    /** 单个信号开始判定所需最少已结算笔数 = window + minHist。 */
    minTrades: 50
  },
  data: {
    /** 字段齐整率低于这个就黄（缺一个字段也算异常，卡面：「字段异常 ⇒ 亮灯」）。 */
    fieldWarnRate: 1,
    /** 低于这个就红：一半以上字段缺失说明解析口径已经跟源站变了。 */
    fieldRedRate: 0.8,
    /** 快照落后基准交易日数：>1 黄（T+1 发布属正常，再慢就是停更）。 */
    lagWarnTd: 1,
    /** >3 红：连续一周拿不到新数据，探头①③已经算不出东西了。 */
    lagRedTd: 3,
    /** 个股日K滞后容忍（交易日）：停牌两天不误报，连续一周没新 bar 就是真滞后。 */
    klineStaleLag: 3,
    /** 荐股日志断档容忍（交易日）：冰点日也会留空记录，超过 5 天没批次就是程序没跑。 */
    logGapMaxTd: 5
  },
  deviation: {
    /** 卡面写死：日均偏离 ≥1%（百分点）算超阈值。 */
    dailyPp: 1.0,
    /** 卡面写死：连续 3 日 ⇒ 红。 */
    streakDays: 3,
    /** 判定所需最少已结算笔数（同 gate 的 30 笔底线）。 */
    minSettled: 30,
    /** 单日至少几笔结算才算「当日读数」（1 笔的日噪声 >5%，会把阈值打成警报器）。 */
    minPerDay: 3,
    /** 至少几个有效交易日才判「连续」。 */
    minDays: 3
  }
} as const;

/* ══════════════════════════════════════════════════════════════════
 * 二、通用数据结构
 * ══════════════════════════════════════════════════════════════════ */

export interface ProbeRow {
  /** 稳定 id（UI key / 回放定位） */
  id: string;
  /** 行名：信号名 / 数据源名 */
  label: string;
  level: HealthLevel;
  /** 一句话结论（人话） */
  headline: string;
  /** 数字、口径、样本量 */
  detail: string;
  /** 关键数字（等宽小字，UI 逐项显示；没有就空数组） */
  stats: { k: string; v: string }[];
  /** 盲区：看得见规则、看不见数据。不参与灯色，但必须在界面上说清 */
  blind?: boolean;
}

export interface ProbeGroup {
  key: ProbeKey;
  /** 组标题（界面直接用） */
  label: string;
  /** 口径一句话（界面副标题） */
  rule: string;
  level: HealthLevel;
  rows: ProbeRow[];
  /** 组级说明（样本不足 / 盲区 / 未启用） */
  note?: string;
}

/** 已结算逐笔。date = 结算日（卖出日），ret = 扣成本后净收益 % */
export interface DriftTrade {
  date: string;
  ret: number;
}

const LEVEL_ORDER: Record<HealthLevel, number> = { green: 0, yellow: 1, red: 2 };

export function worstLevel(levels: HealthLevel[]): HealthLevel {
  return levels.reduce<HealthLevel>((acc, l) => (LEVEL_ORDER[l] > LEVEL_ORDER[acc] ? l : acc), 'green');
}

export function groupLevelOf(g: ProbeGroup): HealthLevel {
  return worstLevel(g.rows.filter((r) => !r.blind).map((r) => r.level));
}

/* ══════════════════════════════════════════════════════════════════
 * 三、探头①：信号衰减（按信号分别算）
 * ══════════════════════════════════════════════════════════════════ */

export interface DecayWindow {
  endDate: string;
  n: number;
  /** 窗口胜率 %（ret>0 占比） */
  winRate: number;
  /** 盈亏比 = 平均盈利 / |平均亏损|；窗口里没有亏损（或没有盈利）时为 NaN —— 不硬凑 */
  pl: number;
  /** 窗口均值（盈亏贡献，%） */
  avg: number;
  /** 排在当前窗口之前的历史窗口数 */
  histN: number;
  /** 胜率在历史分布中的分位（0~100，历史不足为 NaN） */
  winPct: number;
  /** 盈亏比分位（算不出为 NaN） */
  plPct: number;
  /** 是否跌破下沿（任一可算指标 < P10） */
  below: boolean;
}

export interface DecayResult {
  windows: DecayWindow[];
  /** 连续跌破下沿的窗口数（尾部） */
  streak: number;
  latest: DecayWindow | null;
  /** 已结算笔数 */
  n: number;
  /** 样本是否够判定 */
  enough: boolean;
}

function pctRankOf(value: number, hist: number[]): number {
  if (hist.length === 0) return NaN;
  let below = 0;
  let eq = 0;
  for (const v of hist) {
    if (v < value) below++;
    else if (v === value) eq++;
  }
  return ((below + 0.5 * eq) / hist.length) * 100;
}

function avgOf(a: number[]): number {
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
}

/** 滚动窗口序列（逐笔滚动，step 固定 1 —— 卡面口径是「连续 N 次」，不是「连续 N 日」）。 */
export function decayWindowsOf(trades: DriftTrade[], window = PROBE_FROZEN.decay.window): DecayWindow[] {
  const valid = trades
    .filter((t) => Number.isFinite(t.ret) && !!t.date)
    .map((t) => ({ date: t.date, ret: t.ret }))
    .sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
  const out: DecayWindow[] = [];
  if (valid.length < window) return out;
  for (let i = window - 1; i < valid.length; i++) {
    const seg = valid.slice(i - window + 1, i + 1);
    const rets = seg.map((t) => t.ret);
    const wins = rets.filter((v) => v > 0);
    const losses = rets.filter((v) => v < 0);
    const avgWin = avgOf(wins);
    const avgLoss = avgOf(losses);
    out.push({
      endDate: seg[seg.length - 1].date,
      n: window,
      winRate: (wins.length / window) * 100,
      pl: wins.length > 0 && losses.length > 0 && avgLoss < 0 ? avgWin / -avgLoss : NaN,
      avg: avgOf(rets),
      histN: i - window + 1,
      winPct: NaN,
      plPct: NaN,
      below: false
    });
  }
  /* 分位与下沿：历史 = 排在当前窗口**之前**的全部窗口（不含自身，避免自己跟自己比） */
  const histWin: number[] = [];
  const histPl: number[] = [];
  for (const w of out) {
    if (w.histN >= PROBE_FROZEN.decay.minHist) {
      w.winPct = pctRankOf(w.winRate, histWin);
      w.plPct = histPl.length > 0 && Number.isFinite(w.pl) ? pctRankOf(w.pl, histPl) : NaN;
      w.below =
        (Number.isFinite(w.winPct) && w.winPct < PROBE_FROZEN.decay.lowerPct) ||
        (Number.isFinite(w.plPct) && w.plPct < PROBE_FROZEN.decay.lowerPct);
    }
    if (Number.isFinite(w.winRate)) histWin.push(w.winRate);
    if (Number.isFinite(w.pl)) histPl.push(w.pl);
  }
  return out;
}

export function decayOf(trades: DriftTrade[], window = PROBE_FROZEN.decay.window): DecayResult {
  const n = trades.filter((t) => Number.isFinite(t.ret) && !!t.date).length;
  const enough = n >= PROBE_FROZEN.decay.minTrades;
  if (!enough) return { windows: [], streak: 0, latest: null, n, enough };
  const windows = decayWindowsOf(trades, window);
  const judged = windows.filter((w) => w.histN >= PROBE_FROZEN.decay.minHist);
  let streak = 0;
  for (let i = judged.length - 1; i >= 0; i--) {
    if (judged[i].below) streak++;
    else break;
  }
  return { windows, streak, latest: judged[judged.length - 1] ?? null, n, enough };
}

export interface SignalSample {
  /** 信号名（= 荐股日志里的 tag / 避雷线名） */
  signal: string;
  /** 这一类信号的已结算逐笔 */
  trades: DriftTrade[];
  /** 该信号在回测里是否有基线读数（没有就只报「无回测基线」，不影响灯） */
  baselineAvg?: number;
}

/** 单条信号的衰减行 */
export function decayRowOf(s: SignalSample): ProbeRow {
  const id = 'decay/' + s.signal;
  const r = decayOf(s.trades);
  if (!r.enough) {
    return {
      id,
      label: s.signal,
      level: 'green',
      headline: '样本不足，不判定不报警',
      detail:
        '已结算 ' + r.n + ' 笔，判定需要 ≥ ' + PROBE_FROZEN.decay.minTrades +
        ' 笔（窗口 ' + PROBE_FROZEN.decay.window + ' + 历史 ' + PROBE_FROZEN.decay.minHist + '）。',
      stats: [{ k: '已结算', v: r.n + ' 笔' }]
    };
  }
  const w = r.latest!;
  const stat = [
    { k: '滚动胜率', v: w.winRate.toFixed(1) + '%' },
    { k: '历史分位', v: Number.isFinite(w.winPct) ? 'P' + w.winPct.toFixed(0) : '不可算' },
    { k: '盈亏比', v: Number.isFinite(w.pl) ? w.pl.toFixed(2) : '样本不足' },
    { k: '窗口均值', v: (w.avg >= 0 ? '+' : '') + w.avg.toFixed(2) + '%' },
    { k: '连破下沿', v: r.streak + ' 窗' }
  ];
  const base = '窗口 20 笔 · 截至 ' + w.endDate + ' · 历史 ' + w.histN + ' 窗 · 下沿 P' + PROBE_FROZEN.decay.lowerPct;
  if (r.streak >= PROBE_FROZEN.decay.redStreak && w.avg <= PROBE_FROZEN.decay.redMaxAvg) {
    return {
      id,
      label: s.signal,
      level: 'red',
      headline: '衰减：连续 ' + r.streak + ' 个窗口跌破下沿，且窗口已在亏钱',
      detail: '胜率 ' + w.winRate.toFixed(1) + '%（分位 P' + w.winPct.toFixed(0) + '），窗口均值 ' +
        w.avg.toFixed(2) + '%。' + base + '。红灯 = 黄灯一直没修复（连续 ' +
        PROBE_FROZEN.decay.redStreak + ' 窗）叠加绝对亏损（均值 ≤ ' + PROBE_FROZEN.decay.redMaxAvg + '%）。',
      stats: stat
    };
  }
  if (r.streak >= PROBE_FROZEN.decay.warnStreak) {
    return {
      id,
      label: s.signal,
      level: 'yellow',
      headline: '衰减：连续 ' + r.streak + ' 个窗口跌破历史下沿（P' + PROBE_FROZEN.decay.lowerPct + '）',
      detail: '胜率 ' + w.winRate.toFixed(1) + '%（分位 P' + w.winPct.toFixed(0) + '），窗口均值 ' +
        w.avg.toFixed(2) + '%。' + base + '。连续 ' + PROBE_FROZEN.decay.warnStreak +
        ' 窗即亮黄；到 ' + PROBE_FROZEN.decay.redStreak + ' 窗且转亏才升红。',
      stats: stat
    };
  }
  return {
    id,
    label: s.signal,
    level: 'green',
    headline: r.streak > 0 ? '跌破下沿 ' + r.streak + ' 次，未到 3 次不报警' : '在历史分布正常区间',
    detail: '胜率 ' + w.winRate.toFixed(1) + '%（分位 P' + w.winPct.toFixed(0) + '），窗口均值 ' +
      w.avg.toFixed(2) + '%。' + base + '。',
    stats: stat
  };
}

/** 探头①整体：每个信号一行（各自独立判定，不合并成一个总胜率 —— 合并会把好信号和坏信号平均掉）。 */
export function probeSignalDecay(samples: SignalSample[]): ProbeGroup {
  const rows = samples.map(decayRowOf);
  const judged = samples.filter((s) => decayOf(s.trades).enough);
  return {
    key: 'decay',
    label: '探头① 信号衰减',
    rule: '各信号分别算：滚动 20 笔胜率/盈亏比 vs 自身历史 P10，连续 3 窗黄、6 窗且转亏红',
    level: worstLevel(rows.filter((r) => !r.blind).map((r) => r.level)),
    rows,
    note:
      judged.length === 0
        ? '所有信号都还在攒样本 —— 样本不足不报警，攒够自动开始判定。'
        : '只报警不降权：本组结论不进任何参数、不改变排序或仓位。'
  };
}

/* ══════════════════════════════════════════════════════════════════
 * 四、探头②：数据健康（源到岗 / 字段齐整率 / 新鲜度）
 * ══════════════════════════════════════════════════════════════════ */

export type SourceProvider = '腾讯' | '新浪' | '东财';

export interface SourceSnapshot {
  /** 管线 id，如 'tx-quote' */
  id: string;
  /** 显示名，如 '腾讯 · 指数报价' */
  label: string;
  provider: SourceProvider;
  /** 本次探测是否取到数据 */
  ok: boolean;
  /** 失败原因（人话） */
  error?: string;
  /** 必填字段命中数 / 应检字段数（0/0 表示该管线没有字段口径，不判） */
  fieldsPresent: number;
  fieldsRequired: number;
  /** 该源最新一条数据的日期（YYYY-MM-DD）；没有就空 */
  asOf?: string;
  /** 允许落后基准的交易日数（默认按全局：1 黄 / 3 红；T+1 发布的源可放宽） */
  lagToleranceTd?: number;
  /** 额外说明（例如「取到 0 条」） */
  note?: string;
  /** 到岗但取到 0 条：可能是当日确实没有记录，也可能是源在装死 —— 亮黄不亮红 */
  empty?: boolean;
}

export interface DataHealthContext {
  /** 基准交易日（指数日K最后一根），用来量新鲜度 */
  asOf: string;
  /** 交易日历（升序） */
  calendar: string[];
  /** 个股日K：失败只数 / 应取只数 */
  klineFail: number;
  klineTotal: number;
  /** 日K滞后的代码（最后一根 bar 落后基准超过容忍值） */
  staleCodes: string[];
  /** 每批荐股的日期 */
  logDates: string[];
  /** 快照引用悬空的荐股日志 id（对账不平） */
  danglingLogIds?: string[];
  /** 模拟仓未启用时传 null */
  paperLogCount?: number | null;
}

/** 两个 YYYY-MM-DD 之间相差多少个交易日（用给定日历数；日期不在日历里返回 NaN） */
export function tdBetween(calendar: string[], from: string, to: string): number {
  const idx = new Map<string, number>();
  calendar.forEach((d, i) => idx.set(d, i));
  const a = idx.get(from);
  const b = idx.get(to);
  if (a === undefined || b === undefined) return NaN;
  return b - a;
}

export function sourceRowOf(s: SourceSnapshot, ctx: DataHealthContext): ProbeRow {
  const id = 'data/' + s.id;
  if (!s.ok) {
    return {
      id,
      label: s.label,
      level: 'red',
      headline: '源缺课：本次没取到数据',
      detail: (s.error ? '原因：' + s.error + '。' : '') +
        '该管线今天等于没上班，依赖它的页面会退回旧数据或空值。处理动作永远由人决定。',
      stats: [{ k: '到岗', v: '否' }]
    };
  }
  if (s.empty) {
    return {
      id,
      label: s.label,
      level: 'yellow',
      headline: '到岗但取到 0 条，无法证明源还活着',
      detail: (s.note ? s.note + '。' : '') +
        '可能是当日确实没有记录，也可能是源在装死（返回空而不是报错）。下一次体检会重新探。',
      stats: [{ k: '到岗', v: '是' }, { k: '记录', v: '0 条' }]
    };
  }
  const rate = s.fieldsRequired > 0 ? s.fieldsPresent / s.fieldsRequired : 1;
  const lag = s.asOf ? tdBetween(ctx.calendar, s.asOf, ctx.asOf) : NaN;
  const lagTol = s.lagToleranceTd ?? PROBE_FROZEN.data.lagWarnTd;
  const stats = [
    { k: '到岗', v: '是' },
    { k: '字段齐整', v: s.fieldsRequired > 0 ? Math.round(rate * 100) + '%' : '不适用' },
    { k: '数据日期', v: s.asOf || '未标注' }
  ];
  if (Number.isFinite(lag)) stats.push({ k: '落后基准', v: lag + ' 个交易日' });

  const fieldBad = s.fieldsRequired > 0 && rate < PROBE_FROZEN.data.fieldWarnRate;
  const fieldRed = s.fieldsRequired > 0 && rate < PROBE_FROZEN.data.fieldRedRate;
  const lagWarn = Number.isFinite(lag) && lag > lagTol;
  const lagRed = Number.isFinite(lag) && lag > PROBE_FROZEN.data.lagRedTd;

  if (fieldRed || lagRed) {
    return {
      id,
      label: s.label,
      level: 'red',
      headline: fieldRed ? '字段大面积缺失（解析口径可能已跟源站脱节）' : '快照过期：落后基准 ' + lag + ' 个交易日',
      detail:
        (s.fieldsRequired > 0 ? '字段齐整率 ' + Math.round(rate * 100) + '%（' + s.fieldsPresent + '/' + s.fieldsRequired + '）。' : '') +
        (Number.isFinite(lag) ? '数据日期 ' + s.asOf + '，基准 ' + ctx.asOf + '。' : '') +
        (s.note ? s.note + '。' : '') + '红灯阈值写死：字段 < ' + Math.round(PROBE_FROZEN.data.fieldRedRate * 100) +
        '% 或落后 > ' + PROBE_FROZEN.data.lagRedTd + ' 个交易日。',
      stats
    };
  }
  if (fieldBad || lagWarn) {
    return {
      id,
      label: s.label,
      level: 'yellow',
      headline: fieldBad ? '字段不齐（缺字段，先看一眼）' : '快照落后 ' + lag + ' 个交易日',
      detail:
        (s.fieldsRequired > 0 ? '字段齐整率 ' + Math.round(rate * 100) + '%（' + s.fieldsPresent + '/' + s.fieldsRequired + '）。' : '') +
        (Number.isFinite(lag) ? '数据日期 ' + s.asOf + '，基准 ' + ctx.asOf + '，容忍 ' + lagTol + ' 个交易日。' : '') +
        (s.note ? s.note + '。' : ''),
      stats
    };
  }
  return {
    id,
    label: s.label,
    level: 'green',
    headline: '当日到岗，字段齐、时间新',
    detail:
      (s.fieldsRequired > 0 ? '字段齐整率 ' + Math.round(rate * 100) + '%（' + s.fieldsPresent + '/' + s.fieldsRequired + '）。' : '') +
      (Number.isFinite(lag) ? '数据日期 ' + s.asOf + '（基准 ' + ctx.asOf + '，落后 ' + lag + ' 个交易日）。' : '') +
      (s.note ? s.note + '。' : ''),
    stats
  };
}

export function probeDataHealth(sources: SourceSnapshot[], ctx: DataHealthContext): ProbeGroup {
  const rows = sources.map((s) => sourceRowOf(s, ctx));

  /* 个股日K：全失败红 / 部分失败黄 / 滞后黄 —— 这条是「批内覆盖」，与上面按源探针互补 */
  if (ctx.klineTotal > 0) {
    if (ctx.klineFail >= ctx.klineTotal) {
      rows.push({
        id: 'data/kline-all',
        label: '腾讯 · 个股日K（本轮）',
        level: 'red',
        headline: '日K全部取不到，探头①③今天算不出东西',
        detail: ctx.klineFail + '/' + ctx.klineTotal + ' 只失败。全失败通常是网络或上游挂了，不是个别票的问题。',
        stats: [{ k: '失败', v: ctx.klineFail + '/' + ctx.klineTotal }]
      });
    } else if (ctx.klineFail > 0) {
      rows.push({
        id: 'data/kline-some',
        label: '腾讯 · 个股日K（本轮）',
        level: 'yellow',
        headline: '日K部分取不到（缺失的票不进分母）',
        detail: ctx.klineFail + '/' + ctx.klineTotal + ' 只失败。若集中在某几只，多为停牌或代码变更。',
        stats: [{ k: '失败', v: ctx.klineFail + '/' + ctx.klineTotal }]
      });
    }
  }
  /* 日K滞后单列（不随 total 走：即使按源探针已覆盖到岗，滞后是另一件事） */
  if (ctx.staleCodes.length > 0) {
    rows.push({
      id: 'data/kline-stale',
      label: '腾讯 · 个股日K（滞后）',
      level: 'yellow',
      headline: '日K滞后 ' + ctx.staleCodes.length + ' 只（落后 > ' + PROBE_FROZEN.data.klineStaleLag + ' 个交易日）',
      detail: '截至 ' + ctx.asOf + ' 最后一根 bar 落后超过容忍值的：' +
        ctx.staleCodes.slice(0, 5).join('、') + (ctx.staleCodes.length > 5 ? ' 等' : '') +
        '。滞后的票按「数据到它为止」算，不外推。',
      stats: [{ k: '滞后', v: ctx.staleCodes.length + ' 只' }]
    });
  }

  /* 荐股日志断档：冰点日也该留空记录 —— 有断档就分不清「空仓躲跌」和「程序没跑」 */
  const idx = new Map<string, number>();
  ctx.calendar.forEach((d, i) => idx.set(d, i));
  const asOfIdx = idx.get(ctx.asOf);
  if (ctx.logDates.length >= 2 && asOfIdx !== undefined) {
    const sorted = [...ctx.logDates].sort();
    const gaps: string[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const a = idx.get(sorted[i - 1]);
      const b = idx.get(sorted[i]);
      if (a === undefined || b === undefined) continue;
      const gap = b - a - 1;
      if (gap > PROBE_FROZEN.data.logGapMaxTd) {
        gaps.push(sorted[i - 1] + ' 到 ' + sorted[i] + ' 空 ' + gap + ' 个交易日');
      }
    }
    const lastIdx = Math.max(...sorted.map((d) => idx.get(d) ?? -1));
    if (lastIdx >= 0 && asOfIdx - lastIdx > PROBE_FROZEN.data.logGapMaxTd) {
      gaps.push('最后一批 ' + sorted[sorted.length - 1] + ' 距今空 ' + (asOfIdx - lastIdx) + ' 个交易日');
    }
    if (gaps.length > 0) {
      rows.push({
        id: 'data/log-gap',
        label: '荐股日志',
        level: 'yellow',
        headline: '日志断档 ' + gaps.length + ' 处',
        detail: '容忍 ' + PROBE_FROZEN.data.logGapMaxTd + ' 个交易日。' + gaps.slice(0, 4).join('；') +
          (gaps.length > 4 ? ' 等' : '') + '。',
        stats: [{ k: '断档', v: gaps.length + ' 处' }]
      });
    } else {
      rows.push({
        id: 'data/log-ok',
        label: '荐股日志',
        level: 'green',
        headline: '近 ' + sorted.length + ' 批连续，无断档',
        detail: '容忍 ' + PROBE_FROZEN.data.logGapMaxTd + ' 个交易日；冰点日留空记录也算到岗。',
        stats: [{ k: '批次', v: sorted.length + ' 批' }]
      });
    }
  }

  /* 对账：模拟仓引用了不存在的荐股日志 ⇒ 两本账已经分叉 */
  if (ctx.paperLogCount === null || ctx.paperLogCount === undefined) {
    rows.push({
      id: 'data/recon-none',
      label: '对账（影子仓 ↔ 荐股日志）',
      level: 'green',
      headline: '影子仓无快照，本项不判定',
      detail: '影子仓建仓后自动逐条核对引用 id，悬空即报。',
      stats: [{ k: '对账', v: '未启用' }]
    });
  } else if ((ctx.danglingLogIds ?? []).length > 0) {
    const ids = ctx.danglingLogIds ?? [];
    rows.push({
      id: 'data/recon-broken',
      label: '对账（影子仓 ↔ 荐股日志）',
      level: 'red',
      headline: '对账不平：影子仓引用了 ' + ids.length + ' 条不存在的日志',
      detail: '影子仓台账是从荐股日志派生的，引用悬空说明日志被删/被裁后快照没跟上。缺失 id：' +
        ids.slice(0, 4).join('、') + (ids.length > 4 ? ' 等' : '') + '。',
      stats: [{ k: '悬空', v: ids.length + ' 条' }]
    });
  } else {
    rows.push({
      id: 'data/recon-ok',
      label: '对账（影子仓 ↔ 荐股日志）',
      level: 'green',
      headline: '对账平',
      detail: '影子仓引用的 ' + ctx.paperLogCount + ' 条日志全部在册。',
      stats: [{ k: '引用', v: ctx.paperLogCount + ' 条' }]
    });
  }

  return {
    key: 'data',
    label: '探头② 数据健康',
    rule: '每条管线当日到岗 + 字段齐整率 + 快照落后交易日数；缺课/大面积缺字段/过期即亮灯',
    level: worstLevel(rows.filter((r) => !r.blind).map((r) => r.level)),
    rows,
    note: '基准交易日 = 指数日K最后一根（' + ctx.asOf + '）。探头只报，不重试、不切源、不改配置。'
  };
}

/* ══════════════════════════════════════════════════════════════════
 * 五、探头③：回测偏离（影子账按日 vs 回测每笔）
 * ══════════════════════════════════════════════════════════════════ */

export interface DailyDeviation {
  date: string;
  n: number;
  /** 当日已结算笔均值 % */
  avg: number;
  /** 偏离（pp）= 当日均值 − 回测每笔均值 */
  dev: number;
  /** 是否越过阈值 */
  over: boolean;
}

export interface DeviationResult {
  days: DailyDeviation[];
  /** 尾部连续越阈值的交易日数 */
  streak: number;
  settled: number;
  enough: boolean;
  baseline: number;
}

/** 按结算日聚合（只计有 ≥ minPerDay 笔的交易日；其余日不参与，避免 1 笔日噪声） */
export function dailyDeviationsOf(trades: DriftTrade[], baselinePct: number): DailyDeviation[] {
  const byDay = new Map<string, number[]>();
  for (const t of trades) {
    if (!t.date || !Number.isFinite(t.ret)) continue;
    const arr = byDay.get(t.date);
    if (arr) arr.push(t.ret);
    else byDay.set(t.date, [t.ret]);
  }
  const out: DailyDeviation[] = [];
  for (const [date, rets] of [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (rets.length < PROBE_FROZEN.deviation.minPerDay) continue;
    const avg = avgOf(rets);
    const dev = avg - baselinePct;
    out.push({ date, n: rets.length, avg, dev, over: Math.abs(dev) >= PROBE_FROZEN.deviation.dailyPp });
  }
  return out;
}

export function deviationOf(trades: DriftTrade[], baselinePct: number): DeviationResult {
  const settled = trades.filter((t) => Number.isFinite(t.ret) && !!t.date).length;
  const enough = settled >= PROBE_FROZEN.deviation.minSettled && Number.isFinite(baselinePct);
  const days = enough ? dailyDeviationsOf(trades, baselinePct) : [];
  let streak = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].over) streak++;
    else break;
  }
  return { days, streak, settled, enough: enough && days.length >= PROBE_FROZEN.deviation.minDays, baseline: baselinePct };
}

export function probeDeviation(trades: DriftTrade[], baselinePct: number): ProbeGroup {
  const r = deviationOf(trades, baselinePct);
  /* 【2026-10-24 口径变更标注】这个 baselinePct 来自 backtestScore.ts，
     那是**旧方向（动量）**口径的成绩单（方向统一之前生成）。
     方向统一后策略口径已改成反向，所以它只能当「历史旧口径基线」，
     不能说「与对账同口径」——对账走的是当前口径，两者已经不是一个东西了。
     铁律：可见日期只允许顶栏 #clock 一处 ⇒ 不在这里写日期。 */
  const base = '回测基线 ' + (Number.isFinite(baselinePct) ? baselinePct.toFixed(2) + '%/笔' : '缺') +
    '（次日开盘买 / 持 5 日 / 扣 0.202%，<b>旧方向口径</b>；当前口径已改为反向，此基线仅供参照）';

  if (!r.enough) {
    return {
      key: 'deviation',
      label: '探头③ 回测偏离',
      rule: '影子账已结算逐笔按日聚合 vs 回测每笔均值，|日均偏离| ≥1pp 连续 3 个交易日 ⇒ 红',
      level: 'green',
      rows: [
        {
          id: 'deviation/insufficient',
          label: '样本不足',
          level: 'green',
          headline: '样本不足，不判趋势不报警',
          detail: '已结算 ' + r.settled + ' 笔、有效交易日 ' + r.days.length + ' 个；判定需要 ≥ ' +
            PROBE_FROZEN.deviation.minSettled + ' 笔且 ≥ ' + PROBE_FROZEN.deviation.minDays +
            ' 个交易日（每日 ≥ ' + PROBE_FROZEN.deviation.minPerDay + ' 笔）。' + base + '。',
          stats: [{ k: '已结算', v: r.settled + ' 笔' }, { k: '有效日', v: r.days.length + ' 日' }]
        }
      ],
      note: '样本不足不估数：这是「还在攒」而不是「没问题」。'
    };
  }

  const last = r.days[r.days.length - 1];
  const last3 = r.days.slice(-3);
  const stats = [
    { k: '日均偏离', v: (last.dev >= 0 ? '+' : '') + last.dev.toFixed(2) + 'pp' },
    { k: '连续越阈', v: r.streak + ' 日' },
    { k: '最新结算日', v: last.date }
  ];
  const trace = last3.map((d) => d.date + ' ' + (d.dev >= 0 ? '+' : '') + d.dev.toFixed(2) + 'pp').join(' · ');
  const rule = '阈值写死：|日均偏离| ≥ ' + PROBE_FROZEN.deviation.dailyPp + 'pp 连续 ' +
    PROBE_FROZEN.deviation.streakDays + ' 个交易日 ⇒ 红。' + base + '。';

  if (r.streak >= PROBE_FROZEN.deviation.streakDays) {
    return {
      key: 'deviation',
      label: '探头③ 回测偏离',
      rule: '影子账已结算逐笔按日聚合 vs 回测每笔均值，|日均偏离| ≥1pp 连续 3 个交易日 ⇒ 红',
      level: 'red',
      rows: [
        {
          id: 'deviation/over-streak',
          label: '影子账 vs 回测',
          level: 'red',
          headline: '偏离超阈值，连续 ' + r.streak + ' 个交易日（≥1pp/日）',
          detail: '近三日：' + trace + '。' + rule +
            '偏离持续扩大通常意味着市场状态变了或管道出了问题 —— 报给人看，不自动降级。',
          stats
        }
      ],
      note: '只报警不处置：不改仓位、不改参数、不切策略。'
    };
  }
  if (r.streak >= 1) {
    return {
      key: 'deviation',
      label: '探头③ 回测偏离',
      rule: '影子账已结算逐笔按日聚合 vs 回测每笔均值，|日均偏离| ≥1pp 连续 3 个交易日 ⇒ 红',
      level: 'yellow',
      rows: [
        {
          id: 'deviation/over-watch',
          label: '影子账 vs 回测',
          level: 'yellow',
          headline: '偏离超阈值 ' + r.streak + ' 日，未满 3 日不报警',
          detail: '近三日：' + trace + '。' + rule,
          stats
        }
      ],
      note: '未满连续 3 日只亮黄，攒够才升红。'
    };
  }
  return {
    key: 'deviation',
    label: '探头③ 回测偏离',
    rule: '影子账已结算逐笔按日聚合 vs 回测每笔均值，|日均偏离| ≥1pp 连续 3 个交易日 ⇒ 红',
    level: 'green',
    rows: [
      {
        id: 'deviation/ok',
        label: '影子账 vs 回测',
        level: 'green',
        headline: '偏离在阈值内',
        detail: '近三日：' + trace + '。' + rule,
        stats
      }
    ],
    note: '口径同源，偏离不显著即视为正常波动。'
  };
}

/* ══════════════════════════════════════════════════════════════════
 * 六、归并
 * ══════════════════════════════════════════════════════════════════ */

export interface HealthReport {
  version: string;
  level: HealthLevel;
  groups: ProbeGroup[];
  reds: ProbeRow[];
  yellows: ProbeRow[];
}

export function buildHealthReport(groups: ProbeGroup[]): HealthReport {
  const all = groups.flatMap((g) => g.rows.filter((r) => !r.blind));
  return {
    version: PROBE_VERSION,
    level: worstLevel(groups.map((g) => g.level)),
    groups,
    reds: all.filter((r) => r.level === 'red'),
    yellows: all.filter((r) => r.level === 'yellow')
  };
}

export const HEALTH_LEVEL_TEXT: Record<HealthLevel, string> = {
  green: '绿 · 正常',
  yellow: '黄 · 注意',
  red: '红 · 报警'
};
