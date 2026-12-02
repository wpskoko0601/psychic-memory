// 顶部栏：品牌、数据模式标识、行情时间、刷新
/* 【卡111 P1-8】「账号」按钮撤掉 —— 云同步已整体退役（登录/自选云备份都不做了），
 *   留一个点了没用的入口只会让人以为「没登上去」。自选股已改回 localStorage。 */
import { useRef, useState } from 'react';
import { useMarket } from '../../data/store';
import { quoteMode } from '../../data/api';
import { MarketStatusPanel } from '../market/MarketStatusPanel';
import { AlertBell, AlertCenter } from '../system/AlertCenter';
import { fmtDateTime, fmtMdHm } from '../../utils/format';

/* 【任务卡095 视觉层】2026-10-27 撤掉顶栏「新版视觉·开 / 关」开关。
 *   那个按钮原本是「新版视觉出问题一键退回旧版」的避险口，日常没人点，只占顶栏一个位。
 *   撤掉后 data-rf095 恒存在，refine095.css / pro.css 的规则恒生效；
 *   真要退回旧版视觉，走版本机制（node scripts/rollback.mjs --list），不在页面留开关。 */
export function applyRefine095(): void {
  document.documentElement.setAttribute('data-rf095', '');
}

export function Header() {
  const market = useMarket();
  const [statusOpen, setStatusOpen] = useState(false);
  const [alertOpen, setAlertOpen] = useState(false);
  const alertBellRef = useRef<HTMLButtonElement>(null);

  /*⚠️ 2026-10-10删除了「每秒跳一次的时钟」及其 `now` state
     —— 用户反馈「实时行情后面为啥要显示两个时间」。
     ⇒ 那个时钟与旁边的「数据 HH:MM」在同一屏、几乎总是同一个数字
        （行情 10 秒刷一次、时钟 1 秒刷一次）⇒ 纯冗余，且分散注意力。
     ⇒ 完整年月日见页脚。 */

  return (
    <header className="app-header">
      <div className="brand">
        <div className="brand-logo">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <path
              d="M3 16l4.5-5.5 3.2 3L17 6.5l4 4"
              style={{ stroke: 'var(--c-up)' }}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M3 21h18" stroke="#3b82f6" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </div>
        <div>
          {/* 【任务卡095】副标题「行情看盘 · 智能选股终端」整行删除 ——
              24px 图标配 14px 单行站名，品牌名不再顶天，与导航行同级。
              【2026-10-28 · F6】`<h1>` 降级为 `<div class="brand-name">`：
              品牌名是全站常量，不是"本页标题"。它占着 h1 的后果是 8 个路由在
              读屏器大纲里都叫"合纵量化"，用户没法靠标题跳转判断自己在哪一页。
              页面标题改由 App 壳里那个 `.v2-sr` 的 h1 承担（随 tab 变化）。 */}
          <div className="brand-name">合纵量化</div>
        </div>
      </div>
      <div className="header-right">
        {/* 徽章可点：说清楚现在是实时还是失败、哪条线挂了、怎么重试。
            手机没有 hover，失败原因放在 title 里等于没告诉用户（2026-10-08 用户的抱怨）。
            ⚠️ 2026-10-10：原末档文案是「演示数据 · 正在重试」，演示模式已整体删除
               ⇒ 改成「实时行情中断 · 正在重试」，明确告知没有模拟数据在显示。 */}
        <button
          className={'mode-badge ' + market.mode}
          type="button"
          onClick={() => setStatusOpen(true)}
          title="点开看行情线路状态"
        >
          {market.status === 'loading'
            ? '加载中…'
            : market.mode === 'live'
              ? '实时行情'
              : '实时行情中断 · 正在重试'}
        </button>
        {market.error && (
          <div className="mode-error" title={market.error}>
            !
          </div>
        )}
        {/* 【2026-10-26 巡检 #37】行情线路降级标（常驻，不用点开面板才看得到）。
            以前中转挂掉、回退直连时，顶栏照样写「实时行情」—— 数据是拿到了，但换了条腿，
            而页面上和"一切正常"长得一模一样。这里把"实际走哪条腿"说出来：
              relay 不给标（正常，不占地方）；
              fallback = 中转失败已回退直连（黄标 + 原因）；
              direct  = 本地 file:// 打开，本来就没有中转（灰标，不是故障）。
            只报事实、不猜后果 —— 判断留给用户，界面只负责不撒谎。 */}
        {(() => {
          const q = quoteMode();
          if (q.route === 'fallback') {
            return (
              <span
                className="quote-route-badge warn"
                title={'行情走的是浏览器直连（降级）：' + (q.reason || '本站中转不可用')}
              >
                行情源 · 直连（降级）
              </span>
            );
          }
          if (q.route === 'direct') {
            return (
              <span className="quote-route-badge" title="本地 file:// 打开，没有同源后端可用（不是故障）">
                行情源 · 本地直连
              </span>
            );
          }
          return null;
        })()}
        {market.updatedAt && (
          <div className="data-stamp" title={'行情最后刷新：' + fmtDateTime(market.updatedAt)}>
            {/* ⚠️ 2026-10-10 用户两次要求：
               ① 「实时行情后面为啥要显示两个时间」
                  ⇒ 原本这里有「数据 HH:MM」+ 右边一个每秒跳的时钟，
                    两个数字在同一屏、几乎总是相同 ⇒ 已删掉时钟，只留行情时间。
               ② 「在页面底端加上年月日」
                  ⇒ 桌面端（>620px）显示**完整**年月日。
                    行情 10 秒刷一次，日期部分不跳、无闪烁，成本可忽略。
               ⚠️ 用**行情的时间**（updatedAt）而不是「此刻」——
                  要回答的是「这份数据是哪天的」，不是「现在几点」。
               ⚠️ 2026-10-16 任务卡：390px 视口下顶栏拥挤，手机端（≤620px）
                  改显短格式 `10-16 08:26`（fmtMdHm）；两种格式同时渲染、
                  由 CSS 断点切换可见性，桌面端显示不受影响。 */}
            {/* 【卡098】「数据」两字包一层：手机上顶栏要压到一行，这个标签性前缀
                省不出信息（右边紧跟的就是时间），窄屏隐掉；桌面端照旧显示。 */}
            <span className="stamp-lbl">数据 </span>
            <span className="stamp-full">{fmtDateTime(market.updatedAt)}</span>
            <span className="stamp-short">{fmtMdHm(market.updatedAt)}</span>
          </div>
        )}
        {/* 条件警报铃铛（2026-12-01）：AlertProvider 挂在 MarketProvider 内、AppProvider 外 */}
        <AlertBell bellRef={alertBellRef} expanded={alertOpen} onOpen={() => setAlertOpen((v) => !v)} />
        <button
          className="btn btn-sm"
          onClick={() => market.refresh(true)}
          disabled={market.status === 'loading'}
        >
          {market.status === 'loading' ? '刷新中…' : '刷新行情'}
        </button>
      </div>
      {statusOpen && <MarketStatusPanel onClose={() => setStatusOpen(false)} />}
      {alertOpen && <AlertCenter onClose={() => setAlertOpen(false)} triggerRef={alertBellRef} />}
    </header>
  );
}
