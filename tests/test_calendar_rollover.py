# -*- coding: utf-8 -*-
"""日历跨年续期守卫（2026-11-13）：归因必须如实，且绝不联网、绝不碰生产。

对着的真实故障
--------------
`ensure_calendar` 旧文案把**任何**覆盖不足都归因成「数据源还没公布次年休市安排」。
但同步链是 akshare → 本地 CSV/JSON → 离线兜底，而离线兜底只覆盖 2023~2026，
**永远补不出次年**。于是取数链路坏了也看起来像在正常等待：人被动等下去，
公布当天照样补不进来。2027 年第一个交易日没有行 → orchestrator 停跑主链。

这里守的 invariant：
  · `degraded=False`（权威源成功、确实没公布）→ 已知等待态，文案保留；
  · `degraded=True`（退回离线兜底）→ 必须说「权威源取数失败」，不许冒充「未公布」；
  · 幂等标记要能区分这两种（`:degraded` 后缀），否则第二天看不出链路坏过；
  · 覆盖已足 / 今日已尝试过 → **绝不调用同步**（不联网）；
  · 同步区间必须问到**次年年底**，否则跨年后第一天就缺行。

零网络：`tcal.sync_calendar` 全部打桩。
零生产写入：`QS_DB_PATH` 与 `ec.CACHE_DIR` 都指向 tmp_path，并在夹具里硬断言。
"""
import contextlib
import datetime as dt
import io
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import ensure_calendar as ec      # noqa: E402  （import 时自行挂上 src / src/quant/data）

AKSHARE = "akshare:tool_trade_date_hist_sina"
BUILTIN = "builtin-holiday-rule"
YEAR_END = "2026-12-31"           # 权威源当前覆盖边界（2026-11-13 实测）


@pytest.fixture()
def sandbox(tmp_path, monkeypatch):
    db = tmp_path / "quant_data.db"
    cache = tmp_path / "cache"
    monkeypatch.setenv("QS_DB_PATH", str(db))
    monkeypatch.setattr(ec, "CACHE_DIR", str(cache))

    today = dt.date.today()
    sb = types.SimpleNamespace(
        db=db, cache=cache, today=today,
        horizon=(today + dt.timedelta(days=ec.HORIZON_DAYS)).isoformat(),
        stamp=Path(ec._stamp_path(today)))
    # 安全 invariant：本文件任何用例都不许写到生产库 / 生产 _cache
    assert Path(ec._db_path()) == db
    assert sb.stamp.parent == cache
    return sb


def _build_db(sb, max_day):
    """只写一行 max_day：守卫只看 MAX(cal_date)，不需要真实日历。"""
    if sb.db.exists():
        sb.db.unlink()
    conn = ec.tcal.connect(str(sb.db))
    try:
        ec.tcal.init_schema(conn)
        if max_day:
            conn.execute(
                "INSERT OR REPLACE INTO trade_calendar"
                "(exchange,cal_date,is_open,source,synced_at) VALUES(?,?,?,?,?)",
                (ec.tcal.DEFAULT_EXCHANGE, max_day, 1, "sandbox-test",
                 "2026-11-13T00:00:00+08:00"))
        conn.commit()
    finally:
        conn.close()


def _run(sb, monkeypatch, *, degraded=False, source=AKSHARE, writes=(),
         raises=None, forbid=False):
    """打桩同步链后跑一次 ec.main()，返回 (退出码,  stdout, 同步调用参数列表)。"""
    calls = []

    def stub(conn, start, end, verbose=False):
        calls.append((start, end))
        if forbid:
            raise AssertionError("不该联网：覆盖已足或今日已尝试过")
        if raises is not None:
            raise raises
        for d in writes:
            conn.execute(
                "INSERT OR REPLACE INTO trade_calendar"
                "(exchange,cal_date,is_open,source,synced_at) VALUES(?,?,?,?,?)",
                (ec.tcal.DEFAULT_EXCHANGE, d, 1, "sandbox-test",
                 "2026-11-13T00:00:00+08:00"))
        if writes:
            conn.commit()
        return ec.tcal.SyncReport(start, end, source, degraded, 80,
                                  ("1990-12-19", YEAR_END), [], 1096)

    monkeypatch.setattr(ec.tcal, "sync_calendar", stub)
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = ec.main()
    return code, buf.getvalue(), calls


def _stamp_text(sb):
    return sb.stamp.read_text(encoding="utf-8").strip() if sb.stamp.exists() else ""


# ---------------------------------------------------------------------------
# ① 归因分支：未公布 vs 取数失败，必须分得清
# ---------------------------------------------------------------------------
def test_权威源未公布是已知等待态(sandbox, monkeypatch):
    _build_db(sandbox, YEAR_END)
    code, out, calls = _run(sandbox, monkeypatch, degraded=False, source=AKSHARE)

    assert code == 1
    assert "数据源还没公布次年休市安排" in out
    assert "已知等待态" in out
    assert "不猜节假日、不手补" in out
    # 不许把「确实没公布」说成链路故障
    assert "权威源取数失败" not in out
    assert "先修取数链路" not in out
    assert "still-short:%s" % YEAR_END in _stamp_text(sandbox)
    assert ":degraded" not in _stamp_text(sandbox)
    assert len(calls) == 1


def test_退回离线兜底必须如实说是取数失败(sandbox, monkeypatch):
    """degraded=True 时旧文案会谎称「未公布」，这条就是拦那个谎。"""
    _build_db(sandbox, YEAR_END)
    code, out, _ = _run(sandbox, monkeypatch, degraded=True, source=BUILTIN)

    assert code == 1
    assert "降级路径" in out
    assert "权威源取数失败" in out
    assert "先修取数链路" in out
    assert "离线兜底补不出次年" in out
    assert "不猜节假日、不手补" in out
    # 关键：不许再冒充「正常等待」
    assert "这是已知等待态" not in out
    assert "数据源还没公布次年休市安排" not in out
    assert _stamp_text(sandbox).endswith("still-short:%s:degraded" % YEAR_END)


def test_同步区间必须问到次年年底(sandbox, monkeypatch):
    """只问到今年年底 = 跨年后第一天必缺行，守卫等于没守。"""
    _build_db(sandbox, YEAR_END)
    _, _, calls = _run(sandbox, monkeypatch)
    start, end = calls[0]
    assert end == "%d-12-31" % (sandbox.today.year + 1)
    assert start < sandbox.today.isoformat()


# ---------------------------------------------------------------------------
# ② 不联网 / 幂等：覆盖已足、今日已尝试过，都不许再请求
# ---------------------------------------------------------------------------
def test_覆盖已足直接退出且不联网不写标记(sandbox, monkeypatch):
    _build_db(sandbox, sandbox.horizon)
    code, out, calls = _run(sandbox, monkeypatch, forbid=True)

    assert code == 0
    assert "无需同步" in out
    assert calls == []
    assert not sandbox.stamp.exists()


def test_今日已尝试过不重复联网(sandbox, monkeypatch):
    _build_db(sandbox, YEAR_END)
    ec._mark_attempt(str(sandbox.stamp), sandbox.today, "still-short:%s" % YEAR_END)
    code, out, calls = _run(sandbox, monkeypatch, forbid=True)

    assert code == 1
    assert "今日已尝试过同步" in out
    assert calls == []


def test_同步抛异常也要告警并落幂等标记(sandbox, monkeypatch):
    _build_db(sandbox, YEAR_END)
    code, out, _ = _run(sandbox, monkeypatch, raises=RuntimeError("连接被重置"))

    assert code == 1
    assert "日历同步失败" in out and "RuntimeError" in out
    assert "sync-error:RuntimeError" in _stamp_text(sandbox)


# ---------------------------------------------------------------------------
# ③ 补齐成功 / 环境故障
# ---------------------------------------------------------------------------
def test_同步后覆盖达标判绿(sandbox, monkeypatch):
    _build_db(sandbox, YEAR_END)
    code, out, _ = _run(sandbox, monkeypatch, writes=(sandbox.horizon,))

    assert code == 0
    assert "同步后覆盖到 %s" % sandbox.horizon in out
    assert not sandbox.stamp.exists()      # 成功不该留下「今日已尝试」标记


def test_同步后仍不足要如实报库内覆盖(sandbox, monkeypatch):
    """report 说同步了 80 行，但库里 MAX 没动 —— 必须报库内实测，不报报告口径。"""
    _build_db(sandbox, YEAR_END)
    code, out, _ = _run(sandbox, monkeypatch, writes=())

    assert code == 1
    assert "不代表已落库" in out
    assert "库内实际覆盖 = %s" % YEAR_END in out


def test_找不到数据库退出2(sandbox, monkeypatch):
    assert not sandbox.db.exists()
    code, out, calls = _run(sandbox, monkeypatch, forbid=True)
    assert code == 2
    assert "找不到数据库" in out
    assert calls == []