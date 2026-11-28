# -*- coding: utf-8 -*-
"""Stage 1: fetch daily bars for the HS300 pool + SH index, cache to JSON.
uasge: python stage1_fetch.py [batch_size]
"""
import os, sys, json, time, datetime as dt

ROOT = "D:" + chr(92) + "量化系统"
SIG = os.path.join(ROOT, "src", "quant", "signals")
DAT = os.path.join(ROOT, "src", "quant", "data")
EXP = os.path.join(ROOT, "logs", "exp")
for p in (SIG, DAT, os.path.join(ROOT, "src"), ROOT):
    if p not in sys.path:
        sys.path.insert(0, p)
os.makedirs(EXP, exist_ok=True)
LOG = os.path.join(EXP, "stage1.log")
CACHE = os.path.join(EXP, "bars_cache.json")

def log(*a):
    line = " ".join(str(x) for x in a)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + chr(10))

batch = int(sys.argv[1]) if len(sys.argv) > 1 else 60

import quote_source as qs

FETCH_START = "2023-11-01"
FETCH_END = "2026-09-30"
order = [qs.SOURCE_SINA, qs.SOURCE_TENCENT]

pool_path = os.path.join(ROOT, "data", "hs300_pool.txt")
codes = [c.strip() for c in open(pool_path, encoding="utf-8").read().split(",") if c.strip()]

if os.path.exists(CACHE):
    data = json.load(open(CACHE, encoding="utf-8"))
else:
    data = {"fetch_start": FETCH_START, "fetch_end": FETCH_END, "bars": {}, "sources": {},
            "index": {}, "failures": [], "pool_size": len(codes)}

bars = data["bars"]
sources = data["sources"]
failures = data["failures"]
failed = set(f.split("(")[0] for f in failures)
todo = [c for c in codes if c not in bars and c not in failed][:batch]

log("RUN batch=%d todo=%d have=%d failed=%d" % (batch, len(todo), len(bars), len(failed)))

for code in todo:
    errs = []
    got = None
    used = None
    for s in order:
        try:
            got = qs._REAL_FETCHERS[s](code, FETCH_START, FETCH_END, "")
        except Exception as e:
            errs.append("%s:%s" % (s.split(":")[0], type(e).__name__))
            got = None
        if got:
            got = [b for b in got if b.date <= FETCH_END]
            used = s
            break
        errs.append("%s:empty" % s.split(":")[0])
    if got:
        bars[code] = [b.as_dict() for b in got]
        sources[code] = used
    else:
        failed.add(code)
        failures.append("%s(%s)" % (code, ",".join(errs)))
    log("  %s %s n=%s" % (code, used or "FAIL", len(got) if got else 0))

if not data["index"]:
    for s in order:
        try:
            got = qs._REAL_FETCHERS[s]("sh000001", FETCH_START, FETCH_END, "上证指数")
        except Exception as e:
            got = None
        if got:
            data["index"] = {"sh000001": [b.as_dict() for b in got]}
            log("index via %s n=%d %s..%s" % (s, len(got), got[0].date, got[-1].date))
            break

data["failures"] = failures
json.dump(data, open(CACHE, "w", encoding="utf-8"))

remaining = [c for c in codes if c not in bars and c not in failed]
log("SAVE have=%d remaining=%d failed=%d size=%d" % (len(bars), len(remaining), len(failed), os.path.getsize(CACHE)))
log("DONE_STAGE1 remaining=%d" % len(remaining))
