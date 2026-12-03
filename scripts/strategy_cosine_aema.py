#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""余弦周期 + 自适应均线（AEMA）趋势跟踪 —— 可复现日线回测（向量化版）

【来源】2026-12-03 用户转来的抖音策略讲解，四层：
  ① 余弦周期滤波 → BP：>0 上行周期 / <0 下行周期
  ② AEMA 自适应均线：趋势强跟得快、震荡放慢
  ③ 日线趋势过滤：做多 = 短周期走强 + 站上日线均线
  ④ ER 效率系数 + ATR 动态跟踪出场

【落地口径（照实写，不神化）】
  · 视频只给语义没给公式。BP 按 Ehlers 周期分析思路：去趋势价差在「主周期」上的余弦投影 ÷ ATR；
    主周期在 8~40 日范围内逐日搜索振幅最大者。
  · AEMA = Kaufman 自适应均线（alpha = ER 平方变换），这就是「趋势强则快、震荡则慢」的实现。
  · A股约束：只做多、T+1（收盘出信号、次日开盘成交）、最多 10 只等权、单票按 ATR×f(ER) 跟踪止损。
  · 只用 t 日收盘及以前数据，无未来函数；只交易 20 日均额 ≥ 1 亿的票。

【跑法】
  python scripts/strategy_cosine_aema.py --start 2022-01-01 --end 2026-12-02
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path

import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"

MAX_POS = 10
MIN_AMOUNT = 1e8
CYCLE_WIN = 40
CYCLE_RANGE = (8, 40)
ER_WIN = 10
ATR_WIN = 14
DAILY_WIN = 20
STOP_K_MAX = 3.2
STOP_K_MIN = 1.2


def load(start: str, end: str) -> pd.DataFrame:
    con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    df = pd.read_sql(
        "SELECT code, trade_date, open, high, low, close, amount FROM signal_quote "
        "WHERE trade_date BETWEEN ? AND ? AND close > 0 AND open > 0",
        con, params=(start, end),
    )
    con.close()
    df["trade_date"] = pd.to_datetime(df["trade_date"])
    return df.sort_values(["code", "trade_date"])


def cosine_bp(close: np.ndarray, atr: np.ndarray, pmin: int = 8) -> np.ndarray:
    """向量化余弦周期投影：返回 BP（已按 ATR 标准化）。"""
    n = len(close)
    out = np.full(n, np.nan)
    if n < CYCLE_WIN + 20:
        return out
    sma = pd.Series(close).rolling(20).mean().to_numpy()
    det = close - sma
    if np.isnan(det).all():
        return out
    win = sliding_window_view(det, CYCLE_WIN)          # (n-W+1, W)
    ps = np.arange(pmin, CYCLE_RANGE[1] + 1)
    t = np.arange(CYCLE_WIN)
    cos_m = np.cos(2 * np.pi * t[None, :] / ps[:, None])   # (P, W)
    sin_m = np.sin(2 * np.pi * t[None, :] / ps[:, None])
    a = (win @ cos_m.T) * (2 / CYCLE_WIN)                 # (rows, P)
    b = (win @ sin_m.T) * (2 / CYCLE_WIN)
    amp = a * a + b * b
    amp[np.isnan(win).any(axis=1)] = -1
    best = np.argmax(amp, axis=1)
    rows = np.arange(len(best))
    p_best = ps[best]
    phase = 2 * np.pi * (CYCLE_WIN - 1) / p_best
    bp_raw = a[rows, best] * np.cos(phase) + b[rows, best] * np.sin(phase)
    res = np.full(n, np.nan)
    res[CYCLE_WIN - 1:] = bp_raw
    with np.errstate(invalid="ignore", divide="ignore"):
        return res / np.where(atr > 0, atr, np.nan)


def kama(close: np.ndarray, er: np.ndarray, fast: int = 2, slow: int = 30) -> np.ndarray:
    a_f, a_s = 2 / (fast + 1), 2 / (slow + 1)
    alpha = (np.clip(er, 0, 1) * (a_f - a_s) + a_s) ** 2
    out = np.full(len(close), np.nan)
    out[0] = close[0]
    for i in range(1, len(close)):
        out[i] = out[i - 1] + alpha[i] * (close[i] - out[i - 1])
    return out


def prep(g: pd.DataFrame, pmin: int = 8) -> pd.DataFrame:
    g = g.copy()
    c, o, h, l = (g[k].to_numpy(dtype=float) for k in ("close", "open", "high", "low"))
    pc = np.roll(c, 1); pc[0] = c[0]
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    g["atr"] = pd.Series(tr).rolling(ATR_WIN).mean().to_numpy()
    g["amount20"] = g["amount"].rolling(20).mean().to_numpy()
    s = pd.Series(c)
    net = (s - s.shift(ER_WIN)).abs()
    path = s.diff().abs().rolling(ER_WIN).sum()
    er = (net / path.replace(0, np.nan)).clip(0, 1).fillna(0).to_numpy()
    g["er"] = er
    g["aema"] = kama(c, er)
    g["ema_d"] = s.ewm(span=DAILY_WIN, adjust=False).mean().to_numpy()
    g["bp"] = cosine_bp(c, g["atr"].to_numpy(), pmin)
    g["long_sig"] = (g["bp"] > 0) & (c > g["aema"]) & (c > g["ema_d"])
    return g


def run(start: str, end: str, pmin: int = 8, cycle_exit: bool = True, tag: str = ""):
    raw = load(start, end)
    print(f"载入 {len(raw):,} 行 · {raw.code.nunique()} 只 · "
          f"{raw.trade_date.min().date()}~{raw.trade_date.max().date()}", flush=True)
    frames = []
    for code, g in raw.groupby("code", sort=False):
        if len(g) < 160:
            continue
        g = g.set_index("trade_date")
        p = prep(g, pmin)
        if p["amount20"].median(skipna=True) < MIN_AMOUNT:   # 流动性过滤：整段太清淡的票不做
            continue
        p["code"] = code
        frames.append(p.reset_index())
    panel = pd.concat(frames, ignore_index=True)
    print(f"可回测标的 {panel.code.nunique()} 只", flush=True)

    dates = np.array(sorted(panel.trade_date.unique()))
    codes = np.array(sorted(panel.code.unique()))
    shape = (len(dates), len(codes))
    di = {d: i for i, d in enumerate(dates)}
    ci = {c: i for i, c in enumerate(codes)}
    def mat(col, dtype=float):
        m = np.full(shape, np.nan, dtype=dtype)
        m[panel.trade_date.map(di).to_numpy(), panel.code.map(ci).to_numpy()] = panel[col].to_numpy()
        return m
    C, O, L = mat("close"), mat("open"), mat("low")
    ATR, ER, BP = mat("atr"), mat("er"), mat("bp")
    SIG = mat("long_sig", bool)
    AMT = mat("amount20")

    pos: dict[int, dict] = {}      # 列索引 -> {entry_px, stop, days, entry_date_idx}
    eq, trades = [1.0], []
    for t in range(1, len(dates)):
        # ① 开盘执行昨日收盘确定的离场
        for j in list(pos):
            p = pos[j]
            op = O[t, j]
            if np.isnan(op):
                continue
            if op <= p["stop"]:
                r = op / p["entry_px"] - 1
                trades.append((p["entry_date_idx"], t, r, p["days"], "stop"))
                del pos[j]
        # ② 当日收益（收盘对收盘）
        day_r, npos = 0.0, len(pos)
        for j, p in pos.items():
            px = C[t, j]
            if np.isnan(px):
                continue
            day_r += (px / p["last_px"] - 1) / MAX_POS
            p["last_px"] = px
            p["days"] += 1
        eq.append(eq[-1] * (1 + day_r))
        # ③ 收盘后更新止损 / 周期翻负离场 / 新开仓
        for j, p in pos.items():
            px, atr_v, er_v = C[t, j], ATR[t, j], ER[t, j]
            if np.isnan(px) or np.isnan(atr_v):
                continue
            k = STOP_K_MAX - (STOP_K_MAX - STOP_K_MIN) * (0 if np.isnan(er_v) else er_v)
            p["stop"] = max(p["stop"], px - k * atr_v)
        for j in list(pos):
            if cycle_exit and (not SIG[t, j]) and (not np.isnan(BP[t, j])) and BP[t, j] < 0:
                px = C[t, j]
                if not np.isnan(px):
                    p = pos[j]
                    trades.append((p["entry_date_idx"], t, px / p["entry_px"] - 1, p["days"], "cycle"))
                    del pos[j]
        slots = MAX_POS - len(pos)
        if slots > 0:
            cand = np.where(SIG[t] & (AMT[t] >= MIN_AMOUNT) & ~np.isnan(ATR[t]))[0]
            cand = [j for j in cand if j not in pos]
            if cand:
                cand = sorted(cand, key=lambda j: -(BP[t, j] if not np.isnan(BP[t, j]) else -9))[:slots]
                for j in cand:
                    px, atr_v, er_v = C[t, j], ATR[t, j], ER[t, j]
                    k = STOP_K_MAX - (STOP_K_MAX - STOP_K_MIN) * (0 if np.isnan(er_v) else er_v)
                    pos[j] = {"entry_px": px, "last_px": px, "days": 0,
                              "entry_date_idx": t, "stop": px - k * atr_v}
    for j, p in list(pos.items()):
        px = C[-1, j] if not np.isnan(C[-1, j]) else p["last_px"]
        trades.append((p["entry_date_idx"], len(dates) - 1, px / p["entry_px"] - 1, p["days"], "eos"))

    tr = pd.DataFrame(trades, columns=["i_entry", "i_exit", "ret", "days", "why"])
    tr["entry"] = dates[tr.i_entry.astype(int)]
    tr["exit"] = dates[tr.i_exit.astype(int)]
    e = pd.Series(eq, index=dates)
    years = (dates[-1] - dates[0]) / np.timedelta64(1, "D") / 365.25
    ret = e.pct_change().dropna()
    res = {
        "区间": f"{pd.Timestamp(dates[0]).date()} → {pd.Timestamp(dates[-1]).date()}",
        "标的数": int(len(codes)),
        "总收益%": round((e.iloc[-1] - 1) * 100, 1),
        "年化%": round((e.iloc[-1] ** (1 / years) - 1) * 100, 1),
        "年化波动%": round(ret.std() * np.sqrt(252) * 100, 1),
        "夏普": round(ret.mean() * 252 / (ret.std() * np.sqrt(252)), 2) if ret.std() > 0 else None,
        "最大回撤%": round((e / e.cummax() - 1).min() * 100, 1),
        "交易数": int(len(tr)),
    }
    if len(tr):
        w = tr.ret > 0
        res.update({
            "胜率%": round(w.mean() * 100, 1),
            "平均每笔%": round(tr.ret.mean() * 100, 2),
            "盈亏比": round(abs(tr.loc[w, "ret"].mean() / tr.loc[~w, "ret"].mean()), 2),
            "平均持仓天": round(tr.days.mean(), 1),
            "离场构成": tr.why.value_counts().to_dict(),
        })
    print(json.dumps(res, ensure_ascii=False, indent=2), flush=True)
    out = ROOT / "reports"
    out.mkdir(exist_ok=True)
    suffix = tag or ""
    (out / f"strategy_cosine_aema{suffix}.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    tr.to_csv(out / f"strategy_cosine_aema{suffix}_trades.csv", index=False, encoding="utf-8-sig")
    print(f"明细 -> {out}", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", default="2022-01-01")
    ap.add_argument("--end", default="2026-12-02")
    ap.add_argument("--pmin", type=int, default=8, help="主周期搜索下限（日）")
    ap.add_argument("--no-cycle-exit", action="store_true", help="关闭「周期翻负即离场」，只靠跟踪止损")
    ap.add_argument("--tag", default="")
    a = ap.parse_args()
    run(a.start, a.end, a.pmin, not a.no_cycle_exit, a.tag)
