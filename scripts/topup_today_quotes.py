# -*- coding: utf-8 -*-
"""补当日全池行情到 signal_quote（topup_today_quotes-0.1.0，2026-11-02）。

背景（2026-11-02 事故）：signal_quote 的全量行情**没有每日增量写入者**——
全靠 backfill_signal_quote_history.py 的不定期手工回填（其 END_DATE 曾钉死 2026-10-30）。
当天 15:35 的 recommend 因此只能用「当日盘中增量（~300 只）」当候选池，
今天 11-02 只有 278 只（正常 4,616）⇒ 名单基于 6% 残池。

本脚本：对最近一个完整交易日（参照日）的每只票，拉腾讯不复权日K近 10 根，
把「参照日之后的交易日」的行 upsert 进 signal_quote（口径与既有行一致：
不复权、volume=股、amount=close×volume、source='backfill-hist'）。
幂等：ON CONFLICT(trade_date,code) DO UPDATE。

用法：backend/.venv 或系统 python 均可（纯标准库）
    python scripts/topup_today_quotes.py                # 参照日=最近第二个有行交易日
    python scripts/topup_today_quotes.py --ref 2026-10-30
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "quant_data.db")
# 【2026-11-03 巡检 E24】出网直连：本脚本自身持有 urllib 调用面，显式调一次 apply_direct()
# （backfill 模块内也会调，幂等；写在这里是为了让「这条链路已躲开宿主代理」在源码里可查）
try:
    from quant.core import netenv as _netenv  # type: ignore

    _netenv.apply_direct()
except Exception:
    pass  # 兜底：取不到 netenv 就走原路径（代理环境），只丢"直连"这一层保护
# 复用已验证可用的取数实现（ifzq.gtimg.cn/newfqkline，含直连保护与主机回退）
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import backfill_signal_quote_history as _bq  # noqa: E402

_bq.END_DATE = time.strftime("%Y-%m-%d")  # 放宽区间到今天（原常量钉死 2026-10-30）


def _to_symbol(code: str) -> str:
    if code.startswith(("60", "68", "90", "11", "5", "9")):
        return "sh" + code
    if code.startswith(("0", "3", "2", "12", "15", "16", "18")):
        return "sz" + code
    if code.startswith(("4", "8", "92")):
        return "bj" + code
    return "sz" + code


def _fetch_klines(code: str) -> list[tuple]:
    """全史不复权日K [(date, o, h, l, c, vol_shares, amount)]，复用 backfill 的实现。"""
    return _bq.fetch_unadj(code)


def main(argv=None) -> int:
    ref = None
    if "--ref" in argv:
        ref = argv[argv.index("--ref") + 1]
    con = sqlite3.connect(DB, timeout=30)
    con.execute("PRAGMA busy_timeout=30000")
    if not ref:
        days = [r[0] for r in con.execute(
            "select distinct trade_date from signal_quote order by trade_date desc limit 3")]
        # 参照日 = 最近第二个「大批量」日（最新一天可能是残缺的当日）
        counts = {r[0]: r[1] for r in con.execute(
            "select trade_date, count(distinct code) from signal_quote where trade_date in "
            "(%s) group by trade_date" % ",".join("?" * len(days)), days)}
        big = [d for d in days if counts.get(d, 0) > 1000]
        if not big:
            print("[错误] 找不到大批量参照日", counts)
            return 2
        ref = big[0]
    codes = [r[0] for r in con.execute(
        "select distinct code from signal_quote where trade_date=?", (ref,))]
    existing = {r[0] for r in con.execute(
        "select distinct code from signal_quote where trade_date >= ?", (ref,))}
    print(f"[参照日] {ref} | 池 {len(codes)} 只 | {ref} 之后已有行的票 {len(existing)}", flush=True)

    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    ok = fail = 0
    lock_write = __import__("threading").Lock()

    def work(code: str):
        # 线程只取数；写库统一回主线程（sqlite3 连接默认禁止跨线程使用）
        try:
            return _fetch_klines(code)
        except Exception:
            return []

    all_rows: list[tuple] = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        for i, bars in enumerate(pool.map(work, codes), 1):
            code = codes[i - 1]
            if not bars:
                fail += 1
            else:
                ok += 1
                for b in bars:
                    # b: (date, open, high, low, close, vol_shares, amount)
                    if len(b) < 7 or b[0] <= ref:
                        continue
                    d, o, h, l, c, vol, amount = b[0], float(b[1]), float(b[2]), float(b[3]), float(b[4]), float(b[5]), float(b[6])
                    all_rows.append((d, code, None, o, h, l, c, vol, amount, "", "backfill-hist", now))
            if i % 500 == 0 or i == len(codes):
                print(f"[{i}/{len(codes)}] 取数成功 {ok} · 失败 {fail}", flush=True)

    for r in all_rows:
        con.execute(
            "insert into signal_quote (trade_date,code,name,open,high,low,close,"
            "volume,amount,run_id,source,created_at) values (?,?,?,?,?,?,?,?,?,?,?,?) "
            "on conflict(trade_date,code) do update set open=excluded.open,"
            "high=excluded.high,low=excluded.low,close=excluded.close,"
            "volume=excluded.volume,amount=excluded.amount,created_at=excluded.created_at",
            r)
    con.commit()
    print(f"[写库] upsert {len(all_rows)} 行")

    n = con.execute("select count(distinct code) from signal_quote where trade_date>=?", (ref,)).fetchone()[0]
    print(f"[完成] 补行成功 {ok} 票 · 失败 {fail} 票 | {ref} 之后现有 {n} 只票有行")
    con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
