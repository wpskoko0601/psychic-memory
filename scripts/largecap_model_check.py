"""大中盘专属模型可行性：只用市值前 1000 / 前 500 训练，看能否在同类池内产生区分度。

训练 2024-01~2025-12，测试 2026-01~2026-10（隔离 10 日）。
"""
from __future__ import annotations

import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from scipy.stats import spearmanr

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
PATH = DATA / "training_tech_2024_2026.parquet"
TARGET = "excess_ret_10d"

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=31, max_depth=4,
    min_child_samples=30, subsample=0.8, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def eval_block(train: pd.DataFrame, test: pd.DataFrame, feats: list[str], name: str) -> dict:
    tr = train.copy()
    tr["rank_label"] = tr.groupby("trade_date")[TARGET].rank(pct=True) - 0.5
    m = lgb.LGBMRegressor(**PARAMS)
    m.fit(tr[feats].astype("float32"), tr["rank_label"].astype("float32"))
    te = test.copy()
    te["pred"] = m.predict(te[feats].astype("float32"))

    ics, dec = [], []
    for _, day in te.groupby("trade_date"):
        s = day[["pred", TARGET]].dropna()
        if len(s) < 30:
            continue
        ics.append(spearmanr(s["pred"], s[TARGET]).statistic)
        q = pd.qcut(s["pred"].rank(method="first"), 10, labels=False)
        dec.append(s[TARGET].groupby(q).mean())
    s_ic = pd.Series(ics).dropna()
    d = pd.DataFrame(dec).mean()
    return {
        "name": name, "train_rows": int(len(tr)), "test_rows": int(len(te)),
        "ic": round(float(s_ic.mean()), 4),
        "icir": round(float(s_ic.mean() / s_ic.std()), 2),
        "positive_day": round(float((s_ic > 0).mean()), 3),
        "q9": round(float(d.iloc[-1]), 4), "q0": round(float(d.iloc[0]), 4),
        "q9_q0": round(float(d.iloc[-1] - d.iloc[0]), 4),
    }


def main() -> None:
    df = pd.read_parquet(PATH)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET])
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]
    top1k = df["total_mv"] >= df.groupby("trade_date")["total_mv"].transform(lambda s: s.nlargest(1000).min())
    top500 = df["total_mv"] >= df.groupby("trade_date")["total_mv"].transform(lambda s: s.nlargest(500).min())

    rows = []
    for label, mask in (("前 1000", top1k), ("前 500", top500)):
        tr = df[mask & (df["trade_date"] <= "2025-12-20")]
        te = df[mask & (df["trade_date"] >= "2026-01-01")]
        rows.append(eval_block(tr, te, feats, f"{label}·仅大盘训练"))
        # 对照：全市场训练，同类池测试
        tr_all = df[df["trade_date"] <= "2025-12-20"]
        rows.append(eval_block(tr_all, te, feats, f"{label}·全市场训练"))

    tab = pd.DataFrame(rows)
    print(tab.to_string(index=False))
    (DATA / "largecap_model_check.json").write_text(
        json.dumps(tab.to_dict("records"), ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
