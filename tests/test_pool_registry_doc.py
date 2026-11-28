# -*- coding: utf-8 -*-
"""池注册表自述不许漂 + 全 A 总量拿不到就说拿不到（2026-11-13）。

对着的两个真实缺陷
------------------
① `pool_registry` 的铁律 2 写着「每个池的 size 是实测出来的，不是写死的常量」，
   但它自己的模块 docstring 与 `POOL_DISPLAY.desc` 里就写死了只数：
   docstring 停在 4935/4716/278，desc 写 4,937，而 2026-11-13 实测是
   display 4936 / research 4721 / daily=authority 277。文档自己先漂了，
   而 desc 会被报告读走 ⇒ 漂的数字继续往外传。
   ⚠️ 那个 4935 本身也是错的：它出自本模块漏数首行的计数器（见下方 off-by-one 回归），
   真值 4936，stockList.ts 表头一直是对的。**拿有缺陷的量具去校正文档，只会把缺陷写进文档。**
   顺带：docstring 把展示池说成「新浪 hs_a 全量拉取」，实际是前端静态
   stockList.ts（不含科创板/北交所，不是全 A）；role 表把 daily 当 role，
   代码里 `POOL_DAILY["role"]` 实为 `live`。

② `measure_market_total` 在计数端点失败时把 `raw` 回落成 `len(seen)` ——
   那是分页截断后的**下界**（单页上限 4000），而 `pool_registry._market_total`
   只看 `raw`、不看 `complete`，于是把它当「全 A 实测」写进展示池注里的「差 N 只」。

零网络：_get / fetch_page 全部打桩。零生产写入：只跑 --dry-run。
"""
import json
import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for p in (ROOT / "src", ROOT / "tools"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from quant.data import pool_registry as pr          # noqa: E402
import measure_market_total as mt                   # noqa: E402


# ------------------------------------------- ① 定义里不许写死只数

def test_池定义不含写死的只数():
    """铁律 2：size 实测。desc/source/title 里出现 4~5 位数字就是第二份口径。"""
    pat = re.compile(r"\d{4,5}")
    for pid, meta in pr.POOL_META.items():
        for field in ("title", "source", "desc"):
            txt = str(meta.get(field) or "")
            assert not pat.search(txt), "%s.%s 写死了只数：%s" % (pid, field, txt)


def test_日更池的role是live而不是daily():
    """docstring 旧 role 表把 pool_id 当 role；--check 白名单认的是 live。"""
    assert pr.POOL_META[pr.POOL_DAILY]["role"] == "live"
    assert pr.POOL_META[pr.POOL_AUTHORITY]["role"] == "authority"
    assert pr.POOL_META[pr.POOL_DISPLAY]["is_decision_input"] == 0
    assert pr.POOL_META[pr.POOL_RESEARCH]["is_decision_input"] == 0


def test_展示池出处说的是静态代码表而不是hs_a():
    src = str(pr.POOL_META[pr.POOL_DISPLAY]["source"])
    assert "stockList.ts" in src
    assert "hs_a" not in src
    assert "不含科创板/北交所" in str(pr.POOL_META[pr.POOL_DISPLAY]["desc"])


def _stocklist(tmp_path, entries, first_shares_line=True):
    """按真实格式造一份 stockList.ts：RAW 模板串，每行「代码<TAB>名称」。

    first_shares_line=True 复现生产文件的排版：**第一条与 `const RAW = ` 同行**。
    这正是旧计数器漏数的那一行。
    """
    body = "\n".join("%s\t%s" % (c, n) for c, n in entries)
    head = "const RAW = `" if first_shares_line else "const RAW = `\n"
    f = tmp_path / "stockList.ts"
    f.write_text("// 头注\nexport type X = [string];\n" + head + body + "`;\n"
                 "export const ALL_STOCKS = RAW.split('\\n').filter(Boolean);\n",
                 encoding="utf-8")
    return f


ENTRIES = [("605599", "菜百股份"), ("600000", "浦发银行"),
           ("000001", "平安银行"), ("300750", "宁德时代")]


def test_展示池只数确实由文件实测(tmp_path):
    f = _stocklist(tmp_path, ENTRIES)
    n, err = pr._display_size_from_stocklist(str(f))
    assert (n, err) == (len(ENTRIES), "")


def test_首行与RAW声明同行也要数进去(tmp_path):
    """off-by-one 回归：生产文件第一条 605599 与 `const RAW = ` 同行，
    旧计数器拿 `^\\d{6}\\t` 扫整文件 ⇒ 行首是 const ⇒ 永远漏掉第一只。
    实测后果：页面 4936 只、注册表报 4935，沪主板 1845 被数成 1844。"""
    f = _stocklist(tmp_path, ENTRIES, first_shares_line=True)
    n, _ = pr._display_size_from_stocklist(str(f))
    assert n == len(ENTRIES), "漏数了与 const RAW 同行的第一条"


def test_两种排版数出来一样(tmp_path):
    """第一条是否与声明同行，都不该影响只数。"""
    a, _ = pr._display_size_from_stocklist(str(_stocklist(tmp_path, ENTRIES, True)))
    b, _ = pr._display_size_from_stocklist(str(_stocklist(tmp_path, ENTRIES, False)))
    assert a == b == len(ENTRIES)


def test_注释与代码行不混数(tmp_path):
    f = tmp_path / "stockList.ts"
    f.write_text("// 600999\t注释里的代码不算\nconst RAW = `605599\t菜百股份\n"
                 "600000\t浦发银行\n\n# 600998\t注释行不算\n`;\n", encoding="utf-8")
    n, err = pr._display_size_from_stocklist(str(f))
    assert (n, err) == (2, "")


def test_找不到RAW模板串时如实说拿不到(tmp_path):
    """格式变了要报「拿不到」，不许静默数出 0 或沿用旧口径。"""
    f = tmp_path / "stockList.ts"
    f.write_text("600000\t浦发银行\n000001\t平安银行\n", encoding="utf-8")
    n, err = pr._display_size_from_stocklist(str(f))
    assert n is None and "RAW" in err


def test_与页面同口径(tmp_path):
    """注册表的 display 只数必须等于页面 ALL_STOCKS 的条目数。

    页面规则是 `RAW.split('\\n').filter(Boolean)`（不校验代码前缀），
    与计数器的「6 位代码 + TAB」是两条独立规则 —— 对不上就说明分母漂了。
    这里对着**生产文件**只读核对，不写死任何只数。
    """
    real = pr._root() / "ui" / "src" / "data" / "stockList.ts"
    if not real.exists():
        pytest.skip("前端静态表不在")
    text = real.read_text(encoding="utf-8")
    raw = re.search(r"const\s+RAW\s*=\s*`(.*?)`", text, re.S)
    assert raw, "生产文件格式变了"
    page_count = len([ln for ln in raw.group(1).split("\n") if ln])
    n, err = pr._display_size_from_stocklist()
    assert err == ""
    assert n == page_count, "注册表分母 %s ≠ 页面实际遍历 %s" % (n, page_count)


def test_展示池文件不在时如实说拿不到(tmp_path):
    n, err = pr._display_size_from_stocklist(str(tmp_path / "nope.ts"))
    assert n is None and "不在" in err


# ------------------------------------------- ② 全 A 总量：拿不到就说拿不到

def _run_tool(monkeypatch, capsys, *, count, pages):
    def fake_get(url, timeout=15):
        if isinstance(count, Exception):
            raise count
        return count

    monkeypatch.setattr(mt, "_get", fake_get)
    monkeypatch.setattr(mt, "fetch_page", lambda page, num=200: pages.get(page, []))
    rc = mt.main(["--dry-run"])
    assert rc == 0
    out = capsys.readouterr().out
    return json.loads(out[out.index("{"):out.rindex("}") + 1])


def _codes(n, start=0):
    return [{"code": "6%05d" % (start + i)} for i in range(n)]


def test_计数端点失败时raw必须是null(monkeypatch, capsys):
    """旧写法回落 len(seen)=4000，被下游当成「全 A 实测 4000 只」。"""
    res = _run_tool(monkeypatch, capsys, count=OSError("count endpoint down"),
                    pages={1: _codes(200), 2: _codes(200, 200)})
    assert res["raw"] is None
    assert res["pulled"] == 400
    assert res["complete"] is False
    assert "raw=null" in res["note"]


def test_计数端点成功时raw用实测值(monkeypatch, capsys):
    res = _run_tool(monkeypatch, capsys, count=b'"5576"',
                    pages={1: _codes(200), 2: _codes(200, 200)})
    assert res["raw"] == 5576
    assert res["pulled"] == 400
    assert res["complete"] is False          # 400 < 5576，如实标不完整


def test_拉全了才标complete(monkeypatch, capsys):
    res = _run_tool(monkeypatch, capsys, count=b'"400"', pages={1: _codes(400)})
    assert res["complete"] is True


def test_下游读null总量时不采信(tmp_path, monkeypatch):
    monkeypatch.setattr(pr, "_root", lambda: tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "market_total.json").write_text(json.dumps(
        {"raw": None, "pulled": 400, "complete": False,
         "asOf": "2026-11-13"}), encoding="utf-8")
    assert pr._market_total() is None


def test_下游读新鲜实测值(tmp_path, monkeypatch):
    import datetime as dt
    monkeypatch.setattr(pr, "_root", lambda: tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "market_total.json").write_text(json.dumps(
        {"raw": 5576, "pulled": 4000, "complete": False,
         "asOf": dt.date.today().isoformat()}), encoding="utf-8")
    assert pr._market_total() == 5576


def test_下游拒绝过期总量(tmp_path, monkeypatch):
    monkeypatch.setattr(pr, "_root", lambda: tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "market_total.json").write_text(json.dumps(
        {"raw": 5576, "asOf": "2020-01-01"}), encoding="utf-8")
    assert pr._market_total() is None


# ------------------------------------------- ③ 拿不到要说为什么，不许静默消失

def _write_total(tmp_path, monkeypatch, payload):
    monkeypatch.setattr(pr, "_root", lambda: tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "market_total.json").write_text(
        json.dumps(payload), encoding="utf-8")


def test_过期要说清过期几天(tmp_path, monkeypatch):
    _write_total(tmp_path, monkeypatch, {"raw": 5576, "asOf": "2020-01-01"})
    total, why = pr._market_total_read()
    assert total is None
    assert "过期" in why and "2020-01-01" in why and "需重测" in why


def test_没测过与读不出来要分开说(tmp_path, monkeypatch):
    monkeypatch.setattr(pr, "_root", lambda: tmp_path)
    total, why = pr._market_total_read()
    assert total is None and "没测过" in why
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "market_total.json").write_text("{oops", encoding="utf-8")
    total, why = pr._market_total_read()
    assert total is None and "读不出来" in why


def test_计数端点没取到要说未知(tmp_path, monkeypatch):
    _write_total(tmp_path, monkeypatch, {"raw": None, "asOf": "2026-11-13"})
    total, why = pr._market_total_read()
    assert total is None and "未知" in why and "raw=null" in why


def test_新鲜实测值不带原因(tmp_path, monkeypatch):
    import datetime as dt
    _write_total(tmp_path, monkeypatch,
                 {"raw": 5576, "asOf": dt.date.today().isoformat()})
    assert pr._market_total_read() == (5576, "")