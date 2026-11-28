# -*- coding: ascii -*-
import os, json, datetime as dt
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
EXP = os.path.join(ROOT, "logs", "exp")
SC = os.path.join(EXP, "scripts")
p = os.path.join(SC, "stage2f_fund.py")
src = open(p, encoding="utf-8").read()

def rep(old, new):
    global src
    assert src.count(old) == 1, ("anchor", src.count(old), old[:70])
    src = src.replace(old, new)

A1 = '    FY[_code] = sorted([(_d10s(r.get("NOTICE_DATE")), r.get("SJLTZ")) for r in _v["yjbb"] if r.get("NOTICE_DATE")], key=lambda t: t[0])'
rep(A1, A1 + chr(10) + '    FYR[_code] = sorted([(_d10s(r.get("REPORTDATE")), r.get("SJLTZ")) for r in _v["yjbb"] if r.get("REPORTDATE")], key=lambda t: t[0])')
rep('FY = {}' + chr(10) + 'FF = {}', 'FY = {}' + chr(10) + 'FYR = {}' + chr(10) + 'FF = {}')
rep('def fund_forecast(code, day, max_age=180):',
    'def fund_sjltz_leak(code, day):' + chr(10) +
    '    b = _latest(FYR.get(code, []), day)' + chr(10) +
    '    return b[1] if b else None' + chr(10) +
    'def fund_forecast(code, day, max_age=180):')
rep('                    elif name == "fund_profit":',
    '                    elif name == "fund_profit_leak":' + chr(10) +
    '                        v = fund_sjltz_leak(c, day)' + chr(10) +
    '                        if v is None or v <= 0:' + chr(10) +
    '                            okf = False' + chr(10) +
    '                            break' + chr(10) +
    '                    elif name == "fund_profit":')
old_last = '            V("F06_filter_both_top3", filters=("fund_inc", "fund_profit"), top_n=3)]'
rep(old_last, '            V("F06_filter_both_top3", filters=("fund_inc", "fund_profit"), top_n=3),' + chr(10) +
    '            V("F07_leak_sjltz", filters=("fund_profit_leak",)),' + chr(10) +
    '            V("F08_leak_both", filters=("fund_inc", "fund_profit_leak"))]')

open(p, "w", encoding="utf-8").write(src)
print("PATCHED bytes=%d" % len(src))

gap = []
for code, v in json.load(open(os.path.join(EXP, "fund_cache.json"), encoding="utf-8")).items():
    for r in v["yjbb"]:
        nd, rd = r.get("NOTICE_DATE"), r.get("REPORTDATE")
        if not nd or not rd:
            continue
        d1 = dt.date.fromisoformat(str(rd)[:10]); d2 = dt.date.fromisoformat(str(nd)[:10])
        g = (d2 - d1).days
        if g >= 0:
            gap.append(g)
gap.sort()
n = len(gap)
print("YJBB records with both dates=%d" % n)
print("lookahead_days min=%d p10=%d p25=%d median=%d p75=%d p90=%d max=%d mean=%.1f" % (
    gap[0], gap[int(n*0.10)], gap[int(n*0.25)], gap[n//2], gap[int(n*0.75)], gap[int(n*0.90)], gap[-1], sum(gap)/n))
