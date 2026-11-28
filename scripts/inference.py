#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""模型推理 CLI（薄封装，委托生产链）

2026-11-23 体检修复：本文件原先是一套独立的半成品推理链——只加载当天价格、
无法计算技术指标，最终用 np.random.normal 生成随机数写入正式预测目录
data/predictions/，且文件名固定用运行当天而非 --date 指定日期。

现改为唯一真实推理链 scripts/daily_selection.py 的薄封装：
- 真实预测：委托 daily_selection.run_daily_selection（LGB+XGB 集成 + 中性化）
- 日期统一：--date 全程透传，文件命名与 trade_date 一致
- 输出契约：与 daily_selection 完全一致（trade_date/code/name/predicted_return/close）

约定：不要再在本文件里新增预测逻辑；特征/模型行为一律改 daily_selection.py，
保持「唯一推理链」。
"""
from __future__ import annotations

import sys
from pathlib import Path

# 允许以 `python scripts/inference.py` 直接运行
sys.path.insert(0, str(Path(__file__).resolve().parent))

from daily_selection import run_daily_selection  # noqa: E402


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(
        description="每日推理（委托 daily_selection 生产链，禁止随机数占位）"
    )
    parser.add_argument("--date", default=None, help="预测日期 YYYY-MM-DD（默认取库内最新交易日）")
    parser.add_argument("--top_n", type=int, default=20, help="输出前 N 只")
    args = parser.parse_args()

    result = run_daily_selection(target_date=args.date, top_n=args.top_n)
    if result.empty:
        print("推理无结果（无当日数据或预测失败）")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
