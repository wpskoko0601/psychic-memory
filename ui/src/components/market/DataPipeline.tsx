/**
 * 数据管道 —— 2026-11-01 重构为「全市场轮动 → 决策核心 → 荐股输出」
 *
 * 布局：顶部一行三列大盘指数 → 左 全市场个股竖向无缝轮动 → 中心 JevTorus 分析核心（菜园原始圆环，样式不动）
 *       → 右 今日荐股 / 昨日荐股 滚动 + 盈亏条。
 *
 * 数据来源（全部是本项目真数，一个都不是抄的）：
 *   useMarket().stocks      —— 全市场实时行情（左栏轮动真源）
 *   useAuthorityPicks      —— 今日权威名单（右栏今日荐股，实时接口 /api/pick/authority）
 *   loadLogs + buildHistoryDays —— 昨日荐股结果（与 YesterdayTrack 同源，不另造口径）
 *   usePositionMonitor→summarize —— 模拟盘今日盈亏 / 累计收益（右栏底条）
 *   中心圆环 items          —— 今日名单前 12 只（扇区 heat 用排名映射）
 *
 * 注意：中心的「流线 + 粒子」是装饰动画，不承载数据；圆环样式沿用菜园原型，仅接数据 + 自适应尺寸。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import JevTorus from '../../lib/jevTorus';
import { IndexSparkSvg } from './IndexSpark';
import { useFrontPicks } from '../../data/pickStore';
import { FlashNum } from '../common/FlashNum';
import { useMarket } from '../../data/store';
import { useApp } from '../../context';
import { usePositionMonitor } from '../portfolio/usePositionMonitor.tsx';
import { summarize } from '../../lib/portfolio';
import { BACKTEST_SCORE } from '../../data/backtestScore';
import { TRIAL_M } from '../../data/trialM';
import type { IndexQuote, KlineBar, StockRow } from '../../types';

const fmt = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : '';

const pctText = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? (v > 0 ? '+' : '') + v.toFixed(2) + '%' : '';

/** 时间戳 → 本地 YYYY-MM-DD（右栏标题上的日期用；不引第三方库） */
const ymd = (ts: number) => {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};

/** 竞价涨幅 → 一句可执行的标注（不预测涨跌，只说「开盘那一刻站在哪、能不能买到」）。
 *  涨停幅度按板块判：创业板/科创板 20%、ST 5%、其余 10%。 */
function auctionTag(pct: number, code: string, name: string): { txt: string; tone: 'up' | 'down' | 'flat' } {
  const gem = /^(300|301|688|689)/.test(code);
  const st = /ST/i.test(name || '');
  const limit = (gem ? 20 : st ? 5 : 10) - 0.15;
  if (pct >= limit) return { txt: '竞价涨停', tone: 'up' };
  if (pct <= -limit) return { txt: '竞价跌停', tone: 'down' };
  const t = (pct > 0 ? '高开 +' : pct < 0 ? '低开 ' : '平开 ') + (pct === 0 ? '' : pct.toFixed(2) + '%');
  return { txt: t, tone: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat' };
}

/** 今日竞价快照里每只票的竞价涨幅（引擎 09:26 落盘的 `<date>-quotes.json`）。
 *  没有这份文件（非交易日 / 引擎没跑 / 已过 10 天）⇒ 空表，界面不标，绝不编。 */
function useAuctionQuotes(): Record<string, number> {
  const [map, setMap] = useState<Record<string, number>>({});
  useEffect(() => {
    let alive = true;
    const today = ymd(Date.now());
    void (async () => {
      try {
        const r = await fetch(`engine/jobs/call-auction/${today}-quotes.json`, { cache: 'no-store' });
        if (!r.ok) return;
        const j = (await r.json()) as { cols?: string[]; rows?: (string | number)[][] };
        const cols = j?.cols;
        if (!Array.isArray(cols) || !Array.isArray(j?.rows)) return;
        const iCode = cols.indexOf('code');
        const iPct = cols.indexOf('pct');
        if (iCode < 0 || iPct < 0) return;
        const m: Record<string, number> = {};
        for (const row of j.rows) {
          const c = String(row[iCode]);
          const v = Number(row[iPct]);
          if (/^\d{6}$/.test(c) && Number.isFinite(v)) m[c] = v;
        }
        if (alive) setMap(m);
      } catch {
        /* 竞价报价不存在 ⇒ 不标（不是故障，别把它报成故障） */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  return map;
}

type Props = {
  quoteCount?: number;
  indices?: IndexQuote[];
  barsByCode?: Record<string, KlineBar[]>;
};

const go = (key: string) => {
  window.dispatchEvent(new CustomEvent('ss:goto-tab', { detail: key }));
};

/** 覆盖整个管道区域的连线层：路径从源卡右缘直接画到圆环边缘，再流向漏斗层。
 *  坐标用 0~1000 横向比例（preserveAspectRatio="none" 适配任意容器宽度），
 *  线终点伸进核心列内部，视觉上「扎进」圆环 —— 不再只停在中间窄列里。
 *  纯装饰，不承载数据。 */
function FlowOverlay() {
  /* 坐标口径（2026-11-02 改）：viewBox 高 **300** 与 .dp-body 实际高度一致 ——
     原来写 100，被 preserveAspectRatio="none" 纵向拉伸 3 倍 ⇒ 1px 描边渲染成 3px 粗、
     圆点被拉成椭圆（这就是「传输线太粗」的真因，不是 stroke-width 写大了）。
     端点也一起收：in 停在 x=340、out 从 x=660 起。为什么是这两个数：
     圆环高度受限（.dp-body 固定 300），半径固定 ≈154px，而 viewBox 宽度会随容器拉伸 ⇒
     换算成百分比大概占 50%±13%~16%。取 50%±16% 能在 1280 / 1440 / 1600 三档都不扎进环里
     （1280 时还剩 4px 间隙）。原来的 428/572 是直接画进环里的。 */
  const inPaths = [
    'M190 30 C270 30 320 120 340 138',
    'M190 90 C280 90 330 138 340 144',
    'M190 150 L340 150',
    'M190 210 C280 210 330 162 340 156',
    'M190 270 C270 270 320 180 340 162',
  ];
  const outPaths = [
    'M660 138 C700 120 780 66 810 75',
    'M660 150 L810 150',
    'M660 162 C700 180 780 234 810 225',
  ];
  return (
    <div className="dp-flow-overlay" aria-hidden="true">
      <svg viewBox="0 0 1000 300" preserveAspectRatio="none">
        {/* 虚线流动用 SMIL（stroke-dashoffset 属性动画），不用 CSS animation：
             实测 CSS `animation: dp-dash` 在本层（preserveAspectRatio=none 的极端非等比拉伸）下
             dashoffset 不推进 —— 看着是"静止的虚线"；SMIL 与下面的粒子同一套机制，实测稳定推进。 */}
        {inPaths.map((d, i) => (
            <path key={'i' + i} className="dp-line dp-line-in" d={d} strokeDasharray="6 7">
            <animate
              attributeName="stroke-dashoffset"
              from="0"
              to="-26"
              dur="0.9s"
              repeatCount="indefinite"
            />
          </path>
        ))}
        {outPaths.map((d, i) => (
            <path key={'o' + i} className="dp-line dp-line-out" d={d} strokeDasharray="6 7">
            <animate
              attributeName="stroke-dashoffset"
              from="0"
              to="-26"
              dur="1.0s"
              repeatCount="indefinite"
            />
          </path>
        ))}
        {inPaths.map((d, i) => (
            <circle key={'pi' + i} className="dp-dot dp-dot-in" r="1.8">
            <animateMotion dur={1.3 + i * 0.22 + 's'} repeatCount="indefinite" path={d} />
          </circle>
        ))}
        {outPaths.map((d, i) => (
            <circle key={'po' + i} className="dp-dot dp-dot-out" r="1.8">
            <animateMotion dur={1.5 + i * 0.25 + 's'} repeatCount="indefinite" path={d} />
          </circle>
        ))}
      </svg>
    </div>
  );
}

/* ════════════ 左栏：全市场个股竖向无缝轮动（样品骨架落地；React 渲染两份副本，测一份高，零冲突） ════════════ */
function LeftTicker({ onPick }: { onPick: (s: StockRow) => void }) {
  const { stocks } = useMarket();
  // 取全市场按当日波动排序的前 200 只（兼顾「全市场轮动」观感与 DOM 体量，避免数千节点卡顿）
  /* 【2026-11-02 甲方：「就几只在重复？」】按 |涨跌| 排序时，并列涨停的 +20% 全扎在队伍头部，
     一开场就是那几只来回晃 ⇒ 观感是"涨幅榜循环"而不是"全市场轮动"。
     修：仍取波动前 200，但做**稳定洗牌**（种子来自票代码集合）——
     会话内 10 秒轮询不抖动（集合不变顺序不变），又不再是排名顺序 ⇒ 每只都会轮到。 */
  /* 左栏顺序一旦定下就**锁死整场会话**，只让价格原地刷新 —— 这才是「滑动」而不是「每 3 秒跳一次序」。
   * 旧 bug：洗牌种子沿"按 |涨幅| 排序后的列表"迭代生成，而 |涨幅| 每 3 秒全变 ⇒ 种子每轮都变 ⇒
   * 整张列表顺序每 3 秒重排 ⇒ 同一滚动位置每 3 秒换成另一只票，观感就是「跳来跳去」。
   * 修：取一次快照（前 200 只），种子只从「代码升序」这种**与实时涨跌无关**的稳定序列派生 ⇒ 顺序恒定；
   * 之后每次只把实时行情按固定顺序 map 回去，价格原地变、顺序不动。 */
  const orderRef = useRef<string[] | null>(null);
  if (orderRef.current === null && stocks.length > 0) {
    const top = [...stocks]
      .sort((a, b) => Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0))
      .slice(0, 200);
    const stableCodes = [...top].sort((a, b) => a.code.localeCompare(b.code)).map((s) => s.code);
    let seed = 7;
    for (const c of stableCodes) seed = (seed * 31 + (Number(c.replace(/\D/g, '')) || 1)) % 2147483647;
    const arr = [...top];
    for (let i = arr.length - 1; i > 0; i--) {
      seed = (seed * 48271) % 2147483647;
      const j = seed % (i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    orderRef.current = arr.map((s) => s.code);
  }
  const rows = useMemo(() => {
    if (!orderRef.current) return [];
    const m = new Map(stocks.map((s) => [s.code, s]));
    const out: StockRow[] = [];
    for (const code of orderRef.current) {
      const s = m.get(code);
      if (s) out.push(s);
    }
    return out;
  }, [stocks]);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const copyRef = useRef<HTMLDivElement | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const key = rows.map((r) => r.code).join(',');
  const yRef = useRef(0);
  const copyHRef = useRef(0);

  // 内容集合变化时只重新测量一份高（无缝轮播的回卷点），绝不重置滚动位置
  useEffect(() => {
    const first = copyRef.current;
    if (first) copyHRef.current = first.offsetHeight;
  }, [key]);

  // 轮播只建一次、常驻运行：scroll 位置存 ref，数据每 3 秒刷新也不归零
  // ⇒ 左栏持续平滑下滑，不再"每轮刷新啪地跳回顶部"（原 bug：把整个代码列表当
  //   useEffect 依赖，前 200 只一变 key 就变 → 效果重跑、y 归零 → 整列跳回顶部）。
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    let alive = true;
    const loop = () => {
      if (!alive) return;
      if (!copyHRef.current) copyHRef.current = copyRef.current?.offsetHeight ?? 0; // 懒测量
      yRef.current -= 1.3; // 滚动速度：原 0.45px/帧≈27px/s 太慢（200 行要 5 分钟才滚一遍），提到 1.3px/帧≈78px/s，明显在动但仍可读
      if (copyHRef.current > 0 && yRef.current <= -copyHRef.current) yRef.current = 0;
      el.style.transform = 'translateY(' + yRef.current + 'px)';
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return () => {
      alive = false;
    };
  }, []);

  const Cell = (s: StockRow) => {
    const up = (s.pct ?? 0) >= 0;
    const col = up ? 'var(--up)' : 'var(--down)';
    const w = Math.min(100, Math.abs(s.pct ?? 0) * 7);
    return (
      <div
        key={s.code}
        className="dp-srow"
        onClick={() => onPickRef.current(s)}
        title={'点击查看 ' + s.name}
      >
        <span className="dp-snm">
          {s.name} <em>{s.code}</em>
        </span>
        <span className="dp-sline2">
          <span className="dp-sbar">
            <i style={{ width: w + '%', background: col }} />
          </span>
          <span className={'dp-spc ' + (up ? 'up' : 'down')}>
            <FlashNum v={s.pct ?? 0} fmt={(n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%'} />
          </span>
        </span>
      </div>
    );
  };

  return (
    <div className="dp-scroll">
      <div className="dp-track" ref={trackRef}>
        <div ref={copyRef}>{rows.map(Cell)}</div>
        <div aria-hidden>{rows.map((s) => <div key={'b' + s.code}>{Cell(s)}</div>)}</div>
      </div>
    </div>
  );
}/* ════════════ 右栏：今日荐股 / 昨日荐股 竖向无缝轮动（样品骨架落地） ════════════ */
function RightPicks() {
  const fp = useFrontPicks();
  const { openStock } = useApp();
  const { stocks } = useMarket();
  const { rows: yestRows, empty: yestEmpty, asOf: yestAsOf } = useYesterdayRows();
  /* 09:26 引擎落盘的逐只竞价涨幅：给今日荐股标「能不能买到 / 高开多少」 */
  const auMap = useAuctionQuotes();

  const liveMap = useMemo(() => {
    const m: Record<string, StockRow> = {};
    for (const s of stocks) m[s.code] = s;
    return m;
  }, [stocks]);

  // 「今日荐股」= 前端现算引擎结果（与荐股页同一份，2026-11-12 统一口径）。
  const todayStr = ymd(Date.now());
  const daily = useMemo(
    () =>
      (fp.results ?? []).slice(0, 12).map((r) => {
        const s = r.stock;
        const live = liveMap[s.code];
        const px = live?.price ?? s.price ?? NaN;
        const pct = live?.pct ?? s.pct ?? NaN;
        return {
          key: s.code,
          name: s.name || live?.name || s.code,
          code: s.code,
          px,
          pct,
          au: auMap[s.code],
          row: live ?? ({ code: s.code, name: s.name || s.code, price: px, pct: pct } as StockRow),
        };
      }),
    [fp.results, liveMap, auMap]
  );

  const yest = useMemo(
    () =>
      yestRows.map((r) => {
        const live = liveMap[r.code];
        const px = live?.price ?? NaN;
        const pct = live?.pct ?? NaN; // 昨日荐股也喂实时今日涨跌幅（与今日荐股同源，不编历史次日）
        return {
          key: r.code,
          name: r.name || live?.name || r.code,
          code: r.code,
          px,
          pct,
          row: live ?? ({ code: r.code, name: r.name || r.code, price: px, pct } as StockRow),
        };
      }),
    [yestRows, liveMap]
  );

  return (
    <div className="dp-rcol">
      <div className="dp-rblk">
        <div className="dp-rt">
          <i className="dp-rdot" />
          今日荐股
          {fp.results && fp.results.length > 0 && (
            <em className="dp-rt-date">前端现算 · {fp.results.length} 只</em>
          )}
        </div>
        <div className="dp-rsc">
          {daily.length === 0 ? (
            <div className="dp-empty">
              今日暂无名单
              {fp.running
                ? '（计算中）'
                : fp.results === null
                ? '（前端引擎尚未运行）'
                : '（本轮无符合条件的候选）'}
            </div>
          ) : (
            <Scroller items={daily} onPick={openStock} />
          )}
        </div>
      </div>
      {/* 昨日荐股：引擎 prev run 必须严格早于今天才算"昨日"；若 prev 就是今天的 run（或 eben 没数据），按空处理 */}
      <div className={'dp-rblk' + (yestEmpty || (yestAsOf != null && yestAsOf.slice(0, 10) >= todayStr) ? ' is-empty' : '')}>
        <div className="dp-rt">
          <i className="dp-rdot" />
          引擎昨日名单
          {yestAsOf && yestAsOf.slice(0, 10) < todayStr && <em className="dp-rt-date">{yestAsOf}</em>}
        </div>
        <div className="dp-rsc">
          {yestEmpty || (yestAsOf != null && yestAsOf.slice(0, 10) >= todayStr) ? (
            <div className="dp-empty">暂无历史荐股记录</div>
          ) : (
            <Scroller items={yest} onPick={openStock} />
          )}
        </div>
      </div>
      <PnlBar />
    </div>
  );
}

/** 竖向无缝轮动（React 渲染双副本，ref 测一份高，零冲突；点击单只走 onPick） */
function Scroller({
  items,
  onPick,
}: {
  items: { key: string; name: string; code: string; px: number; pct: number; au?: number; row: StockRow }[];
  onPick: (s: StockRow) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const copyRef = useRef<HTMLDivElement | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const itemsKey = items.map((i) => i.key).join(',');

  useEffect(() => {
    const el = trackRef.current;
    const first = copyRef.current;
    if (!el || !first) return;
    let y = 0;
    let copyH = 0;
    let alive = true;
    const loop = () => {
      if (!alive) return;
      if (!copyH) copyH = first.offsetHeight; // 懒测量：等布局撑开再取一份高
      y -= 1.3; // 同左栏：原 0.45 太慢，提到 1.3px/帧
      if (copyH > 0 && y <= -copyH) y = 0;
      el.style.transform = 'translateY(' + y + 'px)';
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return () => {
      alive = false;
    };
    // 仅依赖列表内容键；items 引用在每次渲染都重建，按其 key 重排即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsKey]);

  const Cell = (it: { key: string; name: string; code: string; px: number; pct: number; au?: number; row: StockRow }) => {
    const up = it.pct >= 0;
    return (
      <div
        key={it.key}
        className="dp-chip"
        onClick={() => onPickRef.current(it.row)}
        title={'点击查看 ' + it.name}
      >
        <span className="dp-cnm">{it.name}</span>
        <span className="dp-cline2">
          {/* 09:26 竞价那一刻的位移：开盘前就能看出哪只买不进（竞价涨停）、哪只高开太多 */}
          {Number.isFinite(it.au as number) && (() => {
            const t = auctionTag(it.au as number, it.code, it.name);
            return <em className={'dp-ca ' + t.tone}>{t.txt}</em>;
          })()}
          <span className="dp-cpx">{Number.isFinite(it.px) ? <FlashNum v={it.px} fmt={(n) => '¥' + n.toFixed(2)} /> : null}</span>
          <span className={'dp-cpl ' + (up ? 'up' : 'down')}>{Number.isFinite(it.pct) ? <FlashNum v={it.pct} fmt={(n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%'} /> : null}</span>
        </span>
      </div>
    );
  };

  return (
    <div className="dp-track" ref={trackRef}>
      <div ref={copyRef}>{items.map(Cell)}</div>
      <div aria-hidden>{items.map((it) => <div key={'b' + it.key}>{Cell(it)}</div>)}</div>
    </div>
  );
}

/** 引擎昨日名单：**读引擎上一次 run**（`/api/pick/authority/prev`）。
 *  ⚠️ 这是**引擎候选池**，**不是本页荐股记录**——本页真实荐股在「昨日荐股结果」表（读 ss_recommend_logs）。
 *  2026-11-10 甲方实抓：原先叫「昨日荐股」、读引擎名单，等于把候选池错标成荐股 ⇒ 改名为「引擎昨日名单（候选）」。
 *  涨跌幅走实时 liveMap，不编历史次日。 */
function useYesterdayRows() {
  const [rows, setRows] = useState<{ code: string; name: string }[]>([]);
  const [empty, setEmpty] = useState(false);
  const [asOf, setAsOf] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const { loadLogs, saveLogs } = await import('../pick/recLogStore');
      /* ① 先问引擎要「上一交易日的那份名单」——「今日荐股」是引擎的名单，「昨日荐股」也必须是同一个来源，
       *   否则两块并排放却是两套口径（旧版这里读的是浏览器自己的荐股日志，2026-11-02 修正）。
       *   【2026-11-04 修·别退一天】原先这里只问 `/api/pick/authority/prev`（= 上上一次 run）。
       *   但引擎口径改成「选有结论的 run」之后：**盘中今天还没出名单时，
       *   最新那份有结论的名单（asOf = 上一交易日）本身就是「昨日荐股」**；
       *   再往前取一份就退到上上个交易日了（11-04 实测：面板显示 11-02，真实昨日是 11-03）。
       *   ⇒ 规则：**最新那份就是今天 → 昨日取 prev；最新那份早于今天 → 昨日就是它自己。**
       *   （周末/休市同样成立：最新那份即上一交易日。） */
      type AuthRow = { code: string; name?: string | null };
      type AuthOk = { asOf: string; picks: AuthRow[] };
      const readAuth = async (url: string): Promise<AuthOk | null> => {
        try {
          const r = await fetch(url);
          if (!r.ok) return null;
          const j = (await r.json()) as {
            ok?: boolean;
            asOf?: string;
            picks?: AuthRow[];
          };
          if (!j || j.ok !== true || !j.asOf || !Array.isArray(j.picks) || j.picks.length === 0) {
            return null;
          }
          return { asOf: j.asOf, picks: j.picks };
        } catch {
          return null;
        }
      };
      try {
        const todayStr = ymd(Date.now());
        const latest = await readAuth('/api/pick/authority');
        let src = latest;
        if (latest && latest.asOf.slice(0, 10) === todayStr) {
          src = await readAuth('/api/pick/authority/prev');
        }
        if (src) {
          if (!alive) return;
          setAsOf(src.asOf);
          setRows(src.picks.map((p) => ({ code: p.code, name: p.name || p.code })));
          return;
        }
      } catch {
        /* 取不到引擎名单 → 回退本地/云端日志，不编数据 */
      }
      let logs = loadLogs().filter((l) => l.items.length > 0 && l.time < Date.now());
      // 本地无 → 云端回灌（fetchCloudRecLogs 返回的是整条 RecLog 的 payload 数组）
      if (logs.length === 0) {
        try {
          const { fetchCloudRecLogs } = await import('../../lib/cloudSync');
          const cloud = (await fetchCloudRecLogs()) as {
            time: number;
            items: { code: string; name?: string }[];
          }[];
          if (cloud.length) {
            saveLogs(cloud as never, { force: true });
            logs = loadLogs().filter((l) => l.items.length > 0 && l.time < Date.now());
          }
        } catch {
          /* 云端取不到就空着 */
        }
      }
      if (!alive) return;
      if (logs.length === 0) {
        setEmpty(true);
        return;
      }
      const target = logs.reduce((a, b) => (a.time > b.time ? a : b));
      setAsOf(ymd(target.time));
      setRows(
        target.items.map((it: { code: string; name?: string }) => ({
          code: it.code,
          name: it.name ?? it.code,
        }))
      );
    })();
    return () => {
      alive = false;
    };
  }, []);
  return { rows, empty, asOf };
}

/** 盈亏条：今日盈亏 / 累计收益。
 *  ⚠️ 2026-11-02 改正口径：原来「今日盈亏」直接拿 summarize().pnl —— 那是**总浮动盈亏**，
 *  不是当日的；而且「累计收益」用的 pnlPct 又是同一个量的百分比，两张卡其实是同一个数。
 *  现在：今日盈亏 = Σ(现价 − 昨收) × 股数（真当日）；累计收益 = 现市值/成本 − 1（真累计）。
 *  没有持仓时写「无持仓」，不摆一个 +0 让人以为今天没亏。 */
function PnlBar() {
  const { stocks } = useMarket();
  const { positions } = usePositionMonitor();
  const liveMap = useMemo(() => {
    const m: Record<string, StockRow> = {};
    for (const s of stocks) m[s.code] = s;
    return m;
  }, [stocks]);
  const summary = useMemo(
    () => summarize(positions, (c) => liveMap[c]?.price ?? NaN).summary,
    [positions, liveMap]
  );
  const todayPnl = useMemo(() => {
    let sum = 0;
    let hit = 0;
    for (const p of positions) {
      const q = liveMap[p.code];
      if (!q) continue;
      if (!Number.isFinite(q.price) || !Number.isFinite(q.prevClose) || !Number.isFinite(p.shares)) continue;
      sum += (q.price - q.prevClose) * p.shares;
      hit++;
    }
    return hit > 0 ? sum : NaN;
  }, [positions, liveMap]);
  const noPos = positions.length === 0;
  const totalPct = summary.pnlPct;
  const dayTxt = noPos ? '无持仓' : Number.isFinite(todayPnl) ? (todayPnl >= 0 ? '+' : '') + todayPnl.toFixed(0) : '无数据';
  const accTxt = Number.isFinite(totalPct) ? (totalPct >= 0 ? '+' : '') + totalPct.toFixed(2) + '%' : '无数据';
  const dayCls = noPos || !Number.isFinite(todayPnl) ? '' : todayPnl >= 0 ? ' up' : ' down';
  const accCls = !Number.isFinite(totalPct) ? '' : totalPct >= 0 ? ' up' : ' down';
  return (
    <div className="dp-sum">
      <div className="dp-sum-i">
        <span>今日盈亏</span>
        <b className={dayCls.trim()}>{dayTxt}</b>
      </div>
      <div className="dp-sum-i">
        <span>累计收益</span>
        <b className={accCls.trim()}>{accTxt}</b>
      </div>
    </div>
  );
}

export function DataPipeline({ quoteCount, indices, barsByCode }: Props) {
  const { openStock } = useApp();
  const fp = useFrontPicks();
  const picks = fp.results ?? [];

  /* ── 中心圆环：扇区 = 今日名单里的一只票（样式不动，仅接数据 + 自适应尺寸）──
      heat 用「名单排名」映射（越靠前越亮），不用涨幅 —— 名次是真的，涨幅这里拿不到，不编。
      2026-11-12 统一口径：名单改读前端现算引擎（与荐股页同一份）。 */
  const items = useMemo(() => {
    const n = Math.min(12, picks.length);
    return picks.slice(0, n).map((p, i) => ({
      name: p.stock.name || p.stock.code,
      heat: Math.max(0.12, Math.min(0.95, 0.88 - (i / Math.max(1, n)) * 0.66)),
      z: 0.2,
    }));
  }, [picks]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ballRef = useRef<any>(null);
  /* 漏斗口径必须用「引擎候选池」而不是前端行情池：
     名单是引擎在 universeSize(255) 只里选的，写 4105→10 等于把两个不同的池子拼在一起（2026-11-02 修）。 */
  const uni = quoteCount ?? null;
  const sub = picks.length ? (uni ? `${uni} → ${picks.length} 只` : `${picks.length} 只入选`) : '等待名单写入';
  const title = 'CORE';

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const raf = requestAnimationFrame(() => {
      try {
        ballRef.current = (JevTorus as any).mount(c, {
          title,
          sub,
          subColor: '34,211,238',
          /* fit：宽高都吃容器实测值（不再写死 470），画布与容器 1:1，
             形状不被外层 CSS 拉扁；球径按 min(宽,高) 等比 ⇒ 自适应只变大小。 */
          fit: true,
          running: true,
          /* conf 只驱动核心呼吸频率与亮度（见 jevTorus 内部），不是置信度读数；
              有名单时给强一点的氛围，没有就压暗 —— 纯视觉强度。 */
          conf: picks.length ? 0.62 : 0.4,
          dd: 0,
          items,
          tags: [
            { txt: `回测 ${BACKTEST_SCORE.trades} 笔`, col: '34,211,238' },
            { txt: `多重比较 m=${TRIAL_M}`, col: '255,79,160' },
          ],
        });
      } catch (e) {
        console.warn('[数据管道] 圆环挂载失败:', e);
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      try {
        ballRef.current?.destroy?.();
      } catch {
        /* 销毁失败不影响页面 */
      }
      ballRef.current = null;
    };
    // 只在挂载时建一次画布，数据变化走下面 update 通道
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      ballRef.current?.update?.({ items, sub, title, conf: picks.length ? 0.62 : 0.4 });
    } catch {
      /* 热更新失败保持上一帧 */
    }
  }, [items, sub, picks.length]);

  return (
    <section className="dp-wrap" aria-label="数据管道">
      <div className="dp-head">
        <span className="dp-live">
          <i />
          LIVE
        </span>
        {/* 【2026-11-02 甲方：「数据管道有啥意义」】原名是行话，没说清这块是干啥的。
            这一块干的事 = 左栏轮全市场行情 → 中间决策核 → 右栏出名单/盈亏，
            标题直接写这条主线：「行情 → 名单」。 */}
        <span className="dp-title">行情 → 名单</span>
        {/* 右上角曾写「名单日期/等待前端引擎运行/今日名单生成中」等占位——和右栏
            「今日荐股」重复、又说不清是谁的名单（2026-11-02、11-18 甲方两次指出多余）。
            出没出票是荐股页的事，这里不再放任何状态占位，整块撤掉。 */}
      </div>

      {/* 三个大盘指数：原并入数据带的三条车道，这里还原成一行三列，不随替换丢失 */}
      <div className="dp-idx-row">
        {(indices ?? []).slice(0, 3).map((idx) => {
          const bars = barsByCode?.[idx.code] ?? [];
          const closes = bars
            .map((b) => b.close)
            .filter((v) => Number.isFinite(v) && v > 0);
          const ma20 =
            closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
          const diff = ma20 && idx.price > 0 ? ((idx.price - ma20) / ma20) * 100 : null;
          const tone = idx.pct > 0 ? 'up' : idx.pct < 0 ? 'down' : 'flat';
          const status = diff == null ? '' : diff <= -3 ? '弱势' : diff >= 3 ? '强势' : '震荡';
          return (
            <div className={'dp-idx ' + tone} key={idx.code}>
              <div className="dp-idx-id">
                <b>{idx.name}</b>
                <span>{idx.code}</span>
                {status && <em className="dp-idx-status">{status}</em>}
              </div>
              <div className="dp-idx-num">
                <b><FlashNum v={idx.price} fmt={(n) => n.toFixed(2)} /></b>
                <span className={tone}><FlashNum v={idx.pct} fmt={(n) => pctText(n)} /></span>
              </div>
              {ma20 != null && (
                <div className="dp-idx-ma">
                  20日线 {ma20.toFixed(2)}
                  {diff != null && (
                    <em className={tone}>
                      {diff >= 0 ? ' 高于 ' : ' 低于 '}
                      {Math.abs(diff).toFixed(2)}%
                    </em>
                  )}
                </div>
              )}
              <div className="dp-idx-spark" title="近 30 个交易日日K收盘 + 今日实时点位（盘中每 3 秒刷新）">
                {(() => {
                  /* 【2026-11-02 甲方：「曲线是死的？涨跌都那样？」】原来只画近 30 日日K收盘，
                     盘中纹丝不动 —— 今天 +0.55% 曲线照样下坡。现在把今日实时点位（与卡面同一份
                     idx.price，轮询同刷新）接在尾巴上：最后一根日K若已是今日现价就不重复接。 */
                  const tail = closes.slice(-30);
                  const lastClose = tail.length ? tail[tail.length - 1] : NaN;
                  const spark =
                    Number.isFinite(idx.price) && idx.price > 0 && tail.length > 0 &&
                    Math.abs(lastClose - idx.price) > 0.01
                      ? [...tail, idx.price]
                      : tail;
                  return spark.length > 1 ? (
                    <IndexSparkSvg values={spark} gid={'dp-sp-' + idx.code} />
                  ) : null;
                })()}
              </div>
            </div>
          );
        })}
      </div>

      <div className="dp-body">
        <FlowOverlay />

        {/* 左：全市场个股竖向无缝轮动（点击联动 openStock） */}
        <div className="dp-col dp-col-in">
          <LeftTicker onPick={(s) => openStock(s)} />
        </div>

        {/* 中：JevTorus 决策核心（样式不动，仅接数据 + 自适应尺寸） */}
        <div className="dp-core">
          <canvas ref={canvasRef} />
        </div>

        {/* 右：今日荐股 / 昨日荐股 滚动 + 盈亏条（点击联动 openStock） */}
        <div className="dp-col dp-col-out">
          <RightPicks />
        </div>
      </div>
    </section>
  );
}
