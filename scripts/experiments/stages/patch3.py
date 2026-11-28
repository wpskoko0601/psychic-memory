# patch3.py - add nav/bench series + a second round of IS-driven variants
fp = "C:" + chr(92) + "Users" + chr(92) + "Administrator" + chr(92) + "_qsexp" + chr(92) + "stage2_exp.py"
s = open(fp, encoding="utf-8").read()

o1 = "    nav = 1.0\n    peak = 1.0\n    mdd = 0.0\n"
n1 = "    nav = 1.0\n    peak = 1.0\n    mdd = 0.0\n    nav_pts = []\n    bpts = []\n    j0 = bisect.bisect_right(idx_dates, days[0]) - 1\n    if j0 < 0:\n        j0 = 0\n"
assert s.count(o1) == 1, "o1=%d" % s.count(o1)
s = s.replace(o1, n1)

o2 = "        nav *= (1.0 + r)\n        if nav > peak:\n            peak = nav\n"
n2 = ("        nav *= (1.0 + r)\n"
      "        nav_pts.append((t, round(nav, 5)))\n"
      "        jj = bisect.bisect_right(idx_dates, t)\n"
      "        if jj >= 1 and idx_close[j0]:\n"
      "            bpts.append((t, round(idx_close[jj - 1] / idx_close[j0], 5)))\n"
      "        if nav > peak:\n            peak = nav\n")
assert s.count(o2) == 1, "o2=%d" % s.count(o2)
s = s.replace(o2, n2)

o3 = '            "best": max(rets) if rets else None, "worst": min(rets) if rets else None}'
n3 = ('            "best": max(rets) if rets else None, "worst": min(rets) if rets else None,\n'
      '            "nav_series": nav_pts, "bench_series": bpts}')
assert s.count(o3) == 1, "o3=%d" % s.count(o3)
s = s.replace(o3, n3)

o4 = '            V("V20_single_mom_fixed", factors=[("mom", 1.0)], dir_mode="fixed")]'
n4 = ('            V("V20_single_mom_fixed", factors=[("mom", 1.0)], dir_mode="fixed"),\n'
      '            V("V21_mom_adaptive_h20", factors=[("mom", 1.0)], hold=20),\n'
      '            V("V22_mom_adaptive_t3", factors=[("mom", 1.0)], top_n=3),\n'
      '            V("V23_mom_adaptive_liq", factors=[("mom", 1.0)], filters=("liq_floor",)),\n'
      '            V("V24_mom_adaptive_regime40", factors=[("mom", 1.0)], regime_window=40),\n'
      '            V("V25_mom_ma_adaptive_h20", factors=MOMA, hold=20),\n'
      '            V("V26_all4_liq_regime40", filters=("liq_floor",), regime_window=40)]')
assert s.count(o4) == 1, "o4=%d" % s.count(o4)
s = s.replace(o4, n4)

open(fp, "w", encoding="utf-8").write(s)
print("patched3 ok", len(s))
