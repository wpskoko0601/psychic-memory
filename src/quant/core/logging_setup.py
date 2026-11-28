# -*- coding: utf-8 -*-
"""日志初始化模块（中文注释）。

为什么要日志
------------
交易系统最怕的是「出过事但没人知道」。日志就是系统留下的行车记录仪：
开盘前跑了什么、数据有没有拉到、哪一步降级了、下单清单是什么，都写在里面。
出问题时不用猜，翻日志即可。

怎么用
------
    from quant.core.logging_setup import setup_logging
    log = setup_logging(level="INFO")
    log.info("数据层开始拉取交易日历")

输出位置
--------
1. 控制台：运行 qs.py 时当场就能看到；
2. 文件：默认写到项目根目录下的 logs/quant.log，按大小自动截断轮转，
   不会无限长大把磁盘塞满。
"""

from __future__ import annotations

import logging
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Optional

from quant.core.config import PROJECT_ROOT

LOGGER_NAME = "quant"

# 日志格式：时间 | 级别 | 来源 | 正文
LOG_FORMAT = "%(asctime)s | %(levelname)-7s | %(name)s | %(message)s"
DATE_FORMAT = "%Y-%m-%d %H:%M:%S"

# 单个日志文件最大 5MB，最多保留 5 个备份文件。
MAX_BYTES = 5 * 1024 * 1024
BACKUP_COUNT = 5


def _harden_console_encoding() -> None:
    """保护输出编码：遇到控制台打不出的字符时用 ? 代替，而不是直接报错崩掉。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass


def setup_logging(
    level: str = "INFO",
    log_dir: Optional[Path | str] = None,
    filename: str = "quant.log",
    to_file: bool = True,
) -> logging.Logger:
    """初始化并返回全局日志器。

    level   ：DEBUG / INFO / WARNING / ERROR，配置里默认 INFO。
    log_dir ：日志目录，默认项目根目录下的 logs。
    filename：日志文件名，默认 quant.log。
    to_file ：设为 False 就只往屏幕打，不落文件（例如临时调试）。
    """
    _harden_console_encoding()

    logger = logging.getLogger(LOGGER_NAME)
    logger.setLevel(getattr(logging, str(level).upper(), logging.INFO))
    # 重复调用本函数时不要叠加 handler，否则同一句话会被打印好几遍。
    logger.handlers.clear()
    logger.propagate = False

    formatter = logging.Formatter(LOG_FORMAT, datefmt=DATE_FORMAT)

    console = logging.StreamHandler(stream=sys.stdout)
    console.setFormatter(formatter)
    logger.addHandler(console)

    if to_file:
        directory = Path(log_dir) if log_dir else (PROJECT_ROOT / "logs")
        try:
            directory.mkdir(parents=True, exist_ok=True)
            file_handler = RotatingFileHandler(
                directory / filename,
                maxBytes=MAX_BYTES,
                backupCount=BACKUP_COUNT,
                encoding="utf-8",
            )
            file_handler.setFormatter(formatter)
            logger.addHandler(file_handler)
        except OSError as exc:
            # 写不了日志文件不该让整个程序挂掉，但要让人看见这件事。
            logger.warning("日志文件无法写入（%s），本次只输出到屏幕：%s", directory, exc)

    return logger


def get_logger() -> logging.Logger:
    """取全局日志器（不重复初始化）。"""
    return logging.getLogger(LOGGER_NAME)
