# -*- coding: utf-8 -*-
"""信号有效性 / 缓存新鲜度 / data_gap / 每日备份（2026-11-04 P0）。

每条测试对着一个真实故障，而不是为了覆盖率：
  · 2026-11-04 06:52 空壳 run（278 行 close 全空、tradable 全 0）抢决策位；
  · 15:35 复用盘前缓存（最后一根 bar 是昨天）→ 又产一次空壳；
  · freshness_gate 只数行数 → 日更假绿；
  · data/backup 只有一份手工副本、retention 只删不备。
"""
import importlib.util
import json
import sqlite3
import sys
from pathlib import Path

import pytest

import signal_env
import signal_health
import signal_store as store
import quote_source as qs
from quant.data import daily_backup

ROOT = Path(__file__).resolve().parents[1]
DAY = "2026-11-04"
PREV = "2026-11-03"


@pytest.fixture()
def conn(tmp_path, monkeypatch):
    signal_env.ensure_paths()
    # 判据④（名称表新鲜度）默认桩成「新鲜」：它读的是**生产** stock_names.json 的
    # 真实 as_of。不桩的话本文件 14 处 evaluate 的判绿就依赖生产名称表当天新不新鲜
    # —— 实测把 as_of 推旧，原本 ok=True 的场景立刻翻红。也就是说名称表一过期
    # （as_of + 11 天）这批测试会集体**假红**，而它们测的是池缩水/空壳，与名称无关。
    # 名称表判据本身另有专门测试（见下方 ⑥ 段与 tests/test_name_table.py）。
    monkeypatch.setattr(signal_health.nametable, "status",
                        lambda *a, **k: {"ok": True, "asOf": "2026-11-13", "ageDays": 0,
                                         "count": 5579, "legacy": False, "note": "新鲜（夹具）"})
    c = store.connect(str(tmp_path / "quant_data.db"))
    store.init_schema(c)
    try:
        yield c
    finally:
        c.close()


def _row(code, tradable, untradable=None, close=None, signal_type="LONG_CANDIDATE"):
    return {"code": code, "name": code, "close": close, "pct_chg": 0.0,
            "factors_json": "{}", "score": 0.5, "rank": 1, "signal_type": signal_type,
            "tradable": tradable, "untradable_code": untradable,
            "untradable_reason": "无当日行情" if untradable else "",
            "reason": "测试", "signal_version": "test-1", "data_version_tag": "test",
            "created_at": DAY + "T15:35:00"}


def _meta(run_id, rows, is_realtime=1, fingerprint=None, day=DAY, intent="auto"):
    """intent="auto" → 意图池 = 落库行数（模拟新版全量）；intent=None → 旧版 NULL（legacy）。"""
    return {"run_id": run_id, "trade_date": day, "created_at": day + "T06:52:23",
            "signal_version": "test-1", "data_version_tag": "test",
            "data_source": "local-cache", "is_realtime": is_realtime,
            "universe_size": len(rows), "row_count": len(rows),
            "pool_intent_count": (len(rows) if intent == "auto" else intent),
            "fingerprint": fingerprint or run_id, "config_fingerprint": "cfg",
            "as_of_policy": "test", "note": ""}


def _save(conn, run_id, rows, is_realtime=1, day=DAY, intent="auto"):
    """生产里 pipeline 会先把 run_id / trade_date 填进 row；测试照做，保证 NOT NULL。"""
    for r in rows:
        r["run_id"] = run_id
        r["trade_date"] = day
    return store.save_run(conn, _meta(run_id, rows, is_realtime, day=day, intent=intent),
                          rows, [])


def _qset(day, codes, last_bar=None):
    """构造一份 QuoteSet：每票一根 last_bar 日的 bar（默认=day；盘前场景传昨天）。"""
    last_bar = last_bar or day
    bars = {c: [qs.fl.Bar(last_bar, 10, 10, 10, 10, 1000, 10000, c)] for c in codes}
    return qs.QuoteSet(day, bars, list(codes), "test", True, "test",
                       DAY + "T15:35:00")


SMALL = {"信号": {"健康检查": {"意图池下限": 1}}}   # 小夹具放行绝对下限，只测覆盖率边界


def _pool_rows(n, tradable_n=None, untradable="NO_DATA"):
    """n 只票，前 tradable_n 只可交易；其余标 untradable（模拟取数失败/停牌）。"""
    tn = n if tradable_n is None else tradable_n
    codes = ["%06d" % (600000 + i) for i in range(n)]
    return codes, [_row(c, 1, close=10.0) if i < tn else _row(c, 0, untradable)
                   for i, c in enumerate(codes)]


# ---------------------------------------------------------------------------
# ① 空壳 run：标 data_gap、不占决策位、latest_run 不再选中
# ---------------------------------------------------------------------------
def test_空壳run自动标data_gap且latest_run返回None(conn):
    rows = [_row("600000", 0, "NO_DATA"), _row("600519", 0, "NO_DATA"),
            _row("000001", 0, "NO_DATA")]
    rid, reused = _save(conn, "sg-shell", rows)
    assert reused is False

    r = conn.execute("SELECT is_decision, run_status, tradable_count, no_data_ratio, "
                     "quote_has_trade_date FROM signal_run WHERE run_id = ?", (rid,)).fetchone()
    assert r["is_decision"] == 0
    assert r["run_status"] == "data_gap"
    assert r["tradable_count"] == 0
    assert r["no_data_ratio"] == pytest.approx(1.0)
    assert r["quote_has_trade_date"] == 0
    # 关键：空壳不再冒充当日名单（旧行为是回退排序把它选出来）
    assert store.latest_run(conn, DAY) is None


def test_有效run占决策位且元数据完整(conn):
    rows = [_row("600000", 1, close=10.0), _row("600519", 1, close=20.0)]
    rid, _ = _save(conn, "sg-good", rows)
    r = conn.execute("SELECT is_decision, run_status, tradable_count, no_data_ratio, "
                     "quote_has_trade_date FROM signal_run WHERE run_id = ?", (rid,)).fetchone()
    assert r["is_decision"] == 1 and r["run_status"] is None
    assert r["tradable_count"] == 2 and r["no_data_ratio"] == pytest.approx(0.0)
    assert r["quote_has_trade_date"] == 1
    assert store.latest_run(conn, DAY)["run_id"] == rid


def test_存量空壳可用mark_data_gap显式处置(conn):
    rows = [_row("600000", 1, close=10.0)]
    rid, _ = _save(conn, "sg-legacy", rows)
    assert store.latest_run(conn, DAY)["run_id"] == rid
    assert store.mark_data_gap(conn, rid, "盘前缓存空壳") is True
    r = conn.execute("SELECT run_status, is_decision, note FROM signal_run WHERE run_id = ?",
                     (rid,)).fetchone()
    assert r["run_status"] == "data_gap" and r["is_decision"] == 0
    assert "data_gap" in r["note"] and "盘前缓存空壳" in r["note"]
    assert store.latest_run(conn, DAY) is None
    assert store.mark_data_gap(conn, "不存在", "x") is False


# ---------------------------------------------------------------------------
# ② 有效性判据：阈值按当日名单行数 90%，空壳判红
# ---------------------------------------------------------------------------
def test_有效性判据_空壳判红(conn):
    rows = [_row("600000", 0, "NO_DATA")]
    _save(conn, "sg-shell2", rows)
    res = signal_health.evaluate(conn, DAY)
    assert res["ok"] is False
    assert res["tradable"] == 0
    # 空壳已被标 data_gap ⇒ latest_run 不选它 ⇒ 判红原因是「没有可用决策 run」
    assert any("决策 run" in x for x in res["reasons"])


def test_有效性判据_刚好过线判绿_差一行判红(conn):
    codes = ["60000%d" % i for i in range(10)]
    good = [_row(c, 1, close=10.0) for c in codes]
    _save(conn, "sg-9", good)
    store.save_quotes(conn, DAY, _qset(DAY, codes))

    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert res["threshold"] == 9           # ceil(0.9 × 10)
    assert res["ok"] is True

    # 再插一条不可交易的：9/10 仍等于阈值 9 → 仍绿；8/10 才红
    conn.execute("UPDATE signal_row SET tradable = 0, untradable_code = 'HALT' "
                 "WHERE run_id = 'sg-9' AND code = ?", (codes[0],))
    conn.commit()
    assert signal_health.evaluate(conn, DAY, cfg=SMALL)["ok"] is True
    conn.execute("UPDATE signal_row SET tradable = 0, untradable_code = 'HALT' "
                 "WHERE run_id = 'sg-9' AND code = ?", (codes[1],))
    conn.commit()
    assert signal_health.evaluate(conn, DAY, cfg=SMALL)["ok"] is False


def test_有效性判据_行情断供判红(conn):
    # 名单有票、但当日 signal_quote 一根都没有（close 全空）
    rows = [_row("600000", 1, close=10.0)]
    _save(conn, "sg-noquote", rows)
    res = signal_health.evaluate(conn, DAY)
    assert res["ok"] is False
    assert res["quoteCloseRows"] == 0
    assert any("signal_quote" in x for x in res["reasons"])


def test_有效性判据_无run判红(conn):
    res = signal_health.evaluate(conn, DAY)
    assert res["ok"] is False and res["runId"] is None


def test_有效性判据兼容裸sqlite连接(conn):
    """freshness_gate 用 sqlite3.connect（tuple 行），不能因连接类型误判 absent。

    2026-11-04 实测踩到：run["run_id"] 对 tuple 抛 TypeError → 源被记 absent → gate 变绿。
    """
    rows = [_row("600000", 1, close=10.0)]
    _save(conn, "sg-bare", rows)
    store.save_quotes(conn, DAY, _qset(DAY, [r["code"] for r in rows]))
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)   # store.connect 的 Row 连接
    assert res["ok"] is True

    path = conn.execute("PRAGMA database_list").fetchone()[2]
    bare = sqlite3.connect(path)                     # 裸连接：行是 tuple
    try:
        res2 = signal_health.evaluate(bare, DAY, cfg=SMALL)
    finally:
        bare.close()
    assert res2["ok"] is True and res2["runId"] == "sg-bare"


# ---------------------------------------------------------------------------
# ②b 池子无声缩水（2026-11-05）：分母换成意图池 + 绝对下限 + 日间缩水
# ---------------------------------------------------------------------------
def test_池缩水_10_27意图255只落33只判红(conn):
    """2026-10-27 实况：意图池 255、222 只取数失败、只落 33 行。旧判据 33/33 判绿。"""
    day = "2026-10-27"
    codes, rows = _pool_rows(255, tradable_n=33)
    _save(conn, "sg-1027", rows, day=day, intent=255)
    store.save_quotes(conn, day, _qset(day, codes[:33]))
    res = signal_health.evaluate(conn, day, cfg={})
    assert res["ok"] is False
    assert res["poolIntentCount"] == 255
    assert res["intentThreshold"] == 230          # ceil(0.9×255)
    assert res["tradable"] == 33
    assert any("意图池可交易覆盖 33/255" in x for x in res["reasons"])


def test_池缩水_11_03全量278判绿(conn):
    """2026-11-02 意图池 288 → 11-03 278（-3.5%），可交易 277/278，必须判绿。"""
    pday, tday = "2026-11-02", "2026-11-03"
    pcodes, prows = _pool_rows(288)
    _save(conn, "sg-1102", prows, day=pday, intent=288)
    store.save_quotes(conn, pday, _qset(pday, pcodes))
    codes, rows = _pool_rows(278)
    _save(conn, "sg-1103", rows, day=tday, intent=278)
    store.save_quotes(conn, tday, _qset(tday, codes))
    res = signal_health.evaluate(conn, tday, cfg={})
    assert res["ok"] is True
    assert res["poolIntentCount"] == 278 and res["prevIntentCount"] == 288
    assert res["shrinkRatio"] == pytest.approx(0.034722, abs=1e-5)   # 288→278，缩水 3.5%


def test_池缩水_11_04_272可交易278判绿(conn):
    """2026-11-04 实况：意图 278、可交易 272（97.8%），必须判绿。"""
    pday, tday = "2026-11-03", "2026-11-04"
    pcodes, prows = _pool_rows(278)
    _save(conn, "sg-1103b", prows, day=pday, intent=278)
    store.save_quotes(conn, pday, _qset(pday, pcodes))
    codes, rows = _pool_rows(278, tradable_n=272)
    _save(conn, "sg-1104", rows, day=tday, intent=278)
    store.save_quotes(conn, tday, _qset(tday, codes[:272]))
    res = signal_health.evaluate(conn, tday, cfg={})
    assert res["ok"] is True
    assert res["tradable"] == 272 and res["threshold"] == 251   # ceil(0.9×278)
    assert res["shrinkRatio"] == 0.0


def test_池缩水_10_30到11_02变大不误报(conn):
    """10-30 意图 255 → 11-02 288（+12.9%，变大不是缩水），不能误报。"""
    pday, tday = "2026-10-30", "2026-11-02"
    pcodes, prows = _pool_rows(255)
    _save(conn, "sg-1030", prows, day=pday, intent=255)
    store.save_quotes(conn, pday, _qset(pday, pcodes))
    codes, rows = _pool_rows(288, tradable_n=274)
    _save(conn, "sg-1102b", rows, day=tday, intent=288)
    store.save_quotes(conn, tday, _qset(tday, codes[:274]))
    res = signal_health.evaluate(conn, tday, cfg={})
    assert res["ok"] is True
    assert res["prevIntentCount"] == 255 and res["poolIntentCount"] == 288
    assert res["shrinkRatio"] < 0            # 变大（负缩水率）


def test_池缩水_构造278到190判红(conn):
    """构造用例：278 → 190（-31.7%），同时跌破绝对下限 200，必须判红。"""
    pday, tday = "2026-11-03", "2026-11-04"
    pcodes, prows = _pool_rows(278)
    _save(conn, "sg-1103c", prows, day=pday, intent=278)
    store.save_quotes(conn, pday, _qset(pday, pcodes))
    codes, rows = _pool_rows(190)
    _save(conn, "sg-1104c", rows, day=tday, intent=190)
    store.save_quotes(conn, tday, _qset(tday, codes))
    res = signal_health.evaluate(conn, tday, cfg={})
    assert res["ok"] is False
    assert res["poolIntentCount"] == 190
    assert any("绝对下限 200" in x for x in res["reasons"])
    assert any("日间缩水" in x for x in res["reasons"])
    # 可交易覆盖 190/190=100%，说明红是缩水/下限判据拦下的，不是覆盖率
    assert not any("意图池可交易覆盖" in x for x in res["reasons"])


def test_池缩水_旧run缺意图池字段按legacy判红(conn):
    """老 run 没有 pool_intent_count：降级用行数分母，但必须判红而不是静默放行。"""
    codes, rows = _pool_rows(10)
    _save(conn, "sg-legacy-intent", rows, intent=None)
    store.save_quotes(conn, DAY, _qset(DAY, codes))
    res = signal_health.evaluate(conn, DAY, cfg={})
    assert res["legacy"] is True and res["ok"] is False
    assert res["thresholdBasis"] == "row_count(legacy)"
    assert any("legacy" in x and "缺 pool_intent_count" in x for x in res["reasons"])


# ---------------------------------------------------------------------------
# ②b 名称表新鲜度（判据④）：ST 准入的输入，过期/空表都必须判红
#     这一段**故意覆盖** conn 夹具里的「新鲜」桩。
# ---------------------------------------------------------------------------
def _green_pool(conn):
    """造一个除名称表外全绿的当日场景（意图 10、可交易 10、行情齐）。"""
    codes, rows = _pool_rows(10)
    _save(conn, "sg-name", rows, intent=10)
    store.save_quotes(conn, DAY, _qset(DAY, codes))


def _name_status(monkeypatch, **kw):
    payload = {"ok": True, "asOf": "2026-11-13", "ageDays": 0, "count": 5579,
               "legacy": False, "note": "新鲜（夹具）"}
    payload.update(kw)
    monkeypatch.setattr(signal_health.nametable, "status", lambda *a, **k: payload)


def test_名称表过期判红(conn, monkeypatch):
    _green_pool(conn)
    _name_status(monkeypatch, ok=False, asOf="2026-09-11", ageDays=63,
                 note="过期：2026-09-11（63 天前，阈值 10 天）")
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert res["ok"] is False
    assert any("名称表不新鲜" in x for x in res["reasons"])
    assert res["nameTable"]["asOf"] == "2026-09-11"


def test_名称表空表也判红(conn, monkeypatch):
    """空表 + 新鲜时间戳：旧检查器判绿（count 只报不判），ST 挡门会整段失效。"""
    _green_pool(conn)
    _name_status(monkeypatch, ok=False, count=0, note="名称表是空的（0 只）")
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert res["ok"] is False
    assert any("名称表不新鲜" in x for x in res["reasons"])


def test_名称表判据起不来也判红(conn, monkeypatch):
    """判不了 ≠ 没问题：status 抛异常时必须红，不许静默放行。"""
    _green_pool(conn)

    def boom(*a, **k):
        raise OSError("名称表读不了")
    monkeypatch.setattr(signal_health.nametable, "status", boom)
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert res["ok"] is False
    assert res["nameTable"]["ok"] is False
    assert any("名称表不新鲜" in x for x in res["reasons"])


def test_名称表新鲜时不误报(conn, monkeypatch):
    """对照组：同一场景只把名称表换回新鲜，必须绿 —— 证明上面三条红的是名称表。"""
    _green_pool(conn)
    _name_status(monkeypatch)
    res = signal_health.evaluate(conn, DAY, cfg=SMALL)
    assert res["ok"] is True, res["reasons"]


# ---------------------------------------------------------------------------
# ③ freshness_gate：空壳库必须判红（用临时库/临时日志目录，不碰项目数据）
# ---------------------------------------------------------------------------
def _load_freshness_gate():
    spec = importlib.util.spec_from_file_location(
        "freshness_gate_under_test", ROOT / "tools" / "freshness_gate.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_freshness_gate_空壳库判红(tmp_path, monkeypatch):
    db = tmp_path / "quant_data.db"
    c = sqlite3.connect(str(db))
    store.init_schema(c)
    rows = [_row("600000", 0, "NO_DATA"), _row("600519", 0, "NO_DATA")]
    _save(c, "sg-shell3", rows)
    c.close()

    fg = _load_freshness_gate()
    monkeypatch.setattr(fg, "DB", db)
    monkeypatch.setattr(fg, "LOGS", tmp_path / "logs")
    monkeypatch.setattr(fg, "ROOT", tmp_path)
    (tmp_path / "data").mkdir()
    monkeypatch.setattr(sys, "argv", ["freshness_gate.py", "--date", DAY])
    assert fg.main() == 1


# ---------------------------------------------------------------------------
# ④ 缓存新鲜度：最后一根 bar 必须是交易日；盘前缓存不可复用
# ---------------------------------------------------------------------------
def test_盘前缓存被load_cache拒绝(tmp_path):
    codes = ["600000", "600519"]
    qs.save_cache(str(tmp_path), _qset(DAY, codes, last_bar=PREV))
    payload = json.loads((tmp_path / "quotes_20261104.json").read_text(encoding="utf-8"))
    assert payload["last_bar_date"] == PREV and payload["preopen"] is True
    assert qs.load_cache(str(tmp_path), DAY) is None


def test_当日缓存可复用(tmp_path):
    codes = ["600000", "600519"]
    qs.save_cache(str(tmp_path), _qset(DAY, codes, last_bar=DAY))
    cached = qs.load_cache(str(tmp_path), DAY)
    assert cached is not None and cached.trade_date == DAY


def test_老缓存没有preopen字段也按last_bar判(tmp_path):
    codes = ["600000"]
    qs.save_cache(str(tmp_path), _qset(DAY, codes, last_bar=PREV))
    path = tmp_path / "quotes_20261104.json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    payload.pop("preopen")                       # 模拟 2026-11-04 之前写下的老缓存
    path.write_text(json.dumps(payload), encoding="utf-8")
    assert qs.load_cache(str(tmp_path), DAY) is None


# ---------------------------------------------------------------------------
# ⑤ 每日备份：VACUUM INTO + 能打开/表数一致 + 保留 7 份
# ---------------------------------------------------------------------------
def _source_db(tmp_path):
    path = tmp_path / "src.db"
    c = sqlite3.connect(str(path))
    c.execute("CREATE TABLE a (x INTEGER)")
    c.execute("CREATE TABLE b (y TEXT)")
    c.execute("INSERT INTO a VALUES (1)")
    c.commit()
    c.close()
    return path


def test_备份成功且表数一致(tmp_path):
    src = _source_db(tmp_path)
    out = daily_backup.backup(str(src), str(tmp_path / "backup"))
    assert out["ok"] is True and out["tables"] == 2
    target = Path(out["path"])
    assert target.name.startswith("quant_data_") and target.exists()
    assert daily_backup.verify(str(target), 2)["ok"] is True


def test_同一天重复备份幂等(tmp_path):
    src = _source_db(tmp_path)
    first = daily_backup.backup(str(src), str(tmp_path / "backup"))
    second = daily_backup.backup(str(src), str(tmp_path / "backup"))
    assert first["ok"] and second["ok"] and second["reused"] is True
    assert second["path"] == first["path"]


def test_坏备份会被识别并重建(tmp_path):
    src = _source_db(tmp_path)
    bdir = tmp_path / "backup"
    bdir.mkdir()
    bad = bdir / "quant_data_20261104.db"
    bad.write_bytes(b"not a sqlite db")
    out = daily_backup.backup(str(src), str(bdir), day=DAY)
    assert out["ok"] is True
    assert daily_backup.verify(out["path"], 2)["ok"] is True
    # 坏文件不删，改名留证
    assert any(p.name.startswith("quant_data_20261104.invalid-") for p in bdir.iterdir())


def test_备份保留7份(tmp_path):
    bdir = tmp_path / "backup"
    bdir.mkdir()
    for i in range(1, 10):                       # 9 份旧备份
        (bdir / ("quant_data_2026100%d.db" % i)).write_bytes(b"x")
    dropped = daily_backup._prune(bdir, 7, [])
    assert len(dropped) == 2
    assert len(list(bdir.glob("quant_data_2026*.db"))) == 7
    assert not (bdir / "quant_data_20261001.db").exists()
