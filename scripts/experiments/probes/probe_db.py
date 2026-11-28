# -*- coding: utf-8 -*-
import os, sys, sqlite3, datetime as dt
ROOT = "D:\\" + "".join(chr(c) for c in (0x91CF,0x5316,0x7CFB,0x7EDF))
SIG = os.path.join(ROOT, "src", "quant", "signals")
DAT = os.path.join(ROOT, "src", "quant", "data")
for p in (SIG, DAT, os.path.join(ROOT,"src"), ROOT):
    if p not in sys.path: sys.path.insert(0, p)
import quote_source as qs
db = os.path.join(ROOT, "data", "quant_data.db")
conn = sqlite3.connect(db)
print("cal min/max:", conn.execute("select min(cal_date),max(cal_date) from trade_calendar").fetchone())
print("exchanges:", conn.execute("select exchange,count(*) from trade_calendar group by exchange").fetchall())
for y in ("2024","2025","2026"):
    print("open", y, conn.execute("select count(*) from trade_calendar where is_open=1 and cal_date like ?", (y+"%",)).fetchone()[0])
print("tables:")
for r in conn.execute("select name from sqlite_master where type='table' order by name"):
    try:
        n = conn.execute("select count(*) from '%s'" % r[0]).fetchone()[0]
    except Exception as e:
        n = "ERR"
    print("  ", r[0], n)
pool_path = os.path.join(ROOT, "data", "hs300_pool.txt")
codes = [c.strip() for c in open(pool_path, encoding="utf-8").read().split(",") if c.strip()]
print("pool size:", len(codes))
print("has 688:", any(c.startswith("688") for c in codes), "has 8/4:", any(c[:1] in ("8","4") for c in codes))
print("--- source reach test (600519) ---")
for label, fn in (("sina", qs.fetch_sina_history), ("tencent", qs.fetch_tencent_history)):
    try:
        bars = fn("600519", "2023-06-01", "2026-09-30", "贵州茅台")
        print(label, "count=", len(bars), "min=", bars[0].date if bars else None, "max=", bars[-1].date if bars else None)
    except Exception as e:
        print(label, "FAILED:", type(e).__name__, e)
