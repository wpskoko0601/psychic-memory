# -*- coding: ascii -*-
import os
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
SC = os.path.join(ROOT, "logs", "exp", "scripts")
src = open(os.path.join(SC, "stage2_exp.py"), encoding="utf-8").read()

def rep(old, new):
    global src
    assert src.count(old) == 1, ("anchor", src.count(old), old[:70])
    src = src.replace(old, new)

INS = """FUNDC = json.load(open(P(EXP, "fund_cache.json"), encoding="utf-8"))
import datetime as _dt
def _d10s(v):
    return str(v)[:10] if v else ""
FY = {}
FF = {}
for _code, _v in FUNDC.items():
    FY[_code] = sorted([(_d10s(r.get("NOTICE_DATE")), r.get("SJLTZ")) for r in _v["yjbb"] if r.get("NOTICE_DATE")], key=lambda t: t[0])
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
"""

rep('log("frames=%d %.0fs" % (len(frames), time.time() - t0))',
    'log("frames=%d %.0fs" % (len(frames), time.time() - t0))' + chr(10) + INS)

rep('FACT = {"mom": {"hb": False, "bull": True, "bear": False},',
    'FACT = {"fund": {"hb": True, "bull": True, "bear": True},' + chr(10) + '        "mom": {"hb": False, "bull": True, "bear": False},')

rep('                    elif name == "liq_floor":',
    '                    elif name == "fund_inc":' + chr(10) +
    '                        st = fund_forecast(c, day, 180)' + chr(10) +
    '                        if st != "increase":' + chr(10) +
    '                            okf = False' + chr(10) +
    '                            break' + chr(10) +
    '                    elif name == "fund_profit":' + chr(10) +
    '                        v = fund_sjltz(c, day)' + chr(10) +
    '                        if v is None or v <= 0:' + chr(10) +
    '                            okf = False' + chr(10) +
    '                            break' + chr(10) +
    '                    elif name == "liq_floor":')

i = src.index('VARIANTS = [V("V01_base_adaptive_h10_t5")')
j = src.index('regime_window=40)]', i) + len('regime_window=40)]')
NEWV = ('VARIANTS = [V("F00_base_adaptive"),' + chr(10) +
        '            V("F01_filter_forecast_inc", filters=("fund_inc",)),' + chr(10) +
        '            V("F02_filter_sjltz_pos", filters=("fund_profit",)),' + chr(10) +
        '            V("F03_filter_both", filters=("fund_inc", "fund_profit")),' + chr(10) +
        '            V("F04_add_fund_factor", factors=[("mom", 0.30), ("ma", 0.25), ("ar", 0.15), ("vol", 0.15), ("fund", 0.15)]),' + chr(10) +
        '            V("F05_fund_factor_mom_ma", factors=[("mom", 0.45), ("ma", 0.35), ("fund", 0.20)]),' + chr(10) +
        '            V("F06_filter_both_top3", filters=("fund_inc", "fund_profit"), top_n=3)]')
src = src[:i] + NEWV + src[j:]

open(os.path.join(SC, "stage2f_fund.py"), "w", encoding="utf-8").write(src)
print("WROTE stage2f_fund.py bytes=%d" % len(src))
