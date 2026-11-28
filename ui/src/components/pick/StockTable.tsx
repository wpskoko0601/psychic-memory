// 全市场行情表：搜索 / 板块筛选 / 列排序 / 分页 / 自动滚动 / CSV导出
/* ═══════════════════════════════════════════════════════════════════════
 * 【2026-10-20 决策列改版】交易员扫盘要横向比「哪个放量 + 主力进 + 低估值」，
 *   旧的 17 列全是快照列，决策信息（量比/主力/分位/60日）得点进详情才看得到；
 *   行业列被长行业名撑到 250px、数字列挤成 52px、默认按成交额排序（开盘先看大票不是强票）。
 *   ⇒ 四刀：加 4 条决策列 / 列宽重排+钉列+显隐 / 默认排序改涨跌幅+三枚快捷芯片 / 1280 零横向滚动。
 *
 *   ⚠️ 数据出处（每列都可追到字段，缺数显「—」不编）：
 *     · 量比        ≤ `StockRow.volumeRatio`（腾讯 qt.gtimg.cn f[49]，实时快照）
 *     · 主力净额    ≤ `ExtraCell.inflow`（东财 clist f62，引擎落盘快照）
 *     · PE·5年分位  ≤ `ExtraCell.pePct`（东财 datacenter PE_TTM 近 5 年序列自算，引擎落盘）
 *     · 60 日涨跌   ≤ `ExtraCell.chg60d`（东财 clist f24，引擎落盘快照）
 *   后三项来自 `engine/jobs/valuation/latest.json`，见 `src/lib/marketExtra.ts` 头注。
 * ═══════════════════════════════════════════════════════════════════════ */
import { cloneElement, useMemo } from 'react';
import { FILTERS, FULL_MIN_W, FUNDAMENTAL_KEYS, PAGE_SIZE, PRESETS as COL_PRESETS } from './stockTableConfig';
import { useStockTable } from './useStockTable';
import { LoadingState } from '../common/LoadingState';

export function StockTable() {
  /* 运行逻辑全部在 useStockTable（P2-4 拆分）：本组件只做表格渲染。 */
  const {
    market, openStock, watchlist,
    search, setSearch, filter, setFilter, sortKey, sortDir, applyPreset, filtered,
    extra, colMenu, setColMenu, visibleCols, availCols, isDefaultSet, defaultKeys,
    setColKeys, isFull, pinOn, setPinOn, colKeys, toggleCol, exportCsv,
    rollRef, rolling, setPaused, setUserOff, userOff, headRowRef, pinN, pinLeft,
    toggleSort, rollRows, canRollNow, pageSafe, totalPages, setPage,
    renderCell, pagerRef, PRESETS
  } = useStockTable();

  /* 快照健康度（2026-10-29 甲方需求「主力净额和60日涨跌没有数据，是等我填空呢？」）：
   * 上游东财 clist 断连 ⇒ latest.json 里 inflow/chg60d 整列 0 有值，页面满屏「—」。
   * 「缺数不造数」红线不变，但「—」必须有交代：列头标快照日 / 今日无，
   * 计数处 asOf 过期就金色警告。判据全落在 extra（MarketExtra）上，不新增请求。
   * ⚠️ 与 useStockTable.tsx:60 的 SNAPSHOT_COLS 同一集合（那里管列显隐，这里管标注）。 */
  const SNAP_KEYS = ['inflow', 'valuation', 'chg60d'];
  const snap = useMemo(() => {
    if (!extra) return null;
    let inflow = 0;
    let chg60d = 0;
    for (const x of extra.rows.values()) {
      if (x.inflow != null) inflow++;
      if (x.chg60d != null) chg60d++;
    }
    // asOf 是 YYYY-MM-DD；按 UTC 解析，避免本机时区把"昨天"算成"前天"
    const t = Date.parse(extra.asOf + 'T00:00:00Z');
    const days = Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : 0;
    return { inflow, chg60d, total: extra.rows.size, asOf: extra.asOf, days };
  }, [extra]);

  /* 加载态与失败态都交给统一组件（任务11-B）：形状按本页选 table（工具栏 + 表头 + 行），
   * 尺寸实测自本页真实布局；进度信息由组件右上角角标承载，原来那行内联进度条已并入。 */
  if (market.status === 'loading' && market.stocks.length === 0) {
    return <LoadingState state="loading" variant="table" progress={market.progress} />;
  }
  if (market.status === 'error' && market.stocks.length === 0) {
    return <LoadingState state="error" onRetry={() => market.refresh(true)} />;
  }
  return (
    <div>
      <div className="toolbar st-toolbar">
        <input
          className="input input-search"
          placeholder="搜索代码 / 名称（清空即恢复全部）"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        {search && (
          <button
            className="chip"
            onClick={() => {
              setSearch('');
              setPage(1);
            }}
            title="清空搜索，显示全部股票"
          >
            清除
          </button>
        )}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {FILTERS.map((f) => (
            <button
              key={f.key}
              className={'chip ' + (filter === f.key ? 'active' : '')}
              onClick={() => {
                setFilter(f.key);
                setPage(1);
              }}
            >
              {f.label}
            </button>
          ))}
        </div>
        {/* 刀3：三枚快捷排序芯片 */}
        <div className="st-presets">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              className={'chip st-preset ' + (sortKey === p.sort && sortDir === p.dir ? 'active' : '')}
              onClick={() => applyPreset(p)}
              title={p.tip}
            >
              {p.label}
            </button>
          ))}
        </div>
        <span className="st-count">
          共 {filtered.length.toLocaleString()} 只
          {extra && (
            <span
              className={'st-src ' + (snap && snap.days > 1 ? 'st-src-off' : '')}
              title={
                '决策字段来自引擎快照 engine/jobs/valuation/latest.json · 覆盖 ' +
                extra.count +
                '/' +
                extra.requested +
                ' 只' +
                (snap && snap.days > 1 ? ' · 快照已停更 ' + snap.days + ' 天' : '')
              }
            >
              {snap && snap.days > 1
                ? '⚠ 快照停更于 ' + extra.asOf + '（上游接口不可达）'
                : extra.asOf
                  ? '· 主力/60日/估值 快照 ' + extra.asOf
                  : ''}
            </span>
          )}
        </span>
        {/* 显隐开关（带子） */}
        <div className="st-cols-wrap" onClick={(e) => e.stopPropagation()}>
          <button
            className={'btn btn-sm st-cols-btn ' + (colMenu ? 'on' : '')}
            onClick={() => setColMenu((v) => !v)}
            title={'列显隐 · 当前 ' + visibleCols.length + '/' + availCols.length + ' 列'}
          >
            列 {visibleCols.length}/{availCols.length}
          </button>
          {colMenu && (
            <div className="st-cols-pop" role="dialog" aria-label="列显隐">
              <div className="st-cols-head">
                {/* 三套预设（设计基线 v1.0 §3.2）：盯盘精简 / 基本面 / 全量。
                    「盯盘精简」即原「交易员 9 列」同一集合（isDefaultSet 判据不变，只改叫法）。 */}
                {COL_PRESETS.map((p) => {
                  const active =
                    p.key === 'watch'
                      ? isDefaultSet
                      : p.key === 'full'
                        ? isFull
                        : FUNDAMENTAL_KEYS.every((k) => colKeys.includes(k)) &&
                          colKeys.every((k) => FUNDAMENTAL_KEYS.includes(k));
                  return (
                    <button
                      key={p.key}
                      className={'chip ' + (active ? 'active' : '')}
                      onClick={() =>
                        setColKeys(
                          p.key === 'watch'
                            ? defaultKeys
                            : p.key === 'full'
                              ? availCols.map((c) => c.key)
                              : FUNDAMENTAL_KEYS.filter((k) => availCols.some((c) => c.key === k))
                        )
                      }
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
              <label className="st-cols-pin">
                <input type="checkbox" checked={pinOn} onChange={(e) => setPinOn(e.target.checked)} />
                钉住左侧决策列（横向滚动不隐）
              </label>
              <div className="st-cols-grid">
                {availCols.map((c) => (
                  <label key={c.key} className={'st-cols-item ' + (c.decision ? 'is-decision' : '')}>
                    <input
                      type="checkbox"
                      checked={colKeys.includes(c.key)}
                      onChange={() => toggleCol(c.key)}
                    />
                    {c.label}
                  </label>
                ))}
              </div>
              <div className="st-cols-foot">
                {extra
                  ? '决策列 4 项：量比 · 主力净额 · PE·5年分位 · 60日涨跌'
                  : '决策列 1 项：量比（主力/估值/60日 的快照没取到，这三列已收起）'}
              </div>
            </div>
          )}
        </div>
        <button className="btn btn-sm" onClick={exportCsv}>
          导出CSV
        </button>
      </div>

      <div
        /* ⚠️ `market-roll-wrap` 是**探针定位用的标记**（`probe-stocktable-roll.mjs` 靠它找这个窗口）：
         *   本表与市场总览页的热门榜共用 `.hot-roll-wrap`（那是滚动容器样式），
         *   光靠 `.hot-roll-wrap` 分不清是哪一张表 ⇒ 探针会量错对象、断言假通过。
         *   ⇒ 加一个本表独有的 class 当句柄，**不要删**。 */
        className={'table-wrap market-roll-wrap edge-fade' + (rolling ? ' hot-roll-wrap' : '')}
        ref={rollRef}
        /* ⚠️⚠️ **限高一律由 `measure()` 直接写 DOM style，这里绝不写 `maxHeight`**：
         *   写在这里 = 用 state 驱动 = 又回到「异步量、下一帧才生效」的老路（毛病①②）。
         *   行数（`viewKRef`）、行高（`rowHRef`）、边框（`borderYRef`）都是 ref，
         *   改它们不触发渲染 ⇒ 也**不能**在这里算高度。
         *   ⚠️ 未量出来时 `style` 为空 ⇒ 表格自然展开、完全可见（先保证看得见，再限高去滚）。 */
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        /* 手机上 `onMouseEnter` 不触发 ⇒ 必须用 Pointer 事件，
           否则手机上滚动停不下来（热门榜踩过这个点）。 */
        onPointerEnter={() => setPaused(true)}
        onPointerLeave={() => setPaused(false)}
        onPointerDown={() => setPaused(true)}
        onPointerUp={() => setPaused(false)}
        /* ⚠️ **用户手动滚一下 ⇒ 视为「不想被自动滚」，自动关掉**：
         *   否则用户刚拖到想看的那一行，3 秒后被自动滚走（这是"对不齐"体感的一部分）。
         *   只在 `wheel` 上判（触屏/滚动条拖动走 pointer 分支，会置 paused）。 */
        onWheel={() => {
          if (rolling) setUserOff(true);
        }}
      >
        <table
          className="stock-table st-fixed"
          /* 全列档给最小宽：fixed layout 下不加就等于把 21 列压进 1240px（数字列全挤成 50px） */
          style={isFull ? { minWidth: FULL_MIN_W } : undefined}
        >
          <colgroup>
            {visibleCols.map((c) => (
              <col key={c.key} style={c.w ? { width: c.w } : undefined} />
            ))}
          </colgroup>
          <thead>
            <tr ref={headRowRef}>
              {visibleCols.map((c, i) => {
                const pin = i < pinN;
                const lastPin = pin && i === pinN - 1;
                return (
                  <th
                    key={c.key}
                    className={
                      (c.left ? 'left ' : '') +
                      (c.sort ? 'st-sortable ' : '') +
                      (pin ? 'st-pin' : '') +
                      (lastPin ? ' st-pin-edge' : '')
                    }
                    style={pin ? { left: (pinLeft[i] ?? 0) + 'px' } : undefined}
                    title={c.tip || ''}
                    onClick={() => toggleSort(c.sort)}
                  >
                    {c.label}
                    {/* 快照列标注：有数据标快照日月日（表头 tip 里承诺过"表头右侧标快照日"）；
                        整列 0 有值标「今日无」——把「—」从"空白"变成"有交代"。 */}
                    {snap && SNAP_KEYS.includes(c.key) && (
                      <span
                        className="st-src-off"
                        title={
                          (c.key === 'inflow' && snap.inflow === 0) || (c.key === 'chg60d' && snap.chg60d === 0)
                            ? '今日快照无此字段（上游接口不可达 · 缺数不造数）'
                            : '引擎快照 ' + snap.asOf
                        }
                      >
                        {(c.key === 'inflow' && snap.inflow === 0) || (c.key === 'chg60d' && snap.chg60d === 0)
                          ? ' 今日无'
                          : ' ' + snap.asOf.slice(5)}
                      </span>
                    )}
                    {c.sort && sortKey === c.sort && (
                      <span className="sort-mark">{sortDir === 'asc' ? '▲' : '▼'}</span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rollRows.length === 0 && (
              /* 空态要有占位语义，不能一大块留白（091 版式卡教训「三空叠加态」）：
                 搜索无结果是最常见的空 —— 说清「没有匹配」并给一条出路。 */
              <tr className="st-empty-row">
                <td colSpan={visibleCols.length}>
                  {search.trim()
                    ? '没有匹配「' + search.trim() + '」的股票 · 点「清除」恢复全部 ' + market.stocks.length.toLocaleString() + ' 只'
                    : '暂无可显示的股票'}
                </td>
              </tr>
            )}
            {rollRows.map((r) => {
              const watched = watchlist.has(r.code);
              const x = extra?.rows.get(r.code);
              return (
                <tr key={r.code} onClick={() => openStock(r)}>
                  {visibleCols.map((c, i) => {
                    const pin = i < pinN;
                    const lastPin = pin && i === pinN - 1;
                    const td = renderCell(c, r, x, watched);
                    if (!pin) return cloneElement(td, { key: c.key });
                    /* 钉列要同时给 th/td 加 sticky 与 left，否则表头固定、单元格不固定（或反之） */
                    return cloneElement(td, {
                      key: c.key,
                      className: (td.props.className || '') + ' st-pin' + (lastPin ? ' st-pin-edge' : ''),
                      style: { ...(td.props.style || {}), left: (pinLeft[i] ?? 0) + 'px' }
                    });
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="pager" ref={pagerRef}>
        <span className="page-info">
          第 {pageSafe} / {totalPages} 页 · 每页 {PAGE_SIZE} 条
          {rolling ? ' · 自动滚动中（按住表格暂停）' : ''}
        </span>
        {/* ⚠️ **默认就在滚**（与热门榜一致，用户要的是默认行为，不是「加个开关」）。
           这个按钮只是让用户能**主动关掉**。
           ⚠️ 滚不动时**禁用**而不是隐藏 —— 否则用户会以为按钮坏了。
           ⚠️ 判据用 `canRollNow`（**实测** `scrollHeight > clientHeight`），
              不用「池子行数 > 一屏行数」推算 —— 推算会在表头占高 / 取整边界上误判。 */}
        <button
          className="btn btn-sm"
          disabled={!canRollNow}
          onClick={() => setUserOff(!userOff)}
          title={canRollNow
            ? (userOff ? '恢复自动滚动' : '暂停自动滚动')
            : '本页没有可滚动的行'}
        >
          {userOff ? '恢复滚动' : '暂停滚动'}
        </button>
        <button className="btn btn-sm" disabled={pageSafe <= 1} onClick={() => setPage(pageSafe - 1)}>
          上一页
        </button>
        <button
          className="btn btn-sm"
          disabled={pageSafe >= totalPages}
          onClick={() => setPage(pageSafe + 1)}
        >
          下一页
        </button>
      </div>
    </div>
  );
}
