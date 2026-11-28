# -*- coding: utf-8 -*-
"""回测偏差披露（2026-11-13，bias-disclosure-0.2.0）：出处必须跟着数字出门。

对着的真实故障（生产库只读实测，14/14 条 run 为证）
----------------------------------------------------
`backtest_core._write_bias_disclosure` 旧写法有两处「判据恒不触发」：

① 幸存者偏差的出处靠 `note` 里含不含「当前成分」这四个字来筛：
     survivor = note if "当前成分" in note else ""
   但 note 列装的是「准入过滤 / 取数失败」，**池子出处根本不在这列里**。
   实测 14 条 run 门槛命中 0 条 ⇒ survivor_note 一律被丢成空串，
   披露只剩一句通用兜底，看不出用的是哪个池、多少只。
   三条真实池路径的文案逐个过门槛：
     registry  「来自池注册表权威池（信号日 X）」        → 不含，落空
     hs300     「⚠ 幸存者偏差：成分为当前时点快照…」     → 不含（是「成分为当前」），落空
     PIT       「PIT 逐时点成分…已消除幸存者偏差」       → 不含，落空
   只有「注册表缺席回退」那条能过 —— 也就是唯一不需要它的时候它才工作。

② `bias_disclosure.disclosure` 的 handled 靠关键词猜：
     surv_handled = bool(sn) and ("当前成分" not in sn and "幸存者" not in sn)
   PIT 明明消除了幸存者偏差，note 里写着「已消除幸存者偏差」，
   含关键词 ⇒ 反被判成**未处理**。这是误报红。

③ 成本判据要读 win_rate / win_rate_net / avg_return / avg_return_net，
   而旧 SELECT 只取了 5 列，这四列没取到 ⇒ `_get` 回落 None ⇒
   「扣过费但费率未入库」判据在真实链路上**恒不触发**。
   而一旦把列补齐，旧判据又会在 8 条老记录上误报：它们净口径整列是 0
   而毛口径非 0 —— 那是 `_RUN_NULL_DEFAULTS` 填的 0（净口径根本没算），
   不是扣过费。summarize_picks 的 `_net()` 在 return_pct_net 缺失时回退毛收益，
   费率为 0 时净必等于毛，所以「净=0 而毛≠0」只可能是没算。

所以这里守的 invariant：
  · handled 由 **pool_source 结构化列**判定，关键词翻不动它；
  · 披露必须带上 poolSource / poolSize，让人看得出用的是哪个池；
  · registry 当前快照的前视**仍要判未处理**（不许借修 bug 把红洗绿）；
  · 净口径没算 / 扣过费未入库 / 真零成本，三种情况必须分得开；
  · 本次改动**不许翻动任何既有 verdict 与 hardGaps**（生产 14 条已逐条对拍）。
"""
import json
import sqlite3

import pytest

import backtest_core as bt
import bias_disclosure as bd

REGISTRY = "registry:authority"
PIT = "pit:csindex:asof"


def _meta(**kw):
    base = {"pool_source": REGISTRY, "pool_size": 277,
            "slippage_bps": 0, "round_trip_fee": 0.0016}
    base.update(kw)
    return base


# ---------------------------------------------------------------- 幸存者偏差

def test_registry权威池仍判未处理且点名出处():
    """当前快照套历史区间的前视是真的存在，修 bug 不许把它洗绿。"""
    d = bd.disclosure(_meta(), limit_move_modeled=True)
    sv = d["survivorship"]
    assert sv["handled"] is False
    assert sv["poolSource"] == REGISTRY
    assert sv["poolSize"] == 277
    assert REGISTRY in sv["note"] and "277 只" in sv["note"]
    assert "幸存者偏差未处理" in d["hardGaps"]
    assert d["verdict"] == bd.VERDICT_RANK_ONLY


def test_PIT池判已处理():
    d = bd.disclosure(_meta(pool_source=PIT, pool_size=300), limit_move_modeled=True)
    assert d["survivorship"]["handled"] is True
    assert "幸存者偏差未处理" not in d["hardGaps"]
    assert "已消除幸存者偏差" in d["survivorship"]["note"]


def test_PIT_note含幸存者字样不再被误判():
    """回归②：旧关键词启发式把「已消除幸存者偏差」读成未处理。"""
    pit_note = ("PIT 逐时点成分（中证调样公告倒推，as-of 2026-01-05），"
                "已消除幸存者偏差；最早快照 2025-01-02 之前不外延")
    d = bd.disclosure(_meta(pool_source=PIT), survivor_note=pit_note,
                      limit_move_modeled=True)
    assert d["survivorship"]["handled"] is True


def test_registry_note不含当前成分也照样带上出处():
    """回归①：旧门槛在生产 14/14 条上全落空，出处被丢成通用兜底句。"""
    d = bd.disclosure(_meta(), limit_move_modeled=True)
    assert d["survivorship"]["note"] != (
        "池子为当前成分，退市/剔除的票不在样本里 ⇒ 收益被高估（退市的通常是差的）")
    assert REGISTRY in d["survivorship"]["note"]


def test_三处缺口全补才给实盘预期():
    d = bd.disclosure(_meta(pool_source=PIT, slippage_bps=20.2),
                      limit_move_modeled=True)
    assert d["hardGaps"] == []
    assert d["verdict"] == bd.VERDICT_LIVE
    assert "仍需前向验证" in d["verdict"]


def test_缺pool_source安全降级():
    d = bd.disclosure({"slippage_bps": 0}, limit_move_modeled=True)
    sv = d["survivorship"]
    assert sv["handled"] is False
    assert sv["poolSource"] == ""
    assert "未记录" in sv["note"]
    assert "幸存者偏差未处理" in d["hardGaps"]


def test_显式survivor_note覆盖文案但翻不动handled():
    d = bd.disclosure(_meta(), survivor_note="人工补充说明", limit_move_modeled=True)
    assert d["survivorship"]["note"] == "人工补充说明"
    assert d["survivorship"]["handled"] is False


def test_披露接受sqlite3_Row():
    """引擎真实传的是 sqlite3.Row，不是 dict。"""
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("CREATE TABLE t (pool_source TEXT, pool_size INTEGER, "
                     "slippage_bps REAL, round_trip_fee REAL)")
        conn.execute("INSERT INTO t VALUES (?,?,?,?)", (REGISTRY, 277, 0, 0.0016))
        row = conn.execute("SELECT * FROM t").fetchone()
    finally:
        conn.close()
    d = bd.disclosure(row, limit_move_modeled=True)
    assert d["survivorship"]["poolSource"] == REGISTRY
    assert d["survivorship"]["poolSize"] == 277
    assert d["survivorship"]["handled"] is False


# ---------------------------------------------------------------- 成本口径

def test_净口径根本没算与扣过费分得开():
    """回归③：生产 8 条老记录净口径整列 0，是 DEFAULT 填充，不是扣过费。"""
    d = bd.disclosure(_meta(round_trip_fee=0.0, win_rate=0.458406,
                            win_rate_net=0.0, avg_return=-0.1172,
                            avg_return_net=0.0), limit_move_modeled=True)
    cost = d["cost"]
    assert cost["netMissing"] is True
    assert cost["hidden"] is False
    assert "净口径根本没算" in cost["note"]


def test_扣过费但费率未入库():
    d = bd.disclosure(_meta(round_trip_fee=0.0, win_rate=0.505164,
                            win_rate_net=0.496558, avg_return=-0.3737,
                            avg_return_net=-0.5337), limit_move_modeled=True)
    cost = d["cost"]
    assert cost["hidden"] is True
    assert cost["netMissing"] is False
    assert "费率未入库" in cost["note"]


def test_真零成本净等于毛():
    d = bd.disclosure(_meta(round_trip_fee=0.0, win_rate=0.5, win_rate_net=0.5,
                            avg_return=1.0, avg_return_net=1.0),
                      limit_move_modeled=True)
    cost = d["cost"]
    assert cost["hidden"] is False
    assert cost["netMissing"] is False
    assert "零成本" in cost["note"]


def test_费率已记录就照实说():
    d = bd.disclosure(_meta(round_trip_fee=0.0016), limit_move_modeled=True)
    assert d["cost"]["roundTripFee"] == 0.0016
    assert "0.1600%" in d["cost"]["note"]


def test_净毛全零不算没算():
    """毛口径也是 0（空样本）时不该报 netMissing。"""
    d = bd.disclosure(_meta(round_trip_fee=0.0, win_rate=0.0, win_rate_net=0.0,
                            avg_return=0.0, avg_return_net=0.0),
                      limit_move_modeled=True)
    assert d["cost"]["netMissing"] is False
    assert d["cost"]["hidden"] is False


# ---------------------------------------------------------------- 引擎集成

@pytest.fixture()
def bt_conn(tmp_path):
    """用引擎自己的 _init_schema 建真表，不自造表结构。"""
    conn = sqlite3.connect(str(tmp_path / "bt.db"))
    conn.row_factory = sqlite3.Row
    bt._init_schema(conn)
    yield conn
    conn.close()


def _insert_run(conn, run_id="bt-test", **kw):
    row = {
        "run_id": run_id, "start_date": "2026-01-05", "end_date": "2026-03-31",
        "created_at": "2026-11-13T09:00:00", "backtest_version": "backtest-test",
        "signal_version": "signal-test", "pool_source": REGISTRY, "pool_size": 277,
        "top_n": 5, "hold_days": 10, "source_order": "sina",
        "fingerprint": "fp-" + run_id, "config_fingerprint": "cfp-" + run_id,
        "round_trip_fee": 0.0016,
    }
    row.update(kw)
    cols = ",".join(row)
    conn.execute("INSERT INTO signal_backtest_run (%s) VALUES (%s)"
                 % (cols, ",".join("?" * len(row))), list(row.values()))
    conn.commit()
    return row


def test_引擎落库的披露带上池子出处(bt_conn):
    """回归①的引擎侧：SELECT 必须取到 pool_source/pool_size。"""
    _insert_run(bt_conn)
    bt._write_bias_disclosure(bt_conn, "bt-test")
    d = json.loads(bt_conn.execute(
        "SELECT bias_json FROM signal_backtest_run WHERE run_id='bt-test'").fetchone()[0])
    assert d["survivorship"]["poolSource"] == REGISTRY
    assert d["survivorship"]["poolSize"] == 277
    assert d["survivorship"]["handled"] is False
    assert d["version"] == bd.BIAS_DISCLOSURE_VERSION


def test_引擎落库能识别净口径没算(bt_conn):
    """回归③的引擎侧：旧 SELECT 缺四列 ⇒ 该判据恒不触发。"""
    _insert_run(bt_conn, run_id="bt-legacy", round_trip_fee=0.0,
                win_rate=0.458406, win_rate_net=0.0,
                avg_return=-0.1172, avg_return_net=0.0)
    bt._write_bias_disclosure(bt_conn, "bt-legacy")
    d = json.loads(bt_conn.execute(
        "SELECT bias_json FROM signal_backtest_run WHERE run_id='bt-legacy'").fetchone()[0])
    assert d["cost"]["netMissing"] is True
    assert d["cost"]["hidden"] is False


def test_引擎落库能识别扣过费未入库(bt_conn):
    _insert_run(bt_conn, run_id="bt-hidden", round_trip_fee=0.0,
                win_rate=0.505164, win_rate_net=0.496558,
                avg_return=-0.3737, avg_return_net=-0.5337)
    bt._write_bias_disclosure(bt_conn, "bt-hidden")
    d = json.loads(bt_conn.execute(
        "SELECT bias_json FROM signal_backtest_run WHERE run_id='bt-hidden'").fetchone()[0])
    assert d["cost"]["hidden"] is True
    assert d["cost"]["netMissing"] is False


def test_引擎披露自洽(bt_conn):
    """verify_audit 的判据：零滑点必进 hardGaps；判实盘预期则 hardGaps 必空。"""
    _insert_run(bt_conn, run_id="bt-a", slippage_bps=None)
    _insert_run(bt_conn, run_id="bt-b", pool_source=PIT, slippage_bps=20.2)
    for rid in ("bt-a", "bt-b"):
        bt._write_bias_disclosure(bt_conn, rid)
    for rid in ("bt-a", "bt-b"):
        d = json.loads(bt_conn.execute(
            "SELECT bias_json FROM signal_backtest_run WHERE run_id=?",
            (rid,)).fetchone()[0])
        assert "verdict" in d and "hardGaps" in d
        if d["slippage"]["bps"] <= 0:
            assert "零滑点" in d["hardGaps"]
        if d["verdict"] == bd.VERDICT_LIVE:
            assert d["hardGaps"] == []


def test_不存在的run不写披露(bt_conn):
    bt._write_bias_disclosure(bt_conn, "bt-nope")
    assert bt_conn.execute(
        "SELECT COUNT(*) FROM signal_backtest_run").fetchone()[0] == 0


def test_披露不改任何收益数字(bt_conn):
    """本次只改披露，不许碰成绩单数字。"""
    _insert_run(bt_conn, run_id="bt-num", win_rate=0.505164,
                win_rate_net=0.496558, avg_return=-0.3737, avg_return_net=-0.5337)
    cols = ("win_rate", "win_rate_net", "avg_return", "avg_return_net",
            "round_trip_fee", "pool_source", "pool_size", "sample_count")
    before = tuple(bt_conn.execute(
        "SELECT %s FROM signal_backtest_run WHERE run_id='bt-num'"
        % ",".join(cols)).fetchone())
    bt._write_bias_disclosure(bt_conn, "bt-num")
    after = tuple(bt_conn.execute(
        "SELECT %s FROM signal_backtest_run WHERE run_id='bt-num'"
        % ",".join(cols)).fetchone())
    assert before == after