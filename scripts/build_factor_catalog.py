# -*- coding: utf-8 -*-
"""生成跨仓因子总表（docs/因子总表.md + data/factor_catalog.json）。

用法：
    python scripts/build_factor_catalog.py [--check]

`--check` 只比对不写盘：生成物与磁盘上的是否逐字节一致（不一致退出码 1），
给 verify_factor_catalog.py / CI 用。
"""

from __future__ import annotations

import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))

from quant.signals import factor_catalog as fc  # noqa: E402
from quant.core import redline_gate as rgate     # noqa: E402


def _gate_meta() -> dict:
    if not os.path.exists(fc.GATE_JSON):
        return {}
    with open(fc.GATE_JSON, encoding="utf-8") as f:
        d = json.load(f)
    return {k: d.get(k) for k in ("generated_at", "design", "holdout", "k", "plate")}


def build() -> tuple[str, str]:
    rows = fc.catalog_rows()
    meta = _gate_meta()
    return fc.render_markdown(rows, meta), fc.dump_json(rows, meta)


def main() -> int:
    ap = argparse.ArgumentParser(description="生成跨仓因子总表")
    ap.add_argument("--check", action="store_true", help="只比对，不写盘")
    args = ap.parse_args()

    md, js = build()
    if args.check:
        bad = []
        for path, text in ((fc.CATALOG_MD, md), (fc.CATALOG_JSON, js)):
            if not os.path.exists(path):
                bad.append("%s 不存在" % os.path.basename(path))
                continue
            cur = open(path, encoding="utf-8").read()
            if cur != text:
                bad.append("%s 与代码生成结果不一致（表是产物，不要手改；重跑本脚本）" % os.path.basename(path))
        for b in bad:
            print("[STALE] " + b)
        print("因子总表一致性：%s" % ("通过" if not bad else "不通过"))
        return 0 if not bad else 1

    # 出仓前先过红线（R01~R09，规则来自研究线 scan_public_redline）：违规直接抛，
    # 磁盘上不会留下半份违规产物。101 那版总表就漏了 6 条 D:\QuantTrader\... 路径。
    rgate.write_guarded(fc.CATALOG_MD, md, what="因子总表(md)")
    rgate.write_guarded(fc.CATALOG_JSON, js, what="因子总表(json)")
    s = fc.summarize(fc.catalog_rows())
    print("已生成 %s（%d 行）" % (os.path.relpath(fc.CATALOG_MD, ROOT), s["total"]))
    print("来源分布：%s" % s["by_source"])
    print("徽章分布：%s" % s["by_badge"])
    print(rgate.summary_line(rgate.check_paths([fc.CATALOG_MD, fc.CATALOG_JSON])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
