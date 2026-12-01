"""三年数据集严格样本外验证：2024-01~2025-12 训练，2026 全年测试（隔离 10 日）。

输出：日度 RankIC、分季度 IC、十分组实现超额收益（10 日持有）、多空组合年化、
以及和「简单反转因子」基线的对比。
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
    n_estimators=300, learning_rate=0.01, num_leaves=63, max_depth=5,
    min_child_samples=20, subsample=0.8, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def ic_series(df: pd.DataFrame, col: str) -> pd.Series:
    out = {}
    for d, day in df.groupby("trade_date", sort=True):
        s = day[[col, TARGET]].dropna()
        if len(s) < 50 or s[col].nunique() < 2:
            continue
        out[d] = spearmanr(s[col], s[TARGET]).statistic
    return pd.Series(out).dropna()


def decile_curve(df: pd.DataFrame, col: str) -> pd.Series:
    rows = []
    for d, day in df.groupby("trade_date", sort=True):
        day = day[[col, TARGET]].dropna()
        if len(day) < 100:
            continue
        q = pd.qcut(day[col].rank(method="first"), 10, labels=False)
        rows.append(day[TARGET].groupby(q).mean())
    return pd.DataFrame(rows).mean()


def main() -> None:
    df = pd.read_parquet(PATH)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]
    dates = df["trade_date"].values
    train_mask = dates <= "2025-12-20"   # 留 10 日隔离段
    test_mask = dates >= "2026-01-01"
    print(f"训练 {train_mask.sum():,} 行 / 测试 {test_mask.sum():,} 行")

    m = lgb.LGBMRegressor(**PARAMS)
    m.fit(df.loc[train_mask, feats].astype("float32"), df.loc[train_mask, TARGET].astype("float32"))
    test = df.loc[test_mask].copy()
    test["pred"] = m.predict(test[feats].astype("float32"))

    pred_ic = ic_series(test, "pred")
    print(f"\n2026 样本外 日度RankIC 均值={pred_ic.mean():+.4f}  std={pred_ic.std():.4f}  "
          f"正 IC 日占比={float((pred_ic > 0).mean()):.1%}  ICIR={pred_ic.mean()/pred_ic.std():.2f}")
    q = pd.to_datetime(pred_ic.index).to_period("Q")
    print("分季度 IC: " + "  ".join(f"{k}={v:+.3f}" for k, v in pred_ic.groupby(q).mean().items()))

    dec = decile_curve(test, "pred")
    print("\n十分组实现 10 日超额收益(%):")
    print((dec * 100).round(2).to_string())
    print(f"多空(Q9-Q0) 10 日 = {(dec.iloc[-1] - dec.iloc[0]) * 100:+.2f}%  "
          f"年化约 {(dec.iloc[-1] - dec.iloc[0]) * 24.3 * 100:+.1f}%")

    rev = -test["mom_5"]
    base = ic_series(pd.DataFrame({"trade_date": test["trade_date"], "v": rev, TARGET: test[TARGET]}), "v")
    print(f"\n基线（-5日动量）2026 IC = {base.mean():+.4f}，多空 10 日 = "
          f"{(decile_curve(pd.DataFrame({'trade_date': test['trade_date'], 'v': rev, TARGET: test[TARGET]}), 'v').iloc[-1] - decile_curve(pd.DataFrame({'trade_date': test['trade_date'], 'v': rev, TARGET: test[TARGET]}), 'v').iloc[0]) * 100:+.2f}%")

    imp = pd.Series(m.feature_importances_, index=feats).sort_values(ascending=False)
    print("\n特征重要性（前 8）:")
    print(imp.head(8).to_string())

    report = {
        "train_rows": int(train_mask.sum()), "test_rows": int(test_mask.sum()),
        "test_range": [test["trade_date"].min(), test["trade_date"].max()],
        "test_ic_mean": round(float(pred_ic.mean()), 4),
        "test_ic_std": round(float(pred_ic.std()), 4),
        "test_ic_positive_day_ratio": round(float((pred_ic > 0).mean()), 4),
        "icir": round(float(pred_ic.mean() / pred_ic.std()), 2),
        "ic_by_quarter": {str(k): round(float(v), 4) for k, v in pred_ic.groupby(q).mean().items()},
        "decile_excess_10d": {int(k): round(float(v), 4) for k, v in dec.items()},
        "long_short_10d": round(float(dec.iloc[-1] - dec.iloc[0]), 4),
        "reversal_baseline_ic": round(float(base.mean()), 4),
        "top_importance": {k: int(v) for k, v in imp.head(10).items()},
    }
    out = DATA / "tech_holdout_2026.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n报告：{out}")


if __name__ == "__main__":
    main()
