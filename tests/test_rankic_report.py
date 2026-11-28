# -*- coding: utf-8 -*-
"""rankic_report 纯数学测试（2026-11-17）。

NW t 是主判据的显著性口径，这里钉住三件事：
  1. lag=0 退化与 ic_metrics 朴素 t 完全一致（同一份方差口径，n-1）；
  2. 正自相关（MA(4)）序列上 NW |t| < 朴素 |t|——重叠持有期修正方向不许反；
  3. 样本不足返回 None，不许硬算出一个数冒充证据。
另跑一遍脚本自带 --selfcheck（S1~S5），保证两套断言不漂移。
"""
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import rankic_report as rr            # noqa: E402
import ic_metrics as icm              # noqa: E402


def test_nw_lag0_equals_naive_t():
    xs = [0.02, -0.01, 0.03, 0.01, -0.02, 0.04, 0.0, 0.02, 0.01, -0.01]
    naive = icm.icir_stats(xs)["t"]
    nw0 = rr.newey_west_t(xs, 0)
    assert naive is not None and nw0 is not None
    assert abs(naive - nw0) < 1e-3


def test_nw_shrinks_t_on_positive_autocorr():
    rng = random.Random(7)
    eps = [rng.uniform(-1.0, 1.0) for _ in range(80)]
    ma = [0.01 + sum(eps[i - k] for k in range(5)) / 5.0 for i in range(4, 80)]
    t_naive = icm.icir_stats(ma)["t"]
    t_nw = rr.newey_west_t(ma, 4)
    assert t_naive is not None and t_nw is not None
    assert abs(t_nw) < abs(t_naive)


def test_nw_insufficient_sample_returns_none():
    assert rr.newey_west_t([0.01, 0.02], 4) is None
    assert rr.newey_west_t([0.01] * 6, 5) is None
    assert rr.newey_west_t([None] * 10, 4) is None


def test_nw_none_values_filtered():
    xs = [0.02, None, -0.01, 0.03, None, 0.01, -0.02, 0.04, 0.0, 0.02]
    clean = [x for x in xs if x is not None]
    assert rr.newey_west_t(xs, 0) == rr.newey_west_t(clean, 0)


def test_script_selfcheck_passes():
    assert rr._selfcheck() == 0


def test_live_only_excludes_backfill_rows():
    import sqlite3
    conn = sqlite3.connect(":memory:")
    conn.execute(
        "CREATE TABLE shadow_quote (trade_date TEXT, code TEXT, name TEXT, "
        "open REAL, high REAL, low REAL, close REAL, volume REAL, amount REAL, "
        "shadow_id TEXT, source TEXT, created_at TEXT, "
        "UNIQUE (trade_date, code))")
    rows = [("2026-11-05", "600000", "甲", 10, 11, 9, 10.5, 100, 1000, "sf-1", "sina:http-daily", ""),
            ("2026-11-06", "600000", "甲", 10.5, 11, 10, 10.8, 100, 1000, "sf-2", "sina:http-daily", ""),
            ("2026-08-12", "600000", "甲", 9, 10, 8, 9.5, 100, 900, "backfill-x", "backfill:sina", ""),
            ("2026-08-12", "000001", "乙", 20, 21, 19, 20.5, 200, 4000, "backfill-x", "backfill:sina", "")]
    conn.executemany("INSERT INTO shadow_quote VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    bars_all, comp_all = rr._load_shadow_bars(conn, live_only=False)
    bars_live, comp_live = rr._load_shadow_bars(conn, live_only=True)
    assert comp_all == {"live_rows": 2, "backfill_rows": 2}
    assert comp_live == {"live_rows": 2, "backfill_rows": 0}
    assert set(bars_all) == {"600000", "000001"}
    assert set(bars_live) == {"600000"}
    assert [b.date for b in bars_live["600000"]] == ["2026-11-05", "2026-11-06"]
    conn.close()