#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""回填当天信号的数据版本标签（refresh-data-version-0.1.0，2026-11-18）。

【为什么有这一步】
信号层跑的时候数据快照还不存在（快照是 from-db，要等信号把当日行情写进
signal_quote 之后才能打），于是 signal_run.data_version_tag 只能先标
dv-none:<行情指纹>。monitor 的 degraded_data 告警指的就是「标签指向不
存在的快照」——但实际缺的不是行情，是**登记时机**。

本脚本在 snapshot 步骤之后跑：
  1. 查当天有没有 data_snapshot 行；没有 → 什么都不做（exit 0，非交易日正常）；
  2. 把当天 data_snapshot_id 为空的 signal_run 回填为真实快照：
       data_snapshot_id = 快照 id
       data_version_tag = dv-<快照 id>
     只动这两个登记字段，**不碰**名单指纹/配置指纹（名单内容一个字没变，
     变的只是「我用的是哪一版数据」的标签）；
  3. 幂等：已有正确标签的行不重复写；已有别的非 dv-none 标签的行也不覆盖
     （那是更早链路显式登记的，不该被后手改）。

只写 quant_data.db 两张表的登记字段，不读网络、不动任何其它数据。
"""
from __future__ import annotations

import os
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

# GBK 控制台修复
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

DB = ROOT / "data" / "quant_data.db"


def main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="回填当天信号的数据版本标签")
    ap.add_argument("--date", default=None, help="交易日 YYYY-MM-DD，默认取库内最新快照日")
    ap.add_argument("--db", default=str(DB))
    a = ap.parse_args(argv)

    conn = sqlite3.connect(a.db)
    conn.row_factory = sqlite3.Row
    try:
        # 先找当天快照
        if a.date:
            day = a.date
            row = conn.execute(
                "SELECT snapshot_id, trade_date FROM data_snapshot "
                "WHERE trade_date = ? ORDER BY captured_at DESC LIMIT 1",
                (day,)).fetchone()
        else:
            row = conn.execute(
                "SELECT snapshot_id, trade_date FROM data_snapshot "
                "ORDER BY captured_at DESC LIMIT 1").fetchone()
        if row is None:
            print("[refresh-dv] %s 没有 data_snapshot，跳过" % (a.date or "当天"))
            return 0
        snapshot_id = str(row["snapshot_id"])
        day = str(row["trade_date"])

        runs = conn.execute(
            "SELECT run_id, data_snapshot_id, data_version_tag FROM signal_run "
            "WHERE trade_date = ?", (day,)).fetchall()
        if not runs:
            print("[refresh-dv] %s 没有 signal_run，跳过" % day)
            return 0

        updated = 0
        for r in runs:
            if r["data_snapshot_id"]:
                continue  # 已登记，不覆盖
            if str(r["data_version_tag"] or "").startswith("dv-") \
                    and not str(r["data_version_tag"]).startswith("dv-none"):
                continue  # 显式登记过别的版本，不覆盖
            conn.execute(
                "UPDATE signal_run SET data_snapshot_id=?, data_version_tag=? "
                "WHERE run_id=?", (snapshot_id, "dv-" + snapshot_id, r["run_id"]))
            updated += 1
        conn.commit()
        print("[refresh-dv] %s：回填 %d 条信号 → %s" % (day, updated, snapshot_id))
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
