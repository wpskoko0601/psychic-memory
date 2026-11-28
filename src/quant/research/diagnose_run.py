# -*- coding: utf-8 -*-
"""研究线 · 真数据诊断入口（diagnose-run-0.2.0）。

非侵入地把八件法官（benchmark_attrib / cost_stress / oos_diagnostics /
survivor_bias / oos_length_gate / portfolio_diag / execution_wear /
param_governance）全部接到真库跑，分四批：
  · 第一批（batch1）：benchmark_attrib + cost_stress（虚高/实亏）
  · 第二批（batch2）：oos_diagnostics + survivor_bias + oos_length_gate
  · 第三批（batch3）：portfolio_diag + execution_wear
  · 第四批（batch4）：param_governance（末道/参数治理，只读 param_guard.specs() 投影）

八件现已统一由只读真数据桥 real_data_bridge 经 diagnose_batch1..4 提供；
CLI 侧由 src/quant/research/research_cli.py 薄封装后挂入 qs.py 子命令。

只读现有表与 PIT/成分文件，不写库、不改内核、不碰 param_guard。

用法：
    python diagnose_run.py --db data/quant_data.db [--run <run_id>] [--json <out>]

退出码：跑通 0；缺数据/异常 1。

⚠️ 基准为 hs300_components 等权组合代理（非官方指数），报告里明示。
"""

from __future__ import annotations

import argparse
import json
import os
import sys

try:
    from quant.research import real_data_bridge as b
except ImportError:
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    from quant.research import real_data_bridge as b


def _fmt_pct(v) -> str:
    if v is None:
        return "n/a"
    try:
        return "%.2f%%" % (float(v) * 100)
    except (TypeError, ValueError):
        return str(v)


def _print_batch1(res: dict) -> None:
    a = res["attribution"]
    print("=== 第一批：基准归因 + 成本压力（虚高 vs 实亏）===")
    print("run_id              : %s" % res["run_id"])
    print("基准说明            : %s" % res["benchmark_note"])
    print("---- 基准归因 ----")
    print("  beta              : %s" % a.get("beta"))
    print("  alpha 年化        : %s" % _fmt_pct(a.get("alpha_ann")))
    print("  信息比率 IR       : %s" % a.get("information_ratio"))
    print("  跟踪误差          : %s" % a.get("tracking_error"))
    print("  超额收益          : %s" % _fmt_pct(a.get("excess_return")))
    cs = res["cost_stress"]
    print("---- 成本压力 ----")
    print("  区间换手          : %.3f" % cs["turnover"])
    print("  成交名义额        : %.0f" % cs["total_notional"])
    bk = cs.get("breakeven_round_trip_frac")
    print("  打平临界往返费率 : %s" % ("%.4f%%" % (bk * 100) if bk else "无（最轻档仍亏损→任何成本下都赚不到）"))
    for label, frac in cs["brackets"]:
        print("    %-22s +%.2f%%" % (label, frac * 100))
    print("  成交笔数          : %d" % res["n_trades"])
    print()


def _print_batch2(res: dict) -> None:
    oos = res["oos_diagnostics"]
    sb = res["survivor_bias"]
    og = res["oos_length_gate"]
    print("=== 第二批：因子 OOS 效力 / 幸存者偏差 / 样本外长度闸 ===")
    print("run_id              : %s" % res["run_id"])
    print("---- 因子 OOS 诊断 ----")
    wf = oos.get("walk_forward", {})
    print("  滚动IC 首段-末段  : %.3f" % (wf.get("first_minus_last") or 0.0))
    perm = oos.get("permutation", {})
    print("  Sharpe 置换 p      : %s" % perm.get("p_value"))
    dsr = oos.get("deflated_sharpe", {})
    print("  去膨胀 Sharpe(DSR) : %s" % dsr.get("dsr"))
    print("  因子 OOS 旗标      : %s" % (oos.get("flags") or []))
    print("---- 幸存者偏差 ----")
    cov = sb.get("coverage", {})
    print("  覆盖缺口 均值/峰值 : %.1f%% / %.1f%%" % (
        (cov.get("mean_gap_frac") or 0) * 100,
        (cov.get("max_gap_frac") or 0) * 100))
    bias = sb.get("bias", {})
    print("  回测虚高上限       : %s" % (
        ("%.0f bp" % (bias.get("mean_bias_bps") or 0)) if bias else "n/a"))
    print("  幸存者旗标        : %s" % (sb.get("flags") or []))
    print("---- 样本外长度闸 ----")
    print("  留外交易日        : %s (需≥%s)" % (og.get("trading_days"), og.get("min_oos_days")))
    print("  达标?             : %s  verdict=%s" % (og.get("enough"), og.get("verdict")))
    print("  闸口说明          : %s" % og.get("note"))
    print("  诚实附注          : 采样窗口 2026-09-30..2026-10-30 为短窗，PIT/置换仅方法学验证，非真样本外结论")
    print()


def _print_batch3(res: dict) -> None:
    ew = res["execution_wear"]["aggregate"]
    sweep = res["execution_wear"]["scenario_sweep"]
    pdg = res["portfolio_diag"]
    print("=== 第三批：执行磨损 + 组合敞口 ===")
    print("run_id              : %s" % res["run_id"])
    print("---- 执行磨损 ----")
    print("  平均磨损          : %.2f bp (显著>5bp? %s)" % (ew.get("avg_wear_bps") or 0, ew.get("significant")))
    print("  买/卖磨损         : %.2f / %.2f bp" % (ew.get("buy_wear_bps") or 0, ew.get("sell_wear_bps") or 0))
    print("  成交笔数          : %d" % res["execution_wear"]["n_trades"])
    print("  情景扫描点        : %d" % len(sweep.get("grid", [])))
    print("---- 组合敞口 ----")
    print("  plan_id           : %s" % pdg.get("plan_id"))
    vt = pdg.get("vol_target", {})
    print("  年化波动/目标     : %s / %s  → %s" % (
        _fmt_pct(vt.get("realized_vol")), _fmt_pct(vt.get("target_vol")), vt.get("action")))
    dd = pdg.get("drawdown_brake", {})
    print("  最大回撤/刹车OK   : %s / %s" % (_fmt_pct(dd.get("max_drawdown")), dd.get("brake_ok")))
    print("  组合旗标          : %s" % (pdg.get("flags") or []))
    print("  诚实附注          : 库无 industry/mkt_cap 字段，行业/流动性风险仅占位披露，不可据此下结论")
    print()


def _print_batch4(res: dict) -> None:
    pg = res.get("param_governance", {})
    reg = pg.get("register", {})
    st = reg.get("stats", {})
    print("=== 第四批（末道）：参数口径治理登记账 ===")
    print("run_id              : %s" % res.get("run_id"))
    print("  受控参数数        : %s" % st.get("n_controlled"))
    print("  不受控常量数      : %s" % st.get("n_uncontrolled"))
    print("  契约型(高优先级)  : %s" % st.get("n_contract_high"))
    print("  绕过风险项        : %s" % st.get("n_bypass_risk"))
    print("  总结论            : %s" % reg.get("verdict"))
    print("  旗标              : %s" % (pg.get("flags") or []))
    print("  诚实附注          : 只读投影 param_guard 12 受控参数 + 系统声明的不受控保守常量；"
          "本批只做口径登记，不判确证违规，need_review 仅提示人工复核")
    print()


def _main() -> int:
    ap = argparse.ArgumentParser()
    here = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.dirname(os.path.abspath(__file__)))))
    ap.add_argument("--db", default=os.path.join(here, "data", "quant_data.db"))
    ap.add_argument("--run", default=None)
    ap.add_argument("--json", default=None, help="结构化结果输出路径")
    ap.add_argument("--batch", default="all", choices=["all", "1", "2", "3", "4"],
                    help="只跑指定批次（默认 all）")
    args = ap.parse_args()

    if not os.path.isfile(args.db):
        print("✗ 数据库不存在：%s" % args.db)
        return 1

    out = {}
    try:
        if args.batch in ("all", "1"):
            out["batch1"] = b.diagnose_batch1(args.db, args.run)
        if args.batch in ("all", "2"):
            out["batch2"] = b.diagnose_batch2(args.db, args.run)
        if args.batch in ("all", "3"):
            out["batch3"] = b.diagnose_batch3(args.db, args.run)
        if args.batch in ("all", "4"):
            out["batch4"] = b.diagnose_batch4(args.db, args.run)
    except Exception as exc:  # noqa: BLE001
        print("✗ 诊断失败：%s: %s" % (type(exc).__name__, exc))
        return 1

    if args.batch in ("all", "1") and "batch1" in out:
        _print_batch1(out["batch1"])
    if args.batch in ("all", "2") and "batch2" in out:
        _print_batch2(out["batch2"])
    if args.batch in ("all", "3") and "batch3" in out:
        _print_batch3(out["batch3"])
    if args.batch in ("all", "4") and "batch4" in out:
        _print_batch4(out["batch4"])

    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        print("结构化结果已写：%s" % args.json)
    return 0


if __name__ == "__main__":
    sys.exit(_main())
