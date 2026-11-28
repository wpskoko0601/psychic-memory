# -*- coding: utf-8 -*-
"""免费公开数据源桥（东方财富公开接口）— 供 tickflow-stock-panel YAML 自定义数据源使用。

约定：所有端点返回 {"data": [row, ...]}，row 字段即 YAML field_map 的源字段。
GET /realtime                                          全市场快照（缓存 20s）
GET /minute?symbols=&freq=1m&start_time=&end_time=     分钟K
GET /adj_factor?symbols=&start_time=&end_time=         复权因子（由 fqt=0/1 收盘价推导除权事件）
GET /financial?symbols=&table=metrics|income|balance_sheet|cash_flow|shares
启动: backend/.venv/Scripts/python.exe -m uvicorn free_bridge:app --host 127.0.0.1 --port 3021
"""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, date, timedelta
from typing import Any

import httpx
from fastapi import FastAPI, Query

app = FastAPI()

H = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Referer": "https://quote.eastmoney.com/",
}
_client = httpx.Client(headers=H, timeout=15.0, http2=False)

_RT_CACHE: dict[str, Any] = {"ts": 0.0, "rows": []}
_RT_LOCK = threading.Lock()
_RT_TTL = 20.0


def _secid(sym: str) -> str:
    code, _, mkt = sym.partition(".")
    m = "1" if mkt == "SH" else "0"
    return f"{m}.{code}"


def _f(v, default=None):
    try:
        if v in (None, "-", ""):
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def _pct_guard(v):
    """东财停牌等场景返回 '-', 归一为 None。"""
    return _f(v)


# ---------------------------------------------------------------- daily
@app.get("/daily")
def daily(symbols: str = Query(""), start_time: str | None = None,
          end_time: str | None = None):
    """不复权日K。symbols 逗号分隔, 东财逐只拉取(并发)。"""
    start = _parse_iso(start_time) or (datetime.now() - timedelta(days=400))
    end = _parse_iso(end_time) or datetime.now()
    beg, fin = start.strftime("%Y%m%d"), end.strftime("%Y%m%d")
    syms = [s for s in symbols.split(",") if s]

    def _one(sym: str) -> list[dict]:
        try:
            r = _client.get(
                "https://push2his.eastmoney.com/api/qt/stock/kline/get",
                params={
                    "secid": _secid(sym), "klt": 101, "fqt": 0,
                    "fields1": "f1", "fields2": "f51,f52,f53,f54,f55,f56,f57",
                    "beg": beg, "end": fin, "lmt": 100000,
                },
            )
            r.raise_for_status()
            kl = ((r.json().get("data") or {}).get("klines")) or []
            out = []
            for line in kl:
                p = line.split(",")
                if len(p) < 7:
                    continue
                out.append({
                    "symbol": sym, "date": p[0],
                    "open": _f(p[1]), "close": _f(p[2]),
                    "high": _f(p[3]), "low": _f(p[4]),
                    "volume": _f(p[5]), "amount": _f(p[6]),
                })
            return out
        except Exception:  # noqa: BLE001
            return []

    rows: list[dict] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for part in pool.map(_one, syms):
            rows.extend(part)
    return {"data": rows}


# ---------------------------------------------------------------- realtime
def _fetch_realtime() -> list[dict]:
    rows: list[dict] = []
    pn = 1
    while True:
        r = _client.get(
            "https://push2.eastmoney.com/api/qt/clist/get",
            params={
                "pn": pn, "pz": 100, "po": 1, "fid": "f12", "fltt": "2", "invt": "2",
                "fs": "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048",
                "fields": "f2,f3,f5,f6,f7,f8,f12,f13,f14,f15,f16,f17,f18",
            },
        )
        r.raise_for_status()
        data = (r.json().get("data") or {})
        diff = data.get("diff") or {}
        items = diff.values() if isinstance(diff, dict) else diff
        if not items:
            break
        for it in items:
            code = str(it.get("f12") or "")
            mkt = it.get("f13")
            if mkt == 1:
                suf = ".SH"
            elif code[:2] in {"83", "87", "88", "43", "92"}:
                suf = ".BJ"
            else:
                suf = ".SZ"
            last = _f(it.get("f2"))
            prev = _f(it.get("f18"))
            rows.append({
                "symbol": code + suf,
                "name": it.get("f14"),
                "last_price": last,
                "prev_close": prev,
                "open": _f(it.get("f17")),
                "high": _f(it.get("f15")),
                "low": _f(it.get("f16")),
                "volume": (_f(it.get("f5"), 0) or 0) * 100,  # 手 -> 股
                "amount": _f(it.get("f6")),
                "change_pct": _f(it.get("f3")),          # percent, YAML pct_unit=percent
                "change_amount": round(last - prev, 4) if last and prev else None,
                "amplitude": _f(it.get("f7")),
                "turnover_rate": _f(it.get("f8")),
                "timestamp": int(time.time() * 1000),
                "session": None,
            })
        total = int(data.get("total") or 0)
        if pn * 100 >= total or pn > 120:
            break
        pn += 1
        time.sleep(0.12)
    return rows


@app.get("/realtime")
def realtime():
    with _RT_LOCK:
        if time.time() - _RT_CACHE["ts"] > _RT_TTL:
            try:
                _RT_CACHE["rows"] = _fetch_realtime()
                _RT_CACHE["ts"] = time.time()
            except Exception as e:  # noqa: BLE001
                if not _RT_CACHE["rows"]:
                    return {"data": [], "error": str(e)}
    return {"data": _RT_CACHE["rows"]}


# ---------------------------------------------------------------- minute
_FREQ_KLT = {"1m": 1, "5m": 5, "15m": 15, "30m": 30, "60m": 60,
             "1": 1, "5": 5, "15": 15, "30": 30, "60": 60}


def _parse_iso(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        return None


@app.get("/minute")
def minute(
    symbols: str = Query(""),
    freq: str = Query("1m"),
    start_time: str | None = None,
    end_time: str | None = None,
):
    klt = _FREQ_KLT.get(freq, 1)
    start = _parse_iso(start_time) or (datetime.now() - timedelta(days=7))
    end = _parse_iso(end_time) or datetime.now()
    beg = start.strftime("%Y%m%d")
    out: list[dict] = []
    for sym in [s for s in symbols.split(",") if s]:
        try:
            r = _client.get(
                "https://push2his.eastmoney.com/api/qt/stock/kline/get",
                params={
                    "secid": _secid(sym), "klt": klt, "fqt": 0,
                    "fields1": "f1,f2,f3", "fields2": "f51,f52,f53,f54,f55,f56,f57",
                    "beg": beg, "end": "20500101", "lmt": 100000,
                },
            )
            r.raise_for_status()
            klines = ((r.json().get("data") or {}).get("klines")) or []
            for line in klines:
                # f51时间,f52开,f53收,f54高,f55低,f56量(手),f57额(元)
                dt, o, c, h, l, v, amt = line.split(",")
                d = datetime.strptime(dt, "%Y-%m-%d %H:%M")
                if not (start <= d <= end):
                    continue
                out.append({
                    "symbol": sym, "datetime": dt + ":00",
                    "open": float(o), "high": float(h), "low": float(l), "close": float(c),
                    "volume": float(v) * 100, "amount": float(amt),
                })
        except Exception:  # noqa: BLE001 — 单只失败跳过
            continue
        time.sleep(0.1)
    return {"data": out}


# ---------------------------------------------------------------- adj_factor
@app.get("/adj_factor")
def adj_factor(symbols: str = Query(""), start_time: str | None = None,
               end_time: str | None = None):
    """除权因子: 东财分红送配库 (RPT_SHAREBONUS_DET), 精确事件行。
    ex_factor = pre_close / 除权参考价 (pre/post 比值, 与 pipeline 语义一致)
    除权参考价 = (pre_close - 每股派息 + 每股配股价) / (1 + 每股送转)
    """
    start_d = _parse_iso(start_time) or (datetime.now() - timedelta(days=365))
    end_d = _parse_iso(end_time) or datetime.now()
    start, end = start_d.date(), end_d.date()
    out: list[dict] = []
    for sym in [s for s in symbols.split(",") if s]:
        secu = sym  # 000001.SZ 即 SECUCODE 格式
        try:
            # 1) 拉一次不复权日K, 供取除权日前收盘
            kr = _client.get(
                "https://push2his.eastmoney.com/api/qt/stock/kline/get",
                params={
                    "secid": _secid(sym), "klt": 101, "fqt": 0,
                    "fields1": "f1", "fields2": "f51,f53",
                    "beg": "19900101", "end": "20500101", "lmt": 100000,
                },
            )
            kr.raise_for_status()
            kl = ((kr.json().get("data") or {}).get("klines")) or []
            closes = [line.split(",")[0] for line in kl]
            close_map = {line.split(",")[0]: float(line.split(",")[1]) for line in kl}
            dates_sorted = sorted(close_map)
            # 2) 分红送配事件
            r = _client.get(
                "https://datacenter-web.eastmoney.com/api/data/v1/get",
                params={
                    "reportName": "RPT_SHAREBONUS_DET", "columns": "ALL",
                    "filter": f'(SECUCODE="{secu}")',
                    "pageNumber": 1, "pageSize": 50,
                    "sortColumns": "EX_DIVIDEND_DATE", "sortTypes": "-1",
                },
            )
            r.raise_for_status()
            rows = ((r.json().get("result") or {}).get("data")) or []
            for it in rows:
                if it.get("ASSIGN_PROGRESS") != "实施分配":
                    continue
                exd = str(it.get("EX_DIVIDEND_DATE") or "")[:10]
                if not exd:
                    continue
                try:
                    d = date.fromisoformat(exd)
                except ValueError:
                    continue
                if not (start <= d <= end):
                    continue
                div = (_f(it.get("PRETAX_BONUS_RMB"), 0) or 0) / 10.0    # 每10股派 -> 每股
                bonus = (_f(it.get("BONUS_IT_RATIO"), 0) or 0) / 10.0    # 每10股送转 -> 每股
                alloc = (_f(it.get("ALLOCATION_RATIO"), 0) or 0) / 10.0  # 每10股配 -> 每股
                alloc_price = _f(it.get("ALLOCATION_PRICE"), 0) or 0
                # 除权日前最近一个交易日的收盘
                prev_dates = [x for x in dates_sorted if x < exd]
                if not prev_dates:
                    continue
                pre_close = close_map[prev_dates[-1]]
                if pre_close <= 0:
                    continue
                ref = (pre_close - div + alloc_price * alloc) / (1 + bonus)
                if ref > 0:
                    out.append({
                        "symbol": sym, "trade_date": exd,
                        "ex_factor": round(pre_close / ref, 10),
                    })
        except Exception:  # noqa: BLE001
            continue
        time.sleep(0.1)
    return {"data": out}


# ---------------------------------------------------------------- financial
def _f10(sym: str, path: str, extra: dict) -> list[dict]:
    code = _secid(sym)  # 0.000001 -> SZ000001
    _, _, mkt_code = code.partition(".")
    prefix = "SH" if sym.endswith(".SH") else ("BJ" if sym.endswith(".BJ") else "SZ")
    r = _client.get(
        f"https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/{path}",
        params={"code": f"{prefix}{mkt_code}", **extra},
    )
    r.raise_for_status()
    return (r.json().get("data") or []) if isinstance(r.json(), dict) else []


def _num(v):
    f = _f(v)
    return f


_METRICS_MAP = {
    "REPORT_DATE": "period_end", "NOTICE_DATE": "announce_date",
    "EPSJB": "eps", "EPSKCJB": "eps_deducted", "BPS": "bps",
    "MGZBGJ": "capital_reserve_per_share", "MGWFPLR": "undistributed_per_share",
    "MGJYXJJE": "ocf_per_share", "TOTALOPERATEREVE": "total_revenue",
    "TOTALOPERATEREVETZ": "total_revenue_yoy", "PARENTNETPROFIT": "net_profit",
    "PARENTNETPROFITTZ": "net_profit_yoy", "KCFJCXSYJLR": "net_profit_deducted",
    "KCFJCXSYJLRTZ": "net_profit_deducted_yoy", "ROEJQ": "roe",
    "ROEKCJQ": "roe_deducted", "ZZCJLL": "roa", "XSMLL": "gross_margin",
    "XSJLL": "net_margin", "ZCFZL": "debt_ratio", "LD": "current_ratio",
    "SD": "quick_ratio",
}
_INCOME_MAP = {
    "REPORT_DATE": "period_end", "NOTICE_DATE": "announce_date",
    "TOTAL_OPERATE_INCOME": "total_revenue", "OPERATE_INCOME": "operating_revenue",
    "OPERATE_COST": "operating_cost", "OPERATE_TAX_ADD": "taxes",
    "SALE_EXPENSE": "sale_expense", "MANAGE_EXPENSE": "admin_expense",
    "FINANCE_EXPENSE": "finance_expense", "RESEARCH_EXPENSE": "rd_expense",
    "OPERATE_PROFIT": "operating_profit", "NONBUSINESS_INCOME": "nonop_income",
    "NONBUSINESS_EXPENSE": "nonop_expense", "TOTAL_PROFIT": "total_profit",
    "INCOME_TAX": "income_tax", "NETPROFIT": "net_profit",
    "PARENT_NETPROFIT": "net_profit_parent", "DEDUCT_PARENT_NETPROFIT": "net_profit_deducted",
}
_BALANCE_MAP = {
    "REPORT_DATE": "period_end", "NOTICE_DATE": "announce_date",
    "MONETARYFUNDS": "cash", "TRADE_FINASSET_NOTFVTPL": "trading_fin_assets",
    "ACCOUNTS_RECE": "accounts_receivable", "INVENTORY": "inventory",
    "TOTAL_CURRENT_ASSETS": "current_assets", "FIXED_ASSET": "fixed_assets",
    "CIP": "construction_in_progress", "GOODWILL": "goodwill",
    "TOTAL_NONCURRENT_ASSETS": "noncurrent_assets", "TOTAL_ASSETS": "total_assets",
    "SHORT_LOAN": "short_loan", "ACCOUNTS_PAYABLE": "accounts_payable",
    "TOTAL_CURRENT_LIAB": "current_liabilities", "TOTAL_NONCURRENT_LIAB": "noncurrent_liabilities",
    "TOTAL_LIABILITIES": "total_liabilities", "TOTAL_PARENT_EQUITY": "total_equity",
    "UNASSIGN_RPOFIT": "retained_earnings",
}
_CASH_MAP = {
    "REPORT_DATE": "period_end", "NOTICE_DATE": "announce_date",
    "SALES_SERVICES": "sales_received", "NETCASH_OPERATE": "ocf",
    "NETCASH_INVEST": "icf", "NETCASH_FINANCE": "fcf",
    "CCE_ADD": "cash_increase", "END_CCE": "cash_end",
}


def _recent_quarters(n: int) -> list[str]:
    """最近 n 个已结束的报告期(YYYY-MM-DD), 从新到旧。"""
    today = date.today()
    y, m = today.year, today.month
    # 当期可能未披露, 从上个季度末往前推
    ends = []
    q = (m - 1) // 3  # 已结束的季度数
    for _ in range(n + 1):
        mm = q * 3
        if mm == 0:
            y -= 1
            mm = 12
            q = 4
        ends.append(date(y, mm, {3: 31, 6: 30, 9: 30, 12: 31}[mm]).isoformat())
        q -= 1
    return ends[:n]


def _map_fin(rows: list[dict], mapping: dict) -> list[dict]:
    out = []
    for it in rows:
        row = {}
        for src, dst in mapping.items():
            v = it.get(src)
            row[dst] = _num(v) if dst not in ("period_end", "announce_date") else (
                str(v).split(" ")[0] if v else None)
        if row.get("period_end"):
            out.append(row)
    return out


def _share_rows(sym: str) -> list[dict]:
    """拉单只票的股本结构（东财 datacenter RPT_F10_EH_EQUITY），映射为 canonical 列。

    映射契约（与 app/share_capital.load_share_history 对齐）：
      period_end=END_DATE（变更日）、announce_date=NOTICE_DATE、
      float_shares=UNLIMITED_SHARES（无限售流通，缺则退 LISTED_A_SHARES）、
      total_shares=TOTAL_SHARES、restricted_shares=LIMITED_SHARES、change_reason=CHANGE_REASON。
    datacenter 大表 pageSize 硬上限 50；翻页直到 pages 用尽。
    """
    secucode = sym.strip().upper()
    rows: list[dict] = []
    page = 1
    try:
        while True:
            r = _client.get(
                "https://datacenter-web.eastmoney.com/api/data/v1/get",
                params={
                    "reportName": "RPT_F10_EH_EQUITY",
                    "columns": "ALL",
                    "pageSize": 50,
                    "pageNumber": page,
                    "filter": f'(SECUCODE="{secucode}")',
                    "sortColumns": "END_DATE",
                    "sortTypes": "-1",
                },
            )
            r.raise_for_status()
            result = (r.json() or {}).get("result") or {}
            data = result.get("data") or []
            for d in data:
                fs = _num(d.get("UNLIMITED_SHARES"))
                if fs is None:
                    fs = _num(d.get("LISTED_A_SHARES"))
                rows.append({
                    "symbol": sym,
                    "period_end": (d.get("END_DATE") or "")[:10] or None,
                    "announce_date": (d.get("NOTICE_DATE") or "")[:10] or None,
                    "change_reason": d.get("CHANGE_REASON"),
                    "total_shares": _num(d.get("TOTAL_SHARES")),
                    "float_shares": fs,
                    "restricted_shares": _num(d.get("LIMITED_SHARES")),
                })
            pages = int(result.get("pages") or 1)
            if page >= pages or not data:
                break
            page += 1
    except Exception:  # noqa: BLE001
        return rows
    return rows


@app.get("/financial")
def financial(symbols: str = Query(""), table: str = Query("metrics")):
    out: list[dict] = []
    if table == "shares":
        # 【2026-11-02 实现 shares 接口（此前是返回空 list 的桩，financials/shares 恒 0 行）】
        # 数据源: 东财 datacenter 股本结构 RPT_F10_EH_EQUITY（与 F10「股本构成」同源）。
        # 注意 datacenter 大表 pageSize 硬上限 50（>50 会 9701 服务器繁忙）。
        syms = [s for s in symbols.split(",") if s]
        for sym in syms:
            out.extend(_share_rows(sym))
        return {"data": out}
    # 三表接口必须带 dates(报告期), 否则返回非 JSON; dates 支持逗号多期
    q_dates = ",".join(_recent_quarters(8))
    conf = {
        "metrics": ("ZYZBAjaxNew", {"type": "0"}, _METRICS_MAP),
        "income": ("lrbAjaxNew",
                   {"companyType": "4", "reportDateType": "0", "reportType": "1",
                    "dates": q_dates}, _INCOME_MAP),
        "balance_sheet": ("zcfzbAjaxNew",
                          {"companyType": "4", "reportDateType": "0", "reportType": "1",
                           "dates": q_dates},
                          _BALANCE_MAP),
        "cash_flow": ("xjllbAjaxNew",
                      {"companyType": "4", "reportDateType": "0", "reportType": "1",
                       "dates": q_dates},
                      _CASH_MAP),
    }
    if table not in conf:
        return {"data": [], "error": f"unknown table {table}"}
    path, extra, mapping = conf[table]
    syms = [s for s in symbols.split(",") if s]

    def _one(sym: str) -> list[dict]:
        try:
            rows = _f10(sym, path, extra)
            if not rows and table != "metrics":  # 银行等 companyType 不同, 换 3 再试
                rows = _f10(sym, path, {**extra, "companyType": "3"})
            mapped = _map_fin(rows, mapping)
            for r in mapped:
                r["symbol"] = sym  # 契约必填: financial 只要求 symbol
            return mapped
        except Exception:  # noqa: BLE001
            return []

    with ThreadPoolExecutor(max_workers=10) as pool:
        for part in pool.map(_one, syms):
            out.extend(part)
    return {"data": out}
