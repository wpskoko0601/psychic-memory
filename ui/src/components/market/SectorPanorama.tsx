/**
 * SectorPanorama.tsx —— 行业全景（事实聚合屏）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么有这一页】
 *
 * 用户 2026-10-11 定的定位：
 *   「把估值分位、资金流多周期、财报摆到一屏，**让人自己判断**。
 *     工具的产出是「事实」，不是「信号」。」
 *
 * 三轮验证已证伪"筛出来的涨没涨"这条线（技术分 Pearson≈0.00167、中性化后
 * t=1.290、四档不单调、§十倒U型）。⇒ 价值锚点改成「聚合 + 省时间」，
 * 验收标准改成「筛得准不准」（可断言、可复现、可交叉验证）。
 *
 * 本页是这条线的第一屏：**124 个行业 × 估值分位 + 资金流多周期 + 龙头股**。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【两个数据源：实时层 + 静态层（2026-10-12 改）】
 *
 * 甲方 2026-10-12：「行情全景要实时，涨跌还有资金流出流入都需要显示变化」。
 * 原先这一页所有数字整天不动（读的是 CLI 产出的静态快照），所以拆成两层：
 *
 *  ① **实时层**（每 3 秒刷新）—— 涨跌幅 / 当日·5日·20日主力净流入 / 换手 / 龙头股
 *     走 `/api/sector`（服务端中转，见 `deploy-src/server/proxy.mjs`）。
 *     上游是腾讯自选股网关 `proxy.finance.qq.com/.../getHyRank`，
 *     与静态快照**同一批 124 个申万二级**（`pt0180xxxx`）⇒ 口径不变，只是从"一天一次"变"10 秒一次"。
 *
 *  ② **估值层**（2026-10-12 改：本机快照 → 服务端取数）—— 估值分位（PE / PB / PS / PCF / 股息率）与 `endDate`
 *     走同域 `/api/sector-valuation`，由服务端向**与行情同一个域**的上游取，**每次进本页拉一次**。
 *     ⇒ 估值更新**不再需要重新构建/发布**，也不再依赖任何一台个人电脑
 *       （此前靠本机 `westock` CLI 拉完打进单文件页面，电脑不开就不刷）。
 *     ⚠️ `src/data/sectorPanorama.json` 里的 `valuation` 仍然保留，但**只当兜底**：
 *       取数通道不可用时页面退回它，并把"截止某日"如实标出来（绝不假装是新的）。
 *
 * ⚠️ **两层的"时间"是两码事，页面上必须分别标清**：
 *   行情是实时的（标到"时:分:秒"），估值是**截止某日**的（标 `endDate`）。
 *   不标就会被当成同一时刻的数（与 fundFlow.ts「不把滞后数据当实时」同一条纪律）。
 *
 * ⚠️ **实时层拿不到时怎么办**：整页退回静态快照，并在横幅上**明说**「实时通道暂不可用」。
 *   绝不用快照数字冒充实时 —— 那比没有实时更糟。
 *
 * 【为什么不做个股钻取】用户 2026-10-11 明确只选了"一屏看完"，
 *   没选"钻进去看成分股"。且个股行情已有「全市场」「自选股」两页，重复建设无意义。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【三条硬约束（用户 2026-10-11 定；原第②条「禁推荐词」已于 2026-10-12 按甲方指示删除）】
 *
 *   ① 显示 `endDate`                —— 顶部横幅 + 表头注释，两处都写
 *   ② 空数据显式标「无数据」          —— 124 行里 49 行无估值，显示「无数据」而非 0/空白
 *   ③ 个股走本地缓存，不新开数据源     —— 本页不发**个股**级请求；行业级只打同域后端两条：
 *      `/api/sector`（行情，每 3 秒）与 `/api/sector-valuation`（估值，进页一次）。
 *      两条的上游都是**既有**数据源（与快照同源同口径），不逐只拉个股、不引入新第三方
 *
 * ⚠️ 另有一条**全站规矩**在本页也要守（2026-10-10 用户定）：**风险警示股（ST/*ST/退市）不得出现**。
 *   全市场/自选股/涨跌幅榜/荐股池走的是 `data/api.ts` 的数据入口闸；
 *   本页的「龙头股」列是快照字符串、**不走那道闸** ⇒ 由 `leaderText()` 复用 `isRiskWarnName` 单独挡一道。
 */

import { useEffect, useMemo, useState } from 'react';
import rawPanorama from '../../data/sectorPanorama.json';
import { fmtPct, fmtSign, trendClass, plainIndustry } from '../../utils/format';
import { isRiskWarnName } from '../../utils/flags';

/* ══════════════ 数据解析 ══════════════ */

/** 龙头股。⚠️ **两种来源形状不同**：静态快照给字符串 `"果麦文化(20.01)"`，
 *  实时接口给结构化对象 `{code,name,changePct}` —— 统一由 `leaderText()` 消化，
 *  别处不许直接读 `.leader`（否则两种来源必分叉）。 */import {
  DATA, SECTOR_API, LIVE_INTERVAL, VALUATION_API, END_DATES, ROWS, DESC, SORTS,
  useSectorLive, useSectorValuation,
  sortValue, fmtWan, fmtPctCell, leaderText, fmtStamp, fmtClock, fmtEndDate, normSectorName,
  type RawSector, type SortKey, type ValuationRow, type LiveState, type ValState
} from './sectorPanoramaCore';

/** 分位强度条：把 0~100 的分位写进 CSS 变量 `--pct`，由样式画右侧底条。
 *  取不到值时不写变量 ⇒ CSS 侧自动不出条（不画 0% 的假条）。 */
function pctVar(v: number | null | undefined): React.CSSProperties | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return { ['--pct' as string]: Math.max(0, Math.min(100, v)).toFixed(1) + '%' } as React.CSSProperties;
}

export function SectorPanorama({ active = true }: { active?: boolean }) {
  const [sortKey, setSortKey] = useState<SortKey>('inflow');
  const [hideNoVal, setHideNoVal] = useState(false);
  const live = useSectorLive(active);
  const val = useSectorValuation(active);

  /* 两层各覆盖各的：行情**按 code**、估值**按归一化后的名字**（两条上游的代码体系不同）。
   * ⚠️ 任一层没拿到就保留快照原值 —— 两层不是替代关系，是**拼起来**的；
   *   对不上的行业宁可留旧数，也不猜、不填 0。 */
  const rows = useMemo(() => {
    let out = ROWS;
    if (live.kind === 'live') {
      out = out.map((r) => {
        const L = live.byCode.get(r.code);
        return L ? { ...r, ...L } : r;
      });
    }
    if (val.kind === 'live') {
      out = out.map((r) => {
        const v = val.byName.get(normSectorName(r.name));
        return v ? { ...r, valuation: v } : r;
      });
    }
    return out;
  }, [live, val]);

  /* 估值的"截止日"：实时层拿到了就用它（当次上游真值），没用上才退回快照的 */
  const endDates = useMemo(
    () => (val.kind === 'live' && val.endDate != null ? [fmtEndDate(val.endDate)] : END_DATES),
    [val]
  );

  const view = useMemo(() => {
    const base = hideNoVal ? rows.filter((r) => !!r.valuation) : rows.slice();
    const desc = DESC[sortKey];
    base.sort((a, b) => {
      const va = sortValue(a, sortKey);
      const vb = sortValue(b, sortKey);
      const na = Number.isFinite(va);
      const nb = Number.isFinite(vb);
      /* ⚠️ 缺值一律沉底（与方向无关）—— 否则升序时 NaN 会飘到最前，看起来像"最低分位" */
      if (!na && !nb) return 0;
      if (!na) return 1;
      if (!nb) return -1;
      return desc ? vb - va : va - vb;
    });
    return base;
  }, [rows, sortKey, hideNoVal]);

  /* 顶部统计：只在有数据时算，缺值不参与平均（NaN 平均会污染整个数） */
  const stats = useMemo(() => {
    const withVal = rows.filter((r) => !!r.valuation);
    const avgOf = (f: (r: RawSector) => number | null) => {
      const xs = withVal.map(f).filter((x): x is number => Number.isFinite(x));
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
    };
    const inflowSum = rows.reduce(
      (s, r) => s + (r.mainNetInflow != null && Number.isFinite(r.mainNetInflow) ? r.mainNetInflow : 0),
      0
    );
    return {
      total: rows.length,
      withVal: withVal.length,
      noVal: rows.length - withVal.length,
      avgPePct: avgOf((r) => r.valuation!.pePct),
      avgPbPct: avgOf((r) => r.valuation!.pbPct),
      inflowSum
    };
  }, [rows]);

  const sortHint = SORTS.find((s) => s.key === sortKey)?.hint ?? '';

  /* 【2026-10-25 终端视觉重构】涨跌条形（sp-chg-bar）已删除，原 maxChg 比例基准
   * （设计基线 §3.3「红绿条形+幅度数字」的条形部分）随之移除；涨跌只用文字颜色。 */

  if (!ROWS.length) {
    return (
      <div className="panel">
        <h4 className="panel-title"><span className="bar" />行业全景</h4>
        <div className="empty"><div className="big">无数据</div><div>未找到行业数据文件</div></div>
      </div>
    );
  }

  return (
    <div className="panel sector-panorama v2-scope">
      <h4 className="panel-title">
        <span className="bar" />
        行业全景
        <span style={{ marginLeft: 'auto', fontWeight: 400, fontSize: 12, color: 'var(--text-faint)' }}>
          共 {stats.total} 个行业 · {stats.withVal} 个有估值
        </span>
      </h4>

      {/* 数据来源与时间横幅 —— 硬约束 ①（endDate 必须显示）
          ⚠️ 两种时间必须**分开写**：行情是"实时（时:分:秒）"，估值是"截止某日"。
             合成一句就会被读成同一时刻的数。 */}
      <div className="sp-banner">
        <span
          className={'sp-live sp-live-' + live.kind}
          title={live.kind === 'down' ? '实时通道错误：' + live.err : undefined}
        >
          <i className="sp-dot" />
          <b>行情</b>{' '}
          {live.kind === 'live'
            ? `实时 · ${fmtClock(live.at)} 刷新`
            : live.kind === 'down'
              ? '实时通道暂不可用 · 下表为快照'
              : '实时连接中 · 下表为快照'}
        </span>
        <span
          title={
            val.kind === 'live'
              ? '估值由服务端实时取数（' + fmtClock(val.at) + ' 拉到）'
              : val.kind === 'down'
                ? '估值取数通道不可用（' + val.err + '）· 下表估值来自本地快照（生成于 ' + fmtStamp(DATA.t) + '）'
                : '正在取估值 · 下表估值来自本地快照（生成于 ' + fmtStamp(DATA.t) + '）'
          }
        >
          <b>估值截止</b> {endDates.length ? endDates.join(' / ') : '（未知）'}
          {val.kind !== 'live' ? ' · 快照' : ''}
        </span>
        <span className="sp-banner-note">
          估值分位是<b>行业整体</b>在其自身历史中的位置，非个股 PE
        </span>
      </div>

      {/* 概览数字 —— 全是事实，无任何判断词 */}
      <div className="sp-stats">
        <div className="sp-stat">
          <span className="k">行业当日主力净流入合计</span>
          <b className={trendClass(stats.inflowSum)}>{fmtWan(stats.inflowSum)}</b>
        </div>
        <div className="sp-stat">
          <span className="k">有估值行业 · PE分位均值</span>
          <b>{Number.isFinite(stats.avgPePct) ? stats.avgPePct.toFixed(1) + '%' : '无数据'}</b>
        </div>
        <div className="sp-stat">
          <span className="k">有估值行业 · PB分位均值</span>
          <b>{Number.isFinite(stats.avgPbPct) ? stats.avgPbPct.toFixed(1) + '%' : '无数据'}</b>
        </div>
        <div className="sp-stat">
          <span className="k">无估值行业</span>
          <b>{stats.noVal} 个</b>
        </div>
      </div>

      {/* 排序切换 —— 只有"按什么排"，没有"推荐什么" */}
      <div className="sp-sort">
        <span className="sp-sort-label">排序</span>
        <span className="seg">
          {SORTS.map((s) => (
            <button
              key={s.key}
              className={sortKey === s.key ? 'active' : ''}
              onClick={() => setSortKey(s.key)}
              title={s.hint}
            >
              {s.label}
            </button>
          ))}
        </span>
        <label className="sp-toggle" title="只看有估值数据的行业">
          <input type="checkbox" checked={hideNoVal} onChange={(e) => setHideNoVal(e.target.checked)} />
          隐藏无估值
        </label>
        <span className="sp-sort-hint">{sortHint}</span>
      </div>

      <div className="table-wrap edge-fade">
        <table className="stock-table sp-table">
          <thead>
            <tr>
              <th className="left">行业</th>
              <th>涨跌</th>
              <th>当日净流入</th>
              <th>5日</th>
              <th>20日</th>
              <th>换手</th>
              <th title="行业整体 PE 在自身历史中的分位">PE分位</th>
              <th title="行业整体 PB 在自身历史中的分位">PB分位</th>
              <th title="行业整体股息率在自身历史中的分位">股息分位</th>
              <th className="left">龙头股</th>
              <th>上涨家数</th>
            </tr>
          </thead>
          <tbody>
            {view.map((r) => {
              const v = r.valuation;
              return (
                <tr key={r.code}>
                  {/* 卡111 P2-19：展示去掉「Ⅱ」这类分级后缀，数据与匹配口径不动 */}
                  <td className="left td-name">{plainIndustry(r.name)}</td>
                  <td className={'sp-chg ' + trendClass(r.changePct)}>
                    {/* 【2026-10-25 终端视觉重构】涨跌幅旁的渐变色块已删除：
                        涨跌只用文字颜色表达，不再叠加色块（.sp-chg-bar 样式一并移除）。 */}
                    <span>{fmtPct(r.changePct)}</span>
                  </td>
                  <td className={trendClass(r.mainNetInflow)}>{fmtWan(r.mainNetInflow)}</td>
                  <td className={trendClass(r.mainNetInflow5d)}>{fmtWan(r.mainNetInflow5d)}</td>
                  <td className={trendClass(r.mainNetInflow20d)}>{fmtWan(r.mainNetInflow20d)}</td>
                  <td>
                    {typeof r.turnoverRate === 'number' && Number.isFinite(r.turnoverRate)
                      ? r.turnoverRate.toFixed(2) + '%'
                      : '无数据'}
                  </td>
                  {/* 【2026-10-28 · v2】分位不再借用涨跌色（pctClass 会把 91% 画成"涨"）：
                      分位是"历史位置"，与"今天涨没涨"是两件事，共用红绿会让整张表读不出重点。
                      v2 改成中性数字 + 右侧强度底条（宽度 = 分位值，色相固定为信息蓝）。 */}
                  <td className="sp-pct" style={pctVar(v?.pePct)}>{fmtPctCell(v?.pePct)}</td>
                  <td className="sp-pct" style={pctVar(v?.pbPct)}>{fmtPctCell(v?.pbPct)}</td>
                  <td className="sp-pct" style={pctVar(v?.divPct)}>{fmtPctCell(v?.divPct)}</td>
                  <td className="left td-leader">{leaderText(r.leader)}</td>
                  <td>{r.upCount || '无数据'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="sp-foot">
        行情：腾讯自选股实时榜（每 3 秒刷新）· 估值：服务端实时取数（申万二级 · 行业整体）
        · 估值分位含 PE / PB / PS / PCF / 股息率（本表取 PE / PB / 股息率三项）
        · 资金流单位为万元换算
        <br />
        ⚠️ 本页为<b>事实聚合</b>，不构成任何投资建议；分位高/低只表示历史位置，不代表未来涨跌。
      </div>
    </div>
  );
}
