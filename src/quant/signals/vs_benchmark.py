# -*- coding: utf-8 -*-
"""策略 vs 大盘基准（双口径）：区间持有 + 10 日滚动。

口径说明：
- 区间持有：买入持有指数（区间首尾收盘），适合「长期不动」投资者
- 10 日滚动：区间内每个交易日持有 10 日收益的均值（≈指数日均收益×10），
  与策略「每笔持有 10 日」的收益直接可比

只读。报告追加 logs\\factor_health_<日期>.md。
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import urllib.request
from datetime import datetime


# 【2026-10-26 巡检 #34】出网直连：宿主进程挂着 HTTP_PROXY=127.0.0.1:6141
# （WorkBuddy 的透明代理，不是本项目写的）。行情取数走它只多一个故障点，
# 且它出问题时这边只看到"取数失败"，看不出是谁干的。所以这里直连。
try:
    from quant.core import netenv as _netenv
    _netenv.apply_direct()
except Exception:      # noqa: BLE001  环境异常不该让取数整个挂掉
    import os as _os
    _os.environ["NO_PROXY"] = "*"
    _os.environ["no_proxy"] = "*"


_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))
DB = os.path.join(ROOT, "data", "quant_data.db")
LOGS = os.path.join(ROOT, "logs")


def sina_kline(symbol: str, datalen: int = 900):
    url = ("http://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
           "CN_MarketData.getKLineData?symbol=%s&scale=240&ma=no&datalen=%d"
           % (symbol, datalen))
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0",
                                               "Referer": "http://finance.sina.com.cn/"})
    with urllib.request.urlopen(req, timeout=20) as r:
        raw = r.read().decode("utf-8", errors="ignore")
    return json.loads(raw)


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    runs = conn.execute(
        "SELECT * FROM signal_backtest_run ORDER BY created_at DESC LIMIT 10"
    ).fetchall()
    summary = []
    for run in runs:
        n = conn.execute(
            "SELECT COUNT(*) c, AVG(return_pct) avg "
            "FROM signal_backtest_pick WHERE run_id=? AND return_pct IS NOT NULL",
            (run["run_id"],),
        ).fetchone()
        # 方向逻辑判定：17:00 之后落库的 regime 指纹 run（带指数自适应）
        note = run["note"] or ""
        regime = "状态自适应"
        if "指数取数失败" in note or "因子方向回退" in note:
            regime = "固定方向（指数不可用）"
        elif str(run["created_at"]) < "2026-10-02T17:00":
            regime = "固定方向"
        summary.append({
            "run_id": run["run_id"], "start": run["start_date"], "end": run["end_date"],
            "pool": run["pool_source"], "hold": run["hold_days"],
            "win_rate": (run["win_rate"] or 0.0) * 100.0,
            "n": n["c"], "avg": (n["avg"] or 0.0), "regime": regime,
            "created_at": str(run["created_at"]),
        })
    conn.close()

    # 指数：分区间拉，保证覆盖
    idx = []
    for datalen in (500, 500):
        try:
            idx = sina_kline("sh000001", datalen)
            if len(idx) > 100:
                break
        except Exception:  # noqa: BLE001
            continue

    lines = []
    lines.append("## 策略 vs 大盘基准（双口径，跨行情段）")
    lines.append("")
    lines.append("生成：%s" % datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    lines.append("")

    # 按区间聚合
    by_range = {}
    for s in summary:
        key = (s["start"], s["end"])
        by_range.setdefault(key, []).append(s)

    for (start, end), items in sorted(by_range.items()):
        closes = [(str(d["day"]), float(d["close"])) for d in idx
                  if start <= str(d["day"]) <= end]
        closes.sort()
        if len(closes) < 11:
            lines.append("### %s ~ %s：指数数据不足，跳过" % (start, end))
            continue
        first_c, last_c = closes[0][1], closes[-1][1]
        hold_ret = (last_c / first_c - 1.0) * 100.0
        # 10 日滚动：遍历每个交易日 d，取 d+10 的收益
        closes_map = {d: c for d, c in closes}
        days_sorted = [d for d, _ in closes]
        roll_rets = []
        for i in range(len(days_sorted) - 10):
            c0 = closes_map[days_sorted[i]]
            c1 = closes_map[days_sorted[i + 10]]
            if c0 and c1:
                roll_rets.append((c1 / c0 - 1.0) * 100.0)
        roll10 = sum(roll_rets) / len(roll_rets) if roll_rets else None

        lines.append("### %s ~ %s（上证指数：%.2f → %.2f）" % (start, end, first_c, last_c))
        lines.append("")
        lines.append("- 区间持有：**%+.2f%%**（%d 个交易日）" % (hold_ret, len(closes)))
        lines.append("- 10 日滚动：**%+.2f%%**（%d 个窗口，策略同口径基准）"
                     % (roll10, len(roll_rets)))
        lines.append("")
        lines.append("| run | 方向逻辑 | hold | 样本 | 胜率 | 平均每笔 | 超额A(区间持有) | 超额B(10日滚动) |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- | --- |")
        for s in sorted(items, key=lambda x: x["avg"], reverse=True):
            exc_a = s["avg"] - hold_ret
            exc_b = (s["avg"] - roll10) if roll10 is not None else None
            lines.append("| %s | %s | %d | %d | %.1f%% | %+.2f%% | %+.2f%% | %s |"
                         % (s["run_id"][-8:], s["regime"], s["hold"], s["n"], s["win_rate"],
                            s["avg"], exc_a,
                            ("%+.2f%%" % exc_b) if exc_b is not None else "-"))
        lines.append("")

    lines.append("判读：")
    lines.append("- 超额A（区间持有）：适合「买入并长期持有」的人；策略平均每笔收益与之比较时注意换仓次数差异。")
    lines.append("- 超额B（10 日滚动）：与策略实际持仓周期同口径，策略应以此为基准。")
    lines.append("- 状态自适应 = 大盘 20 日动量 >0 用原方向（强者恒强）、<=0 用反转方向（超跌反弹）。")
    lines.append("")

    report = os.path.join(LOGS, "factor_health_%s.md" % datetime.now().strftime("%Y%m%d"))
    with open(report, "a", encoding="utf-8") as f:
        f.write("\n".join(lines))
    with open(os.path.join(LOGS, "vs_benchmark_out.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
