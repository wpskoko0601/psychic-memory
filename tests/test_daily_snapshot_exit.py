# -*- coding: utf-8 -*-
"""daily_snapshot `daily` 子命令的**退出码契约**（2026-11-13）。

起因：CLI 里写的是 `return 0 if result else 0` —— 恒真式。它看着像「失败也吞成 0」，
于是很诱人改成 `else 1`。但那是**错的**：`run_daily_update` 返回 None 只有两种情况，
都是文档写明的**正常跳过**（非交易日 / 源目录没有匹配文件），不是失败。
真正的失败路径在 `create_snapshot` 里全部 raise（SnapshotError / NotATradeDateError），
由 main 末尾的 `except (SnapshotError, DataLayerError)` 接住 → 打印 + 返回 1；
其它意外异常照冒（traceback ⇒ 非 0）。两条路都不会变成 0。

所以本文件锁三件事：
  ① 跳过 ⇒ 退出 0（改成 else 1 会让每个节假日都假红）；
  ② 成功 ⇒ 退出 0；
  ③ 失败 ⇒ 领域异常退出 1、意外异常照冒，都不许被吞成 0。
并顺手证明前提：create_snapshot 不可能「失败却返回假值」。

全部用 tmp_path 的库与源目录，不碰 data/quant_data.db。
"""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for p in (ROOT / "src", ROOT / "src" / "quant" / "data"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import daily_snapshot as ds                          # noqa: E402
import trade_calendar as tcal                        # noqa: E402

OPEN_DAY = "2026-11-13"
CLOSED_DAY = "2026-11-14"          # 周六


@pytest.fixture
def db(tmp_path):
    conn = tcal.connect(str(tmp_path / "quant_data.db"))
    tcal.init_schema(conn)
    conn.executemany(
        "INSERT OR REPLACE INTO trade_calendar"
        "(exchange,cal_date,is_open,source,synced_at) VALUES(?,?,?,?,?)",
        [(tcal.DEFAULT_EXCHANGE, d, 1 if d == OPEN_DAY else 0, "sandbox-test",
          "2026-11-13T00:00:00+08:00") for d in (OPEN_DAY, CLOSED_DAY)])
    conn.commit()
    try:
        yield conn
    finally:
        conn.close()


# ------------------------------------------------------- 前提：失败只会 raise

def test_空条目是raise而不是返回假值(db):
    """create_snapshot 不可能「失败却返回 None」——否则恒 0 才真是吞失败。"""
    with pytest.raises(ds.SnapshotError):
        ds.create_snapshot(db, OPEN_DAY, [])


def test_非交易日是raise而不是返回假值(db):
    with pytest.raises(ds.NotATradeDateError):
        ds.create_snapshot(db, CLOSED_DAY, [])


# ------------------------------------------------------- ① 跳过 ⇒ 0

def test_非交易日跳过返回None(db, tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.json").write_text('{"x":1}', encoding="utf-8")
    res = ds.run_daily_update(db, str(src), captured_at=CLOSED_DAY + "T15:35:00+08:00",
                              verbose=False)
    assert res is None, "非交易日是明确跳过，不是失败"


def test_源目录没有匹配文件跳过返回None(db, tmp_path):
    src = tmp_path / "empty"
    src.mkdir()
    res = ds.run_daily_update(db, str(src), captured_at=OPEN_DAY + "T15:35:00+08:00",
                              verbose=False)
    assert res is None


@pytest.mark.parametrize("kind", ["closed_day", "no_files"])
def test_CLI跳过仍退出0(tmp_path, monkeypatch, kind):
    """守住恒 0：谁把它改成 `else 1`，这条就红（节假日会天天假红）。"""
    src = tmp_path / "src"
    src.mkdir()
    if kind == "closed_day":
        (src / "a.json").write_text('{"x":1}', encoding="utf-8")
        at = CLOSED_DAY + "T15:35:00+08:00"
    else:
        at = OPEN_DAY + "T15:35:00+08:00"
    monkeypatch.setattr(ds, "run_daily_update",
                        lambda *a, **k: None)
    rc = ds.main(["--db", str(tmp_path / "q.db"), "daily",
                  "--source-dir", str(src), "--at", at])
    assert rc == 0


# ------------------------------------------------------- ② 成功 ⇒ 0

def test_CLI成功退出0(tmp_path, monkeypatch):
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.json").write_text('{"x":1}', encoding="utf-8")
    monkeypatch.setattr(ds, "run_daily_update",
                        lambda *a, **k: object())      #  truthy SnapshotResult 占位
    rc = ds.main(["--db", str(tmp_path / "q.db"), "daily", "--source-dir", str(src)])
    assert rc == 0


# ------------------------------------------------------- ③ 失败 ⇒ 非 0

@pytest.mark.parametrize("exc", [ds.SnapshotError("快照失败"),
                                 ds.NotATradeDateError("不是交易日")])
def test_CLI领域失败退出1(tmp_path, monkeypatch, exc):
    """main 末尾 `except (SnapshotError, DataLayerError)` 接住 → 打印 + 返回 1。
    NotATradeDateError 是 SnapshotError 的子类，走同一条。"""
    src = tmp_path / "src"
    src.mkdir()

    def boom(*a, **k):
        raise exc
    monkeypatch.setattr(ds, "run_daily_update", boom)
    rc = ds.main(["--db", str(tmp_path / "q.db"), "daily", "--source-dir", str(src)])
    assert rc == 1


def test_CLI意外异常照冒不被吞成0(tmp_path, monkeypatch):
    """不在 except 名单里的异常必须冒出去（traceback ⇒ 非 0），不许静默变 0。"""
    src = tmp_path / "src"
    src.mkdir()

    def boom(*a, **k):
        raise RuntimeError("库锁了")
    monkeypatch.setattr(ds, "run_daily_update", boom)
    with pytest.raises(RuntimeError):
        ds.main(["--db", str(tmp_path / "q.db"), "daily", "--source-dir", str(src)])