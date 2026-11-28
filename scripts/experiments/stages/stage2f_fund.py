# stage2_exp.py - win-rate experiment over cached daily bars. ASCII only.
import os, sys, json, math, bisect, time
from types import SimpleNamespace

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
os.makedirs(EXP, exist_ok=True)

LOGF = P(EXP, "stage2.log")
def log(*a):
    with open(LOGF, "a", encoding="utf-8") as f:
        f.write(" ".join(str(x) for x in a) + NL)

import sqlite3
import factor_lib as fl
import tradability as td

FETCH_END = "2026-09-30"
CAL_START = "2024-03-15"

only_vars = sys.argv[1].split(",") if len(sys.argv) > 1 and sys.argv[1] not in ("", "all") else None
only_wins = sys.argv[2].split(",") if len(sys.argv) > 2 and sys.argv[2] not in ("", "all") else None
suffix = sys.argv[3] if len(sys.argv) > 3 else ""
dump = len(sys.argv) > 4 and sys.argv[4] == "dumppicks"
DUMPDIR = os.path.join(EXP, "picks")

data = json.load(open(P(EXP, "bars_cache.json"), encoding="utf-8"))
bars_raw = data["bars"]
index_raw = data["index"]["sh000001"]
series = {}
for code, bl in bars_raw.items():
    bl2 = sorted(bl, key=lambda x: x["date"])
    series[code] = ([b["date"] for b in bl2],
                    [(b["open"], b["high"], b["low"], b["close"], b["volume"], b["amount"]) for b in bl2])
iraw = sorted(index_raw, key=lambda x: x["date"])
idx_dates = [b["date"] for b in iraw]
idx_close = [b["close"] for b in iraw]
log("cache codes=%d idx=%d" % (len(series), len(idx_dates)))

db = P(ROOT, "data", "quant_data.db")
conn = sqlite3.connect("file:" + db.replace(SEP, "/") + "?mode=ro", uri=True)
cal_days = [r[0] for r in conn.execute(
    "select cal_date from trade_calendar where is_open=1 and cal_date between ? and ? order by cal_date",
    (CAL_START, FETCH_END))]
conn.close()
log("cal=%d %s..%s" % (len(cal_days), cal_days[0], cal_days[-1]))

def f_mom(c):
    if len(c) < 21 or not c[-21]:
        return None
    return round((c[-1] / c[-21] - 1.0) * 100.0, 6)

def f_ma(c):
    if len(c) < 20:
        return None
    ma = sum(c[-20:]) / 20.0
    if not ma:
        return None
    return round((c[-1] / ma - 1.0) * 100.0, 6)

def f_ar(a):
    if len(a) < 20:
        return None
    l = sum(a[-20:]) / 20.0
    if not l:
        return None
    return round((sum(a[-5:]) / 5.0) / l, 6)

def f_vol(c):
    if len(c) < 21:
        return None
    rets = []
    for i in range(len(c) - 20, len(c)):
        if c[i - 1]:
            rets.append(c[i] / c[i - 1] - 1.0)
    if len(rets) < 2:
        return None
    m = sum(rets) / len(rets)
    var = sum((r - m) ** 2 for r in rets) / (len(rets) - 1)
    return round(math.sqrt(var) * math.sqrt(244.0) * 100.0, 6)

t0 = time.time()
frames = {}
for day in cal_days:
    F = {"close": {}, "prev": {}, "mom": {}, "ma": {}, "ar": {}, "vol": {},
         "ma20": {}, "amt20": {}, "trad": {}, "utag": {}}
    for code, (dates, arr) in series.items():
        j = bisect.bisect_right(dates, day)
        if j < 21:
            continue
        win = arr[max(0, j - 40):j]
        c = [r[3] for r in win]
        a = [r[5] for r in win]
        F["close"][code] = c[-1]
        F["prev"][code] = c[-2] if len(c) >= 2 else None
        F["mom"][code] = f_mom(c)
        F["ma"][code] = f_ma(c)
        F["ar"][code] = f_ar(a)
        F["vol"][code] = f_vol(c)
        F["ma20"][code] = sum(c[-20:]) / 20.0 if len(c) >= 20 else None
        F["amt20"][code] = sum(a[-20:]) / 20.0 if len(a) >= 20 else None
        if dates[j - 1] == day:
            b = SimpleNamespace(close=c[-1], high=win[-1][1], low=win[-1][2], volume=win[-1][4])
            ok, tag, _ = td.assess(b, F["prev"][code], code, "")
            F["trad"][code] = 1 if ok else 0
            F["utag"][code] = tag
        else:
            F["trad"][code] = 0
            F["utag"][code] = "NO_DATA"
    frames[day] = F
log("frames=%d %.0fs" % (len(frames), time.time() - t0))
FUNDC = json.load(open(P(EXP, "fund_cache.json"), encoding="utf-8"))
import datetime as _dt
def _d10s(v):
    return str(v)[:10] if v else ""
FY = {}
FYR = {}
FF = {}
for _code, _v in FUNDC.items():
    FY[_code] = sorted([(_d10s(r.get("NOTICE_DATE")), r.get("SJLTZ")) for r in _v["yjbb"] if r.get("NOTICE_DATE")], key=lambda t: t[0])
    FYR[_code] = sorted([(_d10s(r.get("REPORTDATE")), r.get("SJLTZ")) for r in _v["yjbb"] if r.get("REPORTDATE")], key=lambda t: t[0])
    FF[_code] = sorted([(_d10s(r.get("NOTICE_DATE")), r.get("FORECAST_STATE")) for r in _v["yjyg"] if r.get("NOTICE_DATE")], key=lambda t: t[0])
def _latest(seq, day, max_age=None):
    best = None
    for d, val in seq:
        if d <= day:
            best = (d, val)
        else:
            break
    if best is None:
        return None
    if max_age is not None:
        if (_dt.date.fromisoformat(day) - _dt.date.fromisoformat(best[0])).days > max_age:
            return None
    return best
def fund_sjltz(code, day):
    b = _latest(FY.get(code, []), day)
    return b[1] if b else None
def fund_sjltz_leak(code, day):
    b = _latest(FYR.get(code, []), day)
    return b[1] if b else None
def fund_forecast(code, day, max_age=180):
    b = _latest(FF.get(code, []), day, max_age)
    return b[1] if b else None
FUNDCOV = {}
for _day in [cal_days[0], cal_days[len(cal_days)//2], cal_days[-1]]:
    _F = frames[_day]
    _n1 = sum(1 for c in _F["close"] if fund_sjltz(c, _day) is not None)
    _n2 = sum(1 for c in _F["close"] if fund_forecast(c, _day) is not None)
    FUNDCOV[_day] = (_n1, _n2, len(_F["close"]))
for _day in cal_days:
    _F = frames[_day]
    _F["fund"] = {c: fund_sjltz(c, _day) for c in _F["close"].keys()}
log("fund_cache loaded codes=%d cov=%s" % (len(FUNDC), FUNDCOV))
print("FUNDCOV %s" % FUNDCOV)


# sanity: compare inline factors with project factor_lib on a few samples
sd = 0.0
nc = 0
for k in range(0, len(cal_days), 37):
    day = cal_days[k]
    for code in list(series.keys())[::53]:
        dates, arr = series[code]
        j = bisect.bisect_right(dates, day)
        if j < 21:
            continue
        lo = max(0, j - 40)
        obars = [fl.Bar(dates[q], arr[q][0], arr[q][1], arr[q][2], arr[q][3], arr[q][4], arr[q][5]) for q in range(lo, j)]
        for nm, par, mine in (("momentum_20", {"window": 20.0}, frames[day]["mom"].get(code)),
                              ("ma_position_20", {"window": 20.0}, frames[day]["ma"].get(code)),
                              ("amount_ratio_5_20", {"short": 5.0, "long": 20.0}, frames[day]["ar"].get(code)),
                              ("volatility_20", {"window": 20.0}, frames[day]["vol"].get(code))):
            pv = fl.compute_one(fl.get_factor(nm), obars, par)
            if pv is not None and mine is not None:
                sd = max(sd, abs(pv - mine))
                nc += 1
log("factor_sanity checked=%d maxabsdiff=%.3e" % (nc, sd))

def regime_at(day, window, thr):
    j = bisect.bisect_right(idx_dates, day)
    if j < window + 1:
        return "unknown"
    base = idx_close[j - 1 - window]
    last = idx_close[j - 1]
    if not base:
        return "unknown"
    mom = (last / base - 1.0) * 100.0
    if mom > thr:
        return "bull"
    if mom < -thr:
        return "bear"
    return "unknown"

FACT = {"fund": {"hb": True, "bull": True, "bear": True},
        "mom": {"hb": False, "bull": True, "bear": False},
        "ma": {"hb": False, "bull": True, "bear": False},
        "ar": {"hb": True, "bull": None, "bear": None},
        "vol": {"hb": False, "bull": None, "bear": None}}

def direction(key, regime, mode):
    if mode == "adaptive":
        if regime == "bull" and FACT[key]["bull"] is not None:
            return FACT[key]["bull"]
        if regime == "bear" and FACT[key]["bear"] is not None:
            return FACT[key]["bear"]
    return FACT[key]["hb"]

def norm_rank(vals, higher):
    pairs = [(c, v) for c, v in vals.items() if v is not None]
    out = {c: None for c in vals}
    if not pairs:
        return out
    pairs.sort(key=lambda kv: kv[1], reverse=bool(higher))
    n = len(pairs)
    if n == 1:
        out[pairs[0][0]] = 1.0
        return out
    for i, (code, _) in enumerate(pairs):
        out[code] = round(1.0 - i / float(n - 1), 6)
    return out

def add_bars(day, hold):
    j = bisect.bisect_right(cal_days, day)
    if j - 1 + hold < len(cal_days):
        return cal_days[j - 1 + hold]
    return "9999-99-99"

def run_variant(cfg, days):
    hold = cfg["hold"]
    top_n = cfg["top_n"]
    factors = cfg["factors"]
    filters = cfg.get("filters", ())
    use_trad = cfg.get("trad", True)
    rw = cfg.get("regime_window", 20)
    thr = cfg.get("regime_thr", 0.0)
    reg_log = {}
    picks = []
    sr_tot = 0
    sr_trd = 0
    for day in days:
        F = frames[day]
        regime = regime_at(day, rw, thr)
        reg_log[day] = regime
        codes = list(F["close"].keys())
        if filters:
            keep = []
            vs = None
            av = None
            for c in codes:
                okf = True
                for name in filters:
                    if name == "trend":
                        ma20 = F["ma20"].get(c)
                        if ma20 is None:
                            okf = False
                            break
                        if regime == "bull":
                            if not (F["close"][c] > ma20):
                                okf = False
                                break
                        else:
                            if not (F["close"][c] < ma20):
                                okf = False
                                break
                    elif name == "vol_cap":
                        if vs is None:
                            vs = sorted(v for v in F["vol"].values() if v is not None)
                        med = vs[len(vs) // 2] if vs else None
                        v = F["vol"].get(c)
                        if med is None or v is None or v > med:
                            okf = False
                            break
                    elif name == "fund_inc":
                        st = fund_forecast(c, day, 180)
                        if st != "increase":
                            okf = False
                            break
                    elif name == "fund_profit_leak":
                        v = fund_sjltz_leak(c, day)
                        if v is None or v <= 0:
                            okf = False
                            break
                    elif name == "fund_profit":
                        v = fund_sjltz(c, day)
                        if v is None or v <= 0:
                            okf = False
                            break
                    elif name == "liq_floor":
                        if av is None:
                            av = sorted(v for v in F["amt20"].values() if v is not None)
                        lo = av[int(len(av) * 0.20)] if av else None
                        v = F["amt20"].get(c)
                        if lo is None or v is None or v < lo:
                            okf = False
                            break
                if okf:
                    keep.append(c)
            codes = keep
        if not codes:
            continue
        norm = {}
        for key, w in factors:
            norm[key] = norm_rank({c: F[key].get(c) for c in codes}, direction(key, regime, cfg["dir_mode"]))
        scored = []
        for c in codes:
            num = 0.0
            den = 0.0
            for key, w in factors:
                n = norm[key].get(c)
                if n is None:
                    continue
                num += w * n
                den += w
            scored.append((c, round(num / den, 6) if den > 0 else None))
        ranked = sorted(scored, key=lambda kv: (kv[1] is None, -(kv[1] or 0.0), kv[0]))
        top = [(c, s) for c, s in ranked if s is not None][:top_n]
        sr_tot += len(top)
        for c, s in top:
            if F["trad"][c]:
                sr_trd += 1
            if use_trad and not F["trad"][c]:
                continue
            if (not use_trad) and F["utag"][c] == "NO_DATA":
                continue
            dates, arr = series[c]
            j = bisect.bisect_right(dates, day)
            settle = j - 1 + hold
            rec = {"day": day, "code": c, "close": F["close"][c], "score": s,
                   "regime": regime, "tradable": F["trad"][c], "utag": F["utag"][c]}
            if settle < len(arr):
                rec["hold_close"] = arr[settle][3]
                rec["return_pct"] = round((arr[settle][3] / F["close"][c] - 1.0) * 100.0, 4)
                rec["hit"] = 1 if rec["return_pct"] > 0 else 0
            else:
                rec["hold_close"] = None
                rec["return_pct"] = None
                rec["hit"] = 0
            rec["hold_date"] = dates[settle] if settle < len(arr) else None
            picks.append(rec)
    return picks, reg_log, sr_tot, sr_trd

def stats(picks, days, hold):
    settled = [p for p in picks if p["return_pct"] is not None]
    n = len(settled)
    win = sum(1 for p in settled if p["hit"])
    rets = [p["return_pct"] for p in settled]
    avg = sum(rets) / n if n else 0.0
    med = sorted(rets)[n // 2] if n else 0.0
    bret = []
    for d in days:
        j = bisect.bisect_right(idx_dates, d)
        if j - 1 + hold < len(idx_dates):
            bret.append((idx_close[j - 1 + hold] / idx_close[j - 1] - 1.0) * 100.0)
    bench = sum(bret) / len(bret) if bret else 0.0
    by_day = {}
    for p in picks:
        by_day.setdefault(p["day"], []).append(p)
    cohorts = [(d, by_day[d], add_bars(d, hold)) for d in days if by_day.get(d)]
    nav_days = [d for d in cal_days if days[0] <= d <= idx_dates[-1]]
    nav = 1.0
    peak = 1.0
    mdd = 0.0
    nav_pts = []
    bpts = []
    j0 = bisect.bisect_right(idx_dates, days[0]) - 1
    if j0 < 0:
        j0 = 0
    for t in nav_days:
        r = 0.0
        for d, cohort, stop in cohorts:
            if t < d or t >= stop:
                continue
            w = (1.0 / hold) / len(cohort)
            for p in cohort:
                dates2, arr2 = series[p["code"]]
                jt = bisect.bisect_right(dates2, t)
                if jt < 2 or jt > len(arr2):
                    continue
                p0 = arr2[jt - 2][3]
                p1 = arr2[jt - 1][3]
                if p0:
                    r += w * (p1 / p0 - 1.0)
        nav *= (1.0 + r)
        nav_pts.append((t, round(nav, 5)))
        jj = bisect.bisect_right(idx_dates, t)
        if jj >= 1 and idx_close[j0]:
            bpts.append((t, round(idx_close[jj - 1] / idx_close[j0], 5)))
        if nav > peak:
            peak = nav
        dd = nav / peak - 1.0
        if dd < mdd:
            mdd = dd
    return {"n": n, "win": win, "win_rate": (win / n if n else 0.0), "avg": round(avg, 4),
            "median": round(med, 4), "bench": round(bench, 4), "excess": round(avg - bench, 4),
            "mdd": round(mdd, 6), "nav_final": round(nav - 1.0, 6), "pending": len(picks) - n,
            "best": max(rets) if rets else None, "worst": min(rets) if rets else None,
            "nav_series": nav_pts, "bench_series": bpts}

WINDOWS = [("IS", "2024-04-01", "2025-12-31"),
           ("IS_EARLY", "2024-04-01", "2025-06-30"),
           ("IS_LATE", "2025-07-01", "2025-12-31"),
           ("OOS", "2026-01-02", "2026-09-30"),
           ("REPRO", "2026-03-02", "2026-09-30")]
WDAYS = {nm: [d for d in cal_days if a <= d <= b] for nm, a, b in WINDOWS}

ALL4 = [("mom", 0.40), ("ma", 0.30), ("ar", 0.15), ("vol", 0.15)]
MOMA = [("mom", 0.55), ("ma", 0.45)]
NOVOL = [("mom", 0.45), ("ma", 0.35), ("ar", 0.20)]

def V(name, **kw):
    cfg = {"hold": 10, "top_n": 5, "factors": ALL4, "filters": (), "trad": True,
           "dir_mode": "adaptive", "regime_window": 20, "regime_thr": 0.0}
    cfg.update(kw)
    cfg["name"] = name
    return cfg

VARIANTS = [V("F00_base_adaptive"),
            V("F01_filter_forecast_inc", filters=("fund_inc",)),
            V("F02_filter_sjltz_pos", filters=("fund_profit",)),
            V("F03_filter_both", filters=("fund_inc", "fund_profit")),
            V("F04_add_fund_factor", factors=[("mom", 0.30), ("ma", 0.25), ("ar", 0.15), ("vol", 0.15), ("fund", 0.15)]),
            V("F05_fund_factor_mom_ma", factors=[("mom", 0.45), ("ma", 0.35), ("fund", 0.20)]),
            V("F06_filter_both_top3", filters=("fund_inc", "fund_profit"), top_n=3),
            V("F07_leak_sjltz", filters=("fund_profit_leak",)),
            V("F08_leak_both", filters=("fund_inc", "fund_profit_leak"))]

out = {"windows": {nm: {"start": a, "end": b, "days": len(WDAYS[nm])} for nm, a, b in WINDOWS},
       "results": {}}
RP = P(EXP, "exp_results" + suffix + ".json")
if os.path.exists(RP):
    try:
        out = json.load(open(RP, encoding="utf-8"))
        out.setdefault("results", {})
    except Exception:
        pass

for cfg in VARIANTS:
    nm = cfg["name"]
    if only_vars and nm not in only_vars:
        continue
    rec = out["results"].get(nm, {})
    rec["cfg"] = {k: (v if k != "factors" else [list(x) for x in v]) for k, v in cfg.items()}
    for wnm, _, _ in WINDOWS:
        if only_wins and wnm not in only_wins:
            continue
        days = WDAYS[wnm]
        if not days:
            continue
        t1 = time.time()
        picks, reg_log, sr_tot, sr_trd = run_variant(cfg, days)
        st = stats(picks, days, cfg["hold"])
        st["signal_days"] = len(days)
        st["picks_per_day"] = round(len(picks) / len(days), 3)
        st["ann_turnover"] = round(242.0 / cfg["hold"], 1)
        st["avg_concurrent"] = round(len(picks) / len(days) * cfg["hold"], 1)
        st["fill_rate"] = round(sr_trd / sr_tot, 4) if sr_tot else None
        st["regime_mix"] = {r: sum(1 for v in reg_log.values() if v == r) for r in ("bull", "bear", "unknown")}
        st["sec"] = round(time.time() - t1, 1)
        if dump:
            os.makedirs(DUMPDIR, exist_ok=True)
            json.dump(picks, open(os.path.join(DUMPDIR, nm + "_" + wnm + ".json"), "w", encoding="utf-8"))
        rec[wnm] = st
        log("%s %s n=%d wr=%.4f avg=%.3f exc=%.3f mdd=%.4f fill=%s %.1fs" % (nm, wnm, st["n"], st["win_rate"], st["avg"], st["excess"], st["mdd"], st["fill_rate"], st["sec"]))
    out["results"][nm] = rec
    json.dump(out, open(RP, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

json.dump(out, open(RP, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
log("DONE_STAGE2 suffix=%s" % suffix)
