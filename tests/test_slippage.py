# -*- coding: utf-8 -*-
"""成本模块：滑点模型（2026-10-26 巡检 #23）。

测的都是"能被证伪"的性质，不是"跑一遍没报错"：
  · 买入往上偏、卖出往下偏（方向错了，回测收益就是反向偏差）
  · 单边口径下卖出不吃滑点（sides=buy）
  · 零滑点如实返回 0，并且自己说"未标定"（不能只显示 0 让人以为成本已计入）
  · 坏模型必须抛 SlippageError，**不许静默当 0** —— 静默兜底等于"用零滑点跑出一份看起来正常的结论"
  · 「不许硬造系数」：bps≠0 必须同时拿出 calibrated=True 与 n_samples≥300
"""
import pytest

from quant.core.slippage import (
    MIN_CALIB_SAMPLES, SlippageError, apply_price, describe, effective_bps, is_zero,
    parse, validate,
)


def model(bps=10.0, sides="both", n_samples=None):
    """构造一个**自洽**的模型：有滑点就必须带标定证据，否则 validate 会拒。"""
    if bps == 0:
        return {"bps": 0.0, "mode": "prop", "sides": sides,
                "calibrated": False, "n_samples": 0}
    return {"bps": float(bps), "mode": "prop", "sides": sides, "calibrated": True,
            "n_samples": MIN_CALIB_SAMPLES if n_samples is None else n_samples}


def test_买入向上偏_卖出向下偏():
    m = model(10.0)                      # 10bp = 0.1%
    assert apply_price(10.0, "buy", m) == pytest.approx(10.01)
    assert apply_price(10.0, "sell", m) == pytest.approx(9.99)


def test_单边口径卖出不扣滑点():
    m = model(10.0, sides="buy")
    assert effective_bps(m, "buy") == 10.0
    assert effective_bps(m, "sell") == 0.0
    assert apply_price(10.0, "sell", m) == pytest.approx(10.0)


def test_零滑点原价进出_且自己说未标定():
    m = model(0.0)
    assert apply_price(10.0, "buy", m) == pytest.approx(10.0)
    assert apply_price(10.0, "sell", m) == pytest.approx(10.0)
    assert is_zero(m)
    assert "未标定" in describe(m)       # 零滑点不许假装是"已计入的成本"


def test_价格非正时原样返回():
    m = model(50.0)
    assert apply_price(0.0, "buy", m) == 0.0
    assert apply_price(-1.0, "buy", m) == -1.0


def test_坏模型必须抛错_不许静默当零滑点():
    with pytest.raises(SlippageError):                       # bps 为负
        validate({"bps": -1, "mode": "prop", "sides": "both",
                  "calibrated": False, "n_samples": 0})
    with pytest.raises(SlippageError):                       # 未实现的 mode
        validate({"bps": 0, "mode": "tier", "sides": "both",
                  "calibrated": False, "n_samples": 0})
    with pytest.raises(SlippageError):                       # 不认识的字段
        parse({"bps": 10, "mode": "prop", "sides": "both", "随手加的字段": 1})


def test_非法方向抛错():
    with pytest.raises(SlippageError):
        effective_bps(model(10.0), "hold")


def test_有滑点却没有标定证据_一律拒绝():
    """这是本模块的核心红线：没标定过的系数不许上，样本不够也不许上。"""
    with pytest.raises(SlippageError):                       # bps≠0 但没标定
        validate({"bps": 5.0, "mode": "prop", "sides": "both",
                  "calibrated": False, "n_samples": 0})
    with pytest.raises(SlippageError):                       # bps≠0 但样本不够
        validate({"bps": 5.0, "mode": "prop", "sides": "both",
                  "calibrated": True, "n_samples": MIN_CALIB_SAMPLES - 1})
    assert validate(model(5.0))["n_samples"] == MIN_CALIB_SAMPLES   # 刚好够 → 过


def test_零滑点不许挂标定标签():
    with pytest.raises(SlippageError):                       # 自相矛盾
        validate({"bps": 0.0, "mode": "prop", "sides": "both",
                  "calibrated": True, "n_samples": 0.0})


def test_配置默认值可复现():
    assert is_zero(parse(None))          # None → 默认模型（零滑点，未标定）
    assert is_zero(parse(""))
    assert validate(None)["bps"] == 0.0
    assert validate(None)["calibrated"] is False
