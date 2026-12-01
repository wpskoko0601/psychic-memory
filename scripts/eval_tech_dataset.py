"""三年技术面数据集评估：单因子 IC 矩阵 + 模型按日期 CV + 分半年度稳定性

标签：excess_ret_10d（未来 10 日相对全池等权超额）
口径：日度截面 Spearman RankIC；模型 CV 按唯一交易日切分、训练集与验证集间隔 10 日。
"""
from __future__ import annotations

import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.model_selection import TimeSeriesSplit

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
PATH = DATA / "training_tech_2024_2026.parquet"
TARGET = "excess_ret_10d"
PURGE = 10

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=63, max_depth=5,
    min_child_samples=20, subsample=0.8, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def daily_ic(df: pd.DataFrame, pred_col: str, mask=None) -> float:
    d = df if mask is None else df[mask]
    if len(d) == 0:
        return float("nan")
    vals = []
    for _, day in d.groupby("trade_date", sort=False):
        s = day[[pred_col, TARGET]].dropna()
        if len(s) < 20 or s[pred_col].nunique() < 2:
            continue
        r = spearmanr(s[pred_col], s[TARGET]).statistic
        if np.isfinite(r):
            vals.append(r)
    return float(np.mean(vals)) if vals else float("nan")


def main() -> None:
    df = pd.read_parquet(PATH)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]
    df["half"] = pd.to_datetime(df["trade_date"]).dt.year.astype(str) + "H" + (
        (pd.to_datetime(df["trade_date"]).dt.month > 6).astype(int) + 1).astype(str)
    print(f"数据 {len(df):,} 行 · {df['trade_date'].nunique()} 日 · {df['code'].nunique()} 只 · 特征 {len(feats)}")

    # ---- 1) 单因子 IC（全期 + 分半年） ----
    halves = sorted(df["half"].unique())
    rows = []
    for f in feats:
        r = {"factor": f, "ic_all": round(daily_ic(df, f), 4)}
        for h in halves:
            r[h] = round(daily_ic(df, f, df["half"] == h), 4)
        rows.append(r)
    ic_tab = pd.DataFrame(rows).sort_values("ic_all", ascending=False)
    print("\n=== 单因子日度 RankIC ===")
    print(ic_tab.to_string(index=False))

    # ---- 2) 模型 CV ----
    uniq = np.array(sorted(df["trade_date"].unique()))
    ics, preds = [], []
    for tr_idx, va_idx in TimeSeriesSplit(n_splits=5).split(uniq):
        va_dates, tr_dates = uniq[va_idx], uniq[tr_idx]
        purge = set(uniq[max(0, va_idx[0] - PURGE):va_idx[0]])
        tr_dates = np.array([d for d in tr_dates if d not in purge])
        tr = df["trade_date"].isin(tr_dates).values
        va = df["trade_date"].isin(va_dates).values
        if tr.sum() < 1000 or va.sum() < 200:
            continue
        m = lgb.LGBMRegressor(**PARAMS)
        m.fit(df.loc[tr, feats].astype("float32"), df.loc[tr, TARGET].astype("float32"))
        sub = df.loc[va].copy()
        sub["pred"] = m.predict(sub[feats].astype("float32"))
        ic = daily_ic(sub, "pred")
        ics.append(ic)
        preds.append(sub[["trade_date", "pred"]].assign(**{TARGET: sub[TARGET].values}))
        print(f"  折 {va_dates[0]}~{va_dates[-1]}  样本外 RankIC={ic:+.4f}")

    combined = pd.concat(preds, ignore_index=True)
    print(f"\n模型 5 折均值 IC = {np.nanmean(ics):+.4f}  std = {np.nanstd(ics):.4f}  "
          f"正折 = {sum(1 for x in ics if x > 0)}/{len(ics)}")
    print("样本外合并后分半年 IC：")
    combined["half"] = pd.to_datetime(combined["trade_date"]).dt.year.astype(str) + "H" + (
        (pd.to_datetime(combined["trade_date"]).dt.month > 6).astype(int) + 1).astype(str)
    by_half = {h: round(daily_ic(combined, "pred", combined["half"] == h), 4)
               for h in sorted(combined["half"].unique())}
    print("  " + "  ".join(f"{k}={v:+.3f}" for k, v in by_half.items()))

    report = {
        "rows": int(len(df)),
        "days": int(df["trade_date"].nunique()),
        "codes": int(df["code"].nunique()),
        "range": [df["trade_date"].min(), df["trade_date"].max()],
        "factor_ic": ic_tab.to_dict("records"),
        "cv_mean_ic": round(float(np.nanmean(ics)), 4),
        "cv_std": round(float(np.nanstd(ics)), 4),
        "cv_folds": [{"range_end": str(uniq[TimeSeriesSplit(n_splits=5).split(uniq)[i][1][-1]]), "ic": round(ics[i], 4)}
                     for i in range(len(ics))],
        "oos_ic_by_half": by_half,
    }
    out = DATA / "tech_dataset_eval.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n报告：{out}")


if __name__ == "__main__":
    main()
