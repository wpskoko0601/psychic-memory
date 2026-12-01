/**
 * 侧栏导航图标（2026-10-29 甲方需求：「优化侧栏…图标略小于文字，图文间距保持一致」）。
 *
 * 设计约束（与需求逐条对齐）：
 * - 图标略小于文字：SVG 12px 见方 < 13px 汉字高度（视觉上小一圈，不抢文字）
 * - 图文间距一致：间距由 CSS .nav-ico 的 margin-right: var(--space-2) 统一控制，
 *   本文件不写任何间距
 * - 保留配色：全部 stroke="currentColor" —— 颜色跟随 .nav-item 文字色，
 *   hover / 选中（金线+白字）自动生效，不为图标单写配色
 * - 风格对齐 IndexSpark.tsx：viewBox + width/height + aria-hidden（装饰性图标不进无障碍树）
 * - 纯内联 SVG，零外部依赖（单文件离线构建硬约束，probe-artifact 查外链）
 */
import type { ReactNode } from 'react';
import type { TabKey } from '../../lib/aiContext';

/** 16 视口、12px 渲染、1.5 线宽线性图标 —— 与站内 sparkline 笔触一致 */
const S = {
  viewBox: '0 0 16 16',
  width: 12,
  height: 12,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
} as const;

/** 行情总览：折线趋势（上扬） */
const Overview = () => (
  <svg {...S}>
    <path d="M1.8 12.2 4.6 8l2.9 2.4 2.6-4.9 3.9 4.3" />
  </svg>
);

/** 选股库：漏斗（筛选语义） */
const Library = () => (
  <svg {...S}>
    <path d="M2.2 3.2h11.6l-4.3 4.9v5.1l-3 1.4V8.1L2.2 3.2z" />
  </svg>
);

/** 行业全景：柱状图 */
const Sector = () => (
  <svg {...S}>
    <path d="M2.2 13.4h11.6" />
    <path d="M4.6 13.4V8.6" />
    <path d="M8 13.4V4.4" />
    <path d="M11.4 13.4V10" />
  </svg>
);

/** 自选股：星 */
const Watch = () => (
  <svg {...S}>
    <path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2z" />
  </svg>
);

/** AI 荐股：四角星芒（生成/推荐语义） */
const Recommend = () => (
  <svg {...S}>
    <path d="M8 1.6 9.5 6l4.5 1.5L9.5 9 8 13.4 6.5 9 2 7.5 6.5 6 8 1.6z" />
  </svg>
);

/** 风控：盾 + 对勾 */
const Risk = () => (
  <svg {...S}>
    <path d="M8 1.8 13.4 3.5v4.1c0 3.2-2.3 5.6-5.4 6.6-3.1-1-5.4-3.4-5.4-6.6V3.5L8 1.8z" />
    <path d="M5.7 8.1l1.7 1.7 2.9-3.2" />
  </svg>
);

/** 持仓：清单卡 */
const Position = () => (
  <svg {...S}>
    <path d="M2.4 3.6h11.2v8.8H2.4V3.6z" />
    <path d="M2.4 7.1h11.2" />
    <path d="M6.6 10.4h2.8" />
  </svg>
);

/** 因子台账：打开的书 */
const Ledger = () => (
  <svg {...S}>
    <path d="M8 3.9H4.6A1.7 1.7 0 0 0 3 5.6v7.3" />
    <path d="M8 3.9h2.8A1.7 1.7 0 0 1 12.5 5.6v7.3" />
    <path d="M8 3.9v9" />
  </svg>
);

/** 多窗盯盘：四宫格（多窗口语义） */
const MultiGrid = () => (
  <svg {...S}>
    <rect x="2.2" y="2.2" width="4.6" height="4.6" rx="0.8" />
    <rect x="9.2" y="2.2" width="4.6" height="4.6" rx="0.8" />
    <rect x="2.2" y="9.2" width="4.6" height="4.6" rx="0.8" />
    <rect x="9.2" y="9.2" width="4.6" height="4.6" rx="0.8" />
  </svg>
);

/** 只覆盖在用的 9 个页签；退役键（system/market/screener）不挂图标 */
const ICONS: Partial<Record<TabKey, ReactNode>> = {
  overview: <Overview />,
  library: <Library />,
  sector: <Sector />,
  watch: <Watch />,
  multigrid: <MultiGrid />,
  recommend: <Recommend />,
  risk: <Risk />,
  position: <Position />,
  ledger: <Ledger />,
};

/** 取某个页签的导航图标；没有注册时返回 null（调用方直接条件渲染）。
 *  包一层 .nav-ico：间距/尺寸/对齐由 CSS（shell.css 2.1）统一控制，组件不写样式。 */
export function navIcon(tab: TabKey): ReactNode | null {
  const icon = ICONS[tab];
  return icon ? <span className="nav-ico">{icon}</span> : null;
}
