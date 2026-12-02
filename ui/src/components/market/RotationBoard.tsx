// 相对轮动板（2026-12-01 · 吸收糖葫芦「相对轮动」）
//
// 【设计约束】
//  1. 数据零新接口：板块 code 是腾讯 pt 格式，直接喂 fetchKline(code,'day',code)；基准上证 sh000001。
//     都走 fetchKline 的 5 分钟缓存，不另建。
//  2. 限流：只取 ROWS 前 MAX_SECTORS 个（按当日涨幅排），并发 CONCURRENCY 个一组 ——
//     腾讯 ifzq 对密集请求会限流，详情页拉三条就撞过（见 useKline 注释），这里几十条更要分批。
//  3. 休市日 K 不变：拉过一次 5 分钟内不重拉。
//  4. 分位列用强度阶梯（strengthTier → s0..s4），禁红绿 —— v2 规范。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchKline } from '../../data/api';
import { rotationMatrix, sortedByWindow, strengthTier, type RotationRow } from '../../utils/rotation';
import { fmtPct } from '../../utils/format';
import type { KlineBar } from '../../types';
import { ROWS } from './sectorPanoramaCore';

const MAX_SECTORS = 30;
const CONCURRENCY = 6;
const BENCH_TX = 'sh000001';
const WINDOWS = [5, 20];
type Win = (typeof WINDOWS)[number];

type State =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'live'; rows: RotationRow[]; names: Map<string, string>; asOf: string }
  | { kind: 'error'; msg: string };

async function pooled<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  });
  await Promise.all(workers);
  return out;
}

export function RotationBoard() {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [win, setWin] = useState<Win>(5);
  const [asc, setAsc] = useState(false);
  const loadedAt = useRef(0);
  const seqRef = useRef(0);

  const load = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - loadedAt.current < 5 * 60 * 1000) return; // 跟 fetchKline 缓存同 TTL
    const seq = ++seqRef.current;
    setState({ kind: 'loading' });
    try {
      const targets = ROWS.slice(0, MAX_SECTORS);
      const bench = await fetchKline('000001', 'day', BENCH_TX);
      const names = new Map<string, string>();
      const sectors: Record<string, KlineBar[]> = {};
      await pooled(targets, CONCURRENCY, async (r) => {
        names.set(r.code, r.name);
        try {
          sectors[r.code] = await fetchKline(r.code, 'day', r.code);
        } catch {
          /* 单板块失败：留空，rotationMatrix 会给它 NaN */
        }
      });
      if (seq !== seqRef.current) return;
      const rows = rotationMatrix(sectors, bench, WINDOWS);
      const okCount = rows.filter((r) => Number.isFinite(r.windows[win]?.rs)).length;
      if (okCount === 0) {
        loadedAt.current = 0;
        setState({ kind: 'error', msg: '板块历史不可用（行情源限流或未返回）' });
        return;
      }
      loadedAt.current = Date.now();
      setState({ kind: 'live', rows, names, asOf: bench[bench.length - 1]?.date ?? '' });
    } catch (e) {
      if (seq !== seqRef.current) return;
      loadedAt.current = 0;
      setState({ kind: 'error', msg: (e as Error)?.message || '板块历史不可用' });
    }
  }, [win]);

  useEffect(() => {
    void load(false);
    return () => {
      seqRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const view = useMemo(
    () => (state.kind === 'live' ? sortedByWindow(state.rows, win, asc) : []),
    [state, win, asc]
  );

  if (state.kind === 'loading') {
    return (
      <div className="rot-board">
        <div className="rot-head">
          <span className="rot-title">相对轮动</span>
          <span className="rot-meta">拉取板块历史中…</span>
        </div>
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className="rot-board">
        <div className="rot-head">
          <span className="rot-title">相对轮动</span>
          <span className="rot-meta rot-meta--err">{state.msg}</span>
          <button type="button" className="btn btn-sm" onClick={() => void load(true)}>
            重试
          </button>
        </div>
      </div>
    );
  }
  if (state.kind !== 'live') {
    // idle：还没触发首次拉取（正常不会出现，保留空态，避免把无名无日期的半成品画出来）
    return (
      <div className="rot-board">
        <div className="rot-head">
          <span className="rot-title">相对轮动</span>
          <span className="rot-meta">等待行情…</span>
        </div>
      </div>
    );
  }

  const nameOf = (code: string) => state.names.get(code) ?? code;
  // 名次分位分档：有效板块数（NaN 不算），每档固定 20%
  const totalValid = view.filter((x) => Number.isFinite(x.windows[win]?.rs)).length;

  return (
    <div className="rot-board">
      <div className="rot-head">
        <span className="rot-title">相对轮动</span>
        <span className="rot-meta">
          RS = 板块 n 日涨幅 − 上证 n 日涨幅{state.asOf ? ' · 截至 ' + state.asOf : ''}
        </span>
        <div className="rot-seg" role="tablist" aria-label="窗口">
          {WINDOWS.map((n) => (
            <button
              key={n}
              type="button"
              role="tab"
              aria-selected={win === n}
              className={`rot-seg__btn${win === n ? ' is-on' : ''}`}
              onClick={() => setWin(n as Win)}
            >
              {n} 日
            </button>
          ))}
        </div>
      </div>
      <div className="rot-table-wrap">
        <table className="rot-table" aria-label={`相对轮动 ${win} 日`}>
          <thead>
            <tr>
              <th className="rot-th rot-th--name">行业</th>
              <th className="rot-th rot-th--num" aria-sort={asc ? 'ascending' : 'descending'}>
                <button type="button" className="rot-sort" onClick={() => setAsc((v) => !v)}>
                  RS {asc ? '↑' : '↓'}
                </button>
              </th>
              <th className="rot-th rot-th--num">板块</th>
              <th className="rot-th rot-th--num">上证</th>
              <th className="rot-th rot-th--bar">强度</th>
            </tr>
          </thead>
          <tbody>
            {view.map((r) => {
              const w = r.windows[win];
              const nan = !w || !Number.isFinite(w.rs);
              const tier = strengthTier(w?.rank ?? NaN, totalValid);
              return (
                <tr key={r.code} className={nan ? 'is-nan' : undefined}>
                  <td className="rot-td rot-td--name">{nameOf(r.code)}</td>
                  <td className="rot-td rot-td--num rot-td--rs">{nan ? '' : fmtPct(w.rs)}</td>
                  <td className="rot-td rot-td--num">{nan ? '' : fmtPct(w.chg)}</td>
                  <td className="rot-td rot-td--num">{nan ? '' : fmtPct(w.benchChg)}</td>
                  <td className="rot-td rot-td--bar">
                    <span className={`rot-bar rot-bar--s${tier}`} aria-label={nan ? '无数据' : `强度第 ${tier + 1} 档`} />
                    {nan ? null : <span className="rot-rank">#{w.rank}</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
