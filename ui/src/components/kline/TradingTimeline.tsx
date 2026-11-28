/**
 * src/components/TradingTimeline.tsx —— 任务卡097/097b 交易时间轴光带
 *
 * 【是什么】行情总览页、大盘三卡之下横贯全宽的一条细线：
 *   开盘光点从最左出发、随时间右移，收盘走到头 —— 让页面有「机器在转」的活证据。
 *   一条**共用**（不做每卡一条），位置由 MarketOverview 决定。
 *
 * 【097b 追加裁决（用户拍板）】
 *   · 下方**一个字都不留**：刻度小字、状态字全删（DOM 不生成，CSS 无死规则），
 *     状态只靠颜色表达：交易中=微红晕+轻呼吸 / 午休=黄晕停走 / 收盘·未开盘=灰灭 /
 *     休市日=整条更暗。走位语义见 `tradingClock.ts`。
 *   · **「显示设置」拆掉**：不再有显隐开关 —— 带子永远在、零配置、零本地存储
 *     （原 `ss_tl_off` 键不再读写；老用户残留的键无害，只是没人读它）。
 *   · **细、暗**：3px 细线、低饱和渐变、6px 小光点、弱光晕慢呼吸 ——
 *     是页面的一条基线，不是车灯；别跟下面的多空温度条抢眼睛。
 *
 * 【只干两件事】读本机时钟 → 问 `tradingClock.ts` 该停哪 → 画。
 *   **零数据依赖**：不取行情、不读交易日历、不碰任何引擎/管线/store；
 *   **零引擎接触**：不写任何 localStorage、不改任何参数。
 *
 * 【为什么 5 秒一跳而不是 1 秒】整条带子覆盖 4 小时，1 秒 ≈ 0.011% —— 画到屏幕上
 *   连一个像素都不到，每秒重渲染纯属白烧。改成 5 秒一跳（约 0.07%）+
 *   CSS `transition: left 5s linear` ⇒ 视觉上是**连续匀速**移动，而 React 每 5 秒才醒一次。
 *   ⚠️ 步长与 transition 时长必须同值，否则会出现「走一下停一下」的顿挫。
 *   `prefers-reduced-motion` 下关掉 transition，改成每 5 秒跳一格（不看动画也读得懂）。
 */
import { useEffect, useState } from 'react';
import { TL_TICKS, tlStateOf, tlTextOf, type TlState } from '../../lib/tradingClock';

/** 心跳间隔；与 CSS 里 .tl-head / .tl-fill 的 transition 时长同值 */
const TL_TICK_MS = 5000;

export function TradingTimeline() {
  /* 初始值直接算（首帧就摆在正确位置，不从 0 爬过去） */
  const [st, setSt] = useState<TlState>(() => tlStateOf(new Date()));

  useEffect(() => {
    const id = window.setInterval(() => setSt(tlStateOf(new Date())), TL_TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  /* 097b：带子下方不要任何文字。这一串只喂给读屏（aria-label），不上屏。 */
  const aria =
    '交易时间轴：' + tlTextOf(st) + '，已走 ' + Math.round(st.progress) + '%（9:30–11:30 / 13:00–15:00）';

  return (
    <div className="tl-wrap" data-phase={st.phase} data-level={st.level}>
      <div className="tl-track" role="img" aria-label={aria}>
        {/* 已走部分：低饱和红→橙细线（未走是更暗的底，见 CSS） */}
        <div className="tl-fill" style={{ width: st.progress + '%' }} />
        {/* 午休缺口：固定画在 49%~51%，永远不被填上（午休没交易，不该算"走过"） */}
        <div className="tl-gap" aria-hidden="true" />
        {/* 光点：位置=进度；小核 + 弱晕 + 轻呼吸（CSS 按 data-phase 切） */}
        <span className="tl-head" style={{ left: st.progress + '%' }} aria-hidden="true" />
        {/* 刻度短线：四节点。**只留短线不留字** —— 短线是光带自身的结构（标出
            午休缺口落在哪），字才是 097b 要拆掉的东西。 */}
        {TL_TICKS.map((t) => (
          <i key={t.key} className="tl-mark" style={{ left: t.p + '%' }} aria-hidden="true" />
        ))}
      </div>
    </div>
  );
}
