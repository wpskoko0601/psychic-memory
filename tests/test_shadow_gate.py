# -*- coding: utf-8 -*-
"""影子切换门槛（2026-11-13）：当日与历史日必须走同一份判定式。

对着的真实缺陷
--------------
`scripts/shadow_gate.py` 的 GATES 把第 8 条规则声明为
    「pool_intent_count 稳定：4250~4400 **且日缩水<10%**」
当日判定走 `all(checks[k] for GATES[:8])`，两条都查；
而连续天数循环里的**历史日**是另写的一段内联表达式，只查了 4250~4400，
**漏了「日缩水<10%」**。同一条预注册规则两处实现不一致 ⇒ 历史日判得比当日松
⇒ 连续全过天数被高估 ⇒ switchReady（9/9 且连续 5 天）可能提前触发。

为什么这个漏判能真的发生：区间 4250~4400 内部最大缩水只有 3.4%，
所以「区间内 + 缩水>10%」要求**前一日在区间外**（例如 5000 → 4344 = 13.1%）。
旧代码在这种日子会判历史日通过，新代码必须判不通过。

生产实测（只读，重构前后逐字对拍）：11-10 / 11-11 / 11-12 三天的
ok / passed / failed / passStreak / allPassStreak 全部未变 —— 因为现存数据里
没有哪天落在「区间内但缩水>10%」，本次修的是**潜在**高估，不是翻既有结论。

第二个同类缺陷：连续天数遍历的是 `SELECT DISTINCT trade_date FROM shadow_run`，
只含**跑过**的日子。预注册 §3.3 写的是「连续 5 个**交易日**」，漏跑的交易日被静默
跳过 ⇒ 隔着几周也能凑满 5 天 ⇒ switchReady 提前触发。改成按 trade_calendar 逐个
交易日倒推，漏跑一天即断；日历取不到时只认当日（fail-closed，不猜节假日）。
"""
import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

import shadow_gate as sg                                          # noqa: E402
import shadow_pool as sp                                          # noqa: E402
from quant.data import trade_calendar as tcal                     # noqa: E402

GOOD = dict(pool_intent_count=4344, codes_ok=4344, quote_fresh_ratio=1.0,
            elapsed_s=600.0, adj_elapsed_s=60.0, adj_cov_ratio=1.0,
            adj_fresh_ratio=1.0)

# 与生产 trade_calendar 逐行核对过的 2026-11 上旬窗口（只读实测）。
# 显式列表，不用「自然日+1」或星期推算 —— 红线：交易日一律查表。
OPEN_DAYS = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06",
             "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"]
CLOSED_DAYS = ["2026-11-01", "2026-11-07", "2026-11-08", "2026-11-14"]


def _mk_calendar(c):
    tcal.init_schema(c)
    c.executemany(
        "INSERT OR REPLACE INTO trade_calendar"
        "(exchange,cal_date,is_open,source,synced_at) VALUES(?,?,?,?,?)",
        [(tcal.DEFAULT_EXCHANGE, d, 1 if d in OPEN_DAYS else 0, "sandbox-test",
          "2026-11-13T00:00:00+08:00") for d in OPEN_DAYS + CLOSED_DAYS])
    c.commit()


@pytest.fixture()
def conn(tmp_path, monkeypatch):
    c = sqlite3.connect(str(tmp_path / "shadow.db"))
    c.row_factory = sqlite3.Row
    sp.ensure_schema(c)
    _mk_calendar(c)
    # 健康闸与本测试无关：给足 6 天绿，避免它干扰连续天数的观察
    monkeypatch.setattr(sg, "_health_days", lambda _c, _d, limit=10: [
        {"date": "2026-11-%02d" % i, "ok": True, "runId": "r%d" % i,
         "poolIntentCount": 277, "reasons": []} for i in range(1, 7)])
    yield c
    c.close()


def _add(c, day, sid=None, **kw):
    row = dict(GOOD)
    row.update(kw)
    c.execute(
        "INSERT INTO shadow_run (shadow_id, trade_date, created_at, decision_mode, "
        "is_shadow, is_decision, pool_intent_count, codes_ok, codes_fail, elapsed_s, "
        "quote_fresh_ratio, adj_cov_ratio, adj_fresh_ratio, adj_elapsed_s, quote_rows, "
        "cache_bytes, status, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (sid or ("sf-" + day), day, day + "T16:00:00", sp.DECISION_MODE, 1, 0,
         row["pool_intent_count"], row["codes_ok"],
         row["pool_intent_count"] - row["codes_ok"], row["elapsed_s"],
         row["quote_fresh_ratio"], row["adj_cov_ratio"], row["adj_fresh_ratio"],
         row["adj_elapsed_s"], row["codes_ok"], 0, "ok", ""))
    c.commit()
    return row


# ------------------------------------------------------- 核心回归：口径一致

def test_历史日区间内但缩水超一成必须断连(conn):
    """旧代码只查区间 ⇒ 这天会被算进连续天数；新代码必须断在这里。"""
    _add(conn, "2026-11-09", pool_intent_count=5000, codes_ok=5000)   # 前一日在区间外
    _add(conn, "2026-11-10", pool_intent_count=4344, codes_ok=4344)   # 缩水 13.12%
    _add(conn, "2026-11-11", pool_intent_count=4347, codes_ok=4347)
    r = sg.evaluate(conn, "2026-11-11")
    assert r["poolIntentCount"] == 4347
    assert r["passed"] == 9                       # 当日自己全过
    assert r["passStreak"] == 1                   # 只算当日，11-10 必须断
    assert r["switchReady"] is False


def test_同一run当日与历史日判定逐条一致(conn):
    """同一条记录，无论当成「当日」还是「历史日」，8 条结论必须一样。"""
    _add(conn, "2026-11-09", pool_intent_count=5000, codes_ok=5000)
    row = _add(conn, "2026-11-10", pool_intent_count=4344, codes_ok=4344)
    run = sp.latest_shadow(conn, "2026-11-10")
    as_today = sg._gate_checks(run, 5000)
    as_history = sg._gate_checks(run, sg._prev_intent(conn, "2026-11-10"))
    assert as_today == as_history
    assert as_today["pool_intent"] is False       # 缩水 13.12% > 10%
    assert row["pool_intent_count"] == 4344


def test_缩水恰好一成不算通过(conn):
    """规则写的是 <10%，边界值 10% 必须判不通过（区间本身要成立）。"""
    run = dict(GOOD, pool_intent_count=4320, codes_ok=4320)
    assert sg._gate_checks(run, 4800)["pool_intent"] is False   # 恰好 10%
    assert sg._gate_checks(run, 4799)["pool_intent"] is True    # 9.98%


def test_无前一日只查区间(conn):
    _add(conn, "2026-11-10")
    r = sg.evaluate(conn, "2026-11-10")
    assert r["shrinkRatio"] is None
    assert r["prevShadowDate"] is None
    assert r["passed"] == 9


def test_区间外仍判不通过(conn):
    """生产 11-11 实况：4200 落在 4250~4400 之外。"""
    _add(conn, "2026-11-10", pool_intent_count=4346, codes_ok=4346)
    _add(conn, "2026-11-11", pool_intent_count=4200, codes_ok=4189)
    r = sg.evaluate(conn, "2026-11-11")
    assert "pool_intent" in r["failed"]
    assert r["passStreak"] == 0
    assert r["switchReady"] is False


def test_规则声明与实现一致(conn):
    """GATES 文本写了「日缩水<10%」，实现就必须真的查它。"""
    rule = dict((k, rule) for k, _, rule in sg.GATES)["pool_intent"]
    assert "日缩水<10%" in rule
    run = dict(GOOD, pool_intent_count=4344, codes_ok=4344)
    assert sg._gate_checks(run, 5000)["pool_intent"] is False


# ------------------------------------------------------- 其余门槛边界

# 逐条断言**单个门槛**，不能断言 all(...)：coverage>=98% 与 fail_rate<1% 互相
# 约束（fail_rate = 1 − coverage ⇒ 真正绑定的是 coverage>99%），把 codes_ok 压到
# 98% 边界时 fail_rate 必然同时红，all(...) 分不清是哪条门槛在起作用。
# 边界算术（intent=4344）：coverage 需 codes_ok>=4257.12 ⇒ 4258 过 / 4257 不过；
# fail_rate 需失败数<43.44 ⇒ codes_ok>=4301 过 / 4300 不过。
@pytest.mark.parametrize("kw,key,expect", [
    ({"codes_ok": 4258}, "coverage", True),       # 4258/4344 = 98.02%
    ({"codes_ok": 4257}, "coverage", False),      # 97.997%
    ({"codes_ok": 4301}, "fail_rate", True),      # 43/4344 = 0.9899%
    ({"codes_ok": 4300}, "fail_rate", False),     # 44/4344 = 1.0129%
    ({"quote_fresh_ratio": 0.98}, "quote_fresh", True),
    ({"quote_fresh_ratio": 0.979}, "quote_fresh", False),
    ({"elapsed_s": 1799.0}, "quote_minutes", True),
    ({"elapsed_s": 1800.0}, "quote_minutes", False),   # <30min，等于不算过
    ({"adj_cov_ratio": 0.99}, "adj_coverage", True),
    ({"adj_cov_ratio": 0.989}, "adj_coverage", False),
    ({"adj_fresh_ratio": 0.95}, "adj_fresh", True),
    ({"adj_fresh_ratio": 0.949}, "adj_fresh", False),
    ({"pool_intent_count": 4250, "codes_ok": 4250}, "pool_intent", True),
    ({"pool_intent_count": 4400, "codes_ok": 4400}, "pool_intent", True),
    ({"pool_intent_count": 4249, "codes_ok": 4249}, "pool_intent", False),
    ({"pool_intent_count": 4401, "codes_ok": 4401}, "pool_intent", False),
])
def test_门槛边界(kw, key, expect):
    run = dict(GOOD)
    run.update(kw)
    assert sg._gate_checks(run, None)[key] is expect


def test_总耗时含复权(conn):
    run = dict(GOOD, elapsed_s=1700.0, adj_elapsed_s=5600.0)   # 合计 7300s > 7200s
    assert sg._gate_checks(run, None)["total_minutes"] is False
    run2 = dict(GOOD, elapsed_s=1700.0, adj_elapsed_s=5400.0)  # 合计 7100s
    assert sg._gate_checks(run2, None)["total_minutes"] is True


def test_空池不冒充通过(conn):
    run = dict(GOOD, pool_intent_count=0, codes_ok=0)
    checks = sg._gate_checks(run, None)
    assert checks["coverage"] is False
    assert checks["fail_rate"] is False
    assert checks["pool_intent"] is False


# ------------------------------------------------------- 切换判定

def test_连续五天全过才给切换(conn):
    days = ["2026-11-%02d" % d for d in (4, 5, 6, 9, 10)]
    for d in days:
        _add(conn, d)
    r = sg.evaluate(conn, days[-1])
    assert r["passed"] == 9
    assert r["passStreak"] == 5
    assert r["healthStreak"] == 6
    assert r["allPassStreak"] == 5
    assert r["needMoreDays"] == 0
    assert r["switchReady"] is True


def test_健康闸拖后腿时不给切换(conn, monkeypatch):
    for d in ("2026-11-04", "2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10"):
        _add(conn, d)
    # _streak 从尾部往前数、遇红即断 ⇒ 红在前绿在后才是「连续 1 天」
    monkeypatch.setattr(sg, "_health_days", lambda _c, _d, limit=10: [
        {"date": "x", "ok": False}, {"date": "y", "ok": True}])
    r = sg.evaluate(conn, "2026-11-10")
    assert r["passStreak"] == 5
    assert r["healthStreak"] == 1
    assert r["allPassStreak"] == 1
    assert r["switchReady"] is False


def test_当日无影子run如实报错(conn):
    r = sg.evaluate(conn, "2026-11-10")
    assert r["ok"] is False
    assert "没有影子 run" in r["error"]


def test_中间漏跑一个交易日就断连(conn):
    """预注册写的是「连续 5 个**交易日**」。11-09 是交易日却没跑影子 ⇒ 必须断。

    旧实现遍历 `SELECT DISTINCT trade_date FROM shadow_run`，11-09 根本不在列表里，
    于是 11-06 与 11-10 被当成相邻 ⇒ passStreak=2。隔着几周也能凑满 5 天。
    """
    _add(conn, "2026-11-06")
    _add(conn, "2026-11-10")      # 11-09 缺
    r = sg.evaluate(conn, "2026-11-10")
    assert r["passStreak"] == 1


def test_周末不算缺口(conn):
    """11-07/08 是休市日，11-06 → 11-09 必须算相邻交易日。"""
    for d in ("2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10"):
        _add(conn, d)
    r = sg.evaluate(conn, "2026-11-10")
    assert r["passStreak"] == 4


def test_日历缺表时不声称连续(conn):
    """日历取不到 ⇒ 连续性无从证明，宁可比旧行为更严（fail-closed）。"""
    conn.execute("DROP TABLE trade_calendar")
    conn.commit()
    for d in ("2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10"):
        _add(conn, d)
    r = sg.evaluate(conn, "2026-11-10")
    assert r["passStreak"] == 1
    assert r["switchReady"] is False


def test_日历基准只用交易日(conn):
    """_streak_days 必须查表倒推，且不含休市日、不含 day 之后的日子。"""
    assert sg._streak_days(conn, "2026-11-10")[:5] == [
        "2026-11-10", "2026-11-09", "2026-11-06", "2026-11-05", "2026-11-04"]
    assert "2026-11-07" not in sg._streak_days(conn, "2026-11-10")
    assert "2026-11-11" not in sg._streak_days(conn, "2026-11-10")