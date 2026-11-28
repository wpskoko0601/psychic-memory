# -*- coding: utf-8 -*-
"""名称表：格式兼容 / 新鲜度判定 / 写后读回（2026-11-05）。"""
import json

import pytest

import universe as uni
from quant.data import stock_name_table as snt


def _write(path, payload):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)


def test_status_legacy_flat_is_red(tmp_path):
    p = str(tmp_path / "stock_names.json")
    _write(p, {"600519": "贵州茅台", "000001": "平安银行"})
    st = snt.status(path=p, today="2026-11-05")
    assert st["ok"] is False and st["legacy"] is True
    assert "旧格式" in st["note"]


def test_status_fresh_and_stale(tmp_path):
    p = str(tmp_path / "stock_names.json")
    payload = snt.build_payload({"600519": "贵州茅台"}, as_of="2026-11-05")
    snt.write_payload(payload, path=p)
    assert snt.status(path=p, today="2026-11-05")["ok"] is True
    assert snt.status(path=p, today="2026-11-13")["ok"] is True     # 8 天，仍新鲜
    assert snt.status(path=p, today="2026-11-20")["ok"] is False    # 15 天 ⇒ 红


def test_status_threshold_reason(tmp_path):
    """阈值 10 天：覆盖最长连休（春节/国庆 9~10 天），又不会漏掉一整批 ST 变更。"""
    assert snt.MAX_AGE_DAYS == 10
    p = str(tmp_path / "stock_names.json")
    snt.write_payload(snt.build_payload({"600519": "贵州茅台"}, as_of="2026-11-05"), path=p)
    assert snt.status(path=p, today="2026-11-15")["ok"] is True      # 第 10 天
    assert snt.status(path=p, today="2026-11-16")["ok"] is False     # 第 11 天


def test_write_read_back_roundtrip(tmp_path):
    p = str(tmp_path / "stock_names.json")
    names = {"000972": "*ST中基", "600519": "贵州茅台"}
    snt.write_payload(snt.build_payload(names, as_of="2026-11-05"), path=p)
    meta, back = snt.load_payload(p)
    assert back == names and meta["count"] == 2 and meta["as_of"] == "2026-11-05"
    assert not any("\ufffd" in n for n in back.values())


def test_st_rule_matches_universe():
    assert snt._is_st_name("*ST中基") is True
    assert snt._is_st_name("ST联光") is True
    assert snt._is_st_name("退市海润") is True
    assert snt._is_st_name("贵州茅台") is False


def test_universe_reads_new_format(tmp_path, monkeypatch):
    p = str(tmp_path / "stock_names.json")
    snt.write_payload(snt.build_payload({"600519": "贵州茅台"}), path=p)
    monkeypatch.setattr(uni, "_STOCK_NAMES_PATH", p)
    monkeypatch.setattr(uni, "_STOCK_NAMES", None)
    assert uni.stock_names() == {"600519": "贵州茅台"}
    assert uni.name_of("600519") == "贵州茅台"
    monkeypatch.setattr(uni, "_STOCK_NAMES", None)          # 不污染其它测试的懒加载


# ---------------------------------------------------------------------------
# 2026-11-13 补：时间戳新鲜但**内容不可用**的表，旧检查器一律判绿。
# 实测四种构造（见 .tmp/caliber_20261113/name_table_dead_criteria.py）：
#   names={} 谎报 count=5579 / names={} count=0  → status.ok=True（死判据：count 只报不判）
#   names=[...] / 只剩 _meta                      → 被当扁平表解析成 {'_meta': '<JSON文本>'}
# 后果不是少几只名称，而是 universe.stock_names() 给出空表或假表 ⇒ name 为空
# ⇒ ST 挡门整段失效，而 signal_health 判据④ 仍说名称表新鲜。
# ---------------------------------------------------------------------------
FRESH = "2026-11-12"
TODAY = "2026-11-13"


def _payload(names, count=None, as_of=FRESH):
    meta = {"as_of": as_of, "updated_at": as_of + "T17:00:00",
            "count": len(names) if count is None else count,
            "source": snt.SOURCE, "generator": snt.GENERATOR}
    return {"_meta": meta, "names": names}


def test_空表配新鲜时间戳必须判红(tmp_path):
    p = str(tmp_path / "stock_names.json")
    _write(p, _payload({}, count=5579))
    st = snt.status(path=p, today=TODAY)
    assert st["ok"] is False
    assert st["count"] == 0
    assert "空" in st["note"]


def test_空表count也是0仍判红(tmp_path):
    """自洽的空表也是空表：count 对得上不代表有名称可判。"""
    p = str(tmp_path / "stock_names.json")
    _write(p, _payload({}))
    assert snt.status(path=p, today=TODAY)["ok"] is False


def test_count不自洽必须判红(tmp_path):
    """写入时记了 5579，读出只有 2 只 ⇒ 内容被截断/改写。"""
    p = str(tmp_path / "stock_names.json")
    _write(p, _payload({"600519": "贵州茅台", "000001": "平安银行"}, count=5579))
    st = snt.status(path=p, today=TODAY)
    assert st["ok"] is False
    assert "不自洽" in st["note"]


def test_count不是整数判红(tmp_path):
    p = str(tmp_path / "stock_names.json")
    _write(p, _payload({"600519": "贵州茅台"}, count="很多"))
    st = snt.status(path=p, today=TODAY)
    assert st["ok"] is False
    assert "count" in st["note"]


def test_count自洽的小表仍判绿(tmp_path):
    """对照组：用自洽而不是绝对下限，就是为了不误杀自检/夹具的小表。"""
    p = str(tmp_path / "stock_names.json")
    _write(p, _payload({"600519": "贵州茅台"}))
    assert snt.status(path=p, today=TODAY)["ok"] is True


@pytest.mark.parametrize("payload", [
    {"_meta": {"as_of": FRESH, "count": 1}, "names": ["600519"]},   # names 类型错
    {"_meta": {"as_of": FRESH, "count": 5579}},                     # names 键丢失
])
def test_新版格式坏了不许退化成扁平表(tmp_path, payload):
    p = str(tmp_path / "stock_names.json")
    _write(p, payload)
    with pytest.raises(ValueError):
        snt.load_payload(p)
    assert snt.status(path=p, today=TODAY)["ok"] is False


@pytest.mark.parametrize("payload", [
    {"_meta": {"as_of": FRESH, "count": 1}, "names": ["600519"]},
    {"_meta": {"as_of": FRESH, "count": 5579}},
    {"_meta": {"as_of": FRESH, "count": 5579}, "names": {}},
])
def test_universe不会把_meta当成一只股票(tmp_path, monkeypatch, payload):
    """universe 与检查器同一口径：坏文件 ⇒ 空表（并由 status 判红），不产假名称。"""
    p = str(tmp_path / "stock_names.json")
    _write(p, payload)
    monkeypatch.setattr(uni, "_STOCK_NAMES_PATH", p)
    monkeypatch.setattr(uni, "_STOCK_NAMES", None)
    try:
        names = uni.stock_names()
        assert names == {}
        assert "_meta" not in names
        assert uni.name_of("600519") == ""
    finally:
        monkeypatch.setattr(uni, "_STOCK_NAMES", None)


def test_universe与检查器口径一致(tmp_path, monkeypatch):
    """同一份坏文件：universe 给空表，status 必须判红 —— 不许一边失效一边报绿。"""
    p = str(tmp_path / "stock_names.json")
    _write(p, _payload({}, count=5579))
    monkeypatch.setattr(uni, "_STOCK_NAMES_PATH", p)
    monkeypatch.setattr(uni, "_STOCK_NAMES", None)
    try:
        assert uni.stock_names() == {}
        assert snt.status(path=p, today=TODAY)["ok"] is False
    finally:
        monkeypatch.setattr(uni, "_STOCK_NAMES", None)


def test_旧扁平格式仍按legacy判红(tmp_path):
    """严格化新版解析不能顺手把真正的旧扁平表也判成损坏。"""
    p = str(tmp_path / "stock_names.json")
    _write(p, {"600519": "贵州茅台", "000001": "平安银行"})
    meta, names = snt.load_payload(p)
    assert meta == {} and len(names) == 2
    st = snt.status(path=p, today=TODAY)
    assert st["ok"] is False and st["legacy"] is True
