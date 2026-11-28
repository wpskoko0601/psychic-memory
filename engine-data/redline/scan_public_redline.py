# -*- coding: utf-8 -*-
"""只读公示栏 · 红线自检（发布前强制闸门）。

为什么需要
  公示栏一旦上线，就等于把拖拉机的一部分放到公网。产物里**任何**可发起请求、
  可提交数据、可携带凭据的东西，都是执行面的泄漏路径。本脚本把这条红线变成
  可执行断言，而不是靠人眼 review。

断言（全部必须 PASS）
  R01 无表单提交          <form / method=post / enctype
  R02 无主动请求          fetch( / XMLHttpRequest / WebSocket / EventSource / sendBeacon
  R03 无外链              http:// https:// //cdn 等任意远端资源（含 <script src> <link href>）
  R04 无凭据字样          token/api key/secret/password/Bearer/Authorization/PRIVATE KEY/AKIA…
  R05 无执行接口          /api/ 路径、submit_order / place_order / cancel_order / broker.
  R06 无内网地址          127.0.0.1 / localhost / 0.0.0.0 / 192.168.* / 10.*
  R07 无本机绝对路径      D:\\ C:\\ /d/ /home/ 等（泄露目录结构）
  R08 数据契约齐全        board.json 四块齐备、自检灯项数>0、持仓与成交可读
  R09 无执行按钮语义      「买入/卖出/下单/撤单/一键」类可点击控件（<button 含这些词）

用法
  python scripts/scan_public_redline.py                 # 扫 public/
  python scripts/scan_public_redline.py --dir public
退出码：0 全 PASS；1 有 FAIL。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# (编号, 说明, 正则, 适用文件后缀)
RULES = [
    ("R01", "无表单提交",
     re.compile(r"<\s*form\b|method\s*=\s*[\"']?post|enctype\s*=", re.I), (".html",)),
    ("R02", "无主动请求",
     re.compile(r"\bfetch\s*\(|XMLHttpRequest|\bWebSocket\b|EventSource|sendBeacon", re.I), (".html",)),
    ("R03", "无外链资源",
     re.compile(r"https?://|//cdn\.|\bsrc\s*=\s*[\"']//", re.I), (".html",)),
    ("R04", "无凭据字样",
     re.compile(r"\bapi[_-]?key\b|\bsecret\b|\bpassword\b|\bpasswd\b|\btoken\b|Bearer\s|"
                r"Authorization|PRIVATE\s+KEY|AKIA[0-9A-Z]{8,}|\bcredential", re.I), (".html", ".json")),
    ("R05", "无执行接口",
     # 只匹配**能触发交易**的调用；裸 broker. 会把自检灯文案「broker.cash=…」误判为执行面
     re.compile(r"/api/|submit_order|place_order|cancel_order|execute_order|"
                r"broker\.(submit|cancel|place|execute|liquidate)", re.I), (".html", ".json")),
    ("R06", "无内网地址",
     re.compile(r"127\.0\.0\.1|localhost|0\.0\.0\.0|\b192\.168\.|\b10\.\d+\.\d+\.\d+", re.I), (".html", ".json")),
    ("R07", "无本机绝对路径",
     re.compile(r"[A-Za-z]:\\\\|[A-Za-z]:\\[A-Za-z]|/d/[A-Za-z]|/home/|/Users/|/root/"), (".html", ".json")),
    ("R09", "无执行按钮语义",
     re.compile(r"<\s*button[^>]*>[^<]*(买入|卖出|下单|撤单|一键|清仓)", re.I), (".html",)),
]

MAX_HITS = 3


def scan_text(name: str, text: str, suffix: str) -> list[dict]:
    out = []
    for rid, desc, rx, exts in RULES:
        if suffix not in exts:
            continue
        hits = []
        for m in rx.finditer(text):
            ln = text.count("\n", 0, m.start()) + 1
            seg = text[max(0, m.start() - 30):m.end() + 30].replace("\n", " ")
            hits.append(f"L{ln}: …{seg.strip()}…")
            if len(hits) >= MAX_HITS:
                break
        out.append({"id": rid, "desc": desc, "file": name, "pass": not hits, "hits": hits})
    return out


def check_contract(board_path: Path) -> list[dict]:
    """R08：数据契约齐全（模板缺字段会渲染成空壳，必须提前拦）。"""
    res = []
    try:
        data = json.loads(board_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [{"id": "R08", "desc": "数据契约齐全", "file": board_path.name,
                 "pass": False, "hits": [f"读取失败：{exc}"]}]

    problems = []
    blocks = data.get("blocks") or {}
    for key, cn in (("today", "①当日执行状态"), ("checks", "②自检灯"),
                    ("ledger", "③逐笔台账"), ("deviation", "④偏离监控")):
        if key not in blocks:
            problems.append(f"缺块 {cn}({key})")
    t = blocks.get("today") or {}
    if not t.get("date"):
        problems.append("① 快照日为空")
    for k in ("equity", "cash", "n_positions"):
        if t.get(k) is None:
            problems.append(f"① 缺字段 {k}")
    ck = blocks.get("checks") or {}
    if not ck.get("n_items"):
        problems.append("② 自检灯项数为 0")
    lg = blocks.get("ledger") or {}
    if not (lg.get("rebalances") is not None and lg.get("fills") is not None):
        problems.append("③ 缺 rebalances/fills")
    dv = blocks.get("deviation") or {}
    if "ok" not in dv:
        problems.append("④ 缺 ok 标志")

    res.append({"id": "R08", "desc": "数据契约齐全", "file": board_path.name,
                "pass": not problems, "hits": problems[:MAX_HITS]})
    return res


def main() -> int:
    ap = argparse.ArgumentParser(description="只读公示栏红线自检")
    ap.add_argument("--dir", default=str(ROOT / "public"), help="产物目录（默认 public/）")
    args = ap.parse_args()
    d = Path(args.dir)

    targets = [p for p in (d / "index.html", d / "board.json") if p.exists()]
    if not targets:
        print(f"[FAIL] {d} 下未找到 index.html / board.json，先跑 scripts/export_public.py")
        return 1

    results = []
    for p in targets:
        results += scan_text(p.name, p.read_text(encoding="utf-8", errors="replace"), p.suffix.lower())
    if (d / "board.json").exists():
        results += check_contract(d / "board.json")

    # 模板也扫一遍：防止下次导出把违规内容带进产物
    tpl = d / "board_template.html"
    if tpl.exists():
        results += [{**r, "file": "board_template.html(源)"}
                    for r in scan_text(tpl.name, tpl.read_text(encoding="utf-8", errors="replace"), ".html")]

    # 去重：同 id+file
    seen, uniq = set(), []
    for r in results:
        k = (r["id"], r["file"], r["desc"])
        if k in seen:
            continue
        seen.add(k)
        uniq.append(r)

    fails = [r for r in uniq if not r["pass"]]
    print(f"红线自检：{len(uniq)} 项断言 · 文件 {len(targets)} 个 · 目录 {d}")
    print("-" * 72)
    for r in uniq:
        flag = "PASS" if r["pass"] else "FAIL"
        print(f"[{flag}] {r['id']} {r['desc']:<12} {r['file']}")
        for h in r["hits"]:
            print(f"         ↳ {h}")
    print("-" * 72)
    if fails:
        print(f"结果：**{len(fails)} 项 FAIL** —— 产物不得发布")
        return 1
    print(f"结果：**全部 {len(uniq)} 项 PASS** —— 产物只读、无执行面、无凭据")
    return 0


if __name__ == "__main__":
    sys.exit(main())
