# -*- coding: utf-8 -*-
"""生产信号 · 选股准确度日报（signal-accuracy-0.2.0）。

从 0.1.0 的「只记录生产 A」升级为「A/B/C/D 四套打分并行记录」：

  A 当前生产：现有 score（动量/均线反向 + 低波动 0.15 + 量能 0）
  B 低波动：波动最低优先（rank(-vol) 0.8 + 量能 rank 0.2）
  C 趋势：动量/均线方向翻正（rank(mom) 0.4 + rank(ma) 0.4 + rank(量能) 0.2）
  D 波动残差：动量/均线先对波动做横截面回归，取残差再排序（剥离波动风格）

四套规则共用同一份 signal_row、同一批行情、同一个买入口径（T+1 开盘）、
同一个持有期（5/10 日）和同一套记录表；**不碰生产名单、不碰组合层、不碰资金**。
每天日更后跑一次，落 `signal_accuracy` 表 + `data/signal_accuracy.json`。

2026-11-05 决策模式拆分（甲方批准）：
  · variant F = 过滤模式（decision_mode='filter'）——**过滤剔除后按既有 rank 取前 N 只等权**
    （N=信号.候选数量）的收益 vs 全池，**不是全池等权**；没有 IC，也不再按模型分重排。
  · variant A/B/C/D = top10 口径（decision_mode='top10'）：既用于历史 run，也用于 filter
    模式下另存的**影子 run**（is_shadow=1，只记录不决策）。
  两类记录在 `signal_accuracy.decision_mode` 上分开，variant 也分开，**绝不混算**。

干净段口径：**2026-09-30~10-28 为污染/诊断段，不作能力证据；干净段起点 2026-10-29**。
本报告只读，不重算也不回暖历史留出段。

口径
----
· 只用当日**决策版本**的 signal_run（is_decision=1）；老库无标记时回退 latest_run。
· 买入价 = signal_quote 的 T+1 开盘，卖出价 = T+h 收盘，与模拟盘一致。
· 全池 = 当日 tradable=1 且四个因子 + score 都非空的票；四个 variant 用同一池。
· 样本不足/行情缺失的票跳过，note 写明；不补价、不猜。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sqlite3
import statistics
import sys
import traceback
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SIGNALS_DIR = os.path.join(ROOT, "src", "quant", "signals")
if SIGNALS_DIR not in sys.path:
    sys.path.insert(0, SIGNALS_DIR)

import signal_store as sstore          # noqa: E402

VERSION = "signal-accuracy-0.2.0"
DEFAULT_DB = os.path.join(ROOT, "data", "quant_data.db")
DEFAULT_JSON = os.path.join(ROOT, "data", "signal_accuracy.json")
TZ = dt.timezone(dt.timedelta(hours=8))

VARIANTS = {
    "A": "当前生产：现有 score（动量/均线反向 + 低波动 0.15）",
    "B": "低波动：rank(-波动) 0.8 + rank(量能) 0.2",
    "C": "趋势：rank(动量) 0.4 + rank(均线) 0.4 + rank(量能) 0.2",
    "D": "波动残差：动量/均线对波动回归后的残差",
    "F": "过滤模式：过滤剔除后按既有 rank 前 N 只等权（无 IC；不是全池等权）",
}
FILTER_VARIANT = "F"
CLEAN_START = "2026-10-29"
CONTAMINATED_WINDOW = ("2026-09-30", "2026-10-28")
CLEAN_NOTE = ("干净段：%s 起；%s~%s 为污染/诊断段，不作能力证据；历史留出段不重算不回暖"
              % (CLEAN_START, CONTAMINATED_WINDOW[0], CONTAMINATED_WINDOW[1]))
FACTOR_COLS = ("momentum_20", "ma_position_20", "volatility_20",
               "amount_ratio_5_20")


# ---------------------------------------------------------------------------
# 纯计算（自检直接调用，不依赖数据库）
# ---------------------------------------------------------------------------
def _rank(values):
    order = sorted(range(len(values)), key=lambda i: values[i])
    out = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            out[order[k]] = avg
        i = j + 1
    return out


def spearman(xs, ys):
    if len(xs) < 5:
        return None
    rx, ry = _rank(xs), _rank(ys)
    n = len(xs)
    mx, my = sum(rx) / n, sum(ry) / n
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    den = math.sqrt(sum((a - mx) ** 2 for a in rx) * sum((b - my) ** 2 for b in ry))
    return num / den if den else None


def cross_rank(values: dict) -> dict:
    """横截面名次转 0~1（越大越好）；并列同名次。"""
    if not values:
        return {}
    items = sorted(values.items(), key=lambda kv: kv[1])
    n = len(items)
    out = {}
    i = 0
    while i < n:
        j = i
        while j + 1 < n and items[j + 1][1] == items[i][1]:
            j += 1
        avg = ((i + j) / 2.0 / (n - 1)) if n > 1 else 1.0
        for k in range(i, j + 1):
            out[items[k][0]] = avg
        i = j + 1
    return out


def _residual(y, x):
    """y 对 x 做一元线性回归，返回残差；x 无方差时返回原 y。"""
    n = len(y)
    if n < 3:
        return list(y)
    mx, my = sum(x) / n, sum(y) / n
    den = sum((v - mx) ** 2 for v in x)
    if den <= 0:
        return list(y)
    b = sum((v - mx) * (w - my) for v, w in zip(x, y)) / den
    a = my - b * mx
    return [w - (a + b * v) for v, w in zip(x, y)]


def variant_scores(pool):
    """给同一池子算 A/B/C/D 四套分数。pool 的因子必须都非空。"""
    codes = [str(r["code"]) for r in pool]
    vol = {c: float(next(r["volatility_20"] for r in pool if str(r["code"]) == c))
           for c in codes}
    mom = {c: float(next(r["momentum_20"] for r in pool if str(r["code"]) == c))
           for c in codes}
    ma = {c: float(next(r["ma_position_20"] for r in pool if str(r["code"]) == c))
          for c in codes}
    amt = {c: float(next(r["amount_ratio_5_20"] for r in pool
                         if str(r["code"]) == c)) for c in codes}
    score = {c: float(next(r["score"] for r in pool if str(r["code"]) == c))
             for c in codes}

    r_vol = cross_rank({c: -vol[c] for c in codes})
    r_amt = cross_rank(amt)
    r_mom = cross_rank(mom)
    r_ma = cross_rank(ma)
    resid_m = cross_rank(dict(zip(codes, _residual(
        [mom[c] for c in codes], [vol[c] for c in codes]))))
    resid_a = cross_rank(dict(zip(codes, _residual(
        [ma[c] for c in codes], [vol[c] for c in codes]))))

    return {
        "A": score,
        "B": {c: 0.8 * r_vol[c] + 0.2 * r_amt[c] for c in codes},
        "C": {c: 0.4 * r_mom[c] + 0.4 * r_ma[c] + 0.2 * r_amt[c] for c in codes},
        "D": {c: 0.5 * resid_m[c] + 0.5 * resid_a[c] for c in codes},
    }


def compute_scored_day(day, rows, quotes, horizon, scores, variant):
    """算某个 variant 在一个信号日的准确度。返回 (dict, note)。"""
    pool = [r for r in rows
            if str(r["code"]) in scores and int(r.get("tradable") or 0) == 1]
    if len(pool) < 5:
        return None, "池样本不足（%d 只）" % len(pool)

    future = [d for d in sorted(quotes) if d > day][:int(horizon)]
    if len(future) < int(horizon):
        return None, "未来行情不足（只有 %d 个交易日）" % len(future)
    entry_day, exit_day = future[0], future[-1]

    rets = {}
    for r in pool:
        code = str(r["code"])
        e = (quotes.get(entry_day) or {}).get(code)
        x = (quotes.get(exit_day) or {}).get(code)
        if not e or not x:
            continue
        if float(e[0]) <= 0 or float(x[1]) <= 0:
            continue
        rets[code] = float(x[1]) / float(e[0]) - 1.0
    if len(rets) < 5:
        return None, "可结算样本不足（%d 只）" % len(rets)

    codes = [str(r["code"]) for r in pool if str(r["code"]) in rets]
    pool_mean = statistics.mean(rets[c] for c in codes)
    top = sorted(codes, key=lambda c: scores[c], reverse=True)[:10]
    top_rets = [rets[c] for c in top]
    top_mean = statistics.mean(top_rets) if top_rets else None
    excess = (top_mean - pool_mean) if top_mean is not None else None
    hit = (sum(1 for x in top_rets if x > pool_mean) / len(top_rets)
           if top_rets else None)
    ic = spearman([scores[c] for c in codes], [rets[c] for c in codes])

    ordered = sorted(codes, key=lambda c: scores[c])
    q = [None] * 5
    for g in range(5):
        lo, hi = len(ordered) * g // 5, len(ordered) * (g + 1) // 5
        if hi > lo:
            q[g] = statistics.mean(rets[c] for c in ordered[lo:hi]) - pool_mean

    note = []
    if len(top_rets) < 10:
        note.append("候选可结算 %d 只" % len(top_rets))
    if len(codes) < 20:
        note.append("池可结算 %d 只" % len(codes))
    return {
        "trade_date": str(day), "horizon": int(horizon), "variant": variant,
        "n_pool": len(codes), "n_candidates": len(top_rets),
        "top_return": top_mean, "pool_return": pool_mean,
        "excess": excess, "hit_rate": hit, "rank_ic": ic,
        "q1": q[0], "q2": q[1], "q3": q[2], "q4": q[3], "q5": q[4],
    }, "；".join(note)


def compute_filter_day(day, rows, quotes, horizon):
    """过滤模式：剩余池等权 vs 全池。没有 top10、没有 IC（等权不排序）。

    和 compute_scored_day 共用买入口径（T+1 开盘）与持有期，但**池的口径不同**：
    这里不要求 score/四因子非空 —— 过滤模式本来就没人看排名，只问「剔完之后剩谁」。
    返回的 variant='F'，落库时 decision_mode='filter'，与 top10 的 A/B/C/D 分开。
    """
    pool = [r for r in rows if int(r.get("tradable") or 0) == 1]
    kept = [r for r in pool if str(r.get("signal_type") or "") == "LONG_CANDIDATE"]
    if len(pool) < 5:
        return None, "池样本不足（%d 只）" % len(pool)

    future = [d for d in sorted(quotes) if d > day][:int(horizon)]
    if len(future) < int(horizon):
        return None, "未来行情不足（只有 %d 个交易日）" % len(future)
    entry_day, exit_day = future[0], future[-1]

    rets = {}
    for r in pool:
        code = str(r["code"])
        e = (quotes.get(entry_day) or {}).get(code)
        x = (quotes.get(exit_day) or {}).get(code)
        if not e or not x:
            continue
        if float(e[0]) <= 0 or float(x[1]) <= 0:
            continue
        rets[code] = float(x[1]) / float(e[0]) - 1.0
    if len(rets) < 5:
        return None, "可结算样本不足（%d 只）" % len(rets)

    codes = [str(r["code"]) for r in pool if str(r["code"]) in rets]
    kept_codes = [str(r["code"]) for r in kept if str(r["code"]) in rets]
    pool_mean = statistics.mean(rets[c] for c in codes)
    kept_mean = statistics.mean(rets[c] for c in kept_codes) if kept_codes else None
    excess = (kept_mean - pool_mean) if kept_mean is not None else None
    hit = (sum(1 for c in kept_codes if rets[c] > pool_mean) / len(kept_codes)
           if kept_codes else None)
    note = []
    if not kept_codes:
        note.append("剩余池 0 只（无可结算候选）")
    elif len(kept_codes) < 20:
        note.append("剩余池可结算 %d 只" % len(kept_codes))
    if len(codes) < 20:
        note.append("池可结算 %d 只" % len(codes))
    return {
        "trade_date": str(day), "horizon": int(horizon), "variant": FILTER_VARIANT,
        "n_pool": len(codes), "n_candidates": len(kept_codes),
        "top_return": kept_mean, "pool_return": pool_mean,
        "excess": excess, "hit_rate": hit, "rank_ic": None,
        "q1": None, "q2": None, "q3": None, "q4": None, "q5": None,
    }, "；".join(note)


# ---------------------------------------------------------------------------
# 落库 / 汇总
# ---------------------------------------------------------------------------
def ensure_schema(conn):
    cols = [r[1] for r in conn.execute("PRAGMA table_info(signal_accuracy)")]
    if cols and "variant" not in cols:
        # 0.1.0 的旧表没有 variant，派生数据可重算，直接重建
        conn.execute("DROP TABLE signal_accuracy")
        cols = []
    if cols and "decision_mode" not in cols:
        # 2026-11-05：模式列是派生表的新字段，补列即可（每轮全表重算）
        conn.execute("ALTER TABLE signal_accuracy ADD COLUMN decision_mode TEXT NOT NULL "
                     "DEFAULT 'top10'")
        cols = [r[1] for r in conn.execute("PRAGMA table_info(signal_accuracy)")]
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS signal_accuracy (
            trade_date  TEXT NOT NULL,
            horizon     INTEGER NOT NULL,
            variant     TEXT NOT NULL,
            decision_mode TEXT NOT NULL DEFAULT 'top10',
            run_id      TEXT,
            n_pool      INTEGER,
            n_candidates INTEGER,
            top_return  REAL,
            pool_return REAL,
            excess      REAL,
            hit_rate    REAL,
            rank_ic     REAL,
            q1 REAL, q2 REAL, q3 REAL, q4 REAL, q5 REAL,
            note        TEXT,
            created_at  TEXT NOT NULL,
            PRIMARY KEY (trade_date, horizon, variant)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_acc_date ON signal_accuracy(trade_date)")
    conn.commit()


def _mean_or_none(values):
    vals = [v for v in values if v is not None]
    return statistics.mean(vals) if vals else None


def summarize(days, lookback=120, decision_mode=None):
    ds = sorted([d for d in days if d.get("excess") is not None],
                key=lambda x: x["trade_date"])[-int(lookback):]
    if not ds:
        return {"n_days": 0, "decision_mode": decision_mode}
    ics = [d["rank_ic"] for d in ds if d.get("rank_ic") is not None]
    ic_mean = statistics.mean(ics) if ics else None
    ic_t = None
    if len(ics) >= 3:
        sd = statistics.stdev(ics)
        if sd > 0:
            ic_t = ic_mean / sd * math.sqrt(len(ics))
    return {
        "n_days": len(ds),
        "decision_mode": decision_mode,
        "avg_excess": statistics.mean(d["excess"] for d in ds),
        "positive_days": sum(1 for d in ds if d["excess"] > 0),
        "avg_top_return": _mean_or_none(d.get("top_return") for d in ds),
        "avg_pool_return": _mean_or_none(d.get("pool_return") for d in ds),
        "avg_hit_rate": _mean_or_none(d.get("hit_rate") for d in ds),
        "avg_ic": ic_mean, "ic_t": ic_t,
        "ic_positive_days": sum(1 for d in ds if (d.get("rank_ic") or 0) > 0),
        "q1": _mean_or_none(d.get("q1") for d in ds),
        "q2": _mean_or_none(d.get("q2") for d in ds),
        "q3": _mean_or_none(d.get("q3") for d in ds),
        "q4": _mean_or_none(d.get("q4") for d in ds),
        "q5": _mean_or_none(d.get("q5") for d in ds),
        "recent": ds[-30:],
    }


def _fmt_pct(x):
    return "-" if x is None else "%+.2f%%" % (x * 100)


def _fmt(x, digits=3):
    return "-" if x is None else ("%+." + str(digits) + "f") % x


def run(db_path, horizons, lookback, json_path, quiet=False,
        start_date=None, end_date=None, decision_mode=None):
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        sstore.init_schema(conn)
        ensure_schema(conn)
        quotes = defaultdict(dict)
        for r in conn.execute(
                "SELECT trade_date, code, open, close FROM signal_quote "
                "WHERE open IS NOT NULL AND close IS NOT NULL"):
            quotes[str(r["trade_date"])][str(r["code"])] = (
                float(r["open"]), float(r["close"]))
        if not quotes:
            print("没有 signal_quote 行情，无法计算准确度")
            return 0

        day_rows = [str(r[0]) for r in conn.execute(
            "SELECT DISTINCT trade_date FROM signal_row ORDER BY trade_date")]
        # 日期范围过滤
        if start_date:
            day_rows = [d for d in day_rows if d >= start_date]
        if end_date:
            day_rows = [d for d in day_rows if d <= end_date]
        if not day_rows:
            print("指定日期范围内无交易日")
            return 0
        results = []
        now = dt.datetime.now(TZ).replace(microsecond=0).isoformat()
        for day in day_rows:
            run_row = sstore.latest_run(conn, day)
            if run_row is None:
                continue
            run_dict = dict(run_row)
            # latest_run 已排除影子；这里再挡一次，确保影子永远不进决策口径。
            if int(run_dict.get("is_shadow") or 0) == 1:
                continue
            mode = str(run_dict.get("decision_mode") or "top10")
            # decision_mode 过滤：若指定了只跑某模式，跳过不匹配的
            if decision_mode and mode != decision_mode:
                continue
            rows = [dict(r) for r in sstore.run_rows(conn, str(run_dict["run_id"]))]

            def _add_scored(src_rows, src_run_id, mode_tag, extra_note):
                pool = [r for r in src_rows
                        if int(r.get("tradable") or 0) == 1
                        and r.get("score") is not None
                        and all(r.get(c) is not None for c in FACTOR_COLS)]
                if len(pool) < 20:
                    return
                scores = variant_scores(pool)
                for h in horizons:
                    for v in ("A", "B", "C", "D"):
                        res, note = compute_scored_day(day, pool, quotes, h, scores[v], v)
                        if res is None:
                            continue
                        notes = [note] if note else []
                        if extra_note:
                            notes.append(extra_note)
                        res.update({"run_id": src_run_id, "decision_mode": mode_tag,
                                    "note": "；".join(notes) or None, "created_at": now})
                        results.append(res)

            if mode == "filter":
                # ① 过滤模式：剩余池等权（variant F，decision_mode=filter）
                for h in horizons:
                    res, note = compute_filter_day(day, rows, quotes, h)
                    if res is None:
                        continue
                    notes = [note] if note else []
                    notes.append("决策模式=filter：剩余池等权，无 top10/IC")
                    res.update({"run_id": str(run_dict["run_id"]), "decision_mode": "filter",
                                "note": "；".join(notes), "created_at": now})
                    results.append(res)
                # ② 影子 top10：读 is_shadow=1 的独立 run，与过滤模式分开记账
                srow = sstore.shadow_run(conn, day)
                if srow is not None:
                    _add_scored([dict(r) for r in sstore.run_rows(conn, str(srow["run_id"]))],
                                str(srow["run_id"]), "top10",
                                "影子模型（is_shadow=1）：只记录不决策，不并入过滤模式收益")
            else:
                decided = int(run_dict.get("is_decision") or 0)
                _add_scored(rows, str(run_dict["run_id"]), "top10",
                            "" if decided else "历史 run 无 decision 标记，按 latest_run 回退")

        conn.execute("DELETE FROM signal_accuracy")
        for d in results:
            conn.execute(
                "INSERT OR REPLACE INTO signal_accuracy (trade_date, horizon, variant, "
                "decision_mode, run_id, n_pool, n_candidates, top_return, pool_return, "
                "excess, hit_rate, rank_ic, q1, q2, q3, q4, q5, note, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (d["trade_date"], d["horizon"], d["variant"], d.get("decision_mode", "top10"),
                 d["run_id"], d["n_pool"], d["n_candidates"], d["top_return"], d["pool_return"],
                 d["excess"], d["hit_rate"], d["rank_ic"], d["q1"], d["q2"],
                 d["q3"], d["q4"], d["q5"], d["note"], d["created_at"]))
        conn.commit()

        payload = {"version": VERSION,
                   "updated": dt.datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S"),
                   "db": db_path, "variant_meta": VARIANTS,
                   "clean_window": {"clean_start": CLEAN_START,
                                    "contaminated": list(CONTAMINATED_WINDOW),
                                    "note": CLEAN_NOTE},
                   "horizons": {}}
        if not quiet:
            print("[accuracy] " + CLEAN_NOTE)
        for h in horizons:
            payload["horizons"][str(h)] = {}
            if not quiet:
                print("[accuracy] %s日：" % h)
            for v in ("A", "B", "C", "D", "F"):
                if v == FILTER_VARIANT:
                    s = summarize([d for d in results if d["horizon"] == h
                                   and d["variant"] == v and d["decision_mode"] == "filter"],
                                  lookback, "filter")
                else:
                    s = summarize([d for d in results if d["horizon"] == h
                                   and d["variant"] == v and d["decision_mode"] == "top10"],
                                  lookback, "top10")
                payload["horizons"][str(h)][v] = s
                if not quiet:
                    if s.get("n_days", 0) == 0:
                        print("  %s %s：暂无可结算" % (v, VARIANTS[v]))
                    else:
                        print("  %s %s" % (v, VARIANTS[v]))
                        print("     %d天 | top10超额 %s | IC %s (t=%s) | 命中 %s | "
                              "Q1..Q5 %s / %s / %s / %s / %s"
                              % (s["n_days"], _fmt_pct(s["avg_excess"]),
                                 _fmt(s["avg_ic"]), _fmt(s["ic_t"], 2),
                                 "-" if s["avg_hit_rate"] is None
                                 else "%.0f%%" % (s["avg_hit_rate"] * 100),
                                 _fmt_pct(s["q1"]), _fmt_pct(s["q2"]),
                                 _fmt_pct(s["q3"]), _fmt_pct(s["q4"]),
                                 _fmt_pct(s["q5"])))
        os.makedirs(os.path.dirname(os.path.abspath(json_path)), exist_ok=True)
        with open(json_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        if not quiet:
            print("[accuracy] 已写入 %s（%d 行明细）" % (json_path, len(results)))
        return 0
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 自检：合成数据，验证四套分数方向与 A/B/C 的 IC/超额
# ---------------------------------------------------------------------------
def selfcheck():
    dates = ["2026-01-01", "2026-01-02", "2026-01-05", "2026-01-06",
             "2026-01-07", "2026-01-08"]
    codes = ["600%03d" % i for i in range(1, 21)]
    score = {c: float(i + 1) for i, c in enumerate(codes)}
    pool = [{
        "code": c, "score": score[c],
        # 低分=高波动；高分=低波动（B 会选高分）
        "volatility_20": 30.0 - score[c],
        "momentum_20": score[c],
        "ma_position_20": score[c],
        "amount_ratio_5_20": 1.0 + score[c] * 0.01,
        "tradable": 1,
    } for c in codes]
    quotes = {d: {c: (10.0, 10.0) for c in codes} for d in dates}
    exit_day = dates[-1]
    for c in codes:
        quotes[exit_day][c] = (10.0, 10.0 + score[c])   # 高分高收益
    scores = variant_scores(pool)

    lo, hi = codes[0], codes[-1]
    assert scores["A"][hi] > scores["A"][lo]
    assert scores["B"][hi] > scores["B"][lo]      # 低波动=高分
    assert scores["C"][hi] > scores["C"][lo]      # 高动量=高分
    assert set(scores["D"]) == set(codes)

    for v in ("A", "B", "C"):
        res, _ = compute_scored_day(dates[0], pool, quotes, 5, scores[v], v)
        assert res is not None, v
        assert abs(res["rank_ic"] - 1.0) < 1e-9, (v, res["rank_ic"])
        assert res["excess"] > 0 and res["hit_rate"] == 1.0, (v, res)
        assert res["q1"] < res["q5"], (v, res["q1"], res["q5"])
    print("SELFCHECK OK：A/B/C 高分→高收益时 IC=+1、top10 超额为正、Q1<Q5；D 分数齐全")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="生产信号选股准确度日报（A/B/C/D 四版）")
    ap.add_argument("--db", default=DEFAULT_DB)
    ap.add_argument("--horizons", default="5,10")
    ap.add_argument("--lookback", type=int, default=120)
    ap.add_argument("--json", default=DEFAULT_JSON)
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--selfcheck", action="store_true")
    # 2026-11-18 新增：支持指定日期范围与决策模式（供 orchestrator 调用）
    ap.add_argument("--start", default=None, help="计算起始交易日（含），如 2026-10-29")
    ap.add_argument("--end", default=None, help="计算结束交易日（含），如 2026-11-17")
    ap.add_argument("--decision-mode", choices=["filter", "top10"], default=None,
                    help="仅计算指定决策模式：filter=过滤模式，top10=原有选股；默认两类都算")
    a = ap.parse_args(argv)
    if a.selfcheck:
        return selfcheck()
    hs = [int(x) for x in str(a.horizons).split(",") if x.strip()]
    return run(a.db, hs, a.lookback, a.json, a.quiet, a.start, a.end, a.decision_mode)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        traceback.print_exc()
        sys.exit(1)
