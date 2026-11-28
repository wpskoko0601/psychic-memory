# -*- coding: utf-8 -*-
"""选股 alpha 判决的落库与读取（2026-10-25）。

【为什么单独一张表】
    甲方 2026-10-25 要求把「同口径超额」「相对随机选股超额」摆到头牌。
    这两个数**不在** pool_backtest_run 里 —— 那张表记的是「组合跑了多少」，
    而判决记的是「同样条件下换个选法会怎样」，两者口径不同、跑法不同、
    生命周期也不同（回测重跑不一定重跑判决，判决重跑不动回测）。
    硬塞进 pool_backtest_run 会把「回测结果」和「对照实验」混成一张表 ⇒
    以后查数分不清哪列是谁算的。所以另立一张新表。

【红线】
    ① 新表 CREATE TABLE IF NOT EXISTS，不改既有表的一列（红线 #1）。
    ② 判决是**对照实验的结论**，不是账户/账本事实 ⇒ 不写 holdout_usage，
       不记 holdout 消费。holdout 段只做"测量"，不做"调参依据"。
    ③ 判决书只能追加/覆盖同 verdict_id（同一方向+区间+跑次+种子），
       不删不改别的段 —— 段落的删除权在人工，不在自动流程。

【口径标识】
    segment = 'holdout' | 'design'，直接从落库官方 run 的 purpose 取，
    绝不自己推断（推断 = 又一套口径分家）。
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime
from typing import Dict, List, Optional

TABLE = "pool_alpha_verdict"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS pool_alpha_verdict (
    verdict_id        TEXT PRIMARY KEY,
    direction         TEXT NOT NULL,
    start_date        TEXT NOT NULL,
    end_date          TEXT NOT NULL,
    segment           TEXT,
    rounds            INTEGER,
    seed              INTEGER,
    alpha_verdict     TEXT,
    exposure_verdict  TEXT,
    t1_delta          REAL,
    t1_zero_sd        REAL,
    t1_zero_ratio     REAL,
    t1_paired_t       REAL,
    t2_advantage      REAL,
    t2_percentile     REAL,
    t2_random_mean    REAL,
    t2_random_p05     REAL,
    t2_random_p95     REAL,
    t3_avg_weight     REAL,
    t3_full_ratio     REAL,
    t3_verdict        TEXT,
    t4_alpha_mean     REAL,
    t4_beta_mean      REAL,
    t4_r2_mean        REAL,
    t5_market_beta    REAL,
    t5_market_alpha   REAL,
    t5_market_r2      REAL,
    t6_real_beta_eff    REAL,
    t6_rand_beta_eff    REAL,
    t6_beta_gap         REAL,
    t6_verdict          TEXT,
    weight_diff_days  INTEGER,
    weight_max_gap    REAL,
    fidelity_ok       INTEGER,
    fidelity_diff     REAL,
    official_total    REAL,
    replica_total     REAL,
    pool_size         INTEGER,
    n_matched_days    INTEGER,
    created_at        TEXT
);
"""

_COLS = (
    "verdict_id", "direction", "start_date", "end_date", "segment",
    "rounds", "seed", "alpha_verdict", "exposure_verdict",
    "t1_delta", "t1_zero_sd", "t1_zero_ratio", "t1_paired_t",
    "t2_advantage", "t2_percentile", "t2_random_mean", "t2_random_p05",
    "t2_random_p95", "t3_avg_weight", "t3_full_ratio", "t3_verdict",
    "t4_alpha_mean", "t4_beta_mean", "t4_r2_mean",
    "t5_market_beta", "t5_market_alpha", "t5_market_r2",
    "t6_real_beta_eff", "t6_rand_beta_eff", "t6_beta_gap", "t6_verdict",
    "weight_diff_days", "weight_max_gap",
    "fidelity_ok", "fidelity_diff", "official_total", "replica_total",
    "pool_size", "n_matched_days", "created_at",
)


def init_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(_SCHEMA)
    # 老表补列（幂等）：SQLite 不支持 ADD COLUMN IF NOT EXISTS，先查 PRAGMA 再加。
    cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % TABLE)]
    for col, decl in (("t6_real_beta_eff", "REAL"),
                      ("t6_rand_beta_eff", "REAL"),
                      ("t6_beta_gap", "REAL"),
                      ("t6_verdict", "TEXT")):
        if col not in cols:
            conn.execute("ALTER TABLE %s ADD COLUMN %s %s" % (TABLE, col, decl))
    conn.commit()


def _f(v) -> Optional[float]:
    try:
        if v is None:
            return None
        fv = float(v)
    except (TypeError, ValueError):
        return None
    if fv != fv:      # NaN
        return None
    return fv


def verdict_id(direction: str, start: str, end: str, rounds: int, seed: int) -> str:
    return "alpha-%s-%s-%s-r%d-s%d" % (
        direction, str(start).replace("-", ""), str(end).replace("-", ""),
        int(rounds), int(seed))


def save_verdict(conn: sqlite3.Connection, v: Dict, segment: str = "") -> str:
    """把一份判决书落库（同 verdict_id 覆盖）。返回 verdict_id。"""
    init_schema(conn)
    vid = verdict_id(v["direction"], v["start"], v["end"],
                     v.get("rounds") or 0, v.get("seed") or 0)
    t1 = v.get("t1_daily_paired") or {}
    t2 = v.get("t2_portfolio") or {}
    t3 = v.get("t3_exposure") or {}
    t4 = v.get("t4_beta_stripped") or {}
    t5 = v.get("t5_market_beta") or {}
    t6 = v.get("t6_effective_beta") or {}
    jd = v.get("verdict") or {}
    fid = v.get("fidelity") or {}
    wp = v.get("weight_path") or {}
    row = {
        "verdict_id": vid,
        "direction": v["direction"],
        "start_date": v["start"],
        "end_date": v["end"],
        "segment": segment or "",
        "rounds": int(v.get("rounds") or 0),
        "seed": int(v.get("seed") or 0),
        "alpha_verdict": jd.get("alpha_verdict") or "",
        "exposure_verdict": jd.get("exposure_verdict") or "",
        "t1_delta": _f(t1.get("delta")),
        "t1_zero_sd": _f(t1.get("zero_sd")),
        "t1_zero_ratio": _f(t1.get("zero_ratio")),
        "t1_paired_t": _f(t1.get("paired_t")),
        "t2_advantage": _f(t2.get("advantage")),
        "t2_percentile": _f(t2.get("percentile")),
        "t2_random_mean": _f(t2.get("random_mean")),
        "t2_random_p05": _f(t2.get("random_p05")),
        "t2_random_p95": _f(t2.get("random_p95")),
        "t3_avg_weight": _f(t3.get("avg_weight")),
        "t3_full_ratio": _f(t3.get("full_ratio")),
        "t3_verdict": t3.get("verdict") or "",
        "t4_alpha_mean": _f(t4.get("alpha_mean")),
        "t4_beta_mean": _f(t4.get("beta_mean")),
        "t4_r2_mean": _f(t4.get("r2_mean")),
        "t5_market_beta": _f(t5.get("beta")),
        "t5_market_alpha": _f(t5.get("alpha")),
        "t5_market_r2": _f(t5.get("r2")),
        "t6_real_beta_eff": _f(t6.get("real_beta_eff")),
        "t6_rand_beta_eff": _f(t6.get("rand_beta_eff_mean")),
        "t6_beta_gap": _f(t6.get("gap")),
        "t6_verdict": t6.get("verdict") or "",
        "weight_diff_days": int(wp.get("diff_days") or 0),
        "weight_max_gap": _f(wp.get("max_weight_gap")),
        "fidelity_ok": 1 if fid.get("ok") else 0,
        "fidelity_diff": _f(fid.get("diff")),
        "official_total": _f(fid.get("official_total")),
        "replica_total": _f(fid.get("replica_total")),
        "pool_size": int(v.get("pool_size") or 0),
        "n_matched_days": int(v.get("n_matched_days") or 0),
        "created_at": datetime.now().isoformat(timespec="seconds"),
    }
    ph = ", ".join("?" for _ in _COLS)
    conn.execute(
        "INSERT OR REPLACE INTO %s (%s) VALUES (%s)" % (TABLE, ", ".join(_COLS), ph),
        tuple(row[c] for c in _COLS))
    conn.commit()
    return vid


def load_verdict(conn: sqlite3.Connection, direction: str, start: str, end: str,
                  rounds: Optional[int] = None, seed: Optional[int] = None) -> Optional[Dict]:
    """按方向+区间取最新一条判决（可按 rounds/seed 精确取）。"""
    q = "SELECT * FROM %s WHERE direction=? AND start_date=? AND end_date=?" % TABLE
    args: List = [direction, start, end]
    if rounds is not None:
        q += " AND rounds=?"
        args.append(int(rounds))
    if seed is not None:
        q += " AND seed=?"
        args.append(int(seed))
    q += " ORDER BY created_at DESC LIMIT 1"
    try:
        r = conn.execute(q, tuple(args)).fetchone()
    except sqlite3.Error:
        return None
    if r is None:
        return None
    return dict(r)


def load_by_segment(conn: sqlite3.Connection, direction: str, segment: str) -> List[Dict]:
    """取某方向某段落的全部判决（按区间倒序）。"""
    try:
        rows = conn.execute(
            "SELECT * FROM %s WHERE direction=? AND segment=? ORDER BY start_date DESC"
            % TABLE, (direction, segment)).fetchall()
    except sqlite3.Error:
        return []
    return [dict(r) for r in rows]


def to_public(d: Dict) -> Dict:
    """给前端/导出的字段（camelCase + 只给需要的）。"""
    if not d:
        return {}
    return {
        "verdictId": d.get("verdict_id"),
        "direction": d.get("direction"),
        "startDate": d.get("start_date"),
        "endDate": d.get("end_date"),
        "segment": d.get("segment"),
        "rounds": d.get("rounds"),
        "seed": d.get("seed"),
        "alphaVerdict": d.get("alpha_verdict"),
        "exposureVerdict": d.get("exposure_verdict"),
        "t1Delta": d.get("t1_delta"),
        "t1ZeroRatio": d.get("t1_zero_ratio"),
        "t1PairedT": d.get("t1_paired_t"),
        "t2Advantage": d.get("t2_advantage"),
        "t2Percentile": d.get("t2_percentile"),
        "t2RandomMean": d.get("t2_random_mean"),
        "t3AvgWeight": d.get("t3_avg_weight"),
        "t3FullRatio": d.get("t3_full_ratio"),
        "t3Verdict": d.get("t3_verdict"),
        "t4BetaMean": d.get("t4_beta_mean"),
        "t5MarketBeta": d.get("t5_market_beta"),
        "t6RealBetaEff": d.get("t6_real_beta_eff"),
        "t6RandBetaEff": d.get("t6_rand_beta_eff"),
        "t6BetaGap": d.get("t6_beta_gap"),
        "t6Verdict": d.get("t6_verdict"),
        "effectiveBetaGap": d.get("t6_beta_gap"),
        "weightDiffDays": d.get("weight_diff_days"),
        "weightMaxGap": d.get("weight_max_gap"),
        "fidelityOk": bool(d.get("fidelity_ok")),
        "fidelityDiff": d.get("fidelity_diff"),
        "officialTotal": d.get("official_total"),
        "poolSize": d.get("pool_size"),
        "nMatchedDays": d.get("n_matched_days"),
    }


if __name__ == "__main__":       # 手工核对用
    import os
    import sys
    root = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.dirname(os.path.abspath(__file__)))))
    db = os.path.join(root, "data", "quant_data.db")
    c = sqlite3.connect(db)
    c.row_factory = sqlite3.Row
    init_schema(c)
    rows = c.execute("SELECT * FROM %s ORDER BY created_at DESC" % TABLE).fetchall()
    print("%d 条判决" % len(rows))
    for r in rows:
        print(" ", dict(r))
    sys.exit(0)
