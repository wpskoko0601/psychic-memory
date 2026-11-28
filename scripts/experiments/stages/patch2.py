# patch2.py - round score like the project engine; optional pick dump
import os
fp = "C:" + chr(92) + "Users" + chr(92) + "Administrator" + chr(92) + "_qsexp" + chr(92) + "stage2_exp.py"
s = open(fp, encoding="utf-8").read()

old1 = "            scored.append((c, (num / den) if den > 0 else None))"
new1 = "            scored.append((c, round(num / den, 6) if den > 0 else None))"
assert s.count(old1) == 1, "old1=%d" % s.count(old1)
s = s.replace(old1, new1)

old2 = 'suffix = sys.argv[3] if len(sys.argv) > 3 else ""'
new2 = ('suffix = sys.argv[3] if len(sys.argv) > 3 else ""\n'
        'dump = len(sys.argv) > 4 and sys.argv[4] == "dumppicks"\n'
        'DUMPDIR = os.path.join(EXP, "picks")')
assert s.count(old2) == 1
s = s.replace(old2, new2)

old3 = '        st["sec"] = round(time.time() - t1, 1)'
new3 = ('        st["sec"] = round(time.time() - t1, 1)\n'
        '        if dump:\n'
        '            os.makedirs(DUMPDIR, exist_ok=True)\n'
        '            json.dump(picks, open(os.path.join(DUMPDIR, nm + "_" + wnm + ".json"), "w", encoding="utf-8"))')
assert s.count(old3) == 1
s = s.replace(old3, new3)

open(fp, "w", encoding="utf-8").write(s)
print("patched2 ok", len(s))
