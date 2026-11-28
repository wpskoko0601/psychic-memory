# -*- coding: utf-8 -*-
"""复权因子全量刷新脚本（refresh_adj_factors-0.1.0，2026-11-05）。

用法（仓根目录）：
    python scripts/refresh_adj_factors.py --codes-file .tmp/target_pool_20261105.json
    python scripts/refresh_adj_factors.py --codes-file data/full_market_pool.json --only-stale
    python scripts/refresh_adj_factors.py --codes-file ... --workers 4 --json-out .tmp/adj_run.json

只写 `adj_factor` / `adj_refresh_log`，绝不写 `signal_quote`（池口径红线）。
退出码：0 成功（允许有失败只数，失败原因会写进日志）；1 一只都没取到；2 参数/文件错误。
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src"))

import quant.data.adj_refresh as ar            # noqa: E402
import quant.data.adjust_store as astore       # noqa: E402


def _load_codes(path: str) -> list:
    with open(path, encoding="utf-8") as fh:
        payload = json.load(fh)
    if isinstance(payload, dict):
        return [str(c) for c in payload.get("codes", [])]
    return [str(c) for c in payload]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="复权因子全量刷新（只写差异）")
    ap.add_argument("--codes-file", required=True, help="目标池 JSON（含 codes 数组）")
    ap.add_argument("--db", default=None, help="库路径（默认 data/quant_data.db）")
    ap.add_argument("--start", default="2023-01-01", help="起始日（决定因子归一化基准）")
    ap.add_argument("--end", default=date.today().isoformat(), help="截止日（交易日）")
    ap.add_argument("--workers", type=int, default=4, help="并发取数线程数（默认 4）")
    ap.add_argument("--per-sleep", type=float, default=0.05, help="每只票两次请求之间的间隔秒")
    ap.add_argument("--only-stale", action="store_true", help="只重取库里最新日 < end 的票")
    ap.add_argument("--json-out", default=None, help="把统计写到这个 JSON 文件")
    a = ap.parse_args(argv)

    if not os.path.isfile(a.codes_file):
        print("[错误] 代码文件不存在：%s" % a.codes_file)
        return 2
    codes = _load_codes(a.codes_file)
    if not codes:
        print("[错误] 代码文件里没有 codes")
        return 2

    db = astore.resolve_db(a.db)
    conn = sqlite3.connect(db)
    astore.ensure_schema(conn)
    print("[adj] 目标 %d 只，区间 %s~%s，并发 %d，库 %s"
          % (len(codes), a.start, a.end, a.workers, db))
    res = ar.refresh_codes(conn, codes, start=a.start, end=a.end, workers=a.workers,
                           per_sleep=a.per_sleep, only_stale=a.only_stale)
    conn.close()

    print("[adj] 完成：耗时 %.0fs | 成功 %d / 失败 %d | 新增 %d 行 / 改动 %d 行 / 未变 %d 行"
          % (res["elapsedSec"], res["okCodes"], res["failCodes"],
             res["insertedRows"], res["updatedRows"], res["unchangedRows"]))
    n = len(codes)
    print("[adj] 刷新后：覆盖 %.2f%%（%d/%d） | 新鲜度 %.2f%%（最新日>=%s 的 %d/%d）"
          % (100 * res["adjCoverage"], int(round(res["adjCoverage"] * n)), n,
             100 * res["adjFreshRatio"], a.end,
             int(round(res["adjFreshRatio"] * n)), n))
    if res["failReasons"]:
        print("[adj] 失败原因分布：" + json.dumps(res["failReasons"], ensure_ascii=False))
        print("[adj] 失败样例：" + json.dumps(res["failSample"], ensure_ascii=False)[:400])
    if a.json_out:
        with open(a.json_out, "w", encoding="utf-8") as fh:
            json.dump(res, fh, ensure_ascii=False, indent=2)
        print("[adj] 统计 → %s" % a.json_out)
    return 0 if res["okCodes"] > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
