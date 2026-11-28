#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
量化系统 · 数据层每日更新（交易日历 + 每日数据快照）
===========================================================
用途：替代 run_daily_data_layer.bat，可跨平台运行（Linux/macOS/Windows）。
      可放入 systemd timer、cron、Windows 任务计划程序，每个交易日收盘后自动跑一次。
说明：本脚本只做数据层该做的事；选股/出名单仍由上游流程负责，
      名单产出后调用 daily_snapshot.py link 登记它用的是哪一版数据。
"""

from __future__ import annotations

import argparse
import datetime as dt
import logging
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]  # .../量化系统
SRC_QUANT_DATA = ROOT / "src" / "quant" / "data"
DB_PATH = ROOT / "data" / "quant_data.db"
CACHE_DIR = ROOT / "data" / "cache"
LOG_DIR = ROOT / "logs"
PATTERNS = "_*.json"
KEY_PREFIX = "cache"

PYTHON_EXE = sys.executable  # 当前解释器，跨平台自动适配


def setup_logging() -> Path:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    today = dt.date.today().strftime("%Y%m%d")
    log_file = LOG_DIR / f"data_layer_{today}.log"

    logging.basicConfig(
        level=logging.INFO,
        format="[%(asctime)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        handlers=[
            logging.FileHandler(log_file, encoding="utf-8"),
            logging.StreamHandler(sys.stdout),
        ],
    )
    return log_file


def run_cmd(args: list[str], desc: str) -> int:
    logging.info("[%s] %s", desc, " ".join(args))
    proc = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.stdout:
        for line in proc.stdout.strip().splitlines():
            logging.info(line)
    if proc.stderr:
        for line in proc.stderr.strip().splitlines():
            logging.warning(line)
    if proc.returncode != 0:
        logging.error("%s 失败，退出码 %d", desc, proc.returncode)
    return proc.returncode


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="量化系统数据层每日更新")
    parser.add_argument("--db", default=str(DB_PATH), help="SQLite 数据库路径")
    parser.add_argument("--cache", default=str(CACHE_DIR), help="缓存目录")
    parser.add_argument("--patterns", default=PATTERNS, help="缓存文件匹配模式")
    parser.add_argument("--key-prefix", default=KEY_PREFIX, help="缓存键前缀")
    parser.add_argument("--year-span", type=int, default=1, help="日历同步/补洞的年跨度（默认 1）")
    parser.add_argument("--skip-calendar", action="store_true", help="跳过日历同步与补洞（仅打快照）")
    parser.add_argument("--skip-snapshot", action="store_true", help="跳过快照生成（仅跑日历）")
    parser.add_argument("--no-dedupe", action="store_true", help="关闭快照去重（默认开启）")
    args = parser.parse_args(argv)

    log_file = setup_logging()
    logging.info("============================================================")
    logging.info("数据层每日更新开始")

    rc = 0

    # ① 同步交易日历
    if not args.skip_calendar:
        rc = run_cmd(
            [
                PYTHON_EXE,
                str(SRC_QUANT_DATA / "trade_calendar.py"),
                "--db", args.db,
                "sync",
                "--year-span", str(args.year_span),
            ],
            "1/4 同步交易日历",
        )
        if rc != 0:
            logging.error("日历同步失败，终止")
            return rc

        # ② 补洞
        rc = run_cmd(
            [
                PYTHON_EXE,
                str(SRC_QUANT_DATA / "trade_calendar.py"),
                "--db", args.db,
                "fill",
                "--year-span", str(args.year_span),
            ],
            "2/4 补洞",
        )
        if rc != 0:
            logging.error("补洞失败，终止")
            return rc

    # ③ 打当日快照
    if not args.skip_snapshot:
        cmd = [
            PYTHON_EXE,
            str(SRC_QUANT_DATA / "daily_snapshot.py"),
            "--db", args.db,
            "daily",
            "--source-dir", args.cache,
            "--patterns", args.patterns,
            "--key-prefix", args.key_prefix,
        ]
        if args.no_dedupe:
            cmd.append("--no-dedupe")
        rc = run_cmd(cmd, "3/4 生成当日数据快照")
        if rc != 0:
            logging.error("快照生成失败，终止")
            return rc

    # ④ 日历自洽性检查
    if not args.skip_calendar:
        rc = run_cmd(
            [
                PYTHON_EXE,
                str(SRC_QUANT_DATA / "trade_calendar.py"),
                "--db", args.db,
                "doctor",
            ],
            "4/4 日历自洽性检查",
        )
        if rc != 0:
            logging.error("自洽性检查失败")
            return rc

    logging.info("数据层每日更新结束")
    return 0


if __name__ == "__main__":
    sys.exit(main())