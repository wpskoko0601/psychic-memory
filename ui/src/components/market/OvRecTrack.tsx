/**
 * OvRecTrack.tsx —— 「昨日荐股结果」表（甲方 2026-10-24 工单改动 5，闭环补口）
 *
 * 【为什么存在】页面反复出现「休市 / 上一交易日」，但没有一块展示上次荐股的实际表现。
 *   本表 = 「上次推的票现在怎么样了」。
 *
 * 【零新口径】次日涨跌 = `buildHistoryDays`（RecHistory 同一函数）——
 *   荐股日收盘 → 下一交易日收盘，不复权、未扣费。本组件不自造任何公式。
 *   日K = `fetchDailyKSwitch`（荐股页同一取数入口，经全局开关与缓存）。
 *
 * 【只读】只读 `loadLogs()`（ss_recommend_logs），不写。
 *
 * 【空态】没有历史批次 → 「暂无历史荐股记录」；**区块本身不撤**（后续闭环的接口）。
 */
import { useEffect, useMemo, useState } from 'react';
import type { KlineBar } from '../../types';
import { useApp } from '../../context';
import { useMarket } from '../../data/store';
import { loadLogs, type RecLog } from '../pick/recLogStore';
import { buildHistoryDays, type HistRow } from '../pick/RecHistory';
import { fetchCaiyuanDailyK, barsCoverThrough } from '../../data/caiyuan';
import { fetchKline, fetchQuote } from '../../data/api';
import { ymdOf } from '../../lib/recSettle';
import { fmtPrice, fmtSign } from '../../utils/format';
import { FlashNum } from '../common/FlashNum';

export function OvRecTrack({ active }: { active: boolean }) {
  const [rows, setRows] = useState<HistRow[] | null>(null);
  const [day, setDay] = useState('');
  const [idle, setIdle] = useState(false);
  /* 【2026-10-24 甲方拍板】行可点开个股详情 —— 与风控页同通道（useMarket stocks + openStock） */
  const { stocks } = useMarket();
  const { openStock } = useApp();

  /* 【2026-11-03 甲方：昨日荐股也应带实时价】复用 App 全局行情（useMarket.stocks，与「盘感」闪灯同源，
     非新数据源，不违反「不新开数据源」硬约束）。每只票按 code 取最新价：涨红跌绿 + 变化闪灯，与全站一致。
     取不到（如高价股被入口门挡掉）留「—」。 */
  /* 【2026-11-05 加】池外票的实时价兜底（见下方 effect）。
     liveMap 来自 `market.stocks`（过了「数据入口第一道门」：ST/科创板北交所/强周期资源类/高价），
     而**引擎名单里可能有池外的票** ⇒ liveMap 取不到 ⇒ 「当前价」显示「—」，
     而同行其它价格列（走财源 K 线、不过门）却都有值 ⇒ **同一行一半有值一半空，像坏了**。
     实抓：600188 兖矿能源（强周期资源类）就是这样。 */
  const [extraLive, setExtraLive] = useState<Map<string, { price: number; pct: number }>>(
    new Map()
  );
  const liveMap = useMemo(() => {
    const m = new Map<string, { price: number; pct: number }>();
    for (const s of stocks) {
      if (Number.isFinite(s.price) && s.price > 0) m.set(s.code, { price: s.price, pct: s.pct });
    }
    /* 池外票的兜底价（腾讯批量报价）—— 只补没有的，不覆盖行情池里的值 */
    for (const [c, v] of extraLive) if (!m.has(c)) m.set(c, v);
    return m;
  }, [stocks, extraLive]);

  /* 【2026-11-05】池外票的实时价兜底：名单里凡是 `market.stocks` 没有的（被入口门挡掉的），
     单独拉一次腾讯批量报价补上。
     ⚠️ **不过任何门**（不加 isHighPrice / isResourceIndustry / isRiskWarnName…）——
        与自选盘点同一口径：入口门管的是「能不能被选出来」，不是「能不能被看见」
        （`scripts/probe-watch-pool.mjs` 守这条）。**只喂这张表**，绝不写回 `market.stocks`
        （写回 = 绕开第一道门，那条硬约束就破了）。
     ⚠️ 与另一个会话的 7d54376（「昨日荐股」退一天）不重叠：它改的是「取哪份名单」，
        这里补的是「名单里的票在行情池外时怎么显示现价」。 */
  useEffect(() => {
    if (!active) return;
    /* ⚠️⚠️ `need` 只看「不在行情池（market.stocks）」的票，**不看 liveMap** ——
       若按 liveMap 算，会出现「补上 → liveMap 有了 → need 变空 → 把 extraLive 清空
       → liveMap 又缺 → 再补」的死循环（2026-11-05 实测：表格永远显示「—」，
       console 里 effect 反复触发 5 次）。 */
    const inPool = new Set(stocks.map((s) => s.code));
    const need = [...new Set((rows ?? []).map((r) => r.code).filter((c) => c && !inPool.has(c)))];
    if (need.length === 0) return;   // ← **不**清空 extraLive：它可能正被 liveMap 用着
    let alive = true;
    void (async () => {
      try {
        const q = await fetchQuote(need);
        const m = new Map<string, { price: number; pct: number }>();
        for (const [c, r] of q) {
          const price = Number(r.price);
          if (Number.isFinite(price) && price > 0) {
            const pct = Number(r.pct);
            m.set(c, { price, pct: Number.isFinite(pct) ? pct : NaN });
          }
        }
        if (alive) setExtraLive(m);
      } catch {
        if (alive) setExtraLive(new Map());
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, rows, stocks]);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    (async () => {
      try {
        const logs = loadLogs().filter((l) => l.items.length > 0 && ymdOf(l.time) < ymdOf(Date.now()));
        if (logs.length === 0) {
          /* 【2026-11-10 甲方实抓·二次纠正】本表**只认浏览器自己的荐股记录**（ss_recommend_logs），
             **绝不回退引擎 authority 名单**。引擎名单是「候选池」，不是「本页实际荐股」——
             回退会把 10 只候选错标成「昨日荐股」，而用户那边那天根本没跑荐股（无记录）。
             ⇒ 没记录就老实写「无记录」，不拿引擎名单充数。 */
          if (alive) {
            setRows([]);
            setDay('');
          }
          return;
        }
        const latest = logs.reduce((a, b) => (a.time > b.time ? a : b));
        const codes = [...new Set(latest.items.map((it) => it.code))];
        const barsMap = new Map<string, KlineBar[]>();
        /* 主路径：caiyuan 批量（一次请求拿全部，避免逐票并发被浏览器连接上限丢弃）。
           后端偶发 502/超时（已实测线上 /api/caiyuan 抖动），故失败时重试一次。 */
        let map: Record<string, KlineBar[]> | null = null;
        for (let attempt = 0; attempt < 2 && !map; attempt++) {
          try {
            map = (await fetchCaiyuanDailyK(codes, 250)) as Record<string, KlineBar[]>;
          } catch (e) {
            console.warn('[OvRecTrack] caiyuan 批量第' + (attempt + 1) + '次失败：' + (e instanceof Error ? e.message : String(e)));
            if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
          }
        }
        if (map) {
          for (const c of codes) {
            const arr = (map[c] || []) as unknown as KlineBar[];
            if (arr && arr.length > 0) barsMap.set(c, arr);
          }
        }
        /* 兜底：caiyuan 没拿全的票走腾讯实时线。**逐票【顺序】拉**——
           并发请求会被浏览器/腾讯限流把后发的丢弃（正是此前 2 只暂缺的根因），串行则稳。
           【2026-11-16 修「数据暂缺」】「拿全」改按**日期覆盖**判：引擎快照对池外票停更
           （实测 603618/002309/000811 的 signal_quote 止于 2026-11-02），60 根旧 K 也让
           `barsMap.has(c)` 成立 ⇒ rowOf 按日期精确匹配找不到荐股日那根 ⇒ 整行「数据暂缺」。
           现在必须含荐股日那根才算拿全；缺则退腾讯（全量、直接替换旧段，不复权同口径）。 */
        const recDay = ymdOf(latest.time); // = buildHistoryDays 选中的那天（最新批次日）
        for (const c of codes) {
          const have = barsMap.get(c);
          if (have && barsCoverThrough(have, recDay)) continue;
          try {
            const bars = await fetchKline(c, 'day', undefined, { adjust: 'none' });
            if (bars && bars.length > 0) barsMap.set(c, bars);
          } catch (e) {
            console.warn('[OvRecTrack] 单票 K线取不到 ' + c + '：' + (e instanceof Error ? e.message : String(e)));
          }
        }
        const today = ymdOf(Date.now());
        const target = buildHistoryDays(logs, barsMap, Date.now()).find((d) => d.day < today && !d.empty);
        if (!alive) return;
        setDay(target?.day ?? '');
        setRows(target?.rows ?? []);
      } catch {
        if (alive) setIdle(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [active]);

  const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '');

  /* 【2026-11-02 甲方：信息太少、空的空、一百只划拉不到头】三刀：
     ① 头部补汇总（涨跌家数/平均/胜率）——折叠时信息也不丢；
     ② 列合并压紧（名称+代码一列、荐日收盘→次日一列；状态列只在有非"已了结"行时才出现）；
     ③ 默认只显 5 行 + 「展开全部/收起」，一百只也不用划拉。 */
  const settled = (rows ?? []).filter((r) => r.state === 'ok' && Number.isFinite(r.nextPct));
  const win = settled.filter((r) => r.nextPct > 0).length;
  const lose = settled.filter((r) => r.nextPct < 0).length;
  const avg =
    settled.length > 0 ? settled.reduce((s, r) => s + r.nextPct, 0) / settled.length : NaN;
  const winRate = settled.length > 0 ? (win / settled.length) * 100 : NaN;
  const hasAbnormal = (rows ?? []).some((r) => r.state !== 'ok');
  const [expanded, setExpanded] = useState(false);
  const COLLAPSED_N = 5;
  const shown = expanded || !rows ? rows : rows.slice(0, COLLAPSED_N);

  return (
    <section className="ov-rectrack" aria-label="昨日荐股结果">
      <header className="ov-rt-h">
        <b>昨日荐股结果</b>
        {/* 【2026-11-10 甲方实抓·二次纠正】本表**只认浏览器荐股记录**（ss_recommend_logs），
            不回退引擎候选名单。引擎名单是候选池、不是荐股，回退会把它错标成「本页荐股」，
            而用户那边那天根本没跑荐股。没记录就写「无记录」，不拿引擎名单充数。 */}
        <span className="ov-rt-meta">
          {rows && rows.length > 0
            ? `上次荐股 ${day.slice(5).replace('-', '/')} 荐股 ${rows.length} 只`
            : '暂无荐股记录'}
        </span>
        <span className="ov-rt-meta" style={{ opacity: 0.75 }}>
          来源：本页荐股记录（ss_recommend_logs），无记录即无荐股，不回退引擎候选名单
        </span>
        {settled.length > 0 && (
          <span className="ov-rt-sum">
            涨 <b className="up">{win}</b> / 跌 <b className="down">{lose}</b>
            {' · '}平均 <b className={tone(avg)}>{fmtSign(avg)}</b>
            {' · '}胜率 <b>{winRate.toFixed(0)}%</b>
          </span>
        )}
      </header>
      {idle || rows === null ? (
        rows && rows.length === 0 ? (
          <div className="ov-rt-empty">上次未出票（冰点或未达条件）。</div>
        ) : (
          <div className="ov-rt-empty">暂无历史荐股记录 —— 跑一次「手动荐股」，下一交易日这里就开始跟踪。</div>
        )
      ) : (
        <>
          <div className="fl-scroll">
            <table className="lg-table ov-rt-table">
              <thead>
                <tr>
                  <th className="c-name">名称 / 代码</th>
                  <th className="c-num">荐股日涨跌</th>
                  <th className="c-num">荐股日收盘</th>
                  <th className="c-num">次日收盘</th>
                  <th className="c-num">次日涨跌</th>
                  <th className="c-num">当前价</th>
                  {hasAbnormal && <th className="c-state">状态</th>}
                </tr>
              </thead>
              <tbody>
                {(shown ?? []).map((r) => {
                  const pending = r.state === 'pending';
                  const ok = r.state === 'ok';
                  const live = liveMap.get(r.code);
                  return (
                    <tr
                      key={r.code}
                      className="ov-rt-row"
                      title="点开个股详情"
                      onClick={() => {
                        const s = stocks.find((x) => x.code === r.code);
                        if (s) openStock(s);
                      }}
                    >
                      <td className="c-name">
                        <b>{r.name}</b>
                        <span className="ov-rt-code">{r.code}</span>
                      </td>
                      <td className={'c-num ' + (Number.isFinite(r.dayPct) ? tone(r.dayPct) : '')}>
                        {Number.isFinite(r.dayPct) ? fmtSign(r.dayPct) : <span className="dim">—</span>}
                      </td>
                      <td className="c-num">
                        {Number.isFinite(r.dayClose) ? fmtPrice(r.dayClose) : <span className="dim">—</span>}
                      </td>
                      <td className="c-num">
                        {Number.isFinite(r.nextClose) ? fmtPrice(r.nextClose) : <span className="dim">—</span>}
                      </td>
                      <td className={'c-num ' + (Number.isFinite(r.nextPct) ? tone(r.nextPct) : '')}>
                        {Number.isFinite(r.nextPct) ? fmtSign(r.nextPct) : <span className="dim">—</span>}
                      </td>
                      <td className={'c-num ' + (live ? tone(live.pct) : '')}>
                        {live ? <FlashNum v={live.price} fmt={fmtPrice} /> : <span className="dim">—</span>}
                      </td>
                      {hasAbnormal && (
                        <td className="c-state">
                          <span className={'rt-state' + (ok ? ' ok' : '') + (pending ? '' : ok ? '' : ' bad')}>
                            {ok ? '已了结' : pending ? '待次日收盘' : '数据暂缺'}
                          </span>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {rows.length > COLLAPSED_N && (
            <button type="button" className="ov-rt-toggle" onClick={() => setExpanded((v) => !v)}>
              {expanded ? '收起 ▴' : `展开全部 ${rows.length} 只 ▾`}
            </button>
          )}
        </>
      )}
    </section>
  );
}
