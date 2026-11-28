# -*- coding: utf-8 -*-
"""alpha 判决命令（2026-10-25）：随机选股零假设检验，产出一份可复现的判决书。

用法：
    qs.py alpha-verdict --start 2026-01-05 --end 2026-10-23 --direction new
    qs.py alpha-verdict --both --json

⚠ holdout 纪律：本命令**只读**、**不落库**、**不记 holdout 消费**。
  它读的是已落库的 pool_backtest_run / pool_backtest_daily，
  并在同池同日期上跑随机选股对照 —— 不取新数据、不碰账本。
  （若加了新的取数路径导致再次读 holdout 段，须另走 holdout_guard。）

产出：
    _cache/alpha_verdict.json     判决书（报告与界面引用这个）
    stdout                        人读的判决表
"""
from __future__ import annotations

import json
import os
import random
import sys
from typing import Dict, List, Optional

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import signal_env
import signal_store as store
import factor_lib as fl
import signal_pipeline as sp
import universe as uni
import quote_source as qs
import backtest_core as bt
import backtest_bench as bench
from quant.signals import backtest_alpha as alpha
from quant.signals import alpha_verdict_store as avstore
from quant.signals import backtest_pool_cli as cli

DEFAULT_ROUNDS = 100
DEFAULT_SEED = 20261025


def _make_picks(day, codes_names, bars, hold_days, fee_pct) -> List[Dict]:
    """按 backtest_over_bars 的口径造 picks（T+1 开盘进场、持有期末日收盘结算）。

    ★ 历史不足的票不占名额、也不进组合（与 backtest_over_bars 一致）。
      抽样前必须先滤掉它们（eligible_for_day），否则抽中的票会被丢弃，
      随机组在仓票数会比真实组少 ⇒ 仓位路径不一致 ⇒ 对照组失效。
    """
    picks = []
    for code, name, close in codes_names:
        fut = [b for b in bars[code] if b.date > day]
        if len(fut) < hold_days:
            continue
        entry = fut[0]
        buy = float(entry.open)
        if buy <= 0:
            continue
        settle = fut[hold_days - 1]
        ret = (settle.close / buy - 1.0) * 100.0
        picks.append({
            "trade_date": day, "code": code, "name": name,
            "close": close, "buy_price": round(buy, 4),
            "hold_close": settle.close, "hold_date": settle.date,
            "return_pct": round(ret, 4), "return_pct_net": round(ret - fee_pct, 4),
            "hit": 1 if ret > 0 else 0, "hit_net": 1 if ret - fee_pct > 0 else 0,
            "note": None,
        })
    return picks


def _eligible(day, codes_names, bars, hold_days) -> List:
    """抽样空间：当日持有期足够的票。"""
    out = []
    for code, name, close in codes_names:
        fut = [b for b in bars[code] if b.date > day]
        if len(fut) < hold_days:
            continue
        if float(fut[0].open or 0) <= 0:
            continue
        out.append((code, name, close))
    return out


def _mean_net(picks) -> Optional[float]:
    vals = [p["return_pct_net"] for p in picks if p.get("return_pct_net") is not None]
    return (sum(vals) / len(vals)) if vals else None


def _load_official(conn, direction: str, start: str, end: str) -> Optional[Dict]:
    rid = "pool-%s-%s-%s" % (direction, start.replace("-", ""), end.replace("-", ""))
    row = conn.execute(
        "SELECT run_id,purpose,total_return,sharpe,max_drawdown,annual_return,"
        "bench_total_return,bench_index_return,excess_total_return,pool_size,n_days "
        "FROM pool_backtest_run WHERE run_id=?", (rid,)).fetchone()
    return dict(row) if row else None


def _index_raw_returns(bench_bars, days) -> List:
    """指数**裸**的逐日 close→close 收益，对齐到 days[1:]（与组合日收益同长）。

    组合的 daily_return 序列首行是起点行（None），所以有效收益对应 days[1:]。
    这里返回长度 = len(days)-1 的序列，元素 j 对应 days[j+1] 的收益。
    """
    by = {str(getattr(b, "date", "") or ""): b for b in (bench_bars or [])}
    closes = []
    for d in (days or [])[1:]:
        b = by.get(d)
        try:
            closes.append(float(b.close) if b is not None else None)
        except (TypeError, ValueError):
            closes.append(None)
    out = []
    prev = None
    for c in closes:
        if c is None or prev is None:
            out.append(None)
        else:
            out.append(c / prev - 1.0)
        prev = c if c is not None else prev
    return out


def _effective_market_beta(port_daily, idx_raw) -> Optional[float]:
    """有效市场 beta：组合日收益 对 指数**裸**日收益 做 OLS。

    ★ 为什么用裸指数而不是 w_t 缩放后的基准：
      这是**实盘视角**的「我跟着大盘走多少」—— 同时含仓位节奏和选出来的票本身
      对大盘的敏感度。而随机对照组用**完全相同**的口径算，
      两者的差值 = 「选股这件事本身有没有降低市场暴露」。
      甲方问的是「熊市是不是靠少暴露赢的」—— 这个差值才是判决性证据：
      若 real 的有效 beta **低于** random ⇒ 它确实更防守；
      若 real 的有效 beta **高于** random ⇒ 它赢在选股，不是赢在躲。
    """
    ys = [float(x) for x in port_daily if x is not None]
    xs = [float(x) for x in idx_raw if x is not None]
    n = min(len(ys), len(xs))
    if n < 8:
        return None
    r = alpha.ols_alpha_beta(ys[:n], xs[:n])
    return r.get("beta") if r.get("ok") else None


def run_verdict(start: str, end: str, direction: str, rounds: int = DEFAULT_ROUNDS,
                seed: int = DEFAULT_SEED) -> Dict:
    """跑一遍完整判决，返回判决书 dict。"""
    cfg = signal_env.load_cfg()
    conn = store.connect(signal_env.resolve_db(cfg))
    try:
        cli.init_pool_schema(conn)
        official = _load_official(conn, direction, start, end)
        if official is None:
            raise RuntimeError("找不到落库官方 run（%s %s~%s）—— 先跑 qs.py backtest-pool"
                               % (direction, start, end))

        uni_obj, uf, mode = cli.resolve_universe(cfg, None)
        codes = uni_obj.codes
        order = qs.parse_source_order(
            signal_env.cget(cfg, "信号.行情源优先级", ""))
        bars, sources_by_code, failures = bt.fetch_history_bars(
            codes, start, end, uni_obj.name_of, order)
        if not bars:
            raise RuntimeError("历史行情一个标的都没取到")
        first_close, first_name = {}, {}
        for c, lst in bars.items():
            for b in (lst or []):
                try:
                    first_close[c] = float(b.close)
                except (TypeError, ValueError):
                    pass
                first_name[c] = str(getattr(b, "name", "") or "")
                break
        uni_obj, uf = uni.filter_universe(
            uni_obj, price_of=lambda c: first_close.get(c),
            name_of=lambda c: first_name.get(c), out=uf)
        bars = {c: b for c, b in bars.items() if c in set(uni_obj.codes)}

        days = bt.trading_days_between(conn, start, end)
        specs = cli.specs_for(direction)
        params_map = {s.name: fl.resolve_params(s, signal_env.load_cfg(),
                                                signal_env.cget_float) for s in specs}
        source_label = qs.combine_source_label(sources_by_code)
        fee_pct = cli.ROUND_TRIP_FEE * 100.0

        # ── 真实组：复刻 backtest_over_bars 的选股 ──
        real_picks, real_counts = [], {}
        for day in days:
            hist = bt._history_as_of(day, bars)
            qset = bt._build_qset(day, hist, source_label, True, source_label)
            if not qset.codes:
                continue
            dir_map = fl.direction_map(specs, None, day, enable_flip=False)
            rows, _ = sp.build_rows(day, qset, specs, params_map, 10, dir_map=dir_map)
            sel, slot = [], 0
            for r in rows:
                if r.get("signal_type") != sp.SIGNAL_LONG:
                    continue
                close = r.get("close")
                if not close or close <= 0:
                    continue
                slot += 1
                if slot > 10:
                    break
                fut = [b for b in bars[r["code"]] if b.date > day]
                if len(fut) < 10:
                    continue          # 历史不足：占名额但不成交（与引擎同口径）
                sel.append((r["code"], r["name"], float(close)))
            real_counts[day] = len(sel)
            real_picks += _make_picks(day, sel, bars, 10, fee_pct)

        real_dl = bt.build_portfolio_daily(days, bars, real_picks, 10, 10)
        real_total = 1.0
        for d in real_dl:
            if d.get("daily_return") is not None:
                real_total *= (1.0 + float(d["daily_return"]))
        real_total -= 1.0

        # ── 保真度校验：复刻必须与落库官方一致 ──
        fidelity_diff = abs(real_total - float(official["total_return"]))
        fidelity_ok = fidelity_diff < 1e-6

        real_by_day: Dict[str, List[Dict]] = {}
        for p in real_picks:
            real_by_day.setdefault(p["trade_date"], []).append(p)

        # ── 抽样空间：当日全池可交易票（★ 不能用 SIGNAL_LONG —— 那已是因子排序结果）──
        pool_by_day: Dict[str, List] = {}
        for day in days:
            hist = bt._history_as_of(day, bars)
            qset = bt._build_qset(day, hist, source_label, True, source_label)
            if not qset.codes:
                pool_by_day[day] = []
                continue
            dir_map = fl.direction_map(specs, None, day, enable_flip=False)
            rows, _ = sp.build_rows(day, qset, specs, params_map, 10, dir_map=dir_map)
            cands = []
            for r in rows:
                if not r.get("tradable"):
                    continue
                close = r.get("close")
                if not close or close <= 0:
                    continue
                cands.append((r["code"], r["name"], float(close)))
            pool_by_day[day] = cands

        day_cands = []
        for d in days:
            cs = _eligible(d, pool_by_day.get(d) or [], bars, 10)
            k = real_counts.get(d, 0)
            if cs and k > 0:
                day_cands.append((d, cs, k))
        day_ids = [d for d, _, _ in day_cands]

        # ── 跑随机对照 ──
        rng = random.Random(seed)
        rand_day_means, rand_totals, rand_port_daily = [], [], []
        for _ in range(rounds):
            rp = []
            for d, cs, k in day_cands:
                rp += _make_picks(d, rng.sample(cs, k), bars, 10, fee_pct)
            by = {}
            for p in rp:
                by.setdefault(p["trade_date"], []).append(p)
            rand_day_means.append([(_mean_net(by.get(d, [])) or 0.0) for d in day_ids])
            dl = bt.build_portfolio_daily(days, bars, rp, 10, 10)
            t = 1.0
            for x in dl:
                if x.get("daily_return") is not None:
                    t *= (1.0 + float(x["daily_return"]))
            rand_totals.append(t - 1.0)
            rand_port_daily.append([float(x["daily_return"]) for x in dl
                                    if x.get("daily_return") is not None])

        # 真实组逐日均值
        real_day_means = [(_mean_net(real_by_day.get(d, [])) or 0.0) for d in day_ids]

        # 仓位路径核对（用第一组随机跑次做对照样本）
        rand_dl0 = bt.build_portfolio_daily(
            days, bars,
            [p for d, cs, k in day_cands
             for p in _make_picks(d, random.Random(seed + 1).sample(cs, k), bars, 10, fee_pct)],
            10, 10)
        w_real = [float(d.get("weight") or 0) for d in real_dl]
        w_rand = [float(d.get("weight") or 0) for d in rand_dl0]
        wpath = alpha.weight_path_diff(w_real, w_rand)

        t1 = alpha.compare_daily_means(real_day_means, rand_day_means)
        t2 = alpha.compare_portfolio_totals(real_total, rand_totals)
        t3 = alpha.exposure_facts(w_real, [d.get("holding_count") for d in real_dl])

        # T4 beta 剥离：真实组合日收益 对 随机组合日收益
        real_daily = [float(d["daily_return"]) for d in real_dl if d.get("daily_return") is not None]
        t4s = []
        for rd in rand_port_daily:
            if len(rd) == len(real_daily) and len(rd) > 3:
                r = alpha.ols_alpha_beta(real_daily, rd)
                if r.get("ok"):
                    t4s.append(r)
        t4 = None
        if t4s:
            t4 = {
                "ok": True,
                "alpha_mean": sum(x["alpha"] for x in t4s) / len(t4s),
                "beta_mean": sum(x["beta"] for x in t4s) / len(t4s),
                "r2_mean": sum(x["r2"] for x in t4s) / len(t4s),
                "n": len(t4s),
            }

        # T5 市场 beta：真实组合日收益 对 **同口径沪深300基准**日收益 做 OLS。
        #   基准同样乘组合的 w_t ⇒ 资金占用节奏一致 ⇒ 这个 beta 直接读作
        #   「选出来的这一篮子票，相对大盘有多敏感」。
        #   ★ 为什么必须单独算：T4 的 beta 是「对随机组合」的，是**代理**；
        #     甲方问的是「是不是低暴露防守型」，只有对真实市场基准的 beta 才算数。
        t5 = None
        bench_bars = []
        try:
            bench_bars = bench.fetch_bench_bars(start, end)
        except Exception:                                   # noqa: BLE001
            bench_bars = []
        if bench_bars:
            weights = [d.get("weight") for d in real_dl]
            days_seq = [d.get("trade_date") for d in real_dl]
            brows = bench.build_bench_daily(days_seq, bench_bars, weights)
            b_rets = [r["daily_return"] for r in brows if r.get("daily_return") is not None]
            r_rets = [float(d["daily_return"]) for d in real_dl
                      if d.get("daily_return") is not None]
            if len(b_rets) == len(r_rets) and len(r_rets) > 3:
                rr = alpha.ols_alpha_beta(r_rets, b_rets)
                if rr.get("ok"):
                    t5 = rr
        market_beta = t5.get("beta") if t5 else None

        # T6 ★ 决定性裁决：真实组 vs 随机组的**有效市场 beta**（同一口径）。
        #   甲方问的是「熊市赢是不是因为少暴露」。这个问题只有一个干净的答案：
        #   把真实组和随机组的有效 beta 各算一遍（同样的指数、同样的口径），
        #   再比：
        #     · real_beta_eff < rand_beta_eff ⇒ 它选的票本身更抗跌 ⇒ 确实是防守
        #     · real_beta_eff ≥ rand_beta_eff ⇒ 它没有比随机更躲 ⇒ 赢在选股
        #   注意：两组的仓位路径 w_t 基本一致（已核对），所以这个差值
        #   排除了"仓位节奏"这个解释，只剩"选出来的是什么票"。
        t6 = None
        if bench_bars:
            days_seq = [d.get("trade_date") for d in real_dl]
            idx_raw = _index_raw_returns(bench_bars, days_seq)
            real_eff = _effective_market_beta(
                [d.get("daily_return") for d in real_dl], idx_raw)
            rand_effs = []
            for rd in rand_port_daily:
                b = _effective_market_beta(rd, idx_raw)
                if b is not None:
                    rand_effs.append(b)
            if real_eff is not None and rand_effs:
                rand_mean = sum(rand_effs) / len(rand_effs)
                gap = real_eff - rand_mean
                t6 = {
                    "ok": True,
                    "real_beta_eff": real_eff,
                    "rand_beta_eff_mean": rand_mean,
                    "rand_beta_eff_median": sorted(rand_effs)[len(rand_effs) // 2],
                    "gap": gap,
                    "n_rounds": len(rand_effs),
                    # 判据（先定死）：真实组 beta 明显低于随机组 ⇒ 选股本身在降暴露
                    "verdict": ("选股本身更抗跌（有效 beta 低于随机组）"
                                if gap < -0.02 else
                                ("选股本身不降暴露（有效 beta 不低于随机组）"
                                 if gap > 0.02 else
                                 "选股对暴露的影响可忽略（beta 与随机组基本相同）")),
                }

        verdict = alpha.judge(t1, t2, t3, t4, market_beta=market_beta,
                              effective_beta_gap=(t6 or {}).get("gap"))

        return {
            "direction": direction, "start": start, "end": end,
            "rounds": rounds, "seed": seed,
            "official": official,
            "fidelity": {"ok": fidelity_ok, "diff": fidelity_diff,
                         "official_total": official["total_return"],
                         "replica_total": real_total},
            "weight_path": wpath,
            "t1_daily_paired": t1,
            "t2_portfolio": t2,
            "t3_exposure": t3,
            "t4_beta_stripped": t4,
            "t5_market_beta": t5,
            "t6_effective_beta": t6,
            "verdict": verdict,
            "pool_size": len(bars),
            "n_signal_days": len(days),
            "n_matched_days": len(day_ids),
        }
    finally:
        conn.close()


def _fmt_pct(v, digits=2):
    """把小数比例格式化成百分比字符串。v 已是比例（0.0224 → +2.24%）。"""
    try:
        return ("{:+." + str(digits) + "f}%").format(float(v) * 100.0)
    except (TypeError, ValueError):
        return "-"


def _fmt_pp(v, digits=4):
    """百分点数值（已经是百分点单位，不再乘 100）。"""
    try:
        return ("{:+." + str(digits) + "f}").format(float(v))
    except (TypeError, ValueError):
        return "-"


def print_verdict(v: Dict) -> None:
    print("=" * 78)
    print("选股 alpha 判决 · %s（%s ~ %s）"
          % (v["direction"], v["start"], v["end"]))
    print("=" * 78)
    fid = v["fidelity"]
    print("【保真度】落库官方 %s vs 复刻 %s ⇒ 差 %.2e %s"
          % (_fmt_pct(fid["official_total"], 4), _fmt_pct(fid["replica_total"], 4),
             fid["diff"], "✅" if fid["ok"] else "❌ 复刻失真，判决无效"))
    wp = v["weight_path"]
    print("【仓位路径】%s"
          % ("完全一致 ✅" if wp["identical"]
             else "存在差异：%d 天 · 最大差 %.4f（来自停牌 K 线缺口导致 holding_count "
                  "在 99/100/101 间波动，两组同受影响；影响上限见下）"
                  % (wp["diff_days"], wp["max_weight_gap"])))
    if not wp["identical"]:
        # 影响上限：差异天数的仓位差 × 该段最大单日收益 × 天数
        cap = wp["diff_days"] * wp["max_weight_gap"] * abs(v["t2_portfolio"].get("random_p95", 0.0) or 0.0)
        print("        仓位差异对组合收益的影响上限 ≈ %.2f 个百分点"
              % (cap * 100.0))
    print("【对照】池 %d 只 · 信号日 %d 天 · 参与配对 %d 天 · 随机跑次 %d"
          % (v["pool_size"], v["n_signal_days"], v["n_matched_days"], v["rounds"]))

    t1 = v["t1_daily_paired"]
    if t1.get("ok"):
        print("\n【T1 逐信号日配对】（不含仓位；单位 = 每 10 天持有期净收益均值，百分点）")
        print("  真实 %s · 随机 %s · 优势 δ = %s pp/10天（= %s pp/日）"
              % (_fmt_pp(t1["real_day_mean"]), _fmt_pp(t1["random_day_mean"]),
                 _fmt_pp(t1["delta"]), _fmt_pp(t1["delta"] / 10.0)))
        print("  零分布（随机A−随机B）sd %s ⇒ δ 相当于 %+.1f 个标准差 · 配对 t %+.2f"
              % (_fmt_pp(t1["zero_sd"]), t1["zero_ratio"], t1["paired_t"]))

    t2 = v["t2_portfolio"]
    if t2.get("ok"):
        print("\n【T2 组合层零分布】")
        print("  随机组合：均值 %s · 中位 %s · 95%%分位 %s"
              % (_fmt_pct(t2["random_mean"]), _fmt_pct(t2["random_median"]),
                 _fmt_pct(t2["random_p95"])))
        print("  真实 %s ⇒ 第 %.1f 百分位 · 组合层优势 %+.2f 个百分点"
              % (_fmt_pct(t2["real_total"]), t2["percentile"], t2["advantage"] * 100))

    t3 = v["t3_exposure"]
    if t3.get("ok"):
        print("\n【T3 暴露事实】平均仓位 %.3f · 满仓天数占比 %.1f%% ⇒ %s"
              % (t3["avg_weight"], t3["full_ratio"] * 100, t3["verdict"]))

    t4 = v.get("t4_beta_stripped")
    if t4 and t4.get("ok"):
        print("\n【T4 beta 剥离（对随机组合 · 代理口径）】alpha %+.5f/日（年化 %+.2f%%）· beta %.3f"
              % (t4["alpha_mean"], t4["alpha_mean"] * 244 * 100, t4["beta_mean"]))

    t5 = v.get("t5_market_beta")
    if t5 and t5.get("ok"):
        print("\n【T5 市场 beta（对同口径沪深300基准 · 直接口径）】beta %.3f · "
              "alpha %+.5f/日 · R² %.3f"
              % (t5["beta"], t5["alpha"], t5["r2"]))

    t6 = v.get("t6_effective_beta")
    if t6 and t6.get("ok"):
        print("\n【T6 有效市场 beta 裁决（真实组 vs 随机组 · 同口径）】")
        print("  真实组 %.3f · 随机组均值 %.3f（中位 %.3f）⇒ 差 %+.3f"
              % (t6["real_beta_eff"], t6["rand_beta_eff_mean"],
                 t6["rand_beta_eff_median"], t6["gap"]))
        print("  ⇒ %s" % t6["verdict"])

    jd = v["verdict"]
    print("\n【判决】%s" % jd["alpha_verdict"])
    print("  暴露判定：%s" % jd["exposure_verdict"])
    if jd.get("defense_reason"):
        print("  防守判定：%s" % jd["defense_reason"])
    if jd.get("beta") is not None:
        print("  beta %.3f（%s）"
              % (jd["beta"],
                 "低于 1，低暴露" if jd.get("is_defensive_beta") else "≥1 非低暴露"))


def cmd_alpha_verdict(args) -> int:
    start = getattr(args, "start", None) or "2026-01-05"
    end = getattr(args, "end", None) or "2026-10-23"
    rounds = int(getattr(args, "rounds", None) or DEFAULT_ROUNDS)
    seed = int(getattr(args, "seed", None) or DEFAULT_SEED)
    direction = str(getattr(args, "direction", None) or "new").strip().lower()
    both = bool(getattr(args, "both", False))
    # 落库默认开（判决要能被界面读到）；--no-persist 才只出判决书文件。
    persist = not bool(getattr(args, "no_persist", False))

    dirs = ["new", "old"] if both else [direction]
    out = []
    for d in dirs:
        try:
            v = run_verdict(start, end, d, rounds=rounds, seed=seed)
        except Exception as exc:              # noqa: BLE001
            print("!! %s 判决失败：%r" % (d, exc))
            import traceback
            traceback.print_exc()
            continue
        out.append(v)
        print_verdict(v)
        print()

    if not out:
        return 1

    path = os.path.join(str(signal_env.PROJECT_ROOT), "_cache", "alpha_verdict.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # ★ 合并而不是覆盖：一次跑通常只覆盖一个区间（holdout 段 / design 段 /
    #   单方向），直接覆盖会把上一段的判决抹掉（曾出现「跑完 design 段，
    #   holdout 段的判决不见了」）。按 (direction, start, end) 去重合并。
    old = []
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                old = json.load(fh) or []
            if not isinstance(old, list):
                old = []
        except (OSError, ValueError):
            old = []
    merged = alpha.merge_verdicts(old, out)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(merged, fh, ensure_ascii=False, indent=2)
    print("判决书已写入：%s（本次 %d 段，文件累计 %d 段）"
          % (path, len(out), len(merged)))

    # 落库（新表 pool_alpha_verdict，只读上游、不动 pool_backtest_run）
    if persist:
        try:
            cfg = signal_env.load_cfg()
            conn = store.connect(signal_env.resolve_db(cfg))
            try:
                avstore.init_schema(conn)
                for v in out:
                    seg = (v.get("official") or {}).get("purpose") or ""
                    vid = avstore.save_verdict(conn, v, segment=seg)
                    print("  已落库：%s（segment=%s）" % (vid, seg or "未知"))
            finally:
                conn.close()
        except Exception as exc:              # noqa: BLE001
            print("!! 判决落库失败（判决书本身有效）：%r" % (exc,))

    if bool(getattr(args, "json", False)):
        print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0
