/* 荐股页证据链展示组件 —— 自 RecommendTab 拆出（P2-4，2026-10-23）。
 * 只搬 JSX 与两个纯函数，不改任何文案/口径/判据字面量（探针按字面量断言）。
 * props 一律由 RecommendTab 显式传入，组件自己不拉数据、不写 state。 */
import type { MutableRefObject } from 'react';
import type { Diagnosis } from '../../lib/recommend';
import type { GateResult } from '../../lib/gate';
import { GATE_RULE_TEXT } from '../../lib/gate';
import { HOLD_DAYS, ROUND_TRIP_COST, ymdOf, type SettleStats } from '../../lib/recSettle';
import { LOG_MAX } from '../../lib/paramLock';
import { saveLogs, type RecLog } from './recLogStore';
import { fmtPct, fmtPrice, trendClass, fmtSmart } from '../../utils/format';
import {
  summarizeDropped,
  countByFilter,
  VERIFIED_FILTERS,
  type FilterDecision
} from '../../lib/verifiedFilters';
import type { RandomControlResult } from '../../lib/randomControl';
import type { PortfolioStat } from '../../lib/portfolioBacktest';
import type { EnvState } from './recEnv';
import { BACKTEST_SCORE } from '../../data/backtestScore';

export type AggBacktest = {
  n: number; win3: number; win5: number; win10: number;
  avgR10: number; bigGain: number; samples: number
} | null;

/* 策略分析纯函数（自 RecommendTab 的 useMemo 原样搬入，输入输出逐字一致） */
export function buildStrategyReview(settle: SettleStats | null) {

const rows = settle ? settle.rows : [];
const valid = rows.filter((r) => r.state === 'settled');
const correct = valid.filter((r) => r.ret > 0);
const wrong = valid.filter((r) => r.ret < 0);
const observing = rows.filter((r) => r.state === 'holding');
const rate = settle && settle.settled.length ? settle.rate : NaN;
// 最新批次（logs 按时间倒序 → byLog[0]）
const latestPair = settle?.byLog[0] ?? null;
const latest = latestPair?.log ?? null;
const latestValid = latestPair ? latestPair.rows.filter((r) => r.state === 'settled') : [];
const latestCorrect = latestValid.filter((r) => r.ret > 0).length;
const latestObserving = latestPair
  ? latestPair.rows.filter((r) => r.state === 'holding' || r.state === 'missed').length
  : 0;
// 纠错建议（规则驱动 + 诊断数据）
const suggestions: string[] = [];
if (Number.isFinite(rate) && rate < 50) {
  suggestions.push('已结算胜率 ' + rate + '% < 50%：优先压缩高位标的，并核查低胜率信号');
}
if (settle && Number.isFinite(settle.avgRet) && settle.avgRet < 0) {
  suggestions.push(
    '扣成本后平均净收益 ' + fmtPct(settle.avgRet) + ' 为负：弱势环境已自动降档至2只+提高门槛，建议继续降仓等大盘转强'
  );
}
if (settle && Number.isFinite(settle.avgExcess) && settle.avgExcess < 0) {
  suggestions.push(
    '跑输上证 ' + fmtPct(settle.avgExcess) + '：信号有效性存疑，自动诊断将停用低胜率信号并降权弱相关因子'
  );
}
const errByTag = new Map<string, number>();
for (const r of wrong) errByTag.set(r.tag, (errByTag.get(r.tag) ?? 0) + 1);
for (const [tag, n] of errByTag) {
  const tot = valid.filter((r) => r.tag === tag).length;
  if (n >= 2 && tot >= 3) {
    suggestions.push('信号「' + tag + '」错误 ' + n + '/' + tot + ' 次（胜率不足），建议下轮诊断停用或降权');
  }
}
if (suggestions.length === 0) {
  if (valid.length === 0) {
    suggestions.push(
      '暂无可结算样本（需推荐后满 ' + HOLD_DAYS + ' 个交易日才有真实卖出价）：样本不够就不给结论，不猜。'
    );
  } else if (Number.isFinite(rate)) {
    suggestions.push('已结算 ' + valid.length + ' 笔，胜率 ' + rate + '%：维持策略并继续积累样本');
  }
}
  return { valid, correct, wrong, observing, rate, latest, latestCorrect, latestObserving, latestValid, suggestions };
}

export function buildWatchStats(codes: string[], liveMap: Map<string, { price: number; pct: number }>) {

const list = codes
  .map((c) => liveMap.get(c))
  .filter((x): x is { price: number; pct: number } => !!x);
const up = list.filter((x) => x.pct > 0).length;
const down = list.filter((x) => x.pct < 0).length;
const avgPct = list.length ? list.reduce((s, x) => s + x.pct, 0) / list.length : NaN;
  return { total: list.length, up, down, avgPct };
}


/* 事实声明条（卡098 压缩版 + 折叠原文，文案逐字保留） */
export function RecCreed() {
  return (
<div className="rec-creed">
  <span className="rec-creed-line">
    这些票是<b>筛出来的</b>、程序不知道明天涨不涨；拿四年半历史回头验过 —
    <b className="down">按这套规则买平均是亏的</b>，同池<b>闭眼乱抓反而更好</b>。
    本页只是「筛子」，不是「财神」；真要下单，先去「风控」页算你能亏多少。
  </span>
  <details style={{ marginTop: 4 }}>
    <summary
      style={{
        cursor: 'pointer',
        fontSize: 12,
        color: 'var(--text-dim)',
        userSelect: 'none',
        padding: '2px 0'
      }}
    >
      查看依据（这些数字哪来的）
    </summary>
    {/* 原文逐字保留（卡098 要求）：这三句是声明条的原始措辞，压缩后仍可追溯 */}
    <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 6, lineHeight: 1.85 }}>
      <div><b style={{ color: 'var(--warn)' }}>先看这一句：下面这些票是「它认为该买」，不是「买了会赚」。</b></div>
      <div>· 这些票是<b>筛出来的</b>：符合规则就列出来，程序不知道明天涨不涨。</div>
      <div>
        · 拿四年半历史回头验过：<b className="down">按这套规则买，平均是亏的</b>；
        同样这批股票<b>闭眼乱抓，反而更好</b>。
      </div>
      <div>· 所以本页只是「筛子」，不是「财神」。真要下单，先看「风控」页算你能亏多少。</div>
    </div>
    <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 6 }}>
      独立复现（2022-04 ~ 2026-09 · 218 个决策日 · 49190 笔信号 · 3280 只股票 · 无未来函数）：
      按这套规则买，持 5 天平均 <b className="down">−0.118%</b>（扣手续费 −0.320%），
      胜率 44.4%；同一批股票里随机抓是 +0.135%，沪深300 是 +0.038%。
      <b> 即：它挑出来的比同池随机还差，也比大盘差</b>（超额 −0.145%/5天，t ≈ −3.8，不像是偶然）。
      票池用的是今天还在的股票，退市的没算进去 —— <b>真实表现只会更差</b>。
    </div>
    <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 6 }}>
      本机扩样本复现（2024-01 ~ 2026-11 · 698 个交易日 · 302 万行 · 全市场 4721 只 · 后复权）：
      全池每日取前 5 只、持 5 天，毛超额 <b>+2.81%</b>（t = 4.57）；
      但加上「成交额分位前 50%、不含科创/北交」的可交易约束后，只剩 <b>+1.07%</b>
      （t = 2.12，净 +0.87%，胜率 51%），持 10 天 <b className="down">−1.03%</b>。
      <b> 即：可交易池上的超额很薄</b>（一年交易约 50 次，毛超额累计约 50%，扣成本与滑点后所剩更少），
      且主要来自短期反转，不是稳定 alpha。本页 2026-11-27 起已加流动性闸（只对成交额前 50% 打分），
      2026-11-28 起加择时闸（普涨日才建议出手），名单不再推那类票。
    </div>
    <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 4 }}>
      它自己代码里定的三条验收线（10日胜率≥70% / 10日均收益≥8% / 10日大涨占比≥25%），
      实际跑出来是 <b className="down">44.0% / −0.058% / 18.2%</b> —— 一条都没过。
      「无未来函数」= 测试时没有偷看后面的行情作弊，所以这些数字不能靠"事后诸葛亮"刷出来。
    </div>
  </details>
</div>

  );
}

/* 透明度：被「已验证规则」剔掉的票不能无声消失 */
export function DroppedTransparency({ dropped, running }: {
  dropped: { code: string; name: string; by: FilterDecision[] }[];
  running: boolean;
}) {
  return (
    <>
{!running && dropped.length > 0 && (
  <details style={{ marginTop: 6, fontSize: 12 }}>
    <summary style={{ cursor: 'pointer', color: 'var(--text-dim)' }}>
      {summarizeDropped(dropped)}
      <span style={{ color: 'var(--text-faint)', marginLeft: 6 }}>点开看名单与依据</span>
    </summary>
    <div
      style={{
        marginTop: 6,
        padding: '8px 10px',
        background: 'var(--bg-soft, rgba(127,127,127,0.06))',
        borderRadius: 6,
        lineHeight: 1.7
      }}
    >
      {countByFilter(dropped).map((g) => {
        const names = dropped
          .filter((d) => d.by.some((b) => b.label === g.label))
          .map((d) => d.name + '(' + d.code + ')');
        return (
          <div key={g.label} style={{ marginBottom: 6 }}>
            <div style={{ color: 'var(--text)' }}>
              <b>{g.label}</b>
              <span style={{ color: 'var(--text-dim)' }}> 本批不参与排序 {g.count} 只</span>
            </div>
            <div style={{ color: 'var(--text-dim)' }}>{names.join('、')}</div>
            <div style={{ color: 'var(--text-faint)', fontSize: 12 }}>
              依据（台账判决原文）：{g.verdict}
            </div>
            {/* 证据缺失整项隐藏，不摆「—」 */}
            {VERIFIED_FILTERS.find((f) => f.label === g.label)?.report && (
              <div style={{ color: 'var(--text-faint)', fontSize: 12 }}>
                证据：{VERIFIED_FILTERS.find((f) => f.label === g.label)?.report}
              </div>
            )}
          </div>
        );
      })}
      <div style={{ color: 'var(--text-faint)', fontSize: 12 }}>
        注：这些票只是不进入排序，不是「建议卖出」；数据缺失的票一律保留（不误杀）。
      </div>
    </div>
  </details>
)}
    </>
  );
}

/* 验证准确率面板：信号历史回测 + 实盘对账（含判定门槛/随机对照/逐笔台账/导入导出） */
export function VerifyPanel({
  aggBacktest, settle, settling, gate, rand, settleAt, logs, fileRef, portStat,
  verifyNow, exportSettleCsv, exportLogs, importLogs, setLogs
}: {
  aggBacktest: AggBacktest;
  settle: SettleStats | null;
  settling: boolean;
  gate: GateResult;
  rand: RandomControlResult | null;
  settleAt: Date | null;
  logs: RecLog[];
  fileRef: MutableRefObject<HTMLInputElement | null>;
  portStat: PortfolioStat | null;
  verifyNow: () => void;
  exportSettleCsv: () => void;
  exportLogs: () => void;
  importLogs: (f: File) => void;
  setLogs: (l: RecLog[]) => void;
}) {
  /* ⚠️ 外层 <div className="panel"> 留在 RecommendTab（本组件只还 verify-grid，
   *     与收盘后策略分析/诊断/历史记录同属一个 panel，DOM 结构与拆分前一致） */
  return (
  <div className="verify-grid">
    <div className="verify-card">
      <div className="verify-title">
        信号历史回测（真实K线 · 次日开盘买 → 持 3/5/10/20 个交易日收盘卖 · 已扣成本{' '}
        {ROUND_TRIP_COST.toFixed(3)}%）
      </div>
      <div className="verify-body">
        {aggBacktest ? (
          <>
            <div className="verify-row">
              <span>3 / 5 / 10 日（半个月）胜率（已扣成本）</span>
              <b className={aggBacktest.win10 >= 70 ? 'up' : 'down'}>
                {aggBacktest.win3}% / {aggBacktest.win5}% / {aggBacktest.win10}%
              </b>
            </div>
            <div className="verify-row">
              <span>10日均收益 / 大涨(≥8%)占比</span>
              <b className={aggBacktest.avgR10 >= 8 ? 'up' : 'down'}>
                {aggBacktest.avgR10}% / {aggBacktest.bigGain}%（验收线 8% / 25%）
              </b>
            </div>
            {/* 剔除规则/验收阈值属于内部口径，摆在用户面前不产生任何动作，
                只留一句「推荐过的票会自动回头核对」 */}
            <div className="verify-note">
              推荐过的票会在 10 个交易日后自动回头核对涨跌（只记成绩，不会自己去改规则）（{aggBacktest.samples.toLocaleString()} 个历史信号样本）。
            </div>
          </>
        ) : (
          <div className="verify-note">本次候选缺少足够历史K线样本，无法回测。</div>
        )}
      </div>
    </div>

    <div className="verify-card">
      <div className="verify-title">
        实盘对账（次日开盘买 → 持 {HOLD_DAYS} 个交易日收盘卖 · 已扣成本 {ROUND_TRIP_COST.toFixed(3)}%）
      </div>
      <div className="verify-body">
        <div className="verify-row">
          <span>
            记录 {settle?.logCount ?? 0} 批 · 已结算 {settle?.settled.length ?? 0} 笔 · 持有中{' '}
            {settle?.holding.length ?? 0} 笔
          </span>
          {/* 拿不到就整项隐藏，不摆 "--"（项目口径：空值不许出噪声） */}
          {settling ? (
            <b>对账中…</b>
          ) : Number.isFinite(settle?.rate) ? (
            <b className={settle!.rate >= 50 ? 'up' : 'down'}>{settle!.rate + '%'}</b>
          ) : null}
        </div>
        {Number.isFinite(settle?.avgRet) && (
          <div className="verify-row">
            <span>已结算平均净收益（扣成本后）</span>
            <b className={trendClass(settle!.avgRet)}>{fmtPct(settle!.avgRet)}</b>
          </div>
        )}
        {Number.isFinite(settle?.avgExcess) && (
          <div className="verify-row">
            <span>
              同期跑赢上证（{settle?.beat ?? 0}/{settle?.settled.length ?? 0} 笔）
            </span>
            <b className={trendClass(settle!.avgExcess)}>{fmtPct(settle!.avgExcess)}</b>
          </div>
        )}
        {settle && (settle.missed.length > 0 || settle.nodata > 0) && (
          <div className="verify-note">
            一字板买不到 {settle.missed.length} 笔 · 数据缺失 {settle.nodata} 笔（均不计入胜率）
          </div>
        )}
        {/* 判定门槛：规则**事先写死**在 lib/gate.ts，到点自动出结论，不给事后解释的空间。
            2026-10-05 用户质询「不能你说了算吧」→ 把"谁定标准"从人嘴里挪进代码里。 */}
        <div
          className={
            'gate-line' + (gate.state === 'pass' ? ' gate-pass' : gate.state === 'fail' ? ' gate-fail' : '')
          }
        >
          <b>{gate.text}</b>
          <div className="gate-rule">判定规则（事先写死，不可事后更改）：{GATE_RULE_TEXT}</div>
        </div>
        {/* 随机对照组（2026-10-06 加，机制移植自 JEVBRAIN 的随机买入基线）。
            回答的问题只有一个：**这套信号是不是运气**。
            跑赢上证可能只是票池好（beta）、跑赢「同池全买」可能只是抽得少 ——
            只有跑赢「同池随机抽同样只数」，才说明"挑"这个动作本身带来了东西。
            口径由 lib/randomControl.ts 复用 lib/recSettle.ts 结算（同一段代码，不另写一套）。 */}
        {rand && (
          <div className="rand-line">
            <div className="rand-head">
              <b>随机对照</b>
              <span className="rand-hint">
                同一天 · 同一个候选池 · 随机抽同样只数 · 一模一样的买卖规则
              </span>
            </div>
            <div className="rand-body">
              {Number.isFinite(rand.stats.avgRet) && (
                <span>
                  平均净收益{' '}
                  <b className={trendClass(rand.stats.avgRet)}>{fmtPct(rand.stats.avgRet)}</b>
                </span>
              )}
              {Number.isFinite(rand.stats.avgExcess) && (
                <span>
                  平均超额{' '}
                  <b className={trendClass(rand.stats.avgExcess)}>{fmtPct(rand.stats.avgExcess)}</b>
                </span>
              )}
              <span>
                已结算 <b>{rand.stats.settled.length}</b> 笔
              </span>
            </div>
            <div className="rand-note">
              {rand.note}。对照票在<strong>荐股那一刻</strong>就抽好入档，事后无法挑 ——
              所以它是一把放在那里的尺子。<strong>真实组跑不赢这一组，就说明「挑」没带来东西</strong>
              （只是运气，或者票池本身好）。
            </div>
          </div>
        )}
        <div className="verify-note">
          这个数字怎么来的：推荐后<strong>第二天开盘买进</strong>，拿满 {HOLD_DAYS} 个交易日按
          <strong>收盘价卖出</strong>，佣金+印花税等交易成本 {ROUND_TRIP_COST.toFixed(3)}% 都扣掉了；
          没满 {HOLD_DAYS} 天的先记「持有中」不算。所以它收盘后才变，盘中不会跳。
          {settleAt && (
            <span style={{ color: 'var(--text-dim)' }}> 本次对账 {fmtSmart(settleAt)}</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
          <button className="btn btn-sm" onClick={verifyNow} disabled={settling}>
            {settling ? '对账中…' : '重新对账'}
          </button>
          <button
            className="btn btn-sm"
            disabled={!settle || settle.rows.length === 0}
            onClick={exportSettleCsv}
            title="把每一笔的买入日 / 买入价 / 卖出日 / 卖出价导出成表格，可拿去行情软件逐笔核对"
          >
            导出明细
          </button>
          <button className="btn btn-sm" disabled={logs.length === 0} onClick={exportLogs}>
            导出记录
          </button>
          <button className="btn btn-sm" onClick={() => fileRef.current?.click()}>
            导入记录
          </button>
          <button
            className="btn btn-sm"
            disabled={logs.length === 0}
            onClick={() => {
              if (!window.confirm('确定清空本机全部荐股记录？建议先「导出记录」留一份，清空不可恢复。')) return;
              saveLogs([]);
              setLogs([]);
            }}
          >
            清空
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) importLogs(f);
              e.target.value = '';
            }}
          />
        </div>
        {/* 本机记录容量提示（2026-10-05）：上限 200 批，接近时提醒先导出留档 ——
            否则最早的记录会被新记录顶掉、验证样本凭空消失。 */}
        {logs.length >= LOG_MAX * 0.8 && (
          <div className="verify-note" style={{ color: 'var(--warn)' }}>
            本机已存 {logs.length} 批记录（上限 {LOG_MAX} 批）：请先点「导出记录」留一份，否则最早的记录会被顶掉。
          </div>
        )}
        {/* 逐笔对账台账（2026-10-05 加）：把每一笔的**原始凭据**摆出来。
            用户原话「如何验证这套东西管用？不能你说了算吧」—— 此前页面只有汇总数字，
            导出的记录里也不含成交价，用户无法独立核对任何一笔，只能选择相信汇总数字。
            现在每行给出 买入日/买入价/卖出日/卖出价，可直接拿去行情软件对照（含日期，跨月也能核）。
            排序：已结算在前（按推荐时间倒序），其次 持有中 → 买不到 → 数据缺失。 */}
        {settle && settle.rows.length > 0 && (
          <div className="settle-ledger">
            <div className="settle-ledger-head">
              {/* 同时给出「几笔」与「几只股票」：口径是每次推荐算一笔独立交易，
                  同一只票被多批次推荐就会产生多笔样本 —— 用户有权一眼看出样本的宽度，
                  否则「30 笔」可能只是三五只票的走势（2026-10-05 独立复核提出，已核实成立）。 */}
              <span>
                逐笔明细 {settle.rows.length} 笔 · 涉及 {new Set(settle.rows.map((r) => r.code)).size} 只股票
              </span>
              <span className="settle-ledger-hint">可拿去行情软件逐笔核对</span>
            </div>
            <div className="settle-scroll">
              <table className="settle-table">
                <thead>
                  <tr>
                    <th>推荐日</th>
                    <th>股票</th>
                    <th>买入</th>
                    <th>卖出</th>
                    <th>净收益</th>
                    <th>同期上证</th>
                    <th>超额</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {[...settle.rows]
                    .sort((a, b) => {
                      const rank = (s: string) =>
                        s === 'settled' ? 0 : s === 'holding' ? 1 : s === 'missed' ? 2 : 3;
                      return rank(a.state) - rank(b.state) || b.recTime - a.recTime;
                    })
                    .map((r, i) => (
                      <tr key={r.code + '#' + r.recTime + '#' + i}>
                        <td>{ymdOf(r.recTime).slice(5)}</td>
                        <td title={r.code + ' · ' + r.tag}>{r.name}</td>
                        <td>
                          {r.buyDate && r.buyPrice != null && Number.isFinite(r.buyPrice)
                            ? r.buyDate.slice(5) + ' ' + r.buyPrice.toFixed(2)
                            : ''}
                        </td>
                        <td>
                          {r.state === 'settled' && r.sellDate && r.sellPrice != null && Number.isFinite(r.sellPrice)
                            ? r.sellDate.slice(5) + ' ' + r.sellPrice.toFixed(2)
                            : r.state === 'holding'
                              ? '持有中'
                              : ''}
                        </td>
                        {/* 逐笔对账的缺值格一律留空（项目口径：空值不摆占位符），
                            状态列已经写明「持有中 / 未成交」，不需要再靠横杠补位 */}
                        <td className={trendClass(r.ret)}>{Number.isFinite(r.ret) ? fmtPct(r.ret) : ''}</td>
                        <td className={trendClass(r.idxRet)}>{Number.isFinite(r.idxRet) ? fmtPct(r.idxRet) : ''}</td>
                        <td className={trendClass(r.excess)}>{Number.isFinite(r.excess) ? fmtPct(r.excess) : ''}</td>
                        <td className="settle-state" title={r.why}>
                          {r.state === 'settled'
                            ? '已结算'
                            : r.state === 'holding'
                              ? '持有中'
                              : r.state === 'missed'
                                ? '买不到'
                                : '缺数据'}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>

    {/* 组合级回测（2026-10-11 补齐缺口）：本轮候选全部信号 → 净值/回撤/年化/夏普。
        回答"这笔赚不赚"之外的交易系统问题：组合最大回撤、年化、波动、能不能稳定跑赢基准。 */}
    <div className="verify-card">
      <div className="verify-title">
        组合级回测（本轮候选 · 等权滚动 · 已扣成本 {ROUND_TRIP_COST.toFixed(3)}%）
      </div>
      <div className="verify-body">
        {portStat ? (
          <>
            <div className="verify-row">
              <span>样本数 · 平均5日净收益 · 胜率（已扣成本）</span>
              <b>
                {portStat.samples} 笔 ·{' '}
                <span className={trendClass(portStat.avgRet)}>{fmtPct(portStat.avgRet)}</span> ·{' '}
                <span className={portStat.winRate >= 50 ? 'up' : 'down'}>{portStat.winRate}%</span>
              </b>
            </div>
            <div className="verify-row">
              <span>年化净收益 · 波动</span>
              <b>
                <span className={trendClass(portStat.annualRet)}>{fmtPct(portStat.annualRet)}</span> ·{' '}
                {portStat.annualVol.toFixed(1)}%
              </b>
            </div>
            {Number.isFinite(portStat.sharpe) && (
              <div className="verify-row">
                <span>夏普（无风险=0）</span>
                <b className={trendClass(portStat.sharpe)}>{portStat.sharpe.toFixed(2)}</b>
              </div>
            )}
            <div className="verify-row">
              <span>组合净值最大回撤</span>
              <b className="down">{portStat.maxDrawdown.toFixed(1)}%</b>
            </div>
            {Number.isFinite(portStat.avgExcess) && (
              <div className="verify-row">
                <span>平均超额（同期上证）· 跑赢基准占比</span>
                <b>
                  <span className={trendClass(portStat.avgExcess)}>{fmtPct(portStat.avgExcess)}</span> ·{' '}
                  <span className={trendClass(portStat.positiveExcessRate)}>{portStat.positiveExcessRate}%</span>
                </b>
              </div>
            )}
            <div className="verify-note">
              逐笔样本与信号历史回测同一套规则（次日开盘买、持 {HOLD_DAYS} 个交易日收盘卖、
              已扣成本），按卖出日等权滚动成组合净值。年化/夏普按满仓滚动近似，未模拟分批建仓
              与空仓期，数字偏乐观，看相对关系即可。
            </div>
          </>
        ) : (
          <div className="verify-note">
            本轮候选不足 5 笔历史信号样本，组合统计暂缺（样本足够后自动出现）。
          </div>
        )}
      </div>
    </div>
  </div>

  );
}

/* 收盘后策略分析面板 */
export function StrategyReviewPanel({ strategyReview, watchStats, env, shTodayPct }: {
  strategyReview: ReturnType<typeof buildStrategyReview>;
  watchStats: ReturnType<typeof buildWatchStats>;
  env: EnvState | null;
  shTodayPct?: number;
}) {
  return (
<div className="panel" style={{ marginTop: 12, padding: '10px 14px' }}>
  <div className="verify-title" style={{ marginBottom: 6 }}>收盘后策略分析（荐股 + 自选股）</div>
  <div className="verify-grid">
    {/* 旧方向（动量）口径的逐笔成绩单 —— 降级为下方一行诊断，不当头牌。
        backtestScore.ts 生成于方向统一之前，4491 笔 / 每笔 +0.23%，
        数字留着可追溯，但必须标出它是旧口径且不代表当前策略。
        ★ 头牌是「样本外观察」卡（PoolBacktestCard），2026-10-26 起挂在 RecommendTab
          **最底部**、仍在条件块**之外** —— 策略级事实不该因当天没荐股票就消失，
          但它是看完名单再核对的附录，不该挡在名单前面。 */}
    <div className="verify-card" style={{ gridColumn: '1 / -1' }}>
      <div className="caliber-change-note">
        <span className="caliber-change-badge">算法已升级</span>
        <span className="caliber-change-desc">
          下面是<b>旧方法（顺趋势做）</b>的逐笔成绩，<b>不代表当前策略</b>；
          当前方法（反向做）的结果见<b>本页最底部「样本外观察」</b>。
        </span>
      </div>
      <div className="verify-title">
        旧方向 · 逐笔诊断（{BACKTEST_SCORE.range.from} ~ {BACKTEST_SCORE.range.to} ·{' '}
        {BACKTEST_SCORE.pool.withData} 只样本 · 所有信号都算）
      </div>
      <div className="verify-body">
        <div className="verify-row">
          <span>
            每笔平均（已扣成本 {BACKTEST_SCORE.rule.cost}%）· 全 {BACKTEST_SCORE.trades} 笔
          </span>
          <b className={trendClass(BACKTEST_SCORE.avg)}>{fmtPct(BACKTEST_SCORE.avg)}</b>
        </div>
        <div className="verify-row">
          <span>同期不挑不选 · 同批票持 {BACKTEST_SCORE.rule.hold} 天</span>
          <b className={trendClass(BACKTEST_SCORE.benchAvg)}>{fmtPct(BACKTEST_SCORE.benchAvg)}</b>
        </div>
        <div className="verify-row">
          <span>信号的真实价值（每笔相对上面这行）</span>
          <b className={trendClass(BACKTEST_SCORE.edge)}>{fmtPct(BACKTEST_SCORE.edge)}</b>
        </div>
        {/* 【卡111 P2-13】正文只留三行结论（每笔平均 / 同批乱买 / 真实价值）。
            研究论文式的复核段落（33 年样本外、技术分反排、公司分权重修正）全部收进
            下面的「查看依据」折叠 —— 原文一字未删，只是不再糊在人脸上。 */}
        <div className="verify-note">
          结论：这套信号每笔 <b className={trendClass(BACKTEST_SCORE.avg)}>{fmtPct(BACKTEST_SCORE.avg)}</b>，
          不如同批<b>闭眼乱买</b>（{fmtPct(BACKTEST_SCORE.benchAvg)}）；
          所以推荐排序<b>不再按技术分筛票</b>。展开「查看依据」看这些数字怎么来的。
        </div>
        <details className="verify-more">
          <summary>查看依据（含已撤销的对照与样本外复核）</summary>
          <div style={{ marginTop: 6 }}>
            {/* 卡111 P2-14：已撤销的「技术分甜区」对照整行收进折叠 */}
            <div className="verify-row">
              <span>
                ⛔ 已撤销的「技术分甜区」对照 · {BACKTEST_SCORE.sweet.trades} 笔
              </span>
              <b className={trendClass(BACKTEST_SCORE.sweet.avg)}>{fmtPct(BACKTEST_SCORE.sweet.avg)}</b>
            </div>
            <div className="verify-row">
              <span>其中胜率 · 相对基准超额</span>
              <b>
                <span className={BACKTEST_SCORE.sweet.rate >= 50 ? 'up' : 'down'}>
                  {BACKTEST_SCORE.sweet.rate.toFixed(1)}%
                </span>
                <span style={{ color: 'var(--text-dim)', margin: '0 4px' }}>·</span>
                <span className={trendClass(BACKTEST_SCORE.sweet.edge)}>{fmtPct(BACKTEST_SCORE.sweet.edge)}</span>
              </b>
            </div>
            <div className="verify-row">
              <span>同期上证（同区间）</span>
              <b className={trendClass(BACKTEST_SCORE.idxRet)}>{fmtPct(BACKTEST_SCORE.idxRet)}</b>
            </div>
            <div className="verify-note">
              怎么读：第 2 行是「同一天、不看信号、把同一批票随便买一遍持 {BACKTEST_SCORE.rule.hold} 天」的成绩。
              第 1 行不如第 2 行 ＝ 这套信号整体是负贡献（现状 {fmtPct(BACKTEST_SCORE.edge)}/笔）。
            </div>
            <div className="verify-note">
              <b>关于「甜区」这一行：这条修正已经撤掉了。</b>
              它当初是在上面这个区间上挑出来的；用 1993 年以来的 33 年历史独立复核时，
              它反而比不筛更差，而且被它掐掉的「技术分最高那档」在 33 年里是最好的。
              所以现在不再按技术分筛票，这一行只留作对照留痕（数字区间与第 1、2 行相同，可直接比）。
            </div>
            <div className="verify-note">
              这是「把所有信号都买」的成绩，不等于每天推荐那几只的成绩。
              只回放技术面；票池是今天的存续股票，有幸存者偏差（真实更差）。
              生成于 {BACKTEST_SCORE.generatedAt}。
            </div>
            <div className="verify-note">
              <b>2026-10-01 修正：推荐排序不再叠加「公司分/政策分/资金分」。</b>
              这三个因子没有公开的逐日历史，从未被验证过，原先却占了综合分 68% 的权重。
              本机复核（scripts/probe-unverified.mjs，706 只、138932 笔、6773 个决策日）：
              复刻该权重后「每天取前 5 只」为 前段 −0.115% / 后段 −0.098%（两段同向为负），
              比什么都不挑还差；拿掉后两段同向改善 +0.108%。
              三层仍计算并在卡片上展示（"这只票是什么情况"这件事本身有用），但不再影响排序；
              同理，「妖股概率」加分项也已移除（有涨停记忆的票 前段 −0.206% / 后段 −0.105%，两段同向为负）。
              ⚠️ 拿掉权重不等于变成正收益：移除后仍是 −0.006%（约等于 0），
              且把技术分反着排是 +0.129% —— 说明技术分本身也没有正向排序能力。
            </div>
          </div>
        </details>
      </div>
    </div>
    <div className="verify-card">
      <div className="verify-title">推荐股票 · 对错判定</div>
      <div className="verify-body">
        <div className="verify-row">
          <span>正确/错误/观察中</span>
          <b>
            <b className="up">{strategyReview.correct.length}</b>
            <span style={{ color: 'var(--text-dim)', margin: '0 3px' }}>/</span>
            <b className="down">{strategyReview.wrong.length}</b>
            <span style={{ color: 'var(--text-dim)', margin: '0 3px' }}>/</span>
            <b style={{ color: 'var(--text-dim)' }}>{strategyReview.observing.length}</b>
            <em style={{ fontStyle: 'normal', color: 'var(--text-dim)', fontSize: 12, marginLeft: 4 }}>（{strategyReview.valid.length} 条已结算）</em>
          </b>
        </div>
        {Number.isFinite(strategyReview.rate) && (
          <div className="verify-row">
            <span>整体正确率</span>
            <b className={trendClass(strategyReview.rate - 50)}>{strategyReview.rate + '%'}</b>
          </div>
        )}
        {strategyReview.latestValid.length > 0 && (
          <div className="verify-row">
            <span>最新批次（{new Date(strategyReview.latest!.time).toLocaleDateString('zh-CN')}）</span>
            <b className={trendClass((strategyReview.latestCorrect / strategyReview.latestValid.length - 0.5) * 100)}>
              {strategyReview.latestCorrect}/{strategyReview.latestValid.length} 正确
              {strategyReview.latestObserving > 0 && (
                <em style={{ fontStyle: 'normal', color: 'var(--text-dim)', fontSize: 12, marginLeft: 4 }}>
                  观察中 {strategyReview.latestObserving}
                </em>
              )}
            </b>
          </div>
        )}
      </div>
    </div>
    <div className="verify-card">
      <div className="verify-title">自选股今日表现</div>
      <div className="verify-body">
        <div className="verify-row">
          <span>自选 {watchStats.total} 只 · 上涨/下跌</span>
          <b>
            <b className="up">{watchStats.up}</b>
            <span style={{ color: 'var(--text-dim)', margin: '0 3px' }}>/</span>
            <b className="down">{watchStats.down}</b>
          </b>
        </div>
        {Number.isFinite(watchStats.avgPct) && (
          <div className="verify-row">
            <span>自选平均涨跌</span>
            <b className={trendClass(watchStats.avgPct)}>{fmtPct(watchStats.avgPct)}</b>
          </div>
        )}
        {Number.isFinite(shTodayPct) && (
          <div className="verify-row">
            <span>大盘上证今日</span>
            <b className={trendClass(shTodayPct!)}>{fmtPct(shTodayPct!)}</b>
          </div>
        )}
        {Number.isFinite(env?.idxPct) && (
          <div className="verify-row">
            <span>上证近5日</span>
            <b className={trendClass(env!.idxPct)}>{fmtPct(env!.idxPct)}</b>
          </div>
        )}
      </div>
    </div>
  </div>

  {strategyReview.suggestions.length > 0 && (
    <div style={{ marginTop: 8 }}>
      <div className="diag-title">纠错建议</div>
      {strategyReview.suggestions.map((s, i) => (
        <div key={i} style={{ fontSize: 12, color: 'var(--warn)', lineHeight: 1.6, padding: '2px 0' }}>
          ▸ {s}
        </div>
      ))}
    </div>
  )}

  {strategyReview.wrong.length > 0 && (
    <div style={{ marginTop: 8 }}>
      <div className="diag-title">错误样本（需重点关注 / 执行纠错）</div>
      {strategyReview.wrong.slice(0, 8).map((i) => (
        <div key={i.code + i.buyDate} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '3px 0', flexWrap: 'wrap' }}>
          <span className="td-name">{i.name}</span>
          <span style={{ color: 'var(--text-dim)' }}>{i.code}</span>
          <span className="chip" style={{ fontSize: 12, padding: '1px 6px' }}>{i.tag}</span>
          <span style={{ color: 'var(--text-dim)' }}>
            {/* 价取不到就只留日期，不摆 "--" */}
            {i.buyDate}
            {i.buyPrice ? ' 买 ' + fmtPrice(i.buyPrice) : ''} → {i.sellDate}
            {i.sellPrice ? ' 卖 ' + fmtPrice(i.sellPrice) : ''}
          </span>
          <b className="down">{fmtPct(i.ret)}</b>
          {Number.isFinite(i.excess) && (
            <span className={trendClass(i.excess)} style={{ fontSize: 12 }}>
              {i.excess >= 0 ? '跑赢' : '跑输'}大盘 {Math.abs(i.excess).toFixed(1)}%
            </span>
          )}
        </div>
      ))}
    </div>
  )}
</div>

  );
}

/* 准确率诊断拆解（信号/因子/预测校准） */
export function DiagPanel({ diag }: { diag: Diagnosis | null }) {
  return (
    <>
{diag && (
  <details className="rec-logs" style={{ marginTop: 8 }}>
    <summary className="rec-logs-summary">
      准确率诊断拆解（{diag.weakSignals.length > 0 || diag.weakFactors.length > 0 ? '发现拖累项' : '各维度健康'}）
    </summary>
    <div style={{ fontSize: 12, color: 'var(--text-dim)', margin: '4px 0 8px' }}>{diag.summary}</div>
    <div className="diag-grid">
      <div className="diag-card">
        <div className="diag-title">信号层 · 10日（半个月）胜率排行</div>
        {diag.signals.length === 0 ? (
          <div className="diag-cell dim">样本不足</div>
        ) : (
          diag.signals.map((s) => (
            <div className="diag-cell" key={s.tag}>
              <span>
                {s.tag}
                {s.weak && <em className="diag-weak">拖累</em>}
              </span>
              <b className={trendClass(s.win10 - 60)}>
                {s.win10}% · {s.avgR10 >= 0 ? '+' : ''}
                {s.avgR10}%<span className="dim">（{s.samples} 只）</span>
              </b>
            </div>
          ))
        )}
      </div>
      <div className="diag-card">
        <div className="diag-title">因子层 · 与10日涨幅相关性</div>
        {diag.factors.map((f) => (
          <div className="diag-cell" key={f.factor}>
            <span>
              {f.factor === 'tech' ? '技术' : f.factor === 'company' ? '公司' : f.factor === 'money' ? '资金' : '政策'}
              {f.weak && <em className="diag-weak">弱相关</em>}
            </span>
            <b className={trendClass(f.corr)}>
              {f.corr > 0 ? '+' : ''}
              {f.corr}
              <span className="dim">（{f.direction}）</span>
            </b>
          </div>
        ))}
      </div>
      <div className="diag-card">
        <div className="diag-title">预测校准 · 10日概率 vs 实际10日胜率</div>
        {/* 样本不足时整项隐藏，不摆 "--" */}
        {Number.isFinite(diag.pred.hiWin10) && (
          <div className="diag-cell">
            <span>p10≥60 组</span>
            <b>{diag.pred.hiWin10 + '%'}</b>
          </div>
        )}
        {Number.isFinite(diag.pred.loWin10) && (
          <div className="diag-cell">
            <span>p10&lt;60 组</span>
            <b>{diag.pred.loWin10 + '%'}</b>
          </div>
        )}
        <div className="diag-cell">
          <span>区分度</span>
          <b className={diag.pred.calibrated ? 'up' : 'down'}>{diag.pred.calibrated ? '有效' : '不足'}</b>
        </div>
      </div>
    </div>
  </details>
)}
    </>
  );
}
