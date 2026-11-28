// 行情总览（任务卡100 改版）：指数三卡 + 交易时间轴 + 多空温度 + 竞价快照 + **状态板**
//
// 任务卡100 把三块「独立页/独立面板」并到这里：
//   · 个股榜（原右栏热榜表）——**删除**，不再有第二张行情表；
//   · 行业榜（原左栏 12 行）——改成状态板总览行里的**一行市场温度读数**（上涨占比 + 集中度），
//     完整榜单留在「行业全景」tab；
//   · 健康简报 / 体系总览 —— 以紧凑态并入页底状态板，独立 tab 退役改跳转。
// 任务卡101 终版又把**游资围观页恢复独立**：状态板里只留一行摘要 + 「进围观页→」。
//   卡100 把整页（56 只榜单 + 动向 + 特殊席位 + 归属不明 + 口径）塞进半宽格，
//   结果左列 90px、右列 2800px，页面歪成一根柱 —— 明细必须在自己的页面上。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMarket } from '../../data/store';
import { LoadingState } from '../common/LoadingState';
import { CallAuctionPanel } from './CallAuctionPanel';
import { TradingTimeline } from '../kline/TradingTimeline';
import { HealthBrief, type HealthSummary } from '../system/HealthBrief';
import { HotMoneyWatchPanel, type HotMoneySummary } from '../system/HotMoneyWatchPanel';
import { SystemOverviewPanel, type SysLineSummary } from '../system/SystemOverviewPanel';
import { useRegime } from '../../lib/useRegime';
import { REGIME_CN } from '../../lib/regimeConfig';
import type { IndustryStat } from '../../types';
import { useApp } from '../../context';
import { ampWord, breadthWord, chgWord, fmtBig, fmtPct, fmtPrice, fmtSign, fmtYi, limitDownWord, limitWord, staleDateBadge, trendClass, volWord, ymdOfCompact, plainIndustry } from '../../utils/format';
import { indexCardInfo } from './MarketTape';
import type { IndexQuote, IndexMinute, KlineBar, StockRow } from '../../types';

/* 迷你走势视窗：卡面写死「宽 100 高 32」，不得自调（原来按容器 132×52 画，
   属自行调参，2026-10-18 按卡面改回）。 */
export const SPARK_W = 100;
export const SPARK_H = 32;
/** 取多少根日K：卡面写死最近 30 个交易日 */
export const SPARK_DAYS = 30;

/* ══════════════════════════════════════════════════════════════════════════
   任务卡090：行情总览壳层（只动壳，数值与口径一字未动）
   ──────────────────────────────────────────────────────────────────────────
   本段新增的全部是**呈现层**：价格怎么排版、走势怎么画、条子怎么滚。
   没有任何一行碰数据源、计算函数或判定阈值 —— idx / info / s 全是原对象。
   ══════════════════════════════════════════════════════════════════════════ */

/** 价格拆成整数与小数两段：整数 34px、小数 24px + opacity .72。
 *  为什么不用 CSS 伪元素拆：小数位必须跟着数值走（-- 时没有小数），
 *  交给 JS 切一次比在 CSS 里猜字符串位置可靠。
 *  ⚠️ 缺值返回空串不摆 "--"：本仓 A16 口径「缺值留空，不摆占位符」，
 *     首屏骨架走完后行情没到的那一小段时间里，空着比一个假占位诚实。 */
export function splitPrice(v: number): { int: string; dec: string } {
  if (!Number.isFinite(v)) return { int: '', dec: '' };
  const s = v.toFixed(2);
  const i = s.indexOf('.');
  return { int: s.slice(0, i), dec: s.slice(i) };
}

/** 中点法三次贝塞尔：控制点 x 取相邻两点的中点、y 各取自身端点。
 *  这样每段曲线在中点处切线连续 —— 折线图那种「锯齿硬折」消失，
 *  但又不做样条拟合（不改变点位，只改连线），数据点一个不少。 */
export function midBezier(p: { x: number; y: number }[]): string {
  if (p.length === 0) return '';
  let d = `M${p[0].x.toFixed(2)},${p[0].y.toFixed(2)}`;
  for (let i = 0; i < p.length - 1; i++) {
    const a = p[i];
    const b = p[i + 1];
    const mx = (a.x + b.x) / 2;
    d += ` C${mx.toFixed(2)},${a.y.toFixed(2)} ${mx.toFixed(2)},${b.y.toFixed(2)} ${b.x.toFixed(2)},${b.y.toFixed(2)}`;
  }
  return d;
}

/** 卡片右侧迷你走势：纯 SVG（不引第三方库、不占 canvas）。
 *  【任务卡090 · 第 2 条】数据 = 本地已有指数日K收盘价，最近 30 个交易日；
 *  视窗 100×32；线 stroke 1.8、面积渐变 40%；末端光点钉在最后一根收盘价上。
 *  ⚠️ 用 currentColor 而不是写死红绿：颜色由外层 .up/.down 决定。 */
export function IndexSparkSvg({ values, gid }: { values: number[]; gid: string }) {
  const W = SPARK_W;
  const H = SPARK_H;
  const PAD = 3;
  const geom = useMemo(() => {
    const pts = values.filter((v) => Number.isFinite(v));
    if (pts.length === 0) return null;
    /* 只有一根收盘价：画一条水平线（不报错、不留白）—— 线上仍是真实价，不造数据 */
    if (pts.length === 1) {
      const y = H / 2;
      return { line: `M${PAD},${y.toFixed(2)} L${(W - PAD).toFixed(2)},${y.toFixed(2)}`, area: '', dot: { x: W - PAD, y } };
    }
    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = max - min || Math.abs(max) * 1e-4 || 1;
    const xy = pts.map((v, i) => ({
      x: PAD + (i / (pts.length - 1)) * (W - PAD * 2),
      y: H - PAD - ((v - min) / span) * (H - PAD * 2)
    }));
    const line = midBezier(xy);
    const last = xy[xy.length - 1];
    return { line, area: `${line} L${last.x.toFixed(2)},${H} L${xy[0].x.toFixed(2)},${H} Z`, dot: last };
  }, [values, H]);

  /* 【任务卡095 第7条】末端光点撤除后，原 DOT_INSET/dotOf 一并删除（无引用）。 */
  if (!geom) return null;
  return (
    <svg className="ov-spark" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      <defs>
        {/* 【任务卡095 第7条】面积渐变压到 0.12：只留「极淡的红色渐变面积」，
            红绿语义仍由外层 .up/.down 的 currentColor 决定。 */}
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.12" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* 【任务卡095 第13条】pathLength=1：描线动画（rf-draw）用 dashoffset 1→0
          画整条线，不必知道真实路径长度。类名 ov-spark-line / ov-spark-area
          是 refine095.css 的动画挂钩。 */}
      {geom.area && <path className="ov-spark-area" d={geom.area} fill={`url(#${gid})`} />}
      <path
        className="ov-spark-line"
        d={geom.line}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
      />
      {/* 沿线流光：只跑一小段高亮，表达“这条线是活的”，不做整条重绘。 */}
      <path
        className="ov-spark-glow"
        d={geom.line}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
      />
      {/* 末端光点：钉在最后一个收盘价上，轻微呼吸。 */}
      <circle className="ov-spark-dot" cx={geom.dot.x} cy={geom.dot.y} r="2.6" fill="currentColor" />
    </svg>
  );
}

/** 跳价闪烁：值真的变了才闪（1s × 2 次，CSS 执行）。
 *  ⚠️ 动画本身全在 styles.css，这里只负责「什么时候挂那个类」——
 *     不接任何计时器去做视觉，reduced-motion 下 CSS 直接关掉，JS 不用管。 */
export function usePctFlash(pct: number): string {
  const prev = useRef(pct);
  const [cls, setCls] = useState('');
  useEffect(() => {
    const before = prev.current;
    if (!Number.isFinite(pct) || !Number.isFinite(before) || pct === before) {
      prev.current = pct;
      return;
    }
    prev.current = pct;
    setCls(pct > before ? 'flash-up' : 'flash-dn');
    const t = window.setTimeout(() => setCls(''), 2100);
    return () => window.clearTimeout(t);
  }, [pct]);
  return cls;
}

/** 单张指数卡。抽成组件是为了让 usePctFlash 这个 hook 有位可放
 *  （在 .map 里不能调 hook）—— 顺带把「进场错拍」的序号也带进来。 */
export function IndexCardView({
  idx,
  bars,
  minute,
  today,
  i
}: {
  idx: IndexQuote;
  bars: KlineBar[];
  /** 【卡101 第2项】当日真实分时（含昨收与所属交易日）；取不到时传 undefined */
  minute?: IndexMinute;
  today: string;
  i: number;
}) {
  const info = indexCardInfo(idx, bars, today);
  const flash = usePctFlash(idx.pct);
  const priceFlash = usePctFlash(idx.price);
  const { int, dec } = splitPrice(idx.price);
  const t = trendClass(idx.pct);
  /* 20 日线：用本地已有的日 K 收盘价算，不再引第二套数据源。
     有 20 根以上才显示，样本不足就不摆一条假线。 */
  const closes = bars.map((b) => b.close).filter((v) => Number.isFinite(v) && v > 0);
  const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
  const maDiff = ma20 && idx.price > 0 ? ((idx.price - ma20) / ma20) * 100 : null;
  /* 【卡101 第2项】迷你曲线接**当日真实分时**（任务卡098 遗留，被挤丢未交付）。
   *
   * 为什么序列首点必须放 `preClose`（不是分时第一分钟）：
   *   这样「线的首 → 末」就是「昨收 → 现价」，方向与当日涨跌**同一符号**，
   *   涨日必然上行、跌日必然下行（探针逐卡断言这一点）。
   *   若直接从开盘第一分钟起画，跳空日会出现「涨 1% 但曲线一路向下」——
   *   形状没错，但人一眼看成「跌」，等于又造了一条假曲线。
   *
   * 分时取不到（接口挂 / 被拦）⇒ 回退 30 日收盘价走势（**也是真实数据**，
   *   本页任何情况下都不合成模板线）；回退时曲线不带分时日期标注。 */
  const minPts = minute ? minute.prices.filter((v) => Number.isFinite(v) && v > 0) : [];
  const useMinute = minPts.length >= 2 && Number.isFinite(minute?.preClose) && (minute?.preClose ?? 0) > 0;
  const sparkValues = useMinute
    ? [minute!.preClose, ...minPts]
    : bars.slice(-SPARK_DAYS).map((b) => b.close);
  /* 分时的交易日与今天不同（休市 / 盘前 / 隔夜）⇒ 标出数据属于哪一天。
     腾讯 minute 的 date 是紧凑写法（`20261019`），必须先归一成 YYYY-MM-DD 再比，
     否则「今天」也会被判成不同日、每张卡都多挂一个日期（2026-10-19 实抓）。 */
  const minDate = ymdOfCompact(minute?.date || '');
  const sparkDate = useMinute && minDate && minDate !== today ? minDate : '';
  /* 【2026-10-20 巡检】卡上「今开 / 最高 / 最低 / 成交」这四项，在盘前与休市日拿到的是
   *  **上一交易日**的收盘数（腾讯报价时间戳 f[30] 会如实带上那一天），
   *  不标日期就等于把昨天的数说成今天的 —— 卡片上明写着"今开"，今天却还没开盘。
   *  判据只有一条：**数据自带的交易日 ≠ 今天**就标注，不自己推算时段（推算又是第二套口径）。 */
  const dataDate = staleDateBadge(idx.date, today);
  /* 设计基线 v1.0 行情总览稿（2026-10-24 高清分段读图）：卡 = 弱色代码在上、名称、
     右上角涨跌徽章、大数字独占一行；原有十项明细（涨跌/今开/最高/最低/振幅/成交/
     量能/5日/20日）收进卡内「明细」折叠 —— 数据一项不删（卡101 日期归属标注、
     095 视窗约定全部保留），只把默认屏收干净。迷你走势保留（首末=昨收→现价，
     方向与涨跌同号的探针判据不变）。 */
  return (
    <div
      className={
        'index-card ov-idx' +
        /* 【最终版 CSS 指令 第三步1】甲方类名 .main-card 挂在主看指数卡（深证成指 399001）上，
           呼吸动画由甲方原话的 .main-card{animation:breathe 4s} 直接命中，不再靠 nth-child 猜。 */
        (idx.code === '399001' ? ' main-card' : '') +
        (flash ? ' ' + flash : '')
      }
      style={{ ['--i' as string]: i }}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width - 0.5;
        const py = (e.clientY - r.top) / r.height - 0.5;
        e.currentTarget.style.setProperty('--ry', (px * 8).toFixed(2) + 'deg');
        e.currentTarget.style.setProperty('--rx', (-py * 6).toFixed(2) + 'deg');
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.setProperty('--rx', '0deg');
        e.currentTarget.style.setProperty('--ry', '0deg');
      }}
    >
      {flash && (
        <span className={'idx-burst ' + flash} aria-hidden="true">
          {Array.from({ length: 8 }, (_, k) => (
            <i key={k} style={{ ['--a' as string]: k * 45 + 'deg' }} />
          ))}
        </span>
      )}
      <div className="index-info">
        <div className="index-head">
          <span className="index-code">{idx.code}</span>
          <span className={'index-chip ' + t + (flash ? ' ' + flash : '')}>{fmtPct(idx.pct)}</span>
        </div>
        <div className="index-name">
          {idx.name}
          {/* 盘前/休市：数字是最近一个交易日的收盘。日期字面按甲方 13:23 指令撤除
              （顶栏 #clock 是唯一可见日期），归属日只留在悬停 title，口径不丢。 */}
          {dataDate && (
            <span className="ov-idx-date" title={'这几个数字所属的交易日：' + dataDate + '（今天还没开盘 / 今日休市）'}>
              收盘
            </span>
          )}
        </div>
        {ma20 != null && maDiff != null && (
          <div className="index-trend" title="20 日线 = 最近 20 个交易日收盘均价；偏离 = 现价相对 20 日线">
            20日线 <b>{ma20.toFixed(2)}</b>
            <span className={trendClass(maDiff)}>
              {maDiff >= 0 ? '高于 ' : '低于 '}
              {Math.abs(maDiff).toFixed(2)}%
            </span>
          </div>
        )}
        <div className="index-numrow">
          <div className={'index-big ' + t + (flash ? ' ' + flash : '') + (priceFlash ? ' ' + priceFlash : '')}>
            {int}
            <em>{dec}</em>
          </div>
          <div className={'index-spark ' + t}>
            {sparkValues.length > 1 ? (
              <IndexSparkSvg values={sparkValues} gid={'ov-sp-' + i} />
            ) : null}
            {/* 休市/盘前：分时是最近交易日的。日期字面撤除，归属日留在悬停 title。 */}
            {sparkDate && (
              <div className="ov-spark-date" title={'分时数据所属交易日：' + sparkDate}>
                分时
              </div>
            )}
          </div>
        </div>
        <details className="index-more">
          <summary>明细</summary>
          <div className="index-detail">
            <span>
              涨跌<b className={t}>{fmtSign(idx.chg)}</b>
            </span>
            <span>
              今开<b className={trendClass(idx.open - idx.prevClose)}>{fmtPrice(idx.open)}</b>
            </span>
            <span>
              最高<b className={trendClass(idx.high - idx.prevClose)}>{fmtPrice(idx.high)}</b>
            </span>
            <span>
              最低<b className={trendClass(idx.low - idx.prevClose)}>{fmtPrice(idx.low)}</b>
            </span>
            {Number.isFinite(idx.amplitude) && (
              <span>
                振幅
                <b className="flat">{idx.amplitude.toFixed(2) + '%'}</b>
                <i className="hint">{ampWord(idx.amplitude)}</i>
              </span>
            )}
            <span>
              成交<b className="flat">{fmtYi(idx.amount)}</b>
            </span>
            {Number.isFinite(info.volRatio) && (
              <span>
                量能
                <b className="flat">{info.volRatio.toFixed(0)}%</b>
                <i className="hint">{volWord(info.volRatio)}</i>
              </span>
            )}
            {Number.isFinite(info.chg5d) && (
              <span>
                5日<b className={trendClass(info.chg5d)}>{fmtPct(info.chg5d)}</b>
                <i className="hint">{chgWord(info.chg5d)}</i>
              </span>
            )}
            {Number.isFinite(info.chg20d) && (
              <span>
                20日<b className={trendClass(info.chg20d)}>{fmtPct(info.chg20d)}</b>
                <i className="hint">{chgWord(info.chg20d)}</i>
              </span>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}

/** 顶部滚动行情条：三大指数 + 涨幅榜前排。
 *  【任务卡091】从本页内部提到全局 fixed 顶栏（App 层渲染，所有页共用一条）——
 *  所以这里 export 出去；组件本身仍只负责画，不取数。
 *  【095】一遍内容 ≤ 可视区 ⇒ 不滚（滚动必然同屏两条同名）。
 *  【卡111 P0-4 终版】**物理上只渲染一份，任何情况都不复制**。
 *   前两版（固定两遍 → 「动画会跑才两遍」）都还在 DOM 里留第二份，
 *   咕叽细查报的就是这个：「行情条整块渲染两遍（指数 3+涨停 13 重复一次）」。
 *   ⇒ 改成 kiosk 式单份滚动：从头滚到尾、停一拍、回卷（Web Animations API 驱动，
 *      速度 ~16px/s，滚到尾停 1 成时长）。同屏物理上不可能出现两条同名；
 *      内容不够宽 / 减少动效 / ≤620px（手机红线：不动）⇒ 完全静止、可手指横滑。 */
