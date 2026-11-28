/**
 * src/lib/tradingClock.ts —— 任务卡097 交易时间轴光带的「走位」判据
 *
 * 【这是什么】纯函数：给一个时刻，回答「光点该停在哪、显示什么字、什么颜色」。
 *   **零数据依赖**：不 fetch、不读 localStorage、不看行情、不看交易日历文件。
 *   输入只有 `Date`，输出只有数字与字串 ⇒ 同一时刻永远同一结论（可单测、可回放）。
 *
 * 【为什么把午休做成「缺口」而不是让光点继续走】
 *   卡面要求「11:30~13:00 午休停走（进度保持）」。
 *   如果把 9:30~15:00 按墙钟线性铺开，午休那 90 分钟里光点要么继续走（违背卡面），
 *   要么停在 11:30 的位置、13:00 再「瞬移」到 13:00 的位置（看着像卡了一下再跳）。
 *   所以把整条带子切成 [上午 49%] + [午休缺口 2%] + [下午 49%]：
 *     · 上午、下午各 120 分钟，各走 49% ⇒ **速率完全相同**，没有「下午走得快」的错觉；
 *     · 午休时点在缺口**左沿**停住（进度保持 = 卡面原话）；
 *     · 13:00 开盘后从缺口**右沿**继续 —— 跨过的 2% 就是那 90 分钟午休，
 *       它被画成一段虚线缺口，**不是走过的亮色**（走过 = 交易过，午休没交易）。
 *   四个刻度因此各占其位：0% / 49% / 51% / 100%，谁也不会挤在同一个点上。
 *
 * 【非交易日只认周末】节假日暂按「照常开盘」处理（卡面：节假日日历另卡）。
 *   所以国庆、春节这类工作日的假日，这条带子**会照常走动** —— 这是已知口径，
 *   不在这里偷偷塞一张假日表（那会让「零数据依赖」破功，也会跟另一张卡打架）。
 *
 * 【为什么不复用 --up / --down】本仓 --up 是红（涨）、--down 是绿（跌），
 *   是**语义色**不是「交通灯」。灯色/状态字色一律用本组件自己的 --tl-* 变量，
 *   免得哪天调了涨跌配色，把「交易中」画成绿色（096 踩过同一个坑）。
 */

/** 五个状态。卡面列了四个（交易中/午休/收盘/休市），`preopen` 是「开盘前」——
 *  卡面第 2 条要求「开盘前：光点停最左」，但它没单独给一个状态字，
 *  所以这里单列一档、配色与「已收盘」同为灰（不新增颜色语义）。 */
export type TlPhase = 'offday' | 'preopen' | 'trading' | 'lunch' | 'closed';

/** 状态字配色档：live=红 / lunch=黄 / idle=灰。只有三档，照卡面。 */
export type TlLevel = 'live' | 'lunch' | 'idle';

export interface TlState {
  phase: TlPhase;
  /** 光点位置，0~100（百分比，直接喂给 CSS 的 left/width） */
  progress: number;
  /** 状态字（不含圆点图标；圆点由组件画，方便单独上色） */
  label: string;
  /** HH:MM，状态字右侧的时钟；非交易中不显示，但一直算出来备查 */
  clock: string;
  level: TlLevel;
}

/* ── 几何常量（改它们等于改视觉，卡面写死，单测钉住） ───────────────── */
/** 午休缺口占整条带子的百分比（2% 是"看得见但不抢戏"的下限，375 宽下约 6px） */
export const TL_GAP = 2;
/** 上午 / 下午各自占的百分比 = (100 - 2) / 2 = 49 */
export const TL_SEG = (100 - TL_GAP) / 2;

/** 四个刻度的位置（%）。中间两个分列缺口左右，不会重叠。 */
export const TL_TICKS = [
  { key: 'open', at: '09:30', p: 0 },
  { key: 'noon', at: '11:30', p: TL_SEG },
  { key: 'resume', at: '13:00', p: TL_SEG + TL_GAP },
  { key: 'close', at: '15:00', p: 100 }
] as const;

/** 交易时段（分钟数，从 0 点起算） */
const M_OPEN = 9 * 60 + 30; // 570
const M_NOON = 11 * 60 + 30; // 690
const M_RESUME = 13 * 60; // 780
const M_CLOSE = 15 * 60; // 900
/** 上午/下午各 120 分钟 —— 用它去除，得到「每分钟走多少百分比」 */
const HALF_MIN = 120;

const p2 = (n: number) => String(n).padStart(2, '0');

/** Date → HH:MM（本地时区；带子的时间语义本来就是"这台机器所在地的时间"） */
export function tlClockOf(d: Date): string {
  return p2(d.getHours()) + ':' + p2(d.getMinutes());
}

/** 周末判定：只认周六周日。节假日按卡面「另卡」，这里**故意**不处理。 */
export function tlIsOffday(d: Date): boolean {
  const w = d.getDay();
  return w === 0 || w === 6;
}

/**
 * 核心：给定时刻 ⇒ 光点位置 + 状态字 + 配色档。
 *
 * 边界口径（写死，单测逐条钉）：
 *   · 09:30:00 整 ⇒ 已开盘，progress 0（光点在起点，但状态已经是"交易中"）
 *   · 11:30:00 整 ⇒ 进午休（progress 停在 49）
 *   · 13:00:00 整 ⇒ 复牌（progress 51）
 *   · 15:00:00 整 ⇒ 已收盘（progress 100）
 *   · 秒不影响走位 —— 走位按分钟离散（一分钟一步，约 0.4%，肉眼是连续移动）
 */
export function tlStateOf(d: Date): TlState {
  const clock = tlClockOf(d);
  if (tlIsOffday(d)) {
    return { phase: 'offday', progress: 0, label: '休市日', clock, level: 'idle' };
  }
  const m = d.getHours() * 60 + d.getMinutes();
  if (m < M_OPEN) {
    return { phase: 'preopen', progress: 0, label: '未开盘', clock, level: 'idle' };
  }
  if (m < M_NOON) {
    return {
      phase: 'trading',
      progress: (TL_SEG * (m - M_OPEN)) / HALF_MIN,
      label: '交易中',
      clock,
      level: 'live'
    };
  }
  if (m < M_RESUME) {
    return { phase: 'lunch', progress: TL_SEG, label: '午间休市', clock, level: 'lunch' };
  }
  if (m < M_CLOSE) {
    return {
      phase: 'trading',
      progress: TL_SEG + TL_GAP + (TL_SEG * (m - M_RESUME)) / HALF_MIN,
      label: '交易中',
      clock,
      level: 'live'
    };
  }
  return { phase: 'closed', progress: 100, label: '已收盘', clock, level: 'idle' };
}

/** 状态字最终显示串：只有交易中才把时钟接在字后面，其余只显示状态本身（卡面字样） */
export function tlTextOf(s: TlState): string {
  return s.phase === 'trading' ? s.label + ' ' + s.clock : s.label;
}
