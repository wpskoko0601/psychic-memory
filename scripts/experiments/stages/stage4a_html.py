# stage4a_html.py - charts + comparison table (archived copy)
import os, json
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
EXP = os.path.join(ROOT, "logs", "exp")
A = json.load(open(os.path.join(EXP, "agg.json"), encoding="utf-8"))
FULL = json.load(open(os.path.join(EXP, "exp_results_v2.json"), encoding="utf-8"))
V = A["variants"]

def s(v, w, k, d=0.0):
    return V.get(v, {}).get(w, {}).get(k, d)
WR = lambda v, w: s(v, w, "win_rate", 0.0) * 100.0
pc = lambda x, n=1: ("%." + str(n) + "f") % x
sg = lambda x, n=2: ("%+." + str(n) + "f") % x
md = lambda v, w: abs(s(v, w, "mdd", 0.0)) * 100.0
INFO = {
 "V01": ("现有出厂配置（4因子·自适应方向·持有10日·前5名）", "本轮基准"),
 "V02": ("同上但方向固定（关掉市态自适应）", "对照：验证自适应方向的价值"),
 "V03": ("基准但持有5日", "持有期"),
 "V04": ("基准但持有20日", "持有期"),
 "V05": ("4因子·固定方向·持有20日", "持有期+方向"),
 "V06": ("只留动量因子·自适应·持有10日", "因子组合"),
 "V07": ("动量+均线位置·自适应·持有10日", "因子组合"),
 "V08": ("动量+均线位置·固定方向·持有10日", "因子组合+方向"),
 "V09": ("基准但只取前3名", "选股数"),
 "V10": ("基准但取前10名", "选股数"),
 "V11": ("基准+趋势过滤（多头买均线上方、空头买均线下方）", "过滤"),
 "V12": ("基准+波动率过滤（剔除波动率高于中位数的标的）", "过滤"),
 "V13": ("基准+流动性下限（剔除20日均额最低的20%）", "过滤"),
 "V14": ("基准+趋势过滤+流动性下限", "过滤"),
 "V15": ("基准但市态判定窗口改10日", "市态参数"),
 "V16": ("基准但市态判定窗口改40日", "市态参数"),
 "V17": ("基准但市态判定加±1%死区", "市态参数"),
 "V18": ("基准但不做可成交过滤（只看信号命中率）", "可成交性"),
 "V19": ("基准但去掉年化波动因子（3因子）", "因子组合"),
 "V20": ("只用动量·固定方向", "因子+方向"),
 "V21": ("只用动量·自适应·持有20日", "第二轮·样本内择优"),
 "V22": ("只用动量·自适应·持有10日·只取前3名", "第二轮·样本内择优"),
 "V23": ("只用动量·自适应·持有10日+流动性下限", "第二轮·样本内择优"),
 "V24": ("只用动量·自适应·持有10日·市态判定窗口40日", "第二轮"),
 "V25": ("动量+均线位置·自适应·持有20日", "第二轮"),
 "V26": ("4因子·自适应·持有10日+流动性下限+市态窗口40日", "第二轮"),
}
ORDER = sorted(V)
short = lambda v: v.split("_")[0]
PAD = 52

def scatter(w=880, h=380):
    xs = [WR(v, "IS") for v in ORDER]
    ys = [WR(v, "OOS") for v in ORDER]
    x0, x1 = min(xs) - 1.5, max(xs) + 1.5
    y0, y1 = min(ys) - 1.5, max(ys) + 1.5
    fx = lambda x: PAD + (x - x0) / (x1 - x0) * (w - 2 * PAD)
    fy = lambda y: h - PAD - (y - y0) / (y1 - y0) * (h - 2 * PAD)
    o = ["<svg viewBox='0 0 %d %d' width='100%%' role='img'>" % (w, h)]
    o.append("<rect x='0' y='0' width='%d' height='%d' fill='#fff'/>" % (w, h))
    gx = int(x0)
    while gx <= x1:
        o.append("<line x1='%s' y1='%s' x2='%s' y2='%s' stroke='#eaeef2'/>" % (pc(fx(gx)), PAD, pc(fx(gx)), h - PAD))
        o.append("<text x='%s' y='%s' font-size='11' fill='#57606a' text-anchor='middle'>%d</text>" % (pc(fx(gx)), h - PAD + 16, gx))
        gx += 2
    gy = int(y0)
    while gy <= y1:
        o.append("<line x1='%s' y1='%s' x2='%s' y2='%s' stroke='#eaeef2'/>" % (PAD, pc(fy(gy)), w - PAD, pc(fy(gy))))
        o.append("<text x='%s' y='%s' font-size='11' fill='#57606a' text-anchor='end'>%d</text>" % (PAD - 6, pc(fy(gy) + 4), gy))
        gy += 2
    lo = max(x0, y0); hi = min(x1, y1)
    o.append("<line x1='%s' y1='%s' x2='%s' y2='%s' stroke='#cf222e' stroke-dasharray='6 4'/>" % (pc(fx(lo)), pc(fy(lo)), pc(fx(hi)), pc(fy(hi))))
    o.append("<text x='%s' y='%s' font-size='11' fill='#cf222e'>45°线：样本内外一样好</text>" % (pc(fx(hi) + 6), pc(fy(hi) + 4)))
    for v in ORDER:
        x, y = WR(v, "IS"), WR(v, "OOS")
        col = "#1f6feb"; r = 4
        if short(v) == "V24":
            col = "#cf222e"; r = 6
        elif short(v) in ("V21", "V23", "V06", "V22"):
            col = "#1a7f37"; r = 5
        o.append("<circle cx='%s' cy='%s' r='%d' fill='%s' fill-opacity='0.85'/>" % (pc(fx(x)), pc(fy(y)), r, col))
        if short(v) in ("V24", "V21", "V23", "V06", "V22", "V01", "V02", "V19"):
            o.append("<text x='%s' y='%s' font-size='11' fill='#24292f'>%s</text>" % (pc(fx(x) + 8), pc(fy(y) + 4), short(v)))
    o.append("<text x='%s' y='%s' font-size='12' fill='#24292f' text-anchor='middle'>样本内胜率 %%</text>" % (w / 2, h - 12))
    o.append("<text x='16' y='%s' font-size='12' fill='#24292f' transform='rotate(-90 16 %s)' text-anchor='middle'>样本外胜率 %%</text>" % (h / 2, h / 2))
    o.append("</svg>")
    return "".join(o)

def bars(items, w=880, rowh=34):
    h = len(items) * rowh + 56
    o = ["<svg viewBox='0 0 %d %d' width='100%%' role='img'>" % (w, h)]
    x0 = 150
    scale = (w - x0 - 110) / 60.0
    for i, (lab, a, b) in enumerate(items):
        y = 24 + i * rowh
        o.append("<text x='%d' y='%d' font-size='12' fill='#24292f' text-anchor='end'>%s</text>" % (x0 - 8, y + 12, lab))
        o.append("<rect x='%d' y='%d' width='%s' height='11' fill='#8c959f' rx='2'/>" % (x0, y, pc(a * scale)))
        o.append("<rect x='%d' y='%d' width='%s' height='11' fill='#1f6feb' rx='2'/>" % (x0, y + 13, pc(b * scale)))
        o.append("<text x='%d' y='%d' font-size='11' fill='#57606a'>IS %s%% / OOS %s%%</text>" % (x0 + int(60 * scale) + 8, y + 12, pc(a), pc(b)))
    o.append("<text x='%d' y='14' font-size='12' fill='#57606a'>%s</text>" % (x0, "灰=样本内(2024-04~2025-12)　蓝=样本外(2026-01~2026-09)"))
    o.append("</svg>")
    return "".join(o)

def lines(series, w=880, h=320):
    allv = []
    for nm, pts, col in series:
        allv += [p[1] for p in pts]
    lo, hi = min(allv), max(allv)
    n = max(len(p) for nm, p, c in series)
    o = ["<svg viewBox='0 0 %d %d' width='100%%' role='img'>" % (w, h)]
    o.append("<rect x='%d' y='16' width='%d' height='%d' fill='#fafbfc'/>" % (PAD, w - 2 * PAD, h - 48))
    fx = lambda i: PAD + i / float(max(1, n - 1)) * (w - 2 * PAD)
    fy = lambda v: h - 32 - (v - lo) / (hi - lo) * (h - 64)
    step = (hi - lo) / 5.0
    for k in range(6):
        v = lo + k * step
        o.append("<line x1='%s' y1='%s' x2='%s' y2='%s' stroke='#eaeef2'/>" % (PAD, pc(fy(v)), w - PAD, pc(fy(v))))
        o.append("<text x='%s' y='%s' font-size='11' fill='#57606a' text-anchor='end'>%s</text>" % (PAD - 6, pc(fy(v) + 4), pc(v, 2)))
    for nm, pts, col in series:
        d = " ".join("%s,%s" % (pc(fx(i)), pc(fy(p[1]))) for i, p in enumerate(pts))
        o.append("<polyline points='%s' fill='none' stroke='%s' stroke-width='1.8'/>" % (d, col))
    for j, (nm, pts, col) in enumerate(series):
        o.append("<rect x='%d' y='%d' width='10' height='10' fill='%s'/>" % (PAD + j * 210, h - 22, col))
        o.append("<text x='%d' y='%d' font-size='11' fill='#24292f'>%s</text>" % (PAD + j * 210 + 14, h - 13, nm))
    o.append("</svg>")
    return "".join(o)

def navof(v, w, step=2):
    return [(p[0], p[1]) for p in FULL["results"][v].get(w, {}).get("nav_series", [])[::step]]

CP = "#cf222e"; C1 = "#1a7f37"; C2 = "#0969da"; C3 = "#8250df"
ch_scatter = scatter()
ch_bars = bars([(short(v) + " " + INFO[short(v)][1][:6], WR(v, "IS"), WR(v, "OOS")) for v in ORDER])
ch_oos = lines([("V24 动量+窗口40", navof("V24_mom_adaptive_regime40", "OOS"), CP),
                ("V21 动量+持有20", navof("V21_mom_adaptive_h20", "OOS"), C1),
                ("V23 动量+流动性", navof("V23_mom_adaptive_liq", "OOS"), C2),
                ("V01 出厂基准", navof("V01_base_adaptive_h10_t5", "OOS"), "#8c959f"),
                ("大盘基准(sh000001)", FULL["results"]["V01_base_adaptive_h10_t5"]["OOS"].get("bench_series", [])[::2], "#bf8700")])
ch_is = lines([("V21 动量+持有20", navof("V21_mom_adaptive_h20", "IS", 3), C1),
               ("V22 动量+前3名", navof("V22_mom_adaptive_t3", "IS", 3), C3),
               ("V01 出厂基准", navof("V01_base_adaptive_h10_t5", "IS", 3), "#8c959f"),
               ("大盘基准(sh000001)", FULL["results"]["V01_base_adaptive_h10_t5"]["IS"].get("bench_series", [])[::3], "#bf8700")])
rows = []
for v in ORDER:
    c = V[v]["cfg"]
    f = "+".join(x[0] for x in c.get("factors", []))
    dm = "自适应" if c.get("dir_mode") == "adaptive" else "固定"
    ft = ",".join(c.get("filters", [])) or "—"
    rows.append("<tr><td class='l'><b>%s</b> %s</td><td>%s</td><td>%s</td><td class='l'>%s</td><td>%s</td><td class='l'>%s</td><td>%s</td><td class='hl'>%s</td><td>%s</td><td>%s</td><td class='hl'>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%d</td></tr>" % (
        short(v), INFO[short(v)][0], c.get("hold"), c.get("top_n"), f, dm, ft, pc(242.0 / c.get("hold")),
        pc(WR(v, "IS")), sg(s(v, "IS", "avg")), sg(s(v, "IS", "excess")),
        pc(WR(v, "OOS")), sg(s(v, "OOS", "avg")), sg(s(v, "OOS", "excess")), pc(md(v, "OOS")), s(v, "OOS", "n", 0)))
json.dump({"scatter": ch_scatter, "bars": ch_bars, "oos": ch_oos, "is": ch_is, "table": "\n".join(rows)},
          open(os.path.join(EXP, "html_parts.json"), "w", encoding="utf-8"), ensure_ascii=False)
print("S4A ok rows=%d scatter=%d bars=%d oos=%d is=%d" % (len(ORDER), len(ch_scatter), len(ch_bars), len(ch_oos), len(ch_is)))
