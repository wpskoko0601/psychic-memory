# -*- coding: utf-8 -*-
"""选股域覆盖率观测项（2026-11-13）：只让残池可见，绝不改判据口径。

对着的真实盲区
--------------
判据①~⑤的分母是**意图池**，而意图池源自 daily 池（当天真取到行情的票）——
池子定义本身就把「没取到的票」排除在分母外，残池再大也判绿。
2026-11-13 只读实测：权威池 277 / 研究样本 4721 = 5.9%，日更照样全绿。

所以这里守的不是「覆盖率应该多高」，而是三条 invariant：
  · 覆盖率再低也只进 `warnings`，**不进 `reasons`、不改 `ok`**（可见性补丁，不是新判据）；
  · 只数一律读 `pool_registry`，不自己数一遍（池注册表铁律 1）；
  · 注册表读不了 / 缺实测只数时降级成 `unknown`，不抛异常、不误杀。

名称表新鲜度（判据④）在这里被固定成「新鲜」：本文件只测覆盖率，
不该让生产 stock_names.json 的时间戳决定这些用例的红绿。
"""
import sqlite3

import pytest

import signal_env
import signal_health
import signal_store as store
import quote_source as qs
from quant.data import pool_registry as pools

DAY = "2026-11-13"
SMALL = {"信号": {"健康检查": {"意图池下限": 1}}}
KEY_WARN = signal_health.KEY_COVERAGE_WARN

# 夹具用的池只数，取 2026-11-13 生产实测：残池 277/4721 = 5.9%，正是本观测项要暴露的缺口。
# display 真值是 4936 —— 旧写法 4935 出自 pool_registry 漏数首行的计数器（已修，见
# test_pool_registry_doc）。这三个数只当夹具种子，比率断言不依赖 display 的具体值。
AUTH_REAL, RESEARCH_REAL, DISPLAY_REAL = 277, 4721, 4936


@pytest.fixture()
def conn(tmp_path, monkeypatch):
    signal_env.ensure_paths()
    monkeypatch.setattr(signal_health.nametable, "status",
                        lambda **kw: {"ok": True, "asOf": DAY, "ageDays": 0,
                                      "count": 5577, "legacy": False, "note": ""})
    c = store.connect(str(tmp_path / "quant_data.db"))
    store.init_schema(c)
    try:
        yield c
    finally:
        c.close()


def _row(code, tradable=1, close=10.0):
    return {"code": code, "name": code, "close": close, "pct_chg": 0.0,
            "factors_json": "{}", "score": 0.5, "rank": 1,
            "signal_type": "LONG_CANDIDATE", "tradable": tradable,
            "untradable_code": None if tradable else "NO_DATA",
            "untradable_reason": "" if tradable else "无当日行情",
            "reason": "测试", "signal_version": "test-1", "data_version_tag": "test",
            "created_at": DAY + "T15:35:00"}


def _green_day(conn, n=10, run_id="cov-green"):
    """造一个判据①~④全过的绿日：n 只全可交易 + 当日行情齐。"""
    codes = ["%06d" % (600000 + i) for i in range(n)]
    rows = [_row(c) for c in codes]
    for r in rows:
        r["run_id"], r["trade_date"] = run_id, DAY
    meta = {"run_id": run_id, "trade_date": DAY, "created_at": DAY + "T15:35:00",
            "signal_version": "test-1", "data_version_tag": "test",
            "data_source": "local-cache", "is_realtime": 1,
            "universe_size": n, "row_count": n, "pool_intent_count": n,
            "fingerprint": run_id, "config_fingerprint": "cfg",
            "as_of_policy": "test", "note": ""}
    store.save_run(conn, meta, rows, [])
    bars = {c: [qs.fl.Bar(DAY, 10, 10, 10, 10, 1000, 10000, c)] for c in codes}
    store.save_quotes(conn, DAY, qs.QuoteSet(DAY, bars, codes, "test", True, "test",
                                             DAY + "T15:35:00"))
    return codes


def _red_day(conn):
    """空壳 run：close 全空、tradable 全 0（2026-11-04 06:52 实况）。"""
    rows = [_row("600000", tradable=0, close=None),
            _row("600519", tradable=0, close=None)]
    for r in rows:
        r["run_id"], r["trade_date"] = "cov-shell", DAY
    meta = {"run_id": "cov-shell", "trade_date": DAY, "created_at": DAY + "T06:52:23",
            "signal_version": "test-1", "data_version_tag": "test",
            "data_source": "local-cache", "is_realtime": 1,
            "universe_size": 2, "row_count": 2, "pool_intent_count": 2,
            "fingerprint": "cov-shell", "config_fingerprint": "cfg",
            "as_of_policy": "test", "note": ""}
    store.save_run(conn, meta, rows, [])


def _registry(conn, authority=AUTH_REAL, research=RESEARCH_REAL,
              display=DISPLAY_REAL, size_known=1, as_of=DAY):
    """按注册表自己的 SCHEMA 建表并写实测只数（不自己造表结构）。"""
    pools.ensure_schema(conn)
    for pid, size in ((pools.POOL_AUTHORITY, authority),
                      (pools.POOL_RESEARCH, research),
                      (pools.POOL_DISPLAY, display)):
        if size is None:
            continue
        conn.execute(
            "INSERT OR REPLACE INTO pool_registry"
            "(pool_id, role, title, size, size_known, as_of, updated_at) "
            "VALUES(?,?,?,?,?,?,?)",
            (pid, pid, pid, size, size_known, as_of, DAY + "T15:40:00"))
    conn.commit()


def _cfg(warn=None, floor=1):
    """按点号路径造配置：cget 走 quant.core.config.get 逐层取值，
    叶子键必须是「选股域覆盖率下限」，塞整条路径进去会静默退回默认值。
    """
    assert KEY_WARN.startswith("信号.健康检查.")
    health = {"意图池下限": floor}
    if warn is not None:
        health[KEY_WARN.rsplit(".", 1)[-1]] = warn
    return {"信号": {"健康检查": health}}


def _cov(res):
    assert res["coverage"] is not None, "evaluate 必须始终带 coverage 字段"
    return res["coverage"]


# ---------------------------------------------------------------------------
# ① 核心 invariant：低覆盖率只告警，不判红
# ---------------------------------------------------------------------------
def test_残池5_9百分比只告警不判红(conn):
    _green_day(conn)
    _registry(conn)
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)

    cov = _cov(res)
    assert cov["level"] == "warn"
    assert cov["authority"] == AUTH_REAL and cov["research"] == RESEARCH_REAL
    assert cov["ratio"] == pytest.approx(AUTH_REAL / RESEARCH_REAL, abs=1e-6)
    assert "选股域覆盖率" in cov["note"]

    # 关键：绿日仍然绿，告警只出现在 warnings
    assert res["ok"] is True
    assert res["reasons"] == []
    assert cov["note"] in res["warnings"]
    assert not any("覆盖率" in x for x in res["reasons"])


def test_覆盖率达标不产生告警(conn):
    _green_day(conn)
    _registry(conn, authority=4200, research=RESEARCH_REAL)   # 89.0% > 80%
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)

    cov = _cov(res)
    assert cov["level"] == "ok" and cov["note"] == ""
    assert res["ok"] is True
    assert not any("覆盖率" in x for x in res["warnings"])


@pytest.mark.parametrize("red", [False, True], ids=["绿日", "红日"])
def test_告警线怎么调都不改ok与reasons(conn, red):
    """把告警线从 0 拉到 0.99：level 必须翻转，ok / reasons 必须逐字不变。

    这是「观测项不是判据」的机器可证形式 —— 谁把 coverage 接进 reasons，这条就红。
    """
    _red_day(conn) if red else _green_day(conn)
    _registry(conn)

    loose = signal_health.evaluate(conn, DAY, cfg=_cfg(warn=0.0))
    strict = signal_health.evaluate(conn, DAY, cfg=_cfg(warn=0.99))

    assert _cov(loose)["level"] == "ok"
    assert _cov(strict)["level"] == "warn"
    assert loose["ok"] == strict["ok"]
    assert loose["reasons"] == strict["reasons"]
    assert loose["ok"] is (not red)


def test_红日的判红原因里不含覆盖率(conn):
    """已经判红的日子，覆盖率也不能混进 reasons 冒充判据。"""
    _red_day(conn)
    _registry(conn)
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert res["ok"] is False
    assert _cov(res)["level"] == "warn"
    assert not any("覆盖率" in x for x in res["reasons"])
    assert any("决策 run" in x for x in res["reasons"])


# ---------------------------------------------------------------------------
# ② 只数来源：读注册表，不自己数（铁律 1）
# ---------------------------------------------------------------------------
def test_只数取自注册表而非当日行情行数(conn):
    codes = _green_day(conn, n=10)
    _registry(conn, as_of="2026-11-12")
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)

    cov = _cov(res)
    # 当日只有 10 行行情，注册表说 277/4721 —— 必须报注册表的数
    assert len(codes) == 10
    assert cov["authority"] == AUTH_REAL and cov["research"] == RESEARCH_REAL
    assert cov["display"] == DISPLAY_REAL
    # 分母是研究样本，不是 display（display 不是决策输入）
    assert cov["ratio"] == pytest.approx(AUTH_REAL / RESEARCH_REAL, abs=1e-6)
    assert cov["ratio"] != pytest.approx(AUTH_REAL / DISPLAY_REAL, abs=1e-6)
    # as_of 原样透出：注册表可能是上一日刷的，不能冒充今天的实测
    assert cov["asOf"] == "2026-11-12"


def test_告警线走配置键(conn):
    _green_day(conn)
    _registry(conn)
    loose = signal_health.evaluate(conn, DAY, cfg=_cfg(warn=0.05))
    assert _cov(loose)["level"] == "ok"          # 5.87% >= 5%
    assert _cov(loose)["warnBelow"] == pytest.approx(0.05)

    default = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert _cov(default)["warnBelow"] == pytest.approx(signal_health.DEFAULT_COVERAGE_WARN)


# ---------------------------------------------------------------------------
# ③ 降级：注册表不可用时判不了，但不抛异常、不误杀
# ---------------------------------------------------------------------------
def test_注册表缺表时降级unknown且不抛异常(conn):
    _green_day(conn)                      # 故意不建 pool_registry
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)

    cov = _cov(res)
    assert cov["level"] == "unknown"
    assert cov["ratio"] is None and cov["authority"] is None
    assert "读不了" in cov["note"]
    assert cov["note"] in res["warnings"]
    assert res["ok"] is True and res["reasons"] == []


def test_注册表缺实测只数时降级unknown(conn):
    _green_day(conn)
    _registry(conn, size_known=0)         # 表在，但只数没实测过
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)

    cov = _cov(res)
    assert cov["level"] == "unknown" and cov["ratio"] is None
    assert "缺 authority/research 实测只数" in cov["note"]
    assert res["ok"] is True


def test_只有权威池没有研究样本时降级(conn):
    _green_day(conn)
    _registry(conn, research=None)
    cov = _cov(signal_health.evaluate(conn, DAY, cfg=SMALL))
    assert cov["level"] == "unknown" and cov["research"] is None
    assert cov["authority"] == AUTH_REAL


def test_裸sqlite连接同样能算覆盖率(conn):
    """freshness_gate 用裸连接（tuple 行）：覆盖率不能因连接类型退化。"""
    _green_day(conn)
    _registry(conn)
    path = conn.execute("PRAGMA database_list").fetchone()[2]
    bare = sqlite3.connect(path)
    try:
        res = signal_health.evaluate(bare, DAY, cfg=SMALL)
    finally:
        bare.close()
    cov = _cov(res)
    assert cov["level"] == "warn" and cov["authority"] == AUTH_REAL
    assert res["ok"] is True