# -*- coding: utf-8 -*-
"""momentum_12_1 影子试跑（shadow-factor-0.1.0，2026-10-23 甲方拍板）。

【为什么是「影子」】
13 因子全量筛选里唯一 IC 显著为正的是 momentum_12_1（+0.053，t=3.64）——
但这恰恰**不能**作为进打分集的证据：那是 13 个因子里挑出来的一个（多重比较
/ 选择偏差），而且 2026-10-23 终审已把 holdout 消费掉，再拿它验一遍就是
二遍偷看。所以：

    现在不动 in_score，改影子分（并行算分、只记录、不参与任何决策）；
    design 段做 walk-forward，看滚动样本外 IC 是否稳定为正；
    将来用**尚未消费的未来样本外**复验一次（同向、显著、成本后仍正），
    过了才走 factor_catalog 登记 + 进打分集。

【两个子命令】
    run     落当日影子分：data/shadow/momentum_12_1.jsonl 追加一行
            （同日重跑覆盖该行；值照算，但信号层、回测、模拟盘都不读它）。
    report  design 段（2024-01-01 ~ 2025-12-31，不碰 holdout）walk-forward：
            4 折滚动、逐折样本外 IC 统计 + 成本后分层差，产物
            data/shadow/momentum_12_1_walkforward.json。
            本因子没有要拟合的参数（方向冻结 higher_is_better），
            walk-forward 在这里检验的是「逐段样本外 IC 是否同向稳定」，
            不是参数寻优。

【纪律】
只读库与在线行情；不落库、不改配置、不动 factor_lib 注册表、不改 in_score。
池=signal_quote 当前成分（含幸存者偏差，结论只作相对证据）。
"""
import json
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "core"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

SHADOW_DIR = os.path.join(ROOT, "data", "shadow")
LEDGER_PATH = os.path.join(SHADOW_DIR, "momentum_12_1.jsonl")
REPORT_PATH = os.path.join(SHADOW_DIR, "momentum_12_1_walkforward.json")

VERSION = "shadow-factor-0.1.0"
FACTOR_NAME = "momentum_12_1"
DESIGN_START, DESIGN_END = "2024-01-01", "2025-12-31"   # design 纪律：不许越 2025-12-31
HORIZON = 5
MIN_NAMES = 30
FETCH_START = "2023-06-01"      # 预留 253 根 warmup

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import sqlite3                                      # noqa: E402
import factor_lib as fl                             # noqa: E402
from quant.signals import factor_lib_ext as fx      # noqa: E402
import ic_metrics as icm                            # noqa: E402
import backtest_core as bt                          # noqa: E402


def _pool(conn):
    day = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date=?", (day,))]
    return day, codes


def _spec():
    for s in fx.EXTERNAL_FACTORS:
        if s.name == FACTOR_NAME:
            return s
    raise RuntimeError("factor_lib_ext 里没有 %s" % FACTOR_NAME)


def _trading_days(conn, start, end):
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date BETWEEN ? AND ? "
        "ORDER BY cal_date", (start, end)).fetchall()
    return [r[0] for r in rows]


def cmd_run(date=None) -> int:
    """落当日（或指定日）影子分。只用 ≤T 日数据。"""
    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    try:
        if not date:
            date = conn.execute(
                "SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
        _, codes = _pool(conn)
    finally:
        conn.close()
    spec = _spec()
    bars, _src, failures = bt.fetch_history_bars(
        codes, _warmup_start(date), date, lambda c: c, [])
    values = {}
    for code, lst in bars.items():
        window = [b for b in lst if b.date <= date]      # as-of 截断（含 T）
        if len(window) < spec.min_bars:
            continue
        try:
            v = fl.compute_one(spec, window, dict(spec.params))
        except Exception:                                # noqa: BLE001
            v = None
        if v is not None:
            values[code] = round(float(v), 6)
    n_pool = len(bars) + len(failures)
    rec = {
        "version": VERSION, "factor": FACTOR_NAME, "date": date,
        "computed_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "n_pool": n_pool, "n_valid": len(values), "n_fail": len(failures),
        "note": "影子分：只记录不参与决策（进打分集须未来样本外复验后另立卡）",
        "values": values,
    }
    os.makedirs(SHADOW_DIR, exist_ok=True)
    lines = []
    if os.path.exists(LEDGER_PATH):
        with open(LEDGER_PATH, "rb") as f:
            for ln in f.read().decode("utf-8").splitlines():
                if not ln.strip():
                    continue
                try:
                    old = json.loads(ln)
                except Exception:                        # noqa: BLE001
                    continue
                if old.get("date") == date:
                    continue                              # 同日重跑覆盖
                lines.append(ln)
    lines.append(json.dumps(rec, ensure_ascii=False))
    with open(LEDGER_PATH, "wb") as f:
        f.write(("\n".join(lines) + "\n").encode("utf-8"))
    print("影子分已落 %s：date=%s 有效 %d/%d（池 %d）"
          % (os.path.relpath(LEDGER_PATH, ROOT), date, len(values), n_pool, n_pool))
    return 0


def _warmup_start(day):
    import datetime
    return (datetime.date.fromisoformat(str(day))
            - datetime.timedelta(days=600)).isoformat()


def cmd_report() -> int:
    """design 段 walk-forward：4 折滚动、逐折样本外 IC + 成本后分层差。"""
    import datetime
    assert DESIGN_END <= "2025-12-31", "影子报告只许在 design 段，不许碰 holdout"
    cost = float(signal_env.cget_float(signal_env.load_cfg(), "信号.回测双边费率", 0.0016))
    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    try:
        _, codes = _pool(conn)
        days = _trading_days(conn, DESIGN_START, DESIGN_END)
    finally:
        conn.close()
    spec = _spec()
    print("池 %d 只；design %s ~ %s 共 %d 个信号日；标签 T+1开盘→T+%d收盘；双边成本 %g"
          % (len(codes), DESIGN_START, DESIGN_END, len(days), HORIZON, cost))
    t0 = time.time()
    bars, _src, failures = bt.fetch_history_bars(
        codes, FETCH_START, DESIGN_END, lambda c: c, [])
    print("取到 %d 只，失败 %d（%.0fs）" % (len(bars), len(failures), time.time() - t0))

    # 逐日横截面（factor 值含 T 及以前；标签用 T 之后）
    per_day = []
    for day in days:
        fmap, ymap = {}, {}
        for code, lst in bars.items():
            if not lst:
                continue
            future = [b for b in lst if b.date > day]
            if len(future) < HORIZON or not future[0].open:
                continue
            entry, settle = future[0], future[HORIZON - 1]
            if not entry.open or not settle.close:
                continue
            ymap[code] = settle.close / entry.open - 1.0
            window = [b for b in lst if b.date <= day]
            if len(window) < spec.min_bars:
                continue
            try:
                v = fl.compute_one(spec, window, dict(spec.params))
            except Exception:                            # noqa: BLE001
                v = None
            if v is not None:
                fmap[code] = v
        if len(ymap) >= MIN_NAMES and len(fmap) >= MIN_NAMES:
            per_day.append((day, fmap, ymap))
    print("横截面 %d 天（%.0fs）" % (len(per_day), time.time() - t0))
    if len(per_day) < 40:
        print("有效天数不足 40，报告不可信，退出")
        return 1

    from quant.grid import walk_forward_splits
    day_index = {d: i for i, (d, _f, _y) in enumerate(per_day)}
    splits = walk_forward_splits([d for d, _f, _y in per_day], n_folds=4, min_train=30)

    def _stats(sel):
        ics, sps = [], []
        for i in sel:
            _d, fmap, ymap = per_day[i]
            ics.append(icm.rank_ic(fmap, ymap))
            sps.append(icm.quantile_spread(fmap, ymap))
        st = icm.icir_stats(ics)
        sp = [s for s in sps if s is not None]
        if len(sp) >= 5:
            mean = sum(sp) / len(sp)
            var = sum((x - mean) ** 2 for x in sp) / (len(sp) - 1)
            t = mean / var ** 0.5 * len(sp) ** 0.5 if var > 0 else None
            st["net_spread_mean"] = round(mean - cost, 6)
            st["net_spread_t"] = (round(t, 4) if t is not None else None)
        else:
            st["net_spread_mean"] = None
        return st

    folds = []
    for k, (train_days, test_days) in enumerate(splits, 1):
        test_idx = [day_index[d] for d in test_days if d in day_index]
        st = _stats(test_idx)
        folds.append({
            "fold": k,
            "train": [train_days[0], train_days[-1]],
            "test": [test_days[0], test_days[-1]],
            "n_test_days": len(test_idx),
            "ic_mean": st["ic_mean"], "icir": st["icir"], "t": st["t"],
            "positive_ratio": st["positive_ratio"],
            "net_spread_mean": st["net_spread_mean"],
        })
        print("折%d  %s~%s  IC %s  ICIR %s  t %s  正比率 %s  净分层差 %s"
              % (k, test_days[0], test_days[-1], st["ic_mean"], st["icir"],
                 st["t"], st["positive_ratio"], st["net_spread_mean"]))

    overall = _stats(range(len(per_day)))
    pos_folds = sum(1 for f in folds
                    if f["ic_mean"] is not None and f["ic_mean"] > 0)
    verdict = {
        "folds_all_positive": pos_folds == len(folds),
        "folds_positive": "%d/%d" % (pos_folds, len(folds)),
        "overall": {k: overall[k] for k in
                    ("n", "ic_mean", "ic_std", "icir", "t", "positive_ratio",
                     "net_spread_mean")},
    }
    out = {
        "version": VERSION, "factor": FACTOR_NAME,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "design_window": [DESIGN_START, DESIGN_END],
        "horizon": HORIZON, "round_trip_cost": cost,
        "survivorship_note": "池=signal_quote 当前成分快照，含幸存者偏差，只作相对证据",
        "multiplicity_note": "本因子是 13 个候选里挑出的显著者（多重比较），"
                             "这里的 t 只作参考；进打分集须未来样本外复验 + 因子目录登记",
        "definition": spec.describe,
        "direction": "higher_is_better（冻结，无参数拟合；walk-forward 检验逐段样本外同向稳定性）",
        "folds": folds,
        "verdict": verdict,
        "gate_note": "进打分集判据（拍板口径）：①折折 IC 同向为正 ②全段 t 经 Bonferroni "
                     "校正仍显著 ③成本后分层差为正 ④未来样本外（未消费）复验同向",
    }
    os.makedirs(SHADOW_DIR, exist_ok=True)
    with open(REPORT_PATH, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("折同向：%s；全段 IC %s / t %s / 净分层差 %s"
          % (verdict["folds_positive"], overall["ic_mean"], overall["t"],
             overall["net_spread_mean"]))
    print("→ " + os.path.relpath(REPORT_PATH, ROOT))
    return 0


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    cmd = argv[0] if argv else "report"
    if cmd == "run":
        date = None
        if len(argv) >= 3 and argv[1] == "--date":
            date = argv[2]
        return cmd_run(date)
    if cmd == "report":
        return cmd_report()
    print("用法：run [--date YYYY-MM-DD] / report")
    return 1


if __name__ == "__main__":
    sys.exit(main())
