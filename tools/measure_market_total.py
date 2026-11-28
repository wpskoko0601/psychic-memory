#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""measure_market_total.py —— 实测「全 A 总量」（2026-10-26 巡检清单 C-1 配套）。

【它测什么、不测什么】
  测   ：全 A 股**实际有多少只**（新浪 hs_a 的官方计数），以及按板块拆开是多少。
  不测 ：展示池/权威池的只数。那两个**不是**这个数，混用就是本次要治的病。

【为什么需要这个数】
页面「全市场」遍历的是前端静态代码表 `ui/src/data/stockList.ts`，
它只有沪主板 + 深主板 + 创业板，**不含科创板与北交所**。
于是所有「池内 X/Y」的 Y 都是展示池口径 —— 一旦有人拿它当"全市场"去算覆盖率，
分母就系统性偏小，覆盖率虚高。本工具把真实总量测出来落盘，
`pool_registry` 读它写进展示池的注里：「展示池不是全 A，差 N 只」。

⚠️ 这里不写死只数：展示池只数由 `pool_registry._display_size_from_stocklist` 实测
（与页面 `RAW.split('\n').filter(Boolean)` 同口径），全 A 与分板块只数见
`data/market_total.json`（带 asOf 与 complete 标记，过期 7 天不被采信）。

【诚实边界】
  · 新浪 hs_a 的单页上限 4000 条，逐页翻到空页为止；拿不全就记 `complete=false`，
    分板块计数因此是**下界**，不假装拉全了。
  · 过期 7 天不被采信（见 pool_registry._market_total）。

【用法】
  python tools/measure_market_total.py            # 实测并写 data/market_total.json
  ... --dry-run
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from datetime import date
from pathlib import Path

# 【2026-10-26 巡检 #34】出网直连（详见 quant/core/netenv.py）
try:
    from quant.core import netenv as _netenv   # type: ignore
    _netenv.apply_direct()
except Exception:      # noqa: BLE001
    import os as _os
    _os.environ["NO_PROXY"] = "*"
    _os.environ["no_proxy"] = "*"


ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

SINA_URL = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            "Market_Center.getHQNodeData?page=%d&num=%d&sort=symbol&asc=1"
            "&node=hs_a&symbol=&_s_r_a=init")
SINA_COUNT = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
              "Market_Center.getHQNodeStockCount?node=hs_a")
OUT = ROOT / "data" / "market_total.json"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")


def _get(url: str, timeout: int = 15) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    return urllib.request.urlopen(req, timeout=timeout).read()


def fetch_page(page: int, num: int = 200) -> list:
    raw = _get(SINA_URL % (page, num)).decode("utf-8", "ignore").strip()
    if not raw or raw in ("null", "[]"):
        return []
    try:
        return json.loads(raw)
    except ValueError:
        return []


def board_of(code: str) -> str:
    c = str(code)
    if c.startswith(("688", "689")):
        return "科创板"
    if c.startswith(("4", "8", "92")):
        return "北交所"
    if c.startswith("30"):
        return "创业板"
    if c.startswith("60"):
        return "沪主板"
    if c.startswith("00"):
        return "深主板"
    return "其他"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="实测全 A 总量（参考值，非池）")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--num", type=int, default=200)
    args = ap.parse_args(argv)

    # 强制直连：残留 HTTP_PROXY 会把外部行情请求劫到本地端口
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        os.environ.pop(k, None)

    raw_total = None
    try:
        raw_total = int(str(_get(SINA_COUNT).decode().strip()).strip('"'))
    except (ValueError, OSError):
        raw_total = None

    rows, page = [], 1
    while page <= 40:
        batch = fetch_page(page, args.num)
        if not batch:
            break
        rows.extend(batch)
        page += 1

    boards: dict = {}
    seen = set()
    for r in rows:
        code = str(r.get("code") or "").strip()
        if not code or code in seen:
            continue
        seen.add(code)
        b = board_of(code)
        boards[b] = boards.get(b, 0) + 1

    # raw 只认计数端点的实测值。旧写法在端点失败时回落 len(seen) —— 那是**分页截断后
    # 的下界**（单页上限 4000），却被 pool_registry._market_total 当成「全 A 实测」读走，
    # 写进展示池注里的「差 N 只」。拿不到就说拿不到，不拿残缺冒充总量。
    note = ("全 A 总量，**参考值、不是任何池**。单页上限 4000 条，"
            "拿不全时分板块计数是下界（complete=false）。")
    if raw_total is None:
        note += "本次计数端点没取到 ⇒ raw=null（未知），pulled 只是下界，不许当总量用。"
    out = {
        "raw": raw_total,
        "pulled": len(seen),
        "complete": (raw_total is not None and len(seen) >= raw_total),
        "asOf": date.today().isoformat(),
        "source": "sina:Market_Center.getHQNodeStockCount(node=hs_a)",
        "boards": boards,
        "note": note,
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    if args.dry_run:
        print("（dry-run，未落盘）")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print("已写入 %s" % OUT)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
