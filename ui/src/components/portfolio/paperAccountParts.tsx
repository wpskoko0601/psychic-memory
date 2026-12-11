/* 纸上模拟账户展示块 —— 自 PaperAccountPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useMemo, useState } from 'react';
import {
  PAPER_DB_KEY,
  PAPER_START_DATE,
  type PaperSnapshot,
  type PaperStats,
  type PaperTrade
} from '../../lib/paperAccount';
import { ANOMALY_LABEL, gapPctOf, type AnomalyType } from '../../lib/anomaly';
import { pnlText } from '../../lib/humanize';
import { BENCH_NAME, type PaperBench } from '../../lib/paperBenchmark';
import { money, pct, price, tone } from './paperAccountCore';

/* ── 账户总账 ── */
export function PaperStatsPanel({ stats, bench }: { stats: PaperStats; bench?: PaperBench | null }) {
  return (
    <div className="panel">
      <div className="panel-title">
        <span className="bar" />
        账户总账
      </div>
      <div className="verify-grid" style={{ marginTop: 8 }}>
        <div className="verify-card">
          <div className="verify-title">收益与胜率</div>
          <div className="verify-body">
            <div className="verify-row">
              <span>期初权益</span>
              <b>{Number.isFinite(stats.capital) ? Math.round(stats.capital).toLocaleString('zh-CN') + ' 元' : ''}</b>
            </div>
            <div className="verify-row">
              <span>当前权益</span>
              <b>{Number.isFinite(stats.equity) ? Math.round(stats.equity).toLocaleString('zh-CN') + ' 元' : ''}</b>
            </div>
            <div className="verify-row">
              <span>账户收益</span>
              {/* 【卡128】0.00% 有两种：真·零收益 和 没数据（没持仓/日更没跑，引擎给 0）。
                  一笔都没开过 ⇒ 显「暂无数据」，不许拿 0 充数；有仓有成交才显百分比。 */}
              <b className={tone(stats.totalPct)}>
                {stats.opened === 0 && stats.closed === 0 ? (
                  <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>暂无数据（还没有任何成交记录）</span>
                ) : (
                  pct(stats.totalPct)
                )}
              </b>
              {stats.asOf && stats.opened + stats.closed > 0 && (
                <em className="tv-hint" style={{ marginLeft: 6 }}>
                  数据截至 {stats.asOf}
                </em>
              )}
            </div>
            <div className="verify-row">
              <span>盈亏金额</span>
              <b className={tone(stats.pnl)}>
                {stats.opened === 0 && stats.closed === 0 ? (
                  <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>—</span>
                ) : (
                  money(stats.pnl) + ' 元'
                )}
              </b>
              {/* 任务卡107 · M2：人话翻译（原数字保留，只加一句读法；亏损同样翻译）
                  【卡128】没数据时一并藏掉（opened=0 时 pnl 恒 0，「不赚不亏」也是充数） */}
              {Number.isFinite(stats.pnl) && !(stats.opened === 0 && stats.closed === 0) && (
                <em className="tv-hint" style={{ marginLeft: 6 }}>
                  {pnlText(stats.pnl)}
                </em>
              )}
            </div>
            <div className="verify-row">
              <span>同期{BENCH_NAME}</span>
              <b className={tone(bench?.indexPct ?? NaN)}>
                {bench && Number.isFinite(bench.indexPct) ? (
                  pct(bench.indexPct)
                ) : (
                  <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>
                    {bench ? '暂无（指数日线取不到）' : ''}
                  </span>
                )}
              </b>
              {bench && bench.fromDate && (
                <em className="tv-hint" style={{ marginLeft: 6 }}>
                  {bench.fromDate} 至 {bench.toDate}，一直拿着不动
                </em>
              )}
            </div>
            <div className="verify-row">
              <span>账户比{BENCH_NAME}</span>
              <b className={tone(bench?.diffPct ?? NaN)}>
                {bench && Number.isFinite(bench.diffPct) ? (
                  <>
                    {pct(bench.diffPct)}
                    <em className="tv-hint" style={{ marginLeft: 6 }}>
                      {bench.diffPct >= 0 ? '跑赢' : '跑输'}
                    </em>
                  </>
                ) : (
                  <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>{bench ? '暂无' : ''}</span>
                )}
              </b>
            </div>
            <div className="verify-row">
              <span>本金平均占用</span>
              <b>
                {bench && Number.isFinite(bench.usedPct)
                  ? bench.usedPct.toFixed(1) + '%'
                  : bench
                    ? <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>暂无</span>
                    : ''}
              </b>
            </div>
            <div className="verify-note">
              {stats.opened + stats.closed > 0 && (
                <>
                  「同期{BENCH_NAME}」= 起算日收盘买入后一直不动（裸指数，不含股息和手续费）。
                  账户收益是按<b>全部本金</b>算的，没买股票的闲钱也算在里面，所以本金平均占用越低，
                  这一对比对账户越严 —— 两个数要一起看。
                  <br />
                </>
              )}
              {/* 已清仓笔不足 30 ⇒ 明确说样本不足（不许写"有效/无效"） */}
              {stats.closed === 0
                ? '还没有已清仓的笔 —— 胜率暂时算不出来（不拿持仓中的浮盈充当结果）'
                : stats.closed < 30
                  ? '样本不足（已清仓 ' + stats.closed + ' 笔 < 30）· 胜率 ' + pct(stats.winRate).replace('+', '') +
                    ' · 平均 ' + pct(stats.avgNetPct)
                  : '已清仓 ' + stats.closed + ' 笔 · 胜率 ' + pct(stats.winRate).replace('+', '') +
                    ' · 平均 ' + pct(stats.avgNetPct)}
            </div>
          </div>
        </div>
        <div className="verify-card">
          <div className="verify-title">仓位与进度</div>
          <div className="verify-body">
            <div className="verify-row">
              <span>持有中</span>
              <b>{stats.open} 笔</b>
            </div>
            <div className="verify-row">
              <span>已清仓</span>
              <b>{stats.closed} 笔</b>
            </div>
            <div className="verify-row">
              <span>按纪律未开仓</span>
              <b>{stats.skipped} 笔</b>
            </div>
            <div className="verify-row">
              <span>买不到 / 数据不足</span>
              <b>{stats.missed + stats.nodata} 笔</b>
            </div>
            <div className="verify-note">
              {stats.asOf ? '行情数据日 ' + stats.asOf : '行情数据未取到'}
              {stats.skipped > 0 ? ' · 「未开仓」是风控预算不够（不是漏记），原因见下表' : ''}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 异动徽章（状态格里追加；swing/gap 色随方向，stop 恒警示色） */
function AnoBadges({
  code,
  pct: pctVal,
  anomalyMap,
  liveQ
}: {
  code: string;
  pct: number;
  anomalyMap: Map<string, AnomalyType[]>;
  liveQ: Map<string, { open?: number; prevClose?: number }>;
}) {
  const hits = anomalyMap.get(code);
  if (!hits || hits.length === 0) return null;
  const q = liveQ.get(code);
  const gap = q ? gapPctOf({ open: q.open ?? NaN, prevClose: q.prevClose ?? NaN }) : NaN;
  return (
    <span className="an-badges">
      {hits.map((t) => {
        const dirCls =
          t === 'stop' ? 'an-stop' : t === 'swing' ? (pctVal > 0 ? 'an-up' : 'an-down') : gap >= 0 ? 'an-up' : 'an-down';
        return (
          <span key={t} className={`an-badge ${dirCls}`} title={ANOMALY_LABEL[t]}>
            {ANOMALY_LABEL[t]}
          </span>
        );
      })}
    </span>
  );
}

/* ── 逐笔明细 ── */
export function PaperTradesTable({
  rows,
  anomalyMap,
  anomalyN,
  liveQ
}: {
  rows: PaperTrade[];
  anomalyMap: Map<string, AnomalyType[]>;
  anomalyN: number;
  liveQ: Map<string, { open?: number; prevClose?: number; pct?: number }>;
}) {
  return (
    <div className="panel">
      <div className="panel-title">
        <span className="bar" />
        逐笔明细（{rows.length} 笔已建仓）
      </div>
      <div className="panel-desc" style={{ marginBottom: 8 }}>
        <span style={{ color: 'var(--text-dim)' }}>今日异动：</span>
        {anomalyN === 0 ? (
          <span style={{ color: 'var(--text-faint)' }}>无</span>
        ) : (
          <span>
            <b>{anomalyN}</b> 只
            {Object.entries(
              [...anomalyMap.values()].flat().reduce<Record<string, number>>((acc, t) => {
                acc[t] = (acc[t] ?? 0) + 1;
                return acc;
              }, {})
            ).map(([t, n]) => (
              <span key={t} className={`an-badge ${t === 'stop' ? 'an-stop' : 'an-swing-legend'}`}>
                {ANOMALY_LABEL[t as AnomalyType]} ×{n}
              </span>
            ))}
          </span>
        )}
        <span style={{ color: 'var(--text-faint)', fontSize: 12, marginLeft: 4 }}>
          （打开本页现抓一次报价高亮，非推送；口径见「今日异动」页内说明）
        </span>
      </div>
      {/* 【卡111 P2-16】两段技术口径（8% 线 vs ATR / 在产离场提示）收进折叠：
          用户看这张表要的是「买了什么、赚亏多少」，不是口径对照。原文一字未删。 */}
      <details className="verify-more" style={{ marginBottom: 8 }}>
        <summary>这一列为什么是这个数（口径说明）</summary>
        <div style={{ marginTop: 6, fontSize: 12, lineHeight: 1.8, color: 'var(--text-dim)' }}>
          止损那一列印的是<b>本账户实际判定用的固定 8% 线</b>；「ATR 参考」是荐股卡片上那一格
          （自适应 3%~15%），<b>只作对照、不参与本账户判定</b> —— 两者必然会不一样。
          <br />
          末列「在产离场提示」= 荐股卡片上的那组离场信号（RSI &gt; 80 / MACD 死叉 / 跌破 MA20 /
          60 日涨幅 &gt; 60%，任一成立即提示）。它<b>只提示、不驱动交易</b>：本账户什么时候走，只由
          <b>8% 止损</b>、<b>三档止盈</b>、<b>判定日</b> 这三类说了算。
        </div>
      </details>
      {rows.length === 0 ? (
        <div className="empty">
          <div className="big">◉</div>
          还没有模拟仓记录 —— 上线日（{PAPER_START_DATE}）之后有新的荐股信号时才会自动建仓。
          <div style={{ fontSize: 12, marginTop: 6, color: 'var(--text-faint)' }}>
            之前的信号不补建仓：在已经知道结果之后挑起点，就不是纪律了。
          </div>
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ color: 'var(--text-dim)', fontSize: 12 }}>
                <th style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>股票</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>信号日</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>信号价</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>成交（次日开盘）</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>股数</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>8% 止损线</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>ATR 参考</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>最新 / 平仓价</th>
                <th style={{ textAlign: 'right', padding: '6px 8px', fontWeight: 500 }}>收益</th>
                <th style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>状态</th>
                <th style={{ textAlign: 'left', padding: '6px 8px', fontWeight: 500 }}>在产离场提示</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '7px 8px' }}>
                    <b>{t.name}</b>{' '}
                    <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{t.code}</span>
                    <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>{t.tag}</div>
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {t.recDay}
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {price(t.refPrice)}
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {price(t.buyPrice)}
                    <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>{t.buyDate ?? ''}</div>
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {t.shares}
                    {t.sharesLeft > 0 && t.sharesLeft !== t.shares ? (
                      <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>余 {t.sharesLeft}</div>
                    ) : null}
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--down)' }}>
                    {price(t.stopLine)}
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--text-dim)' }}>
                    {price(t.stopAtr)}
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {t.sharesLeft > 0 ? price(t.markPrice) : t.legs.length ? price(t.legs[t.legs.length - 1].price) : ''}
                    <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>
                      {t.sharesLeft > 0 ? t.markDate ?? '' : t.legs.length ? t.legs[t.legs.length - 1].date : ''}
                    </div>
                  </td>
                  <td
                    style={{ padding: '7px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}
                    className={tone(t.netPct)}
                  >
                    {Number.isFinite(t.netPct) ? (
                      <>
                        <b>{pct(t.netPct)}</b>
                        <div style={{ fontSize: 12 }}>{t.sharesLeft > 0 ? '持有中' : '已清仓'}</div>
                      </>
                    ) : (
                      ''
                    )}
                  </td>
                  <td style={{ padding: '7px 8px', fontSize: 12, color: t.state === 'open' ? 'var(--text-dim)' : 'var(--text)' }}>
                    {t.state === 'open'
                      ? '持有中' + (t.sharesLeft > 0 ? '' : '')
                      : t.exitText}
                    {t.state === 'open' && (
                      <AnoBadges code={t.code} pct={liveQ.get(t.code)?.pct ?? NaN} anomalyMap={anomalyMap} liveQ={liveQ} />
                    )}
                  </td>
                  {/* 在产离场提示：**只展示、不驱动交易**（预注册 §4.2.4 裁定③ 收窄后） */}
                  <td
                    style={{ padding: '7px 8px', fontSize: 12 }}
                    title="这是荐股卡片上的「离场信号」（RSI > 80 / MACD 死叉 / 跌破 MA20 / 60 日涨幅 > 60% 任一成立）。本账户的退出判定只有三类：8% 止损、三档止盈、判定日 —— 这一列只提示，不参与判定。"
                  >
                    {t.exitHintHit ? (
                      <span style={{ color: 'var(--warn)' }}>{t.exitHint}</span>
                    ) : (
                      <span style={{ color: 'var(--text-faint)' }}>—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ── 未建仓的（诚实列出来，不藏） ─────────────────────────────────────────────
 *
 * 【2026-10-26 用户反馈「未建仓也是多出重复，行列太长」—— 两个问题，两种改法】
 *
 * ① **重复：同一只票同一信号日出现多行。** 根源与历史荐股记录那次是同一个：
 *    台账的 `id = logId + ':' + code`，按**批次**记；一天跑两批（手动重跑 / 定时任务跑完
 *    又补跑）就会生成两笔 `recDay + code` 相同、id 不同的记录 ⇒ 表里同一只票两行。
 *    这里改**展示层**按 (信号日, 代码) 归并，同票只留**当天最后一批**的那条
 *    （最后一批才是当天最终的名单与预算分配结果）。
 *    ⚠️ **没有**去改数据层的 id 语义：已建仓的笔一旦换 id，`prevById` 就找不到它，
 *    会被当成"首次补记"重算（`inferred: true`）—— 那等于把已冻结的开仓价重买一遍。
 *    台账是成绩单的数据源，风险比重复展示大得多，所以只在展示层归并。
 *
 * ② **太长：原来是 4 列表格（股票 / 信号日 / 信号价 / 原因），每笔一行。**
 *    这块是"为什么没买"的交代，不是主信息，撑满宽度还逼出横向滚动。
 *    改为**一天一行**：日期 + 票名 + 原因短标签内联排列；代码 / 信号价 / 完整原因
 *    收进 `title` 悬停（收起来的是展示位，不是信息）。默认只展开最近 7 个交易日。
 */

/** 未建仓原因的短标签（一行里内联显示用；完整原因仍在悬停里，不丢信息） */
const OTHER_SHORT: Record<string, string> = {
  missed: '一字板',
  skipped: '预算挡下',
  nodata: '无K线',
  pending: '待开盘'
};
/** 短标签的展示顺序（按"最该被看到"排：买不到 > 预算 > 没数据 > 还没到时候） */
const OTHER_ORDER = ['missed', 'skipped', 'nodata', 'pending'] as const;

export interface OthersRow {
  code: string;
  name: string;
  state: string;
  /** 数据层的完整原因（悬停用） */
  why: string;
  refPrice: number;
}
export interface OthersDay {
  /** 信号日 YYYY-MM-DD */
  day: string;
  rows: OthersRow[];
  /** 当天这批里被归并掉的重复笔数（>0 说明那天跑过多批） */
  dupes: number;
}

/** 批次先后：`logId` 形如 `r<毫秒时间戳>-xxxx`（useRecommendRun 生成）。
 *  解析不出来时退化为"入参顺序靠后者更新" —— trades 是按日志时间正序生成的。 */
function batchTimeOf(logId: string, fallback: number): number {
  const m = /^r(\d+)/.exec(logId || '');
  return m ? Number(m[1]) : fallback;
}

/** 按 (信号日, 代码) 归并未建仓笔（纯函数，单测直接调）。入参顺序 = 台账生成顺序（时间正序）。 */
export function buildOthersDays(others: PaperTrade[]): OthersDay[] {
  const byDay = new Map<string, Map<string, { t: number; row: OthersRow }>>();
  let dupesByDay = new Map<string, number>();

  for (let i = 0; i < others.length; i++) {
    const t = others[i];
    let bucket = byDay.get(t.recDay);
    if (!bucket) {
      bucket = new Map();
      byDay.set(t.recDay, bucket);
      dupesByDay.set(t.recDay, 0);
    }
    const row: OthersRow = { code: t.code, name: t.name, state: t.state, why: t.why, refPrice: t.refPrice };
    const seen = bucket.get(t.code);
    if (!seen) {
      bucket.set(t.code, { t: batchTimeOf(t.logId, i), row });
    } else {
      /* 同票同日再来一条 ⇒ 取**批次更晚**的那条（当天最后一批才是最终名单） */
      const bt = batchTimeOf(t.logId, i);
      dupesByDay.set(t.recDay, (dupesByDay.get(t.recDay) ?? 0) + 1);
      if (bt >= seen.t) {
        seen.t = bt;
        seen.row = row;
      }
    }
  }

  return [...byDay.entries()]
    .map(([day, bucket]) => ({
      day,
      rows: [...bucket.values()].map((x) => x.row),
      dupes: dupesByDay.get(day) ?? 0
    }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0)); // 最近的信号日在最上面
}

export function PaperOthersTable({ others }: { others: PaperTrade[] }) {
  const dayList = useMemo(() => buildOthersDays(others), [others]);
  const [openAll, setOpenAll] = useState(false);

  /* 归并后的总笔数（标题用这个，不用 others.length —— 后者含重复批次） */
  const total = dayList.reduce((s, d) => s + d.rows.length, 0);
  const dupeDays = dayList.filter((d) => d.dupes > 0).length;
  /* 按原因分类计数：一眼看出"主要是买不到，还是预算不够" */
  const byState = new Map<string, number>();
  for (const d of dayList) for (const r of d.rows) byState.set(r.state, (byState.get(r.state) ?? 0) + 1);

  if (total === 0) return null;

  const COLLAPSED = 7;
  const shown = openAll ? dayList : dayList.slice(0, COLLAPSED);

  return (
    <div className="panel">
      <div className="panel-title">
        <span className="bar" />
        未建仓的 {total} 笔 · {dayList.length} 个交易日
        <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-faint)', fontWeight: 400 }}>
          （按纪律不建仓，不是漏记）
        </span>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
        {OTHER_ORDER.filter((s) => byState.has(s)).map((s) => (
          <span
            key={s}
            className="chip"
            title={OTHER_SHORT[s] + '：' + (s === 'missed' ? '次日一字板，买不到' : s === 'skipped' ? '被风控预算闸门挡下' : s === 'nodata' ? '日K取不到，不许用估算价建仓' : '次日尚未开盘，还没到成交时点')}
          >
            {OTHER_SHORT[s]} {byState.get(s)}
          </span>
        ))}
        {dupeDays > 0 && (
          <span className="chip" title="同一天跑过多批荐股，已按「同一信号日 + 同一只票」并成一行，只留最后一批的结果">
            已归并 {dupeDays} 天的重复批次
          </span>
        )}
      </div>
      <div className="verify-note" style={{ marginTop: 6 }}>
        风控预算不够、次日一字板买不到、日K取不到 —— 这三种都<b>不建仓</b>，也不计入战绩。
        悬停看代码 / 信号价 / 完整原因。
      </div>
      <div style={{ marginTop: 4 }}>
        {shown.map((d) => (
          <div
            key={d.day}
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'baseline',
              flexWrap: 'wrap',
              fontSize: 12,
              lineHeight: 1.7,
              padding: '2px 0',
              borderTop: '1px dashed var(--border)'
            }}
          >
            <b style={{ flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' }}>{d.day.slice(5)}</b>
            {d.rows.map((r) => (
              <span
                key={r.code}
                style={{ display: 'inline-flex', gap: 4, alignItems: 'baseline' }}
                title={`${r.code} · 信号价 ${Number.isFinite(r.refPrice) ? r.refPrice.toFixed(2) : '（无）'} · ${r.why || '（无原因记录）'}`}
              >
                <span className="td-name">{r.name}</span>
                <span style={{ color: 'var(--text-dim)', fontSize: 11 }}>
                  {OTHER_SHORT[r.state] ?? r.state}
                </span>
              </span>
            ))}
          </div>
        ))}
        {dayList.length > COLLAPSED && (
          <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setOpenAll((v) => !v)}>
            {openAll ? '收起' : '展开近 ' + dayList.length + ' 个交易日'}
          </button>
        )}
      </div>
    </div>
  );
}

/* ── 边界（2026-10-18 任务卡 085：整块下移到交易日志区最底部、默认折叠。
     它是本面板 DOM 的最后一节，即「对照视图 / 统计条之后」；文案一字未删，
     只把标题的「请务必看」收成折叠态标题「务必看」。 ── */
export function PaperBoundaryPanel({ snap, stats }: { snap: PaperSnapshot | null; stats: PaperStats | null }) {
  return (
    <details className="panel tj-boundary">
      <summary className="panel-title">
        <span className="bar" />
        这一份账户能做到和做不到的（务必看）
        <span className="tj-boundary-badge" title="首次使用建议点开看一次">新</span>
      </summary>
      <div style={{ fontSize: 12, lineHeight: 1.85, color: 'var(--text-dim)' }}>
        <div>
          · <b style={{ color: 'var(--text)' }}>它是"温度计"，不是"油门"。</b>
          页面上的每一笔都是<b>照纪律演算</b>出来的，不代表你能赚到这个数；它也<b>不会</b>反过来影响荐股引擎的
          任何参数、因子或阈值（这条是写死的红线）。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>买入端跟成绩单同口径，卖出端不同。</b>
          买入都与 S1~S4 一样走<b>次日开盘</b>；但卖出这边是本账户自己的纪律（8% 止损 / 三档止盈 / 到判定日），
          成绩单是「固定持 5 个交易日」。<b>两者数值不可换算</b>，只能并排看方向。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>两份止损必然不一样。</b>
          荐股卡片上的「止损参考」是随波动率自适应的（3%~15%），本账户为了口径写死、可复算，一律用 8%。
          所以同一只票会看到两个止损价 —— 本账户<b>只按 8% 那一条判</b>。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>「在产离场提示」只看不用。</b>
          荐股卡片上那组离场信号（RSI &gt; 80 / MACD 死叉 / 跌破 MA20 / 60 日涨幅 &gt; 60%），
          本账户只在末列<b>原样提示</b>，<b>不拿它平仓</b>。原因有实测数字：其中「MACD 死叉」是
          <b>状态</b>而不是当日事件，会连续多日成立 —— 拿同一份判据跑 60 只真实日K（13 万个交易日），
          <b>61.1% 的交易日都成立</b>。若让它驱动卖出，多数笔会在买入次日就被清掉，
          8% 止损和三档止盈就再也没机会生效（判据等于噪音）。所以退出判定<b>收窄</b>成三类可执行事件：
          8% 止损、三档止盈、判定日 —— 提示降为展示列。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>台账存在你自己这台电脑的浏览器里。</b>
          换设备、清浏览器数据、无痕模式都会丢；它也<b>不同步到任何云端</b>。
          {snap ? '（本机台账键：' + PAPER_DB_KEY + '）' : ''}
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>数据日与今天的距离。</b>
          {stats?.asOf ? '行情已推进到 ' + stats.asOf + '；' : ''}
          如果这段时间电脑没开机，回来点一次「推进到最新」就会把错过的判定<b>一次补齐</b> ——
          补出来的结果与每天跑一次<b>完全一样</b>（同一段代码、同样的日K）。
        </div>
        {snap?.builtAt && (
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 6 }}>
            台账口径版本 v{snap.version} · 开仓推进至 {snap.builtAt} · 起算日 {snap.startDate} · 判定日锚点 {snap.deadlineSeed}
          </div>
        )}
      </div>
    </details>
  );
}
