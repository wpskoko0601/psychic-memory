# stage2c_diff.py - compare my engine picks vs the project engine picks
import os, sys, json, sqlite3
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
SEP = chr(92)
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
data = json.load(open(P(EXP, "bars_cache.json"), encoding="utf-8"))
def to_bars(lst):
    return [fl.Bar(b["date"], b["open"], b["high"], b["low"], b["close"], b["volume"], b["amount"], b.get("name", "")) for b in sorted(lst, key=lambda x: x["date"])]
bars = {c: to_bars(v) for c, v in data["bars"].items()}
idx = to_bars(data["index"]["sh000001"])
db = P(ROOT, "data", "quant_data.db")
conn = sqlite3.connect("file:" + db.replace(SEP, "/") + "?mode=ro", uri=True)
specs = fl.all_factors()
params_map = {s.name: fl.resolve_params(s, {}, signal_env.cget_float) for s in specs}
days = [r[0] for r in conn.execute("select cal_date from trade_calendar where is_open=1 and cal_date between ? and ? order by cal_date", ("2026-03-02", "2026-09-30"))]
conn.close()
po = bt.backtest_over_bars(days, bars, specs, params_map, 5, 10, "local-cache", index_bars=idx)
offset = {(p["trade_date"], p["code"]): p for p in po}
mine = json.load(open(P(EXP, "picks", "V01_base_adaptive_h10_t5_REPRO.json"), encoding="utf-8"))
mine_map = {(p["day"], p["code"]): p for p in mine}
only_off = sorted(set(offset) - set(mine_map))
only_min = sorted(set(mine_map) - set(offset))
print("official picks=%d mine=%d only_off=%d only_mine=%d" % (len(offset), len(mine_map), len(only_off), len(only_min)))
print("only_off sample:", only_off[:12])
print("only_mine sample:", only_min[:12])
common = set(offset) & set(mine_map)
d = [(k, offset[k]["return_pct"], mine_map[k]["return_pct"], offset[k]["close"], mine_map[k]["close"]) for k in common if offset[k]["return_pct"] != mine_map[k]["return_pct"]]
print("common=%d retdiff=%d" % (len(common), len(d)))
for row in d[:10]:
    print("  ", row)
print("DONE_STAGE2C")
