# -*- coding: utf-8 -*-
"""全市场影子池 Rank IC 主判据评估（rankic-report-0.1.0，2026-11-17）。

【为什么有这个脚本】
残池 278 只上的 top10 超额功效太低（10 只票的日收益噪声巨大）。选股能力的
本质是**排序能力**，主判据改为全池日度 Rank IC：横截面 4000+ 只时，同样天数
下统计功效高一个量级。本脚本在影子全市场池（shadow_quote）上评估引擎 4 因子
+ 生产综合分，池切换（shadow_gate 9/9 连续 5 交易日）前后都能跑。

【口径（与 ic_metrics / factor_screening 完全一致，不另立一套）】
· 因子窗口：as-of 截断到 T（含），复权价上算（make_adj_window + adj_factor 表）
· 标签：T+1 开盘 → T+h 收盘，**不复权真实价**（可执行收益，ic_metrics 定死）
· 主指标：日度 Rank IC 均值 / ICIR / 正 IC 占比 / 分层多空差（毛 + 扣双边成本）
· t 值双口径：朴素 t = ICIR×sqrt(n)；**主判据用 Newey-West t（lag=h-1）**——
  重叠持有期的日度 IC 序列自相关，朴素 t 虚高（同 pooled t 虚高一个道理）
· 样本不足如实报 None，不许用 0 顶替

【数据】
只读 shadow_quote / adj_factor / trade_calendar，写 data/rankic_report.json。
--backfill N：给影子池补 N 个交易日的历史 K 线（写 shadow_quote，source 带
backfill: 前缀、shadow_id 带 backfill- 前缀，**绝不覆盖已有实时行**）。
回补行是已消费样本，只作诊断探针；报告里如实披露 live/backfill 行数构成。

【纪律】
本脚本不声称发现。任何「显著」要成为结论，必须先在 FACTOR-TRIAL-LEDGER
登记试验（m+1）再过聚类 + Holm/BH 校正——脚本输出的 t 只是原始证据。
不落决策库、不改配置、不碰 signal_quote。

用法：
    python scripts/rankic_report.py                    # 评估现有影子行情
    python scripts/rankic_report.py --backfill 60      # 先补 60 交易日历史再评估
    python scripts/rankic_report.py --backfill 60 --limit 50   # 回补冒烟
    python scripts/rankic_report.py --horizons 5,10,20
    python scripts/rankic_report.py --live-only        # 前向模式：只吃实时影子行
    python scripts/rankic_report.py --selfcheck        # 纯数学自检（不取数不联网）

退出码：0 正常 / 1 影子池无数据 / 2 参数错误。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sqlite3
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import factor_lib as fl                             # noqa: E402
import ic_metrics as icm                            # noqa: E402
import backtest_core as bt                          # noqa: E402

VERSION = "rankic-report-0.1.0"
MIN_NAMES = 30          # 横截面有效样本下限（同 factor_screening）
MIN_DAYS = 5            # IC 序列最少天数（同 icir_stats）
DEFAULT_HORIZONS = (5, 10, 20)


# ---------------------------------------------------------------- 纯数学
def newey_west_t(xs, lag: int):
    """IC 序列均值的 Newey-West t（Bartlett 核）。lag=0 时退化为朴素 t。

    重叠 h 日持有期的日度 IC 近似 MA(h-1)：相邻 h-1 个观测共享收益区间，
    朴素 t = mean/(std/sqrt(n)) 把自相关当独立，虚高。NW 用长程方差修正：
        S = gamma_0 + 2 * sum_{l=1..L} (1 - l/(L+1)) * gamma_l
        t = mean / sqrt(S / n)
    样本不足（n < 5 或 n <= lag）返回 None，不硬算。
    """
    xs = [x for x in xs if x is not None]
    n = len(xs)
    if n < MIN_DAYS or n <= lag:
        return None
    mean = sum(xs) / n
    dev = [x - mean for x in xs]
    # gamma 用 n-1 归一：lag=0 时 S=样本方差，t 与 icir_stats 的朴素 t 完全一致
    g0 = sum(d * d for d in dev) / (n - 1)
    s = g0
    for l in range(1, lag + 1):
        gl = sum(dev[i] * dev[i - l] for i in range(l, n)) / (n - 1)
        s += 2.0 * (1.0 - l / (lag + 1.0)) * gl
    if s <= 0:
        return None
    return mean / math.sqrt(s / n)


def _selfcheck() -> int:
    """纯数学自检：不取数、不联网。失败抛 AssertionError，退出码 3。"""
    # S1 NW lag=0 与朴素 t 一致
    xs = [0.02, -0.01, 0.03, 0.01, -0.02, 0.04, 0.0, 0.02, 0.01, -0.01]
    naive = icm.icir_stats(xs)["t"]
    nw0 = newey_west_t(xs, 0)
    assert naive is not None and nw0 is not None
    assert abs(naive - nw0) < 1e-3, (naive, nw0)
    # S2 正自相关序列（MA(4)，lag 1~4 自协方差恒正）：NW |t| 必须小于朴素 |t|
    import random
    rng = random.Random(7)                            # 固定种子，可复现
    eps = [rng.uniform(-1.0, 1.0) for _ in range(80)]
    ma = [0.01 + sum(eps[i - k] for k in range(5)) / 5.0 for i in range(4, 80)]
    t_naive = icm.icir_stats(ma)["t"]
    t_nw = newey_west_t(ma, 4)
    assert t_naive is not None and t_nw is not None
    assert abs(t_nw) < abs(t_naive), (t_naive, t_nw)
    # S3 样本不足返回 None，不硬算
    assert newey_west_t([0.01, 0.02], 4) is None
    assert newey_west_t([0.01] * 6, 5) is None
    # S4 完美排序 ⇒ Rank IC = +1（管线口径 sanity）
    fmap = {str(i): float(i) for i in range(50)}
    ymap = {str(i): float(i) * 0.001 for i in range(50)}
    assert abs(icm.rank_ic(fmap, ymap) - 1.0) < 1e-9
    # S5 常数因子无排序信息 ⇒ None（不是 0）
    assert icm.rank_ic({str(i): 1.0 for i in range(50)}, ymap) is None
    print("[rankic-selfcheck] S1~S5 全过（NW 退化/方向/样本闸/完美排序/常数因子）")
    return 0


# ---------------------------------------------------------------- 取数
def _load_shadow_bars(conn, live_only: bool = False):
    """shadow_quote → {code: [Bar 按日期升序]}，另返回 live/backfill 行数构成。

    live_only=True：只取实时影子行（source 不带 backfill: 前缀）——
    前向模式，样本外证据专用；回补的已消费样本一律不进。
    """
    bars, live, back = {}, 0, 0
    sql = ("SELECT trade_date, code, name, open, high, low, close, volume, amount, source "
           "FROM shadow_quote")
    if live_only:
        sql += " WHERE source NOT LIKE 'backfill:%'"
    sql += " ORDER BY code, trade_date"
    for d, code, name, o, h, l, c, vol, amt, src in conn.execute(sql):
        bars.setdefault(code, []).append(fl.Bar(d, o, h, l, c, vol, amt, name or ""))
        if str(src or "").startswith("backfill:"):
            back += 1
        else:
            live += 1
    return bars, {"live_rows": live, "backfill_rows": back}


def _adj_maps(conn, codes):
    out = {}
    for code in codes:
        out[code] = {d: float(f) for d, f in conn.execute(
            "SELECT date, factor FROM adj_factor WHERE code=?", (code,))}
    return out


def backfill_history(conn, n_days: int, limit: int = 0) -> dict:
    """给最新影子池补 n_days 个交易日历史，写 shadow_quote（backfill 标签）。

    只插不覆盖：已有 (trade_date, code) 行一律跳过——实时影子证据不可被回补改写。
    """
    row = conn.execute("SELECT MAX(trade_date) FROM shadow_quote").fetchone()
    latest = row[0] if row else None
    if not latest:
        raise SystemExit("[rankic] shadow_quote 为空，先跑 scripts/shadow_pool_run.py")
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM shadow_quote WHERE trade_date=?", (latest,))]
    if limit > 0:
        codes = codes[:limit]
    # 起点按日历倒推 n_days 个交易日（查表，不推算自然日——红线 1）
    prev = [r[0] for r in conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1 "
        "AND cal_date<? ORDER BY cal_date DESC LIMIT ?", (latest, n_days))]
    start = prev[-1] if prev else latest
    print("[rankic] 回补 %d 只 × %s ~ %s（%d 交易日）..." % (len(codes), start, latest, n_days))
    t0 = time.time()
    got, sources, failures = bt.fetch_history_bars(
        codes, start, latest, lambda c: c, ["sina", "tencent"])
    print("[rankic] 取到 %d 只 / 失败 %d（%.0fs）" % (len(got), len(failures), time.time() - t0))

    existing = set(conn.execute(
        "SELECT trade_date || '|' || code FROM shadow_quote"))
    tag = "backfill-" + dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    now = dt.datetime.now().replace(microsecond=0).isoformat()
    rows, skipped = [], 0
    for code, lst in got.items():
        for b in lst:
            if b.date > latest:
                continue
            if (b.date + "|" + code) in existing:
                skipped += 1
                continue
            rows.append((b.date, code, b.name or "", b.open, b.high, b.low, b.close,
                         b.volume, b.amount, tag, "backfill:" + sources.get(code, ""), now))
    conn.executemany(
        "INSERT INTO shadow_quote (trade_date, code, name, open, high, low, close, "
        "volume, amount, shadow_id, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT (trade_date, code) DO NOTHING", rows)
    conn.commit()
    print("[rankic] 回补写入 %d 行（跳过已有实时行 %d）" % (len(rows), skipped))
    return {"codes": len(got), "failures": len(failures), "rows_inserted": len(rows),
            "start": start, "end": latest, "tag": tag}


# ---------------------------------------------------------------- 评估
def evaluate(conn, cfg, horizons, live_only: bool = False) -> dict:
    bars, composition = _load_shadow_bars(conn, live_only)
    if not bars:
        return {"version": VERSION, "error": "shadow_quote 为空（前向模式下=还没有实时影子行情）"}
    specs = list(fl.all_factors())
    params_map = {s.name: fl.resolve_params(s, cfg, signal_env.cget_float)
                  for s in specs}
    weights = {s.name: float(params_map[s.name].get("weight", s.weight)) for s in specs}
    adj = _adj_maps(conn, list(bars.keys()))
    cost = float(signal_env.cget_float(cfg, "信号.回测双边费率", 0.0016))
    days = sorted({b.date for lst in bars.values() for b in lst})

    # 逐日横截面：因子值只算一次，各持有期共用
    per_day = []          # [(date, {factor: fmap}, {h: ymap})]
    for day in days:
        fmaps = {s.name: {} for s in specs}
        ymaps = {h: {} for h in horizons}
        for code, lst in bars.items():
            window = [b for b in lst if b.date <= day]
            if len(window) < 20:
                continue
            future = [b for b in lst if b.date > day]
            for h in horizons:
                if len(future) >= h and future[0].open and future[h - 1].close:
                    ymaps[h][code] = future[h - 1].close / future[0].open - 1.0
            aw = fl.make_adj_window(window, adj.get(code))
            for s in specs:
                if len(aw) < s.min_bars:
                    continue
                v = fl.compute_one(s, aw, params_map[s.name])
                if v is not None:
                    fmaps[s.name][code] = v
        # 生产综合分：与 signal_pipeline 同口径——z-score 归一 × 权重，
        # 缺失因子跳过、按在场权重之和归一（den>0 才出分）
        comp = {}
        norms = {s.name: fl.normalize_cross_section(fmaps[s.name], s.higher_is_better)
                 for s in specs}
        all_codes = set().union(*[set(m) for m in fmaps.values()]) if fmaps else set()
        for code in all_codes:
            num, den = 0.0, 0.0
            for s in specs:
                z = norms[s.name].get(code)
                if z is None:
                    continue
                w = weights[s.name]
                num += w * z
                den += w
            if den > 0:
                comp[code] = num / den
        fmaps["composite"] = comp
        if any(len(ymaps[h]) >= MIN_NAMES for h in horizons):
            per_day.append((day, fmaps, ymaps))

    names = [s.name for s in specs] + ["composite"]
    labels = {s.name: s.label for s in specs}
    labels["composite"] = "生产综合分（config 权重）"
    results = {}
    for name in names:
        results[name] = {"label": labels.get(name, name), "horizons": {}}
        for h in horizons:
            # 样本量按「因子值 ∩ 未来收益」交集口径披露
            per = [(d, {c: v for c, v in fm[name].items() if c in ym[h]}, ym[h])
                   for d, fm, ym in per_day
                   if len({c for c in fm.get(name, {}) if c in ym[h]}) >= MIN_NAMES]
            if not per:
                results[name]["horizons"][str(h)] = {"n_days": 0, "note": "无有效横截面"}
                continue
            ev = icm.evaluate_factor(per, round_trip_cost=cost)
            ic_series = [icm.rank_ic(fm, ym) for _d, fm, ym in per]
            sp_series = [icm.quantile_spread(fm, ym) for _d, fm, ym in per]
            t_nw = newey_west_t(ic_series, h - 1)
            sp_t_nw = newey_west_t(sp_series, h - 1)
            gross = ev["gross"]
            results[name]["horizons"][str(h)] = {
                "n_days": gross["ic"].get("n"),
                "n_names_avg": round(sum(len(fm) for _d, fm, _y in per) / len(per), 1),
                "ic_mean": gross["ic"].get("ic_mean"),
                "icir": gross["ic"].get("icir"),
                "t_naive": gross["ic"].get("t"),
                "t_nw": round(t_nw, 4) if t_nw is not None else None,
                "positive_ratio": gross["ic"].get("positive_ratio"),
                "spread_daily_gross": gross["spread"].get("mean"),
                "spread_daily_net": ev["net"]["spread"].get("mean"),
                "spread_t_nw": round(sp_t_nw, 4) if sp_t_nw is not None else None,
            }
    return {
        "version": VERSION,
        "generated_at": dt.datetime.now().replace(microsecond=0).isoformat(),
        "mode": "forward_live_only" if live_only else "mixed_with_backfill",
        "pool": "shadow_quote 全市场影子池（非决策池）",
        "composition": composition,
        "n_codes": len(bars),
        "date_range": [days[0], days[-1]],
        "n_signal_days": len(per_day),
        "cost_round_trip": cost,
        "label_caliber": "T+1 开盘 → T+h 收盘，不复权真实价；因子窗口复权 as-of",
        "t_primary": "Newey-West（lag=h-1）；朴素 t 仅对照",
        "disclaimer": "诊断探针，非结论。声称显著须先登记 FACTOR-TRIAL-LEDGER（m+1）再过 Holm/BH。"
                      "回补行属已消费样本，不能当样本外证据。",
        "factors": results,
    }


def _print_report(res: dict) -> None:
    if res.get("error"):
        print("[rankic] " + res["error"])
        return
    print("[rankic] 模式=%s · 池 %d 只 · %s ~ %s · 信号日 %d · 行情构成 live=%d / backfill=%d"
          % (res.get("mode", "?"), res["n_codes"], res["date_range"][0], res["date_range"][1],
             res["n_signal_days"], res["composition"]["live_rows"],
             res["composition"]["backfill_rows"]))
    for name, fr in res["factors"].items():
        for h, m in fr["horizons"].items():
            if not m.get("n_days"):
                print("[rankic] %-18s h=%-2s 无有效横截面" % (name, h))
                continue
            print("[rankic] %-18s h=%-2s n=%-3s IC=%+.4f ICIR=%+.3f t朴素=%+.2f "
                  "t_NW=%+.2f 正IC=%s 分层差毛=%s 净=%s"
                  % (name, h, m["n_days"], m["ic_mean"] or 0, m["icir"] or 0,
                     m["t_naive"] or 0, m["t_nw"] or 0, m["positive_ratio"],
                     m["spread_daily_gross"], m["spread_daily_net"]))
    print("[rankic] " + res["disclaimer"])


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="全市场影子池 Rank IC 主判据评估")
    ap.add_argument("--db", default=None)
    ap.add_argument("--backfill", type=int, default=0, metavar="N",
                    help="先补 N 个交易日历史（写 shadow_quote，backfill 标签）")
    ap.add_argument("--limit", type=int, default=0, help="回补冒烟：只取前 N 只")
    ap.add_argument("--horizons", default=",".join(str(h) for h in DEFAULT_HORIZONS))
    ap.add_argument("--live-only", action="store_true",
                    help="前向模式：只用实时影子行，回补样本一律不进（样本外证据专用）")
    ap.add_argument("--json-out", default=None)
    ap.add_argument("--selfcheck", action="store_true")
    a = ap.parse_args(argv)
    if a.selfcheck:
        return _selfcheck()
    try:
        horizons = sorted({int(x) for x in a.horizons.split(",") if x.strip()})
        assert horizons and min(horizons) >= 1
    except (ValueError, AssertionError):
        print("[rankic] --horizons 要是正整数逗号分隔，如 5,10,20")
        return 2
    if a.live_only and a.backfill > 0:
        print("[rankic] --live-only 与 --backfill 互斥（前向模式不吃回补样本）")
        return 2
    cfg = signal_env.load_cfg()
    conn = sqlite3.connect(signal_env.resolve_db(cfg, a.db))
    try:
        if a.backfill > 0:
            backfill_history(conn, a.backfill, a.limit)
        res = evaluate(conn, cfg, horizons, live_only=a.live_only)
    finally:
        conn.close()
    if res.get("error"):
        print("[rankic] " + res["error"])
        return 1
    _print_report(res)
    out = a.json_out or os.path.join(
        ROOT, "data", "rankic_forward.json" if a.live_only else "rankic_report.json")
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(res, fh, ensure_ascii=False, indent=2)
    print("[rankic] 结果 → %s" % out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())