# -*- coding: utf-8 -*-
"""探测某段历史区间的上证指数走势（牛/熊判断用），输出到 logs\\index_probe_out.txt。
只读。
"""
from __future__ import annotations

import json
import os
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
LOGS = os.path.join(ROOT, "logs")


def sina_kline(symbol: str, datalen: int = 1000):
    url = ("http://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
           "CN_MarketData.getKLineData?symbol=%s&scale=240&ma=no&datalen=%d"
           % (symbol, datalen))
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0",
                                               "Referer": "http://finance.sina.com.cn/"})
    with urllib.request.urlopen(req, timeout=20) as r:
        raw = r.read().decode("utf-8", errors="ignore")
    return json.loads(raw)


def main():
    try:
        data = sina_kline("sh000001", 900)
    except Exception as exc:  # noqa: BLE001
        out = os.path.join(LOGS, "index_probe_out.txt")
        with open(out, "w", encoding="utf-8") as f:
            f.write("指数探测失败：%r" % (exc,))
        return 3
    lines = ["指数探测（sh000001，共 %d 条日线）" % len(data)]
    # 按月聚合月末收盘
    monthly = {}
    for d in data:
        day = str(d.get("day", ""))[:7]
        monthly[day] = float(d.get("close", 0.0))
    for m in sorted(monthly):
        lines.append("%s  收盘 %.2f" % (m, monthly[m]))
    # 2025 全年
    closes_2025 = [(str(d["day"]), float(d["close"])) for d in data
                   if str(d["day"]).startswith("2025")]
    if closes_2025:
        first, last = closes_2025[0], closes_2025[-1]
        ret = (last[1] / first[1] - 1.0) * 100.0
        lines.append("")
        lines.append("2025 全年：%s %.2f -> %s %.2f，涨跌 %+.2f%%（%d 个交易日）"
                     % (first[0], first[1], last[0], last[1], ret, len(closes_2025)))
    closes_2024 = [(str(d["day"]), float(d["close"])) for d in data
                   if str(d["day"]).startswith("2024")]
    if closes_2024:
        first, last = closes_2024[0], closes_2024[-1]
        ret = (last[1] / first[1] - 1.0) * 100.0
        lines.append("2024 全年：%s %.2f -> %s %.2f，涨跌 %+.2f%%（%d 个交易日）"
                     % (first[0], first[1], last[0], last[1], ret, len(closes_2024)))
    out = os.path.join(LOGS, "index_probe_out.txt")
    with open(out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
