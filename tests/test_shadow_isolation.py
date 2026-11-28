# -*- coding: utf-8 -*-
"""红线回归（2026-11-05）：影子全量绝不能把池口径偷偷改大。

背景：`pool_registry._codes_daily` 读的是 `signal_quote` 最新信号日的**全部代码**。
一旦把全市场 4,344 行写进 signal_quote，authority 会从 278 变成 4,339 —— 等于
「双轨」自己切了口径，还没人知道。所以影子数据必须落在 shadow_quote，
本测试用实测断言锁住：
  1. 影子写 120 只（其中 2 只在生产池里）后，signal_quote 行数不变；
  2. `_codes_daily` 仍然只返回生产池那 278 只（集合完全一致）；
  3. 影子不改 latest_run（仍指向生产决策 run）；
  4. shadow_run 的 is_shadow=1 / is_decision=0 / decision_mode=shadow_full。
"""
import os
import sys
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "data"))

import pool_registry                     # noqa: E402
import shadow_pool as sp                 # noqa: E402
import signal_store as store             # noqa: E402

DAY = "2026-11-05"


def _bar(code, day, name=""):
    return types.SimpleNamespace(date=day, code=code, name=name, open=10.0, high=10.5,
                                 low=9.8, close=10.2, volume=1000.0, amount=10200.0)


def _mk_db(tmp_path):
    conn = store.connect(str(tmp_path / "q.db"))
    store.init_schema(conn)
    # 生产 run：278 只，is_decision=1（模拟 15:35 那次）
    conn.execute(
        "INSERT INTO signal_run (run_id, trade_date, created_at, signal_version, "
        "data_version_tag, data_source, is_realtime, fingerprint, config_fingerprint, "
        "is_decision, pool_intent_count, universe_size, row_count, tradable_count, "
        "run_status, decision_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("sg-prod-278", DAY, DAY + "T15:35:42", "signal-0.1.0", "dv-prod", "sina:realtime",
         1, "fp-prod", "cfg-prod", 1, 278, 278, 278, 278, None, "filter"))
    codes = ["6%05d" % i for i in range(278)]
    conn.executemany(
        "INSERT INTO signal_quote (trade_date, code, name, open, high, low, close, "
        "volume, amount, run_id, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        [(DAY, c, "N" + c, 10.0, 10.5, 9.8, 10.2, 1000.0, 10200.0, "sg-prod-278",
          "sina", DAY + "T15:36:00") for c in codes])
    conn.commit()
    return conn, codes


def test_shadow_quotes_isolated_and_authority_unchanged(tmp_path, monkeypatch):
    conn, prod_codes = _mk_db(tmp_path)
    # 影子目标池：120 只，故意混入 2 只生产池里的票
    shadow_codes = ["3%05d" % i for i in range(118)] + prod_codes[:2]
    bars = {c: [_bar(c, DAY)] for c in shadow_codes}
    spot = [{"code": c, "name": "N" + c, "trade": "10", "settlement": "10"}
            for c in shadow_codes]
    stats = {"fail_reasons": {}, "fail_sample": []}

    monkeypatch.setattr(sp, "fetch_spot_snapshot", lambda *a, **k: spot)
    monkeypatch.setattr(sp, "_fetch_codes", lambda *a, **k: (bars, {}, stats))

    sq_before = conn.execute("SELECT COUNT(*) FROM signal_quote").fetchone()[0]
    daily_before, _, _ = pool_registry._codes_daily(conn, DAY)
    run_before = store.latest_run(conn, DAY)
    assert len(daily_before) == 278
    assert run_before["run_id"] == "sg-prod-278"

    res = sp.run_shadow(conn, trade_date=DAY, cfg={}, cache_dir=str(tmp_path / "cache"),
                        with_adj=False)
    assert res["poolIntentCount"] == 120
    assert res["codesOk"] == 120
    assert res["quoteRows"] == 120

    # ---- 红线断言：signal_quote 零新增、日更池集合不变 ----
    sq_after = conn.execute("SELECT COUNT(*) FROM signal_quote").fetchone()[0]
    assert sq_after == sq_before == 278
    daily_after, _, day_after = pool_registry._codes_daily(conn, DAY)
    assert sorted(daily_after) == sorted(prod_codes)
    assert len(daily_after) == 278
    assert day_after == DAY

    # ---- latest_run 仍指向生产决策 run ----
    run_after = store.latest_run(conn, DAY)
    assert run_after["run_id"] == "sg-prod-278"
    assert int(run_after["is_decision"]) == 1

    # ---- 影子表自身：120 行、有 is_shadow 标记、不占决策位 ----
    assert conn.execute("SELECT COUNT(*) FROM shadow_quote").fetchone()[0] == 120
    row = conn.execute("SELECT * FROM shadow_run WHERE shadow_id=?",
                       (res["shadowId"],)).fetchone()
    assert row["is_shadow"] == 1 and row["is_decision"] == 0
    assert row["decision_mode"] == sp.DECISION_MODE == "shadow_full"


def test_shadow_rerun_same_day_updates_not_duplicates(tmp_path):
    conn, _ = _mk_db(tmp_path)
    sp.ensure_schema(conn)
    bars = {c: [_bar(c, DAY)] for c in ["300001", "300002"]}
    sp.save_shadow_quotes(conn, DAY, bars, {c: "sina" for c in bars}, "sf-a")
    sp.save_shadow_quotes(conn, DAY, bars, {c: "sina" for c in bars}, "sf-b")
    assert conn.execute("SELECT COUNT(*) FROM shadow_quote").fetchone()[0] == 2
    assert conn.execute(
        "SELECT COUNT(DISTINCT shadow_id) FROM shadow_quote").fetchone()[0] == 1


def test_target_pool_rules():
    rows = [
        {"code": "600519", "name": "贵州茅台", "trade": "1400", "settlement": "1400"},
        {"code": "000001", "name": "平安银行", "trade": "11.2", "settlement": "11.2"},
        {"code": "688981", "name": "中芯国际", "trade": "80", "settlement": "80"},
        {"code": "830799", "name": "艾融软件", "trade": "20", "settlement": "20"},
        {"code": "000972", "name": "ST中基", "trade": "3", "settlement": "3"},
        {"code": "600363", "name": "ST联光", "trade": "9", "settlement": "9"},
        {"code": "301001", "name": "凯淳股份", "trade": "0", "settlement": "0"},
    ]
    codes, names, dropped, total = sp.build_target_pool(rows)
    assert total == 7
    assert dropped == {"北交所": 1, "科创板": 1, "ST": 2, "高价": 1}
    # 停牌（trade=0）用 settlement=0 → 通过价格闸；只剩它和平安银行
    assert codes == ["000001", "301001"]
    assert names["000001"] == "平安银行"
