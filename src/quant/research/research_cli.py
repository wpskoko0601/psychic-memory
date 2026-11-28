# -*- coding: utf-8 -*-
"""研究线八件法官的命令行薄封装（research-cli-0.1.0）。

只做一件事：把 qs.py 登记表里的八个研究子命令，接到只读真数据桥
real_data_bridge 的 diagnose_batch1..4 上。

约束（红线，动不得）：
  · 只读现有表与 PIT/成分文件，不写库、不改内核；
  · 不动任何研究算法、默认值、param_guard，也不碰回测/模拟核心；
  · 每个 cmd_* 接收 argparse.Namespace（含 --db / --report / --json），
    返回退出码整数（0=跑通，1=缺数据/异常），由 qs.py 统一收尾。

映射（子命令 → 批次 → 抽取键）：
  oos             → batch2.oos_diagnostics
  cost-stress     → batch1.cost_stress
  portfolio-diag  → batch3.portfolio_diag
  execution-wear  → batch3.execution_wear
  survivor-bias   → batch2.survivor_bias
  benchmark-attrib→ batch1.attribution
  oos-length-gate → batch2.oos_length_gate
  param-governance→ batch4.param_governance

⚠️ 基准为 hs300_components 等权组合代理（非官方指数），报告里明示。
"""

from __future__ import annotations

import json
import os
import sys
from argparse import Namespace
from typing import Any, Callable, Dict

try:
    from quant.research import real_data_bridge as _bridge
except ImportError:  # 直接 python research_cli.py 时也找得到包
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    from quant.research import real_data_bridge as _bridge

# 系统级默认库（与 diagnose_run.py / registry help 文案一致）
import pathlib
_DEFAULT_DB = str(pathlib.Path(__file__).resolve().parents[3] / "data" / "quant_data.db")

try:
    from quant.research import sel_power_probe as _probe
except ImportError:  # 直接 python research_cli.py 时也找得到包
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    from quant.research import sel_power_probe as _probe


def _db_path(args: Namespace) -> str:
    """--db 优先，缺省落到系统默认库。"""
    return getattr(args, "db", None) or _DEFAULT_DB


def _emit(name: str, payload: Dict[str, Any], args: Namespace) -> int:
    """把结果落到 --json / --report / 标准输出，返回 0。

    --json 与 --report 可同时给；值为 '-' 表示打到标准输出。
    每份输出都补一句代理基准声明（非官方指数），免得被误读。
    """
    out: Dict[str, Any] = dict(payload)
    if "note" not in out:
        out["note"] = ("基准为 hs300_components 等权组合代理（非官方指数）；"
                       "本诊断只读不改，不写库、不碰内核。")
    text = json.dumps(out, ensure_ascii=False, indent=2)

    jpath = getattr(args, "json", None)
    rpath = getattr(args, "report", None)

    if jpath:
        if jpath == "-":
            print(text)
        else:
            with open(jpath, "w", encoding="utf-8") as f:
                f.write(text)
    if rpath:
        header = (
            "# 研究线诊断报告 · %s\n"
            "# 只读真数据桥 real_data_bridge；不写库、不改算法。\n"
            "# 基准为 hs300_components 等权组合代理（非官方指数）。\n"
            % name
        )
        with open(rpath, "w", encoding="utf-8") as f:
            f.write(header)
            f.write(text)
    if not jpath and not rpath:
        print(text)
    return 0


def _wrap(name: str, args: Namespace,
          batch_call: Callable[[str], Dict[str, Any]], key: str) -> int:
    """统一骨架：跑批次 → 抽子结果 → 落盘/打印。"""
    try:
        batch = batch_call(_db_path(args))
        sub = batch.get(key) if key else batch
        payload = {
            "result": sub,
            "run_id": batch.get("run_id"),
            "version": batch.get("version"),
            "batch_note": batch.get("note"),
        }
        return _emit(name, payload, args)
    except Exception as exc:  # 缺数据/异常要明确说，别静默
        print("%s 诊断失败：%s" % (name, exc))
        return 1


# ---------------------------------------------------------------------------
# 八件法官：每个函数名即 registry.impl 指向的 cmd_*
# ---------------------------------------------------------------------------
def cmd_oos(args: Namespace) -> int:
    return _wrap("oos", args, _bridge.diagnose_batch2, "oos_diagnostics")


def cmd_cost_stress(args: Namespace) -> int:
    return _wrap("cost-stress", args, _bridge.diagnose_batch1, "cost_stress")


def cmd_portfolio_diag(args: Namespace) -> int:
    return _wrap("portfolio-diag", args, _bridge.diagnose_batch3, "portfolio_diag")


def cmd_execution_wear(args: Namespace) -> int:
    return _wrap("execution-wear", args, _bridge.diagnose_batch3, "execution_wear")


def cmd_survivor_bias(args: Namespace) -> int:
    return _wrap("survivor-bias", args, _bridge.diagnose_batch2, "survivor_bias")


def cmd_benchmark_attrib(args: Namespace) -> int:
    return _wrap("benchmark-attrib", args, _bridge.diagnose_batch1, "attribution")


def cmd_oos_length_gate(args: Namespace) -> int:
    return _wrap("oos-length-gate", args, _bridge.diagnose_batch2, "oos_length_gate")


def cmd_param_governance(args: Namespace) -> int:
    return _wrap("param-governance", args, _bridge.diagnose_batch4, "param_governance")


def cmd_selection_audit(args: Namespace) -> int:
    """选股能力实核验：多期前向IC(原/反分)+回测净口径+幸存者偏差。

    默认只读不改；--dry-run 仅预览回写值；--write 才真正回写
    signal_backtest_run 的派生结果列（王上授权）。
    """
    db = _db_path(args)
    try:
        res = _probe.probe(db)
        do_write = bool(getattr(args, "write", False))
        do_dry = bool(getattr(args, "dry_run", False))
        if do_write or do_dry:
            res["backfill"] = _probe.backfill_summary(
                db, dry_run=(do_dry and not do_write))
        return _emit("selection-audit", res, args)
    except Exception as exc:  # 缺数据/异常要明确说，别静默
        print("selection-audit 诊断失败：%s" % exc)
        return 1
