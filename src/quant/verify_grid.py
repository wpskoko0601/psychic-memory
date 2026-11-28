# -*- coding: utf-8 -*-
"""参数网格与样本外切分自检（一条判据一个 PASS/FAIL，退出码 0/1）。第五批·批3。

判据清单：
  G1  参数组合确定性：参数名先 sorted，组合顺序与手算一致；两次展开逐位一致
  G2  参数值保留原生类型：int / bool / str / float 不被 dtype 提升（含 JSON 往返）
  G3  切分正确：train = 前 int(train_frac×n) 行、test = 其余；两段拼回原序列不重不漏
  G4  ★验收：train_frac = 0 / 1 / 负 / >1 / NaN → 真抛 GridError；样本太少也抛
  G5  ★验收：未知 rank 指标 → 真抛；win_rate 作同义写法映射到 win_rate_daily
  G6  ★验收：3×3 网格跑通 → train 全表 9 行 + test 仅 1 行，其余行 test 列全 NULL
  G7  确定性+幂等：同输入重跑 → 结果逐位一致、库行数不变、**一次回测都不重跑**
  G8  排序正确：全表按 train 的 rank 指标降序；NaN 排最后、不冒充最大值
  G9  样本外只跑一次：backtest_fn 共调用 10 次（9 train + 1 test），test 那次的
      参数 = 最佳组合、区间 = 切出来的后段
  G10 边界：全部组合 rank 无定义 → 抛；空网格 → 1 个空组合；参数写成标量 → 抛
  G11 表结构：param_grid_run 的列与 grid._COLUMNS 逐列对齐，主键 (grid_id, combo_index)
  G12 `import quant.grid` 不拉信号层依赖（默认回测函数是延迟 import）
  G13 命令行：registry 里 grid-selfcheck 已登记且指向本文件的 main

反向验证都在自检里真做（G4/G5/G10 都是真把非法值传进去看它抛），不留假破坏。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))     # .../src/quant
_SRC = os.path.dirname(_HERE)                           # .../src
for _p in (_SRC, _HERE):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import quant.grid as grid                               # noqa: E402

GRID_CHECK_VERSION = "grid-check-0.1.0"

# 3×3 小网格（自造参数，不是任何业务参数的标定）。参数名 sorted 后是
# ["hold_days", "top_n"] —— 组合顺序由它定，这是确定性的第一环。
GRID = {"top_n": [3, 5, 8], "hold_days": [5, 10, 20]}
DAYS = ["2026-%02d-%02d" % (m, d) for m in (1, 2) for d in range(1, 16)]   # 30 个交易日
FRAC = 0.7
RANK = "sharpe"


def _fake(grid_id_ok=True, calls=None):
    """假回测函数：不联网、不落业务库，指标由参数确定性地算出来。

    sharpe = top_n − 0.1 × hold_days，所以最大的是 (hold_days=5, top_n=8) → 7.5，
    对应 combo_index = 2（组合顺序：hold=5 的三个 top_n 先来）。
    """
    calls = [] if calls is None else calls

    def fn(start, end, params):
        calls.append({"start": str(start), "end": str(end), "params": dict(params)})
        top = int(params["top_n"])
        hold = int(params["hold_days"])
        sharpe = round(top - 0.1 * hold, 6)
        return {
            "total_return": sharpe / 10.0,
            "annual_return": sharpe / 5.0,
            "max_drawdown": abs(sharpe) / 20.0,
            "sharpe": sharpe,
            "win_rate_daily": round(0.5 + top / 100.0, 6),
            "turnover_total": float(hold),
            "turnover_annual": float(hold) * 2.0,
            "n_days": 21,
        }

    return fn, calls


def _gid(rank=RANK, frac=FRAC):
    """这次自检用的 grid_id（确定性，同一个输入必然同一个 id）。"""
    return grid._grid_id(DAYS, GRID, frac, grid.normalize_rank(rank))


def _db_rows(conn, grid_id):
    return conn.execute(
        "SELECT * FROM param_grid_run WHERE grid_id = ? ORDER BY combo_index",
        (grid_id,)).fetchall()


def _result_key(res):
    """把结果压成可逐位比较的元组。NaN 归一成字符串（NaN != NaN 是浮点规矩，
    不归一就没法比「两次运行是否一致」）。`reused` 不进来 —— 那是过程信息。"""
    def nz(v):
        return "NaN" if isinstance(v, float) and v != v else v

    return (
        res.grid_id, res.rank_key, nz(res.train_frac),
        res.train_start, res.train_end, res.test_start, res.test_end,
        res.n_days, res.n_train, res.n_test, res.best_index, res.grid_version,
        tuple((r.index, json.dumps(r.params, sort_keys=True, ensure_ascii=False), nz(r.rank_value),
               tuple((k, nz(r.train.get(k))) for k in grid.SCALAR_METRIC_KEYS),
               tuple((k, nz(r.test.get(k))) for k in grid.SCALAR_METRIC_KEYS))
              for r in res.combos),
        tuple((k, nz(v)) for k, v in sorted(res.test_metrics.items())),
    )


# ---------------------------------------------------------------------------
class Checker:
    def __init__(self):
        self.passed: list = []
        self.failed: list = []

    def run(self, name: str, title: str, fn):
        try:
            ok, details = fn()
        except Exception as exc:                       # noqa: BLE001
            ok, details = False, ["自检本身抛异常：%s: %s" % (type(exc).__name__, exc)]
        print("")
        print("[%s] %s" % ("PASS" if ok else "FAIL", title))
        for line in details:
            print("       %s" % line)
        (self.passed if ok else self.failed).append(name)

    def summary(self):
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (
            len(self.passed) + len(self.failed), len(self.passed), len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
        print("=" * 72)
        return len(self.failed) == 0


class Context:
    """自检环境：一个空库，只建 param_grid_run 一张表（不动业务库、不联网）。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "grid_check.db")
        self.notes = []
        os.makedirs(run_dir, exist_ok=True)
        if os.path.isfile(self.db_path):
            os.remove(self.db_path)
        conn = self.connect()
        try:
            grid.init_schema(conn)
        finally:
            conn.close()
        self.notes.append("自检库：%s（空库，只建 param_grid_run）" % self.db_path)

    def connect(self):
        import sqlite3
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn


# ---------------------------------------------------------------------------
# G1~G5
# ---------------------------------------------------------------------------
def check_g1(ctx):
    g = {"top_n": [3, 5], "hold_days": [5, 10], "use_regime": [True, False]}
    a = grid.param_combos(g)
    b = grid.param_combos(g)
    details = ["参数名顺序（sorted）：%s" % " → ".join(grid.param_names(g))]
    details.append("组合数 %d（= 2×2×2）" % len(a))
    details.append("两次展开逐位一致：%s" % (a == b))
    details.append("首组合 %s" % json.dumps(a[0], sort_keys=True, ensure_ascii=False))
    details.append("末组合 %s" % json.dumps(a[-1], sort_keys=True, ensure_ascii=False))
    ok = (a == b and len(a) == 8
          and list(a[0].keys()) == ["hold_days", "top_n", "use_regime"]
          and a[0] == {"hold_days": 5, "top_n": 3, "use_regime": True}
          and a[-1] == {"hold_days": 10, "top_n": 5, "use_regime": False})
    return ok, details


def check_g2(ctx):
    g = {"top_n": [3, 5], "flag": [True, False], "name": ["a", "b"], "ratio": [0.5]}
    combos = grid.param_combos(g)
    kinds = {}
    for c in combos:
        for k, v in c.items():
            kinds.setdefault(k, set()).add(type(v).__name__)
    details = ["参数值类型（组合里直取）：%s"
               % "；".join("%s=%s" % (k, "、".join(sorted(kinds[k]))) for k in sorted(kinds))]
    rt = json.loads(json.dumps(combos[0], sort_keys=True))
    details.append("JSON 往返（落库 params_json 走的就是这条路）后 top_n = %r（类型 %s）"
                   % (rt["top_n"], type(rt["top_n"]).__name__))
    ok = (kinds["top_n"] == {"int"} and kinds["flag"] == {"bool"}
          and kinds["name"] == {"str"} and kinds["ratio"] == {"float"}
          and isinstance(rt["top_n"], int) and not isinstance(rt["top_n"], bool)
          and isinstance(rt["flag"], bool))
    return ok, details


def check_g3(ctx):
    days = ["D%02d" % i for i in range(1, 21)]           # 20 个交易日
    details = []
    ok = True
    for frac in (0.1, 0.25, 0.5, 0.7, 0.9, 0.99):
        tr, te = grid.split_days(days, frac)
        want = int(frac * len(days))
        good = (len(tr) == want and len(te) == len(days) - want and tr + te == days)
        ok = ok and good
        details.append("frac=%.2f → train %d / test %d（int(frac×n)=%d）；"
                       "两段拼回原序列且不重不漏：%s"
                       % (frac, len(tr), len(te), want, tr + te == days))
    details.append("切分口径按规格字面用 int(train_frac×n)（向下取整），不做浮点补偿。")
    return ok, details


def check_g4(ctx):
    days = ["D%02d" % i for i in range(1, 11)]
    details = []
    for bad in (0, 1, -0.1, 1.1, 2.0, float("nan"), "0.5"):
        try:
            grid.split_days(days, bad)
        except grid.GridError as exc:
            details.append("train_frac=%r → 真抛 GridError：%s" % (bad, str(exc)[:64]))
            continue
        return False, details + ["train_frac=%r 没有抛异常（该抛）" % (bad,)]
    try:
        grid.split_days(["D01", "D02"], 0.1)
    except grid.GridError as exc:
        details.append("2 个交易日 × 0.1 切出 0 行 train → 真抛：%s" % str(exc)[:64])
    else:
        return False, details + ["样本太少切出 0 行 train 时没有抛"]
    return True, details


def check_g5(ctx):
    details = []
    for bad in ("profit", "", "Win_Rate", "sharpe2", "win_rate_annual"):
        try:
            grid.normalize_rank(bad)
        except grid.GridError as exc:
            details.append("rank=%r → 真抛 GridError：%s" % (bad, str(exc)[:60]))
            continue
        return False, details + ["rank=%r 没有抛异常（该抛）" % (bad,)]
    got = grid.normalize_rank("win_rate")
    details.append("rank='win_rate' → %r（规格字面写法，映射到组合口径规范名）" % got)
    if got != "win_rate_daily":
        return False, details + ["win_rate 没有映射到 win_rate_daily"]
    for name in grid.RANK_KEYS:
        if grid.normalize_rank(name) != name:
            return False, details + ["规范名 %s 没原样通过" % name]
    details.append("三个规范名原样通过：%s" % " / ".join(grid.RANK_KEYS))
    return True, details


# ---------------------------------------------------------------------------
# G6~G9：3×3 主场景
# ---------------------------------------------------------------------------
def check_g6(ctx):
    conn = ctx.connect()
    try:
        fn, _calls = _fake()
        res = grid.run_grid(DAYS, GRID, train_frac=FRAC, rank=RANK,
                            backtest_fn=fn, conn=conn)
        details = [res.brief()]
        rows = _db_rows(conn, res.grid_id)
        n_best = sum(1 for r in rows if int(r["is_best"]) == 1)
        nonnull = [(int(r["combo_index"]), "test_" + k, r["test_" + k])
                   for r in rows if int(r["is_best"]) == 0
                   for k in grid.SCALAR_METRIC_KEYS if r["test_" + k] is not None]
        best = next((r for r in rows if int(r["is_best"]) == 1), None)
        filled = [] if best is None else [k for k in grid.SCALAR_METRIC_KEYS
                                          if best["test_" + k] is not None]
        details.append("落库行数 %d（train 全表，应为 9）；is_best=1 行数 %d（应为 1）"
                       % (len(rows), n_best))
        details.append("非最佳行 test_* 列非 NULL 的格子数 %d（应为 0）" % len(nonnull))
        details.append("最佳行 test_* 有值的列 %d/%d：%s"
                       % (len(filled), len(grid.SCALAR_METRIC_KEYS), "、".join(filled)))
        details.append("train 段区间 %s ~ %s（%d 日）；test 段 %s ~ %s（%d 日）"
                       % (res.train_start, res.train_end, res.n_train,
                          res.test_start, res.test_end, res.n_test))
        ok = (len(rows) == 9 and n_best == 1 and not nonnull
              and len(filled) == len(grid.SCALAR_METRIC_KEYS)
              and res.n_train == int(FRAC * len(DAYS)) and res.n_test == len(DAYS) - res.n_train)
        if nonnull:
            details.append("不该有值的格子：%s" % nonnull[:3])
        return ok, details
    finally:
        conn.close()


def check_g7(ctx):
    conn = ctx.connect()
    try:
        gid = _gid()
        before = len(_db_rows(conn, gid))
        snap_before = set(tuple(r) for r in _db_rows(conn, gid))
        fn, calls = _fake()
        res2 = grid.run_grid(DAYS, GRID, train_frac=FRAC, rank=RANK,
                             backtest_fn=fn, conn=conn)
        after = len(_db_rows(conn, gid))
        snap_after = set(tuple(r) for r in _db_rows(conn, gid))
        details = ["该 grid_id 行数：重跑前 %d → 重跑后 %d（应相等且为 9）" % (before, after),
                   "第二次运行 reused = %s（库里已有，应为 True）" % res2.reused,
                   "第二次 backtest_fn 调用次数 %d（复用不该再跑回测，应为 0）" % len(calls),
                   "库内容逐行一字未改：%s" % (snap_before == snap_after),
                   "grid_id 可复现（重算与首次一致）：%s" % (gid == res2.grid_id)]
        # 确定性：纯算路径跑两次，结果逐位一致（NaN 归一后比较）
        fn_a, calls_a = _fake()
        ra = grid.run_grid(DAYS, GRID, train_frac=FRAC, rank=RANK, backtest_fn=fn_a)
        fn_b, calls_b = _fake()
        rb = grid.run_grid(DAYS, GRID, train_frac=FRAC, rank=RANK, backtest_fn=fn_b)
        same = _result_key(ra) == _result_key(rb)
        details.append("同输入跑两次（纯算路径）结果逐位一致：%s；两次各调用回测 %d / %d 次"
                       % (same, len(calls_a), len(calls_b)))
        details.append("落库路径读回的结果与纯算结果一致：%s"
                       % (_result_key(ra) == _result_key(res2)))
        ok = (before == after == 9 and res2.reused and len(calls) == 0
              and snap_before == snap_after and same
              and _result_key(ra) == _result_key(res2))
        return ok, details
    finally:
        conn.close()


def check_g8(ctx):
    gid = _gid()
    conn = ctx.connect()
    try:
        rows = conn.execute(
            "SELECT combo_index, rank_order, rank_value FROM param_grid_run "
            "WHERE grid_id = ? ORDER BY rank_order", (gid,)).fetchall()
        vals = [(int(r["rank_order"]), int(r["combo_index"]), r["rank_value"]) for r in rows]
        orders = [v[0] for v in vals]
        finite = [v[2] for v in vals if v[2] is not None]
        desc = all(finite[i] >= finite[i + 1] for i in range(len(finite) - 1))
        details = ["按名次读出的 (rank_order, combo_index, rank_value)：%s"
                   % "、".join("(%d,#%d,%s)" % (o, c, "NULL" if v is None else "%.1f" % v)
                               for o, c, v in vals)]
        details.append("名次恰好是 0..n-1 的一个排列（无重无缺）：%s"
                       % (orders == list(range(len(vals)))))
        details.append("rank_value 随名次单调不增（降序）：%s" % desc)
        ok = (orders == list(range(len(vals))) and desc and len(vals) == 9)
    finally:
        conn.close()
    # 含 NaN 的排序：top_n=3 那组的 sharpe 无定义，必须被排到最后而不是冒充最大值
    def fn(start, end, params):
        top = int(params["top_n"])
        v = float("nan") if top == 3 else float(top)
        return {"sharpe": v}
    res = grid.run_grid(DAYS, {"top_n": [3, 5, 8]}, train_frac=FRAC, rank="sharpe",
                        backtest_fn=fn)
    order = [(r.index, r.params["top_n"], r.rank_value) for r in res.combos]
    details.append("含 NaN 的网格排序（组合序号, top_n, train sharpe）：%s"
                   % "、".join("#%d(top=%d)=%s" % (i, t, ("NaN" if v != v else v))
                               for i, t, v in order))
    details.append("NaN 排在最后且最佳是 top_n=%s（应为 8）：%s"
                   % (res.best().params["top_n"], res.best().params["top_n"] == 8))
    nan_last = all(v == v for _i, _t, v in order[:-1]) and order[-1][2] != order[-1][2]
    ok = ok and nan_last and res.best().params["top_n"] == 8
    return ok, details


def check_g9(ctx):
    fn, calls = _fake()
    res = grid.run_grid(DAYS, GRID, train_frac=FRAC, rank=RANK, backtest_fn=fn)
    train_calls = [c for c in calls if c["start"] == res.train_start]
    test_calls = [c for c in calls if c["start"] == res.test_start]
    details = ["backtest_fn 共调用 %d 次（9 个组合只在 train 上跑 + 最佳组合在 test 上跑 1 次）"
               % len(calls)]
    details.append("train 段调用 %d 次；test 段调用 %d 次" % (len(train_calls), len(test_calls)))
    if test_calls:
        details.append("test 那次用的参数 %s（最佳组合 %s）"
                       % (json.dumps(test_calls[0]["params"], sort_keys=True, ensure_ascii=False),
                          json.dumps(res.best().params, sort_keys=True, ensure_ascii=False)))
        details.append("test 那次区间 %s ~ %s（= 切分出来的后段 %s ~ %s）"
                       % (test_calls[0]["start"], test_calls[0]["end"],
                          res.test_start, res.test_end))
    details.append("最佳组合 #%d train sharpe=%.4f（其余组合最高 %.4f）"
                   % (res.best_index, res.best().rank_value,
                      max(r.rank_value for r in res.combos if r.index != res.best_index)))
    ok = (len(calls) == 10 and len(train_calls) == 9 and len(test_calls) == 1
          and test_calls[0]["params"] == res.best().params
          and test_calls[0]["end"] == res.test_end
          and res.best_index == 2)
    return ok, details


# ---------------------------------------------------------------------------
# G10~G13
# ---------------------------------------------------------------------------
def check_g10(ctx):
    details = []

    def all_nan(start, end, params):
        return {"sharpe": float("nan")}

    try:
        grid.run_grid(DAYS, GRID, train_frac=FRAC, rank=RANK, backtest_fn=all_nan)
        return False, ["全部组合 rank 都无定义（NaN）时没有抛异常（该抛）"]
    except grid.GridError as exc:
        details.append("全部组合 train sharpe=NaN → 真抛 GridError：%s" % str(exc)[:70])

    res = grid.run_grid(DAYS, {}, train_frac=FRAC, rank=RANK,
                        backtest_fn=lambda s, e, p: {"sharpe": 1.0})
    details.append("空网格（一个参数都没有）→ 组合数 %d（应为 1，参数 %s）"
                   % (len(res.combos), json.dumps(res.combos[0].params, ensure_ascii=False)))

    res2 = grid.run_grid(DAYS, {"top_n": [3]}, train_frac=FRAC, rank=RANK,
                         backtest_fn=lambda s, e, p: {"sharpe": 1.0})
    details.append("单参数单值网格 → 组合数 %d（应为 1）" % len(res2.combos))

    try:
        grid.param_combos({"top_n": 5})
    except grid.GridError as exc:
        details.append("参数取值写成标量（top_n=5，不是一串候选）→ 真抛 GridError：%s"
                       % str(exc)[:64])
    else:
        return False, details + ["参数取值不是序列时没有抛异常"]

    ok = (len(res.combos) == 1 and len(res2.combos) == 1)
    return ok, details


def check_g11(ctx):
    conn = ctx.connect()
    try:
        info = conn.execute("PRAGMA table_info(param_grid_run)").fetchall()
        cols = [r[1] for r in info]
        want = set(grid._COLUMNS)
        missing = sorted(want - set(cols))
        extra = sorted(set(cols) - want)
        pk = [r[1] for r in info if r[5]]
        details = ["表列数 %d；grid._COLUMNS 声明的 %d 列全部存在：%s"
                   % (len(cols), len(want), not missing)]
        if missing:
            details.append("缺列：%s" % "、".join(missing))
        if extra:
            details.append("表里多出、_COLUMNS 没声明的列：%s" % "、".join(extra))
        details.append("主键：%s（应为 grid_id、combo_index）" % "、".join(pk))
        details.append("train_* / test_* 各 %d 列（九项里除 equity 序列外的八项标量）"
                       % len(grid.SCALAR_METRIC_KEYS))
        return (not missing and not extra and pk == ["grid_id", "combo_index"]), details
    finally:
        conn.close()


def check_g12(ctx):
    code = ("import sys; import quant.grid; "
            "print('SIGNALS' if 'quant.signals.backtest_core' in sys.modules else 'CLEAN')")
    env = dict(os.environ)
    env["PYTHONPATH"] = _SRC + os.pathsep + env.get("PYTHONPATH", "")
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True,
                          text=True, env=env, timeout=180)
    out = (proc.stdout or "").strip()
    clean = "CLEAN" in out
    details = ["子进程里 `import quant.grid` 之后，quant.signals.backtest_core 是否已被加载：%s"
               % ("是（不该 —— 会连带拉起行情等重依赖）" if not clean else "否（延迟 import 生效）"),
               "子进程退出码 %d" % proc.returncode]
    if not clean:
        details.append((proc.stdout or "")[-200:] + (proc.stderr or "")[-200:])
    return (clean and proc.returncode == 0), details


def check_g13(ctx):
    from quant.cli import registry
    spec = registry.find("grid-selfcheck")
    if spec is None:
        return False, ["registry 里没有登记 grid-selfcheck"]
    details = ["登记：name=%s / layer=%s / implemented=%s / impl=%s"
               % (spec.name, spec.layer, spec.implemented, spec.impl),
               "本文件就是它的实现入口（quant.verify_grid:main）：%s"
               % (spec.impl == "quant.verify_grid:main")]
    return (bool(spec.implemented) and spec.impl == "quant.verify_grid:main"), details


# ---------------------------------------------------------------------------
def main(argv=None) -> int:
    """自检入口。`qs.py grid-selfcheck` 直接把 argparse.Namespace 传进来（与
    metrics_check.cmd_selfcheck 同一个约定），所以这里两种入参都接：
    列表/tuple 当命令行参数，Namespace 就按它的字段还原成参数。
    """
    if argv is not None and not isinstance(argv, (list, tuple)):
        ns = argv
        argv = []
        if getattr(ns, "run_dir", None):
            argv += ["--run-dir", str(ns.run_dir)]
        if getattr(ns, "report", None):
            argv += ["--report", str(ns.report)]

    p = argparse.ArgumentParser(prog="verify_grid.py", description="参数网格与样本外切分自检")
    p.add_argument("--run-dir", default=os.path.join(_HERE, "_verify_work_grid"))
    p.add_argument("--report", default=os.path.join(_HERE, "verify_grid_report.txt"))
    args = p.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)
    ctx = Context(run_dir)

    checker = Checker()
    print("量化系统 · 参数网格自检 %s（%s）" % (GRID_CHECK_VERSION, grid.GRID_VERSION))
    print("自检库：%s" % ctx.db_path)
    for note in ctx.notes:
        print("说明：%s" % note)
    print("本批只建工具 + 单测，不标定任何业务参数；回测一律用注入的假函数，不联网。")

    checker.run("G1", "参数组合确定性：参数名先 sorted，两次展开逐位一致", lambda: check_g1(ctx))
    checker.run("G2", "参数值保留原生类型（int/bool/str/float，含 JSON 往返）", lambda: check_g2(ctx))
    checker.run("G3", "切分：train=前 int(frac×n) 行、test=其余，不重不漏", lambda: check_g3(ctx))
    checker.run("G4", "★验收：train_frac=0/1/负/>1/NaN → 真抛", lambda: check_g4(ctx))
    checker.run("G5", "★验收：未知 rank → 真抛；win_rate 映射到 win_rate_daily", lambda: check_g5(ctx))
    checker.run("G6", "★验收：3×3 跑通 → train 全表 9 行 + test 仅 1 行", lambda: check_g6(ctx))
    checker.run("G7", "确定性+幂等：重跑逐位一致、行数不变、回测不重跑", lambda: check_g7(ctx))
    checker.run("G8", "排序：按 train rank 降序，NaN 排最后", lambda: check_g8(ctx))
    checker.run("G9", "样本外只跑一次：10 次调用，test 那次 = 最佳组合 × 后段区间",
                lambda: check_g9(ctx))
    checker.run("G10", "边界：全 NaN → 抛；空网格 → 1 个空组合；参数写成标量 → 抛",
                lambda: check_g10(ctx))
    checker.run("G11", "表结构：列与 _COLUMNS 对齐、主键 (grid_id, combo_index)",
                lambda: check_g11(ctx))
    checker.run("G12", "import quant.grid 不拉信号层依赖（默认回测函数延迟 import）",
                lambda: check_g12(ctx))
    checker.run("G13", "命令行：registry 已登记 grid-selfcheck 指向本文件", lambda: check_g13(ctx))

    ok = checker.summary()
    print("")
    print("完整报告：%s" % args.report)
    try:
        with open(args.report, "w", encoding="utf-8") as fh:
            fh.write("量化系统 · 参数网格自检 %s\n" % GRID_CHECK_VERSION)
            fh.write("自检库：%s\n" % ctx.db_path)
            fh.write("结论：%s\n" % ("全部通过" if ok else "有未通过项"))
            fh.write("PASS %d\nFAIL %d\n" % (len(checker.passed), len(checker.failed)))
            if checker.failed:
                fh.write("未通过：%s\n" % "、".join(checker.failed))
    except OSError:
        pass
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
