# -*- coding: utf-8 -*-
"""中性化 IC 检查（neutralize-check-0.1.0，2026-10-23 甲方拍板·排期项落地）。

【回答的问题】
打分集因子（量能比已退出，剩 3 个）+ 观察席 momentum_12_1 的 IC 里，
有多少只是**行业/市值暴露**的影射？中性化（先行业去均值、后 log 市值残差，
见 src/quant/signals/neutralize.py）之后还剩多少？

【口径与近似（如实标注，不许洗）】
· 行业 = 东财当前行业分类（近似：分类本身不追求逐时点；point-in-time 行业史
  无免费数据源，结论里标「行业近似」）。
· 市值 = 百度股市通 总市值 日频全历史（period=全部），逐日取「≤T 的最近一档」
  ——as-of 安全，绝不拿未来的市值解释过去。
· 标签 = T+1 开盘 → T+5 收盘（ic_metrics 定死）；design 段 2024-01-01 ~
  2025-12-31，不碰 holdout。
· 池 = signal_quote 当前成分（幸存者偏差，只作相对证据）。

【数据缓存（都是一次性重活，落 data/neutralize/ 下，断网可复跑）】
· industry_map.csv   行业表（~86 次行业成分调用）——--refresh-industry 重建
· mv_history.csv     市值序列（~300 次逐票调用）——缺哪只补哪只，
                     --refresh-mv 全量重建

【产物】
data/neutralize_check.json + 控制台摘要。只读库与在线行情，不落库、不改配置。
"""
import csv
import json
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "core"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

VERSION = "neutralize-check-0.1.0"
DESIGN_START, DESIGN_END = "2024-01-01", "2025-12-31"
FETCH_START = "2023-06-01"          # 留 warmup（momentum_12_1 要 253 根）
HORIZON = 5
MIN_NAMES = 30
FACTOR_NAMES = ("momentum_20", "ma_position_20", "volatility_20", "momentum_12_1")

NEU_DIR = os.path.join(ROOT, "data", "neutralize")
INDUSTRY_CSV = os.path.join(NEU_DIR, "industry_map.csv")
MV_CSV = os.path.join(NEU_DIR, "mv_history.csv")
OUT_JSON = os.path.join(ROOT, "data", "neutralize_check.json")

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import sqlite3                                      # noqa: E402
import factor_lib as fl                             # noqa: E402
from quant.signals import factor_lib_ext as fx      # noqa: E402
from quant.signals import neutralize as nz          # noqa: E402
import ic_metrics as icm                            # noqa: E402
import backtest_core as bt                          # noqa: E402


def _pool(conn):
    day = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date=?", (day,))]
    return day, codes


def _trading_days(conn):
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date BETWEEN ? AND ? "
        "ORDER BY cal_date", (DESIGN_START, DESIGN_END)).fetchall()
    return [r[0] for r in rows]


# ---------------------------------------------------------------------------
# 行业表（申万当前三级行业分类，近似 + 纳入时间半 point-in-time）
# 说明：东财行业接口本机实测被掐（push2.eastmoney.com 沙箱/网络不通），
#       申万接口实测可通；三级行业够细（335 个），且成分带「纳入时间」，
#       逐日分组时只用 纳入时间 ≤ T 的成员——行业近似里尽量少塞未来。
# ---------------------------------------------------------------------------
def build_industry_map(refresh=False):
    """返回 {code: [(industry, in_date), ...]}；in_date 可为 None。"""
    if not refresh and os.path.exists(INDUSTRY_CSV):
        out: Dict[str, list] = {}
        with open(INDUSTRY_CSV, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                out.setdefault(row["code"], []).append(
                    (row["industry"], row["in_date"] or None))
        if out:
            print("行业表缓存 %d 只（%s）" % (len(out), os.path.relpath(INDUSTRY_CSV, ROOT)))
            return out
    import akshare as ak
    info = ak.sw_index_third_info()
    out: Dict[str, list] = {}
    n_ind = 0
    for i, r in info.iterrows():
        ind_code, ind_name = str(r["行业代码"]), str(r["行业名称"])
        try:
            cons = ak.sw_index_third_cons(symbol=ind_code)
        except Exception as exc:                         # noqa: BLE001
            print("  行业 %s 成分取不到：%s" % (ind_name, type(exc).__name__))
            continue
        n_ind += 1
        for _, cr in cons.iterrows():
            code = str(cr["股票代码"]).split(".")[0].zfill(6)
            in_date = str(cr.get("纳入时间") or "") or None
            out.setdefault(code, []).append((ind_name, in_date))
        if n_ind % 40 == 0:
            print("  申万三级成分 %d/%d…" % (n_ind, len(info)))
        time.sleep(0.1)
    os.makedirs(NEU_DIR, exist_ok=True)
    with open(INDUSTRY_CSV, "wb") as f:
        buf = ["code,industry,in_date,fetched_at"]
        for c in sorted(out):
            for g, d in out[c]:
                buf.append("%s,%s,%s,%s" % (c, g, d or "", time.strftime("%Y-%m-%d")))
        f.write(("\n".join(buf) + "\n").encode("utf-8"))
    print("行业表重建 %d 只 / %d 个三级行业 → %s"
          % (len(out), n_ind, os.path.relpath(INDUSTRY_CSV, ROOT)))
    return out


def _groups_as_of(ind_map, day):
    """逐日分组：只用纳入时间 ≤ T 的行业归属（缺纳入时间的按当前归属近似）。"""
    out = {}
    for code, entries in ind_map.items():
        pick = None
        for g, d in entries:
            if d and d <= day:
                pick = g if pick is None else pick   # 取最早纳入的那条（近似）
                break
            if not d:
                pick = g                              # 无纳入时间：按当前归属
                break
        if pick:
            out[code] = pick
    return out


# ---------------------------------------------------------------------------
# 市值序列（日频全历史，逐票缓存、缺哪只补哪只）
# ---------------------------------------------------------------------------
def build_mv_map(codes, refresh=False) -> Dict[str, Dict[str, float]]:
    """{code: {date: 总市值(亿)}}。缺的票现补（含新票），--refresh-mv 全量重建。"""
    os.makedirs(NEU_DIR, exist_ok=True)
    have: Dict[str, Dict[str, float]] = {}
    if not refresh and os.path.exists(MV_CSV):
        with open(MV_CSV, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                have.setdefault(row["code"], {})[row["date"]] = float(row["mv"])
    missing = [c for c in codes if c not in have]
    print("市值缓存已有 %d 只，需补 %d 只" % (len(have), len(missing)))
    if missing:
        import akshare as ak
        ok = 0
        for i, c in enumerate(missing, 1):
            try:
                df = ak.stock_zh_valuation_baidu(symbol=c, indicator="总市值",
                                                 period="全部")
                d = {str(r["date"]): float(r["value"]) for _, r in df.iterrows()
                     if FETCH_START <= str(r["date"]) <= DESIGN_END}
                if d:
                    have[c] = d
                    ok += 1
            except Exception as exc:                 # noqa: BLE001
                print("  %s 市值取不到：%s" % (c, type(exc).__name__))
            if i % 25 == 0:
                print("  市值 %d/%d…" % (i, len(missing)))
            time.sleep(0.2)
        rows = ["code,date,mv"]
        for c in sorted(have):
            for d in sorted(have[c]):
                rows.append("%s,%s,%s" % (c, d, have[c][d]))
        with open(MV_CSV, "wb") as f:
            f.write(("\n".join(rows) + "\n").encode("utf-8"))
        print("市值缓存写 %s（新补 %d/%d 只）" % (os.path.relpath(MV_CSV, ROOT), ok, len(missing)))
    return have


def _size_as_of(mv_one: Dict[str, float], day: str) -> Optional[float]:
    """≤T 的最近一档市值（as-of 安全：绝不引用 T 之后的市值）。"""
    best = None
    for d, v in mv_one.items():
        if d <= day and (best is None or d > best):
            best = d
    return mv_one[best] if best is not None else None


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    refresh_industry = "--refresh-industry" in argv
    refresh_mv = "--refresh-mv" in argv

    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    try:
        pool_day, codes = _pool(conn)
        days = _trading_days(conn)
    finally:
        conn.close()
    print("池 %d 只（signal_quote %s）；design %s ~ %s 共 %d 个信号日"
          % (len(codes), pool_day, DESIGN_START, DESIGN_END, len(days)))

    groups_map = build_industry_map(refresh=refresh_industry)
    mv = build_mv_map(codes, refresh=refresh_mv)

    specs = [s for s in list(fl.all_factors()) + list(fx.EXTERNAL_FACTORS)
             if s.name in FACTOR_NAMES]
    specs.sort(key=lambda s: FACTOR_NAMES.index(s.name))
    params_map = {s.name: fl.resolve_params(s, signal_env.load_cfg(), signal_env.cget_float)
                  for s in specs}

    print("取数中（%s 起，留 warmup）…" % FETCH_START)
    bars, _src, failures = bt.fetch_history_bars(codes, FETCH_START, DESIGN_END,
                                                 lambda c: c, [])
    print("取到 %d 只，失败 %d" % (len(bars), len(failures)))

    per = {s.name: {"raw": [], "neu": []} for s in specs}   # name -> IC 序列
    days_used = 0
    for day in days:
        ymap = {}
        windows = {}
        for code, lst in bars.items():
            if not lst:
                continue
            future = [b for b in lst if b.date > day]
            if len(future) < HORIZON or not future[0].open:
                continue
            entry, settle = future[0], future[HORIZON - 1]
            if not entry.open or not settle.close:
                continue
            ymap[code] = settle.close / entry.open - 1.0
            window = [b for b in lst if b.date <= day]      # as-of 截断（含 T）
            if len(window) >= 20:
                windows[code] = window
        if len(ymap) < MIN_NAMES or len(windows) < MIN_NAMES:
            continue
        days_used += 1
        groups = _groups_as_of(groups_map, day)
        sizes = {c: _size_as_of(mv[c], day) for c in windows if c in mv}
        n_size = sum(1 for v in sizes.values() if v is not None)
        for s in specs:
            fmap = {}
            for code, window in windows.items():
                if len(window) < s.min_bars:
                    continue
                try:
                    v = fl.compute_one(s, window, params_map[s.name])
                except Exception:                            # noqa: BLE001
                    v = None
                if v is not None:
                    fmap[code] = v
            if len(fmap) < MIN_NAMES:
                continue
            per[s.name]["raw"].append(icm.rank_ic(fmap, ymap))
            neu, meta = nz.neutralize_cross_section(fmap, groups=groups, sizes=sizes)
            per[s.name]["neu"].append(icm.rank_ic(neu, ymap))
            per[s.name].setdefault("_meta", meta)
            per[s.name]["_n_size"] = n_size

    out = {"version": VERSION, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
           "design_window": [DESIGN_START, DESIGN_END], "horizon": HORIZON,
           "days_used": days_used,
           "approx_notes": [
               "行业=申万当前三级行业分类（近似；逐日只用纳入时间 ≤T 的成员，半 point-in-time）",
               "市值=百度股市通总市值日频全历史，逐日取 ≤T 最近一档（as-of 安全）",
               "中性化=先行业去均值、后 log 市值 OLS 残差（两步近似；行业与市值不正交时有少量残余）",
               "池=signal_quote 当前成分，含幸存者偏差，只作相对证据",
           ],
           "factors": {}}
    for s in specs:
        p = per[s.name]
        raw = icm.icir_stats(p["raw"])
        neu = icm.icir_stats(p["neu"])
        out["factors"][s.name] = {
            "label": s.label,
            "raw": {k: raw[k] for k in ("n", "ic_mean", "icir", "t", "positive_ratio")},
            "neutralized": {k: neu[k] for k in ("n", "ic_mean", "icir", "t",
                                                "positive_ratio")},
            "neutralize_meta": {k: v for k, v in p.get("_meta", {}).items()},
            "size_coverage": p.get("_n_size"),
        }
        print("%-18s 毛IC %s(t=%s) → 中性化后 %s(t=%s)  [市值覆盖 %s/日]"
              % (s.name, raw["ic_mean"], raw["t"], neu["ic_mean"], neu["t"],
                 p.get("_n_size")))

    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with open(OUT_JSON, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("→ " + os.path.relpath(OUT_JSON, ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
