# -*- coding: utf-8 -*-
"""信号层 · 命令行实现（qs.py 里的 signals 子命令）。

  python qs.py signals                       # 跑最近一个交易日（标的池默认按沪深300），打印候选名单并落库
  python qs.py signals --date 2026-09-30     # 指定交易日
  python qs.py signals --offline             # 强制走离线夹具（断网演练）
  python qs.py signals --action show         # 只看已落库的最近一次名单，不重算
  python qs.py signals --action list         # 看最近的几次运行

约定与项目其它子命令一致：返回退出码（0 正常 / 2 日期或用法不对），不自己 sys.exit()。
"""

from __future__ import annotations

import json
import os
import sys
from argparse import Namespace
from typing import Dict, List

# 本模块是被 qs.py 通过 importlib 拉起来的，那一刻「信号层目录」还不在搜索路径里，
# 所以先把同目录挂进去，后面才能 import 同层的 signal_env / signal_pipeline。
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import signal_env
import quote_source as qs
import signal_pipeline as sp
import signal_store as store

LINE = "-" * 78

TYPE_TEXT = {
    sp.SIGNAL_LONG: "候选",
    sp.SIGNAL_WATCH: "观察",
    sp.SIGNAL_EXCLUDED: "剔除",
}


def _pad(text: str, width: int) -> str:
    """按显示宽度补空格：汉字占两格，直接 %-10s 会对不齐。"""
    shown = sum(2 if ord(ch) > 0x2E80 else 1 for ch in str(text))
    return str(text) + " " * max(0, width - shown)


def _clip(text: str, width: int) -> str:
    text = str(text or "")
    out, shown = "", 0
    for ch in text:
        w = 2 if ord(ch) > 0x2E80 else 1
        if shown + w > width:
            return out + "…"
        out += ch
        shown += w
    return out


def _num(value, spec="%.2f"):
    return "-" if value is None else spec % float(value)


def _header(result: sp.SignalRunResult) -> None:
    kind = qs.kind_text(qs.source_kind(result.data_source))
    print("量化系统 · 信号层 %s" % signal_env.SIGNAL_VERSION)
    print(LINE)
    print("交易日     : %s" % result.trade_date)
    print("行情来源   : %s（%s）" % (result.data_source, kind))
    if result.data_source == qs.SOURCE_CACHE and result.origin:
        print("原始来源   : %s（%s）"
              % (result.origin, qs.kind_text(qs.source_kind(result.origin))))
    if getattr(result, "universe_source", ""):
        print("标的池来源 : %s" % result.universe_source)
    if getattr(result, "source_order", ""):
        print("源优先级   : %s" % result.source_order)
    if getattr(result, "regime", ""):
        print("市场状态   : %s（因子方向：%s）"
              % (result.regime, getattr(result, "direction_summary", "") or "-"))
    print("数据版本   : %s%s" % (result.data_version_tag,
                                "（对应数据层快照 %s）" % result.data_snapshot_id
                                if result.data_snapshot_id else "（当日没有数据层快照）"))
    print("名单指纹   : %s" % result.fingerprint)
    print("运行编号   : %s%s" % (result.run_id, "（复用已有记录，未重复落库）" if result.reused else ""))
    print("标的池     : %d 只" % result.universe_size)
    if result.source_note:
        print("备注       : %s" % result.source_note)
    print(LINE)


def _print_rows(rows: List[Dict], limit=None) -> None:
    show = rows if not limit else rows[: int(limit)]
    print("%s %s %s %s %s %s %s %s" % ("排名", _pad("代码", 8), _pad("名称", 18),
                                       _pad("收盘", 9), _pad("综合分", 8),
                                       _pad("可成交", 8), _pad("类型", 6), "入选理由"))
    for row in show:
        print("%s %s %s %s %s %s %s %s" % (
            _pad(str(row.get("rank") or "-"), 4), _pad(row["code"], 8),
            _pad(_clip(row.get("name") or "", 16), 18), _pad(_num(row.get("close")), 9),
            _pad(_num(row.get("score"), "%.3f"), 8),
            _pad("是" if row.get("tradable") else "否", 8),
            _pad(TYPE_TEXT.get(row["signal_type"], row["signal_type"]), 6),
            _clip(row.get("reason") or "", 78)))


def _summarize(rows: List[Dict]) -> None:
    buckets: Dict[str, int] = {}
    for row in rows:
        if row["signal_type"] == sp.SIGNAL_LONG:
            continue
        key = row.get("untradable_code") or TYPE_TEXT.get(row["signal_type"], row["signal_type"])
        buckets[key] = buckets.get(key, 0) + 1
    total_cand = sum(1 for r in rows if r["signal_type"] == sp.SIGNAL_LONG)
    print(LINE)
    print("候选 %d 只；其余 %d 只：%s" % (
        total_cand, len(rows) - total_cand,
        "、".join("%s %d 只" % (k, v) for k, v in sorted(buckets.items())) or "无"))


def _result_payload(result: sp.SignalRunResult) -> dict:
    return {
        "run_id": result.run_id, "trade_date": result.trade_date, "reused": result.reused,
        "data_source": result.data_source, "is_realtime": result.is_realtime,
        "data_snapshot_id": result.data_snapshot_id, "data_version_tag": result.data_version_tag,
        "fingerprint": result.fingerprint, "config_fingerprint": result.config_fingerprint,
        "universe_size": result.universe_size,
        "regime": getattr(result, "regime", ""),
        "direction_summary": getattr(result, "direction_summary", ""),
        "candidates": [r for r in result.rows if r["signal_type"] == sp.SIGNAL_LONG],
        "rows": result.rows,
    }


def cmd_signals(args: Namespace) -> int:
    action = str(getattr(args, "action", None) or "run").strip().lower()
    trade_date = getattr(args, "date", None)
    limit = getattr(args, "limit", None)
    want_json = bool(getattr(args, "json", False))
    try:
        if action in ("run", "r", ""):
            offline = bool(getattr(args, "offline", False))
            pool_arg = getattr(args, "pool", None)
            cfg = signal_env.load_cfg()
            if pool_arg:
                mode = "custom"                 # 临时指定了代码，就不再按指数池覆盖
            else:
                mode = signal_env.cget(cfg, "信号.标的池来源", None) or \
                    ("custom" if offline else "hs300")
            result = sp.run_signals(
                trade_date, pool=pool_arg, offline=offline,
                refresh=bool(getattr(args, "refresh", False)), universe=mode,
                backfill=bool(getattr(args, "backfill", False)),
                snapshot_version=getattr(args, "snapshot_version", None))
            if want_json:
                print(json.dumps(_result_payload(result), ensure_ascii=False, indent=2))
                return 0
            _header(result)
            print("候选名单（%d 只）" % len(result.candidates()))
            _print_rows([r for r in result.rows if r["signal_type"] == sp.SIGNAL_LONG], limit)
            _summarize(result.rows)
            print("名单已落库：data/quant_data.db 的 signal_run / signal_row 两张表")
            return 0

        if action in ("show", "s"):
            cfg = signal_env.load_cfg()
            conn = store.connect(signal_env.resolve_db(cfg))
            try:
                store.init_schema(conn)          # 库还没建过表时，show/list 不该崩
                run = store.latest_run(conn, trade_date)
                if run is None:
                    print("还没有落过库的信号运行记录。先跑一次：python qs.py signals")
                    return 2
                rows = [dict(r) for r in store.run_rows(conn, run["run_id"], limit)]
                kind = "真实行情源" if run["is_realtime"] else "非实时（缓存或离线夹具）"
                print("量化系统 · 信号层 %s（已落库记录）" % run["signal_version"])
                print(LINE)
                print("交易日     : %s" % run["trade_date"])
                print("行情来源   : %s（%s）" % (run["data_source"], kind))
                print("数据版本   : %s" % run["data_version_tag"])
                print("名单指纹   : %s" % run["fingerprint"])
                print("运行编号   : %s" % run["run_id"])
                print(LINE)
                _print_rows(rows, limit)
                _summarize(rows)
                return 0
            finally:
                conn.close()

        if action in ("list", "l"):
            cfg = signal_env.load_cfg()
            conn = store.connect(signal_env.resolve_db(cfg))
            try:
                store.init_schema(conn)
                runs = store.recent_runs(conn, int(limit or 10))
                if not runs:
                    print("还没有落过库的信号运行记录。")
                    return 2
                print("%s %s %s %s %s" % (_pad("交易日", 12), _pad("运行编号", 22),
                                          _pad("来源", 24), _pad("数据版本", 22), "行数"))
                for run in runs:
                    print("%s %s %s %s %s" % (
                        _pad(run["trade_date"], 12), _pad(run["run_id"], 22),
                        _pad(run["data_source"], 24), _pad(run["data_version_tag"], 22),
                        run["row_count"]))
                return 0
            finally:
                conn.close()

        print("signals 只支持 --action run / show / list，收到的是：%s" % action)
        return 2
    except (sp.NotTradeDateError, sp.SignalError, qs.QuoteNotReady) as exc:
        print("[信号层] %s" % exc)
        return 2
