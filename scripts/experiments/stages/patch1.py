# patch1.py - fix stage2_exp.py: suspended codes must not be tradable
import os
fp = "C:" + chr(92) + "Users" + chr(92) + "Administrator" + chr(92) + "_qsexp" + chr(92) + "stage2_exp.py"
s = open(fp, encoding="utf-8").read()

old1 = """        b = SimpleNamespace(close=c[-1], high=win[-1][1], low=win[-1][2], volume=win[-1][4])
        ok, tag, _ = td.assess(b, F["prev"][code], code, "")
        F["trad"][code] = 1 if ok else 0
        F["utag"][code] = tag
"""
new1 = """        if dates[j - 1] == day:
            b = SimpleNamespace(close=c[-1], high=win[-1][1], low=win[-1][2], volume=win[-1][4])
            ok, tag, _ = td.assess(b, F["prev"][code], code, "")
            F["trad"][code] = 1 if ok else 0
            F["utag"][code] = tag
        else:
            F["trad"][code] = 0
            F["utag"][code] = "NO_DATA"
"""
assert s.count(old1) == 1, "old1 count=%d" % s.count(old1)
s = s.replace(old1, new1)

old2 = """            if use_trad and not F["trad"][c]:
                continue
"""
new2 = """            if use_trad and not F["trad"][c]:
                continue
            if (not use_trad) and F["utag"][c] == "NO_DATA":
                continue
"""
assert s.count(old2) == 1, "old2 count=%d" % s.count(old2)
s = s.replace(old2, new2)

open(fp, "w", encoding="utf-8").write(s)
print("patched ok", len(s))
