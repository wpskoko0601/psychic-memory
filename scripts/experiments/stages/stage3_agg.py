# stage3_agg.py - compact aggregate + provenance copy
import os, json, shutil
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
EXP = os.path.join(ROOT, "logs", "exp")
R = json.load(open(os.path.join(EXP, "exp_results_v2.json"), encoding="utf-8"))
RES = R["results"]
agg = {"windows": R["windows"], "variants": {}}
for name, rec in RES.items():
    v = {"cfg": rec.get("cfg", {})}
    for w, st in rec.items():
        if w == "cfg":
            continue
        v[w] = {k: val for k, val in st.items() if k not in ("nav_series", "bench_series")}
    agg["variants"][name] = v
json.dump(agg, open(os.path.join(EXP, "agg.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
dst = os.path.join(EXP, "scripts")
os.makedirs(dst, exist_ok=True)
src = "C:" + chr(92) + "Users" + chr(92) + "Administrator" + chr(92) + "_qsexp"
for f in sorted(os.listdir(src)):
    if f.endswith(".py"):
        shutil.copy2(os.path.join(src, f), os.path.join(dst, f))
print("agg variants=%d" % len(agg["variants"]))
for n in sorted(agg["variants"]):
    r = agg["variants"][n]
    i = r.get("IS", {})
    o = r.get("OOS", {})
    print("%s | IS n=%d wr=%.4f avg=%.3f exc=%.3f | OOS n=%d wr=%.4f avg=%.3f exc=%.3f mdd=%.4f fill=%s" % (
        n, i.get("n", 0), i.get("win_rate", 0), i.get("avg", 0), i.get("excess", 0),
        o.get("n", 0), o.get("win_rate", 0), o.get("avg", 0), o.get("excess", 0), o.get("mdd", 0), o.get("fill_rate")))
print("scripts:", sorted(os.listdir(dst)))
