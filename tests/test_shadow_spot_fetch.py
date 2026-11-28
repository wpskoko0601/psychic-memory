# -*- coding: utf-8 -*-
"""影子快照取数：截断必须可见、可归因（2026-11-13）。

对着的真实缺陷
--------------
`fetch_spot_snapshot` 旧实现把 `_http_json` 的**任何**空结果都当末页：

    part = _http_json(...)
    if not part:
        break

而 `_http_json` 对「空 body / null / []」一律 `return []`。于是分页中途一次抖动
（空 body、null、超时）就把后面几千只票静默丢掉，函数照样返回一个「看起来正常」
的列表。调用方只看到目标池变小，门槛报「pool_intent_count 稳定 不通过」，
值班无从判断该查取数还是查市场。

实测 11-10→11-11 是 4346→4200（−146），11-12 回到 4347：单日掉、次日回，
**疑似**分页截断。但那次 run 由旧代码落库、没记取数账本，无法坐实 —— 所以本修复
的目标不是翻旧结论，而是让**以后**每一次截断都留下证据、能被正确归因。

这里守的 invariant：
  · 只有服务端明确回 `[]` 才算末页；空 body / null / 解析失败 / 网络异常都要重试，
    重试仍失败必须**记进 diag.truncated**，绝不冒充末页；
  · 逐节点账本（rows/pages/ended）要能指出是哪个节点没走完；
  · run_shadow 把截断落成 status=incomplete_spot + note 归因，且**绝不写 signal_quote**；
  · shadow_gate 在 pool_intent 不达标时区分 fetch_truncated / market_or_rules。

零网络：urlopen 全部打桩。零生产写入：库与缓存都在 tmp_path。
"""
import http.client as httpclient
import sqlite3
import sys
import types
import urllib.error
import urllib.parse
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

import shadow_gate as sg                                          # noqa: E402
import shadow_pool as sp                                          # noqa: E402


class _Resp:
    def __init__(self, body):
        self._b = body.encode("utf-8") if isinstance(body, str) else body

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _rows(node, page, n, start=0):
    """造 n 行快照；code 里编进 node/page 以便断言去重与翻页。"""
    return [{"code": "%s%02d%04d" % (node[:2], page, start + i),
             "name": "N%d" % i, "trade": "10", "settlement": "10"}
            for i in range(n)]


class _Fake:
    """按 (node, page) 供响应；同一键被重复请求时依次取下一个 body（模拟重试）。"""

    def __init__(self, pages, default="[]"):
        self.pages = pages
        self.default = default
        self.n = {}
        self.calls = []

    def __call__(self, req, timeout=None):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(req.full_url).query)
        key = (q["node"][0], int(q["page"][0]))
        self.calls.append(key + (int(q["num"][0]),))
        i = self.n.get(key, 0)
        self.n[key] = i + 1
        seq = self.pages.get(key)
        body = seq[min(i, len(seq) - 1)] if seq else self.default
        if isinstance(body, Exception):
            raise body
        return _Resp(body)


@pytest.fixture()
def http(monkeypatch):
    monkeypatch.setattr(sp.time, "sleep", lambda *_a: None)

    def install(pages, default="[]"):
        fake = _Fake(pages, default)
        monkeypatch.setattr(sp.urllib.request, "urlopen", fake)
        return fake
    return install


def _json(rows):
    import json
    return json.dumps(rows, ensure_ascii=False)


# ------------------------------------------------- 末页 vs 取数失败必须分开

def test_明确空数组才算末页(http):
    http({("sh_a", 1): [_json(_rows("sh_a", 1, 200))],
          ("sh_a", 2): [_json(_rows("sh_a", 2, 50))],
          ("sh_a", 3): ["[]"]}, default="[]")
    diag = {}
    rows = sp.fetch_spot_snapshot(diag=diag)
    assert len(rows) == 250
    assert diag["truncated"] == []
    assert diag["nodes"]["sh_a"] == {"rows": 250, "pages": 2, "ended": True}


def test_短页也算末页(http):
    http({("sh_a", 1): [_json(_rows("sh_a", 1, 200))],
          ("sh_a", 2): [_json(_rows("sh_a", 2, 30))]}, default="[]")
    diag = {}
    assert len(sp.fetch_spot_snapshot(diag=diag)) == 230
    assert diag["truncated"] == []
    assert diag["nodes"]["sh_a"]["ended"] is True


def test_中途空body不许当末页(http):
    """旧代码在这里 break，静默丢掉第 3 页起的几千只；新代码必须记截断。"""
    http({("sh_a", 1): [_json(_rows("sh_a", 1, 200))],
          ("sh_a", 2): ["", "", ""]}, default="[]")
    diag = {}
    rows = sp.fetch_spot_snapshot(diag=diag)
    assert len(rows) == 200                      # 只拿到第 1 页，如实反映
    assert len(diag["truncated"]) == 1
    t = diag["truncated"][0]
    assert t["node"] == "sh_a" and t["page"] == 2
    assert "空响应" in t["reason"]
    assert diag["nodes"]["sh_a"]["ended"] is False


def test_null与空body同等对待(http):
    http({("sh_a", 1): ["null", "null", "null"]}, default="[]")
    diag = {}
    sp.fetch_spot_snapshot(diag=diag)
    assert diag["truncated"] and "空响应" in diag["truncated"][0]["reason"]


def test_网络异常重试后仍失败要记截断(http):
    err = urllib.error.URLError("timed out")
    http({("sh_a", 1): [err, err, err]}, default="[]")
    diag = {}
    sp.fetch_spot_snapshot(diag=diag)
    assert diag["truncated"][0]["reason"] == "网络失败：URLError"


def test_瞬时抖动重试后成功不算截断(http):
    http({("sh_a", 1): ["", _json(_rows("sh_a", 1, 200))],
          ("sh_a", 2): [_json(_rows("sh_a", 2, 10))]}, default="[]")
    diag = {}
    assert len(sp.fetch_spot_snapshot(diag=diag)) == 210
    assert diag["truncated"] == []


def test_响应读一半断开也算取数失败(http):
    """IncompleteRead 不是 OSError；漏 catch 就会把异常抛穿 run_shadow。"""
    err = httpclient.IncompleteRead(b"[{\"code\":")
    http({("sh_a", 1): [err, err, err]}, default="[]")
    diag = {}
    sp.fetch_spot_snapshot(diag=diag)
    assert diag["truncated"][0]["reason"] == "网络失败：IncompleteRead"


def test_坏JSON不许当末页(http):
    http({("sh_a", 1): ["{oops", "{oops", "{oops"]}, default="[]")
    diag = {}
    sp.fetch_spot_snapshot(diag=diag)
    assert "JSON 解析失败" in diag["truncated"][0]["reason"]


def test_翻到上限仍未见末页要记截断(http):
    pages = {("sh_a", p): [_json(_rows("sh_a", p, 200))] for p in range(1, 8)}
    http(pages, default="[]")
    diag = {}
    sp.fetch_spot_snapshot(max_pages=5, diag=diag)
    assert any("max_pages=5" in t["reason"] for t in diag["truncated"])
    assert diag["nodes"]["sh_a"]["ended"] is False


def test_首屏被服务端截到100行时页长要实测(http):
    """num=200 只回 100 行 ⇒ page_len 校准成 100，不能拿 200 当末页判据。"""
    fake = http({("sh_a", 1): [_json(_rows("sh_a", 1, 100))],
                 ("sh_a", 2): [_json(_rows("sh_a", 2, 100))],
                 ("sh_a", 3): [_json(_rows("sh_a", 3, 40))]}, default="[]")
    diag = {}
    assert len(sp.fetch_spot_snapshot(diag=diag)) == 240
    assert diag["truncated"] == []
    assert [c[2] for c in fake.calls if c[0] == "sh_a"] == [200, 100, 100]


def test_三节点去重与空节点账本(http):
    dup = _rows("sh_a", 1, 5)
    http({("sh_a", 1): [_json(dup)],
          ("sz_a", 1): [_json(dup + _rows("sz_a", 1, 3))],
          ("hs_bjs", 1): ["[]"]}, default="[]")
    diag = {}
    rows = sp.fetch_spot_snapshot(diag=diag)
    assert len(rows) == 8                        # 5 只重复只算一次
    assert diag["nodes"]["sh_a"]["rows"] == 5
    assert diag["nodes"]["sz_a"]["rows"] == 8
    assert diag["emptyNodes"] == ["hs_bjs"]
    assert diag["total"] == 8


def test_一个节点截断不影响别的节点账本(http):
    http({("sh_a", 1): [_json(_rows("sh_a", 1, 200))],
          ("sh_a", 2): ["", "", ""],
          ("sz_a", 1): [_json(_rows("sz_a", 1, 10))]}, default="[]")
    diag = {}
    sp.fetch_spot_snapshot(diag=diag)
    assert [t["node"] for t in diag["truncated"]] == ["sh_a"]
    assert diag["nodes"]["sz_a"]["ended"] is True
    assert diag["nodes"]["sh_a"]["ended"] is False


# ------------------------------------------------- run_shadow 落库归因（零生产）

def _mk_conn(tmp_path):
    c = sqlite3.connect(str(tmp_path / "shadow.db"))
    c.row_factory = sqlite3.Row
    sp.ensure_schema(c)
    return c


def _stub_run(monkeypatch, conn, tmp_path, diag, n=12):
    codes = ["6%05d" % i for i in range(n)]
    bars = {c: [types.SimpleNamespace(date="2026-11-12", code=c, name="N", open=10.0,
                                     high=10.5, low=9.8, close=10.2, volume=1.0,
                                     amount=10.0)] for c in codes}
    spot = [{"code": c, "name": "N", "trade": "10", "settlement": "10"} for c in codes]

    def fake_fetch(*a, **k):
        if a and isinstance(a[-1], dict):
            a[-1].update(diag)
        elif k.get("diag") is not None:
            k["diag"].update(diag)
        return spot

    monkeypatch.setattr(sp, "fetch_spot_snapshot", fake_fetch)
    monkeypatch.setattr(sp, "_fetch_codes", lambda *a, **k: (
        bars, {}, {"fail_reasons": {}, "fail_sample": []}))
    return codes


def test_截断落成incomplete_spot且归因写进note(tmp_path, monkeypatch):
    conn = _mk_conn(tmp_path)
    diag = {"nodes": {"sh_a": {"rows": 12, "pages": 2, "ended": False}},
            "truncated": [{"node": "sh_a", "page": 2, "reason": "空响应（body=''）"}],
            "emptyNodes": [], "total": 12}
    _stub_run(monkeypatch, conn, tmp_path, diag)
    res = sp.run_shadow(conn, trade_date="2026-11-12", cfg={},
                        cache_dir=str(tmp_path / "cache"), with_adj=False)
    assert res["status"] == "incomplete_spot"
    assert "快照取数不完整" in res["note"]
    assert "sh_a p2" in res["note"]
    assert res["spotFetch"]["truncated"] == diag["truncated"]
    row = conn.execute("SELECT status, note FROM shadow_run WHERE shadow_id=?",
                       (res["shadowId"],)).fetchone()
    assert row["status"] == "incomplete_spot"
    assert "不是市场变化" in row["note"]
    conn.close()


def test_取数干净时status仍是ok(tmp_path, monkeypatch):
    conn = _mk_conn(tmp_path)
    _stub_run(monkeypatch, conn, tmp_path,
              {"nodes": {}, "truncated": [], "emptyNodes": [], "total": 12})
    res = sp.run_shadow(conn, trade_date="2026-11-12", cfg={},
                        cache_dir=str(tmp_path / "cache"), with_adj=False)
    assert res["status"] == "ok"
    assert "快照取数不完整" not in res["note"]
    conn.close()


def test_截断时绝不写signal_quote(tmp_path, monkeypatch):
    """红线：影子只写 shadow_*。截断路径也不能例外。"""
    conn = _mk_conn(tmp_path)
    conn.execute("CREATE TABLE signal_quote (trade_date TEXT, code TEXT)")
    conn.commit()
    _stub_run(monkeypatch, conn, tmp_path,
              {"nodes": {}, "truncated": [{"node": "sh_a", "page": 1, "reason": "x"}],
               "emptyNodes": [], "total": 12})
    sp.run_shadow(conn, trade_date="2026-11-12", cfg={},
                  cache_dir=str(tmp_path / "cache"), with_adj=False)
    assert conn.execute("SELECT COUNT(*) FROM signal_quote").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM shadow_quote").fetchone()[0] == 12
    conn.close()


# ------------------------------------------------- 门槛归因

def _add_run(c, day, status="ok", note="", intent=4200):
    c.execute(
        "INSERT INTO shadow_run (shadow_id, trade_date, created_at, decision_mode, "
        "is_shadow, is_decision, pool_intent_count, codes_ok, codes_fail, elapsed_s, "
        "quote_fresh_ratio, adj_cov_ratio, adj_fresh_ratio, adj_elapsed_s, quote_rows, "
        "cache_bytes, status, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("sf-" + day, day, day + "T16:00:00", sp.DECISION_MODE, 1, 0, intent, intent,
         0, 600.0, 1.0, 1.0, 1.0, 60.0, intent, 0, status, note))
    c.commit()


@pytest.fixture()
def gate_conn(tmp_path, monkeypatch):
    c = _mk_conn(tmp_path)
    monkeypatch.setattr(sg, "_health_days", lambda *_a, **_k: [
        {"date": "2026-11-%02d" % i, "ok": True} for i in range(2, 8)])
    yield c
    c.close()


def test_门槛把截断与市场变化分开(gate_conn):
    _add_run(gate_conn, "2026-11-12", status="incomplete_spot",
             note="快照取数不完整 [sh_a p2:空响应]")
    r = sg.evaluate(gate_conn, "2026-11-12")
    assert "pool_intent" in r["failed"]
    assert r["poolIntentCause"] == "fetch_truncated"
    assert "别当成市场变化" in r["summary"]


def test_取数干净时不谎报截断(gate_conn):
    _add_run(gate_conn, "2026-11-12", status="ok", note="影子全量：只记录不决策")
    r = sg.evaluate(gate_conn, "2026-11-12")
    assert r["poolIntentCause"] == "market_or_rules"
    assert "别当成市场变化" not in r["summary"]


def test_门槛达标时不给归因(gate_conn):
    _add_run(gate_conn, "2026-11-12", intent=4344)
    r = sg.evaluate(gate_conn, "2026-11-12")
    assert r["poolIntentCause"] is None
    assert r["passed"] == 9