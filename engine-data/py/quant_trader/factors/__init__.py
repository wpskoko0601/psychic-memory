# -*- coding: utf-8 -*-
"""横截面因子库（迁入子集，2026-10-22 任务卡 110）。

只留 `base` 与 `builtin` / `builtin_ext` —— 后两者是 V6「9 因子跨仓同值」的**校验基准**，
本仓 `factor_lib_ext.py` 已按它们收编，比对对象必须能 import 到。
原包的 `standardize`（zscore / composite）未迁：本仓 `factor_lib` 自带打分链。
"""
from .base import Factor, compute_panel

__all__ = ["Factor", "compute_panel"]
