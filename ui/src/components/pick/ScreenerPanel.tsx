// 条件选股（工单定名，原名智能选股）：条件组合筛选（行情/基本面 + 技术面），综合评分排序
import { useMemo, useState } from 'react';
import { useMarket } from '../../data/store';
import { useApp } from '../../context';
import { fetchKline } from '../../data/api';
import { ymdLocal } from '../../utils/format';
import { fetchDailyKSwitch } from '../../data/caiyuan';
import {
  FIELD_DEFS,
  PRESETS,
  computeTech,
  evaluateCondition,
  isEmptyCondition,
  needsKline,
  scoreStock,
  type ScreenerCondition,
  type ScreenerField,
  type ScreenerResult,
  type TechSignals
} from '../../lib/screener';
import type { KlineBar } from '../../types';
import { fmtBig, fmtPct, fmtPrice, trendClass } from '../../utils/format';
import { LoadingState } from '../common/LoadingState';
import { usePoolRegistry, poolSize } from '../../data/usePoolRegistry';

let condSeq = 0;
function newCond(field: ScreenerField): ScreenerCondition {
  condSeq++;
  return { id: 'c' + condSeq + '-' + Math.random().toString(36).slice(2, 7), field, min: null, max: null, choice: null };
}

/** 取日 K 线。**取不到就抛错**（2026-10-10 原先返回假 K 线）。
 *
 *  ⚠️ 这里尤其不能给假数据：选股条件（均线、量价、涨跌幅）全部基于 K 线计算，
 *  假 K 线算出来的筛选结果**看起来完全合理**，用户无法分辨。
 *  ⇒ 那只票这一轮直接不参与筛选。 */
async function getBars(code: string): Promise<KlineBar[]> {
  const bars = (await fetchDailyKSwitch<KlineBar>(code, () => fetchKline(code, 'day'))).bars;
  if (!bars || bars.length <= 30) throw new Error('K线不足');
  return bars;
}

export function ScreenerPanel() {
  const market = useMarket();
  const { openStock, watchlist } = useApp();
  const [conditions, setConditions] = useState<ScreenerCondition[]>([newCond('pct')]);
  const [results, setResults] = useState<ScreenerResult[] | null>(null);
  const [running, setRunning] = useState(false);
  const [techProgress, setTechProgress] = useState<{ done: number; total: number } | null>(null);
  const [notice, setNotice] = useState('');
  /* 【2026-10-26 C-1 / #2】池口径：页面只知道自己那张静态表（4,936），
   * 而"有复权历史""引擎当日真的吃到"是另外两个数。那句「股票池 X 只」如果不加限定，
   * 就是在拿展示池当分母讲覆盖率。取注册表里的真实覆盖，拿不到就只显示原来那句。 */
  const poolReg = usePoolRegistry();

  const active = useMemo(() => conditions.filter((c) => !isEmptyCondition(c)), [conditions]);
  const hasTech = useMemo(() => active.some((c) => needsKline(c.field)), [active]);

  /** 预计命中（任务12）：只用**非技术面条件**在当前池子上做交集估算，不跑完整计算（不取 K 线）。
   *
   *  ⚠️ 技术面条件**必须排除**才能估：`evaluateCondition` 对 needsKline 字段在 `tech=null` 时
   *  行为**是故意不对称的**（choice 恒 true、range 恒 false）⇒ 混进来算出来的数是错的。
   *  · 全是技术面条件 ⇒ 返回 `null`，界面写「需实算」——技术面要在「成交额居前 150 只」上
   *    逐只取 K 线，**池子会先被缩掉**，无法用池子快速估。
   *  · 没有任何条件（「清空全部」）⇒ 返回 0，计数与预估同步归零（派单要求）。
   *  · **无技术面条件时这就是精确命中数**（与 `run()` 阶段一同一套条件、同一个池子、同样的 `tech=null`）；
   *    含技术面条件时它是「阶段一过筛数」= 真实命中的**上界**（技术面只会再筛掉一批），界面已注明。
   *  ⚠️ 用**链式 filter** 而非 `every`：每轮池子递减 ⇒ 总调用数远小于「池子 × 条件数」。
   *  ⚠️ 别把「股票池 N 只」那句删掉 —— `inspect.mjs` 的 **C4（P0）** 靠它核对全市场/选股/总览三处一致。 */
  const estimated = useMemo(() => {
    if (active.length === 0) return 0;
    const rangeOnly = active.filter((c) => !needsKline(c.field));
    if (rangeOnly.length === 0) return null;
    let pool = market.stocks;
    for (const c of rangeOnly) pool = pool.filter((s) => evaluateCondition(c, s, null));
    return pool.length;
  }, [active, market.stocks]);

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setConditions(p.conditions.map((c) => ({ ...c, id: 'p' + Math.random().toString(36).slice(2, 9) })));
    setResults(null);
    setNotice('');
  };

  const update = (id: string, patch: Partial<ScreenerCondition>) =>
    setConditions((cs) => cs.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const removeCond = (id: string) => setConditions((cs) => cs.filter((c) => c.id !== id));

  async function run() {
    setRunning(true);
    setResults(null);
    setNotice('');
    try {
      if (market.stocks.length === 0) {
        setNotice('行情数据尚未就绪，请稍后重试');
        return;
      }
      if (active.length === 0) {
        const pool = [...market.stocks].sort((a, b) => b.amount - a.amount).slice(0, 100);
        setResults(
          pool.map((stock) => ({
            stock,
            tech: null,
            score: scoreStock(stock, null),
            hitCount: 0,
            conditionCount: 0
          }))
        );
        setNotice('未设置筛选条件，已展示成交额居前 100 只供参考');
        return;
      }

      // 阶段一：行情/基本面条件过滤（全市场）
      const rangeConditions = active.filter((c) => !needsKline(c.field));
      let pool = market.stocks.filter((s) =>
        rangeConditions.every((c) => evaluateCondition(c, s, null))
      );

      // 阶段二：技术面条件评估（成交额前150只，避免请求过多）
      let techMap = new Map<string, TechSignals>();
      if (hasTech) {
        pool = pool.slice().sort((a, b) => b.amount - a.amount).slice(0, 150);
        setTechProgress({ done: 0, total: pool.length });
        let done = 0;
        const queue = [...pool];
        const worker = async () => {
          while (queue.length) {
            const s = queue.shift()!;
            try {
              const bars = await getBars(s.code);
              if (bars.length > 30) techMap.set(s.code, computeTech(bars, s));
            } catch {
              /* 跳过无法取到K线的个股 */
            }
            done++;
            setTechProgress({ done, total: pool.length });
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, pool.length) }, () => worker()));
        setTechProgress(null);
      }

      const techConditions = active.filter((c) => needsKline(c.field));
      const out: ScreenerResult[] = [];
      for (const s of pool) {
        const tech = hasTech ? (techMap.get(s.code) ?? null) : null;
        if (hasTech && !tech) continue;
        const hitTech = techConditions.filter((c) => evaluateCondition(c, s, tech)).length;
        if (rangeConditions.length + hitTech === active.length) {
          out.push({
            stock: s,
            tech,
            score: scoreStock(s, tech),
            hitCount: active.length,
            conditionCount: active.length
          });
        }
      }
      out.sort((a, b) => b.score - a.score);
      setResults(out.slice(0, 200));
      setNotice(
        `共命中 ${out.length} 只` +
          (hasTech ? `（技术面在成交额居前 ${pool.length} 只内评估）` : '') +
          '，按综合评分排序。'
      );
    } finally {
      setRunning(false);
    }
  }

  const exportCsv = () => {
    if (!results || results.length === 0) return;
    const header = ['评分', '代码', '名称', '现价', '涨跌幅%', '换手率%', '量比', '成交额(元)', '市盈率(动)', '总市值(元)', '60日涨跌%', '振幅%', 'MACD', '均线多头'];
    const lines = results.map((r) =>
      [
        r.score,
        r.stock.code,
        r.stock.name,
        r.stock.price,
        r.stock.pct,
        r.stock.turnover,
        r.tech && Number.isFinite(r.tech.volumeSurge) ? r.tech.volumeSurge.toFixed(2) : '',
        r.stock.amount,
        r.stock.pe,
        r.stock.totalMv,
        r.tech && Number.isFinite(r.tech.chg60d) ? r.tech.chg60d.toFixed(2) : '',
        r.stock.amplitude,
        r.tech ? (r.tech.macdCross === 'gold' ? '金叉' : r.tech.macdCross === 'death' ? '死叉' : '-') : '-',
        r.tech ? (r.tech.maAlign ? '是' : '否') : '-'
      ].join(',')
    );
    const blob = new Blob(['\ufeff' + [header.join(','), ...lines].join('\n')], {
      type: 'text/csv;charset=utf-8'
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '选股结果-' + ymdLocal() + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div>
      <div className="panel" style={{ marginTop: 0 }}>
        <h4 className="panel-title">
          <span className="bar" />
          预设策略
          <span style={{ color: 'var(--text-faint)', fontWeight: 400, fontSize: 12 }}>
            一键加载常用选股逻辑，可继续修改条件
          </span>
        </h4>
        <div className="preset-grid" style={{ marginTop: 10 }}>
          {PRESETS.map((p) => (
            <div className="preset-card" key={p.name} onClick={() => applyPreset(p)}>
              <div className="p-name">{p.name}</div>
              <div className="p-desc">{p.desc}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="panel">
        <h4 className="panel-title">
          <span className="bar" />
          筛选条件
          <span style={{ color: 'var(--text-faint)', fontWeight: 400, fontSize: 12 }}>
            条件之间为"且"关系 · 技术面条件（MACD/KDJ/RSI/均线等）自动在成交额居前股票上计算
          </span>
        </h4>
        <div className="cond-list">
          {conditions.map((c) => {
            const def = FIELD_DEFS.find((f) => f.field === c.field)!;
            return (
              <div className="cond-row" key={c.id}>
                <select
                  className="select cond-field"
                  value={c.field}
                  onChange={(e) =>
                    update(c.id, { field: e.target.value as ScreenerField, min: null, max: null, choice: null })
                  }
                >
                  {FIELD_DEFS.map((f) => (
                    <option key={f.field} value={f.field}>
                      {f.label}
                    </option>
                  ))}
                </select>
                {def.kind === 'choice' ? (
                  <>
                    <select
                      className="select"
                      value={c.choice ?? ''}
                      onChange={(e) => update(c.id, { choice: e.target.value || null })}
                    >
                      <option value="">不限</option>
                      {(def.choices ?? []).map((ch) => (
                        <option key={ch.value} value={ch.value}>
                          {ch.label}
                        </option>
                      ))}
                    </select>
                    {def.hint && <span className="cond-arrow">{def.hint}</span>}
                  </>
                ) : (
                  <>
                    <input
                      className="input cond-input"
                      type="number"
                      placeholder="最小"
                      value={c.min ?? ''}
                      onChange={(e) =>
                        update(c.id, { min: e.target.value === '' ? null : Number(e.target.value) })
                      }
                    />
                    <span className="cond-arrow">~</span>
                    <input
                      className="input cond-input"
                      type="number"
                      placeholder="最大"
                      value={c.max ?? ''}
                      onChange={(e) =>
                        update(c.id, { max: e.target.value === '' ? null : Number(e.target.value) })
                      }
                    />
                    <span className="cond-arrow" style={{ color: 'var(--text-faint)' }}>
                      {def.unit}
                      {def.hint ? '（' + def.hint + '）' : ''}
                    </span>
                  </>
                )}
                <button className="btn-icon" title="删除条件" onClick={() => removeCond(c.id)}>
                  ✕
                </button>
              </div>
            );
          })}
        </div>
        <div className="toolbar" style={{ marginBottom: 0 }}>
          <button
            className="btn"
            onClick={() => setConditions((cs) => [...cs, newCond('pct')])}
          >
            + 添加条件
          </button>
          <button
            className="btn btn-ghost"
            onClick={() => {
              setConditions([]);
              setResults(null);
              setNotice('');
            }}
          >
            清空全部
          </button>
          <button className="btn btn-primary" onClick={run} disabled={running || market.stocks.length === 0}>
            {running ? '筛选中…' : '开始选股'}
          </button>
          <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
            已启用 {active.length} 个条件{hasTech ? '（含技术面）' : ''} · 股票池 {market.stocks.length.toLocaleString()} 只
            {/* 【2026-10-26 C-1 / #2】把另外两个真实覆盖数一起摆出来：
                4,936 是**展示池**（前端静态表，沪主板+深主板+创业板，不含科创板/北交所），
                它不是"有复权历史"也不是"引擎当日真的吃到"的范围。
                以前只有一个数时，「池内 X/Y」的 Y 到底是谁永远说不清。
                拿不到注册表（线上/没跑过 build）就一个字都不加，不编数。 */}
            {(() => {
              const research = poolSize(poolReg, 'research');
              const auth = poolSize(poolReg, 'authority');
              if (!research && !auth) return null;
              return (
                <span title={'展示池 = 本表遍历的全量名单（不含科创板/北交所）。\n'
                  + '研究样本 = 有复权因子历史、回测能真正覆盖的范围。\n'
                  + '权威池 = 引擎当日实际吃到行情且有复权历史的标的，选股/回测/模拟盘只认它。'}>
                  {'（'}
                  {research ? '有复权历史 ' + research.toLocaleString() + ' 只' : ''}
                  {research && auth ? ' · ' : ''}
                  {auth ? '引擎当日 ' + auth.toLocaleString() + ' 只' : ''}
                  {'）'}
                </span>
              );
            })()}
            {/* 【卡111 P2-18】一个条件都没选时**不报预计命中数**：
                旧版会写「预计命中约 0 只」—— 0 个条件当然命中 0 只，这行字只制造困惑。 */}
            {active.length > 0 && (
              <>
                {' · 预计命中约 '}
                {estimated === null ? (
                  <span title="技术面条件（MACD / KDJ / RSI / 均线等）要在成交额居前个股上逐只取 K 线实算，无法用当前池子快速估算">
                    需实算
                  </span>
                ) : (
                  estimated.toLocaleString() + ' 只'
                )}
                {estimated !== null && hasTech ? '（未计技术面，实际更少）' : ''}
              </>
            )}
          </span>
          {results && results.length > 0 && (
            <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={exportCsv}>
              导出CSV
            </button>
          )}
        </div>
      </div>

      {running && techProgress && (
        /* 计算期间**结果表照常可见** ⇒ 用 refreshing（非阻断细条），不整页换骨架。
         * 传 progress ⇒ 细条画成确定进度，原来那条百分比进度不丢（任务11-B）。 */
        <LoadingState
          state="refreshing"
          text={'正在计算技术指标 ' + techProgress.done + '/' + techProgress.total + '…'}
          progress={techProgress}
        />
      )}

      {notice && <p style={{ color: 'var(--text-dim)', fontSize: 12, margin: '10px 0' }}>{notice}</p>}

      {results && (
        <div className="panel">
          <h4 className="panel-title">
            <span className="bar" />
            选股结果（{results.length}）
            <span style={{ color: 'var(--text-faint)', fontWeight: 400, fontSize: 12 }}>
              综合评分：动量 + 趋势 + 流动性 + 估值
            </span>
          </h4>
          {results.length === 0 ? (
            <div className="empty" style={{ padding: 30 }}>
              未找到符合条件的股票，请放宽筛选条件后重试。
            </div>
          ) : (
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table className="stock-table">
                <thead>
                  <tr>
                    <th>评分</th>
                    <th className="left">代码</th>
                    <th className="left">名称</th>
                    <th>现价</th>
                    <th>涨跌幅</th>
                    <th>换手率</th>
                    <th>量比</th>
                    <th>成交额</th>
                    <th>市盈率</th>
                    <th>总市值</th>
                    <th>60日涨跌</th>
                    <th>振幅</th>
                    <th>MACD</th>
                    <th>均线多头</th>
                    <th>自选</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((r) => (
                    <tr key={r.stock.code} onClick={() => openStock(r.stock)}>
                      <td>
                        <span className="badge badge-score">{r.score}</span>
                      </td>
                      <td className="left" style={{ color: 'var(--text-dim)' }}>{r.stock.code}</td>
                      <td className="left td-name">{r.stock.name}</td>
                      <td className={trendClass(r.stock.pct)}>{fmtPrice(r.stock.price)}</td>
                      <td className={trendClass(r.stock.pct)}>{fmtPct(r.stock.pct)}</td>
                      <td style={{ color: 'var(--text-dim)' }}>
                        {Number.isFinite(r.stock.turnover) ? r.stock.turnover.toFixed(2) + '%' : ''}
                      </td>
                      <td style={{ color: 'var(--text-dim)' }}>
                        {r.tech && Number.isFinite(r.tech.volumeSurge) ? r.tech.volumeSurge.toFixed(2) : ''}
                      </td>
                      <td>{fmtBig(r.stock.amount)}</td>
                      <td className={trendClass(r.stock.pe)}>
                        {Number.isFinite(r.stock.pe) ? r.stock.pe.toFixed(1) : ''}
                      </td>
                      <td>{fmtBig(r.stock.totalMv)}</td>
                      <td className={trendClass(r.tech && Number.isFinite(r.tech.chg60d) ? r.tech.chg60d : NaN)}>
                        {r.tech && Number.isFinite(r.tech.chg60d) ? fmtPct(r.tech.chg60d) : ''}
                      </td>
                      <td style={{ color: 'var(--text-dim)' }}>
                        {Number.isFinite(r.stock.amplitude) ? r.stock.amplitude.toFixed(2) + '%' : ''}
                      </td>
                      <td>
                        {r.tech ? (
                          <span
                            className={
                              'badge ' +
                              (r.tech.macdCross === 'gold'
                                ? 'badge-up'
                                : r.tech.macdCross === 'death'
                                  ? 'badge-down'
                                  : 'badge-flat')
                            }
                          >
                            {/* 「无交叉」是状态不是空值：详情页同一字段写「无交叉」（StockDetail.tsx），
                                这里摆横杠 = 同一只票两页两个说法；指标没算出来才整项隐藏 */}
                            {r.tech.macdCross === 'gold'
                              ? '金叉'
                              : r.tech.macdCross === 'death'
                                ? '死叉'
                                : '无交叉'}
                          </span>
                        ) : (
                          ''
                        )}
                      </td>
                      <td>
                        {r.tech ? (
                          <span className={'badge ' + (r.tech.maAlign ? 'badge-up' : 'badge-flat')}>
                            {r.tech.maAlign ? '是' : '否'}
                          </span>
                        ) : (
                          ''
                        )}
                      </td>
                      <td>
                        <span
                          className={'row-star ' + (watchlist.has(r.stock.code) ? 'on' : '')}
                          onClick={(e) => {
                            e.stopPropagation();
                            watchlist.has(r.stock.code)
                              ? watchlist.remove(r.stock.code)
                              : watchlist.add(r.stock.code);
                          }}
                        >
                          ★
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <p style={{ color: 'var(--text-faint)', fontSize: 12 }}>
        说明：选股结果由公开行情数据与既定规则计算得出，仅用于学习研究，不构成任何投资建议。
      </p>
    </div>
  );
}
