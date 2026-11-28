# -*- coding: utf-8 -*-
"""刷新 src/quant/data/stock_names.json（全市场名称表），供 ST/退市准入判定使用。

用法：
    python scripts/refresh_stock_names.py            # 抓取并原子写入
    python scripts/refresh_stock_names.py --dry-run  # 只比对，不写
    python scripts/refresh_stock_names.py --json     # 机器可读摘要（调色板/主链解析用）

退出码：0 成功；2 源数据不合格（未写入，旧表保留）；3 其他异常。
"""
from __future__ import annotations

import argparse
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(_HERE)
_SRC = os.path.join(ROOT, "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

# 出网直连：宿主代理对本项目的裸 HTTP 取数只是多一个故障点（见 fetch_pool_hs300 的注释）
try:
    from quant.core import netenv as _netenv
    _netenv.apply_direct()
except Exception:                          # noqa: BLE001
    os.environ.setdefault("NO_PROXY", "*")
    os.environ.setdefault("no_proxy", "*")

from quant.data import stock_name_table as snt  # noqa: E402


def render(rep: dict) -> str:
    lines = [
        "名称表刷新%s：%d → %d 只（节点 sh_a=%s / sz_a=%s / hs_bjs=%s）" % (
            "（演练，未写入）" if rep["dryRun"] else "", rep["oldCount"], rep["newCount"],
            rep["nodeCounts"].get("sh_a"), rep["nodeCounts"].get("sz_a"),
            rep["nodeCounts"].get("hs_bjs")),
        "旧表 as_of：%s" % (rep["oldAsOf"] or "无（旧扁平格式）"),
        "ST/退 只数：%d → %d" % (rep["oldStCount"], rep["newStCount"]),
        "新进 ST 剔除集 %d 只：%s" % (len(rep["stEntered"]),
                                      "、".join(rep["stEnteredSample"]) or "无"),
        "解除 ST 误剔 %d 只：%s" % (len(rep["stLeft"]),
                                    "、".join(rep["stLeftSample"]) or "无"),
        "新增代码 %d / 移除代码 %d / 改名 %d" % (rep["added"], rep["removed"], rep["renamed"]),
    ]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="刷新全市场名称表（stock_names.json）")
    ap.add_argument("--dry-run", action="store_true", help="只抓取比对，不写文件")
    ap.add_argument("--json", action="store_true", help="输出 JSON 摘要")
    args = ap.parse_args()
    try:
        rep = snt.refresh(dry_run=args.dry_run)
    except ValueError as exc:                  # 源数据不合格：不覆盖
        print("[名称表] 刷新被拒绝：%s" % exc)
        return 2
    except Exception as exc:                   # noqa: BLE001
        print("[名称表] 刷新失败：%s: %s" % (type(exc).__name__, exc))
        return 3
    if args.json:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        print(render(rep))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
