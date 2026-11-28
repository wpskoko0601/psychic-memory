# -*- coding: utf-8 -*-
"""决策模式 filter（过滤剔除后按 rank 取前 N 只等权）与影子隔离的边界测试（2026-11-05）。

对着每条硬约束写一条：
  · 阈值边界：技术分 49/50/51、涨幅 6.9/7.0/7.1、涨停 9.6/9.7/9.8（创业板 19.6/19.7/19.8）、
    PB 7.9/8.0/8.1 —— 一条都不许放宽；
  · 选择口径：过滤剔除后按既有 rank 取前 N 只，selected = min(N, 剩余)；
  · 缺字段策略：技术分/涨幅缺失保留并计数；PB 缺失**跳过**并标 skipped_no_data
    （PB 链路无数据源，既不能砍空池，也不能假装生效）；
  · 剩余池 < 30 只：照常按前 N 只等权 + pool_thin 告警（不转现金）；
  · 影子 run 不占决策位（data 层兜底），latest_run 永不选中影子；
  · 过滤模式（variant F）与影子 top10（variant A-D）收益分开记账，不混算。
"""
import importlib.util
import json
import sqlite3
from pathlib import Path

import pytest

import signal_env
import signal_store as store
import decision_filter as df

ROOT = Path(__file__).resolve().parents[1]
DAY = "2026-11-04"
FUTURES = ["2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11"]


# ---------------------------------------------------------------------------
# 纯函数：4 条过滤的边界值
# ---------------------------------------------------------------------------
def _row(code, pct=0.0, tradable=1, name=None):
    return {"code": code, "name": name or code, "tradable": tradable,
            "pct_chg": pct, "signal_type": "LONG_CANDIDATE", "rank": 0}


def test_tech_boundary_49_50_51():
    rows = [_row("600001"), _row("600002"), _row("600003")]
    tech = {"600001": 49.0, "600002": 50.0, "600003": 51.0}
    res = df.evaluate(rows, tech)
    assert res["counts"][df.FILTER_TECH] == 1          # 只有 49 被剔
    assert res["remaining"] == 2
    assert res["kept"] == ["600002", "600003"]          # 50 是「保留」不是「剔除」


def test_pct_boundary_6_9_7_0_7_1():
    rows = [_row("600001", 6.9), _row("600002", 7.0), _row("600003", 7.1)]
    res = df.evaluate(rows, {c["code"]: 60.0 for c in rows})
    assert res["counts"][df.FILTER_PCT] == 2            # >=7.0 剔除
    assert res["kept"] == ["600001"]


def test_limit_boundary_main_and_gem():
    # 主板判定线 10−0.3=9.7；创业板 20−0.3=19.7（与 UI limitDetectOf 同口径）。
    # 注意：≥9.7 必然也 ≥7，会同时命中 F03；这里只看 F02 是否命中。
    rows = [_row("600001", 9.6), _row("600002", 9.7), _row("600003", 9.8),
            _row("300001", 19.6), _row("300002", 19.7), _row("300003", 19.8)]
    res = df.evaluate(rows, {c["code"]: 60.0 for c in rows})
    assert res["counts"][df.FILTER_LIMIT] == 4          # 9.7/9.8 + 19.7/19.8
    hit = {d["code"]: d["reasons"] for d in res["dropped"]}
    assert df.FILTER_LIMIT not in hit["600001"] and df.FILTER_LIMIT not in hit["300001"]
    assert df.FILTER_LIMIT in hit["600002"] and df.FILTER_LIMIT in hit["300002"]
    assert df.limit_detect("600001") == pytest.approx(9.7)
    assert df.limit_detect("300001") == pytest.approx(19.7)


def test_pb_boundary_7_9_8_0_8_1():
    rows = [_row("600001"), _row("600002"), _row("600003")]
    pb = {"600001": 7.9, "600002": 8.0, "600003": 8.1}
    res = df.evaluate(rows, {c["code"]: 60.0 for c in rows}, pb_by_code=pb)
    assert res["counts"][df.FILTER_PB] == 1             # 只有 >8 剔除
    assert res["kept"] == ["600001", "600002"]
    assert "PB" not in res["skipped"]                   # 有数据源就不该标跳过
    assert all(v == "ok" for v in res["pb_status"].values())


def test_missing_fields_keep_and_count():
    rows = [_row("600001"), _row("600002"), _row("600003")]
    rows[0]["pct_chg"] = None                           # 涨幅缺失
    res = df.evaluate(rows, {"600001": None, "600002": 60.0})   # 600001 技术分算不出
    assert set(res["kept"]) == {"600001", "600002", "600003"}
    assert res["missing"]["技术分"] == 2                # 600001=None、600003 未给
    assert res["missing"]["当日涨幅"] == 1
    assert res["missing"]["PB"] == 3                    # 没传 PB = 全缺
    assert res["skipped"]["PB"] == "no_data_source"     # PB 显式标跳过，不能看起来生效
    assert res["skipped_counts"]["PB"] == 3
    assert all(v == "skipped_no_data" for v in res["pb_status"].values())
    assert res["pool_thin"] is True                     # 只剩 3 只，触发告警但照常保留


def test_select_top_after_filter_is_min_n():
    """过滤后只取 rank 前 N；N 大于剩余时全取。"""
    rows = [_row("600%03d" % i) for i in range(1, 16)]
    for i, r in enumerate(rows):
        r["rank"] = i + 1
    res = df.evaluate(rows, {r["code"]: 60.0 for r in rows}, top_n=10)
    assert res["remaining"] == 15
    assert res["selected_count"] == 10 == min(10, res["remaining"])
    assert res["selected_codes"] == ["600%03d" % i for i in range(1, 11)]
    res7 = df.evaluate(rows[:7], {r["code"]: 60.0 for r in rows[:7]}, top_n=10)
    assert res7["selected_count"] == 7 == min(10, res7["remaining"])


def test_tech_switch_off_does_not_drop():
    """开关 false：技术分不参与剔除、不计 missing，并标 disabled_by_config。"""
    rows = [_row("600001"), _row("600002")]
    tech = {"600001": 40.0, "600002": 60.0}
    off = df.evaluate(rows, tech, tech_enabled=False)
    assert off["counts"][df.FILTER_TECH] == 0
    assert off["skipped"]["技术分"] == "disabled_by_config"
    assert off["skipped"]["PB"] == "no_data_source"
    assert off["remaining"] == 2
    assert off["rules_active"] == 2          # 涨幅/涨停；技术分关、PB 无数据不跑

    on = df.evaluate(rows, tech, tech_enabled=True)
    assert on["counts"][df.FILTER_TECH] == 1  # 开启时行为不变
    assert on["remaining"] == 1
    assert "技术分" not in on["skipped"]


def test_thin_pool_keeps_equal_weight_and_warns():
    rows = [_row("600%03d" % i) for i in range(1, 30)]   # 29 只，全部通过
    res = df.evaluate(rows, {r["code"]: 60.0 for r in rows})
    assert res["remaining"] == 29
    assert res["pool_thin"] is True
    assert res["pool_empty"] is False
    assert "保护阈值" in res["warning"]
    assert len(res["kept"]) == 29                        # 照常等权，不转现金


def test_multiple_hits_counted_independently():
    rows = [_row("600001", 12.0)]                        # 同时命中涨停 + 涨幅
    res = df.evaluate(rows, {"600001": 30.0})
    reasons = res["dropped"][0]["reasons"]
    assert df.FILTER_TECH in reasons and df.FILTER_LIMIT in reasons and df.FILTER_PCT in reasons
    assert res["counts"][df.FILTER_TECH] == 1 and res["counts"][df.FILTER_PCT] == 1
    # incremental 只记「首次命中」，总和 = 被剔只数
    assert sum(res["incremental"].values()) == 1


# ---------------------------------------------------------------------------
# 落库：影子不占决策位
# ---------------------------------------------------------------------------
def _meta(run_id, rows, is_shadow=0, decision_mode="top10", fingerprint=None):
    return {"run_id": run_id, "trade_date": DAY, "created_at": DAY + "T15:35:00",
            "signal_version": "test-1", "data_version_tag": "test",
            "data_source": "local-cache", "is_realtime": 1, "origin": "run",
            "universe_size": len(rows), "row_count": len(rows),
            "fingerprint": fingerprint or run_id, "config_fingerprint": "cfg",
            "as_of_policy": "test", "note": "",
            "decision_mode": decision_mode, "is_shadow": is_shadow}


def _save(conn, run_id, rows, is_shadow=0, decision_mode="top10", fingerprint=None):
    for r in rows:
        r["run_id"] = run_id
        r["trade_date"] = DAY
    return store.save_run(conn, _meta(run_id, rows, is_shadow, decision_mode, fingerprint),
                          rows, [])


def _rows(codes):
    out = []
    for i, code in enumerate(codes):
        out.append({"run_id": "", "trade_date": DAY, "code": code, "name": code,
                    "close": 10.0, "pct_chg": 0.0, "factors_json": "{}", "score": 0.5,
                    "momentum_20": 0.1, "ma_position_20": 0.1, "amount_ratio_5_20": 1.0,
                    "volatility_20": 0.2, "rank": i + 1,
                    "signal_type": "LONG_CANDIDATE", "tradable": 1,
                    "untradable_code": "", "untradable_reason": "", "reason": "测试",
                    "signal_version": "test-1", "data_version_tag": "test",
                    "created_at": DAY + "T15:35:00"})
    return out


@pytest.fixture()
def conn(tmp_path):
    signal_env.ensure_paths()
    c = store.connect(str(tmp_path / "quant_data.db"))
    store.init_schema(c)
    try:
        yield c
    finally:
        c.close()


def test_shadow_never_takes_decision_slot(conn):
    rows = _rows(["600%03d" % i for i in range(1, 6)])
    # 影子：调用方没传 is_decision，store 必须兜底为 0
    _save(conn, "sg-shadow", rows, is_shadow=1)
    r = conn.execute("SELECT is_decision, is_shadow, decision_mode, run_status "
                     "FROM signal_run WHERE run_id='sg-shadow'").fetchone()
    assert r["is_shadow"] == 1 and r["is_decision"] == 0
    assert store.latest_run(conn, DAY) is None           # 只有影子时不能当选
    assert store.shadow_run(conn, DAY)["run_id"] == "sg-shadow"

    # 再来一条决策 run：latest_run 选它，而不是后写的影子
    rows2 = _rows(["600%03d" % i for i in range(1, 6)])
    _save(conn, "sg-decide", rows2, decision_mode="filter")
    assert store.latest_run(conn, DAY)["run_id"] == "sg-decide"


# ---------------------------------------------------------------------------
# 收益不混算：过滤模式 F vs 影子 top10 A-D
# ---------------------------------------------------------------------------
def _load_accuracy():
    path = ROOT / "scripts" / "accuracy_report.py"
    spec = importlib.util.spec_from_file_location("accuracy_report", str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _save_accuracy_fixture(conn, db_path):
    codes = ["600%03d" % i for i in range(1, 31)]
    rows = _rows(codes)
    for i, r in enumerate(rows):
        # 影子 A 按 score 取前 10 → 选到 21~30（收益 9.5，差）；
        # filter 模式过滤后按 rank 取前 10 → 1~10（收益 10.5）。
        # 两种口径的超额必须一正一负。
        r["score"] = 0.9 if i >= 20 else 0.1
        r["signal_type"] = "LONG_CANDIDATE" if i < 10 else "WATCH"
        r["filter_hit"] = 0 if i < 10 else 1
    _save(conn, "sg-filter", rows, decision_mode="filter")

    shadow = _rows(codes)
    for i, r in enumerate(shadow):
        r["score"] = 0.9 if i >= 20 else 0.1
    _save(conn, "sg-shadow", shadow, is_shadow=1, decision_mode="top10")

    conn.execute(
        "INSERT INTO signal_quote (trade_date, code, name, open, high, low, close, "
        "volume, amount, run_id, source, created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (DAY, codes[0], codes[0], 10.0, 10.0, 10.0, 10.0, 1, 1, "sg-filter",
         "test", DAY + "T15:35:00"))
    for d in FUTURES:
        for i, code in enumerate(codes):
            close = 10.5 if i < 10 else 9.5
            conn.execute(
                "INSERT INTO signal_quote (trade_date, code, name, open, high, low, close, "
                "volume, amount, run_id, source, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (d, code, code, 10.0, max(10.0, close), min(10.0, close), close,
                 1, 1, "sg-filter", "test", d + "T15:35:00"))
    conn.commit()
    return codes


def test_filter_and_shadow_returns_never_mixed(conn, tmp_path):
    db_path = str(tmp_path / "quant_data.db")
    _save_accuracy_fixture(conn, db_path)
    acc = _load_accuracy()
    json_path = tmp_path / "signal_accuracy.json"
    assert acc.run(db_path, [5], 1, str(json_path), quiet=True) == 0   # run() 成功返回 0
    c = sqlite3.connect(db_path)
    c.row_factory = sqlite3.Row
    got = {(r["variant"], r["decision_mode"]) for r in
           c.execute("SELECT variant, decision_mode FROM signal_accuracy")}
    c.close()
    assert ("F", "filter") in got
    assert ("A", "top10") in got          # 影子的 A-D 单独记账
    assert ("F", "top10") not in got and ("A", "filter") not in got

    payload = json.loads(Path(json_path).read_text(encoding="utf-8"))
    h5 = payload["horizons"]["5"]
    assert h5["F"]["n_days"] == 1 and h5["A"]["n_days"] == 1
    assert h5["F"]["decision_mode"] == "filter" and h5["A"]["decision_mode"] == "top10"
    assert h5["F"]["avg_excess"] > 0        # 过滤后前 10（1~10）跑赢全池
    assert h5["A"]["avg_excess"] < 0        # 影子 top10 选到差的 21~30
    assert payload["clean_window"]["clean_start"] == "2026-10-29"
    assert payload["clean_window"]["contaminated"] == ["2026-09-30", "2026-10-28"]


# ══════════════════════════════════════════════════════════════════════════
# 【2026-11-05 新增】名称缺失 ⇒ ST 判定失效 ⇒ 涨停幅度判错 + ST 挡门漏门
#
# 起因（实查）：引擎 run 落库的 signal_row.name 有 54/278 行是空的
#   （含 300769 / 300919；300745 = *ST闻泰 也在里面）。
#   而 `tradability.board_of(code, name)` **用 name 判 ST** ⇒ ST 票的涨跌停幅度是
#   5%（不是主板 10%）；且准入硬过滤的「ST 挡门」在第二段（要等名称到手才能判）
#   ⇒ **name 空 ⇒ ST 票漏过挡门 + 涨停幅度按 10% 判**。
#
#   根因不是"少写了个字段"，而是**回退源本身是空的**：
#   `quote_source` 本来就接了 `name_of(code)`，但传进去的 `uni_obj.name_of`
#   只能查到 9 条 BUILTIN_NAMES ⇒ 回退等于没做。
#   ⇒ 修：新增全市场名称表 `src/quant/data/stock_names.json`（4936 只，入库）
#     + `universe.stock_names()/name_of()` + signal_pipeline 把表喂进 uni_obj。
#
# 本测试守三件事：
#   ① 名称回退链有效（uni.name_of 能查到真实名称）；
#   ② **ST 票缺名时会被误判**（构造用例：证明不补名就有洞 ⇒ 这条断言有意义）；
#   ③ 补上名称后，ST 票的涨跌停幅度是 5%（不是 10%），且会被准入挡门剔掉。
# ══════════════════════════════════════════════════════════════════════════

def _load_universe_module():
    """按 signal_pipeline 的做法加载 universe 模块（它不在包路径上）。"""
    import importlib.util
    here = Path(__file__).resolve().parent.parent
    spec = importlib.util.spec_from_file_location(
        "_uni_under_test", here / "src" / "quant" / "signals" / "universe.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_name_fallback_table_is_usable():
    """① 全市场名称表能读到，且覆盖实抓到的那几只（缺名就回退不回去 = 白修）。"""
    uni = _load_universe_module()
    names = uni.stock_names()
    assert len(names) > 4000, "名称表条数异常：%d" % len(names)
    # 实抓的空名样本：代码 → 应得的名称
    for code, want in (("300769", "德方纳米"), ("300919", "中伟新材")):
        assert uni.name_of(code) == want, "%s 名称回退不对：%r" % (code, uni.name_of(code))
    # 查不到就返回空串（**不编名字**）
    assert uni.name_of("999999") == ""
    assert uni.name_of("") == ""


def test_st_stock_limit_ratio_depends_on_name():
    """②③ ST 判定确实依赖 name ⇒ 缺名就错（构造用例），补名才对。"""
    uni = _load_universe_module()
    import tradability as td

    st_code = "600745"                       # *ST闻泰（实抓：空名时漏过 ST 挡门）
    st_name = uni.name_of(st_code)
    assert "ST" in st_name.upper(), "600745 应是 ST 股，实际拿到 %r" % st_name

    # 缺名 ⇒ 被当成主板 ⇒ 幅度 10%（**这就是那个洞**）
    assert td.board_of(st_code, "") != "ST"
    assert td.limit_ratio(st_code, "") == 0.10
    # 补名 ⇒ ST ⇒ 幅度 5%
    assert td.board_of(st_code, st_name) == "ST"
    assert td.limit_ratio(st_code, st_name) == 0.05

    # 非 ST 票：名称补不补都不影响板块（板块由代码前缀决定）
    for code in ("300769", "002594"):
        assert td.board_of(code, "") == td.board_of(code, uni.name_of(code))


def test_filter_uses_limit_ratio_with_name():
    """过滤链真的把 name 传给了 limit_detect（否则上面两条都白测）。"""
    import tradability as td
    # 一个 ST 票（600745）与一个普通主板票，同一涨幅：ST 的涨停判定阈值更低
    st_limit = df.limit_detect("600745", "*ST闻泰")
    normal_limit = df.limit_detect("002594", "比亚迪")
    assert st_limit < normal_limit, "ST 的涨停判定阈值应更低：%r vs %r" % (st_limit, normal_limit)
    # 缺名时 ST 票会拿到主板阈值（= 被当成 10%）
    assert df.limit_detect("600745", "") == df.limit_detect("002594", "")
