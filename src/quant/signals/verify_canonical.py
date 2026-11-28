# -*- coding: utf-8 -*-
"""canonical 回测层自检（C1~C12，任务卡 102）。

跑法：
    python qs.py canonical-selfcheck
    python src/quant/signals/verify_canonical.py --run-dir <临时目录> --report <报告路径>

全部离线：合成 K 线 + 临时库 + 临时目录，不联网、不写主库、不碰生产产物。
每条判据都要求「真构造违规」：不是「调用一下没报错」，而是先造一个**确定错**的
输入/产物，再看守卫是否红。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import shutil
import sqlite3
import sys
import traceback
import warnings

_HERE = os.path.dirname(os.path.abspath(__file__))          # .../src/quant/signals
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))   # 仓根
for p in (os.path.join(ROOT, "src"), _HERE, os.path.join(ROOT, "src", "quant", "audit")):
    if p not in sys.path:
        sys.path.insert(0, p)

import factor_lib as fl                                   # noqa: E402
import backtest_core as bt                                # noqa: E402
import canonical_backtest as cb                           # noqa: E402
from quant import metrics as mt                           # noqa: E402
from quant.audit import audit_store as store              # noqa: E402
from quant.core import holdout_guard as hg                # noqa: E402
from quant.core import metrics_check as mcheck            # noqa: E402
from quant.core import redline_gate as rgate              # noqa: E402
from quant.core import slippage as slip_mod               # noqa: E402

DEFAULT_RUN_DIR = os.path.join(ROOT, "src", "quant", "_verify_work_canonical")
DEFAULT_REPORT = os.path.join(_HERE, "verify_canonical_report.txt")
LINE = "-" * 78


# ---------------------------------------------------------------------------
# 合成 K 线（确定性 LCG，不用 random 免得版本间不一致）
# ---------------------------------------------------------------------------
def synth_bars(n: int = 90, seed: int = 102_020, start: str = "2024-03-01"):
    bars = []
    d = dt.date.fromisoformat(start)
    x, close = seed, 20.0
    while len(bars) < n:
        if d.weekday() < 5:
            x = (1103515245 * x + 12345) % (2 ** 31)
            close = max(1.0, close * (1.0 + ((x % 2001) - 1000) / 10000.0))
            x = (1103515245 * x + 12345) % (2 ** 31)
            vol = 1e6 + (x % 5_000_000)
            op = close * (1.0 + (((x % 401) - 200) / 10000.0))
            bars.append(fl.Bar(date=d.isoformat(), open=op, high=max(op, close) * 1.005,
                               low=min(op, close) * 0.995, close=close,
                               volume=vol, amount=vol * close, name="合成股"))
        d += dt.timedelta(days=1)
    return bars


class Checker:
    def __init__(self):
        self.rows = []
        self.fail = 0

    def run(self, code, name, fn):
        try:
            detail = fn()
            ok, msg = True, detail or "OK"
        except AssertionError as exc:
            ok, msg = False, str(exc)
        except Exception as exc:                       # noqa: BLE001
            ok = False
            msg = "异常：%s: %s" % (type(exc).__name__, exc)
            traceback.print_exc()
        self.rows.append((code, name, "PASS" if ok else "FAIL", msg))
        if not ok:
            self.fail += 1

    def skip(self, code, name, why):
        self.rows.append((code, name, "SKIP", why))


class Ctx:
    def __init__(self, run_dir):
        self.dir = run_dir
        self.bars = synth_bars()
        self.db = os.path.join(run_dir, "verify.db")
        self.reports = os.path.join(run_dir, "reports")
        os.makedirs(self.reports, exist_ok=True)


# ---------------------------------------------------------------------------
# C1 引擎装载与指纹
# ---------------------------------------------------------------------------
def check_c1(ctx):
    eng = cb.engine()
    assert hasattr(eng, "run_backtest"), "研究线引擎里找不到 run_backtest"
    sha = cb.engine_sha1()
    assert len(sha) == 12 and all(c in "0123456789abcdef" for c in sha), "引擎指纹格式不对：%r" % sha
    root = cb.engine_root()
    missing = [f for f in cb.ENGINE_FILES
               if not os.path.isfile(os.path.join(root, f.replace("/", os.sep)))]
    assert not missing, "引擎源文件缺失：%s" % missing
    S, _Sig = cb.strategy_class()
    st = cb.WeightStrategy(cb.always_long, warmup=3)
    assert isinstance(st, S), "WeightStrategy 不是研究线 Strategy 的实例"
    assert st.warmup() == 3
    return "引擎 %s（sha1 %s）；4 个源文件在位；WeightStrategy 真继承 Strategy" % (
        cb.CANONICAL_ENGINE, sha)


# ---------------------------------------------------------------------------
# C2 确定性
# ---------------------------------------------------------------------------
def check_c2(ctx):
    a = cb.run_backtest(ctx.bars, None, code="600000", ledger=False, report_dir=False)
    b = cb.run_backtest(ctx.bars, None, code="600000", ledger=False, report_dir=False)
    assert a.run_id == b.run_id, "同输入两次 run_id 不同：%s / %s" % (a.run_id, b.run_id)
    assert list(a.equity) == list(b.equity), "权益曲线不逐位一致"
    assert list(a.weights) == list(b.weights), "仓位序列不逐位一致"
    for k in ("total_return", "annual_return", "max_drawdown", "sharpe"):
        assert (a.metrics.get(k) or 0) == (b.metrics.get(k) or 0), "指标 %s 两次不一致" % k
    return "同输入两次：run_id/权益/仓位/指标全部逐位一致（%s）" % a.run_id


# ---------------------------------------------------------------------------
# C3 无未来数据（决策只看 <= T）
# ---------------------------------------------------------------------------
def check_c3(ctx):
    seen = []

    def fn(history):
        seen.append((str(history["date"].iloc[-1])[:10], int(len(history))))
        return 1.0

    st = cb.WeightStrategy(fn, warmup=3)
    res = cb.run_backtest(ctx.bars, st, code="600000", ledger=False, report_dir=False)
    # 2026-10-23 起 canonical 每次跑「基准 + 10bp 敏感性」两趟 → 策略被调用 2×。
    # 两趟是同一策略同一输入，决策序列必须逐条一致（顺带多验一层确定性）。
    n_pass = len(ctx.bars) - 3
    assert len(seen) == 2 * n_pass, "策略被调用 %d 次，应为 %d 次（基准+敏感性 2×%d）" % (
        len(seen), 2 * n_pass, n_pass)
    base_seq, sens_seq = seen[:n_pass], seen[n_pass:]
    assert base_seq == sens_seq, "敏感性趟的决策序列与基准趟不一致（输入或口径被改）"
    seen = base_seq
    assert len(seen) == n_pass, "策略被调用 %d 次，应为 %d 次" % (
        len(seen), n_pass)
    all_dates = [b.date for b in ctx.bars]
    for i, (last, ln) in enumerate(seen):
        assert last == all_dates[i + 2], "第 %d 次决策日 %s ≠ 应有的 T=%s" % (
            i, last, all_dates[i + 2])
        assert ln == i + 3, "第 %d 次拿到的历史长度 %d，应为 %d（含 T 在内）" % (i, ln, i + 3)
    # 反向：把最后一天塞进 history 的“未来”不可能发生 —— 用长度上限再兜一层
    assert max(ln for _, ln in seen) == len(ctx.bars) - 1, "策略曾拿到全区间历史（含未来）"
    return "%d 次决策 ×2 趟（基准+敏感性）逐条一致，最大历史长度 %d < 总根数 %d；每次最后一根 == T" % (
        n_pass, max(ln for _, ln in seen), len(ctx.bars))


# ---------------------------------------------------------------------------
# C4 滑点（零滑点等价 / 非零滑点生效 / 单边口径拒绝）
# ---------------------------------------------------------------------------
def check_c4(ctx):
    zero = cb.run_backtest(ctx.bars, None, code="600000", ledger=False, report_dir=False)
    assert zero.slippage["applied"] is False, "bps=0 却声称应用了滑点"
    assert zero.slippage["metrics"] == zero.metrics, "bps=0 时调整后指标应逐位等于基准"

    model = {"bps": 25.0, "mode": "prop", "sides": "both",
             "calibrated": True, "n_samples": 300}
    adj = cb.run_backtest(ctx.bars, None, code="600000", ledger=False,
                          report_dir=False, slippage_model=model)
    assert adj.slippage["applied"] is True, "非零滑点没执行"
    assert adj.slippage["bps"] == 25.0
    d = adj.slippage["delta"]
    assert d["total_return"] < 0, "加了滑点总收益反而没降：%+0.6f" % d["total_return"]
    # 基准跑本身有佣金/印花税，所以「有没有成本」不能拿 total_cost==0 判；
    # 要判的是「滑点跑的成本比基准多出一截」。
    assert adj.slippage["metrics"]["total_cost"] > zero.metrics["total_cost"], \
        "滑点跑没多产生成本：滑点 %.6f / 基准 %.6f" % (
            adj.slippage["metrics"]["total_cost"], zero.metrics["total_cost"])

    bad = {"bps": 10.0, "mode": "prop", "sides": "buy",
           "calibrated": True, "n_samples": 300}
    raised = False
    try:
        cb.run_backtest(ctx.bars, None, code="600000", ledger=False,
                        report_dir=False, slippage_model=bad)
    except cb.CanonicalBacktestError:
        raised = True
    assert raised, "sides=buy（单边）居然没被拒 —— 引擎是双边口径，不许凑合"
    return ("零滑点等价；25bp 双边：总收益 %+.4f%% → %+.4f%%（差 %+.4f%%，成本 %.2f）；"
            "单边口径被拒" % (
                zero.metrics["total_return"] * 100,
                adj.slippage["metrics"]["total_return"] * 100,
                d["total_return"] * 100,
                adj.slippage["metrics"]["total_cost"]))


# ---------------------------------------------------------------------------
# C5 独立复算（正常 PASS + 篡改必 FAIL）
# ---------------------------------------------------------------------------
def check_c5(ctx):
    res = cb.run_backtest(ctx.bars, None, code="600000", ledger=False, report_dir=False)
    assert res.check["ok"] and not res.check["error"], "正常结果复算没通过：%s" % res.check.get("detail")
    assert res.check["compared"] == 8, "复算只比了 %d 项（应 8 项）" % res.check["compared"]

    # 真构造违规：把夏普改大 0.5，再拿去复核
    expect = {"total_return": res.metrics["total_return"],
              "annual_return": res.metrics["annual_return"],
              "max_drawdown": res.metrics["max_drawdown"],
              "sharpe": (res.metrics["sharpe"] or 0.0) + 0.5,
              "win_rate_daily": res.metrics["win_rate"],
              "turnover_total": res.metrics["turnover_total"],
              "turnover_annual": res.metrics["turnover_annual"],
              "n_days": res.metrics["n_days"]}
    tampered = mcheck.verify_series(list(res.returns), list(res.weights), expect, label="tampered")
    assert tampered["ok"] is False and tampered["fail_count"] >= 1, \
        "篡改夏普后复算仍然全绿（守卫形同虚设）"
    assert any("夏普" in f or "sharpe" in f for f in tampered["failed"]), \
        "篡改的是夏普，报错里却没有夏普：%s" % tampered["failed"]
    return "正常 8 项 PASS；篡改夏普 +0.5 后复算 FAIL（%d 项超差，点名夏普）" % tampered["fail_count"]


# ---------------------------------------------------------------------------
# C6 账本入账
# ---------------------------------------------------------------------------
def _run_with_ledger(ctx, **kw):
    return cb.run_backtest(ctx.bars, None, code="600000", ledger=True, db=ctx.db,
                           report_dir=ctx.reports, **kw)


def check_c6(ctx):
    res = _run_with_ledger(ctx)
    assert res.ledger.get("appended", 0) >= 2, "账本只追加了 %s 条" % res.ledger.get("appended")
    store_, conn = cb._audit_conn(ctx.db)
    try:
        rows = [dict(r) for r in store_.read_events(conn, run_id=res.run_id)]
    finally:
        conn.close()
    kinds = [json.loads(r["payload"]).get("kind") for r in rows]
    assert kinds.count(cb.KIND_RUN) == 1, "SNAPSHOT(backtest_run) 条数 = %d" % kinds.count(cb.KIND_RUN)
    sig = kinds.count(cb.KIND_SIGNAL)
    assert sig == len(res.trades), "信号事件 %d 条 ≠ 成交 %d 笔" % (sig, len(res.trades))
    # 幂等：同一 run 再记一次，不该重复写
    again = _run_with_ledger(ctx)
    assert again.ledger.get("reused") is True, "同 run 重复记账没有复用"
    store_, conn = cb._audit_conn(ctx.db)
    try:
        n2 = store_.count_events(conn, res.run_id)
    finally:
        conn.close()
    assert n2 == len(rows), "重复记账把事件数从 %d 写成 %d" % (len(rows), n2)
    return "入账 %d 条（信号 %d + 快照 1），同 run 重复记账复用不新增" % (len(rows), sig)


# ---------------------------------------------------------------------------
# C7 只用账本重放（正常 PASS + 伪造快照必 FAIL）
# ---------------------------------------------------------------------------
def check_c7(ctx):
    res = _run_with_ledger(ctx)
    rep = cb.replay_run(res.run_id, db=ctx.db)
    assert rep["ok"], "正常账本重放没通过：%s" % [
        c for c in rep["checks"] if not c["ok"]]
    assert len(rep["checks"]) == 6, "重放自检不是六项：%d" % len(rep["checks"])

    # 真构造违规：新开一个 run，快照里的总收益故意写错（**不改已有账本**，只追加新数据）
    store_, conn = cb._audit_conn(ctx.db)
    fake = "btc-fake-tampered"
    try:
        store_.append("SNAPSHOT", fake, {
            "kind": cb.KIND_RUN, "purpose": hg.PURPOSE_DESIGN,
            "start_date": "2024-03-01", "end_date": res.end_date,
            "trade_count": 0, "final_weight": 0.0,
            "metrics": {"total_return": 9.99, "annual_return": 9.99,
                        "max_drawdown": 0.0, "sharpe": 0.0,
                        "win_rate_daily": 0.5, "n_days": 3},
            "daily_returns": [None, 0.01, -0.01],
        }, conn=conn)
    finally:
        conn.close()
    bad = cb.replay_run(fake, db=ctx.db)
    assert bad["ok"] is False, "伪造快照（总收益 9.99）居然重放通过"
    assert any((not c["ok"]) and c["name"].startswith("⑤") for c in bad["checks"]), \
        "伪造快照应红在 ⑤（指标重算），实际红在：%s" % [
            c["name"] for c in bad["checks"] if not c["ok"]]
    return "正常账本六项全过；伪造快照（总收益 9.99）被 ⑤ 拦下"


# ---------------------------------------------------------------------------
# C8 holdout 闸门（读不到 = 取数函数一次都不被调）
# ---------------------------------------------------------------------------
def check_c8(ctx):
    called = {"n": 0}

    def fetcher(start, end, **kw):
        called["n"] += 1
        return ({}, {}, [])

    ok = hg.guarded_fetch(fetcher, "2024-01-01", "2025-12-31", purpose=hg.PURPOSE_DESIGN)
    assert called["n"] == 1, "设计段内取数没被调用"
    raised = False
    try:
        hg.guarded_fetch(fetcher, "2024-01-01", "2026-06-30", purpose=hg.PURPOSE_DESIGN)
    except hg.HoldoutAccessError:
        raised = True
    assert raised, "设计路径读 holdout 段没被拒"
    assert called["n"] == 1, "被拒之后取数函数仍被调用了 %d 次（闸门形同虚设）" % (called["n"] - 1)

    raised = False
    try:
        hg.check_range("tune", "2024-01-01", "2026-01-05")
    except hg.HoldoutAccessError:
        raised = True
    assert raised, "调参路径越界没被拒"

    info = hg.check_range(hg.PURPOSE_HOLDOUT, "2024-01-01", "2026-06-30")
    assert info["crossed"] is True, "显式 holdout 却没标记 crossed"

    # 端到端：load_bars 在越界时必须**根本不取数**
    real = bt.fetch_history_bars
    hits = {"n": 0}

    def spy(*a, **kw):
        hits["n"] += 1
        return {}, {}, []

    bt.fetch_history_bars = spy
    try:
        raised = False
        try:
            cb.load_bars("600000", "2024-01-01", "2026-06-30", purpose=hg.PURPOSE_DESIGN)
        except hg.HoldoutAccessError:
            raised = True
        assert raised, "load_bars 越界没拒"
        assert hits["n"] == 0, "load_bars 被拒前已经取数 %d 次" % hits["n"]
    finally:
        bt.fetch_history_bars = real
    return "设计/调参越界即拒且零取数（计数器 0）；显式 holdout 才放行（crossed=True）"


# ---------------------------------------------------------------------------
# C9 红线门禁（干净产物 PASS + 构造违规必拦截且不落盘）
# ---------------------------------------------------------------------------
def check_c9(ctx):
    rep = rgate.check_paths(rgate.default_products())
    assert rep["ok"], "现有对外产物没过红线：%s" % [
        (r["id"], r["hits"][:1]) for r in rep["failed"]]

    bad_path = os.path.join(ctx.dir, "violating_product.md")
    if os.path.exists(bad_path):
        os.remove(bad_path)
    raised = False
    try:
        rgate.write_guarded(bad_path, rgate.demo_violation_text(), what="构造违规产物")
    except rgate.RedlineViolation as exc:
        raised = True
        ids = {r["id"] for r in exc.failed}
    assert raised, "构造的违规产物居然写盘成功"
    assert not os.path.exists(bad_path), "被拒之后文件仍然落在磁盘上：%s" % bad_path
    assert {"R04", "R06", "R07"} <= ids, "违规命中不齐：%s" % sorted(ids)
    return "对外产物 %d 项断言 PASS；构造违规（凭据/内网/本机路径）被 %s 拦下且未落盘" % (
        rep["n_checks"], "/".join(sorted(ids)))


# ---------------------------------------------------------------------------
# C10 退役标记 + 调用点清零
# ---------------------------------------------------------------------------
_CALL_PAT = ("bt.run_backtest(", "backtest_core.run_backtest(",
             "from quant.signals.backtest_core import run_backtest",
             "from backtest_core import run_backtest")


def check_c10(ctx):
    assert getattr(bt, "DEPRECATED", False) is True, "backtest_core 没有 DEPRECATED 标记"
    assert bt.REPLACED_BY == "quant.signals.canonical_backtest", "REPLACED_BY 指错"
    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter("always")
        try:
            bt.run_backtest(start_date="2024-01-02", end_date="2024-01-05", quiet=True)
        except Exception:
            # 无网络/取数失败不影响「退役标记 + 调用点清零」这条判据：
            # DeprecationWarning 在 run_backtest 入口就发了，取数是后面的事。
            pass
    assert any(issubclass(x.category, DeprecationWarning) for x in w), \
        "调 run_backtest 没发 DeprecationWarning"

    offenders = []
    for folder, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in
                   (".git", ".venv", "__pycache__", "_publish", "_shot",
                    "logs", "data", ".impeccable")]
        for f in files:
            if not f.endswith(".py"):
                continue
            p = os.path.join(folder, f)
            rel = os.path.relpath(p, ROOT).replace("\\", "/")
            if rel in ("src/quant/signals/backtest_core.py",
                       "src/quant/signals/verify_canonical.py",
                       "src/quant/signals/verify_backtest.py",
                       "src/quant/core/verify_timing_guard.py",
                       "src/quant/verify_grid.py"):
                continue          # 退役模块自身 / 自检 / 只 import 切窗工具的老自检
            try:
                text = open(p, encoding="utf-8").read()
            except (OSError, UnicodeDecodeError):
                continue
            for pat in _CALL_PAT:
                if pat in text:
                    offenders.append("%s → %s" % (rel, pat))
    assert not offenders, "仍有调用点直连退役引擎：%s" % offenders[:5]
    return "DEPRECATED 在位且发警告；全仓生产代码零调用点（豁免：退役模块/自检）"


# ---------------------------------------------------------------------------
# C11 数据修订：汇总冻结已修（同值幂等 / 异值覆盖 + 留痕）
# ---------------------------------------------------------------------------
def check_c11(ctx):
    db = os.path.join(ctx.dir, "save_rule.db")
    if os.path.exists(db):
        os.remove(db)
    conn = sqlite3.connect(db)
    try:
        bt._init_schema(conn)

        def meta(equity_ret, win):
            return {
                "run_id": "bt-rev", "start_date": "2026-01-01", "end_date": "2026-01-31",
                "created_at": "x", "backtest_version": bt.BACKTEST_VERSION,
                "signal_version": "v", "pool_source": "custom", "pool_size": 1,
                "top_n": 1, "hold_days": 1, "source_order": "sina",
                "sample_count": 2, "win_count": 1, "win_rate": win, "avg_return": equity_ret,
                "median_return": equity_ret, "pending_count": 0,
                "fingerprint": "md5:rev-fp", "config_fingerprint": "sha256:cfg",
                "win_count_net": 1, "win_rate_net": win, "avg_return_net": equity_ret,
                "median_return_net": equity_ret, "round_trip_fee": 0.0, "use_regime": 1,
                "annual_return": 0.1, "sharpe": 1.0, "turnover_total": 1.0,
                "turnover_annual": 12.0, "total_return": equity_ret,
                "max_drawdown": 0.01, "win_rate_daily": 0.5, "n_days": 2, "note": "v1",
            }

        d1 = [{"trade_date": "2026-01-01", "equity": 1.0, "position_value": 0.0,
               "weight": 0.0, "daily_return": None, "holding_count": 0, "note": "起点"},
              {"trade_date": "2026-01-02", "equity": 1.01, "position_value": 1.01,
               "weight": 1.0, "daily_return": 0.01, "holding_count": 1, "note": None}]
        p1 = [{"run_id": "bt-rev", "trade_date": "2026-01-01", "code": "600000",
               "name": "x", "close": 10.0, "buy_price": 10.0, "hold_close": 10.1,
               "hold_date": "2026-01-02", "return_pct": 1.0, "return_pct_net": 1.0,
               "hit": 1, "note": None}]
        bt._save(conn, meta(0.01, 0.5), p1, d1)
        assert bt.save_revisions("bt-rev") == [], "首次写入不该有修订记录"

        # 同值重跑：必须一字不改
        bt._save(conn, meta(0.01, 0.5), p1, d1)
        row = conn.execute("SELECT win_rate, avg_return FROM signal_backtest_run").fetchone()
        assert tuple(row) == (0.5, 0.01), "同值重跑居然改了数：%s" % (tuple(row),)
        assert bt.save_revisions("bt-rev") == [], "同值重跑却报了修订"

        # 数据修订：同指纹、新数值 → 必须覆盖 + 留痕
        d2 = [dict(x) for x in d1]
        d2[1]["equity"] = 1.02
        d2[1]["daily_return"] = 0.02
        bt._save(conn, meta(0.02, 0.75), p1, d2)
        row = conn.execute("SELECT win_rate, avg_return, total_return "
                           "FROM signal_backtest_run").fetchone()
        assert abs(row[0] - 0.75) < 1e-12 and abs(row[1] - 0.02) < 1e-12, \
            "数据修订后汇总没被覆盖（仍在冻结）：%s" % (tuple(row),)
        rev = bt.save_revisions("bt-rev")
        assert rev and any(r["column"] in ("win_rate", "avg_return") for r in rev), \
            "覆盖了却没留修订记录：%s" % rev
        n = conn.execute("SELECT COUNT(*) FROM signal_backtest_daily").fetchone()[0]
        assert n == len(d2), "覆盖后明细没重建：%d 行" % n

        # 反向：只带新指标列、不带汇总列的调用（B12 那种）不得改动既有数字
        bt._save(conn, {"start_date": "2026-01-01", "end_date": "2026-01-31",
                        "fingerprint": "md5:rev-fp", "sharpe": 2.5}, [], ())
        row = conn.execute("SELECT win_rate, avg_return, sharpe "
                           "FROM signal_backtest_run").fetchone()
        assert abs(row[0] - 0.75) < 1e-12 and abs(row[1] - 0.02) < 1e-12, \
            "补空调用把既有汇总改了：%s" % (tuple(row),)
        assert abs(row[2] - 1.0) < 1e-12, \
            "补空调用改了**已有值**的指标列（sharpe 应保持 1.0，实际 %s）" % row[2]

        # 补空只补 NULL：另起一条指标列全 NULL 的老记录，再走一次补空
        conn.execute(
            "INSERT INTO signal_backtest_run (run_id, start_date, end_date, created_at, "
            "backtest_version, signal_version, pool_source, pool_size, top_n, hold_days, "
            "source_order, sample_count, win_count, win_rate, avg_return, median_return, "
            "pending_count, fingerprint, config_fingerprint, note) VALUES "
            "('bt-null','2026-02-01','2026-02-27','x','bt','v','custom',1,1,1,'sina',"
            "3,2,0.66,0.02,0.02,0,'md5:null-fp','sha256:cfg','老记录')")
        conn.commit()
        bt._save(conn, {"start_date": "2026-02-01", "end_date": "2026-02-27",
                        "fingerprint": "md5:null-fp",
                        "annual_return": 0.3, "sharpe": 1.5, "n_days": 3}, [], ())
        row = conn.execute("SELECT sample_count, win_rate, annual_return, sharpe, n_days "
                           "FROM signal_backtest_run WHERE run_id='bt-null'").fetchone()
        assert (row[0], round(row[1], 4)) == (3, 0.66), "补空动了既有汇总：%s" % (tuple(row),)
        assert abs(row[2] - 0.3) < 1e-12 and abs(row[3] - 1.5) < 1e-12 and row[4] == 3, \
            "NULL 的新列没补上：%s" % (tuple(row),)
    finally:
        conn.close()
    return "同值重跑零改动；数据修订（0.5→0.75）覆盖 + 留痕 2 项 + 明细重建；补空调用不动汇总"


# ---------------------------------------------------------------------------
# C12 样例策略端到端（报告 + 账本 + 复算 + 红线）
# ---------------------------------------------------------------------------
def check_c12(ctx):
    model = {"bps": 0.0, "mode": "prop", "sides": "both", "calibrated": False, "n_samples": 0}
    res = cb.run_backtest(ctx.bars, None, code="600000", ledger=True, db=ctx.db,
                          report_dir=ctx.reports, slippage_model=model)
    assert res.report_path and os.path.isfile(res.report_path), "回测报告没落盘"
    with open(res.report_path, encoding="utf-8") as f:
        rep = json.load(f)
    for k in ("run_id", "metrics", "slippage", "metrics_check", "engine_sha1", "ledger"):
        assert k in rep, "报告缺字段 %s" % k
    assert rep["metrics_check"]["ok"] is True, "报告里的复算结论不是通过"
    rl = rgate.check_paths([res.report_path])
    assert rl["ok"], "回测报告没过红线：%s" % [r["id"] for r in rl["failed"]]
    rp = cb.replay_run(res.run_id, db=ctx.db)
    assert rp["ok"], "端到端跑出来的账本重放失败"
    return "%s；报告 %d 字节、红线 PASS、账本重放六项全过" % (
        res.brief(), os.path.getsize(res.report_path))


# ---------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description="canonical 回测层自检")
    ap.add_argument("--run-dir", default=DEFAULT_RUN_DIR)
    ap.add_argument("--report", default=DEFAULT_REPORT)
    args = ap.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir, ignore_errors=True)
    os.makedirs(run_dir, exist_ok=True)
    ctx = Ctx(run_dir)

    ck = Checker()
    print("canonical 回测层自检（%s）" % cb.CANONICAL_VERSION)
    print("工作目录：%s" % run_dir)
    print(LINE)
    ck.run("C1", "引擎装载与指纹 / WeightStrategy 真继承 Strategy", lambda: check_c1(ctx))
    ck.run("C2", "确定性：同输入两次逐位一致", lambda: check_c2(ctx))
    ck.run("C3", "无未来数据：决策只看 <= T", lambda: check_c3(ctx))
    ck.run("C4", "滑点：零滑点等价 / 非零生效 / 单边口径拒绝", lambda: check_c4(ctx))
    ck.run("C5", "独立复算：正常 PASS，篡改必 FAIL", lambda: check_c5(ctx))
    ck.run("C6", "审计账本：回测动作入账且幂等", lambda: check_c6(ctx))
    ck.run("C7", "只用账本重放：正常六项全过，伪造快照必 FAIL", lambda: check_c7(ctx))
    ck.run("C8", "holdout 隔离：越界零取数，显式声明才放行", lambda: check_c8(ctx))
    ck.run("C9", "红线门禁：干净 PASS，构造违规拦截且不落盘", lambda: check_c9(ctx))
    ck.run("C10", "backtest_core 退役标记 + 全仓调用点清零", lambda: check_c10(ctx))
    ck.run("C11", "数据修订：同值幂等 / 异值覆盖+留痕（汇总冻结已修）", lambda: check_c11(ctx))
    ck.run("C12", "样例策略端到端：报告+账本+复算+红线", lambda: check_c12(ctx))

    print(LINE)
    for code, name, flag, msg in ck.rows:
        print("[%s] %s %s" % (flag, code, name))
        print("      %s" % msg)
    print(LINE)
    passed = sum(1 for r in ck.rows if r[2] == "PASS")
    print("合计：PASS %d / FAIL %d / SKIP %d" % (
        passed, ck.fail, sum(1 for r in ck.rows if r[2] == "SKIP")))

    lines = ["canonical 回测层自检报告（%s）" % cb.CANONICAL_VERSION,
             "引擎：%s · sha1 %s" % (cb.CANONICAL_ENGINE, cb.engine_sha1()),
             "生成时间：%s" % dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), LINE]
    for code, name, flag, msg in ck.rows:
        lines.append("[%s] %s %s" % (flag, code, name))
        lines.append("      %s" % msg)
    lines.append(LINE)
    lines.append("合计：PASS %d / FAIL %d / SKIP %d" % (
        passed, ck.fail, sum(1 for r in ck.rows if r[2] == "SKIP")))
    report = os.path.abspath(args.report)
    os.makedirs(os.path.dirname(report), exist_ok=True)
    with open(report, "wb") as f:
        f.write(("\n".join(lines) + "\n").encode("utf-8"))
    print("报告：%s" % report)
    return 0 if ck.fail == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
