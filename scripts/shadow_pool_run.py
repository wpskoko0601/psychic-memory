# -*- coding: utf-8 -*-
"""双轨影子全量跑（shadow-pool-run-0.1.0，2026-11-05）。

每天收盘后（>=15:35）把目标池 4,344 只的行情 + 复权拉一遍，写**影子空间**
（`shadow_run` / `shadow_quote`），不参与决策、不出名单、不影响 latest_run。

用法：
    python scripts/shadow_pool_run.py                 # 今天，实时快照建池
    python scripts/shadow_pool_run.py --limit 50      # 冒烟（只跑前 50 只）
    python scripts/shadow_pool_run.py --snapshot-file .tmp/full_market_snapshot_20261105.json
    python scripts/shadow_pool_run.py --no-adj        # 只测行情（复权单独跑）

退出码：0 跑成（含「部分标的失败」）/ 1 影子没跑成或严重不达标（主链不阻断，只告警）
        / 2 开关关闭 / 参数错误。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import shadow_pool as sp                            # noqa: E402
import signal_store as store                        # noqa: E402
import quote_source as qs                           # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="双轨影子全量跑（只记录不决策）")
    ap.add_argument("--date", default=None, help="交易日 YYYY-MM-DD，默认今天")
    ap.add_argument("--db", default=None, help="库路径")
    ap.add_argument("--limit", type=int, default=0, help="只跑前 N 只（冒烟）")
    ap.add_argument("--snapshot-file", default=None, help="离线快照 JSON（rows 数组）")
    ap.add_argument("--cache-dir", default=None, help="影子缓存目录")
    ap.add_argument("--no-adj", action="store_true", help="不统计/不刷新复权")
    ap.add_argument("--json-out", default=None, help="统计 JSON 输出路径")
    ap.add_argument("--prune-only", action="store_true",
                    help="只按 信号.双轨影子.缓存保留天数 清理影子缓存，不跑影子")
    a = ap.parse_args(argv)

    cfg = signal_env.load_cfg()
    if not sp.is_enabled(cfg):
        print("[shadow] 开关 信号.双轨影子.开启 = false，跳过（回滚只需改这一个键）")
        return 2
    if a.prune_only:
        cache_dir = a.cache_dir or sp.shadow_cache_dir(cfg)
        keep = signal_env.cget_int(cfg, sp.KEY_KEEP_DAYS, sp.DEFAULT_KEEP_DAYS)
        res = sp.prune_shadow_cache(cache_dir, keep)
        print("[shadow] 清理 %s（保留 %d 天）：删除 %d 个 / %.1f MB，保留 %d 个"
              % (cache_dir, keep, len(res["removed"]), res["bytes"] / 1048576.0,
                 res["kept"]))
        return 0

    day = a.date or dt.date.today().isoformat()
    # 收盘就绪闸（沿用 信号.收盘数据就绪时刻，默认 15:35）：早于它跑影子只会把
    # 昨天的 K 线记成今天的，宁可跳过也不落假账。
    now = dt.datetime.now()
    if day == now.strftime("%Y-%m-%d"):
        hh, mm = qs.close_ready_hm()
        if (now.hour, now.minute) < (hh, mm):
            print("[shadow] 未到收盘数据就绪时刻 %02d:%02d，跳过（不拿旧 K 线记影子账）"
                  % (hh, mm))
            return 0
    db = signal_env.resolve_db(cfg, a.db)
    conn = store.connect(db)
    try:
        # 【2026-11-17】撤销 11-16 隔日跑：shadow_gate 按日历逐交易日数连续，
        # 漏跑一天即断链，隔日跑使「连续 5 个交易日」门槛永远不可达（预注册口径）。
        # 非交易日不跑（日历读不到也照跑，避免因日历故障漏掉影子证据）
        try:
            row = conn.execute(
                "SELECT is_open FROM trade_calendar WHERE exchange='SSE' AND cal_date=?",
                (day,)).fetchone()
            if row is not None and not int(row[0]):
                print("[shadow] %s 非交易日，跳过" % day)
                return 0
        except sqlite3.Error:
            pass

        rows = sp.load_snapshot_file(a.snapshot_file) if a.snapshot_file else None
        res = sp.run_shadow(conn, trade_date=day, cfg=cfg, snapshot_rows=rows,
                            cache_dir=a.cache_dir, limit=a.limit,
                            with_adj=not a.no_adj)

        # ---- 红线自检：影子跑完后权威池只数没变、signal_quote 当日行没被写 ----（证据，不断言）
        sq_today = conn.execute(
            "SELECT COUNT(*) FROM signal_quote WHERE trade_date=?", (day,)).fetchone()[0]
        try:
            auth = conn.execute(
                "SELECT COUNT(*) FROM pool_registry_member WHERE pool_id='authority'").fetchone()[0]
        except sqlite3.Error:
            auth = -1
        res["signalQuoteRowsToday"] = int(sq_today)
        res["authorityCodes"] = int(auth)
    finally:
        conn.close()

    print("[shadow] %s %s | 目标 %d / 成功 %d / 失败 %d | 覆盖 %.2f%% | 当日新鲜 %.2f%%"
          % (day, res["status"], res["poolIntentCount"], res["codesOk"], res["codesFail"],
             100 * res["coverage"], 100 * res["quoteFreshRatio"]))
    print("[shadow] 行情耗时 %.0fs | 复权覆盖率 %.2f%% | 复权新鲜度 %.2f%% | 复权耗时 %.0fs"
          % (res["elapsedSec"], 100 * res["adjCoverage"], 100 * res["adjFreshRatio"],
             res["adjElapsedSec"]))
    print("[shadow] 影子表写入(upsert) %d 行 | 缓存 %.1f MB | signal_quote 当日 %d 行（应等于生产 run）"
          % (res["quoteRows"], res["cacheBytes"] / 1048576.0, res["signalQuoteRowsToday"]))
    print("[shadow] 权威池 authority = %d 只" % res["authorityCodes"])
    spot = res.get("spotFetch") or {}
    if spot.get("truncated"):
        # 目标池缩水时值班第一眼要看到的就是这个：是哪个节点、第几页没取完。
        print("[shadow] 快照取数不完整（目标池缩水先归因这里，不是市场变化）：")
        for t in spot["truncated"]:
            print("[shadow]   %s 第 %d 页：%s" % (t["node"], t["page"], t["reason"]))
    if spot.get("emptyNodes"):
        print("[shadow] 节点空返回：%s" % "、".join(spot["emptyNodes"]))
    if res["status"] != "ok":
        print("[shadow] 状态说明：%s" % res["note"])
    if res["failReasons"]:
        print("[shadow] 失败原因：" + json.dumps(res["failReasons"], ensure_ascii=False))
    if res["pruned"]["removed"]:
        print("[shadow] 清理旧缓存 %d 个文件 / %.1f MB"
              % (len(res["pruned"]["removed"]), res["pruned"]["bytes"] / 1048576.0))
    if a.json_out:
        with open(a.json_out, "w", encoding="utf-8") as fh:
            json.dump(res, fh, ensure_ascii=False, indent=2)
        print("[shadow] 统计 → %s" % a.json_out)
    return 0 if res["status"] == "ok" else 1


if __name__ == "__main__":
    raise SystemExit(main())
