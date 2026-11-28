# -*- coding: utf-8 -*-
"""测试夹具（pytest 自动加载）。

为什么要这个文件
----------------
本项目的源码布局是 `src/quant/...`，不是装在 site-packages 里的包。
`import quant.core.slippage` 只有在 `src` 进 sys.path 时才成立 ——
pytest 从仓库根跑的时候不会自动加，所以在这里加一次。

【2026-10-26 巡检 #23】此前 `src/` 下 **零测试**：成本（滑点/费用）、撮合
（涨跌停/停牌/一字板）、指标（Rank IC / ICIR / 分位价差）三类纯函数全靠
"跑一遍看着对"，改一行没人能证明没改坏。
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
for p in (str(SRC), str(SRC / "quant"), str(SRC / "quant" / "core"),
          str(SRC / "quant" / "signals"), str(SRC / "quant" / "audit")):
    if p not in sys.path:
        sys.path.insert(0, p)
