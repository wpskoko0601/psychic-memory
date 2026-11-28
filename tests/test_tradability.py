# -*- coding: utf-8 -*-
"""撮合模块：可成交性 / 涨跌停 / 一字板（2026-10-26 巡检 #23）。

这个模块决定「回测里这一笔到底能不能成交」。它错了，回测会凭空多出
一堆买在涨停板上的成交 —— 收益率很好看，实际一分钱也拿不到。
所以每条规则都对着一个真实盘面情形测。
"""
import pytest

from quant.signals import tradability as T


class Bar:
    """最小行情条（只要 assess 用到的四个字段）。"""

    def __init__(self, close, high=None, low=None, volume=1e6):
        self.close = float(close)
        self.high = float(close if high is None else high)
        self.low = float(close if low is None else low)
        self.volume = float(volume)


def test_板块与涨跌停幅度():
    assert T.board_of("600000") == "主板"
    assert T.board_of("000001") == "主板"
    assert T.board_of("300750") == "创业板"
    assert T.board_of("688981") == "科创板"
    assert T.board_of("830799") == "北交所"
    assert T.board_of("600000", "*ST某某") == "ST"

    assert T.limit_ratio("600000") == pytest.approx(0.10)
    assert T.limit_ratio("300750") == pytest.approx(0.20)
    assert T.limit_ratio("831010") == pytest.approx(0.30)
    assert T.limit_ratio("600000", "ST某某") == pytest.approx(0.05)


def test_涨跌停价四舍五入到分():
    down, up = T.limit_prices(10.0, 0.10)
    assert (down, up) == (9.0, 11.0)
    # 10.05 × 1.1 = 11.055 → 11.06（四舍五入，不是银行家舍入的 11.06/11.05 摇摆）
    down, up = T.limit_prices(10.05, 0.10)
    assert up == pytest.approx(11.06)
    assert down == pytest.approx(9.05)


def test_没有行情记录_不可成交():
    ok, code, why = T.assess(None, 10.0, "600000")
    assert ok is False and code == T.CODE_NO_DATA and why


def test_停牌_成交量为零_不可成交():
    ok, code, _ = T.assess(Bar(10.0, volume=0), 10.0, "600000")
    assert ok is False and code == T.CODE_HALT


def test_涨停封死_不可成交():
    # 前收 10 → 涨停 11；收盘 11 且一字（高低都是 11）
    ok, code, _ = T.assess(Bar(11.0), 10.0, "600000")
    assert ok is False and code == T.CODE_LIMIT_UP_SEALED


def test_摸到涨停但没封死_仍不可成交():
    # 收盘正好涨停价，但当天有振幅（不是一字）→ 记"涨停"，不是"涨停封死"
    ok, code, _ = T.assess(Bar(11.0, high=11.0, low=10.5), 10.0, "600000")
    assert ok is False and code == T.CODE_LIMIT_UP


def test_跌停封死_不可成交():
    ok, code, _ = T.assess(Bar(9.0), 10.0, "600000")
    assert ok is False and code == T.CODE_LIMIT_DOWN_SEALED


def test_正常波动_可成交():
    ok, code, _ = T.assess(Bar(10.3, high=10.4, low=10.1), 10.0, "600000")
    assert ok is True and code == T.CODE_TRADABLE


def test_没有前收盘只能当可成交_并暴露局限():
    # 算不出涨跌停就不许瞎判：按可成交处理，这是已知局限（不是静默通过）
    ok, code, _ = T.assess(Bar(10.0), None, "600000")
    assert ok is True and code == T.CODE_TRADABLE
    ok, code, _ = T.assess(Bar(10.0), 0.0, "600000")
    assert ok is True and code == T.CODE_TRADABLE


def test_创业板20个点才涨停():
    # 前收 10，创业板涨停 12；收盘 11 只是 +10%，不该判涨停
    ok, code, _ = T.assess(Bar(11.0, high=11.2, low=10.8), 10.0, "300750")
    assert ok is True and code == T.CODE_TRADABLE
