# -*- coding: utf-8 -*-
"""新鲜度闸门**聚合层**回归测试（2026-11-13）。

为什么测这一层
--------------
闸门的假绿不是出在单个判据上，而是出在「分量红了 / 判据压根没跑起来，总判还是绿」。
本仓已经栽过两次同一类跟头：

  · ① 段（signal_health）：异常分支只记 note 不改 ok，留 `ok=None`；
    聚合处写的是 `if sq["ok"] is False`，对 None 不成立 ⇒ 判据故障被当成通过。
    2026-11-05 修掉。
  · ②b 段（signal_backtest_run）：同一个坑，当时**漏修**。读不到回测表
    （表没了 / 库锁了 / 连接坏了）留 `ok=None` + `absent=True`，
    聚合处 `bt.get("ok") is False` 同样不成立 ⇒ 照样打印「绿」。
    2026-11-13 修掉，本文件锁住。

判据口径（本文件锁的行为）
--------------------------
  1. 判据**起不来** ⇒ ok=False、absent=False、退出码 1。
     「判不了」不是「确认缺席」，两者不许混：absent 是如实缺席，不冒充通过。
  2. 回测表**真空表** ⇒ 红，且 holdout 的 acknowledged 豁免**不适用**
     （锁仓豁免的是「陈旧」，不是「一个 run 都没有」）。
  3. 判定日前的**陈旧** ⇒ ok=False + acknowledged=True，不触发红（预期态）。
     过了判定日仍陈旧 ⇒ 恢复真实故障，红。
  4. 日更台账在但 SIGNAL 非 OK ⇒ 红（日志写了 ≠ 信号产了）。

沙箱纪律
--------
`main()` 会写 data/data_layer_meta.json、data/freshness_report.json，还会调
`pool_registry.build(write=True)` —— 而 pool_registry 的落盘路径由**它自己的
模块位置**决定，不跟随本闸门的 ROOT。所以这里既把 ROOT/LOGS/DB 全指到 tmp_path，
也把 build/to_json 换成探针，并在夹具收尾核对生产库与注册表**字节未动**。
"""
import sqlite3
import sys
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for p in (ROOT / "src", ROOT / "tools"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import freshness_gate as fg                          # noqa: E402
import signal_health as sh                           # noqa: E402
from quant.data import pool_registry as pr           # noqa: E402
from quant.data import trade_calendar as tcal        # noqa: E402

DAY = "2026-11-12"
PREV = "2026-11-11"
OPEN_DAYS = ["2026-11-09", "2026-11-10", PREV, DAY, "2026-11-13"]

PROD_DB = ROOT / "data" / "quant_data.db"
PROD_REG = ROOT / "data" / "pool_registry.json"


def _fingerprint():
    """生产文件的 (大小, mtime_ns)。不存在记 None —— 测试前后必须一致。"""
    out = {}
    for p in (PROD_DB, PROD_REG):
        out[str(p)] = (p.stat().st_size, p.stat().st_mtime_ns) if p.exists() else None
    return out


@pytest.fixture
def gate(tmp_path, monkeypatch, capsys):
    """把闸门整体搬进 tmp_path，并让 ① 段可控（本文件测的是聚合，不是 signal_health）。"""
    before = _fingerprint()

    (tmp_path / "data").mkdir()
    (tmp_path / "logs").mkdir()
    monkeypatch.setattr(fg, "ROOT", tmp_path)
    monkeypatch.setattr(fg, "LOGS", tmp_path / "logs")
    monkeypatch.setattr(fg, "DB", tmp_path / "data" / "quant_data.db")
    monkeypatch.setattr(fg, "CAL_FILE", tmp_path / "data" / "trade_calendar_dates.json")
    # 默认把判定日推到过去：陈旧就是真实故障，不被 holdout 豁免掩盖。
    monkeypatch.setattr(fg, "BACKTEST_HOLDOUT_UNTIL", date(2020, 1, 1))

    conn = sqlite3.connect(fg.DB)
    tcal.init_schema(conn)
    conn.executemany(
        "INSERT OR REPLACE INTO trade_calendar"
        "(exchange,cal_date,is_open,source,synced_at) VALUES(?,?,?,?,?)",
        [(tcal.DEFAULT_EXCHANGE, d, 1, "sandbox-test", "2026-11-13T00:00:00+08:00")
         for d in OPEN_DAYS])
    conn.execute("CREATE TABLE signal_quote (trade_date TEXT, code TEXT, close REAL)")
    conn.execute("INSERT INTO signal_quote VALUES (?,?,?)", (DAY, "600519", 100.0))
    conn.commit()
    conn.close()

    # ① 段默认判绿：本文件要单独变动 ②b，不能让 signal_health 的真实判据混进来。
    monkeypatch.setattr(sh, "evaluate", lambda *a, **k: {
        "ok": True, "quoteRows": 1, "quoteCloseRows": 1, "tradable": 1,
        "threshold": 1, "runId": "sandbox-run", "reasons": []})

    # 池注册表落盘路径不跟随 fg.ROOT ⇒ 必须换掉，否则测试会写生产。
    calls = []
    monkeypatch.setattr(pr, "build", lambda c, write=False: calls.append(("build", write)))
    monkeypatch.setattr(pr, "to_json",
                        lambda c, path: calls.append(("to_json", str(path))) or {})

    # 日更台账默认 OK（②段绿）。
    (tmp_path / "logs" / ("daily_%s.result.txt" % DAY.replace("-", ""))).write_text(
        "SIGNAL=OK\n", encoding="utf-8")

    def run(day=DAY):
        monkeypatch.setattr(sys, "argv", ["freshness_gate.py", "--date", day])
        code = fg.main()
        capsys.readouterr()
        import json
        return code, json.loads((tmp_path / "data" / "freshness_report.json")
                                .read_text(encoding="utf-8"))

    run.calls = calls
    run.tmp = tmp_path
    yield run

    assert _fingerprint() == before, "测试动了生产库或生产注册表 —— 沙箱纪律被破坏"


def _mk_backtest(end_date, n=1):
    """把回测表**置为**指定状态（先清空）。闸门读的是 MAX(end_date)，
    追加行不会让水位变旧 —— 那样构造出来的「陈旧」场景是假的。"""
    conn = sqlite3.connect(fg.DB)
    conn.execute("CREATE TABLE IF NOT EXISTS signal_backtest_run "
                 "(run_id TEXT, end_date TEXT)")
    conn.execute("DELETE FROM signal_backtest_run")
    for i in range(n):
        conn.execute("INSERT INTO signal_backtest_run VALUES (?,?)", ("bt%d" % i, end_date))
    conn.commit()
    conn.close()


# ------------------------------------------------------- ① 判据起不来 ⇒ 红

def test_回测表读不了必须判红(gate):
    """本文件的主诉：表不存在 ⇒ OperationalError ⇒ 旧代码留 ok=None ⇒ 假绿。"""
    code, rep = gate()
    bt = rep["sources"]["signal_backtest"]
    assert bt["ok"] is False, "判不了必须判红，不许留 None 让聚合层放过"
    assert bt["absent"] is False, "异常是「判不了」，不是「确认缺席」"
    assert "signal_backtest_run" in bt["note"]
    assert code == 1


def test_回测判据异常不冒充缺席(gate):
    """absent=True 会让读报告的人以为「只是没这张表」，而实际是判据炸了。"""
    _, rep = gate()
    bt = rep["sources"]["signal_backtest"]
    assert bt["absent"] is False, "absent=True 会把「判据炸了」伪装成「只是没这张表」"
    assert bt["asOf"] is None
    assert bt.get("acknowledged") is not True, "判据故障不许走 holdout 豁免"


def test_信号判据起不来必须判红(gate, monkeypatch):
    """① 段 2026-11-05 已修，这里防止它被改回 ok=None。"""
    def boom(*a, **k):
        raise RuntimeError("判据炸了")
    monkeypatch.setattr(sh, "evaluate", boom)
    _mk_backtest(DAY)
    code, rep = gate()
    sq = rep["sources"]["signal_quote"]
    assert sq["ok"] is False
    assert sq["absent"] is False
    assert "signal_health" in sq["note"]
    assert code == 1


# ------------------------------------------------------- ② 空表 / 新鲜 / 陈旧

def test_回测空表判红且不享holdout豁免(gate, monkeypatch):
    """锁仓豁免的是「陈旧」，不是「一个 run 都没有」。"""
    monkeypatch.setattr(fg, "BACKTEST_HOLDOUT_UNTIL", date(2027, 1, 14))
    _mk_backtest(DAY, n=0)
    code, rep = gate()
    bt = rep["sources"]["signal_backtest"]
    assert bt["ok"] is False
    assert bt["absent"] is True, "真空表是确认缺席，与判据故障不同"
    assert bt.get("acknowledged") is not True
    assert code == 1


def test_回测跟得上时判绿(gate):
    _mk_backtest(DAY)
    code, rep = gate()
    bt = rep["sources"]["signal_backtest"]
    assert bt["ok"] is True
    assert bt["asOf"] == DAY
    assert code == 0


def test_判定日前的陈旧记acknowledged不判红(gate, monkeypatch):
    monkeypatch.setattr(fg, "BACKTEST_HOLDOUT_UNTIL", date(2027, 1, 14))
    _mk_backtest("2026-01-05")
    code, rep = gate()
    bt = rep["sources"]["signal_backtest"]
    assert bt["ok"] is False, "陈旧本身仍是 False，只是被标记为预期态"
    assert bt["acknowledged"] is True
    assert "锁仓" in bt["note"]
    assert code == 0


def test_过了判定日仍陈旧就恢复判红(gate, monkeypatch):
    monkeypatch.setattr(fg, "BACKTEST_HOLDOUT_UNTIL", date(2026, 11, 11))
    _mk_backtest("2026-01-05")
    code, rep = gate()
    bt = rep["sources"]["signal_backtest"]
    assert bt["ok"] is False
    assert bt.get("acknowledged") is not True
    assert code == 1


def test_两周内的陈旧不算过期(gate):
    """判据允许跨两周（回测按周跑），第 14 天仍绿、第 15 天红。"""
    _mk_backtest("2026-10-29")            # DAY 往前 14 天
    code, _ = gate()
    assert code == 0


def test_超过两周的陈旧判红(gate):
    _mk_backtest("2026-10-28")            # DAY 往前 15 天
    code, rep = gate()
    assert rep["sources"]["signal_backtest"]["ok"] is False
    assert code == 1


# ------------------------------------------------------- ③ 日更台账

def test_台账在但SIGNAL非OK判红(gate):
    """日志/台账写了 ≠ 信号产了：FAIL 充数必须抓住。"""
    _mk_backtest(DAY)
    (gate.tmp / "logs" / ("daily_%s.result.txt" % DAY.replace("-", ""))).write_text(
        "SIGNAL=FAIL\n", encoding="utf-8")
    code, rep = gate()
    assert rep["sources"]["daily"]["ok"] is False
    assert code == 1


def test_台账缺席时看最近一份的日期(gate):
    """周末/节假日看上一交易日：上一交易日的台账不该让今天假红。"""
    _mk_backtest(PREV)
    (gate.tmp / "logs" / ("daily_%s.result.txt" % DAY.replace("-", ""))).unlink()
    (gate.tmp / "logs" / ("daily_%s.result.txt" % PREV.replace("-", ""))).write_text(
        "SIGNAL=OK\n", encoding="utf-8")
    code, rep = gate(day=PREV)
    assert rep["expectedTradingDay"] == PREV
    assert rep["sources"]["daily"]["ok"] is True
    assert code == 0


# ------------------------------------------------------- ④ 聚合与落盘纪律

def test_分量红了总判必红(gate):
    """聚合层不许「一票否决被稀释」：三源里任一红，退出码就得是 1。"""
    _mk_backtest(DAY)
    assert gate()[0] == 0                 # 基线：全绿
    _mk_backtest("2026-01-05")            # 只把回测弄陈旧（判定日已过）
    assert gate()[0] == 1


def test_meta是核算结论不是第二份真相(gate):
    """meta.asOf = max(signal_quote.asOf, daily.asOf)，由本次核算落盘。

    它不单独否决闸门：meta_ok 为假 ⟺ 两源都落后 ⟹ daily 已经红了。
    锁住这个派生关系，免得后人把它当独立判据再加一遍（重复告警）。
    """
    _mk_backtest(DAY)
    _, rep = gate()
    src = rep["sources"]
    known = [x for x in (src["signal_quote"]["asOf"], src["daily"]["asOf"]) if x]
    assert src["meta"]["asOf"] == max(known)
    assert src["meta"]["ok"] is True


def test_注册表刷新走的是沙箱路径(gate):
    """main() 会调 pool_registry.build(write=True)；探针必须被调到，且落盘路径在 tmp 内。"""
    _mk_backtest(DAY)
    gate()
    kinds = [k for k, _ in gate.calls]
    assert "build" in kinds
    paths = [v for k, v in gate.calls if k == "to_json"]
    assert paths and all(str(gate.tmp) in p for p in paths)


def test_报告与元信息只写沙箱(gate):
    _mk_backtest(DAY)
    gate()
    assert (gate.tmp / "data" / "freshness_report.json").exists()
    assert (gate.tmp / "data" / "data_layer_meta.json").exists()