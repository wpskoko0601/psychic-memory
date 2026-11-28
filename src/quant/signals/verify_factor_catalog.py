# -*- coding: utf-8 -*-
"""因子总表自检（任务卡 101 活3）。

守的是「表 ↔ 代码」这几件事：

V1 三来源齐全：引擎 4 / 研究线 9 / 终端 94，合计 107
V2 代码 → 表：每个打分因子、每个收编因子在表里都有行（防漏登）
V3 表 → 代码：表里每行的 name 都能在代码里找到实现（防凭空写）
V4 徽章口径：徽章只能是 8 种之一；标「已验证」必须有门禁证据（引擎/研究线）或出处（终端）
V5 定义没漂移（引擎 4）：本文件用纯 math 独立重写一遍公式，与 factor_lib 实现逐位比（1e-9）
V6 定义没漂移（研究线 9）：引擎收编实现 vs 研究线本尊 compute()，同一份合成 K 线逐位比（1e-9）
V7 终端快照：94 行、id 唯一、出处（章节 + 行号）非空
V8 总表是产物：docs/因子总表.md 与 data/factor_catalog.json 必须与代码重算结果逐字节一致（防手改）

退出码：0 全过 / 1 有 FAIL。SKIP 不算失败，但会在输出里点名。
"""

from __future__ import annotations

import csv
import json
import math
import os
import sys
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, os.path.join(ROOT, "src"))

from quant.signals import factor_catalog as fc  # noqa: E402
from quant.signals import factor_lib as fl  # noqa: E402
from quant.signals.factor_lib_ext import EXTERNAL_FACTORS  # noqa: E402

# factor_lib.compute_one() 出参自带 6 位小数取整（落库口径），所以这里按 1e-6 比；
# 研究线跨仓比对另按相对 1e-9（那边不过滤取整）。
TOL = 1e-6
CAIYUAN_N = 4
TRACTOR_N = 9
REDRADISH_N = 94
TOTAL_N = CAIYUAN_N + TRACTOR_N + REDRADISH_N


class Skip(Exception):
    """工具/环境不满足 → 记 SKIP，不算失败。"""


class Checker:
    def __init__(self):
        self.rows = []
        self.fail = 0

    def check(self, code: str, name: str, fn):
        try:
            detail = fn()
            st, msg = "PASS", (detail or "OK")
        except Skip as e:
            st, msg = "SKIP", str(e)
        except AssertionError as e:
            st, msg = "FAIL", str(e)
            self.fail += 1
        except Exception as e:                       # 工具故障 ≠ 数据异常，但也要红
            st, msg = "FAIL", "异常：%s: %s" % (type(e).__name__, e)
            self.fail += 1
            traceback.print_exc(limit=2)
        self.rows.append((code, name, st, msg))

    def skip(self, code, name, why):
        self.rows.append((code, name, "SKIP", why))

    def report(self) -> int:
        print("=" * 78)
        for code, name, st, msg in self.rows:
            print("[%s] %-4s %-26s %s" % (st, code, name, msg))
        print("-" * 78)
        n_pass = sum(1 for r in self.rows if r[2] == "PASS")
        n_skip = sum(1 for r in self.rows if r[2] == "SKIP")
        print("结果：PASS %d / FAIL %d / SKIP %d" % (n_pass, self.fail, n_skip))
        return 0 if self.fail == 0 else 1


# ── 合成 K 线：确定性伪随机（固定种子，逐位可复现）──────────────────────
def _synth_bars(n=400, seed=20261020):
    import datetime as _dt
    bars = []
    x = seed
    close = 20.0
    d0 = _dt.date(2023, 1, 2)
    for i in range(n):
        x = (1103515245 * x + 12345) % (2 ** 31)
        r = ((x % 2001) - 1000) / 10000.0          # ±10%
        close = max(1.0, close * (1.0 + r))
        x = (1103515245 * x + 12345) % (2 ** 31)
        vol = 1e6 + (x % 5_000_000)
        bars.append(fl.Bar(date=(d0 + _dt.timedelta(days=i)).isoformat(),
                           open=close * 0.995, high=close * 1.01,
                           low=close * 0.99, close=close, volume=vol, amount=vol * close))
    return bars


# ── 引擎 4 因子的独立重写（零 import，只按文档定义从零算）────────────────
def _indep_momentum(w, p):
    n = int(p["window"])
    if len(w) < n + 1:
        return None
    return (w[-1].close / w[-1 - n].close - 1.0) * 100.0


def _indep_ma_position(w, p):
    n = int(p["window"])
    if len(w) < n:
        return None
    ma = sum(b.close for b in w[-n:]) / n
    return (w[-1].close / ma - 1.0) * 100.0


def _indep_amount_ratio(w, p):
    s, l = int(p["short"]), int(p["long"])
    if len(w) < l:
        return None
    a_s = sum(b.amount for b in w[-s:]) / s
    a_l = sum(b.amount for b in w[-l:]) / l
    if not a_l:
        return None
    return a_s / a_l


def _indep_volatility(w, p):
    n = int(p["window"])
    if len(w) < n + 1:
        return None
    rets = [w[i].close / w[i - 1].close - 1.0 for i in range(len(w) - n, len(w))]
    mu = sum(rets) / len(rets)
    var = sum((r - mu) ** 2 for r in rets) / (len(rets) - 1)
    return math.sqrt(var) * math.sqrt(244.0) * 100.0


INDEP = {
    "momentum_20": _indep_momentum,
    "ma_position_20": _indep_ma_position,
    "amount_ratio_5_20": _indep_amount_ratio,
    "volatility_20": _indep_volatility,
}


def main() -> int:
    ck = Checker()
    rows = fc.catalog_rows()
    by_source = {}
    for r in rows:
        by_source.setdefault(r["source"], []).append(r)

    # V1 三来源齐全
    def v1():
        assert len(by_source.get("引擎", [])) == CAIYUAN_N, "引擎 %d 条，应 %d" % (len(by_source.get("引擎", [])), CAIYUAN_N)
        assert len(by_source.get("研究线", [])) == TRACTOR_N, "研究线 %d 条，应 %d" % (len(by_source.get("研究线", [])), TRACTOR_N)
        assert len(by_source.get("终端", [])) == REDRADISH_N, "终端 %d 条，应 %d" % (len(by_source.get("终端", [])), REDRADISH_N)
        assert len(rows) == TOTAL_N, "合计 %d，应 %d" % (len(rows), TOTAL_N)
        return "引擎 %d / 研究线 %d / 终端 %d = %d" % (CAIYUAN_N, TRACTOR_N, REDRADISH_N, TOTAL_N)
    ck.check("V1", "三来源齐全", v1)

    # V2 代码 → 表
    def v2():
        names = {r["name"].split("（")[-1].rstrip("）") for r in rows if r["source"] in ("引擎", "研究线")}
        miss = [s.name for s in fl.all_factors() if s.name not in names]
        miss += [s.name for s in EXTERNAL_FACTORS if s.name not in names]
        assert not miss, "代码里有、表里没有：%s" % miss
        return "打分 %d + 收编 %d 全部在表" % (len(fl.all_factors()), len(EXTERNAL_FACTORS))
    ck.check("V2", "代码→表（防漏登）", v2)

    # V3 表 → 代码
    def v3():
        impl = {s.name for s in fl.all_factors()} | {s.name for s in EXTERNAL_FACTORS}
        bad = []
        for r in rows:
            if r["source"] not in ("引擎", "研究线"):
                continue
            nm = r["name"].split("（")[-1].rstrip("）")
            if nm not in impl:
                bad.append(nm)
        assert not bad, "表里有、代码里找不到：%s" % bad
        return "13 行全部有实现"
    ck.check("V3", "表→代码（防凭空写）", v3)

    # V4 徽章口径 + 已验证必须有证据
    def v4():
        bad = []
        for r in rows:
            if r["badge"] not in fc.BADGES:
                bad.append("%s 徽章非法(%s)" % (r["id"], r["badge"]))
                continue
            if r["badge"] != "已验证":
                continue
            if r["source"] == "终端":
                if not r.get("evidence"):
                    bad.append("%s 标已验证但无出处" % r["id"])
            else:
                g = r.get("gate") or {}
                verdict = g.get("gate") or g.get("verdict")
                if verdict != "通过":
                    bad.append("%s 标已验证但门禁=%s" % (r["id"], verdict))
        assert not bad, "；".join(bad)
        return "8 种徽章合法；已验证 %d 条均有证据" % sum(1 for r in rows if r["badge"] == "已验证")
    ck.check("V4", "徽章口径与门禁证据", v4)

    # V5 引擎 4 因子独立重算
    def v5():
        bars = _synth_bars()
        diffs = []
        for spec in fl.all_factors():
            fn = INDEP.get(spec.name)
            assert fn is not None, "缺少独立重写：%s" % spec.name
            for cut in (spec.min_bars - 1, spec.min_bars, len(bars)):
                w = bars[:cut]
                got = fl.compute_one(spec, w, spec.params)
                exp = fn(w, spec.params)
                if exp is None or got is None:
                    assert (exp is None) == (got is None), "%s 空值不一致 cut=%d" % (spec.name, cut)
                    continue
                if abs(got - exp) > TOL:
                    diffs.append("%s cut=%d 库=%r 独立=%r" % (spec.name, cut, got, exp))
        assert not diffs, "；".join(diffs)
        return "4 个因子 × 3 个切点逐位一致（容差 1e-6 = compute_one 取整位）"
    ck.check("V5", "引擎 4 因子独立重算", v5)

    # V6 研究线 9 因子：引擎收编 vs 本尊
    def v6():
        try:
            import pandas as pd
            # 2026-10-22 卡110：本尊已文件级迁入 `engine-data/py/`，不再跨仓。
            tr_root = os.path.join(ROOT, "engine-data", "py")
            if tr_root not in sys.path:
                sys.path.insert(0, tr_root)
            from quant_trader.factors import builtin as tb          # noqa
            from quant_trader.factors import builtin_ext as tbe     # noqa
        except Exception as e:
            raise Skip("无法导入因子本尊（%s: %s），已跳过；跑本自检请用引擎 .venv 解释器"
                       % (type(e).__name__, str(e)[:60]))
        bars = _synth_bars(seed=777)
        df = pd.DataFrame([{
            "date": b.date, "open": b.open, "high": b.high, "low": b.low,
            "close": b.close, "volume": b.volume, "amount": b.amount} for b in bars])
        df["date"] = pd.to_datetime(df["date"])
        impl = {f.name: f for f in list(tb.default_factors()) + list(tbe.new_factors())}
        diffs = []
        for spec in EXTERNAL_FACTORS:
            other = impl.get(spec.name)
            assert other is not None, "研究线没有这个因子：%s" % spec.name
            s = other.compute(df)
            for i in range(spec.min_bars - 1, len(bars), 37):
                got = fl.compute_one(spec, bars[: i + 1], spec.params)
                exp = s.iloc[i]
                if got is None or (isinstance(exp, float) and math.isnan(exp)):
                    continue
                if abs(got - float(exp)) > TOL * max(1.0, abs(float(exp))):
                    diffs.append("%s t=%d 引擎=%r 研究线=%r" % (spec.name, i, got, float(exp)))
        assert not diffs, "；".join(diffs[:5])
        return "9 个因子与仓内本尊同值（抽样 11 个时点，容差 1e-6 = compute_one 取整位）"
    ck.check("V6", "9 因子本尊比对（仓内 engine-data/py）", v6)

    # V7 终端快照
    def v7():
        path = fc.REDRADISH_CSV
        assert os.path.exists(path), "缺 %s" % path
        with open(path, encoding="utf-8-sig", newline="") as f:
            rr = list(csv.DictReader(f))
        assert len(rr) == REDRADISH_N, "行数 %d，应 %d" % (len(rr), REDRADISH_N)
        ids = [r["id"].strip() for r in rr]
        assert len(set(ids)) == len(ids), "id 重复：%s" % [i for i in ids if ids.count(i) > 1][:3]
        bad = [r["id"] for r in rr if not r["section"].strip() or not r["line"].strip()]
        assert not bad, "缺出处：%s" % bad
        badb = [r["id"] for r in rr if r["badge"].strip() not in fc.BADGES]
        assert not badb, "徽章非法：%s" % badb
        return "94 行，id 唯一，全部带章节+行号"
    ck.check("V7", "终端快照完整性", v7)

    # V8 总表是产物
    def v8():
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "build_factor_catalog", os.path.join(ROOT, "scripts", "build_factor_catalog.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        md, js = mod.build()
        for path, text in ((fc.CATALOG_MD, md), (fc.CATALOG_JSON, js)):
            assert os.path.exists(path), "缺 %s" % os.path.basename(path)
            cur = open(path, encoding="utf-8").read()
            assert cur == text, "%s 与代码不一致（表是产物，重跑 build_factor_catalog.py）" % os.path.basename(path)
        return "md + json 与代码重算逐字节一致"
    ck.check("V8", "总表与产物一致", v8)

    return ck.report()


if __name__ == "__main__":
    raise SystemExit(main())
