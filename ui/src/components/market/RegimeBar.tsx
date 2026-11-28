/**
 * RegimeBar.tsx —— 情绪档位进度条（2026-10-12 建 · 2026-10-13 改成只收一个 info）
 *
 * 【为什么加这个条】
 * 原来只用一个 chip 显示「情绪冰点期 · 上涨占比 22% · 涨停 44 家」——
 * 信息是**离散**的，用户看不出"离下一档还有多远"，也不知道档位会带来什么后果。
 *
 * 这个条做三件事：
 *   ① 把五档画成一条线，**当前位置高亮** ⇒ 一眼看出冷热程度与距边界多远
 *   ② 把**每档对应的风控预算**写在刻度下面 ⇒ 档位不再是抽象名词，而是具体数字
 *   ③ 与风控页**同一映射表**（`REGIME_MAP`）⇒ 两页永远不会打架
 *
 * ⚠️ 图中不出现任何"买卖建议"字样 —— 只陈述"当前档位"与"该档位的风控参数"。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【2026-10-13 甲方立规：本组件**只收一个 info**，不许一个个传字段】
 *
 * 旧写法收 6 个 props（`regime` / `upRatio` / `ready` / `pendingRaw` / `pendingDays` / `daysNeeded`），
 * 调用方要**逐个对齐**；风控页又是另一套取法 ⇒ 两页**各自解释同一份状态**，
 * 只要有一处取错就成"两页打架"（2026-10-13 实抓）。
 *
 * ⇒ 现在只收 `info: CurrentRegime`（= `currentRegime()` 的返回值，两页同一个对象），
 *   props 从 6 个降到 1 个 ⇒ **没有"取错字段"的空间**了。
 *   ⚠️ **不许在这里重算任何一项**（阈值/天数/预算），一律用 `info.*`。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【2026-10-12 甲方实抓的文案事故 —— 这行字骗过人，别再改回去】
 *
 * 甲方原话：「当前 发酵期 · 全市场上涨占比 21.9% · 风险预算自动降为 5% / 不对啊！！
 *   21.9% 明明 < 30%，该判 ❄️冰点期（8%风险），但页面标着"发酵期"…文案必须显示
 *   "降级确认中（1/2天）"，不能直接写"当前发酵期"，不然用户会误读风险档位！」
 *
 * 根因是 **`replayRegime` 的锚点**（已修，见 `regimeConfig.ts`），但**这个条也有责任**：
 * 修前它只有"档位格的小条变个色"，**一个字都没说"在等确认"** ⇒ 用户看到的只有
 * 「当前 发酵期」这句**断言**，没有任何线索表明它其实是"还没切过去"。
 *
 * ⇒ 本组件现在**三种状态分三种写法**（可以再改文案，但不许合并成一句）：
 *   · `!ready`（行情样本不足）：明说**数据不够、还没判**，不报档位
 *   · `pending`（防抖中间态）：先报**今日应为哪一档**，再报**当前暂按哪一档记账**
 *   · 正常：才允许出现「当前 X」这种断言式文案
 */
import {
  REGIME_CN,
  REGIME_MAP,
  REGIME_ORDER,
  budgetAdjustNote,
  confirmBadge,
  type Regime,
  type RegimeBudget,
  type CurrentRegime
} from '../../lib/regimeConfig';

/** 各档的上涨占比区间（与 `currentRegime` 阈值一致，仅用于标注刻度） */
const RANGE_CN: Record<Regime, string> = {
  freeze: '<30%',
  repair: '30–45%',
  warm: '45–60%',
  hot: '60–75%',
  froth: '≥75%'
};

/** 该档总风险预算的百分数（只读 REGIME_MAP，不另写数字） */
const pct = (r: Regime) => Math.round(REGIME_MAP[r].maxTotalRisk * 1000) / 10;

/**
 * 预算对象 → 百分数。
 * ⚠️ 界面上出现的**生效预算/理论预算**一律走这里，且对象必须来自 `info.budget` /
 *   `info.theoryBudget`（`currentRegime()` 给的），**不是页面上另查 REGIME_MAP**。
 */
const pctOf = (b: RegimeBudget) => Math.round(b.maxTotalRisk * 1000) / 10;
export function RegimeBar({ info }: { info: CurrentRegime }) {
  /* ⚠️ 以下全部来自 `info`（= `currentRegime()` 的输出），本组件**一个数字都不自己算**。 */
  const { ready, effective, theoretical, pending, upRatio, budget, theoryBudget } = info;
  /* 【卡101 第1项】自适应说明：基础（档位表）≠ 生效（情绪分位曲线）时才有内容 */
  const adjustNote = budgetAdjustNote(info);

  return (
    <div style={{ marginTop: 6 }}>
      {/* 五档一排（`.regime-row` 在 styles.css：桌面 5 等分列 / ≤620px 改 3 列 ⇒ 3+2 两行） */}
      <div className="regime-row">
        {REGIME_ORDER.map((r, i) => {
          const active = r === effective && ready;
          const pend = pending === r && !active;
          return (
            /* className（2026-10-16 视觉活力卡 · 本组件唯一改动 = 加类名，零逻辑/零文案/零数字）：
             *   `regime-cell--on` 只挂在**生效档**（`active` = `effective` 且 ready）上 ——
             *   预告（pending/⏳）不加 ⇒ 换挡高亮只在防抖确认生效那刻播一次（styles.css 靠
             *   animation-name 从 none 切换来重播，见 `.regime-cell--on` 注释）。 */
            <div key={r} className={'regime-cell' + (active ? ' regime-cell--on' : '')}>
              <div
                className="regime-dot"
                style={{
                  height: 4,
                  borderRadius: 2,
                  background: active ? 'var(--accent)' : pend ? 'var(--warn)' : 'var(--border-light)',
                  transition: 'background .2s'
                }}
              />
              <div
                className="regime-name"
                style={{
                  marginTop: 5,
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: active ? 'var(--text)' : 'var(--text-faint)',
                  fontWeight: active ? 700 : 400
                }}
                title={
                  REGIME_CN[r] + '（上涨占比 ' + RANGE_CN[r] + '）：单只上限 ' +
                  Math.round(REGIME_MAP[r].maxPerStock * 100) + '% · 最多 ' + REGIME_MAP[r].maxPositions +
                  ' 只 · 总风险预算 ' +
                  /* 生效档显示**实际生效值**（可能被情绪分位曲线压过），其余档仍发表值 */
                  (active ? pctOf(budget) : pct(r)) + '%' +
                  (active && adjustNote ? '（' + adjustNote + '）' : '')
                }
              >
                {REGIME_CN[r]}
                {active && <span style={{ color: 'var(--accent)', marginLeft: 3 }}>◀</span>}
                {pend && <span style={{ color: 'var(--warn)', marginLeft: 3 }}>⏳</span>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-faint)', fontVariantNumeric: 'tabular-nums' }}>
                {RANGE_CN[r]}
                <br />
                {/* 【卡101 第1项】生效档这一格报**最终生效值**（5.4%），与正文、风控页三处同数；
                    其余四档仍报档位表值（那不是"当前取值"，不存在打架问题）。 */}
                {active ? pctOf(budget) : pct(r)}% 风险
              </div>
            </div>
          );
        })}
      </div>

      {/* 【卡101 第1项】档位表旁的小字：生效值被情绪分位曲线调过时，把两个数一起说清。
          只在两者不一致时出现（曲线正好落在档位表值时没有这句话，不制造噪音）。 */}
      {adjustNote && (
        <div className="regime-note" style={{ marginTop: 4, fontSize: 12, color: 'var(--text-faint)' }}>
          {adjustNote}
        </div>
      )}

      <div style={{ marginTop: 6, fontSize: 12, color: 'var(--text-dim)', lineHeight: 1.7 }}>
        {!ready ? (
          /* 状态一：行情还没到 —— ⚠️ 不许报档位（那时档位是"样本不足兜底"的 warm，不是判定结果） */
          <span>
            档位待判定：行情样本还不够，暂不给档位与风控取值（
            <span style={{ color: 'var(--text-faint)' }}>风控页三个参数先按你当前值不变</span>）
          </span>
        ) : pending ? (
          /* 状态二：防抖中间态 —— 必须**先说应为哪档，再说暂按哪档**。
           * ⚠️ 这一支不许出现"当前 X"这种断言（那正是甲方 2026-10-12 抓到的误读来源）。
           * ⚠️「生效档 + 降级确认中（第N天/需M天）」这句话由 `confirmBadge(info)` 统一产出，
           *   **两个页面必须用同一个函数**，不许各自拼一句（拼法一不同就又成"两页打架"）。 */
          <span style={{ color: 'var(--warn)' }}>
            <b>{confirmBadge(info)}</b>
            {' '}今日上涨占比 <b>{upRatio.toFixed(1)}%</b> ⇒ 应为{' '}
            <b>{REGIME_CN[theoretical]}</b>
            （总风险预算 {pctOf(theoryBudget)}%）· 防抖要求连续 <b>{info.daysNeeded}</b> 天确认，现在第{' '}
            <b>{info.pendingDays}</b> 天 ⇒ <b>未满之前仍按 {REGIME_CN[effective]}（{pctOf(budget)}%）取值</b>
            {/* 【2026-11-10】同屏「应为高潮期 / 仍按冰点期」看着像打架：其实是两条链。
                出票纪律用今日实测档（theoretical，即时），风险预算用防抖生效档（effective）。
                不写这句，用户会以为冰点期还在出票是程序错了。 */}
            {' '}（出票按今日实测档即时判定，风险预算才走防抖，两条链不同）
          </span>
        ) : (
          /* 状态三：判定已生效，这时说"当前"才是如实陈述 */
          <span>
            当前 <b style={{ color: 'var(--text)' }}>{REGIME_CN[effective]}</b>
            {Number.isFinite(upRatio) && <span> · 全市场上涨占比 {upRatio.toFixed(1)}%</span>}
            {/* 卡2：预算显示一律走 `info.budget`（分位曲线或查表，同一来源）——
                不许用 regimeSummary(effective)（那查的是 REGIME_MAP 表），否则曲线生效时
                同屏出现两个预算数 = 又一次"两页打架"。 */}
            <span> · 风险预算自动取为 {pctOf(budget)}%</span>
          </span>
        )}
        <span style={{ color: 'var(--text-faint)' }}>
          （风控页的「单只上限 / 最多持有 / 总风险预算」按本档自动取值，越冷越敢拿、越热越收手）
        </span>
      </div>
    </div>
  );
}
