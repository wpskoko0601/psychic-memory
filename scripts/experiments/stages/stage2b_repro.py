# stage2b_repro.py - fidelity check: run the project's own engine on the cached bars.
import os, sys, json, sqlite3

CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
SEP = chr(92)
NL = chr(10)

def P(*a):
    return os.path.join(*a)

SIG = P(ROOT, "src", "quant", "signals")
DAT = P(ROOT, "src", "quant", "data")
EXP = P(ROOT, "logs", "exp")
for p in (SIG, DAT, P(ROOT, "src"), ROOT):
    if p not in sys.path:
        sys.path.insert(0, p)

import factor_lib as fl
import signal_env
import backtest_core as bt

FETCH_END = "2026-09-30"
data = json.load(open(P(EXP, "bars_cache.json"), encoding="utf-8"))

def to_bars(lst):
    return [fl.Bar(b["date"], b["open"], b["high"], b["low"], b["close"], b["volume"], b["amount"], b.get("name", "")) for b in sorted(lst, key=lambda x: x["date"])]

bars = {c: to_bars(v) for c, v in data["bars"].items()}
idx = to_bars(data["index"]["sh000001"])
print("codes=%d idx=%d idx_last=%s" % (len(bars), len(idx), idx[-1].date))

lasts = {}
for c, bl in bars.items():
    lasts[bl[-1].date] = lasts.get(bl[-1].date, 0) + 1
print("last-date histogram (top):", sorted(lasts.items(), key=lambda kv: -kv[1])[:5])
lasts0 = {}
for c, bl in bars.items():
    lasts0[bl[0].date] = lasts0.get(bl[0].date, 0) + 1
print("first-date histogram (top):", sorted(lasts0.items(), key=lambda kv: -kv[1])[:5])

db = P(ROOT, "data", "quant_data.db")
conn = sqlite3.connect("file:" + db.replace(SEP, "/") + "?mode=ro", uri=True)
specs = fl.all_factors()
params_map = {s.name: fl.resolve_params(s, {}, signal_env.cget_float) for s in specs}
for label, a, b in (("REPRO", "2026-03-02", "2026-09-30"), ("OOS", "2026-01-02", "2026-09-30")):
    days = [r[0] for r in conn.execute(
        "select cal_date from trade_calendar where is_open=1 and cal_date between ? and ? order by cal_date", (a, b))]
    picks = bt.backtest_over_bars(days, bars, specs, params_map, 5, 10, "local-cache", index_bars=idx)
    st = bt.summarize_picks(picks)
    print(label, "days=%d" % len(days), "n=%d pending=%d wr=%.4f avg=%.3f best=%s worst=%s" % (
        st["sample_count"], st["pending_count"], st["win_rate"], st["avg_return"],
        st["best_return"], st["worst_return"]))
conn.close()
print("DONE_STAGE2B")
