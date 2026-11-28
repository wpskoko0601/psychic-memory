/* 风控页 —— 「算你能亏多少」：今天这几只各买多少股、打止损亏多少。
 *
 * 【这一页为什么存在】用户（2026-10-01）的真实问题：
 *   「面对这么多股票，在有限资金内我不可能全部去买，肯定会去挑几个，这个挑的策略和动作如何做到完美」。
 *   前面几轮验证已经给出答案：**从合格候选里再挑，跑不赢闭眼全买**（超额 −0.11%/笔），
 *   所以"挑得更准"这条路走到头了。能真正改善结果的只剩一件事：**把仓位和止损管住**。
 *   这一页就是那件事 —— 它不承诺赚钱，它保证"一次判断失误不致命"。
 *
 * 【与荐股页的关系（唯一真源）】候选名单与价位全部来自荐股页交接的 `picks`（见 context.tsx）。
 *   本页**自己不选股、自己不算止损价**，只做三件事：
 *   ① 按风控规则把每只该买多少钱/多少股算出来（lib/risk.ts，全项目唯一定义）
 *   ② 把"这一笔最多亏多少""总共最多亏多少"摆在明面上
 *   ③ 让用户改规则并立刻看到结果变化
 *
 * 【诚实线（本项目铁律）】
 *   - 这一页的所有数字**都不依赖信号准不准** —— 止损幅度、仓位占比是纯算术。
 *   - 「最大亏损」是理想值：A 股跌停卖不出去时实际亏损会突破止损线。这句话必须写在界面上。
 *   - 不写"预计收益"，因为收益不可预测。只写风险。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../context';
import { useMarket } from '../../data/store';
import { fetchQuote } from '../../data/api';
import {
  auditRules,
  DEFAULT_RISK_RULES,
  planBuys,
  singleTradeShares,
  toManualCandidates,
  type BuyPlan,
  type RiskRules
} from '../../lib/risk';
import {
  REGIME_CN,
  REGIME_ICON,
  budgetAdjustNote,
  regimeSummary,
  confirmBadge,
  type RegimeOverride
} from '../../lib/regimeConfig';
import { useRegime } from '../../lib/useRegime';
import { capitalBase, capitalBaseText, setCapitalBase, useCapitalBase, DEFAULT_CAPITAL_BASE } from '../../lib/humanize';
import { LoadingState } from '../common/LoadingState';
import { RULES_KEY, OVERRIDE_KEY, loadRules, saveRules, yuan, wan } from './riskRules';
import { NumField, PlanTable } from './PlanTable';
import { RiskRegimeEditor } from './RiskRegimeEditor';

export function RiskPanel() {
  const { picks, riskList, openStock } = useApp();
  const { stocks, status } = useMarket();
  const [rules, setRules] = useState<RiskRules>(() => loadRules());

  /* ══ 档位自适应（2026-10-12 加）═════════════════════════════════════
   * 【与旧行为的唯一差别】风控参数不再"一填永逸"，而是**跟着市场档位走**。
   *   · 档位来自 `useRegime()`（全项目唯一来源，与荐股页共用一套防抖记忆）
   *   · `applyRegime` **只改三个字段**（单只上限/最多持有/总风险预算），
   *     `capital`（本金）与 `stopLossPct`（止损幅度）**一律不动** —— 见 regimeConfig.ts
   *   · 用户一旦手动改过某个字段 → 记为"覆盖"，**该字段不再被档位覆盖**（尊重用户），
   *     档位变化时覆盖自动失效（`applyRegime` 内部按档位对齐判断）。
   *
   * ⚠️ **不改出票行为** —— 冰点档该不该出票是另一件事（见 regimeConfig.ts 的 emitStocks 注释），
   *   本页只调风控预算。 */
  const regimeInfo = useRegime();
  const regime = regimeInfo.effective;
  /* 生效档的预算对象：**来自 `currentRegime()`**，不是本页另查 REGIME_MAP。
   * ⚠️ 本页只许"读"，不许"判" —— 判档的唯一入口是 `currentRegime()`（甲方 2026-10-13 立规）。 */
  const budget = regimeInfo.budget;

  /* 【卡111 P0-1】本金唯一真源是 `ss_capital_base`：别处（另一个标签页）改了，本页跟手。
   *   ⚠️ 只在**不一致**时写回，避免无谓 setState 循环。 */
  const capitalNow = useCapitalBase();
  useEffect(() => {
    if (Math.abs(rules.capital - capitalNow) < 1e-6) return;
    const next = { ...rules, capital: capitalNow };
    setRules(next);
    saveRules(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capitalNow]);

  /** 手动覆盖记录：{ keys, regime, at } */
  const [override, setOverride] = useState<RegimeOverride | null>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(OVERRIDE_KEY) || 'null');
      return v && Array.isArray(v.keys) ? (v as RegimeOverride) : null;
    } catch {
      return null;
    }
  });

  /* 档位一变，把「档位该定的那三个字段」写回 rules（用户已覆盖的字段不写）。
   * 【为什么写回而不是只在计算时套用】用户看到的输入框数字必须与算出来的结果一致 ——
   *   否则会出现"框里显示 15%、表格按 20% 算"，那是本项目铁律级错误。
   * 【卡111 P0-3】依赖从「只有 regime」改成「regime + 三个预算数值」：
   *   卡2 的情绪分位曲线会在**同一档位内**微调预算（7.2% / 7.3% 这种）——
   *   只看 regime 的话风控页会一直停在进入本页那一刻的旧值，与荐股页/结论卡差 0.1 个点。
   *   现在预算一变就跟手，三处显示同一个数。 */
  useEffect(() => {
    const b = budget;
    const ovKeys = override && override.regime === regime ? override.keys : [];
    const patch: Partial<RiskRules> = {};
    if (!ovKeys.includes('maxPerStock') && rules.maxPerStock !== b.maxPerStock) patch.maxPerStock = b.maxPerStock;
    if (!ovKeys.includes('maxPositions') && rules.maxPositions !== b.maxPositions) patch.maxPositions = b.maxPositions;
    if (!ovKeys.includes('maxTotalRisk') && rules.maxTotalRisk !== b.maxTotalRisk) patch.maxTotalRisk = b.maxTotalRisk;
    if (Object.keys(patch).length === 0) return;
    const next = { ...rules, ...patch };
    setRules(next);
    saveRules(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regime, budget.maxPerStock, budget.maxPositions, budget.maxTotalRisk]);

  const update = (patch: Partial<RiskRules>) => {
    /* 【卡111 P0-1】本金写回唯一真源（ss_capital_base）并广播 ⇒ 结论卡的「≈最多亏」同刻重算 */
    const realPatch = patch.capital !== undefined ? { ...patch, capital: setCapitalBase(patch.capital) } : patch;
    const next = { ...rules, ...realPatch };
    setRules(next);
    saveRules(next);
    /* 用户手动改了「档位该管」的字段 → 记覆盖（尊重用户，但留痕）。
     * ⚠️ `capital` / `stopLossPct` 不在档位管辖范围，改它们**不算覆盖**。 */
    const b = budget;
    const touched: (keyof typeof b)[] = [];
    if (realPatch.maxPerStock !== undefined && Math.abs(realPatch.maxPerStock - b.maxPerStock) > 1e-9) touched.push('maxPerStock');
    if (realPatch.maxPositions !== undefined && realPatch.maxPositions !== b.maxPositions) touched.push('maxPositions');
    if (realPatch.maxTotalRisk !== undefined && Math.abs(realPatch.maxTotalRisk - b.maxTotalRisk) > 1e-9) touched.push('maxTotalRisk');
    if (touched.length === 0) return;
    const prevKeys = override && override.regime === regime ? override.keys : [];
    const keys = Array.from(new Set([...prevKeys, ...touched]));
    const rec: RegimeOverride = { keys, regime, at: Date.now() };
    setOverride(rec);
    try { localStorage.setItem(OVERRIDE_KEY, JSON.stringify(rec)); } catch { /* 静默 */ }
  };

  /** 「跟随档位」= 清掉覆盖，三个字段回到档位默认 */
  const followRegime = () => {
    setOverride(null);
    try { localStorage.removeItem(OVERRIDE_KEY); } catch { /* 静默 */ }
    const b = budget;
    const next = { ...rules, maxPerStock: b.maxPerStock, maxPositions: b.maxPositions, maxTotalRisk: b.maxTotalRisk };
    setRules(next);
    saveRules(next);
  };

  /** 当前生效的覆盖字段（档位不匹配的旧记录自动失效） */
  const overrideKeys = override && override.regime === regime ? override.keys : [];

  const warnings = useMemo(() => auditRules(rules), [rules]);

  /* ── 手动名单的现价 ──
   * 手动加的票不在荐股名单里，价格得自己找。优先用全市场列表（store 每 10/60 秒轮询，
   * 覆盖约 5000 只，正常都能命中）；只有"全市场列表还没加载完/停牌/新股不在列表"时才单独补拉一次。 */
  const [extra, setExtra] = useState<Record<string, { name: string; price: number }>>({});
  const askedRef = useRef<Set<string>>(new Set());

  const manualRows = useMemo(() => {
    const byCode = new Map(stocks.map((s) => [s.code, s]));
    return riskList.codes.map((c) => {
      const s = byCode.get(c);
      const e = extra[c];
      const price = s && Number.isFinite(s.price) && s.price > 0 ? s.price : e?.price ?? NaN;
      const name = s?.name || e?.name || c;
      return { code: c, name, price };
    });
  }, [riskList.codes, stocks, extra]);

  useEffect(() => {
    const missing = riskList.codes.filter(
      (c) => !Number.isFinite(manualRows.find((m) => m.code === c)?.price ?? NaN) && !askedRef.current.has(c)
    );
    if (missing.length === 0) return;
    missing.forEach((c) => askedRef.current.add(c));
    let alive = true;
    (async () => {
      try {
        const map = await fetchQuote(missing);
        if (!alive) return;
        const patch: Record<string, { name: string; price: number }> = {};
        for (const [k, v] of map) {
          if (typeof v.price === 'number' && v.price > 0) patch[k] = { name: v.name || k, price: v.price };
        }
        if (Object.keys(patch).length > 0) setExtra((prev) => ({ ...prev, ...patch }));
      } catch {
        /* 补拉失败 → 该行显示"没有可用价格"，不伪造 0 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [riskList.codes, manualRows]);

  /* ── 两份名单分开算，但**共用同一笔钱**──
   * 【为什么分开算、又要合计】用户原话：「手动和荐股分开」——展示上分两块，用户能分清
   *   "哪些是它挑的、哪些是我自己要算的"。
   *   但**资金和风险预算是同一个池子**：如果两块各按满仓 20 万算，合起来就是 40 万，
   *   总风险直接翻倍 —— 那才是真正会亏钱的地方。所以：先算荐股名单，剩余的
   *   钱与风险预算再给手动名单。顺序固定（荐股优先），否则同一份名单每次刷新结果都在变。 */
  const picksCand = useMemo(
    () => picks.map((p) => ({ code: p.code, name: p.name, price: p.price, stopLoss: p.stopLoss })),
    [picks]
  );
  const manualCand = useMemo(() => toManualCandidates(manualRows, rules), [manualRows, rules]);

  const picksPlan = useMemo(() => planBuys(picksCand, rules), [picksCand, rules]);
  // 手动名单接着荐股名单剩下的额度算：把已用资金/风险从预算里扣掉
  const manualPlan = useMemo(() => {
    const leftCash = rules.capital - picksPlan.usedCapital;
    const leftRisk = rules.capital * rules.maxTotalRisk - picksPlan.totalRisk;
    const sub = planBuys(manualCand, {
      ...rules,
      capital: Math.max(0, leftCash),
      maxTotalRisk: rules.capital > 0 ? Math.max(0, leftRisk) / rules.capital : 0
    });
    return sub;
  }, [manualCand, rules, picksPlan]);

  const usedCapital = picksPlan.usedCapital + manualPlan.usedCapital;
  const totalRisk = picksPlan.totalRisk + manualPlan.totalRisk;
  const cashLeft = rules.capital - usedCapital;
  const riskLeft = rules.capital * rules.maxTotalRisk - totalRisk;
  const busiest = Math.max(rules.maxTotalRisk, 0.01);
  const riskUsedPct = (totalRisk / (rules.capital * busiest)) * 100;
  const totalBuyable =
    picksPlan.plans.filter((p) => p.affordable).length + manualPlan.plans.filter((p) => p.affordable).length;

  return (
    <div className="risk-page v2-scope">
      {/* ⚠️ 行情没就绪时**只加一条非阻断提示**，不整页换骨架（任务11-B）：
       *   本页大部分内容（规则、本金、总账）来自本地设置，**不该被行情加载挡住**；
       *   但「名单一 · AI 荐股给的」依赖行情跑出来的候选，行情没到时那张表必然是空的 ——
       *   不说一句的话，用户会以为自己的名单丢了。 */}
      {status !== 'live' && (
        <LoadingState
          state="refreshing"
          text={
            status === 'error'
              ? '行情没取到（行情源不可达或被网络限制），「名单一」的候选暂时算不出来。'
              : '行情加载中，「名单一」的候选稍后自动带过来（不用去点「AI 荐股」）。'
          }
        />
      )}

      {/* ── 标题与一句话定位 ── */}
      <div className="panel" style={{ marginTop: 0 }}>
        <div className="panel-title">
          <span className="bar" />
          仓位与止损（风控）
        </div>
        <div className="panel-desc" style={{ marginBottom: 8 }}>
          算你能亏多少：每只买多少股、止损放哪、这批一起买最多亏多少。
        </div>

        <RiskRegimeEditor
          regimeInfo={regimeInfo} regime={regime} budget={budget} overrideKeys={overrideKeys}
          followRegime={followRegime} update={update} warnings={warnings} rules={rules}
          setOverride={setOverride} setRules={setRules}
        />
      </div>

      {/* ── 总账：这一批最多亏多少 ── */}
      <div className="panel">
        <div className="panel-title">
          <span className="bar" />
          这一批的总账
        </div>
        <div className="verify-grid" style={{ marginTop: 8 }}>
          <div className="verify-card">
            <div className="verify-title">按上面的规则，今天能开 {totalBuyable} 只仓</div>
            <div className="verify-body">
              <div className="verify-row">
                <span>要动用的钱</span>
                <b>
                  {yuan(usedCapital)} 元（占总资金 {((usedCapital / rules.capital) * 100).toFixed(1)}%）
                </b>
              </div>
              <div className="verify-row">
                <span>还留在手上</span>
                <b>{yuan(cashLeft)} 元</b>
              </div>
              <div className="verify-row">
                <span title="两只名单的票全部同时打到止损，一共亏多少">全部打止损共亏</span>
                <b className={totalRisk > rules.capital * rules.maxTotalRisk + 0.01 ? 'down' : ''}>
                  {yuan(totalRisk)} 元（占总资金 {(totalRisk / rules.capital * 100).toFixed(2)}%）
                </b>
              </div>
              <div className="verify-note">
                风险预算 {yuan(rules.capital * rules.maxTotalRisk)} 元，还剩 {yuan(riskLeft)} 元可用。
                两只名单共用这笔预算（见下方说明）。
              </div>
            </div>
          </div>

          <div className="verify-card">
            <div className="verify-title">为什么只开 {totalBuyable} 只</div>
            <div className="verify-body">
              <div style={{ fontSize: 13, lineHeight: 1.75 }}>
                真正卡住只数的不是「最多 {rules.maxPositions} 只」，而是
                <b> 总风险预算 {yuan(rules.capital * rules.maxTotalRisk)} 元</b>。
                预算用完就停止开新仓。
              </div>
              {/* 【卡098 活4】两段 >40 字的口径说明收进折叠角（原文一字未改，只挪位置）。
                  为什么收：这两段解释的是"规则为什么这么定"，属于**第二遍读**才需要的东西；
                  摊在卡面上会把「能开几只 / 会亏多少」这两个要决策的数字推下去。 */}
              <details className="risk-how">
                <summary>怎么算的</summary>
                <div className="verify-note">
                  这是刻意的：先保证"全错也只亏 {Math.round(rules.maxTotalRisk * 100)}%"，再谈分散。
                  想开更多只，就把「总风险预算」调高，或把「单笔止损」调窄。
                </div>
                <div className="verify-note" style={{ color: 'var(--warn)' }}>
                  两份名单共用同一笔钱和同一笔风险预算。先算「荐股名单」，剩下的额度再给「我的名单」
                  —— 两张表各自按满仓 {wan(rules.capital)} 算，总风险会直接翻倍。
                </div>
              </details>
            </div>
          </div>
        </div>

        {/* 风险预算仪表（设计基线 §3.6：半环 SVG 仪表，替换原平条）——
         *   数据同源：riskUsedPct / totalRisk / rules 三件都是上面既有口径，纯展示零新计算。
         *   色：>95% 才转红（涨色=危险信号，与原平条同一判据），其余信息蓝。 */}
        <div className="risk-gauge-row">
          <svg
            className="risk-gauge"
            viewBox="0 0 200 112"
            role="img"
            aria-label={'总风险预算已用 ' + riskUsedPct.toFixed(1) + '%'}
          >
            <path d="M 20 100 A 80 80 0 0 1 180 100" className="risk-gauge-track" pathLength={100} />
            <path
              d="M 20 100 A 80 80 0 0 1 180 100"
              className={'risk-gauge-arc' + (riskUsedPct > 95 ? ' hot' : '')}
              pathLength={100}
              strokeDasharray={Math.min(100, Math.max(0, riskUsedPct)) + ' 100'}
            />
            <text x="100" y="86" textAnchor="middle" className="risk-gauge-num">
              {riskUsedPct.toFixed(1)}%
            </text>
            <text x="100" y="106" textAnchor="middle" className="risk-gauge-label">
              总风险预算已用
            </text>
          </svg>
          <div className="risk-gauge-facts">
            <div>
              <span>已用（全部打止损共亏）</span>
              <b>{yuan(totalRisk)} 元</b>
            </div>
            <div>
              <span>预算</span>
              <b>{yuan(rules.capital * rules.maxTotalRisk)} 元</b>
            </div>
            <div>
              <span>剩余可用</span>
              <b>{yuan(riskLeft)} 元</b>
            </div>
          </div>
        </div>

        {/* 持仓集中度卡（设计基线 §3.6「集中度警示卡，金黄仅此处」）——
         *   口径全部来自既有真源：单只上限/只数/计划只数/rules 本尊 + auditRules 体检结果，
         *   不新增任何阈值；有体检提示时才转金黄（本页金黄=风险提示语义，与全站规矩一致）。 */}
        <div
          className={
            'risk-conc' +
            /* 【最终版 CSS 指令 第二步5】甲方类名 .alert-box：左 3px 黄线 + 极淡黄底，
               由甲方原话的 .alert-box 规则直接命中，不再靠 .warn 兜。 */
            (warnings.length > 0 ? ' warn alert-box' : '')
          }
        >
          <div className="risk-conc-head">
            <b>持仓集中度</b>
            {warnings.length > 0 ? (
              <span className="risk-conc-badge">需检查</span>
            ) : (
              <span className="risk-conc-badge is-ok">规则正常</span>
            )}
          </div>
          <div className="risk-conc-facts">
            <div>
              <span>单只仓位上限</span>
              <b>{Math.round(rules.maxPerStock * 100)}%</b>
            </div>
            <div>
              <span>最多持有</span>
              <b>{rules.maxPositions} 只</b>
            </div>
            <div>
              <span>今天计划开仓</span>
              <b>{totalBuyable} 只</b>
            </div>
            <div>
              <span title="单只上限 × 最多持有：低于 100% 说明按规则永远不满仓（可能是有意留余量）">
                满仓覆盖
              </span>
              <b>{Math.round(rules.maxPerStock * rules.maxPositions * 100)}%</b>
            </div>
          </div>
          {warnings.length > 0 && (
            /* 【2026-10-28 · v2】同一句诊断原来在这里又整段印一遍（参数区上方已经印过），
               一屏两遍同样的字，读者会以为系统在报两个不同的问题。
               ⇒ 这里只留"有几条"，具体原因回到参数区看（那里紧挨着出问题的输入框）。 */
            <div className="risk-conc-msg">
              有 {warnings.length} 条规则需要核对 —— 具体原因见上方参数区。
            </div>
          )}
        </div>
      </div>

      {/* ── 名单一：AI 荐股（自动带过来） ── */}
      <PlanTable
        title="名单一 · AI 荐股给的（自动带过来）"
        desc="名单和价位都来自「AI 荐股」，两页用的是同一份数字，不会打架。股数都按 A 股规矩向下取整到 100 股（整手）。表里两个股数看仔细：「单笔建议股数」是单看这一只该买多少（每只有候选的票都会给）；「本次可买股数」是这批票一起买、它实际能开多少 —— 受总资金与总风险预算的累计约束，预算被前面的票用掉后可能开不出来。"
        plans={picksPlan.plans}
        tagOf={(code) => picks.find((x) => x.code === code)?.tag}
        rules={rules}
        emptyText={
          status === 'live'
            ? '当前没有候选，「单笔建议股数」与「本次可买股数」两列都不计算 —— 先去「AI 荐股」跑一次，名单会自动带过来。'
            : '行情还没就绪，候选名单稍后自动带过来（不用去点「AI 荐股」，见上方提示）。'
        }
        onOpen={(code) => {
          const s = stocks.find((x) => x.code === code);
          if (s) openStock(s);
        }}
      />

      {/* ── 名单二：我自己加的 ── */}
      <PlanTable
        title="名单二 · 我自己加的"
        desc={
          '这些票是你自己在「全市场」搜到它、点开个股页面，再点「◈ 加风控」加进来的。' +
          '买入价用现价、止损价按你设的「单笔止损 ' + Math.round(rules.stopLossPct * 100) + '%」自动算。' +
          '「单笔建议股数」是单看这一只该买多少；「本次可买股数」是接着荐股名单剩下的额度，这只实际能开多少。' +
          '想加票：去「全市场」搜到它、点开它，在「☆ 加自选」旁边点「◈ 加风控」。'
        }
        plans={manualPlan.plans}
        tagOf={() => undefined}
        rules={rules}
        emptyText="当前没有自己加的票，「单笔建议股数」与「本次可买股数」两列都不计算 —— 去「全市场」搜到想算的股票、点开它，在「☆ 加自选」旁边点「◈ 加风控」。"
        onOpen={(code) => {
          const s = stocks.find((x) => x.code === code);
          if (s) openStock(s);
        }}
        headerExtra={
          riskList.codes.length > 0 ? (
            <button
              className="btn btn-sm"
              onClick={() => riskList.clear()}
              title="把「我的名单」清空（不影响荐股名单）"
            >
              清空我的名单（{riskList.codes.length}）
            </button>
          ) : null
        }
      />

      {/* ── 必须说清的局限（诚实线）
          087：整块改原生 <details> 默认收起（同 085/086 款），折叠态标题留「务必看」+ 首次使用角标；
          正文一字未删，只是默认不展开 ── */}
      <details className="panel tj-boundary risk-boundary">
        <summary className="panel-title">
          <span className="bar" />
          这几个数字的边界
        </summary>
        <div style={{ fontSize: 12, lineHeight: 1.85, color: 'var(--text-dim)' }}>
          <div>
            · <b style={{ color: 'var(--text)' }}>「跟随档位」是怎么定的，依据是什么。</b>
            三个参数按全市场上涨占比分五档自动取值 —— 依据是逐笔回测：1996-08~2026-08 共 10.5 万笔，
            按档位统计「相对同池闭眼买一篮子」的超额。实测结果和直觉相反：
            市场越冷超额越高（冰点 +1.9pp），越热越低（亢奋 −1.4pp），跨度 3.3pp。
            ⇒ 所以现在是「冷的时候敢拿、热的时候收手」。
            <b style={{ color: 'var(--warn)' }}>注意这是「相对超额」，不是「能赚钱」</b> ——
            冰点期闭眼买的绝对收益大概率还是负的，只是比基准跌得少。
          </div>
          <div>
            · <b style={{ color: 'var(--text)' }}>「亏到止损亏多少」是理想值。</b>
            A 股跌停时卖不出去，实际亏损会突破止损线。上面的单只仓位上限（{Math.round(rules.maxPerStock * 100)}%）
            留的就是这个余量。
          </div>
          <div>
            · <b style={{ color: 'var(--text)' }}>这页不提高胜率。</b>
            本产品的技术面信号经回测没有超额收益（跑不赢同池闭眼买一篮子），
            所以这里的规则只做一件事：让你能一直留在场上，等到真正有把握的那次。
          </div>
          <div>
            · <b style={{ color: 'var(--text)' }}>手续费与印花税没有计入。</b>
            单笔往返成本约 0.2%（卖出印花税 0.05% + 双边佣金），按你实际券商的费率再算。
            <span style={{ color: 'var(--text-faint)' }}>
              {' '}另有历史记录<b>已扣</b>成本：研究线回测按 0.16%、池化回测按 0.202% —— 四个数口径不同，
              <b>不可互换</b>（口径表见 lib/costProfile.ts）。
            </span>
          </div>
          <div>
            · <b style={{ color: 'var(--text)' }}>买入价是参考价，不是保证成交价。</b>
            回踩低吸的单子可能等不到成交，那就没有持仓，也就不承担风险 —— 这不算坏事。
          </div>
        </div>
      </details>

      {/* 总资金合理性 */}
      <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-faint)', textAlign: 'center' }}>
        规则自动保存在本机浏览器，下次打开还在 · 当前总资金 {wan(rules.capital)} 元
      </div>
    </div>
  );
}
