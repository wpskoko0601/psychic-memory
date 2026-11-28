/**
 * TradeJournalPanel.tsx —— 交易日志：**「你 vs 系统」偏差账**（2026-10-18 任务卡 081）
 *
 * 【这一页回答的问题】影子账户记的是「系统会怎么做」；这里记「你实际做了什么」，两条放一起照。
 *
 * 【挂载位置（申报）】持仓页「纸上模拟账户」面板内部 —— 对照需要的影子仓逐笔（开仓日/平仓腿/被挡原因）
 *   由 PaperAccountPanel 推进后经 props 传入，**本组件不拉日K、不重算影子仓**。
 *
 * 【数据】手动录入的实际交易（代码/方向/股数/价格/日期/备注）存本机 localStorage 键
 *   `ss_trade_log`（本文件唯一读写方）。**不进云同步白名单**（照 ss_paper_account 先例：
 *   换设备、清浏览器数据即失，页面明示）。上限 500 条，超出丢最旧（防 localStorage 无限膨胀）。
 *
 * 【对照口径（申报）】同一交易日、同一标的，影子仓的动作按优先级取第一项：
 *   ① 同日开仓（buyDate 命中） ② 同日有平仓腿 ③ 同批信号被预算闸门挡下（skipped）
 *   ④ 其余一律「系统无动作」（附原因：同日有信号未建仓 / 持有中无动作 / 无此标的 / 未推进）。
 *   用户买 + 系统买 ⇒ 同向；用户卖 + 系统卖 ⇒ 同向；其余方向组合 ⇒ 逆向。
 *
 * 【红线】纯手动记录 + 对照展示：**无任何自动下单、自动提醒、自动删改**；
 *   不回写影子仓、荐股记录、风控规则任何一个既有键；不反向哺育引擎。
 *
 * 【统计降级（照 A25）】没有可结算的记录 ⇒ 显示「样本不足」，不编数字。
 *   实际侧收益 = FIFO 配对已实现盈亏 + 余仓按最新行情估的浮盈（行情里没有的代码**明示未估值**，
 *   不许用成交价凑数）。
 */
import { useMemo, useState } from 'react';
import { useMarket } from '../../data/store';
import { exitTextOf, type PaperStats, type PaperTrade } from '../../lib/paperAccount';
import { ymdLocal } from '../../utils/format';

/* ══════════ 一、本机存储（ss_trade_log，唯一读写方在本文件） ══════════ */

export const TRADE_LOG_KEY = 'ss_trade_log';
const TRADE_LOG_VERSION = 1;
const TRADE_LOG_CAP = 500;

export type TradeSide = 'buy' | 'sell';

export interface TradeEntry {
  id: string;
  /** 6 位代码 */
  code: string;
  side: TradeSide;
  shares: number;
  price: number;
  /** 成交日 YYYY-MM-DD（用户手填，不替用户猜） */
  date: string;
  note: string;
  createdAt: number;
}

export function loadTradeLog(): TradeEntry[] {
  try {
    const raw = localStorage.getItem(TRADE_LOG_KEY);
    if (!raw) return [];
    const v = JSON.parse(raw) as { version?: number; entries?: unknown };
    if (!v || !Array.isArray(v.entries)) return [];
    return v.entries.filter(
      (e): e is TradeEntry =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as TradeEntry).id === 'string' &&
        typeof (e as TradeEntry).code === 'string' &&
        typeof (e as TradeEntry).date === 'string'
    );
  } catch {
    return [];
  }
}

export function saveTradeLog(entries: TradeEntry[]): boolean {
  try {
    localStorage.setItem(
      TRADE_LOG_KEY,
      JSON.stringify({ version: TRADE_LOG_VERSION, entries: entries.slice(-TRADE_LOG_CAP) })
    );
    return true;
  } catch {
    return false;
  }
}

/* ══════════ 二、对照（纯函数）：一笔实际交易 vs 影子仓同日同标的动作 ══════════ */

export type Verdict = '同向' | '逆向' | '系统无动作';

export interface SysHit {
  verdict: Verdict;
  /** 系统侧明细（人话，展示用） */
  detail: string;
}

export function compareOne(e: TradeEntry, trades: PaperTrade[]): SysHit {
  const same = trades.filter((t) => t.code === e.code);
  if (same.length === 0) {
    return { verdict: '系统无动作', detail: '影子仓无此标的记录' };
  }
  /* ① 同日开仓 */
  const bought = same.find(
    (t) => (t.state === 'open' || t.state === 'closed') && t.buyDate === e.date
  );
  if (bought) {
    return {
      verdict: e.side === 'buy' ? '同向' : '逆向',
      detail: `影子仓同日开仓 ${bought.shares.toLocaleString()} 股 @ ${bought.buyPrice?.toFixed(2) ?? '?'}`
    };
  }
  /* ② 同日有平仓腿（系统也动了卖出方向） */
  const legHit = same.find((t) => t.legs.some((l) => l.date === e.date));
  if (legHit) {
    const legs = legHit.legs.filter((l) => l.date === e.date);
    return {
      verdict: e.side === 'sell' ? '同向' : '逆向',
      detail: '影子仓同日平仓：' + exitTextOf(legs)
    };
  }
  /* ③ 同批信号被预算闸门挡下 */
  const blocked = same.find((t) => t.recDay === e.date && t.state === 'skipped');
  if (blocked) {
    return { verdict: '系统无动作', detail: '影子仓同批信号被挡（未开仓）：' + blocked.why };
  }
  /* ④ 其余一律无动作，原因照实分拣 */
  const sigOther = same.find((t) => t.recDay === e.date);
  if (sigOther) {
    return { verdict: '系统无动作', detail: '影子仓同日有信号但未建仓：' + sigOther.why };
  }
  const held = same.find((t) => t.state === 'open');
  if (held) {
    return { verdict: '系统无动作', detail: `影子仓持有中但当日无动作（${held.buyDate} 开仓）` };
  }
  return { verdict: '系统无动作', detail: '影子仓有此标的但当日无动作' };
}

/* ══════════ 三、实际侧结算（FIFO 配对，纯函数） ══════════ */

export interface FifoResult {
  /** 已实现盈亏（元）：卖出配对早先的买入 */
  realized: number;
  /** 已配对的卖出笔数 */
  matchedSells: number;
  /** 余仓：code → { 股数, 成本（元） } */
  openByCode: Map<string, { shares: number; cost: number }>;
}

export function fifoSettle(entries: TradeEntry[]): FifoResult {
  const lots = new Map<string, { shares: number; price: number }[]>();
  let realized = 0;
  let matchedSells = 0;
  const ordered = [...entries].sort((a, b) =>
    a.date === b.date ? a.createdAt - b.createdAt : a.date < b.date ? -1 : 1
  );
  for (const e of ordered) {
    if (e.side === 'buy') {
      const arr = lots.get(e.code) ?? [];
      arr.push({ shares: e.shares, price: e.price });
      lots.set(e.code, arr);
    } else {
      const arr = lots.get(e.code) ?? [];
      let left = e.shares;
      while (left > 0 && arr.length > 0) {
        const lot = arr[0];
        const m = Math.min(left, lot.shares);
        realized += (e.price - lot.price) * m;
        matchedSells++;
        left -= m;
        lot.shares -= m;
        if (lot.shares <= 0) arr.shift();
      }
      lots.set(e.code, arr);
    }
  }
  const openByCode = new Map<string, { shares: number; cost: number }>();
  for (const [code, arr] of lots) {
    const shares = arr.reduce((a, l) => a + l.shares, 0);
    if (shares > 0) openByCode.set(code, { shares, cost: arr.reduce((a, l) => a + l.shares * l.price, 0) });
  }
  return { realized, matchedSells, openByCode };
}

/* ══════════ 四、组件 ══════════ */

const toneOf = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const money = (n: number) => (n >= 0 ? '+' : '') + Math.round(n).toLocaleString('zh-CN');
const VERDICT_CLASS: Record<Verdict, string> = { 同向: 'tj-v-same', 逆向: 'tj-v-opp', 系统无动作: 'tj-v-none' };

export function TradeJournalPanel({
  trades,
  shadowStats
}: {
  trades: PaperTrade[];
  shadowStats: PaperStats | null;
}) {
  const market = useMarket();
  const [entries, setEntries] = useState<TradeEntry[]>(() => loadTradeLog());
  const [code, setCode] = useState('');
  const [side, setSide] = useState<TradeSide>('buy');
  const [shares, setShares] = useState('');
  const [price, setPrice] = useState('');
  const [date, setDate] = useState(() => ymdLocal());
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');
  const [savedWarn, setSavedWarn] = useState(false);

  const nameOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of market.stocks) m.set(s.code, s.name);
    return m;
  }, [market.stocks]);
  const priceOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of market.stocks) if (Number.isFinite(s.price) && s.price > 0) m.set(s.code, s.price);
    return m;
  }, [market.stocks]);

  const add = () => {
    setMsg('');
    const c = code.trim();
    const sh = Math.floor(Number(shares));
    const px = Number(price);
    if (!/^\d{6}$/.test(c)) return setMsg('代码要 6 位数字');
    if (!Number.isFinite(sh) || sh <= 0) return setMsg('股数要大于 0 的整数');
    if (!Number.isFinite(px) || px <= 0) return setMsg('价格要大于 0');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setMsg('日期没填对');
    const entry: TradeEntry = {
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      code: c,
      side,
      shares: sh,
      price: px,
      date,
      note: note.trim().slice(0, 120),
      createdAt: Date.now()
    };
    const next = [...entries, entry];
    const ok = saveTradeLog(next);
    setEntries(loadTradeLog());
    setSavedWarn(!ok);
    if (ok) {
      setCode('');
      setShares('');
      setPrice('');
      setNote('');
      setMsg('已记一笔（仅存本机）');
    } else {
      setMsg('⚠️ 本次没能写入本机存储，退出浏览器后会丢');
    }
  };

  const remove = (id: string) => {
    if (!window.confirm('删掉这一条手动记录？（只删日志，不动影子仓）')) return;
    const next = entries.filter((e) => e.id !== id);
    saveTradeLog(next);
    setEntries(next);
  };

  /* 实际侧结算：FIFO 已实现 + 余仓按最新行情估值（估不到的明示，不凑数） */
  const settle = useMemo(() => fifoSettle(entries), [entries]);
  const valuation = useMemo(() => {
    let unrealized = 0;
    let unvalued = 0;
    for (const [codeKey, pos] of settle.openByCode) {
      const px = priceOf.get(codeKey);
      if (px !== undefined && Number.isFinite(px)) unrealized += px * pos.shares - pos.cost;
      else unvalued++;
    }
    return { unrealized, unvalued };
  }, [settle, priceOf]);

  const rows = useMemo(
    () =>
      [...entries]
        .sort((a, b) => (a.date === b.date ? b.createdAt - a.createdAt : a.date < b.date ? 1 : -1))
        .map((e) => ({ e, hit: compareOne(e, trades) })),
    [entries, trades]
  );

  const hasAnyValuation = entries.length > 0 && (settle.matchedSells > 0 || valuation.unvalued < settle.openByCode.size);
  const shadowOk = !!shadowStats && shadowStats.opened > 0;

  return (
    <div className="panel trade-journal">
      <div className="panel-title">
        <span className="bar" />
        交易日志 · 你 vs 系统（手动记录）
      </div>
      {/* ── 录入（2026-10-18 任务卡 085：说明下沉，表单提到最前 —— 打开即录）── */}
      <div className="tj-form">
        <input
          className="tj-code"
          placeholder="代码（6 位）"
          value={code}
          inputMode="numeric"
          maxLength={6}
          onChange={(ev) => setCode(ev.target.value.replace(/\D/g, ''))}
          style={{ width: 110 }}
        />
        <select value={side} onChange={(ev) => setSide(ev.target.value as TradeSide)}>
          <option value="buy">买入</option>
          <option value="sell">卖出</option>
        </select>
        {nameOf.get(code.trim()) && (
          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>{nameOf.get(code.trim())}</span>
        )}
        <input
          className="tj-shares"
          placeholder="股数"
          value={shares}
          inputMode="numeric"
          onChange={(ev) => setShares(ev.target.value.replace(/\D/g, ''))}
          style={{ width: 90 }}
        />
        <input
          className="tj-price"
          placeholder="成交价"
          value={price}
          inputMode="decimal"
          onChange={(ev) => setPrice(ev.target.value.replace(/[^\d.]/g, ''))}
          style={{ width: 90 }}
        />
        <input className="tj-date" type="date" value={date} onChange={(ev) => setDate(ev.target.value)} />
        <input
          className="tj-note"
          placeholder="备注（可空，120 字内）"
          value={note}
          maxLength={120}
          onChange={(ev) => setNote(ev.target.value)}
          style={{ flex: 1, minWidth: 140 }}
        />
        <button className="btn btn-sm tj-add" onClick={add}>
          记一笔
        </button>
      </div>
      {msg && (
        <div style={{ fontSize: 12, marginTop: 4, color: savedWarn ? 'var(--warn)' : 'var(--text-dim)' }}>{msg}</div>
      )}

      {/* ── 说明下沉（任务卡 085）：原文一字未删，只从表单上方移到下方并默认收起，
           首屏让给录入区 ── */}
      <details className="tj-notes">
        <summary>数据存在哪 · 有哪些限制（点开看）</summary>
        <div className="tj-notes-body">
        <div className="panel-desc" style={{ marginBottom: 8 }}>
          影子账户记的是<b>「系统会怎么做」</b>；这里由你手动记<b>「你实际做了什么」</b>，两条放在一起照偏差。
          每笔自动对照<b>同日</b>影子仓对同一标的的动作：<span className="tj-v tj-v-same">同向</span>
          <span className="tj-v tj-v-opp">逆向</span>
          <span className="tj-v tj-v-none">系统无动作</span>（挡了 / 没买 / 无此标的，原因照实给）。
        </div>
        <div
          style={{
            border: '1px solid var(--warn)',
            borderLeft: '4px solid var(--warn)',
            borderRadius: 8,
            background: 'rgba(224,182,76,0.07)',
            padding: '8px 11px',
            fontSize: 12,
            lineHeight: 1.75
          }}
        >
          <b style={{ color: 'var(--warn)' }}>纯手动记录，无任何自动下单 / 自动提醒</b>
          <div style={{ color: 'var(--text-dim)', fontSize: 12, marginTop: 2 }}>
            · 只存<b>本机浏览器</b>（键 <code>ss_trade_log</code>），<b>不进云同步</b>——换设备、清浏览器数据会丢。
            <br />· 只<b>读</b>影子仓做对照，不回写荐股记录 / 风控规则 / 影子仓任何一个键；数据不反向哺育引擎。
            <br />· 上限 {TRADE_LOG_CAP} 条，超出丢最旧。
          </div>
        </div>
        </div>
      </details>

      {/* ── 累计统计条：实际 vs 影子 ── */}
      <div className="verify-grid" style={{ marginTop: 10 }}>
        <div className="verify-card">
          <div className="verify-title">你的实际交易（本页手动记录）</div>
          <div className="verify-body">
            {entries.length === 0 ? (
              <div className="verify-note">样本不足（还没有录入，记一笔后这里开始算）</div>
            ) : (
              <>
                <div className="verify-row">
                  <span>记录笔数</span>
                  <b>{entries.length} 笔</b>
                </div>
                <div className="verify-row">
                  <span>已实现盈亏（FIFO 配对）</span>
                  <b className={toneOf(settle.realized)}>{money(settle.realized)} 元</b>
                </div>
                {settle.openByCode.size > 0 && (
                  <div className="verify-row">
                    <span>余仓浮盈（按最新价）</span>
                    <b className={hasAnyValuation ? toneOf(valuation.unrealized) : ''}>
                      {hasAnyValuation ? money(valuation.unrealized) + ' 元' : '未估值'}
                    </b>
                  </div>
                )}
                <div className="verify-note">
                  {settle.matchedSells === 0 && settle.openByCode.size === 0
                    ? '样本不足（买卖还没配上对，算不出收益）'
                    : '已配对卖出 ' + settle.matchedSells + ' 笔' +
                      (valuation.unvalued > 0 ? ' · ' + valuation.unvalued + ' 只余仓行情里没有，未估值（不凑数）' : '')}
                </div>
              </>
            )}
          </div>
        </div>
        <div className="verify-card">
          <div className="verify-title">影子账户（纸上模拟仓 · 同页上方推进）</div>
          <div className="verify-body">
            {shadowOk && shadowStats ? (
              <>
                <div className="verify-row">
                  <span>盈亏金额</span>
                  <b className={toneOf(shadowStats.pnl)}>{money(shadowStats.pnl)} 元</b>
                </div>
                <div className="verify-row">
                  <span>账户收益</span>
                  <b className={toneOf(shadowStats.totalPct)}>
                    {shadowStats.totalPct >= 0 ? '+' : ''}
                    {shadowStats.totalPct.toFixed(2)}%
                  </b>
                </div>
                <div className="verify-note">
                  已建仓 {shadowStats.opened} 笔（持有 {shadowStats.open} · 清仓 {shadowStats.closed}）
                  · 与实际侧口径不同，数值只并排看方向
                </div>
              </>
            ) : (
              <div className="verify-note">样本不足（影子仓还没有已建仓的笔 —— 上方荐股信号建仓后开始算）</div>
            )}
          </div>
        </div>
      </div>

      {/* ── 逐笔对照 ── */}
      {rows.length === 0 ? (
        <div className="empty" style={{ marginTop: 10 }}>
          <div className="big">✎</div>
          还没有手动记录 —— 上面填一行，点「记一笔」。
        </div>
      ) : (
        <div style={{ overflowX: 'auto', marginTop: 10 }}>
          <table className="tj-table">
            <thead>
              <tr>
                <th style={{ textAlign: 'left' }}>日期</th>
                <th style={{ textAlign: 'left' }}>股票</th>
                <th style={{ textAlign: 'left' }}>方向</th>
                <th style={{ textAlign: 'right' }}>股数</th>
                <th style={{ textAlign: 'right' }}>价格</th>
                <th style={{ textAlign: 'right' }}>金额</th>
                <th style={{ textAlign: 'left' }}>对照</th>
                <th style={{ textAlign: 'left' }}>系统侧</th>
                <th style={{ textAlign: 'left' }}>备注</th>
                <th style={{ textAlign: 'left' }}>删</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ e, hit }) => (
                <tr key={e.id}>
                  <td>{e.date}</td>
                  <td>
                    <b>{nameOf.get(e.code) ?? e.code}</b>{' '}
                    <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{e.code}</span>
                  </td>
                  <td className={e.side === 'buy' ? 'up' : 'down'}>{e.side === 'buy' ? '买入' : '卖出'}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{e.shares.toLocaleString()}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{e.price.toFixed(2)}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {Math.round(e.shares * e.price).toLocaleString()}
                  </td>
                  <td>
                    <span className={'tj-v ' + VERDICT_CLASS[hit.verdict]}>{hit.verdict}</span>
                  </td>
                  <td style={{ color: 'var(--text-dim)', fontSize: 12 }}>{hit.detail}</td>
                  <td style={{ color: 'var(--text-faint)', fontSize: 12 }}>{e.note}</td>
                  <td>
                    <button className="mini-btn" onClick={() => remove(e.id)} title="删除这条手动记录">
                      删
                    </button>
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
