# -*- coding: utf-8 -*-
"""每日A股行情快照：从新浪财经公开接口抓取主要指数，生成 data.json 和 index.html。
只用标准库，GitHub Actions 免安装依赖直接跑。
"""
import json
import urllib.request
from datetime import datetime, timezone, timedelta

INDICES = [
    ("sh000001", "上证指数"),
    ("sz399001", "深证成指"),
    ("sz399006", "创业板指"),
    ("sh000300", "沪深300"),
    ("sh000905", "中证500"),
]

CST = timezone(timedelta(hours=8))


def fetch():
    url = "https://hq.sinajs.cn/list=" + ",".join(code for code, _ in INDICES)
    req = urllib.request.Request(url, headers={
        "Referer": "https://finance.sina.com.cn",
        "User-Agent": "Mozilla/5.0",
    })
    raw = urllib.request.urlopen(req, timeout=20).read().decode("gbk", "ignore")
    rows = []
    for line in raw.strip().splitlines():
        if '="' not in line:
            continue
        code = line.split("hq_str_")[1].split("=")[0]
        name = dict(INDICES).get(code, code)
        fields = line.split('="')[1].rstrip('";').split(",")
        if len(fields) < 32 or not fields[3]:
            continue
        prev_close = float(fields[2])
        price = float(fields[3])
        change = price - prev_close
        pct = change / prev_close * 100 if prev_close else 0.0
        rows.append({
            "code": code,
            "name": name,
            "open": float(fields[1]),
            "prev_close": prev_close,
            "price": price,
            "high": float(fields[4]),
            "low": float(fields[5]),
            "change": round(change, 2),
            "pct": round(pct, 2),
            "date": fields[30],
            "time": fields[31],
        })
    return rows


def render_html(rows, now_str):
    trs = ""
    for r in rows:
        color = "#c0392b" if r["pct"] >= 0 else "#27ae60"
        sign = "+" if r["pct"] >= 0 else ""
        trs += (
            f"<tr><td>{r['name']}</td><td>{r['price']:.2f}</td>"
            f"<td style='color:{color}'>{sign}{r['change']:.2f}</td>"
            f"<td style='color:{color}'>{sign}{r['pct']:.2f}%</td>"
            f"<td>{r['high']:.2f}</td><td>{r['low']:.2f}</td></tr>"
        )
    return f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>A股每日行情快照</title>
<style>body{{font-family:system-ui,'PingFang SC','Microsoft YaHei',sans-serif;margin:24px;color:#222}}
table{{border-collapse:collapse;width:100%;max-width:640px}}
th,td{{border:1px solid #ddd;padding:8px 10px;text-align:right}}
th{{background:#f5f5f5}}td:first-child,th:first-child{{text-align:left}}
small{{color:#888}}</style></head>
<body><h2>A股每日行情快照</h2>
<p><small>数据来源：新浪财经公开行情 · 生成时间：{now_str}（北京时间）· 由 GitHub Actions 每日收盘后自动更新</small></p>
<table><tr><th>指数</th><th>收盘</th><th>涨跌</th><th>涨跌幅</th><th>最高</th><th>最低</th></tr>
{trs}</table></body></html>"""


def main():
    rows = fetch()
    now_str = datetime.now(CST).strftime("%Y-%m-%d %H:%M")
    with open("data.json", "w", encoding="utf-8") as f:
        json.dump({"generated_at": now_str, "indices": rows}, f, ensure_ascii=False, indent=2)
    with open("index.html", "w", encoding="utf-8") as f:
        f.write(render_html(rows, now_str))
    print(f"OK: {len(rows)} indices at {now_str}")


if __name__ == "__main__":
    main()
