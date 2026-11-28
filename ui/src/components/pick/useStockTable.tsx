/* 全市场行情表运行逻辑 hook —— 自 StockTable 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为：状态、效应、量高/滚动/钉列/renderCell/exportCsv 逐字保留。 */
import { cloneElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FlashNum } from '../common/FlashNum';
import { useMarket } from '../../data/store';
import { useApp } from '../../context';
import { ymdLocal } from '../../utils/format';
import { fmtBig, fmtHands, fmtPct, fmtPrice, fmtSign, trendClass } from '../../utils/format';
import type { StockRow } from '../../types';
import { matchKeyword } from '../../lib/searchMatch';
import { plainIndustry } from '../../utils/format';
import { loadMarketExtra, fmtInflow, inflowClass, type ExtraCell, type MarketExtra } from '../../lib/marketExtra';
import {
  COLS, COLS_BY_KEY, DEFAULT_KEYS, PIN_KEYS, FULL_MIN_W, PAGE_SIZE, ROLL_DEFAULT_ROW_H,
  LS_COLS, LS_PIN, readColsPref, readPinPref,
  rollMsFor, FILTERS, matchFilter, sortValOf,
  type ColDef, type ColKey, type SortKey, type MarketFilter
} from './stockTableConfig';

export function useStockTable() {
  const market = useMarket();
  const { openStock, watchlist } = useApp();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<MarketFilter>('all');
  /* 【刀3】默认排序 = 涨跌幅（交易员先看谁强，不是谁大）。
     旧版默认 amount：开盘按成交额排，排在最前的是权重股，不是强票。 */
  const [sortKey, setSortKey] = useState<SortKey>('pct');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);

  /* ---------- 显隐 / 钉列（UI 偏好，只记 localStorage；数据真源在引擎快照，两者分层） ---------- */
  const [colKeys, setColKeys] = useState<ColKey[]>(() => readColsPref() || DEFAULT_KEYS);
  const [pinOn, setPinOn] = useState<boolean>(() => readPinPref());
  const [colMenu, setColMenu] = useState(false);
  const [extra, setExtra] = useState<MarketExtra | null>(null);

  useEffect(() => {
    let alive = true;
    loadMarketExtra().then((v) => {
      if (alive) setExtra(v);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(LS_COLS, JSON.stringify(colKeys));
    } catch { /* 隐私模式写不了就写不了，不影响本页 */ }
  }, [colKeys]);
  useEffect(() => {
    try {
      localStorage.setItem(LS_PIN, pinOn ? '1' : '0');
    } catch { /* 同上 */ }
  }, [pinOn]);

  /* 【卡111 P1-6】引擎快照没到位时，三个「决策列」**整列收起**（连表头都不摆）。
   *   旧版照样摆列头、每行打「—」，顶上还挂一句「决策字段未取到」——
   *   一屏三列空壳，用户读到的全是噪音。口径：**没数据不占位**。
   *   量比来自实时行情（腾讯 qt f49），不依赖快照，始终保留。 */
  const SNAPSHOT_COLS = useMemo<ColKey[]>(() => ['inflow', 'valuation', 'chg60d'], []);
  const availCols = useMemo(
    () => (extra ? COLS : COLS.filter((c) => !SNAPSHOT_COLS.includes(c.key))),
    [extra, SNAPSHOT_COLS]
  );
  const defaultKeys = useMemo(
    () => (extra ? DEFAULT_KEYS : DEFAULT_KEYS.filter((k) => !SNAPSHOT_COLS.includes(k))),
    [extra, SNAPSHOT_COLS]
  );

  /* 可见列。
     ⚠️ **顺序不能一律用 COLS 的次序**：默认档是「交易员 9 列」，决策列要挨着名字排
        （涨跌幅 → 量比 → 主力 → 估值 → 60日），钉列才有连续前缀可钉；
        若按 COLS 原始次序过滤，现价会插在涨跌幅前面、量比被挤到成交额后面，钉列只剩代码+名称。
     ⇒ 默认档按 DEFAULT_KEYS 顺序；全列档/自定义档按 COLS 顺序（那是「全字段」的自然次序）。 */
  const isDefaultSet = colKeys.length === DEFAULT_KEYS.length && DEFAULT_KEYS.every((k) => colKeys.includes(k));
  const visibleCols = useMemo(() => {
    if (isDefaultSet) {
      return defaultKeys.map((k) => COLS_BY_KEY.get(k)).filter((c): c is ColDef => !!c);
    }
    /* 自定义档里若勾了快照列、但快照没到位 ⇒ 直接不渲染（不是渲染成「—」） */
    return availCols.filter((c) => colKeys.includes(c.key));
  }, [colKeys, isDefaultSet, availCols, defaultKeys]);

  /* 钉列：只取「可见列里从第 1 列开始的连续段」，且每列都在 PIN_KEYS 里。
     ⚠️ sticky 只能钉前缀：钉一个中间列，滚动时它左边会压住别的列，比不钉更乱。 */
  const pinned = useMemo(() => {
    if (!pinOn) return [] as ColDef[];
    const out: ColDef[] = [];
    for (const c of visibleCols) {
      if (!PIN_KEYS.has(c.key)) break;
      out.push(c);
    }
    return out;
  }, [visibleCols, pinOn]);

  const isFull = colKeys.length === availCols.length && availCols.every((c) => colKeys.includes(c.key));

  const filtered = useMemo(() => {
    // ⚠️ 名称匹配走 matchKeyword 唯一真源（先去空格再比）：简称带空格的票（如 000858「五 粮 液」）
    // 用裸 includes 会让用户输「五粮液」搜不到自己的票 —— 那是把数据格式变成功能故障。
    const kw = search.trim();
    const arr = market.stocks.filter((s) => {
      if (!matchFilter(s, filter)) return false;
      if (!matchKeyword(s, kw)) return false;
      return true;
    });
    const key = sortKey;
    const rows = extra?.rows;
    arr.sort((a, b) => {
      const va = sortValOf(a, key, rows?.get(a.code));
      const vb = sortValOf(b, key, rows?.get(b.code));
      if (key === 'code') {
        const r = String(va) < String(vb) ? -1 : String(va) > String(vb) ? 1 : 0;
        return sortDir === 'asc' ? r : -r;
      }
      const na = Number.isFinite(va as number) ? (va as number) : null;
      const nb = Number.isFinite(vb as number) ? (vb as number) : null;
      /* ⚠️ 缺数（「—」）**无论升降序都排最后**：把「没数据」当成最小值，
         升序时一屏全是「—」的行排在最前，等于用空值伪造出「最便宜/最抗跌」。 */
      if (na === null && nb === null) return 0;
      if (na === null) return 1;
      if (nb === null) return -1;
      return sortDir === 'asc' ? na - nb : nb - na;
    });
    return arr;
  }, [market.stocks, search, filter, sortKey, sortDir, extra]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageSafe = Math.min(page, totalPages);
  const rows = filtered.slice((pageSafe - 1) * PAGE_SIZE, pageSafe * PAGE_SIZE);

  /* ---------- 自动滚动的实现 ----------
   *
   * ⚠️⚠️ **不复制热门榜的「渲染两遍」**：本表每行可点开个股、行尾有自选星标
   *   ⇒ 重复行会被用户当成 bug（点同一个代码出现两次）。
   *   ⇒ 单份渲染 + 到尾后 `scrollTop归零`，视觉上仍是连续滚动。
   *
   * ⚠️ 池子就是整页（`rows`），不再二次截断 ——
   *   首版写了 `slice(0, ROLL_POOL=60)`，而 `rows` 只有 50 条 ⇒ 那个 60 是无效数。
   */
  const rollRef = useRef<HTMLDivElement>(null);
  /* ⚠️⚠️ **初值不能是 0** —— 首帧 `maxHeight` 若算成 0，表格会瞬间塌成零高度。
   * `MarketOverview.tsx` 的热门榜用的是 `useState(28)`，照它来。
   * 实测值随后由 `useLayoutEffect` 覆盖（桌面/手机 padding 不同，写死只是占位）。 */
  const [rowH, setRowH] = useState(ROLL_DEFAULT_ROW_H);
  /* 容器上下边框宽度：可见高度必须正好是「行高 × 行数 + 边框」，
   * 否则每滚一次都露出半行边框（热门榜踩过这个，`MarketOverview.tsx` 有同款处理）。 */
  const borderYRef = useRef(2);
  /* ⚠️⚠️ **「一版排满」= 用视口算行数，不写死行数**（2026-10-11 见文件顶部三毛病说明）
   *
   * ⚠️ **行数（viewK）与行高（rowH）都不进 state、都由 ref 持有 —— 这是毛病的根治点**：
   *   旧写法用 state ⇒ `setViewRows` 触发重渲染 ⇒ 重渲染后 `rect.top` 已变
   *   ⇒ 量出来的值立刻过期，而 effect 依赖里没有任何一项会变 ⇒ **永远停在错值上**。
   *   ⇒ 现在：量 → 算 → 直接写 `el.style.maxHeight`，全程同一个 effect 内完成，
   *     **不需要重渲染**（行数只影响 CSS 高度，不影响渲染哪些行）。
   */
  const viewKRef = useRef(0);                      // 一屏能放的整行数（0 = 还没量出来）
  const pagerRef = useRef<HTMLDivElement>(null);   // 分页栏：要留在可视区内，量它的真实高度
  const rowHRef = useRef(ROLL_DEFAULT_ROW_H);
  const [paused, setPaused] = useState(false);     // 悬停 / 按住时暂停
  /* 2026-10-27 P0：**全端默认不自动滚**。表格首先是给人读的；
   *   用户正在看某一行，几秒后被自动滚走是干扰，不是动感。
   *   分页栏保留「自动滚动」按钮，想跑马灯的用户可手动开；`userOff` 仍是唯一开关 state。 */
  const [userOff, setUserOff] = useState(true);   // true = 默认关；用户点按钮才滚

  /* 是否值得滚：池子必须比**一屏**长，否则「滚」没有意义
   * ⚠️ 同时排除「用户正在搜索」的情形 —— 搜索时滚动会让人找不到目标。 */
  const rollRows = rows;
  /* 2026-10-27 P0：默认不滚（全端一致）。
   *   表格首先是给人读的；用户正在看某一行，几秒后被自动滚走是干扰。
   *   分页栏保留「自动滚动」按钮，想跑马灯的用户可手动开；`userOff` 仍是唯一开关 state。
   *   首页热门榜是展示型小表，不受这里影响。 */
  const [canRollNow, setCanRollNow] = useState(false);
  const rolling = canRollNow && !userOff;
  /* ⚠️ `viewKRef.current` 是 ref、改它不会触发渲染 ⇒ 「是否滚」必须另存 state 供 UI 用。
   *   这个 state 由 `measure()` 里同步（measure 跑在 useLayoutEffect 里，同帧生效）。 */
  const [measured, setMeasured] = useState(false);

  /* 间隔按池子大小算（见文件顶部毛病③）：50 行 ⇒ 2000ms，一圈约 100 秒。 */
  const rollMs = rollMsFor(rollRows.length);

  /** 量行高 → 算整行数 → 直接写 maxHeight。
   *
   *  ⚠️⚠️ **不许用 `getBoundingClientRect().top` 当「容器上沿」**（2026-10-11 实测踩到）：
   *   ① 本表的 tab 是 `display:none` 挂载的（App 用 display 切 tab，不卸载）
   *      ⇒ 隐藏时 `rect.top` 读出来是 **0**（在视口外/无盒），`room` 会算成整个视口高
   *      ⇒ `maxHeight` 被写成一个**远超可用空间**的值，表格把分页栏顶出视口（探针 T3 实抓：
   *        `pagerBottom=1082 > winH=908`）。
   *   ② 即便已可见，`rect.top` 也会随**内容高度变化**漂移（页面变长/变短、滚动位置）
   *      ⇒ 同一个元素量两次得到不同的「上沿」，不可复现。
   *   ⇒ **改用文档坐标**：从元素往上累加 `offsetTop`，得到它在文档里的固定上沿；
   *     再减掉 **sticky 顶栏高度**（顶栏 `position: sticky; top: 0`，会盖在内容上）。
   *     文档坐标不随内容高度变化、不受隐藏影响（隐藏时整条链的 offsetTop 依旧有效）。
   */
  const topInDoc = (el: HTMLElement): number => {
    let y = 0;
    let n: HTMLElement | null = el;
    while (n) {
      y += n.offsetTop;
      n = n.offsetParent as HTMLElement | null;
    }
    return y;
  };

  const measure = () => {
    const el = rollRef.current;
    if (!el) return;
    const cs = window.getComputedStyle(el);

    /* ⓪ **没布局就不测**（tab 隐藏中 / 元素还没插进文档）：
     *   此时任何几何读数都不可信，硬测会把错值写进 style。
     *   ⚠️ 判据用 `offsetParent === null` —— 这是浏览器给「元素不在渲染树里」的
     *     确定性信号，比读宽高更可靠（隐藏时 `rect.top` 会读出 0 这种假值）。
     *   ⚠️ **清掉旧限高再 return**：否则上一次（可见时）写的 maxHeight 会残留，
     *     等下次可见时表格已被压扁、而没量过的状态看起来像"限高生效了"。 */
    if (el.offsetParent === null) {
      el.style.maxHeight = '';
      el.style.overflowY = '';
      viewKRef.current = 0;
      setMeasured(false);
      setCanRollNow(false);
      return;
    }

    /* ① 实测行高：优先量真 `<tr>`；量不到时**保留上一次的实测值**（而不是退回占位值）
     *    ⇒ 数据还在加载 / 刚切页还没渲染时，不会把行高打回占位值。 */
    const tr = el.querySelector('tbody tr');
    const h = tr instanceof HTMLElement ? tr.offsetHeight : 0;
    if (h > 0) rowHRef.current = h;
    const useH = rowHRef.current;

    /* ② 容器边框（`.table-wrap` 是 `border: 1px solid` ⇒ 上下共 2px）。
     *    `box-sizing: border-box` 下 maxHeight 含边框，不补回来视口就比整数倍行高少 2px。 */
    const b = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    if (Number.isFinite(b)) borderYRef.current = b;

    /* ③ **可用高度 = 视口高 − 容器上沿在视口里的位置 − 分页栏高**
     *
     *    ⚠️⚠️ **上沿用「文档坐标 − 已滚动距离」算，不用 `rect.top`，也不要手动减顶栏**：
     *      · `rect.top` 会随**内容高度变化**漂移（页面变长变短、滚动位置），同一元素
     *        量两次得到不同的上沿，不可复现 —— 这正是老版量错、表格顶穿分页栏的原因。
     *      · 文档坐标（`offsetTop` 链）**不随内容高度变化**，是稳定量。
     *      · ⚠️ **不要减 `.app-header` 的高度**：它是 `position: sticky; top: 0`，
     *        在 `scrollY = 0` 时它**本来就在文档流顶端**，高度已经被 `offsetTop` 链算进去了；
     *        再减一次就等于凭空多了 58px 可用空间（我们真踩过这个额外多出 58px 的错）。
     *        sticky 只在**滚动之后**才"浮"起来，那时 `scrollY` 已经把这段抵消了。
     */
    const topInViewport = topInDoc(el) - window.scrollY;
    const pagerH = pagerRef.current?.offsetHeight ?? 0;
    const room = window.innerHeight - topInViewport - pagerH;

    /* ④ 放不下就整段跳过（切到空列表 / 极端窄屏时），并清掉旧限高 */
    if (room < useH + borderYRef.current) {
      viewKRef.current = 0;
      el.style.maxHeight = '';
      el.style.overflowY = '';
      setMeasured(false);
      setCanRollNow(false);
      return;
    }

    /* ⑤ **二分求最大整数行数 k**：使「表头 + 行高 × k + 边框」既不超过 room 又不浪费一整行。
     *    ⚠️ 为什么不用「room ÷ 行高」直接除：`rowH` 与真实渲染高度之间可能有亚像素误差
     *      （行高 34.4px 时 `offsetHeight` 报 34），直接除再取整**偶发少算 1 行**，
     *      表格就会比预期矮一条。二分是**实测**，结论与渲染结果严格一致。
     *    ⚠️ 二分里**只改 maxHeight 这一条**：单条属性切换的重排代价远小于每轮重读几何
     *      （后者强制同步布局）。最多 ~12 轮，可忽略。 */
    const headH = el.querySelector('thead')?.offsetHeight ?? 0;
    let lo = 1;
    let hi = Math.max(1, Math.floor((room - headH - borderYRef.current) / useH) + 2);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const need = headH + useH * mid + borderYRef.current;
      el.style.maxHeight = need + 'px';
      /* 判据：写完这一条后，表格整高（≤ 容器高，容器高 = min(need, 内容高)）不超过 room */
      const tableH = el.querySelector('table')?.offsetHeight ?? 0;
      if (Math.min(need, tableH + borderYRef.current) <= room + 0.5) lo = mid;
      else hi = mid - 1;
    }
    const k = Math.max(1, lo);
    el.style.maxHeight = headH + useH * k + borderYRef.current + 'px';
    el.style.overflowY = 'auto';
    viewKRef.current = k;
    /* 行高变化 ⇒ 重挂滚动 interval（依赖是 `rowH`）；同值时不 set，避免多余渲染 */
    setRowH((prev) => (prev === useH ? prev : useH));
    setMeasured(true);
    /* ⚠️ 「是否滚」= 有东西可滚：**实测** `scrollHeight > clientHeight`。
     *   不用「池子行数 > 一屏行数」推算 —— 推算在表头占高 / 取整边界上会误判
     *   （判定说能滚、实际滚不动 = 用户说的「滚不了一行」）。 */
    setCanRollNow(el.scrollHeight > el.clientHeight + 1);
  };

  /* ⚠️⚠️ **测量 + 限高，全在一个 useLayoutEffect 里，不切分给 state**（见文件顶部毛病①②）
   *   依赖：切页 / 排序 / 筛选 / 数据量变化（行高可能变）。 */
  useLayoutEffect(() => {
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageSafe, sortKey, sortDir, filter, market.stocks.length, rowH]);

  /* ⚠️⚠️⚠️ **本表的 tab 是 `display:none` 挂载的 ⇒ 必须有「变可见后自动重测」这条路径。**
   *
   *   完整因果链（2026-10-11 实测，逐条都是真的）：
   *   ① App 用 `<div style={{display: tab === 'market' ? undefined : 'none'}}>` 包着本组件
   *      ⇒ 本组件在**隐藏状态下**就完成 mount，`measure()` 因元素不在渲染树里
   *      （`offsetParent === null`）而直接 return ⇒ 表格无限高。
   *   ② 用户点开本 tab 后，**没有任何 React 依赖会变**（`pageSafe`/`sortKey`/`filter`/
   *      `market.stocks.length` 都没动）⇒ `useLayoutEffect` 不会重跑 ⇒ 表格一直无限高
   *      ⇒ 分页栏被顶出视口（探针实测 `pagerBottom=1918 > winH=908`）。
   *   ③ ⚠️ **`ResizeObserver` 也解决不了**（实测证否）：RO 对 `display:none` 子树内的元素
   *      **注册即静默**，元素后来变可见时它**不补发回调** —— 实测 RO 回调次数 = 0。
   *   ④ ⚠️ **`requestAnimationFrame` 也不行**（实测证否）：在无头/后台页里 rAF 被节流到
   *      **完全不触发**（实测哨兵一个 tick 都没跑）。用 rAF 当可见性哨兵等于
   *      把关键路径挂在"浏览器愿意画帧"上，不可靠。
   *   ⑤ ⚠️⚠️ **`useEffect(…, [])` 也不能只在 mount 时取一次 `rollRef.current`**：
   *      行情还在加载时本组件 return 的是**加载占位**（没有 `.table-wrap`），
   *      `rollRef.current` 那一刻是 **null** ⇒ `if (!el) return` 直接退出
   *      ⇒ 哨兵**根本没装上去**（实测：measure 只被调用过 2 次、之后一次都没有）。
   *
   *   ⇒ 修法（两段都要做到）：
   *     · 哨兵轮询用 **`setTimeout`**（在无头/后台页里照常触发，这是它能被信任的原因），
   *       每 200ms 只看一眼 `offsetParent`；一旦「有盒了」就 `measure()`、**立即停表**。
   *     · 哨兵**不挂在 `[]` 上**，而是挂在一个「元素已就位」的信号上：用
   *       `useState` 记「ref 已就位」，在 `useLayoutEffect` 里发现 `rollRef.current`
   *       非空就置位 ⇒ 哨兵这时才启动，不存在"启动时 ref 是 null"的窗口。
   *
   *   ⚠️ 为什么不把 `tab` 当 prop 传进来：那会让本组件与 App 的 tab 实现耦合，
   *     将来 tab 改成条件渲染 / 加过渡动画，这条又得改。哨兵只依赖「元素有没有盒」，
   *     与切换机制无关。 */
  const [elReady, setElReady] = useState(false);
  useLayoutEffect(() => {
    if (rollRef.current && !elReady) setElReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  useEffect(() => {
    if (!elReady) return;
    const el = rollRef.current;
    if (!el) return;
    let stopped = false;
    let tries = 0;
    const MAX_TRIES = 300;   // ≈60 秒：用户一直不点开本 tab 就自己停掉，不留常驻定时器
    let timer = 0;
    const tick = () => {
      if (stopped) return;
      tries++;
      /* 有盒了（可见）⇒ 测一次并停止轮询；还没可见就 200ms 后再看 */
      if (el.offsetParent !== null) {
        measure();
        stopped = true;
        return;
      }
      if (tries < MAX_TRIES) timer = window.setTimeout(tick, 200);
    };
    timer = window.setTimeout(tick, 200);

    /* ⚠️ RO 只作**尺寸变化**的兜底（元素已可见时有效）。 */
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (el.offsetParent === null) return;   // 隐藏时任何尺寸都不可信
            measure();
          })
        : null;
    ro?.observe(el);

    return () => {
      stopped = true;
      window.clearTimeout(timer);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elReady]);

  /* 视口尺寸变化（转屏、拖窗口、手机横竖屏）⇒ 重测。
   * ⚠️ 防抖 120ms 后再测 —— 拖动窗口时每个 px 都二分一次会很烫。
   * ⚠️ **不用 `requestAnimationFrame` 延迟**：无头/后台页里 rAF 不触发（实测证否），
   *   用 `setTimeout` 才可靠（同上，`setTimeout` 在任何情况下都会触发）。 */
  useEffect(() => {
    let t = 0;
    const onResize = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => measure(), 120);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切页/改排序/改筛选 ⇒ 滚动位置回零（否则停在半空处）
  useEffect(() => {
    const el = rollRef.current;
    if (el) el.scrollTop = 0;
  }, [pageSafe, sortKey, sortDir, filter]);

  useEffect(() => {
    const el = rollRef.current;
    if (!el || !rolling || paused) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setInterval(() => {
      /* ⚠️⚠️ **判据必须是「还能不能往下滚」(`scrollHeight − clientHeight`)，不是「池子总高」**
       *   （2026-10-11 实测踩到，这条就是用户说的「滚动不了一行就有问题」）。
       *
       *   旧写法的两个错：
       *   ① 判据写 `scrollTop >= 池子总高`（`tbody.scrollHeight`）——
       *      **`scrollTop` 的物理上限是 `scrollHeight − clientHeight`**，永远到不了「池子总高」
       *      ⇒ 判断永不成立（`1700` vs 实际上限 `1022`）⇒ **滚到容器见底就卡住不动**。
       *   ② 于是「池尾之后接回池首」这条路径**从来没被走到过**：用户看到的就是
       *      「滚着滚着停住了」，而不是循环。
       *
       *   ⇒ 正确判据：先算目标位置 `next = scrollTop + 行高`；
       *     · `next` 还能落进可滚范围（`next ≤ 可滚上限`）⇒ 正常滚一行；
       *     · `next` 超出 ⇒ **回到池首**（`scrollTop = 0`），这一下就是"接回池首"。
       *
       *   ⚠️ 为什么**不要求**「最后一行滚到顶」：那是一屏 N 行时的固有损失
       *     （最后 N-1 行永远到不了容器顶部）。热门榜用「内容渲染两遍」绕开它，
       *     但本表**不能**这么做 —— 每行可点开个股、行尾有自选星标，
       *     重复行会被当成 bug（点同一个代码出现两次）。⇒ 接受这个损失，换来不重复。 */
      const maxScroll = el.scrollHeight - el.clientHeight;
      const next = el.scrollTop + rowH;
      if (next > maxScroll + 1) {
        el.scrollTo({ top: 0, behavior: 'auto' });   // 回到池首：从池尾接回池首
      } else {
        el.scrollTo({ top: Math.min(next, maxScroll), behavior: reduce ? 'auto' : 'smooth' });
      }
    }, rollMs);
    return () => window.clearInterval(timer);
  }, [rolling, paused, rowH, rollMs]);

  /* 【刀3】表头快捷排序芯片：三枚一键预设，不新算任何指标，只是「排序组合」的快捷方式 */
  const PRESETS: { key: string; label: string; sort: SortKey; dir: 'asc' | 'desc'; tip: string }[] = [
    { key: 'strong', label: '开盘强 ↑', sort: 'pct', dir: 'desc', tip: '按涨跌幅从高到低（默认档）' },
    { key: 'vol', label: '放量 ↓', sort: 'volumeRatio', dir: 'desc', tip: '按量比从高到低（量比 >1 = 比过去五日同期放量）' },
    { key: 'inflow', label: '主力进 ↓', sort: 'inflow', dir: 'desc', tip: '按主力净流入从高到低（东财 f62，引擎快照）' }
  ];

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setSortKey(p.sort);
    setSortDir(p.dir);
    setPage(1);
  };

  const toggleSort = (k: SortKey | null | undefined) => {
    if (!k) return;
    if (sortKey === k) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(k);
      setSortDir(k === 'code' ? 'asc' : 'desc');
    }
    setPage(1);
  };

  /** 列显隐：至少留一列（全关等于把表删了，不是"隐藏"） */
  const toggleCol = (k: ColKey) => {
    setColKeys((prev) => {
      if (prev.includes(k)) {
        if (prev.length <= 1) return prev;
        return prev.filter((x) => x !== k);
      }
      return [...prev, k];
    });
  };

  /* 点空白关掉列设置面板（面板内点击不关） */
  useEffect(() => {
    if (!colMenu) return;
    const onDoc = () => setColMenu(false);
    document.addEventListener('click', onDoc);
    return () => document.removeEventListener('click', onDoc);
  }, [colMenu]);

  /* ---------- 钉列的 left 偏移：**实测**列宽，不用声明宽 ----------
   * ⚠️ 声明宽 ≠ 实际宽：`table-layout:fixed` 下若最后一列不设宽，它会把剩余宽度吃掉，
   *   其余列按声明值不变；但窗口缩放/列集切换后仍可能有半点误差。
   *   sticky 的 left 错 1px 就是一条缝，所以一律量真实宽度累加。 */
  const headRowRef = useRef<HTMLTableRowElement>(null);
  const [pinLeft, setPinLeft] = useState<number[]>([]);
  const pinN = pinned.length;
  useLayoutEffect(() => {
    const tr = headRowRef.current;
    if (!tr || pinN === 0) {
      setPinLeft((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const ths = Array.from(tr.children) as HTMLElement[];
    const acc: number[] = [];
    let x = 0;
    for (let i = 0; i < pinN; i++) {
      acc.push(x);
      x += ths[i]?.getBoundingClientRect().width || 0;
    }
    setPinLeft((prev) => (prev.length === acc.length && prev.every((v, i) => Math.abs(v - acc[i]) < 0.5) ? prev : acc));
  }, [pinN, visibleCols, market.stocks.length, extra]);
  useEffect(() => {
    let t = 0;
    const onResize = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => {
        const tr = headRowRef.current;
        if (!tr || pinN === 0) return;
        const ths = Array.from(tr.children) as HTMLElement[];
        const acc: number[] = [];
        let x = 0;
        for (let i = 0; i < pinN; i++) {
          acc.push(x);
          x += ths[i]?.getBoundingClientRect().width || 0;
        }
        setPinLeft(acc);
      }, 120);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('resize', onResize);
    };
  }, [pinN]);

  /** 单元格内容（唯一渲染口径：表头列定义与这里一一对应，加列只改两处） */
  const renderCell = (c: ColDef, r: StockRow, x: ExtraCell | undefined, watched: boolean) => {
    switch (c.key) {
      case 'code':
        return <td className="left" style={{ color: 'var(--text-dim)' }}>{r.code}</td>;
      case 'name':
        return <td className="left td-name">{r.name}</td>;
      case 'price':
        return <td className={trendClass(r.pct)}><FlashNum v={r.price} fmt={fmtPrice} /></td>;
      case 'pct':
        return <td className={trendClass(r.pct)}><FlashNum v={r.pct} fmt={fmtPct} /></td>;
      case 'chg':
        return <td className={trendClass(r.chg)}><FlashNum v={r.chg} fmt={fmtSign} /></td>;
      case 'open':
        return <td style={{ color: 'var(--text-dim)' }}>{fmtPrice(r.open)}</td>;
      case 'high':
        return <td style={{ color: 'var(--text-dim)' }}>{fmtPrice(r.high)}</td>;
      case 'low':
        return <td style={{ color: 'var(--text-dim)' }}>{fmtPrice(r.low)}</td>;
      case 'volume':
        return <td style={{ color: 'var(--text-dim)' }}>{fmtHands(r.volume)}</td>;
      case 'amount':
        return <td>{fmtBig(r.amount)}</td>;
      case 'turnover':
        return <td style={{ color: 'var(--text-dim)' }}>{Number.isFinite(r.turnover) ? r.turnover.toFixed(2) + '%' : ''}</td>;
      case 'amplitude':
        return <td style={{ color: 'var(--text-dim)' }}>{Number.isFinite(r.amplitude) ? r.amplitude.toFixed(2) + '%' : ''}</td>;
      case 'pe':
        return <td className={trendClass(r.pe)}>{Number.isFinite(r.pe) ? r.pe.toFixed(1) : ''}</td>;
      case 'pb':
        return <td style={{ color: 'var(--text-dim)' }}>{Number.isFinite(r.pb) ? r.pb.toFixed(2) : ''}</td>;
      case 'totalMv':
        return <td>{fmtBig(r.totalMv)}</td>;
      case 'industry':
        /* 列宽 90px：长行业名（「计算机、通信和其他电子设备制造业」）截断，全文走 title 悬停 */
        return (
          <td className="td-industry" title={r.industry || ''}>
            {r.industry ? plainIndustry(r.industry) : ''}
          </td>
        );
      /* ── 决策列（刀1）───────────────────────────────────── */
      case 'volumeRatio': {
        const v = r.volumeRatio;
        if (!Number.isFinite(v)) return <td className="st-miss">—</td>;
        return (
          <td className={'st-vr ' + (v > 1 ? 'up' : v < 1 ? 'down' : '')}>
            {v.toFixed(2)}
          </td>
        );
      }
      case 'inflow': {
        const v = x?.inflow ?? null;
        if (v === null) return <td className="st-miss">—</td>;
        return (
          <td
            className={inflowClass(v)}
            title={
              Number.isFinite(x?.inflowPct ?? NaN)
                ? '主力净占比 ' + (x!.inflowPct as number).toFixed(2) + '% · 快照 ' + (extra?.asOf || '')
                : '快照 ' + (extra?.asOf || '')
            }
          >
            {fmtInflow(v)}
          </td>
        );
      }
      case 'valuation': {
        const pe = x?.pe ?? null;
        const q = x?.pePct ?? null;
        if (pe === null && q === null) return <td className="st-miss">无快照</td>;
        const titleParts = [
          pe === null ? null : 'PE(TTM) ' + pe.toFixed(2),
          q === null ? null : '近 5 年分位 ' + q.toFixed(1) + '%',
          '样本 ' + (x?.n || 0) + ' 个交易日',
          x?.d ? '数据日 ' + x.d : null,
          '东财 datacenter RPT_VALUEANALYSIS_DET（只取 PE>0 的交易日）'
        ].filter(Boolean).join(' · ');
        return (
          <td className="st-val" title={titleParts}>
            {pe !== null && <span className={pe < 0 ? 'down' : ''}>PE {pe.toFixed(1)}</span>}
            {pe !== null && q !== null && <span className="st-val-sep"> · </span>}
            {q !== null && (
              <span className={q >= 80 ? 'st-expensive' : q <= 20 ? 'st-cheap' : ''}>
                {Math.round(q) + '%'}
              </span>
            )}
          </td>
        );
      }
      case 'chg60d': {
        const v = x?.chg60d ?? null;
        if (v === null) return <td className="st-miss">—</td>;
        return <td className={trendClass(v)}>{fmtSign(v) + '%'}</td>;
      }
      case 'star':
        return (
          <td>
            <span
              className={'row-star ' + (watched ? 'on' : '')}
              onClick={(e) => {
                e.stopPropagation();
                watched ? watchlist.remove(r.code) : watchlist.add(r.code);
              }}
              title={watched ? '移出自选' : '加入自选'}
            >
              ★
            </span>
          </td>
        );
      default:
        return <td />;
    }
  };

  const exportCsv = () => {
    /* CSV 跟着当前**可见列**走：用户隐藏的列不导出（否则"我只要这 9 列"这件事在文件里不成立） */
    const header = visibleCols.map((c) => c.label);
    const cellText = (c: ColDef, r: StockRow, x: ExtraCell | undefined): string => {
      switch (c.key) {
        case 'volumeRatio':
          return Number.isFinite(r.volumeRatio) ? r.volumeRatio.toFixed(2) : '';
        case 'inflow':
          return x?.inflow === null || x?.inflow === undefined ? '' : String(x.inflow);
        case 'valuation':
          return x?.pe === null || x?.pe === undefined ? '' : x.pe + '/' + (x.pePct ?? '');
        case 'chg60d':
          return x?.chg60d === null || x?.chg60d === undefined ? '' : String(x.chg60d);
        case 'code':
          return r.code;
        case 'name':
          return r.name;
        case 'industry':
          return r.industry ? plainIndustry(r.industry) : '';
        case 'star':
          return watchlist.has(r.code) ? '1' : '';
        default:
          return String((r as unknown as Record<string, unknown>)[c.key] ?? '');
      }
    };
    const lines = filtered.map((r) => visibleCols.map((c) => cellText(c, r, extra?.rows.get(r.code))).join(','));
    const blob = new Blob(['\ufeff' + [header.join(','), ...lines].join('\n')], {
      type: 'text/csv;charset=utf-8'
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '全市场行情-' + ymdLocal() + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return {
    market, openStock, watchlist,
    search, setSearch, filter, setFilter, sortKey, sortDir, applyPreset, filtered,
    extra, colMenu, setColMenu, visibleCols, availCols, isDefaultSet, defaultKeys,
    setColKeys, isFull, pinOn, setPinOn, colKeys, toggleCol, exportCsv,
    rollRef, rolling, setPaused, setUserOff, userOff, headRowRef, pinN, pinLeft,
    toggleSort, rollRows, canRollNow, pageSafe, totalPages, setPage,
    renderCell, pagerRef, PRESETS
  };
}
