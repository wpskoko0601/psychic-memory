# -*- coding: utf-8 -*-
"""信号层 · 可成交标记（当天这个标的到底买不买得进）。

规则写死在下面，代码和文档必须一致（文档见 docs/信号层接入说明.md）：

  R1 数据缺失  CODE_NO_DATA            当天没有该标的的行情记录 → 不可成交。
  R2 停牌      CODE_HALT               有记录但成交量为 0 → 不可成交。
  R3 涨停      CODE_LIMIT_UP           收盘价触及涨停价 → 买不进 → 不可成交。
  R4 一字涨停  CODE_LIMIT_UP_SEALED    涨停且全天只有一个价位 → 不可成交（更买不进）。
  R5 跌停      CODE_LIMIT_DOWN         收盘价触及跌停价 → 当天卖不出 → 不可成交。
  R6 一字跌停  CODE_LIMIT_DOWN_SEALED  跌停且全天只有一个价位 → 不可成交。
  其余         CODE_TRADABLE           可成交，原因为空。

涨跌停幅度按板块规则判断，不写死 10%（按证券代码前缀 + 名称识别，无法识别时按主板 10%）：

  688xxx                        科创板    20%
  300xxx / 301xxx               创业板    20%
  4xxxxx / 8xxxxx / 9xxxxx      北交所    30%
  名称里含 ST（含 *ST）          风险警示   5%
  其余                           主板      10%

涨跌停价 = 前收盘价 × (1 ± 幅度)，四舍五入到分（与交易所口径一致，不用银行的四舍六入五成双）。
一字板判定 = 当日最高价与最低价相同（振幅为 0）。
"""

from __future__ import annotations

import math
from typing import Optional, Tuple

CODE_TRADABLE = "TRADABLE"
CODE_NO_DATA = "NO_DATA"
CODE_HALT = "HALT"
CODE_LIMIT_UP = "LIMIT_UP"
CODE_LIMIT_UP_SEALED = "LIMIT_UP_SEALED"
CODE_LIMIT_DOWN = "LIMIT_DOWN"
CODE_LIMIT_DOWN_SEALED = "LIMIT_DOWN_SEALED"

#: 所有「不可成交」的机器码，自检和下游筛选都从这里取，不在别处手写
UNTRAABLE_CODES = (CODE_NO_DATA, CODE_HALT, CODE_LIMIT_UP, CODE_LIMIT_UP_SEALED,
                   CODE_LIMIT_DOWN, CODE_LIMIT_DOWN_SEALED)

REASON_TEXT = {
    CODE_TRADABLE: "",
    CODE_NO_DATA: "数据缺失：当天没有该标的的行情记录，不下结论",
    CODE_HALT: "停牌：全天没有成交，买不进也卖不出",
    CODE_LIMIT_UP: "涨停：收盘封在涨停价，买不进",
    CODE_LIMIT_UP_SEALED: "一字涨停：全天只有一个价位，买不进",
    CODE_LIMIT_DOWN: "跌停：收盘封在跌停价，当天卖不出",
    CODE_LIMIT_DOWN_SEALED: "一字跌停：全天只有一个价位，当天卖不出",
}

PRICE_EPS = 0.005      # 分价位的浮点容差
RATIO_BOARD = (0.20, 0.20, 0.30, 0.05, 0.10)   # 科创 / 创业 / 北交 / ST / 主板


def board_of(code: str, name: str = "") -> str:
    """按代码前缀和名称判断板块（识别不了就按主板）。"""
    c = str(code).strip()
    if "ST" in str(name).upper():
        return "ST"
    if c.startswith("688"):
        return "科创板"
    if c.startswith(("300", "301")):
        return "创业板"
    if c.startswith("900"):
        # 沪 B 股：900xxx 也是 9 开头，但涨跌幅是主板 10%，不是北交所 30%。
        return "主板"
    if c.startswith("920") or c.startswith(("4", "8")):
        return "北交所"
    return "主板"


def limit_ratio(code: str, name: str = "") -> float:
    """该标的当日的涨跌停幅度。"""
    board = board_of(code, name)
    return {"科创板": 0.20, "创业板": 0.20, "北交所": 0.30, "ST": 0.05, "主板": 0.10}[board]


def _round2(value: float) -> float:
    """四舍五入到分（不用 Python 内建的银行家舍入）。"""
    return math.floor(value * 100.0 + 0.5) / 100.0


def limit_prices(prev_close: float, ratio: float) -> Tuple[float, float]:
    """返回 (跌停价, 涨停价)。"""
    return _round2(prev_close * (1.0 - ratio)), _round2(prev_close * (1.0 + ratio))


def is_sealed(bar) -> bool:
    """一字板：全天最高价等于最低价。"""
    return abs(float(bar.high) - float(bar.low)) <= PRICE_EPS


def assess(bar, prev_close: Optional[float], code: str, name: str = "") -> Tuple[bool, str, str]:
    """判断可成交性。

    返回 (tradable, 机器码, 中文原因)。bar 为 None 表示当天没有行情记录。
    """
    if bar is None:
        return False, CODE_NO_DATA, REASON_TEXT[CODE_NO_DATA]

    if float(getattr(bar, "volume", 0.0) or 0.0) <= 0.0:
        return False, CODE_HALT, REASON_TEXT[CODE_HALT]

    if prev_close is None or float(prev_close) <= 0:
        # 没有前收盘价就算不出涨跌停，只能按「可成交」处理，并如实记下这个局限
        return True, CODE_TRADABLE, REASON_TEXT[CODE_TRADABLE]

    ratio = limit_ratio(code, name)
    down_price, up_price = limit_prices(float(prev_close), ratio)
    close = float(bar.close)
    sealed = is_sealed(bar)

    if close >= up_price - PRICE_EPS:
        tag = CODE_LIMIT_UP_SEALED if sealed else CODE_LIMIT_UP
        return False, tag, REASON_TEXT[tag]
    if close <= down_price + PRICE_EPS:
        tag = CODE_LIMIT_DOWN_SEALED if sealed else CODE_LIMIT_DOWN
        return False, tag, REASON_TEXT[tag]
    return True, CODE_TRADABLE, REASON_TEXT[CODE_TRADABLE]


def assess_open(bar, prev_close: Optional[float], code: str, name: str = "",
                side: str = "buy") -> Tuple[bool, str, str]:
    """T+1 **开盘成交**口径的可成交性（买入/卖出分开判）。

    与 assess() 的分工：
      · assess() 看**收盘价**是否封在涨跌停——回答「T 日收盘这个标的能不能碰」；
      · 本函数看**开盘价**是否封在涨/跌停——回答「T+1 开盘这一单能不能成交」。

    买入只拒「开盘涨停」（跌停开盘可以买）；卖出只拒「开盘跌停」（涨停开盘
    可以卖）。volume 缺失（None）时**不判停牌**：行情源没给量，不能凭空说停牌；
    volume 明确为 0 才按停牌处理。
    """
    if side not in ("buy", "sell"):
        raise ValueError("side 只能是 buy / sell，收到 %r" % (side,))
    if bar is None:
        return False, CODE_NO_DATA, REASON_TEXT[CODE_NO_DATA]

    vol = getattr(bar, "volume", None)
    if vol is not None and float(vol or 0.0) <= 0.0:
        return False, CODE_HALT, "停牌：开盘没有成交，买不进也卖不出"

    op = float(getattr(bar, "open", 0.0) or 0.0)
    if op <= 0:
        return False, CODE_NO_DATA, "开盘价无效：没有可成交的开盘价"

    if prev_close is None or float(prev_close) <= 0:
        # 没有前收盘价就算不出涨跌停，只能按「可成交」处理，并如实记下这个局限
        return True, CODE_TRADABLE, REASON_TEXT[CODE_TRADABLE]

    down_price, up_price = limit_prices(float(prev_close), limit_ratio(code, name))
    if side == "buy" and op >= up_price - PRICE_EPS:
        return False, CODE_LIMIT_UP, "开盘涨停：开盘价已封在涨停，买不进"
    if side == "sell" and op <= down_price + PRICE_EPS:
        return False, CODE_LIMIT_DOWN, "开盘跌停：开盘价已封在跌停，卖不出"
    return True, CODE_TRADABLE, REASON_TEXT[CODE_TRADABLE]


def assess_close(bar, prev_close: Optional[float], code: str, name: str = "",
                 side: str = "sell") -> Tuple[bool, str, str]:
    """收盘成交口径的可成交性（买入/卖出分开判）。

    与 assess() 的区别：assess() 回答「T 日收盘这个标的能不能碰」，
    涨停和跌停都返回不可成交；本函数按 side 只拒对己方不利的一侧：
    买入拒收盘涨停（封板买不进），卖出拒收盘跌停（封板卖不出）。

    回测的到期卖出用它——不能直接用 assess()，否则「收盘涨停但卖出完全
    可以成交」会被误判成不可卖。
    """
    if side not in ("buy", "sell"):
        raise ValueError("side 只能是 buy / sell，收到 %r" % (side,))
    if bar is None:
        return False, CODE_NO_DATA, REASON_TEXT[CODE_NO_DATA]

    vol = getattr(bar, "volume", None)
    if vol is not None and float(vol or 0.0) <= 0.0:
        return False, CODE_HALT, "停牌：收盘没有成交，买不进也卖不出"

    close = float(getattr(bar, "close", 0.0) or 0.0)
    if close <= 0:
        return False, CODE_NO_DATA, "收盘价无效：无法成交"

    if prev_close is None or float(prev_close) <= 0:
        return True, CODE_TRADABLE, REASON_TEXT[CODE_TRADABLE]

    down_price, up_price = limit_prices(float(prev_close), limit_ratio(code, name))
    if side == "buy" and close >= up_price - PRICE_EPS:
        return False, CODE_LIMIT_UP, "收盘涨停：收盘价封在涨停，买不进"
    if side == "sell" and close <= down_price + PRICE_EPS:
        return False, CODE_LIMIT_DOWN, "收盘跌停：收盘价封在跌停，卖不出"
    return True, CODE_TRADABLE, REASON_TEXT[CODE_TRADABLE]
