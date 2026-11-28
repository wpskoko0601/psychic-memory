// 数字/行情格式化工具（A股红涨绿跌约定）
import { beijingParts } from './tradingCalendar';

/** 两位补零 */
const _p2 = (n: number) => String(n).padStart(2, '0');

const isValidDate = (d: Date | null | undefined): d is Date =>
  Boolean(d && !Number.isNaN(d.getTime()));

/** `2026年10月10日`（固定按北京时间 UTC+8） */
export function fmtYmd(d: Date | null | undefined): string {
  if (!isValidDate(d)) return '--';
  const { year, month, date } = beijingParts(d);
  return `${year}年${_p2(month)}月${_p2(date)}日`;
}

/** `15:27` —— 只时分，用于「同一天内」的辅助显示（固定按北京时间 UTC+8） */
export function fmtHm(d: Date | null | undefined): string {
  if (!isValidDate(d)) return '--';
  const { hour, minute } = beijingParts(d);
  return `${_p2(hour)}:${_p2(minute)}`;
}

/**
 * **本地日历日（北京时间，YYYY-MM-DD）—— 全项目日期真源**
 *
 * 【为什么不能写 `new Date().toISOString().slice(0, 10)`】
 *   `toISOString()` 吐的是 **UTC**。北京 00:00–08:00 之间 UTC 还停在前一天
 *   ⇒「今天」会被算成昨天（`genTrialM` 的「数据截至」就是这么凭空早一天的）。
 *   这种写法散在多处（导出文件名、新鲜度标记、日志默认日期），每处都要人记得 UTC 不对 ⇒ 必然漏。
 *   **2026-11-04 巡检实测**：全仓 5 处仍在用真 UTC（两融 `asOf`、纸上账户 `builtAt`、
 *   交易日志默认日期、两处导出文件名）⇒ 凌晨 8 小时内都会差一天。
 *
 * 【口径】北京时间 = UTC+8（无夏令时）⇒ **固定 +8h 偏移，不读机器时区**：
 *   用户换机器/换时区时数字不该变（`useSystemOverview.todayCN` 那种「按机器时区折算」不采纳）。
 *
 * 【谁在用】`paperAccount.ymdOf` / `recSettle.ymdOf` 都委托到这里（原先是两份副本）；
 *   两融 `asOf`、纸上账户 `builtAt`、交易日志默认日期、导出文件名一律走它。
 */
export function ymdLocal(ts: number = Date.now()): string {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** `10-16 08:26` —— 移动端顶栏专用短格式（MM-DD HH:MM，固定按北京时间 UTC+8）
 *
 *  ⚠️ 2026-10-16 任务卡：390px 视口视栏放不下完整年月日，
 *  数据时间在手机上缩为本格式；桌面端（>620px）仍用 fmtDateTime 完整年月日。
 *  两者都在 Header.tsx 里渲染，由 CSS 断点切换可见性（不跑 matchMedia）。
 */
export function fmtMdHm(d: Date | null | undefined): string {
  if (!isValidDate(d)) return '--';
  const { month, date, hour, minute } = beijingParts(d);
  return `${_p2(month)}-${_p2(date)} ${_p2(hour)}:${_p2(minute)}`;
}

/** `2026年10月10日 15:27` —— **用户可见的时间戳统一用这个**
 *
 *  ⚠️ 2026-10-10 用户要求：界面上的时间要带**年月日**，不能只有时分。
 *     原因：只有 `15:27` 时，跨天后无法判断是哪天的数据；
 *     而「行情更新于」这类时间戳是判断数据新旧的唯一依据。
 *
 *  ⚠️ **不要用 `toLocaleTimeString`** —— 它受浏览器 locale 影响，
 *     且不带日期。这里固定按北京时间 UTC+8 手工拼，保证任何环境下格式一致。 */
export function fmtDateTime(d: Date | null | undefined): string {
  if (!isValidDate(d)) return '--';
  return `${fmtYmd(d)} ${fmtHm(d)}`;
}

/** 紧凑日期归一：`20261019` / `20261019161500` / `2026-10-19` / `2026/10/19` → `2026-10-19`（认不出返回空串）
 *
 *  【为什么必须是单一真源】盘前/休市拿到的行情是**上一交易日**的，界面要写明"数字属于哪一天"。
 *  判据若在两个组件里各写一遍，就会出现「卡上说是今天、曲线说是昨天」的分叉（同一屏两个日期）。
 *  腾讯的日期有两种写法：分钟线 `date` 是紧凑 8 位，实时报价的时间戳是 `YYYYMMDDHHMMSS` 14 位，
 *  两种都要认 —— 取前 8 位即可同时覆盖。 */
export function ymdOfCompact(s: string): string {
  const d = String(s || '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8) : '';
}

/** 指数卡要不要挂「数据日期」标注 —— 挂哪一天（唯一真源，audit A34 直接调它）
 *
 *  【为什么必须是一个函数】盘前/休市拿到的指数是**上一交易日**的收盘数，卡片上却写着
 *  「今开 / 最高 / 最低」。判据若散在组件里各写一遍，就会有的卡标、有的卡不标（同一屏两个口径）。
 *  判据只有一条：**数据自带的交易日 ≠ 今天**就标，不推算时段（推算又是第二套口径）。
 *  返回空串 = 不挂（今天的数据 / 拿不到日期）。 */
export function staleDateBadge(date: string | undefined, today: string): string {
  return date && date !== today ? date : '';
}

/** 相对今天判断是否同一天（固定按北京时间 UTC+8）—— 同一天只显示时分，跨天必须带年月日 */
export function isSameDay(a: Date, b: Date): boolean {
  if (!isValidDate(a) || !isValidDate(b)) return false;
  return beijingParts(a).ymd === beijingParts(b).ymd;
}

/** 智能时间戳：今天显示 `15:27`，其他天显示 `10月9日 15:27`（固定按北京时间 UTC+8）
 *
 *  用在**频繁刷新**的地方（行情每 10 秒刷一次）——
 *  同一天内刷一次「年月日」太啰嗦，但跨天必须能看出来。 */
export function fmtSmart(d: Date | null | undefined, now: Date = new Date()): string {
  if (!isValidDate(d)) return '--';
  if (isSameDay(d, now)) return fmtHm(d);
  const { month, date } = beijingParts(d);
  return `${month}月${date}日 ${fmtHm(d)}`;
}

export function fmtPrice(v: number): string {
  if (v == null || Number.isNaN(v) || !isFinite(v)) return '--';
  return v.toFixed(2);
}

/** ⚠️ 参数放宽到 `number | null | undefined` —— 实现里本来就有 `v == null` 分支
 *  （说明设计上就是"缺失值显示占位符"），只是签名写窄了。
 *  2026-10-12 行业全景加实时层后，字段开始真的可能是 null（上游某字段缺失），
 *  放窄签名会逼调用点到处写 `?? NaN`，反而更容易漏。 */
export function fmtPct(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v) || !isFinite(v)) return '--';
  return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
}

export function fmtSign(v: number, digits = 2): string {
  if (v == null || Number.isNaN(v) || !isFinite(v)) return '--';
  return (v > 0 ? '+' : '') + v.toFixed(digits);
}

/** 元 → 万/亿/万亿 */
export function fmtBig(v: number): string {
  if (v == null || Number.isNaN(v) || !isFinite(v)) return '--';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1e12) return sign + (abs / 1e12).toFixed(2) + '万亿';
  if (abs >= 1e8) return sign + (abs / 1e8).toFixed(2) + '亿';
  if (abs >= 1e4) return sign + (abs / 1e4).toFixed(2) + '万';
  return v.toFixed(0);
}

/** 成交量（手）展示 */
export function fmtHands(hands: number): string {
  if (hands == null || Number.isNaN(hands) || !isFinite(hands)) return '--';
  const abs = Math.abs(hands);
  if (abs >= 1e8) return (hands / 1e8).toFixed(2) + '亿手';
  if (abs >= 1e4) return (hands / 1e4).toFixed(2) + '万手';
  return hands.toFixed(0) + '手';
}

/** 元 → 亿元（整数亿，用于指数成交额等大额紧凑展示，如 5774亿） */
export function fmtYi(v: number): string {
  if (v == null || Number.isNaN(v) || !isFinite(v)) return '--';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1e12) return sign + (abs / 1e12).toFixed(2) + '万亿';
  if (abs >= 1e8) return sign + Math.round(abs / 1e8) + '亿';
  if (abs >= 1e4) return sign + Math.round(abs / 1e4) + '万';
  return v.toFixed(0);
}

/** 涨跌样式类：红涨绿跌 */
/** ⚠️ 同 fmtPct：宽松签名。缺失值(null/NaN) → 'flat'（不涨不跌的中性色），
 *  不抛错、不显示红色 —— 缺失不是"涨"。 */
export function trendClass(v: number | null | undefined): 'up' | 'down' | 'flat' {
  if (v != null && v > 0) return 'up';
  if (v != null && v < 0) return 'down';
  return 'flat';
}

export function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(max, Math.max(min, v));
}

/* ---------- 给裸数字配「参照物」----------
   普通用户看得懂数字，但不知道这个数算大还是算小。以下函数把数字翻成一个人话词，
   贴在数字后面当参照物。阈值取的是 A 股日常经验区间，只描述事实（放量/缩量、
   平静/剧震），不掺"该买该卖"的判断。 */

/** 振幅 → 平静 / 正常 / 剧震 */
export function ampWord(v: number): string {
  if (!Number.isFinite(v)) return '';
  if (v < 0.7) return '平静';
  if (v < 1.5) return '正常';
  return '剧震';
}

/** 校准后量能 → 放量 / 略放 / 持平 / 略缩 / 缩量 */
export function volWord(v: number): string {
  if (!Number.isFinite(v)) return '';
  if (v >= 120) return '放量';
  if (v >= 108) return '略放';
  if (v >= 92) return '持平';
  if (v >= 80) return '略缩';
  return '缩量';
}

/** 区间涨跌幅 → 强势 / 偏强 / 平稳 / 偏弱 / 弱势（给 5日/20日 这类裸百分比配参照物） */
export function chgWord(v: number): string {
  if (!Number.isFinite(v)) return '';
  if (v >= 5) return '强势';
  if (v >= 1.5) return '偏强';
  if (v > -1.5) return '平稳';
  if (v > -5) return '偏弱';
  return '弱势';
}

/** 涨停家数 → 赚钱效应强 / 一般 / 弱（给裸家数配参照物，涨停是赚钱效应最直接的读数） */
export function limitWord(limitUp: number): string {
  if (!Number.isFinite(limitUp)) return '';
  if (limitUp >= 60) return '赚钱效应强';
  if (limitUp >= 25) return '赚钱效应一般';
  if (limitUp > 0) return '赚钱效应弱';
  return '无涨停';
}

/** 跌停家数 → 恐慌抛售 / 局部踩踏 / 个别跌停 / 无跌停
 *  【为什么要有】涨停那边配了「赚钱效应强/一般/弱」，跌停这边长期是裸数字 ——
 *  同一个框里一个有参照物、一个没有，普通股民只能自己猜"12 家跌停算多还是少"（2026-10-09 挑刺）。 */
export function limitDownWord(n: number): string {
  if (!Number.isFinite(n)) return '';
  if (n >= 30) return '恐慌抛售';
  if (n >= 10) return '局部踩踏';
  if (n > 0) return '个别跌停';
  return '无跌停';
}

/** RSI(14) → 超买 / 偏强 / 中性 / 偏弱 / 超卖 */
export function rsiWord(v: number): string {
  if (!Number.isFinite(v)) return '';
  if (v >= 70) return '超买';
  if (v >= 55) return '偏强';
  if (v > 45) return '中性';
  if (v > 30) return '偏弱';
  return '超卖';
}

/** 涨跌家数 → 普涨 / 涨多跌少 / 涨跌参半 / 跌多涨少 / 普跌 */
export function breadthWord(up: number, down: number): string {
  // 缺值返回空串（不返回 "--"）：调用方一律按"空=不显示"处理，界面上不摆噪声
  if (!Number.isFinite(up) || !Number.isFinite(down)) return '';
  const denom = up + down;
  if (denom <= 0) return '';
  const r = up / denom;
  if (r >= 0.7) return '普涨';
  if (r >= 0.55) return '涨多跌少';
  if (r > 0.45) return '涨跌参半';
  if (r > 0.3) return '跌多涨少';
  return '普跌';
}

/** 行业名去分级后缀（「电机Ⅱ」→「电机」、「地面兵装Ⅱ」→「地面兵装」）。
 *  【卡111 P2-19】证监会行业分类用罗马数字标分级，界面上给用户看这个后缀纯噪声 ——
 *   同一行业内「电机Ⅱ」和「电机」并排列出来，还会被误读成两个行业。
 *   ⚠️ 只去**末尾**的罗马数字；行业名中间出现的不动（同名对照仍走 normSectorName）。 */
export function plainIndustry(s?: string | null): string {
  return String(s ?? '').replace(/[ⅠⅡⅢⅣⅤ]+\s*$/, '').trim();
}
