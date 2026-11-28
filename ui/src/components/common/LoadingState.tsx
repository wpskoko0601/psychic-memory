// 统一加载状态组件（任务11-A 建 · 11-B 扩到全站）—— 全站加载态只认这一个「产地」，各页不再各写一套文案。
//
// 三种状态（调用方只给一个 state，视觉与文案由本组件决定）：
//   loading    ：骨架屏。灰块按**实测的真实布局尺寸**占位，行情到位后原地换成真实内容，
//                不跳版（尺寸来源见下方常量注释）。
//   refreshing ：保留现有数据可见。只在顶部挂一条细进度条 + 一行小字，不清空、不白屏。
//   error      ：整块提示「行情源无响应，点击刷新」+ 刷新按钮（点它回调 onRetry）。
//
// ⚠️ 15 秒自动降级：loading 超过 slowAfterMs（默认 15000）还没换成真实内容 ⇒ 自动改出
//    error 提示。理由是「无限转圈」比「明确失败」更糟 —— 用户分不清是在加载还是已经挂了。
//    ⚠️ 降级只改**本组件的显示**，不动数据层：数据层仍是 loading，行情一回来自动恢复，
//       不需要调用方做任何事（组件内计时器随 state 变化自动清掉）。
//
// ⚠️ 骨架屏形状按页选 `variant`（2026-10-14 任务11-B 加）—— 页面结构不同，一套骨架不能通用，
//    否则「不跳版」就是假的（拿总览的卡片形状去顶全市场的表格 = 行情一到内容整体位移）：
//   overview（默认）：行情总览 —— 指数卡 + 情绪条 + 左右两栏（11-A 实测）
//   table           ：整页一张表 —— 工具栏 + 表头 + N 行（全市场 / 自选股）
//   cards           ：整页若干卡片 —— 荐股 / 风控这类「以面板卡片为主」的页
//   ⚠️ 每套尺寸都写明**测量出处**；改数之前先重测，否则骨架与真实内容错位（跳版）。
//
// 尺寸来源（2026-10-14 实测真实布局，视口 1576px，量法见交付说明）：
//   行情总览：.cards-row/.index-card = 113  ·  .breadth-panel = 41
//            .ov-two-col = 394（左栏 340 / 右栏 384）·  表格窗口 322（表头 31 + 行 32）·  行业行 22 × 12
//   全市场  ：.toolbar = 28  ·  .stock-table thead tr = 33  ·  tbody tr = 34
//            （⚠️ 与总览那张表不同：总览右侧热门榜没有排序按钮，表头 31、行 32；本页有 ⇒ 33 / 34）
import { useEffect, useState, type CSSProperties } from 'react';

export type LoadingStateKind = 'loading' | 'refreshing' | 'error';
/** 骨架屏形状（按页选，见文件头注释） */
export type LoadingSkeleton = 'overview' | 'table' | 'cards';

interface LoadingStateProps {
  state: LoadingStateKind;
  /** loading 态：骨架屏形状，默认 'overview'（行情总览） */
  variant?: LoadingSkeleton;
  /** loading 态：已加载只数 / 总数（首屏拉全市场时给进度，不传则不显示） */
  progress?: { done: number; total: number } | null;
  /** error 态（含 15 秒降级）：点「刷新」时回调 */
  onRetry?: () => void;
  /** error 态正文，默认「行情源无响应，点击刷新」 */
  errorText?: string;
  /** error 态按钮文字，默认「刷新」。
   *  ⚠️ 荐股页必须传「重新获取行情」—— `probe-quote-fail.mjs` C2 就按这个字面量断言按钮存在。 */
  retryText?: string;
  /** refreshing 态正文，默认「正在刷新行情…」 */
  text?: string;
  /** loading 态补充说明（如荐股页「正在加载全市场行情并自动智能荐股…」）。
   *  ⚠️ 这不是装饰：`forward-auto.mjs`（15:35 采集）与 `probe-quote-fail` / `probe-rand-e2e` /
   *     `verify-watch-review-live` 都拿这句当「页面还在加载」的判据 —— 删了会让采集误判。 */
  note?: string;
  /** loading 转 error 的等待上限（毫秒），默认 15000 */
  slowAfterMs?: number;
}

/* 骨架屏实测尺寸（见文件头注释）—— 只此一处，别在别处再写一遍魔法数字 */
/* 行情总览（overview） */
const H_CARD = 113;
const H_BREADTH = 41;
const H_LEFT = 340;
const H_RIGHT = 384;
const H_TABLE = 322;
const H_THEAD = 31;
const H_ROW = 32;
const H_IND_ROW = 22;
const N_IND = 12;
const N_HOT = 10;
/* 整页表格（table）—— 全市场实测 */
const H_TOOLBAR = 28;
const H_THEAD_PAGE = 33;
const H_TROW_PAGE = 34;
const N_TROW = 12;
/* 整页卡片（cards）—— 结构占位：真实内容高度随命中只数变化，骨架只保证"首屏不白屏 + 结构接近" */
const N_CARD = 3;
const H_CARD_PAGE = 118;
const SRC_FULL = 6000; // 首屏进度条分母：全市场约 5000+ 只，沿用旧口径 6000

/* 本组件自己的样式（类名统一 lds- 前缀，避免与 styles.css 撞名）。
 * ⚠️ 选择器一律用 `.lds-根 元素` 形式，不做全局元素选择。 */
const CSS = `
.lds-blk{display:block;background:var(--panel-2);border-radius:4px;animation:lds-pulse 1.8s ease-in-out infinite}
.lds-bar{display:flex;align-items:center;gap:10px;padding:6px 12px;margin:-4px 0 8px;
  background:var(--bg-soft);border:1px solid var(--border);border-radius:6px;
  color:var(--text-dim);font-size:12px}
.lds-bar .track{flex:1;height:3px;border-radius:2px;background:var(--border-light);position:relative;overflow:hidden}
.lds-bar .track i{position:absolute;top:0;bottom:0;left:0;width:35%;border-radius:2px;background:var(--accent);
  animation:lds-slide 1.2s linear infinite}
.lds-prog{position:absolute;top:0;right:0;z-index:20;display:flex;align-items:center;gap:8px;
  padding:3px 10px;border-radius:6px;background:var(--panel-2);border:1px solid var(--border);
  color:var(--text-dim);font-size:11.5px}
.lds-prog .track{width:96px;height:4px;border-radius:2px;background:var(--bg-soft);overflow:hidden}
.lds-prog .track i{display:block;height:100%;border-radius:2px;background:var(--accent)}
.lds-note{margin-top:10px;text-align:center;color:var(--text-dim);font-size:12.5px}
@keyframes lds-pulse{0%,100%{opacity:1}50%{opacity:.62}}
/* lds-slide 从动 left 改为动 transform：left 每帧触发布局/重绘，transform 走合成层（更顺滑）。
 * 位移量对齐旧版：块宽 35% ⇒ translateX(-100%) ≈ 旧 left:-35%，translateX(286%) ≈ 旧 left:100%。 */
@keyframes lds-slide{0%{transform:translateX(-100%)}100%{transform:translateX(286%)}}
/* 行情总览专用：200% 宽流光，1.2s 匀速扫过。
 * ⚠️ 只挂 .lds-ov（overview 骨架的根类），全市场/荐股/风控的骨架维持原来的呼吸脉动 ——
 *    本卡只改行情总览一页，不许把别的页面的加载态一起换掉。 */
.lds-ov .lds-blk{
  background:linear-gradient(100deg, var(--panel-2) 32%, #222d42 48%, var(--panel-2) 64%);
  background-size:200% 100%;
  animation:lds-shimmer 1.2s linear infinite;
}
@keyframes lds-shimmer{from{background-position:200% 0}to{background-position:-100% 0}}
/* 系统「减少动态效果」：骨架不闪、进度条停住（位置仍可见，不丢"在加载"的信息） */
@media (prefers-reduced-motion:reduce){
  .lds-blk,.lds-ov .lds-blk,.lds-bar .track i{animation:none}
}
`;

/** 骨架块：灰条占位 */
function Blk({ h, w, flex, style }: { h?: number; w?: number | string; flex?: number; style?: CSSProperties }) {
  return <i className="lds-blk" style={{ height: h, width: w, flex, ...style }} />;
}

/** 进度角标：绝对定位浮在右上角 —— 不占布局高度，行情到位时不会把它下面的内容顶下去 */
function ProgressBadge({ progress }: { progress?: { done: number; total: number } | null }) {
  if (!progress) return null;
  return (
    <div className="lds-prog">
      已加载 {progress.done.toLocaleString()} 只（实时列表拉取中）
      <span className="track">
        <i style={{ width: Math.min(100, (progress.done / SRC_FULL) * 100) + '%' }} />
      </span>
    </div>
  );
}

/** 骨架屏（行情总览）：结构/尺寸与真实布局一一对应（见文件头实测数字） */
function Skeleton({ progress }: { progress?: { done: number; total: number } | null }) {
  return (
    <div className="lds-ov" style={{ position: 'relative' }}>
      <ProgressBadge progress={progress} />

      {/* 指数卡片：一行三张（与真实页同为 3 张，第 4 格留空） */}
      <div className="cards-row">
        {[0, 1, 2].map((i) => (
          <div
            className="index-card"
            key={i}
            style={{ height: H_CARD, display: 'flex', flexDirection: 'column', gap: 6 }}
          >
            <Blk h={20} w="52%" />
            <Blk h={22} w="78%" />
            <Blk flex={1} />
          </div>
        ))}
      </div>

      {/* 多空温度：压成单行条 */}
      <div
        className="breadth-panel"
        style={{ height: H_BREADTH, display: 'flex', alignItems: 'center', gap: 16, overflow: 'hidden' }}
      >
        <Blk h={15} w={62} />
        <Blk h={15} w={62} />
        <Blk h={15} w={62} />
        <Blk h={6} flex={1} />
        <Blk h={15} w={104} />
      </div>

      {/* 两栏：左行业榜（12 行）+ 右个股榜（表头 + 10 行可视窗口） */}
      <div className="ov-two-col">
        <div
          className="panel ov-left"
          style={{ height: H_LEFT, display: 'flex', flexDirection: 'column', gap: 16, overflow: 'hidden' }}
        >
          <Blk h={14} w={72} />
          <div style={{ display: 'grid', gap: 2 }}>
            {Array.from({ length: N_IND }).map((_, i) => (
              <Blk h={H_IND_ROW} key={i} />
            ))}
          </div>
        </div>
        <div
          className="panel ov-right"
          style={{ height: H_RIGHT, display: 'flex', flexDirection: 'column', gap: 10, overflow: 'hidden' }}
        >
          <Blk h={28} w={132} />
          <div className="table-wrap" style={{ height: H_TABLE, overflow: 'hidden' }}>
            <Blk h={H_THEAD} style={{ borderRadius: 0 }} />
            {Array.from({ length: N_HOT }).map((_, i) => (
              <Blk h={H_ROW} key={i} style={{ borderRadius: 0, marginTop: 2 }} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 骨架屏（整页一张表）：工具栏 + 表头 + N 行，尺寸见文件头「全市场」实测 */
function PageTableSkeleton({ progress }: { progress?: { done: number; total: number } | null }) {
  return (
    <div style={{ position: 'relative' }}>
      <ProgressBadge progress={progress} />
      {/* 工具栏：左侧搜索框 + 若干筛选片 + 右侧计数（用真实 .toolbar 类，间距/换行与真实页一致） */}
      <div className="toolbar" style={{ height: H_TOOLBAR, overflow: 'hidden' }}>
        <Blk h={H_TOOLBAR} w={220} style={{ borderRadius: 6 }} />
        <Blk h={H_TOOLBAR} w={54} style={{ borderRadius: 20 }} />
        <Blk h={H_TOOLBAR} w={54} style={{ borderRadius: 20 }} />
        <Blk h={H_TOOLBAR} w={54} style={{ borderRadius: 20 }} />
        <Blk h={H_TOOLBAR} w={96} style={{ marginLeft: 'auto', borderRadius: 6 }} />
      </div>
      <Blk h={H_THEAD_PAGE} style={{ borderRadius: 0 }} />
      {Array.from({ length: N_TROW }).map((_, i) => (
        <Blk h={H_TROW_PAGE} key={i} style={{ borderRadius: 0, marginTop: 1 }} />
      ))}
    </div>
  );
}

/** 骨架屏（整页卡片）：N 张面板卡（标题条 + 两行正文）—— 荐股 / 风控这类页 */
function PageCardsSkeleton() {
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {Array.from({ length: N_CARD }).map((_, i) => (
        <div
          className="panel"
          key={i}
          style={{ height: H_CARD_PAGE, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}
        >
          <Blk h={16} w={128} />
          <Blk h={12} w="92%" />
          <Blk h={12} w="74%" />
          <Blk flex={1} />
        </div>
      ))}
    </div>
  );
}

export function LoadingState({
  state,
  variant = 'overview',
  progress,
  onRetry,
  errorText,
  retryText,
  text,
  note,
  slowAfterMs = 15000
}: LoadingStateProps) {
  /* loading 超时降级为 error 提示：state 一旦不是 loading（或组件卸载）就清掉计时器 */
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (state !== 'loading') {
      setSlow(false);
      return;
    }
    const t = window.setTimeout(() => setSlow(true), slowAfterMs);
    return () => window.clearTimeout(t);
  }, [state, slowAfterMs]);

  if (state === 'error' || (state === 'loading' && slow)) {
    return (
      <>
        <style>{CSS}</style>
        <div className="empty">
          <div className="big">◌</div>
          <p style={{ margin: '0 0 12px' }}>{errorText || '行情源无响应，点击刷新'}</p>
          {onRetry && (
            <button className="btn btn-sm" type="button" onClick={onRetry}>
              {retryText || '刷新'}
            </button>
          )}
        </div>
      </>
    );
  }

  if (state === 'refreshing') {
    /* 有 progress 时画成**确定进度**（宽度直接给百分比，并停掉来回滑动的动画）——
     * 这样「正在计算技术指标 N/M」这类带百分比的场景换成统一组件后，进度信息不丢。 */
    const pct = progress && progress.total > 0 ? Math.min(100, (progress.done / progress.total) * 100) : null;
    return (
      <>
        <style>{CSS}</style>
        <div className="lds-bar" role="status">
          {text || '正在刷新行情…'}
          <span className="track">
            <i style={pct != null ? { left: 0, width: pct + '%', animation: 'none' } : undefined} />
          </span>
        </div>
      </>
    );
  }

  return (
    <>
      <style>{CSS}</style>
      {variant === 'table' ? (
        <PageTableSkeleton progress={progress} />
      ) : variant === 'cards' ? (
        <PageCardsSkeleton />
      ) : (
        <Skeleton progress={progress} />
      )}
      {note && <div className="lds-note">{note}</div>}
    </>
  );
}
