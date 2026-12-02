/**
 * 双引擎对照条 —— 2026-10-26 巡检 C-3「两套荐股引擎并存」
 *
 * 【这块东西存在的唯一理由】
 *   同一个页面里，"荐股"这个词背后其实是两个不同的计算过程：
 *     · **本页那份**（前端引擎 `lib/recommend.ts`）：展示池里用盘中实时行情现算，
 *       取前 5 只、持有 5 日 —— 快、能盘中看，但**不是**引擎结论；
 *     · **引擎那份**（后端 `src/quant/signals`）：权威池、T 收盘价、取前 10 只、持有 10 日。
 *   两池只数由注册表给（下方渲染读的就是它），注释里不写死：
 *   旧文案写「4,936 只展示池 / 257 只权威池」，257 停在 2026-10-26，早漂了。
 *   以前页面只摆前一份、不标来源 ⇒ 用户拿到的答案取决于"看的哪个界面"，而不是"系统算了什么"。
 *
 * 【方法论】不试图把两个数字凑成一个（那要么改前端参数、要么重跑引擎历史结算，都是独立决策，
 *   见 `data/param_exempt.json` 的豁免理由）。这里做的是：**把差异摆到台面上，并指明谁是权威**。
 *   "同一入口同一答案"的现实解法 = 同一入口里**只有一个被标为答案**，另一个必须自带身份标签。
 *
 * 【文案规矩】不出现"口径"这类内部词（D2）；缺值整项隐藏或留空，不摆横杠（A16/A25）。
 *
 * 【缺席处理】引擎没跑（返回 null）→ 明写「引擎本期无结论」，不用前端那份顶上；
 *   前端没出票 → 只显示引擎那份。任何一边拿不到都不编数。
 */
import { useState } from 'react';
import { overlapOf, useAuthorityPicks } from '../../data/useAuthorityPicks';
import { poolSize, usePoolRegistry } from '../../data/usePoolRegistry';

type Props = {
  /** 本页（前端引擎）选出来的代码，用于算重合。 */
  codes: readonly string[];
  /** 本页实际跟踪只数（分档压缩后可能小于上限）。 */
  topN: number;
};

/** 数值缺值 → 空字符串（表里留白，不摆横杠）。 */
const num = (v: number | null | undefined, digits = 2) =>
  typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';

export function AuthorityBar({ codes, topN }: Props) {
  const auth = useAuthorityPicks();
  const reg = usePoolRegistry();
  const [open, setOpen] = useState(false);

  const ov = overlapOf(codes, auth);
  /* 【2026-11-04 修·别拿名单长度当只数】名单长度 ≠ 可买只数（可能有 0 可交易的空壳名单、
   *   也可能有停牌/一字板买不进的）⇒ 按钮上两个数都写清楚，与「今日出票」同一口径。 */
  const authPickN = auth?.picks.length ?? 0;
  const authPickTradable = (auth?.picks ?? []).filter((p) => p.tradable && Number.isFinite(p.close)).length;
  const dailyPool = poolSize(reg, 'authority') ?? poolSize(reg, 'daily');
  const displayPool = poolSize(reg, 'display');

  /* 两边的身份标签 —— 这是本组件要传达的核心信息，措辞不许含糊。 */
  const engineSide = auth
    ? [
        `引擎 ${auth.signalVersion || ''}`.trim(),
        auth.asOf,
        auth.universeSize != null ? `池 ${auth.universeSize} 只` : '',
        auth.param.top_n != null ? `取前 ${auth.param.top_n}` : '',
        auth.param.hold_days != null ? `持有 ${auth.param.hold_days} 日` : ''
      ].filter(Boolean).join(' · ')
    : dailyPool
      ? `引擎本期无结论（未跑或本机库不可达）· 权威池 ${dailyPool} 只`
      : '引擎本期无结论（未跑或本机库不可达）';

  const pageSide = [
    '本页由浏览器现算',
    displayPool != null ? `池 ${displayPool} 只` : '',
    `取前 ${topN}`,
    '持有 5 日',
    '盘中实时价'
  ].filter(Boolean).join(' · ');

  return (
    <div className="panel" style={{ marginTop: 12, padding: '10px 14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>这份名单是谁算的</span>
        <span className="chip" style={{ fontSize: 12, padding: '2px 8px' }}>同一个入口两套算法</span>
        <span style={{ marginLeft: 'auto' }}>
          <button className="btn btn-sm" onClick={() => setOpen((v) => !v)}>
            {open ? '收起引擎名单' : auth ? `看引擎名单（${authPickN} 只 · 可交易 ${authPickTradable}）` : '看引擎状态'}
          </button>
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(280px,1fr))', gap: 8, marginTop: 8 }}>
        <div style={{ borderLeft: '3px solid var(--accent, #4d8be0)', paddingLeft: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>权威名单 · 后端引擎（下单看这份）</div>
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 2 }}>{engineSide}</div>
          {auth && (
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 2 }}>
              可交易 {auth.tradableCount}
              {(auth.rowCount ?? auth.universeSize) != null ? `/${auth.rowCount ?? auth.universeSize}` : ''} 只
              {auth.runId ? ` · 批次 ${auth.runId}` : ''}
            </div>
          )}
        </div>
        <div style={{ borderLeft: '3px solid var(--warn, #b26a00)', paddingLeft: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>本页名单 · 前端引擎（只供盘中先看一眼）</div>
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 2 }}>{pageSide}</div>
          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 2 }}>
            候选 {codes.length} 只 · 跟踪前 {Math.min(codes.length, topN)} 只
          </div>
        </div>
      </div>

      {ov && auth && (
        <div style={{ fontSize: 12, marginTop: 8, lineHeight: 1.7 }}>
          <span className={'chip ' + (ov.both.length > 0 ? 'chip-ok' : 'chip-warn')} style={{ fontSize: 12, padding: '2px 8px' }}>
            两份都选中 {ov.both.length} 只{ov.both.length > 0 ? '：' + ov.both.slice(0, 6).join('、') : ''}
          </span>
          <span style={{ color: 'var(--text-dim)', marginLeft: 8 }}>
            只在本页 {ov.onlyFront.length} 只{ov.onlyFront.length ? '（' + ov.onlyFront.slice(0, 6).join('、') + '）' : ''}
            ；只在引擎 {ov.onlyAuth.length} 只{ov.onlyAuth.length ? '（' + ov.onlyAuth.slice(0, 6).join('、') + '）' : ''}
          </span>
          <div style={{ color: 'var(--text-dim)', marginTop: 2 }}>
            两边选的股票范围与参数不同（
            {[
              displayPool != null && auth.universeSize != null ? `${displayPool} 只对 ${auth.universeSize} 只` : '',
              auth.param.top_n != null && auth.param.hold_days != null
                ? `取前 ${topN} 持有 5 日，对取前 ${auth.param.top_n} 持有 ${auth.param.hold_days} 日`
                : `本页取前 ${topN} 持有 5 日`
            ].filter(Boolean).join(' · ')}
            ）⇒ 名单<b>本来就不该相同</b>。要下单以权威名单为准；本页那份只用来看盘中即时状态。
          </div>
        </div>
      )}

      {open && (
        <div style={{ marginTop: 8 }}>
          {auth ? (
            <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ color: 'var(--text-dim)', textAlign: 'left' }}>
                  <th style={{ padding: '3px 6px' }}>#</th>
                  <th style={{ padding: '3px 6px' }}>代码</th>
                  <th style={{ padding: '3px 6px' }}>名称</th>
                  <th style={{ padding: '3px 6px' }}>收盘</th>
                  <th style={{ padding: '3px 6px' }}>涨跌%</th>
                  <th style={{ padding: '3px 6px' }}>评分</th>
                  <th style={{ padding: '3px 6px' }}>入选依据</th>
                </tr>
              </thead>
              <tbody>
                {auth.picks.map((p) => (
                  <tr key={p.code} style={{ borderTop: '1px solid rgba(255,255,255,.06)' }}>
                    <td style={{ padding: '3px 6px' }}>{p.rank ?? ''}</td>
                    <td style={{ padding: '3px 6px', fontFamily: 'monospace' }}>{p.code}</td>
                    <td style={{ padding: '3px 6px' }}>
                      {p.name || ''}
                      {!p.tradable && (
                        <em style={{ fontStyle: 'normal', color: 'var(--warn, #b26a00)', marginLeft: 4 }}>
                          （{p.untradableReason || '不可交易'}）
                        </em>
                      )}
                    </td>
                    <td style={{ padding: '3px 6px' }}>{num(p.close)}</td>
                    <td style={{ padding: '3px 6px' }}>{num(p.pctChg)}</td>
                    <td style={{ padding: '3px 6px' }}>{num(p.score, 3)}</td>
                    <td style={{ padding: '3px 6px', color: 'var(--text-dim)' }}>{p.reason || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
              引擎本期没有可展示的结论（引擎当天没跑 / 本机库不可达 / 线上未带数据）。
              这不是"和本页一致"，是<b>没得比</b>。引擎跑完（<code>python qs.py signals</code> 或 17:00 日更）后刷新即可看到。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
