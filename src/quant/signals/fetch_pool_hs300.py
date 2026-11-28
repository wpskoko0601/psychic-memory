# -*- coding: utf-8 -*-
"""拉取沪深300成分（新浪 Market_Center 公开接口，裸 HTTP），剔除科创板/北交所，
输出 code 列表（逗号分隔）到 data\\hs300_pool.txt，供回测 --pool 使用。

不装新包；纯标准库 urllib。只读网络，不写主库。
"""
from __future__ import annotations

import csv
import datetime as dt
import json
import os
import re
import sys
import urllib.parse
import urllib.request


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


ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))  # 项目根目录
OUT = os.path.join(ROOT, "data", "hs300_pool.txt")          # 过滤后（剔除科创板/北交所）供回测 --pool
OUT_ALL = os.path.join(ROOT, "data", "hs300_components.csv")   # 原始 300 成分（code,name）——跨仓唯一真源

BASE = ("http://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
        "Market_Center.getHQNodeData?page=%d&num=80&sort=symbol&asc=1&node=hs300&symbol=&_s_r_a=page")


def fetch_page(page: int):
    url = BASE % page
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0",
                                               "Referer": "http://vip.stock.finance.sina.com.cn/"})
    with urllib.request.urlopen(req, timeout=15) as r:
        raw = r.read().decode("utf-8", errors="ignore")
    if raw.strip().startswith("["):
        return json.loads(raw)
    # 部分接口返回带 "[" 前缀的 js 包装，去掉
    m = re.search(r"\[.*\]", raw, re.S)
    return json.loads(m.group(0)) if m else []


def main():
    logf = os.path.join(ROOT, "logs", "pool_run.log")
    os.makedirs(os.path.dirname(logf), exist_ok=True)
    log = []
    try:
        all_rows = []
        page = 1
        while True:
            try:
                rows = fetch_page(page)
            except Exception as exc:  # noqa: BLE001
                log.append("第 %d 页失败：%s" % (page, exc))
                break
            if not rows:
                break
            all_rows.extend(rows)
            if len(rows) < 80:
                break
            page += 1
        if not all_rows:
            log.append("成分源不可用，未拉到任何数据")
            with open(logf, "w", encoding="utf-8") as f:
                f.write("\n".join(log))
            return 2

        # —— 原始成分（未过滤）先落盘：全仓唯一真源，研究线宽市场池直接读它 ——
        comp = {}
        for r in all_rows:
            c6 = re.sub(r"^(sh|sz)", "", str(r.get("symbol", "")).strip())
            if c6:
                comp[c6] = str(r.get("name", "")).strip()
        with open(OUT_ALL, "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["code", "name", "source", "fetched_at"])
            ts = dt.datetime.now().isoformat(timespec="seconds")
            for c6 in sorted(comp):
                w.writerow([c6, comp[c6], "sina:Market_Center.getHQNodeData", ts])
        log.append("原始成分 %d 只（未过滤）已写 %s" % (len(comp), OUT_ALL))

        keep, dropped_kc, names = [], 0, {}
        for r in all_rows:
            code = str(r.get("symbol", "")).strip()
            name = str(r.get("name", "")).strip()
            c6 = re.sub(r"^(sh|sz)", "", code)
            if c6.startswith("688") or c6.startswith("689"):
                dropped_kc += 1
                continue
            if c6.startswith(("4", "8", "92")):
                dropped_kc += 1
                continue
            keep.append(c6)
            names[c6] = name

        seen, codes = set(), []
        for c in keep:
            if c not in seen:
                seen.add(c)
                codes.append(c)

        with open(OUT, "w", encoding="utf-8") as f:
            f.write(",".join(codes))
        log.append("沪深300成分：拉到 %d 只（剔除科创板/北交所 %d 只），已写 %s"
                   % (len(codes), dropped_kc, OUT))
        log.append("前10只：%s" % "、".join("%s(%s)" % (codes[i], names.get(codes[i], "?"))
                                            for i in range(min(10, len(codes)))))
        with open(logf, "w", encoding="utf-8") as f:
            f.write("\n".join(log))
        return 0
    except Exception as exc:  # noqa: BLE001
        log.append("脚本异常：%r" % (exc,))
        import traceback
        log.append(traceback.format_exc())
        with open(logf, "w", encoding="utf-8") as f:
            f.write("\n".join(log))
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
