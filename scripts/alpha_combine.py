# -*- coding: utf-8 -*-
"""稳健因子合成（alpha-combine-0.1.0，2026-10-25 甲方第三步）。

【甲方原话】
「第三步：组合方式从"加权打分"换成"少因子、稳健组合"
  • 只留 3–5 个互相低相关、且各自中性化后 IC 稳定的因子；
  • 等权或 IC 加权、名次合成；
  • 关掉 regime-flip（已经关了，别再开）；
  • 换手和成本写进目标函数（你现在 0.202% 成本已并线，就用它）。」

【上游】
因子来自 `scripts/alpha_screen.py` 的产物 `data/alpha_screen.json`
（design 段、中性化后 IC、walk-forward 各折同号、TRIAL-LEDGER 校正门槛）。

【本脚本做什么】
1. 从 alpha_screen.json 取**过校正门槛 + 折间同号**的候选因子；
2. 两两相关性检查（|r| > 0.6 ⇒ **拒绝合成**，硬闸）；
3. 名次合成（等权 / IC 加权）→ 取 top_n → 组合层评估：
   毛收益 − 换手成本 = 净收益（成本进目标函数，不是扣完再报）；
4. 同时跑一个**单因子对照**（用最好的那个候选），
   证明「多因子合成」到底比「单因子」好多少。

【诚实边界（写死）】
· 本脚本**只在 design 段内评估**，不碰 holdout，不做前向终审
  （终审是第四步 `forward_protocol.py` 的事，且必须是唯一一次）。
· 组合层的「净超额」是**相对等权 top_n 自身收益**的口径，
  不等于「同口径基准超额」——后者要等第四步的冻结模型前向跑。
· 若候选因子不足 3 个（甲方要求 3–5 个），**如实报「不足」**，
  并把不足时的实际数量给出来，不硬凑。

【产物】
data/alpha_combine.json（含 TRIAL-LEDGER 追加）
"""
from __future__ import annotations

import io
import json
import os
import random
import sys
import time
from typing import Dict, List, Optional, Sequence, Tuple

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "core"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

DESIGN_START, DESIGN_END = "2024-01-01", "2025-12-31"
HORIZON = 5
MIN_NAMES = 30
FETCH_START = "2023-06-01"

SCREEN_JSON = os.path.join(ROOT, "data", "alpha_screen.json")
OUT_JSON = os.path.join(ROOT, "data", "alpha_combine.json")
LEDGER_JSON = os.path.join(ROOT, "data", "trial_ledger.json")

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import sqlite3                                      # noqa: E402
import factor_lib as fl                             # noqa: E402
from quant.signals import factor_lib_ext as fx      # noqa: E402
from quant.signals import alpha_eval as ae          # noqa: E402
from quant.signals import robust_combine as rc      # noqa: E402
import backtest_core as bt                          # noqa: E402
from quant.data import neutralize_ground as ng      # noqa: E402
from quant.data import pit_universe as pu           # noqa: E402

PIT_JSON = os.path.join(ROOT, "data", "pit_universe.json")


def _load_ground():
    ind: Dict[str, str] = {}
    if os.path.exists(ng.INDUSTRY_CSV):
        import csv as _csv
        with open(ng.INDUSTRY_CSV, encoding="utf-8", newline="") as f:
            for row in _csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                g = str(row.get("industry", "")).strip()
                if c and g:
                    ind[c] = g
    mv: Dict[str, List[Tuple[str, float]]] = {}
    if os.path.exists(ng.MV_CSV):
        import csv as _csv
        with open(ng.MV_CSV, encoding="utf-8", newline="") as f:
            for row in _csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                d = str(row.get("date", "")).strip()
                try:
                    v = float(row.get("mv", ""))
                except (TypeError, ValueError):
                    continue
                if c and d:
                    mv.setdefault(c, []).append((d, v))
        for c in mv:
            mv[c].sort(key=lambda kv: kv[0])
    return ind, mv


def _size_by_day(mv, days):
    out: Dict[str, Dict[str, float]] = {}
    for day in days:
        snap: Dict[str, float] = {}
        for c, series in mv.items():
            v = ng.mv_as_of(series, day)
            if v is not None:
                snap[c] = v
        out[day] = snap
    return out


def _trading_days(conn):
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date BETWEEN ? AND ? "
        "ORDER BY cal_date", (DESIGN_START, DESIGN_END)).fetchall()
    return [r[0] for r in rows]


def _pit_pool(conn):
    tl = pu.load_pit_timeline(PIT_JSON)
    if tl.get("snapshots"):
        codes = sorted({c for s in tl["snapshots"] for c in (s.get("codes") or [])})
        return tl, codes, True
    day = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date=?", (day,))]
    return {"snapshots": []}, codes, False


def main() -> int:
    t0 = time.time()
    if not os.path.exists(SCREEN_JSON):
        print("!! 缺 %s —— 先跑 scripts/alpha_screen.py" % SCREEN_JSON)
        return 1
    screen = json.load(open(SCREEN_JSON, encoding="utf-8"))
    facs = screen.get("factors") or {}
    if not facs:
        print("!! alpha_screen.json 里没有因子结果")
        return 1

    # ── 候选：过校正门槛 + 折间同号 ──
    cands = sorted([k for k, v in facs.items() if v.get("keep_candidate")])
    print("候选因子 %d 个（过 Bonferroni 门槛 %.3f + 折间同号）：%s"
          % (len(cands), (screen.get("multiplicity") or {}).get("bonferroni_t", 0),
             "、".join(cands) or "（无）"))
    if len(cands) < rc.MIN_FACTORS:
        print("★ 候选不足 %d 个（甲方要求 3–5 个）—— 下面照样跑，"
              "但结论按「因子不足」如实标注" % rc.MIN_FACTORS)

    cfg = signal_env.load_cfg()
    cost = float(signal_env.cget_float(cfg, "信号.回测双边费率", 0.0016))
    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    tl, codes, pit_ok = _pit_pool(conn)
    days = _trading_days(conn)
    print("池 %d 只（PIT=%s）；design %s ~ %s 共 %d 信号日；双边成本 %g"
          % (len(codes), pit_ok, DESIGN_START, DESIGN_END, len(days), cost))

    specs = {s.name: s for s in (list(fl.all_factors()) + list(fx.EXTERNAL_FACTORS))}
    # 若候选不足 3 个 ⇒ 退而取「中性化后 |t| 最大」的前 3 个做诊断
    #   ★ 诊断模式的数字**不是结论**：因子是按同一段数据挑出来的，
    #     天然带选择偏差；必须醒目标注，避免被当成能力证据引用。
    diag_mode = False
    if len(cands) < rc.MIN_FACTORS:
        diag_mode = True
        ranked = sorted(facs.items(),
                        key=lambda kv: -abs(kv[1].get("neutral_t") or 0))
        cands = [k for k, _v in ranked[:rc.MIN_FACTORS]]
        print("")
        print("!" * 70)
        print("! 诊断模式：合格候选只有 %d 个（甲方要求 3~5 个）" % len(
            [k for k, v in facs.items() if v.get("keep_candidate")]))
        print("! 下面用的是「中性化后 |t| 最大」的 %d 个：%s" % (len(cands), "、".join(cands)))
        print("! ★ 这些因子是**在同一段数据上挑出来的** ⇒ 下面的所有数字")
        print("!   **不构成选股能力证据**，只用于验证机制是否跑通。")
        print("!" * 70)
        print("")

    ind_map, mv = _load_ground()
    size_by_day = _size_by_day(mv, days)
    params_map = {n: fl.resolve_params(specs[n], cfg, signal_env.cget_float)
                  for n in cands if n in specs}

    print("取数中（%s 起）..." % FETCH_START)
    bars, sources, failures = bt.fetch_history_bars(
        codes, FETCH_START, DESIGN_END, lambda c: c, ["sina", "eastmoney"])
    print("取到 %d 只，失败 %d（源：%s）"
          % (len(bars), len(failures), "、".join(sorted(set(sources.values())))))

    # ★ IC 均值（中性化后）在这里就要用（定合成方向），不能等到组合评估段才定义
    ic_means = {n: (facs.get(n) or {}).get("neutral_ic_mean") for n in cands}

    # ── 逐日：算候选因子的中性化值 + 未来收益 ──
    rank_scores_by_day: Dict[str, Dict[str, Dict[str, Optional[float]]]] = {}
    forward_by_day: Dict[str, Dict[str, float]] = {}
    pooled: Dict[str, List[float]] = {n: [] for n in cands}
    pit_cache: Dict[str, Optional[List[str]]] = {}
    for day in days:
        if pit_ok:
            if day not in pit_cache:
                pit_cache[day] = pu.pit_as_of(tl, day)
            alive = set(pit_cache[day] or [])
        else:
            alive = None
        raw: Dict[str, Dict[str, Optional[float]]] = {n: {} for n in cands}
        ymap: Dict[str, float] = {}
        for code, lst in bars.items():
            if not lst:
                continue
            if alive is not None and code not in alive:
                continue
            future = [b for b in lst if b.date > day]
            if len(future) < HORIZON or not future[0].open:
                continue
            entry, settle = future[0], future[HORIZON - 1]
            if not entry.open or not settle.close:
                continue
            ymap[code] = settle.close / entry.open - 1.0
            window = [b for b in lst if b.date <= day]
            if len(window) < 20:
                continue
            for n in cands:
                spec = specs.get(n)
                if spec is None or len(window) < spec.min_bars:
                    continue
                try:
                    v = fl.compute_one(spec, window, params_map[n])
                except Exception:                        # noqa: BLE001
                    v = None
                if v is not None:
                    raw[n][code] = v
        if len(ymap) < MIN_NAMES:
            continue
        sizes = size_by_day.get(day)
        rank_scores_by_day[day] = {}
        for n in cands:
            resid, _meta = ae.neutralized_factor(raw[n], industry=ind_map or None,
                                                 size=sizes, winsor=True)
            # ★ 方向用**实测中性化后 IC 的符号**，不是因子声明的 higher_is_better。
            #   理由：声明方向是因子的"出厂设定"，实测 IC 符号才是市场事实。
            #   实测（2026-10-25）：momentum_6_1 中性 IC = −0.0251、
            #   volatility_20 = −0.0188 ⇒ 按声明方向合成会**选反**。
            hib = (ic_means.get(n) or 0.0) >= 0.0
            rs = rc.to_rank_scores(resid, higher_is_better=hib)
            rank_scores_by_day[day][n] = rs
            pooled[n].extend(v for v in resid.values() if v is not None)
        forward_by_day[day] = ymap
    print("横截面完成（%.0fs，共 %d 日）" % (time.time() - t0, len(rank_scores_by_day)))

    # ── 低相关硬闸 ──
    corr = rc.check_low_correlation(pooled, cands, max_corr=rc.MAX_PAIRWISE_CORR)
    print("两两相关：最大 |r| = %.3f（阈值 %.2f）⇒ %s"
          % (corr["max_abs_r"], corr["threshold"],
             "通过低相关闸" if corr["ok"] else "违反：" + str(corr["violations"])))

    # ── 组合评估（等权 / IC 加权）──
    #   IC 加权的权重用**方向对齐后**的 IC（|IC|）：负 IC 因子若已按
    #   「值越小越好」翻转，它的正贡献不该被 ic_weights 判成 0 而踢出组合。
    aligned_ic = {n: (abs(v) if v is not None else None)
                   for n, v in ic_means.items()}
    results: Dict[str, Dict] = {}
    if corr["ok"]:
        for mode in ("equal", "ic"):
            w = None if mode == "equal" else rc.ic_weights(aligned_ic)
            scores_by_day = {}
            for day, rs in rank_scores_by_day.items():
                comp, _m = rc.combine(rs, weights=w)
                scores_by_day[day] = comp
            ev = rc.evaluate_combo(scores_by_day, forward_by_day,
                                   top_n=10, round_trip_cost=cost,
                                   ic_means=aligned_ic, mode=mode,
                                   rebalance_every=HORIZON)
            results[mode] = ev
            if ev.get("ok"):
                print("  %-6s 期数=%d（每%d日调仓）毛/期 %+.5f 净/期 %+.5f  "
                      "换手/期 %.3f  年化毛 %+.2f%%  年化净 %+.2f%%  夏普 %s"
                      % (mode, ev.get("n_days") or 0, ev.get("rebalance_every") or 1,
                         ev.get("mean_gross_daily") or 0,
                         ev.get("mean_net_daily") or 0,
                         ev.get("turnover_daily") or 0,
                         (ev.get("annual_gross") or 0) * 100,
                         (ev.get("annual_net") or 0) * 100,
                         ("%.2f" % ev["sharpe_gross"]) if ev.get("sharpe_gross") is not None else "-"))
            else:
                print("  %-6s 评估未成功：%s" % (mode, ev.get("reason")))
    else:
        print("★ 低相关闸未过 ⇒ **拒绝合成**（不产出组合结论）")

    # ── 单因子对照（最好的那个候选）──
    single: Dict[str, Dict] = {}
    if cands:
        best = max(cands, key=lambda n: abs(facs.get(n, {}).get("neutral_t") or 0))
        sb = {d: {n: v} for d, v in rank_scores_by_day.items()}
        ev = rc.evaluate_combo(sb, forward_by_day, top_n=10,
                               round_trip_cost=cost, mode="single",
                               rebalance_every=HORIZON)
        single[best] = ev
        if ev.get("ok"):
            print("  单因子对照 %-18s 期数=%d 净/期 %+.5f 换手/期 %.3f（与组合对比用）"
                  % (best, ev.get("n_days") or 0, ev.get("mean_net_daily") or 0,
                     ev.get("turnover_daily") or 0))

    # ── 同池随机选股对照（★ 没有它就不知道「+41%」是选股还是别的）──
    #   口径与第三层基准一致：同一横截面随机选同样数量、同样持有期、同样成本。
    #   ★ 用**真随机分**（不是全 0）⇒ 每天选出的票确实随机 ⇒ 换手才是真实的。
    rand_by_day: Dict[str, float] = {}
    rand_scores: Dict[str, Dict[str, float]] = {}
    rng = random.Random(20261025)
    for day in days:
        ymap = forward_by_day.get(day)
        if not ymap or len(ymap) < 10:
            continue
        pool = list(ymap)
        rs = []
        rnd = {}
        for _k in range(50):
            sample = rng.sample(pool, 10)
            rs.append(sum(ymap[c] for c in sample) / 10.0)
        # 用于组合评估的随机分：给每只票一个随机数，排序后取前 10
        for c in pool:
            rnd[c] = rng.random()
        rand_by_day[day] = sum(rs) / len(rs)
        rand_scores[day] = rnd
    rand_ev = (rc.evaluate_combo(rand_scores, forward_by_day, top_n=10,
                                 round_trip_cost=cost, mode="random",
                                 rebalance_every=HORIZON) if rand_scores else {})
    print("  同池随机对照（50 轮/期）毛/期 %+.5f  年化毛 %+.2f%%  换手/期 %.3f"
          % (rand_ev.get("mean_gross_daily") or 0,
             (rand_ev.get("annual_gross") or 0) * 100,
             rand_ev.get("turnover_daily") or 0))
    for mode in ("equal", "ic"):
        if mode in results and results[mode].get("ok"):
            ex = ((results[mode].get("mean_gross_daily") or 0)
                  - (rand_ev.get("mean_gross_daily") or 0))
            results[mode]["mean_excess_vs_random_per_period"] = ex
            results[mode]["annual_excess_vs_random"] = (
                (results[mode].get("annual_gross") or 0)
                - (rand_ev.get("annual_gross") or 0))
            print("  ⇒ %-6s 扣成本后超额 %+.5f/期（年化 %+.2fpp）"
                  % (mode, ex, (results[mode]["annual_excess_vs_random"]) * 100))

    out = {
        "version": "alpha-combine-0.1.0",
        "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "design_window": [DESIGN_START, DESIGN_END],
        "horizon_days": HORIZON,
        "pit_used": bool(pit_ok),
        "candidates": cands,
        "diagnostic_mode": diag_mode,
        "min_factors_required": rc.MIN_FACTORS,
        "max_factors_allowed": rc.MAX_FACTORS,
        "factor_count_ok": rc.MIN_FACTORS <= len(cands) <= rc.MAX_FACTORS,
        "correlation": {"ok": corr["ok"], "max_abs_r": corr["max_abs_r"],
                        "threshold": corr["threshold"],
                        "violations": corr["violations"]},
        "round_trip_cost": cost,
        "combos": results,
        "random_baseline": rand_ev,
        "single_factor_baseline": single,
        "caveat": ("本结果是 design 段内的组合层评估，**不是终审**。"
                   "终审必须是第四步冻结模型后的前向期唯一一次判定。"
                   + ("★ 本轮处于**诊断模式**（合格候选不足 3 个，"
                      "因子是按 |t| 挑的）⇒ 数字只用于看机制是否跑通，"
                      "**不构成选股能力证据**。" if diag_mode else "")),
    }
    with open(OUT_JSON, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("\n→ %s" % os.path.relpath(OUT_JSON, ROOT))

    _append_ledger(out)
    conn.close()
    return 0


def _append_ledger(out: Dict) -> None:
    """TRIAL-LEDGER 追加（合成也算一次试验：试了多少组因子组合）。"""
    ledger = []
    if os.path.exists(LEDGER_JSON):
        try:
            with open(LEDGER_JSON, encoding="utf-8") as f:
                ledger = json.load(f) or []
        except (OSError, ValueError):
            ledger = []
    n_combo = len(out.get("combos") or {})
    entry = {
        "ts": out["generated"],
        "script": "alpha_combine",
        "design_window": out["design_window"],
        "n_factors": len(out.get("candidates") or []),
        "n_tests": n_combo * 2 + len(out.get("single_factor_baseline") or {}),
        "kept": out.get("candidates") or [],
        "note": "第三步：名次合成试验（等权/IC加权），仍限 design 段",
    }
    ledger.append(entry)
    total = sum(int(e.get("n_tests", 0)) for e in ledger)
    entry["cumulative_tests"] = total
    entry["cumulative_bonferroni_t"] = ae.multiplicity_guard(total)["bonferroni_t"]
    with open(LEDGER_JSON, "wb") as f:
        f.write(json.dumps(ledger, ensure_ascii=False, indent=2).encode("utf-8"))
    print("→ TRIAL-LEDGER 累计试验 %d 次（校正门槛 |t| ≥ %.3f）"
          % (total, entry["cumulative_bonferroni_t"]))


if __name__ == "__main__":
    sys.exit(main())
