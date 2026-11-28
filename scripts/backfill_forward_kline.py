# -*- coding: utf-8 -*-
"""补齐前向台账需要的日K缓存（scripts/backfill_forward_kline.py）。

为什么要有它
------------
前向台账（`ui/_cache/forward/*.json`）结算时，`ui/scripts/forward-log.mjs` 先读
`ui/_cache/long-kline/<6位码>.json`，读不到再回退库里的 `signal_quote`。
但 `signal_quote` 只覆盖**权威池 277 只**，而前向池是**全市场 340+ 只** ——
线上实测：2026-11-05 的 5 只票里 4 只在库里没有那几天的 K 线，
结算直接标 `unsettleable:no-buy-date`，`eff=0`、`excess` 空 ⇒ 成绩单永远是空的。

本脚本只补「台账里出现过、但缓存/库里都缺」的票（每天 5 只，成本极低），
用 akshare 前复权日线写成 `{"bars":[{date,open,high,low,close}]}`（`forward-log` 认的格式）。
**幂等**：已有且覆盖买入日的文件不重下；单只失败不影响其他。

用法
----
    python scripts/backfill_forward_kline.py            # 补最近 90 天台账涉及的票
    python scripts/backfill_forward_kline.py --days 200
    python scripts/backfill_forward_kline.py --all      # 台账里所有日期
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import date, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FWD = os.path.join(ROOT, "ui", "_cache", "forward")
KLINE = os.path.join(ROOT, "ui", "_cache", "long-kline")
DB = os.environ.get("QS_DB_PATH") or os.path.join(ROOT, "data", "quant_data.db")


def code6(code: str) -> str:
    m = re.search(r"\d{6}", str(code))
    return m.group(0) if m else str(code)


def bars_in_file(path: str) -> list[str]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
        bars = d if isinstance(d, list) else (d.get("bars") or [])
        return [str(b.get("date")) for b in bars if b.get("date")]
    except Exception:
        return []


def db_has(code: str, start: str, end: str) -> bool:
    try:
        conn = sqlite3.connect(DB)
        n = conn.execute(
            "select count(*) from signal_quote where code=? and trade_date between ? and ?",
            (code, start, end)).fetchone()[0]
        conn.close()
        return n > 0
    except Exception:
        return False


def fetch_bars(code: str, start: str, end: str) -> list[dict] | None:
    import akshare as ak  # 懒加载：没装也不影响其它步骤
    # akshare 1.20.46 起 stock_zh_a_hist 更名为 stock_zh_a_hist_em，两个都试
    fn = getattr(ak, "stock_zh_a_hist_em", None) or getattr(ak, "stock_zh_a_hist", None)
    if fn is None:
        raise RuntimeError("akshare 没有 stock_zh_a_hist(_em)")
    df = fn(symbol=code, period="daily",
            start_date=start.replace("-", ""),
            end_date=end.replace("-", ""), adjust="qfq")
    if df is None or len(df) == 0:
        return None
    out = []
    for _, r in df.iterrows():
        out.append({
            "date": str(r["日期"])[:10],
            "open": float(r["开盘"]),
            "high": float(r["最高"]),
            "low": float(r["最低"]),
            "close": float(r["收盘"]),
        })
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="补齐前向台账的日K缓存")
    ap.add_argument("--days", type=int, default=90)
    ap.add_argument("--all", action="store_true")
    a = ap.parse_args()

    if not os.path.isdir(FWD):
        print("前向台账目录不存在：%s" % FWD)
        return 0
    os.makedirs(KLINE, exist_ok=True)

    cutoff = "0000-00-00" if a.all else (date.today() - timedelta(days=a.days)).isoformat()
    need: dict[str, tuple[str, str]] = {}     # code -> (窗口起, 窗口止)
    for name in sorted(os.listdir(FWD)):
        # 侧车池：pool-<date>.json / <date>.pool.json 都不是台账记录
        if not name.endswith(".json") or name.endswith(".pool.json") or name.startswith("pool-"):
            continue
        d = name[:-5]
        if d < cutoff:
            continue
        try:
            with open(os.path.join(FWD, name), "r", encoding="utf-8") as f:
                rec = json.load(f)
        except Exception:
            continue
        if not isinstance(rec, dict):
            continue
        buy = str(rec.get("buy_date") or "")
        sell = str(rec.get("sell_due_date") or "")
        if not buy or not sell:
            continue
        for p in rec.get("picks") or []:
            c6 = code6(p.get("code", ""))
            prev = need.get(c6)
            need[c6] = (min(buy, prev[0]), max(sell, prev[1])) if prev else (buy, sell)

    fetched, skipped, failed = 0, 0, 0
    for c6, (start, end) in sorted(need.items()):
        fp = os.path.join(KLINE, c6 + ".json")
        have = bars_in_file(fp)
        # 缓存已覆盖买入日 → 不动；否则再看库里有没有（有就让 forward-log 自己回退库）
        if have and start in have:
            skipped += 1
            continue
        if db_has(c6, start, end) and not have:
            skipped += 1
            continue
        try:
            bars = fetch_bars(c6, start, end)
            if not bars:
                failed += 1
                print("  %s 取不到行情（停牌/退市？）" % c6)
                continue
            with open(fp, "w", encoding="utf-8") as f:
                json.dump({"code": c6, "src": "akshare-qfq", "bars": bars},
                          f, ensure_ascii=False)
            fetched += 1
            print("  %s 补 %d 根K线（%s ~ %s）" % (c6, len(bars), start, end))
        except Exception as exc:      # noqa: BLE001 网络/接口变动都不该阻断
            failed += 1
            print("  %s 失败：%s: %s" % (c6, type(exc).__name__, str(exc)[:80]))

    print("补K线：需要 %d 只；新补 %d；已够 %d；失败 %d"
          % (len(need), fetched, skipped, failed))
    return 0


if __name__ == "__main__":
    sys.exit(main())
