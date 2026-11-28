/**
 * 因子台账 —— 「因子管理面板」（2026-10-12 建）
 *
 * ══════════════════════════════════════════════════════════════════
 * 【这个页面解决什么】
 * 25 个因子的判决此前散在两处、藏在散文里（`factorLibrary.ts` 的 caveat 最长 10 行以上，
 * `FACTOR-REGISTRY.md` 211KB / 3360 行）⇒ 没有任何一处能一屏看清「现在到底是什么状态」。
 * 本页面把判决压成一张表：哪个能算、哪个验过、哪个卡在哪一层、哪个在排序里。
 *
 * 【页面不许自己下结论】
 * 所有判定文字都来自 `src/data/factorLedger.ts`，而那份台账是**照抄**原文结论的。
 * 本组件只负责「显示」，不重新判断一次 —— 否则同一个因子会出现两个判决来源。
 *
 * 【三层判据（项目口径）】
 *   因子层 = 两段同向 + 两段 t>2 + Holm 校正后仍显著
 *   强度层 = IC_IR 够不够
 *   增量层 = 加进技术分合成后 IC 有没有真的提升
 *   ⚠️ 「单独有区分度」推不出「加进工具会更好」—— 项目混淆过三次，这一句写在页面上。
 * ══════════════════════════════════════════════════════════════════
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { loadFinSnapshot, type FinSnapshot } from '../../lib/fundamentalsSnapshot';
import { loadFlowSnapshotCached, type FlowSnapshot } from '../../lib/fundFlowSnapshot';
import {
  FACTOR_DEFS,
  FACTOR_CLASS_CN,
  type FactorDef,
  type FactorClass
} from '../../lib/factorLibrary';
import {
  FACTOR_LEDGER,
  REJECTED_TRACKS,
  RISK_LEDGER,
  LEDGER_VERDICT_CN,
  LEDGER_VERDICT_COLOR,
  LAYER_CN,
  type FactorLedgerRow,
  type LedgerVerdict
} from '../../data/factorLedger';
import { VERIFIED_FILTERS } from '../../lib/verifiedFilters';
/* 卡111 P0-5：判定文字是从原文照抄的，带 `**加粗**` 标记 —— 必须渲染，不能把星号露给用户 */
import { Md } from '../common/RichText';
/* 任务H：m 由 scripts/genTrialM.mjs 生成自 trial-ledger-meta.json（audit C29 同源真源），
 * m 涨了重新生成两个脚本即可 —— 横幅数字永不写死、永不撒谎。 */
import { TRIAL_M, TRIAL_M_AS_OF } from '../../data/trialM';

interface Merged extends FactorLedgerRow {
  def: FactorDef | null;
}

const CLASS_ORDER: FactorClass[] = ['value', 'growth', 'quality', 'momentum', 'volatility', 'liquidity'];

/** 单层判据的小格 */
function LayerCell({ v }: { v: 'pass' | 'fail' | 'na' }) {
  /* 涨跌色统一引 :root 变量（任务卡092），不再各处写十六进制 */
  const color = v === 'pass' ? 'var(--c-down)' : v === 'fail' ? 'var(--c-up)' : 'var(--text-faint)';
  const mark = v === 'pass' ? '✓' : v === 'fail' ? '✕' : '·';
  return (
    <span style={{ color, fontWeight: v === 'na' ? 400 : 600 }} title={LAYER_CN[v]}>
      {mark}
      {LAYER_CN[v]}
    </span>
  );
}

/** 数据供给状态行（财务层 / 资金层共用）
 *  —— 左 3px 竖线 + 一行只读数字，页面不算数、不兜底、不重算口径。
 *  有货时竖线用 warn 色，没货用普通边框色：扫一眼就知道哪层断了。 */
function SupplyLine({
  label,
  ok,
  title,
  children
}: {
  label: string;
  ok: boolean;
  title: string;
  children: ReactNode;
}) {
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '4px 14px',
        alignItems: 'baseline',
        margin: '2px 0 6px',
        paddingLeft: 10,
        borderLeft: '3px solid ' + (ok ? 'var(--warn)' : 'var(--border)'),
        fontSize: 12,
        color: 'var(--text-dim)'
      }}
      title={title}
    >
      <span style={{ color: 'var(--text-faint)', minWidth: 42 }}>{label}</span>
      {children}
    </div>
  );
}

export function FactorLedgerPanel() {
  const [filter, setFilter] = useState<'all' | LedgerVerdict>('all');

  /* 财务层快照（引擎产物）。读到才显示 —— 读不到就照实说「未产出」，
     绝不把缺失当 0，也不在这里重算一遍口径。 */
  const [fin, setFin] = useState<FinSnapshot | null>(null);
  useEffect(() => {
    let alive = true;
    loadFinSnapshot().then((v) => { if (alive) setFin(v); });
    return () => { alive = false; };
  }, []);

  /* 资金层快照（两融 + 北向）。同样只读不算 —— 页面若自己去拉，
     会绕过两融的截面完整性校验（可能拿到只入库一半的残缺日）。 */
  const [flow, setFlow] = useState<FlowSnapshot | null>(null);
  useEffect(() => {
    let alive = true;
    loadFlowSnapshotCached().then((v) => { if (alive) setFlow(v); });
    return () => { alive = false; };
  }, []);
  const [clsFilter, setClsFilter] = useState<'all' | FactorClass>('all');

  const rows = useMemo<Merged[]>(() => {
    const byId = new Map(FACTOR_DEFS.map((d) => [d.id, d]));
    return FACTOR_LEDGER.map((r) => ({ ...r, def: byId.get(r.id) ?? null }));
  }, []);

  /* 【2026-10-12】「已接入引擎」徽章的数据源 = `verifiedFilters.ts` 注册表。
   * ⚠️ 判据必须是注册表，**不是** `verdict`：
   *   `pb` 的 `verdict` 是 `insufficient`（确认段样本不足），
   *   它能进引擎靠的是 `use` 字段里的落地结论（重放 +0.420pp > 成本 0.202%）。
   *   ⇒ 用 `verdict === 'pass'` 筛会把这条**唯一已落地的规则**漏掉。 */
  const engineWired = useMemo(() => {
    const m = new Map<string, typeof VERIFIED_FILTERS>();
    for (const f of VERIFIED_FILTERS) {
      const cur = m.get(f.factorId);
      if (cur) cur.push(f);
      else m.set(f.factorId, [f]);
    }
    return m;
  }, []);

  const stats = useMemo(() => {
    const s = { total: rows.length, nodata: 0, computable: 0, factorPass: 0, blocked: 0, inOrder: 0 };
    for (const r of rows) {
      if (r.verdict === 'nodata') s.nodata++;
      else s.computable++;
      if (r.factor === 'pass') s.factorPass++;
      if (r.verdict === 'blocked') s.blocked++;
      if (/^进排序/.test(r.use)) s.inOrder++;
    }
    return s;
  }, [rows]);

  const shown = useMemo(
    () =>
      rows.filter(
        (r) =>
          (filter === 'all' || r.verdict === filter) &&
          (clsFilter === 'all' || r.def?.cls === clsFilter)
      ),
    [rows, filter, clsFilter]
  );

  const usedClasses = useMemo(
    () => CLASS_ORDER.filter((c) => rows.some((r) => r.def?.cls === c)),
    [rows]
  );

  const verdictCounts = useMemo(() => {
    const m = new Map<LedgerVerdict, number>();
    for (const r of rows) m.set(r.verdict, (m.get(r.verdict) ?? 0) + 1);
    return m;
  }, [rows]);

  const dates = rows.map((r) => r.date).filter(Boolean).sort();
  const dataThru = dates.length ? dates[dates.length - 1] : '';

  return (
    <div className="lg-page v2-scope">
      {/* ───── 汇总 ───── */}
      <div className="panel">
        <h3 className="panel-title">
          <span className="bar" />
          因子台账
          <span style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 400, color: 'var(--text-faint)' }}>
            判决数据截至 {dataThru || '无数据'}
          </span>
        </h3>
        {/* 【2026-10-28 · v2】这段是给维护者看的口径说明（含 `factorLibrary.ts` / `FACTOR-REGISTRY.md`
            这类开发口径），放在首屏会让人以为要看懂代码才能用这一页。收进折叠：默认收起，
            展开仍是原文，一字未改。 */}
        <details className="lg-why">
          <summary>口径与来源（判定文字从哪来）</summary>
          <p className="panel-desc">
            {rows.length} 个已登记因子的判决一屏看完。判定文字全部照抄 <code>factorLibrary.ts</code> 的 caveat 与
            <code>FACTOR-REGISTRY.md</code> 的结论，本页不重新判断。 ⚠️ 三层判据下，
            <strong>「单独有区分度」推不出「加进工具会更好」</strong> —— 这一步项目混淆过三次。
          </p>
        </details>

        {/* ───── 数据层供给状态（巡检补 · 2026-10-25 / 资金层 2026-10-26）─────
          * 这两行存在的理由：台账里的因子能不能算，取决于「数据有没有」，
          * 而访客看不出是缺数据还是缺评估。
          * 财务层 → ROE/ROA/毛利率/净利率/负债率/营收增速/净利增速/应计/营收CAGR
          * 资金层 → 融资余额变动、北向持股变动（文档 1.3 的四类资金信号里最后两类）
          * 数字全部来自引擎产物，页面不算；读不到就明说「未产出」。 */}
        <SupplyLine
          label="财务层"
          ok={!!fin}
          title={
            fin
              ? '数据源：东财 RPT_F10_FINANCE_MAINFINADATA · 按披露日截断（NOTICE_DATE ≤ 抓取日，防前视）'
              : '引擎作业 scripts/engine/jobs/fundamentals.mjs 尚未产出快照'
          }
        >
          {fin ? (
            <>
              <span>
                已接入 <b style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{fin.covered}</b>
                <span style={{ color: 'var(--text-faint)' }}>/{fin.pool} 只</span>
              </span>
              <span>最新披露 <b style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{fin.latestNotice || '日期未知'}</b></span>
              <span>同比可算 <b style={{ fontVariantNumeric: 'tabular-nums' }}>{fin.yoyComputable}</b></span>
              <span>三年CAGR <b style={{ fontVariantNumeric: 'tabular-nums' }}>{fin.cagrComputable}</b></span>
              <span style={{ color: 'var(--text-faint)' }}>PS/PCF 仍需市值口径，未纳入</span>
            </>
          ) : (
            <span style={{ color: 'var(--text-faint)' }}>
              未产出快照 —— 跑 <code>node scripts/engine/jobs/fundamentals.mjs</code> 生成（交易日 15:52 由引擎自动跑）
            </span>
          )}
        </SupplyLine>

        <SupplyLine
          label="资金层"
          ok={!!flow}
          title={
            flow
              ? '数据源：东财 RPTA_WEB_RZRQ_GGMX（两融，T+1）+ RPT_MUTUAL_HOLDSTOCKNORTH_STA（北向，按月）'
              : '引擎作业 scripts/engine/jobs/fundflow.mjs 尚未产出快照'
          }
        >
          {flow ? (
            <>
              <span>
                两融 <b style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{flow.margin.count}</b> 只
                {flow.margin.date ? '@' + flow.margin.date : '（日期未知）'}
                {!flow.margin.complete && <span style={{ color: 'var(--warn)' }}>（该日截面未入库完整）</span>}
              </span>
              <span>
                北向 <b style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{flow.north.count}</b> 只
                {flow.north.date ? '@' + flow.north.date : '（日期未知）'}
              </span>
              <span style={{ color: 'var(--text-faint)' }}>北向环比：接口只留最新一期，未纳入</span>
            </>
          ) : (
            <span style={{ color: 'var(--text-faint)' }}>
              未产出快照 —— 跑 <code>node scripts/engine/jobs/fundflow.mjs</code> 生成（交易日 21:10 由引擎自动跑）
            </span>
          )}
        </SupplyLine>

        {/* ───── 太长不看横幅（任务H · 2026-10-15）─────
          * 给任何访客的一句话总结。三个事实点不许动：① 不预测 ② 只剔除（避开烂股）③ 无一超额。
          * 数字全部运行时读：m = TRIAL_M（trial-ledger-meta.json 生成链），因子数 = rows.length。 */}
        <div role="note" className="lg-tldr">
          <strong style={{ color: 'var(--warn, #E0B64C)' }}>太长不看：</strong>
          本工具<strong>不预测涨跌</strong> —— 已验证的只有「<strong>避开烂股</strong>」
          （PB&gt;8 剔除、质押风险提示）；技术面/估值排序因子经 <strong>{TRIAL_M}</strong> 次检验
          <strong>无一有超额收益</strong>。本页就是这些判决的台账。
          <span style={{ marginLeft: 6, fontSize: 12, color: 'var(--text-faint)' }}>
            （m 截至 {TRIAL_M_AS_OF}，随试验账本自动更新）
          </span>
        </div>

        <div className="lg-cards">
          <div className="lg-card">
            <div className="lg-card-num">{stats.total}</div>
            <div className="lg-card-lb">已登记因子</div>
          </div>
          <div className="lg-card">
            <div className="lg-card-num">{stats.computable}</div>
            <div className="lg-card-lb">能算出值</div>
          </div>
          <div className="lg-card">
            <div className="lg-card-num" style={{ color: 'var(--text-faint)' }}>{stats.nodata}</div>
            <div className="lg-card-lb">缺数据源</div>
          </div>
          <div className="lg-card">
            <div className="lg-card-num" style={{ color: 'var(--c-down)' }}>{stats.factorPass}</div>
            <div className="lg-card-lb">过因子层</div>
          </div>
          <div className="lg-card">
            <div className="lg-card-num" style={{ color: '#E0B64C' }}>{stats.blocked}</div>
            <div className="lg-card-lb">卡在强度层</div>
          </div>
          <div className="lg-card lg-card-hot">
            <div className="lg-card-num" style={{ color: 'var(--warn)' }}>{stats.inOrder}</div>
            <div className="lg-card-lb">进 recommend 排序</div>
          </div>
        </div>
      </div>

      {/* ───── 筛选 ───── */}
      <div className="panel">
        <div className="lg-filters">
          <span className="lg-flabel">判决：</span>
          <button className={'lg-fbtn' + (filter === 'all' ? ' on' : '')} onClick={() => setFilter('all')}>
            全部 {rows.length}
          </button>
          {(Object.keys(LEDGER_VERDICT_CN) as LedgerVerdict[]).map((v) =>
            (verdictCounts.get(v) ?? 0) > 0 ? (
              <button
                key={v}
                className={'lg-fbtn' + (filter === v ? ' on' : '')}
                onClick={() => setFilter(v)}
                style={filter === v ? { borderColor: LEDGER_VERDICT_COLOR[v] } : undefined}
              >
                {LEDGER_VERDICT_CN[v]} {verdictCounts.get(v)}
              </button>
            ) : null
          )}
        </div>
        <div className="lg-filters" style={{ marginTop: 6 }}>
          <span className="lg-flabel">类别：</span>
          <button className={'lg-fbtn' + (clsFilter === 'all' ? ' on' : '')} onClick={() => setClsFilter('all')}>
            全部
          </button>
          {usedClasses.map((c) => (
            <button
              key={c}
              className={'lg-fbtn' + (clsFilter === c ? ' on' : '')}
              onClick={() => setClsFilter(c)}
            >
              {FACTOR_CLASS_CN[c]}
            </button>
          ))}
        </div>
      </div>

      {/* ───── 主表 ───── */}
      <div className="panel" style={{ padding: 0 }}>
        <div className="table-wrap edge-fade" style={{ border: 'none', margin: '12px' }}>
          <table className="lg-table">
            <thead>
              <tr>
                <th style={{ textAlign: 'left' }}>因子</th>
                <th style={{ textAlign: 'left' }}>类别</th>
                <th style={{ textAlign: 'left' }}>方向</th>
                <th style={{ textAlign: 'left' }}>因子层</th>
                <th style={{ textAlign: 'left' }}>强度层</th>
                <th style={{ textAlign: 'left' }}>增量层</th>
                <th style={{ textAlign: 'left' }}>判决</th>
                <th style={{ textAlign: 'left' }}>为什么 / 当前用途</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id}>
                  <td style={{ textAlign: 'left' }}>
                    <div style={{ fontWeight: 600 }}>{r.def?.name ?? r.id}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>{r.id}</div>
                  </td>
                  <td style={{ textAlign: 'left', color: 'var(--text-dim)' }}>
                    {r.def ? FACTOR_CLASS_CN[r.def.cls] : ''}
                  </td>
                  <td style={{ textAlign: 'left', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                    {r.def ? (r.def.sign === 1 ? '↑ 越大越好' : '↓ 越小越好') : ''}
                    {r.def && r.def.source === null ? (
                      <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>无数据源</div>
                    ) : null}
                  </td>
                  <td style={{ textAlign: 'left', whiteSpace: 'nowrap' }}><LayerCell v={r.factor} /></td>
                  <td style={{ textAlign: 'left', whiteSpace: 'nowrap' }}><LayerCell v={r.strength} /></td>
                  <td style={{ textAlign: 'left', whiteSpace: 'nowrap' }}><LayerCell v={r.increment} /></td>
                  <td style={{ textAlign: 'left', whiteSpace: 'nowrap' }}>
                    <span className="lg-verdict">
                      {LEDGER_VERDICT_CN[r.verdict]}
                    </span>
                  </td>
                  <td style={{ textAlign: 'left', whiteSpace: 'normal', minWidth: 320 }}>
                    {/* 【2026-10-25 终端视觉重构】长串解释字号调小、颜色调淡 */}
                    <div style={{ fontSize: 12, color: 'var(--text-dim)' }}><Md text={r.note} /></div>
                    <div style={{ marginTop: 3, fontSize: 12, color: 'var(--text-dim)' }}>
                      ▸ 当前用途：<Md text={r.use} />
                      {/* 【2026-10-12】「已接入引擎」徽章 —— 判决不能只躺在台账里睡觉。
                          ⚠️ 徽章的判据 = `verifiedFilters.ts` 注册表里有没有这条因子，
                          不是 `verdict`（`pb` 的 verdict 是「样本不足」，靠 `use` 里的落地结论进来的）。 */}
                      {engineWired.has(r.id) && (
                        <span
                          title={
                            '已接入荐股引擎与自选盘点（' +
                            (engineWired.get(r.id)?.map((f) => f.since).join('、') ?? '') +
                            '）—— 出票前先过这道闸，被剔的票在荐股页可见名单与依据'
                          }
                          style={{
                            marginLeft: 6,
                            fontSize: 12,
                            color: '#2EE08A',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          ✅ 已接入引擎
                        </span>
                      )}
                    </div>
                    {/* 【2026-10-28 · v2】出处行（报告文件名 + 日期）默认收起：
                        它在 25 行里各占一行、信息量却是"审计用"，把主因压得更长。
                        折断成 `<details>` 后行高平均降 ~18px，点开仍是原文。
                        ⚠️ 文案不变：空字符串仍按约定标「出处缺失（报告已不在工作区）」。 */}
                    <details className="lg-prov">
                      <summary>出处</summary>
                      <span>
                        {r.report ? '报告 ' + r.report.replace(/^reports\//, '') : '出处缺失（报告已不在工作区）'}
                        {r.date ? ' · ' + r.date : ''}
                      </span>
                    </details>
                  </td>
                </tr>
              ))}
              {!shown.length ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', color: 'var(--text-faint)', padding: 18 }}>
                    无数据
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      {/* ───── 风险层判决（不是因子，是"风控参数怎么定"的判决） ───── */}
      <div className="panel">
        <h3 className="panel-title">
          <span className="bar" />
          风险层判决
          <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 400, color: 'var(--text-faint)' }}>
            不改选股、只改仓位与止损 —— 但同样必须有出处
          </span>
        </h3>
        {RISK_LEDGER.map((r) => (
          <div key={r.id} style={{ marginTop: 10, fontSize: 13, lineHeight: 1.8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <b style={{ color: 'var(--text)' }}>情绪档位 → 风控预算自适应</b>
              <span
                className="chip chip-ok"
                style={{ fontSize: 12, padding: '2px 9px' }}
              >
                已接入引擎
              </span>
              <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>{r.date}</span>
            </div>
            <div style={{ marginTop: 4 }}>
              <span style={{ color: 'var(--text-dim)' }}>落地：</span>
              <Md text={r.use} />
            </div>
            <div style={{ marginTop: 4 }}>
              <span style={{ color: 'var(--text-dim)' }}>实测：</span>
              <Md text={r.evidence} />
            </div>
            <div style={{ marginTop: 4, color: 'var(--warn)' }}>
              <span style={{ color: 'var(--text-dim)' }}>限制：</span>
              <Md text={r.limit} />
            </div>
            <div style={{ marginTop: 4, color: 'var(--text-faint)', fontSize: 12 }}>
              证据：<code>{r.report}</code> · 二维复核 <code>scripts/probe-regime2.mjs</code> ·
              接线断言 <code>scripts/probe-regime-ui.mjs</code>（三支脚本均可随时复现）
            </div>
          </div>
        ))}
      </div>

      {/* ───── 已否决的研究方向 ───── */}
      <div className="panel">
        <h3 className="panel-title">
          <span className="bar" style={{ background: 'var(--warn)' }} />
          已否决的研究方向
          <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 400, color: 'var(--text-faint)' }}>
            试过、走死了 —— 再想试之前先看这里
          </span>
        </h3>
        <div className="table-wrap" style={{ marginTop: 8 }}>
          <table className="lg-table">
            <thead>
              <tr>
                <th style={{ textAlign: 'left' }}>方向</th>
                <th style={{ textAlign: 'left' }}>判决</th>
                <th style={{ textAlign: 'left' }}>为什么</th>
              </tr>
            </thead>
            <tbody>
              {REJECTED_TRACKS.map((t) => (
                <tr key={t.name}>
                  <td style={{ textAlign: 'left', fontWeight: 600, whiteSpace: 'nowrap' }}>{t.name}</td>
                  <td style={{ textAlign: 'left', whiteSpace: 'nowrap', color: 'var(--warn)' }}>{t.verdict}</td>
                  <td style={{ textAlign: 'left', whiteSpace: 'normal' }}><Md text={t.why} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="panel-desc" style={{ marginTop: 8, marginBottom: 0 }}>
          出处详见 <code>FACTOR-REGISTRY.md</code>（211KB，本页只摘判决，不替代原文）。
        </p>
      </div>
    </div>
  );
}
