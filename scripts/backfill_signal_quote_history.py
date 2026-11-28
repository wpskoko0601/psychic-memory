# -*- coding: utf-8 -*-
"""回填 signal_quote 历史日K（扩全池 K 线回填，任务卡「数据严重缺失」根治）。

【为什么要有这个脚本】
    线上「数据严重缺失」的根因：signal_quote 由日更链每天只落「当日一根」，
    系统 2026-09-30 才起，自然只累积出 ~17 根/票。前端 fetchDailyKSwitch 要求
    静态源 ≥30 根才用（minBars=30），于是永远回退到运行时拉腾讯，运行时又被
    CORS/限流卡掉部分票 → 「数据暂缺」。
    修法：把每票的历史不复权日K回填进 signal_quote，导出 daily-k.json 才有 60 根，
    前端改走静态源，不再依赖运行时代理。

【口径钉死（与现有 signal_quote 一致）】
    不复权（腾讯 `day` 节点，非 `qfqday`）。已核验：000001 在 signal_quote 的
    open/close/high/low 与腾讯 `day` 节点逐位吻合。
    volume 单位=股（腾讯手数×100）；amount=close×volume（与现有行一致）。
    trade_date 取 K 线自身日期；run_id 空；source='backfill-hist'。

【幂等 / 可重跑】
    INSERT ... ON CONFLICT(trade_date,code) DO UPDATE：重跑只覆盖、不重复。
    已 >= MIN_BARS 根的票跳过（支持中断后续跑）。

【限流】
    每票 0.15s 间隔 + 3 次重试；单票失败跳过不阻断整体。
"""
from __future__ import annotations
import json
import os
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime

# 【2026-11-01 E24 修复】出网模块必须直连，否则行情/接口请求会走 WorkBuddy 的透明代理
# （127.0.0.1:6141）：代理一挂，这边只看到"取数失败"，看不出是代理干的。
# 其它出网模块（quote_source / fetch_pool_hs300 / index_probe / pit_universe）都已如此，
# 本脚本是漏网的那个。apply_direct() 把 NO_PROXY 设成 *，让 urllib 直连；幂等，调多次无副作用。
try:
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))
    from quant.core import netenv as _netenv
    _netenv.apply_direct()
except Exception:  # noqa: BLE001
    pass  # 兜底：取不到 netenv 就走原路径（代理环境），只丢"直连"这一层保护

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "quant_data.db")

START_DATE = "2025-09-01"
END_DATE = "2026-10-30"
MIN_BARS = 60          # 目标：每票 >=60 根（导出取最近 60）
PER_REQ = 800          # 单次请求最多返回根数
DELAY = 0.15           # 每票间隔，防限流
RETRY = 3

QUOTE_COLUMNS = ("trade_date", "code", "name", "open", "high", "low", "close",
                 "volume", "amount", "run_id", "source", "created_at")


def _http_json(url: str, timeout: float = 15.0):
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        "Referer": "https://finance.sina.com.cn/",
    })
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def _to_symbol(code: str) -> str:
    """裸 6 位 → 带市场前缀（与前端 toTxCode 同规则）。"""
    if code.startswith(("60", "68", "90", "11", "5", "9")):
        return "sh" + code
    if code.startswith(("0", "3", "2", "12", "15", "16", "18")):
        return "sz" + code
    if code.startswith(("4", "8", "92")):
        return "bj" + code
    return "sz" + code


def _fetch_host(sym: str, host: str, path: str, param_suffix: str) -> list:
    """通用拉取：返回原始记录列表（raw day 节点）。"""
    url = ("https://%s/appstock/app/%s/get?param=%s,day,%s,%s,%d,%s"
           % (host, path, sym, START_DATE, END_DATE, PER_REQ, param_suffix))
    payload = _http_json(url)
    if not isinstance(payload, dict) or payload.get("code") not in (0, "0"):
        return []
    node = (payload.get("data") or {}).get(sym) or {}
    return node.get("day") or node.get("qfqday") or []


def fetch_unadj(code: str) -> list[tuple]:
    """拉不复权日线，返回 [(date,open,high,low,close,vol_shares,amount), ...]。

    主机优先级：ifzq(newfqkline) 更稳（对 603/688 不报 501），失败再回退 web.ifzq(fqkline)。
    不复权：param 末尾无 qfq 后缀，取 day 节点。
    """
    sym = _to_symbol(code)
    rows: list = []
    for host, path, suf in (
        ("ifzq.gtimg.cn", "newfqkline", ""),
        ("web.ifzq.gtimg.cn", "fqkline", ""),
    ):
        try:
            rows = _fetch_host(sym, host, path, suf)
            if rows:
                break
        except Exception:
            continue
    out = []
    for rec in rows:
        if not isinstance(rec, (list, tuple)) or len(rec) < 6:
            continue
        day, open_, close_, high_, low_, vol_ = rec[:6]
        if not day:
            continue
        try:
            o, c, h, l = float(open_), float(close_), float(high_), float(low_)
            v_lots = float(vol_)
        except (TypeError, ValueError):
            continue
        if c <= 0:
            continue
        v_shares = int(v_lots * 100)
        out.append((str(day), o, h, l, c, v_shares, round(c * v_shares, 2)))
    return out


def current_depth(conn: sqlite3.Connection, code: str) -> int:
    return conn.execute(
        "SELECT COUNT(*) FROM signal_quote WHERE code=?", (code,)).fetchone()[0]


def load_universe() -> list[str]:
    """回填目标清单。**既不是全市场，也不等于展示池**。

    实际读 `data/stock_codes.txt`（2026-10-31 落盘，仓库里没有它的生成脚本）。
    2026-11-13 实测：它比 `ui/src/data/stockList.ts` 的展示池**少一只 605599** ——
    正好是 stockList.ts 的**首行**（与 `const RAW = ` 同行），与 pool_registry
    旧计数器漏数的那一只是同一只。两份产物各自漏首行 ⇒ 别拿这里的只数当展示池只数，
    也别在本段写死只数（要今天的差集，对着 RAW 模板串重数）。

    ⚠️ 文件不在时**静默换口径**：退回 `SELECT DISTINCT code FROM signal_quote`，
    那是「历史上落过行情的全部代码」，与展示池不是一个范围（该表还有口径污染，
    见 signal_health 判据⑤）。调用方看不出自己拿到的是哪一份。
    """
    p = os.path.join(ROOT, "data", "stock_codes.txt")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            codes = [l.strip() for l in f if l.strip()]
        print("回填清单来源：data/stock_codes.txt")
        return codes
    conn = sqlite3.connect(DB)
    rows = [r[0] for r in conn.execute("SELECT DISTINCT code FROM signal_quote")]
    conn.close()
    print("⚠️ data/stock_codes.txt 不在 ⇒ 退回 signal_quote 历史代码（与展示池不是一个范围）")
    return rows


def backfill():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    codes = load_universe()
    print("回填目标票数: %d" % len(codes))

    total_inserted = 0
    skipped = 0
    failed = []
    for i, code in enumerate(codes, 1):
        depth = current_depth(conn, code)
        if depth >= MIN_BARS:
            skipped += 1
            continue
        bars = []
        for attempt in range(1, RETRY + 1):
            try:
                bars = fetch_unadj(code)
                break
            except Exception as e:
                if attempt < RETRY:
                    time.sleep(DELAY * attempt)
                else:
                    failed.append((code, str(e)[:60]))
                    bars = []
        if not bars:
            continue
        name = conn.execute(
            "SELECT name FROM signal_quote WHERE code=? ORDER BY trade_date DESC LIMIT 1",
            (code,)).fetchone()
        nm = (name["name"] if name else "") or ""
        now = datetime.now().replace(microsecond=0).isoformat()
        rows = [(d, code, nm, o, h, l, c, v, a, "", "backfill-hist", now)
                for (d, o, h, l, c, v, a) in bars]
        conn.executemany(
            "INSERT INTO signal_quote (%s) VALUES (%s) "
            "ON CONFLICT (trade_date, code) DO UPDATE SET "
            "name=excluded.name, open=excluded.open, high=excluded.high, "
            "low=excluded.low, close=excluded.close, volume=excluded.volume, "
            "amount=excluded.amount, source=excluded.source, created_at=excluded.created_at"
            % (", ".join(QUOTE_COLUMNS), ", ".join("?" * len(QUOTE_COLUMNS))),
            rows)
        conn.commit()
        total_inserted += len(rows)
        if i % 50 == 0:
            print("  [%d/%d] %s +%d 根 (累计 %d)" % (i, len(codes), code, len(rows), total_inserted))
        time.sleep(DELAY)

    print("=== 回填完成 ===")
    print("新增/覆盖行数: %d" % total_inserted)
    print("已达标跳过: %d" % skipped)
    if failed:
        print("失败票(%d): %s" % (len(failed), failed[:10]))
    # 汇总
    n_codes = conn.execute("SELECT COUNT(DISTINCT code) FROM signal_quote").fetchone()[0]
    max_d = conn.execute("SELECT MAX(trade_date), MIN(trade_date) FROM signal_quote").fetchone()
    print("当前 signal_quote: 票数=%d, 日期 %s~%s" % (n_codes, max_d[1], max_d[0]))
    conn.close()


if __name__ == "__main__":
    backfill()
