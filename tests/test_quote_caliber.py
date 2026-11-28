# -*- coding: utf-8 -*-
"""行情表口径观测项（2026-11-13）：回填/倾倒灌进来的票必须可见，但不改判据口径。

对着的真实故障（只读实测，时间戳为证）
--------------------------------------
`signal_quote` 混装了两种口径的数据：
  · 11-03 起 source=sina:http-daily，277~278 行，与决策 run 一致；
  · 10-08~10-30 source=**backfill-hist**，4611~4618 行，而同期决策只用 255 只；
    10-23 的 4361 行空 run_id 写于 2026-10-31T11:54~12:55，比那天的快照
    （2026-10-26T11:57，257 只）**晚 5 天** —— 回填是追溯灌进历史日的；
  · 11-02 source=local-cache **4615 行**，全部写于 19:45:54，与那个只声明
    row_count=278 的**非决策** run 同一时刻，而决策 run 是 15:36:05。

后果三处，且都不在既有判据视野里：
  ① 判据①（quoteCloseRows >= 阈值）在这些日子**恒真**，行情侧独立防线失效；
  ② daily_snapshot 把回填行当成「引擎当天实际吃到的输入」，可复现是假的；
  ③ 日更池 = 最近信号日 signal_quote 的 GROUP BY code，倾倒若落在最新一天，
     日更池 → 权威池会被直接喂大。

所以这里守的 invariant 与覆盖率观测项同构：
  · 倍数再大也只进 `warnings`，**不进 `reasons`、不改 `ok`**；
  · 来源分解要能指出是谁灌的（backfill-hist / local-cache）；
  · 缺意图池 / 表读不了时降级 `unknown`，不抛异常。
"""
import sqlite3

import pytest

import signal_env
import signal_health
import signal_store as store
import quote_source as qs

DAY = "2026-11-13"
SMALL = {"信号": {"健康检查": {"意图池下限": 1}}}
KEY_WARN = signal_health.KEY_CALIBER_WARN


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


def _cfg(warn=None, floor=1):
    """按点号路径造配置：叶子键不能塞整条路径，否则静默退回默认值。"""
    assert KEY_WARN.startswith("信号.健康检查.")
    health = {"意图池下限": floor}
    if warn is not None:
        health[KEY_WARN.rsplit(".", 1)[-1]] = warn
    return {"信号": {"健康检查": health}}


def _day(conn, n=10, run_id="cal-day", intent="auto", tradable_n=None):
    """造一个判据①~④全过的绿日；intent=None 模拟旧版 legacy run。"""
    tn = n if tradable_n is None else tradable_n
    codes = ["%06d" % (600000 + i) for i in range(n)]
    rows = []
    for i, c in enumerate(codes):
        ok = i < tn
        rows.append({"code": c, "name": c, "close": 10.0 if ok else None,
                     "pct_chg": 0.0, "factors_json": "{}", "score": 0.5, "rank": 1,
                     "signal_type": "LONG_CANDIDATE", "tradable": 1 if ok else 0,
                     "untradable_code": None if ok else "NO_DATA",
                     "untradable_reason": "" if ok else "无当日行情",
                     "reason": "测试", "signal_version": "test-1",
                     "data_version_tag": "test", "created_at": DAY + "T15:35:00",
                     "run_id": run_id, "trade_date": DAY})
    meta = {"run_id": run_id, "trade_date": DAY, "created_at": DAY + "T15:35:00",
            "signal_version": "test-1", "data_version_tag": "test",
            "data_source": "sina:http-daily", "is_realtime": 1,
            "universe_size": n, "row_count": n,
            "pool_intent_count": (n if intent == "auto" else intent),
            "fingerprint": run_id, "config_fingerprint": "cfg",
            "as_of_policy": "test", "note": ""}
    store.save_run(conn, meta, rows, [])
    bars = {c: [qs.fl.Bar(DAY, 10, 10, 10, 10, 1000, 10000, c)] for c in codes[:tn]}
    # save_quotes 的来源优先级是 source or qset.origin or qset.source —— origin 优先，
    # 所以来源标签要写在第 6 个位置参数上，否则落库会变成 origin 的值。
    store.save_quotes(conn, DAY, qs.QuoteSet(DAY, bars, codes[:tn], "sina:http-daily",
                                             True, "sina:http-daily", DAY + "T15:35:00"))
    return codes


def _dump(conn, n, source, start=700000):
    """灌进引擎从未吃过的票（模拟 backfill-hist 回填 / local-cache 倾倒）。

    代码段与 _day 的 600000 段不重叠；open/created_at 满足 NOT NULL。
    """
    conn.executemany(
        "INSERT OR REPLACE INTO signal_quote"
        "(trade_date, code, name, open, high, low, close, volume, amount, "
        " run_id, source, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        [(DAY, "%06d" % (start + i), " dumped", 10.0, 10.0, 10.0, 10.0,
          1000.0, 10000.0, "", source, DAY + "T23:00:00") for i in range(n)])
    conn.commit()


def _cal(res):
    assert res["quoteCaliber"] is not None, "evaluate 必须始终带 quoteCaliber 字段"
    return res["quoteCaliber"]


# ---------------------------------------------------------------------------
# ① 核心 invariant：表被灌大只告警，不判红
# ---------------------------------------------------------------------------
def test_口径一致不告警(conn):
    _day(conn, 10)
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    cal = _cal(res)
    assert cal["level"] == "ok" and cal["note"] == ""
    assert cal["quoteCodes"] == 10 and cal["intent"] == 10
    assert cal["basis"] == "pool_intent"
    assert cal["ratio"] == pytest.approx(1.0)
    assert res["ok"] is True
    assert not any("口径" in x for x in res["warnings"])


def test_回填灌大行情表只告警不判红(conn):
    """判据①被喂饱后恒真 —— 缺口必须另有出口，但不能因此改 ok。"""
    _day(conn, 10)
    before = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert before["ok"] is True and _cal(before)["level"] == "ok"

    _dump(conn, 4000, "backfill-hist")
    after = signal_health.evaluate(conn, DAY, cfg=SMALL)

    cal = _cal(after)
    assert cal["level"] == "warn"
    assert cal["quoteCodes"] == 4010 and cal["intent"] == 10
    assert cal["ratio"] == pytest.approx(401.0)
    # 关键：ok 与 reasons 逐字不变，告警只出现在 warnings
    assert after["ok"] is True
    assert after["reasons"] == before["reasons"] == []
    assert cal["note"] in after["warnings"]
    assert not any("口径" in x for x in after["reasons"])
    # 判据①确实被喂饱了（这正是观测项存在的理由）
    assert after["quoteCloseRows"] == 4010
    assert after["quoteCloseRows"] >= after["threshold"]


def test_来源分解指出是谁灌的(conn):
    _day(conn, 10)
    _dump(conn, 4000, "backfill-hist")
    cal = _cal(signal_health.evaluate(conn, DAY, cfg=SMALL))
    assert cal["bySource"]["backfill-hist"] == 4000
    assert cal["bySource"]["sina:http-daily"] == 10
    assert "backfill-hist" in cal["note"]
    # 按只数降序：灌进来的那一类排在前面，便于一眼定位
    assert list(cal["bySource"])[0] == "backfill-hist"


def test_11_02缓存倾倒实况倍数(conn):
    """复现 11-02：意图池 278，行情表被 local-cache 灌成 4615 只（16.6 倍）。"""
    _day(conn, 278)
    _dump(conn, 4615 - 278, "local-cache")
    res = signal_health.evaluate(conn, DAY, cfg={})
    cal = _cal(res)
    assert cal["quoteCodes"] == 4615 and cal["intent"] == 278
    assert cal["ratio"] == pytest.approx(4615 / 278.0, abs=1e-6)
    assert cal["level"] == "warn"
    assert "local-cache" in cal["note"]
    assert res["ok"] is True          # 277/278 可交易，判据本身仍过


def test_10_27取数失败日口径同样可见(conn):
    """10-27 实况：决策只落 33 只，行情表却被回填成 4616 只。

    那天判据②（tradable 33 < 阈值）会判红；观测项要额外指出行情表口径也坏了，
    否则只看判据①会以为行情侧没问题。
    """
    _day(conn, 255, tradable_n=33, intent=255)
    _dump(conn, 4616 - 33, "backfill-hist")
    res = signal_health.evaluate(conn, DAY, cfg={})
    cal = _cal(res)
    assert res["ok"] is False                       # 判据②拦下
    assert cal["level"] == "warn"
    assert cal["quoteCodes"] == 4616 and cal["intent"] == 255
    assert any("意图池可交易覆盖 33/255" in x for x in res["reasons"])
    assert not any("口径" in x for x in res["reasons"])


# ---------------------------------------------------------------------------
# ② 口径细节：去重只数、告警线可配
# ---------------------------------------------------------------------------
def test_主键保证行数等于去重只数(conn):
    """signal_quote PRIMARY KEY(trade_date,code) ⇒ 同日同票不可能两行。

    观测项用 COUNT(DISTINCT code) 与日更池的 GROUP BY code 同口径；
    这条把「为什么去重是安全的」钉住，而不是去构造不可能存在的重复行。
    """
    _day(conn, 10)
    _dump(conn, 50, "backfill-hist")
    cal = _cal(signal_health.evaluate(conn, DAY, cfg=SMALL))
    assert cal["quoteRows"] == cal["quoteCodes"] == 60


def test_倍数告警线走配置键(conn):
    _day(conn, 10)
    _dump(conn, 20, "backfill-hist")           # 30/10 = 3.0 倍
    assert _cal(signal_health.evaluate(conn, DAY, cfg=_cfg(warn=5.0)))["level"] == "ok"
    strict = signal_health.evaluate(conn, DAY, cfg=_cfg(warn=2.0))
    assert _cal(strict)["level"] == "warn"
    assert _cal(strict)["warnAbove"] == pytest.approx(2.0)
    default = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert _cal(default)["warnAbove"] == pytest.approx(signal_health.DEFAULT_CALIBER_WARN)


@pytest.mark.parametrize("red", [False, True], ids=["绿日", "红日"])
def test_告警线怎么调都不改ok与reasons(conn, red):
    # 红日用「可交易 5/10 不足阈值」而不是 0：0 会被 save_run 标成 data_gap 空壳，
    # 那样就没有决策 run、没有意图池，口径观测项只能降级 unknown（另一条用例覆盖）。
    _day(conn, 10, tradable_n=5 if red else 10)
    _dump(conn, 4000, "backfill-hist")
    loose = signal_health.evaluate(conn, DAY, cfg=_cfg(warn=1e9))
    strict = signal_health.evaluate(conn, DAY, cfg=_cfg(warn=0.0))
    assert _cal(loose)["level"] == "ok"
    assert _cal(strict)["level"] == "warn"
    assert loose["ok"] == strict["ok"]
    assert loose["reasons"] == strict["reasons"]
    assert loose["ok"] is (not red)


# ---------------------------------------------------------------------------
# ③ 降级：判不了就说判不了，不抛异常
# ---------------------------------------------------------------------------
def test_legacy日退回名单行数做分母仍能看到污染(conn):
    """老 run 没有 pool_intent_count —— 实测被污染的日子（10-08~11-02）全是老 run。

    分母退回决策名单行数：分子来自 signal_quote、分母来自 signal_row，是两张表，
    不构成自我指涉（倾倒只灌行情表，名单行数不动，倍数照样上升）。
    没有这个回退，观测项在现存全部污染日只会报 unknown，等于白做。
    """
    _day(conn, 10, intent=None)
    _dump(conn, 4000, "backfill-hist")
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    cal = _cal(res)
    assert res["legacy"] is True
    assert cal["basis"] == "row_count(legacy)"
    assert cal["intent"] is None and cal["rowCount"] == 10
    assert cal["quoteCodes"] == 4010
    assert cal["ratio"] == pytest.approx(401.0)
    assert cal["level"] == "warn"
    assert "row_count(legacy)" in cal["note"]


def test_既无意图池也无名单行数时降级unknown(conn):
    """当日根本没有决策 run：没有分母，如实说判不了，不抛异常。"""
    _dump(conn, 4000, "backfill-hist")
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    cal = _cal(res)
    assert cal["level"] == "unknown" and cal["ratio"] is None
    assert cal["basis"] is None
    assert "无从比较" in cal["note"]
    assert cal["quoteCodes"] == 4000        # 只数照样如实报


def test_行情表读不了时降级unknown(conn):
    _day(conn, 10)
    conn.execute("DROP TABLE signal_quote")
    conn.commit()
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    cal = _cal(res)
    assert cal["level"] == "unknown"
    assert cal["quoteCodes"] is None and cal["ratio"] is None
    assert "读不了" in cal["note"]


def test_当日无行情时不告警(conn):
    """意图池在、行情一根都没有：倍数 0，不该报「表被灌大」。"""
    _day(conn, 10)
    conn.execute("DELETE FROM signal_quote WHERE trade_date=?", (DAY,))
    conn.commit()
    cal = _cal(signal_health.evaluate(conn, DAY, cfg=SMALL))
    assert cal["quoteCodes"] == 0 and cal["ratio"] == pytest.approx(0.0)
    assert cal["level"] == "ok"


def test_裸sqlite连接同样能算口径(conn):
    _day(conn, 10)
    _dump(conn, 4000, "backfill-hist")
    path = conn.execute("PRAGMA database_list").fetchone()[2]
    bare = sqlite3.connect(path)
    try:
        res = signal_health.evaluate(bare, DAY, cfg=SMALL)
    finally:
        bare.close()
    cal = _cal(res)
    assert cal["level"] == "warn" and cal["quoteCodes"] == 4010
    assert res["ok"] is True