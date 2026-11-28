# -*- coding: utf-8 -*-
"""回填除权调整因子 adj_factor（backfill_adj_factors-0.1.0，2026-10-25）。

把第一步第 2 项的「除权调整」真正落地：对 PIT 历史成分并集里的每只票，
取 不复权 + 后复权 日线 → 算 adj_factor → 落主库 adj_factor 表。

用法（在仓根目录运行）：
    python scripts/backfill_adj_factors.py                # 默认跑，断点续跑
    python scripts/backfill_adj_factors.py --force        # 重跑已存在的票
    python scripts/backfill_adj_factors.py --limit 5      # 只试前 5 只（冒烟）
    python scripts/backfill_adj_factors.py --db data/quant_data.db

设计约定：
  · universe = PIT 所有快照的成分并集（覆盖历史上进过池的所有票）；
  · 区间固定 2023-01-01 ~ 今天，足够覆盖 PIT 起点(2023-12-08)之前的因子基准；
  · 断点续跑：库里已有该票因子则跳过（--force 覆盖）；
  · 单票失败不中断，最后汇总成功/失败数；
  · 轻度节流 per_sleep（默认 0.15s）避免被源掐。
"""
from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import time
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src"))

from quant.data import adjust_factor_source as afs   # noqa: E402
from quant.data import adjust_store as astore         # noqa: E402
from quant.data.pit_universe import load_pit_timeline  # noqa: E402

DEFAULT_START = "2023-01-01"


def universe_codes(pit_path: str) -> list:
    """PIT 所有快照成分并集。"""
    tl = load_pit_timeline(pit_path)
    codes = set()
    for snap in tl.get("snapshots", []):
        for c in snap.get("codes", []):
            codes.add(str(c).strip().zfill(6))
    return sorted(codes)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="回填 adj_factor（除权调整因子）")
    ap.add_argument("--db", default=None, help="库路径（默认 QS_DB_PATH 或 data/quant_data.db）")
    ap.add_argument("--pit", default=os.path.join(ROOT, "data", "pit_universe.json"),
                    help="PIT 时间轴文件")
    ap.add_argument("--start", default=DEFAULT_START, help="起始日 yyyy-mm-dd")
    ap.add_argument("--end", default=date.today().isoformat(), help="截止日 yyyy-mm-dd")
    ap.add_argument("--limit", type=int, default=0, help="只跑前 N 只（冒烟测试）")
    ap.add_argument("--force", action="store_true", help="重跑已存在的票")
    ap.add_argument("--per-sleep", type=float, default=0.15, help="每只间隔秒")
    ap.add_argument("--universe", choices=["pit", "daily-pool", "all"], default="pit",
                    help="取数范围：pit=PIT 快照并集（默认，向后兼容）；"
                         "daily-pool=signal_quote 日更池全量；all=两者并集。"
                         "【2026-11-02】日更池 4617 只里 4247 只没有复权历史（因子研究天花板），"
                         "根治需按日更池补。")
    args = ap.parse_args(argv)

    if not os.path.exists(args.pit):
        print("[错误] PIT 文件不存在：%s" % args.pit)
        return 2

    codes = universe_codes(args.pit)
    if args.universe in ("daily-pool", "all"):
        # 日更池 = signal_quote 里出现过的全部票（含历史）；与 PIT 并集合并后排序
        con = sqlite3.connect(args.db or os.path.join(ROOT, "data", "quant_data.db"))
        pool = {str(r[0]).strip().zfill(6)
                for r in con.execute("select distinct code from signal_quote")}
        con.close()
        print("[范围] 日更池 %d 只，PIT 并集 %d 只" % (len(pool), len(codes)))
        codes = sorted(set(codes) | pool) if args.universe == "all" else sorted(pool)
    if not codes:
        print("[错误] PIT 里没有任何成分")
        return 2
    if args.limit > 0:
        codes = codes[:args.limit]

    db = astore.resolve_db(args.db)
    os.makedirs(os.path.dirname(db) or ".", exist_ok=True)
    conn = sqlite3.connect(db)
    astore.ensure_schema(conn)

    # 已落库 + 已登记的「永久不可得」都跳过（--force 也尊重 skip，因为 skip
    # 是真不可得：已退市或 sina/eastmoney 接口缺口，重试无意义）。
    skipped = {r[0] for r in astore.list_skipped(conn)}
    already = set()
    if not args.force:
        cur = conn.execute("SELECT DISTINCT code FROM adj_factor")
        already = {r[0] for r in cur.fetchall()}
    else:
        print("[提示] --force：重跑库内已落库票；skip 表登记的仍跳过")

    todo = [c for c in codes if c not in already and c not in skipped]
    print("universe=%d 只 | 已落库=%d | 已 skip=%d | 本次待跑=%d | 区间 %s~%s"
          % (len(codes), len(already), len(skipped), len(todo),
             args.start, args.end))

    ok_n = 0
    fail_n = 0
    t0 = time.time()
    for i, code in enumerate(todo):
        fac = afs.fetch_adj_factor(code, args.start, args.end, sleep=args.per_sleep)
        if fac:
            astore.store_adj_factors(conn, code, fac, afs.ADJ_VERSION)
            ok_n += 1
            print("  [%d/%d] %s ✅ %d 日因子" % (i + 1, len(todo), code, len(fac)))
        else:
            fail_n += 1
            astore.add_skip(conn, code,
                            "取数失败：sina/eastmoney 均无数据（可能已退市或接口缺口）")
            print("  [%d/%d] %s ❌ 取数失败（已登记 skip）" % (i + 1, len(todo), code))
        # 每 25 只提交一次心跳（store 内部已 commit，这里仅节奏）
        if (i + 1) % 25 == 0:
            print("    …进度 %d/%d，用时 %.0fs" % (i + 1, len(todo), time.time() - t0))

    total_codes = astore.count_stored_codes(conn)
    lo, hi = astore.stored_date_span(conn)
    conn.close()
    print("回填完成：本次成功 %d / 失败 %d；库内累计 %d 只票，因子区间 %s~%s，用时 %.0fs"
          % (ok_n, fail_n, total_codes, lo, hi, time.time() - t0))
    return 0 if fail_n == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
