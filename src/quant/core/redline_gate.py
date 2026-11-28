# -*- coding: utf-8 -*-
"""对外产物红线门禁（redline-gate-0.2.0，任务卡 102 活3 / 卡110 扫描器改仓内）。

一句话
------
**账本导出、因子总表、回测报告等「要出仓的东西」，写盘之前先过研究线那套红线。**

规则从哪来
----------
一句都不重写：按文件路径加载仓内 `engine-data/redline/scan_public_redline.py`
（2026-10-22 任务卡 110 从研究线文件级迁入，逐字节同一份），直接用它导出的
`RULES`（R01~R07 / R09 八类正则）。这样两边永远同一套判据 ——
要加规则就改那一份文件，本门禁下一次运行自动跟着严起来。

⚠️ 迁入后**不许再指向**旧仓或归档 zip：归档件是死档案，运行时只认仓内这一份。

为什么引擎也要这条线
--------------------
研究线那条线是给「只读公示栏」用的（不许有网络、不许有凭据、不许露目录）。
引擎的看板天然带 CDN 和云 SDK，套不上去（`dashboard.html` 会红在 R02/R03/R04），
所以**看板不在这道门禁的范围内**；本门禁只管**分析结论类产物**：

    docs/因子总表.md            对外（人看的结论表）
    data/factor_catalog.json    对外（机器读的同一份）
    data/backtest_runs/*.json   回测报告（含账本指针）
    账本导出                     audit_event 的对外快照

这几类里出现 `D:\\...` 本机路径、token/密码字样、内网地址，就是实打实的泄漏。
（101 的因子总表里就真的漏了 6 条 `D:\\QuantTrader\\...` —— 这道门禁一上线就抓到了，
不是假想敌。）

两种用法
--------
    check_paths([p1, p2])        出仓前自查，返回结论不抛
    write_guarded(path, text)    **先扫后写**：扫不过直接抛，文件根本不会产生
"""

from __future__ import annotations

import importlib.util
import os
import sys
from typing import Dict, Iterable, List, Optional, Sequence

REDLINE_GATE_VERSION = "redline-gate-0.2.0"   # 110：扫描器由跨仓改为仓内

_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))
SCANNER_REL = "engine-data/redline/scan_public_redline.py"

_SCANNER = None


class RedlineViolation(Exception):
    """产物触发红线。`failed` 里是逐条命中（规则号 + 文件 + 片段）。"""

    def __init__(self, message: str, failed: Optional[Sequence[dict]] = None):
        super().__init__(message)
        self.failed = list(failed or [])


def scanner_path() -> str:
    """扫描器位置：仓内固定位；`QS_REDLINE_SCANNER` 只用于调试期临时换一份。"""
    p = os.environ.get("QS_REDLINE_SCANNER") or os.path.join(
        ROOT, SCANNER_REL.replace("/", os.sep))
    if not os.path.isfile(p):
        raise RedlineViolation(
            "找不到红线扫描器：%s（任务卡 110 起固定在仓内 engine-data/redline/，"
            "缺它说明迁入不完整）" % p)
    return p


def scanner():
    """按文件路径加载研究线扫描器（只读用它，不改它一个字）。"""
    global _SCANNER
    if _SCANNER is None:
        path = scanner_path()
        spec = importlib.util.spec_from_file_location("qs_tractor_redline_scanner", path)
        if spec is None or spec.loader is None:
            raise RedlineViolation("红线扫描器加载不了：%s" % path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _SCANNER = mod
    return _SCANNER


def rule_ids() -> List[str]:
    return [r[0] for r in scanner().RULES]


def scan(name: str, text: str, suffix: Optional[str] = None) -> List[dict]:
    """扫一段文本。规则集与研究线完全同一份，区别只在于**后缀映射**：

    · .html / .json 按扫描器原生口径（各自适用哪些规则，由 RULES 自己定）
    · 其余（.md / .csv / .txt …）按 html + json 两套各扫一遍再按 (id, desc) 去重 ——
      内容类规则（凭据、内网、绝对路径、执行接口）本来就不该因为「后缀是 md」而放过。
    """
    mod = scanner()
    sfx = (suffix or os.path.splitext(name)[1] or "").lower()
    probes = [sfx] if sfx in (".html", ".htm", ".json") else [".html", ".json"]
    seen, out = set(), []
    for probe in probes:
        for r in mod.scan_text(name, text, probe):
            key = (r["id"], r["desc"], r["file"])
            if key in seen:
                continue
            seen.add(key)
            out.append(r)
    return out


def check_paths(paths: Iterable[str]) -> Dict[str, object]:
    """逐文件扫，返回汇总结论（不抛）。"""
    results, failed, missing = [], [], []
    for p in paths:
        p = str(p)
        if not os.path.isfile(p):
            missing.append(p)
            continue
        with open(p, encoding="utf-8", errors="replace") as f:
            text = f.read()
        rs = scan(os.path.basename(p), text, os.path.splitext(p)[1])
        results += rs
        failed += [r for r in rs if not r["pass"]]
    return {
        "ok": not failed and not missing,
        "version": REDLINE_GATE_VERSION,
        "n_checks": len(results),
        "n_failed": len(failed),
        "failed": failed,
        "missing": missing,
        "results": results,
        "scanner": scanner_path(),
    }


def assert_clean(paths: Sequence[str], what: str = "对外产物") -> Dict[str, object]:
    """出仓前的硬闸门：有任何一条不过就抛，附逐条命中。"""
    rep = check_paths(paths)
    if rep["missing"]:
        raise RedlineViolation(
            "%s 缺失，无法过红线：%s" % (what, "、".join(os.path.basename(m) for m in rep["missing"])),
            rep["failed"])
    if not rep["ok"]:
        lines = ["%s 未通过红线（%d 条命中）：" % (what, rep["n_failed"])]
        for r in rep["failed"]:
            lines.append("  [%s] %s · %s · %s" % (r["id"], r["desc"], r["file"],
                                                   "；".join(r["hits"][:2])))
        raise RedlineViolation("\n".join(lines), rep["failed"])
    return rep


def write_guarded(path: str, text: str, *, what: str = "产物",
                  encoding: str = "utf-8") -> str:
    """**先扫后写**。扫不过 → 抛 RedlineViolation，磁盘上不会出现这个文件。"""
    rs = scan(os.path.basename(path), text, os.path.splitext(path)[1])
    failed = [r for r in rs if not r["pass"]]
    if failed:
        lines = ["%s 违规，拒绝写盘：%s（%d 条命中）" % (what, path, len(failed))]
        for r in failed:
            lines.append("  [%s] %s · %s" % (r["id"], r["desc"], "；".join(r["hits"][:2])))
        raise RedlineViolation("\n".join(lines), failed)
    folder = os.path.dirname(os.path.abspath(path))
    if folder:
        os.makedirs(folder, exist_ok=True)
    with open(path, "wb") as f:                    # 二进制写：Windows 文本模式会转 CRLF
        f.write(text.encode(encoding))
    return path


def default_products() -> List[str]:
    """本仓默认要出仓的分析类产物。"""
    return [os.path.join(ROOT, "docs", "因子总表.md"),
            os.path.join(ROOT, "data", "factor_catalog.json"),
            os.path.join(ROOT, "data", "factor_catalog_redradish.csv")]


def summary_line(rep: Dict[str, object]) -> str:
    if rep.get("ok"):
        return "红线门禁：✅ %d 项断言全 PASS（规则来自研究线 scan_public_redline）" % rep["n_checks"]
    return "红线门禁：❌ %d 项命中（%s）" % (
        rep.get("n_failed", 0),
        "、".join(sorted({r["id"] for r in rep.get("failed", [])})) or "文件缺失")


# ---------------------------------------------------------------------------
# 自检用：构造一个**确定违规**的产物（不是「调用一下没报错」）
# ---------------------------------------------------------------------------
def demo_violation_text() -> str:
    """一条同时踩 R04（凭据）/ R05（执行接口）/ R06（内网）/ R07（本机路径）的产物文本。"""
    return (
        "# 故意违规的样例产物\n"
        "api_key = \"abcd1234\"\n"
        "扫描地址 http://127.0.0.1:8899/api/submit_order\n"
        "数据目录 D:\\caiyuan\\data\\quant_data.db\n"
    )
