# -*- coding: utf-8 -*-
"""指标模块：Rank IC / ICIR / 分位价差（2026-10-26 巡检 #23）。

这三个数是所有「因子有没有用」结论的地基。它们错了，因子排序会整体反向，
而报告照样"有数"。所以测的是**定义**，不是"跑出来一个数"：
  · 名次并列取平均名次（决定了 Spearman 对不对）
  · 单调关系 → IC 接近 ±1；打乱 → 接近 0
  · 样本 < 3 或全同值 → None（不进 IC 序列），不许返回 0 冒充"没有关系"
"""
import pytest

from quant.signals import ic_metrics as M


def test_并列取平均名次():
    assert M.average_ranks([10, 20, 20, 30]) == [1.0, 2.5, 2.5, 4.0]
    assert M.average_ranks([5]) == [1.0]
    assert M.average_ranks([3, 3, 3]) == [2.0, 2.0, 2.0]


def test_完全单调_IC接近正一():
    factor = {"a": 1.0, "b": 2.0, "c": 3.0, "d": 4.0, "e": 5.0}
    fwd = {"a": 10.0, "b": 20.0, "c": 30.0, "d": 40.0, "e": 50.0}
    assert M.rank_ic(factor, fwd) == pytest.approx(1.0)


def test_完全反向_IC接近负一():
    factor = {"a": 1.0, "b": 2.0, "c": 3.0, "d": 4.0, "e": 5.0}
    fwd = {"a": 50.0, "b": 40.0, "c": 30.0, "d": 20.0, "e": 10.0}
    assert M.rank_ic(factor, fwd) == pytest.approx(-1.0)


def test_样本不足三只_返回None而不是0():
    # 返回 0 会被当成"算了、没相关性"混进 IC 序列，拉低均值；None 才是"这天不算"
    assert M.rank_ic({"a": 1.0, "b": 2.0}, {"a": 10.0, "b": 20.0}) is None


def test_因子全同值_返回None():
    factor = {"a": 1.0, "b": 1.0, "c": 1.0, "d": 1.0}
    fwd = {"a": 10.0, "b": 20.0, "c": 30.0, "d": 40.0}
    assert M.rank_ic(factor, fwd) is None


def test_只算两表都有的代码():
    factor = {"a": 1.0, "b": 2.0, "c": 3.0, "x": 9.0}
    fwd = {"a": 10.0, "b": 20.0, "c": 30.0, "y": 99.0}
    assert M.rank_ic(factor, fwd) == pytest.approx(1.0)   # x/y 不参与，不影响结论


def test_ICIR_均值比标准差():
    st = M.icir_stats([0.10, 0.10, 0.10, 0.10, 0.10])
    assert st["n"] == 5
    assert st["ic_mean"] == pytest.approx(0.10)
    assert st["ic_std"] == pytest.approx(0.0)
    # 标准差为 0 时不许给出 inf/NaN —— 那是"没有波动"，不是"极其稳定"
    assert st["icir"] is None


def test_ICIR_忽略None_按有效天数算():
    st = M.icir_stats([0.10, None, 0.12, None, 0.14, 0.16, 0.18])
    assert st["n"] == 5
    assert st["ic_mean"] == pytest.approx(0.14)


def test_ICIR_少于5天_一律None而不是0():
    # 天数不够就不给统计量。返回 0 会被读成"算了、没相关性"，实际是"还没法算"
    st = M.icir_stats([0.1, 0.1, 0.1, 0.1])
    assert st["n"] == 4
    assert st["icir"] is None and st["ic_mean"] is None and st["t"] is None


def test_分位价差_单调因子应显著为正():
    factor = {("s%02d" % i): float(i) for i in range(20)}
    fwd = {("s%02d" % i): float(i) * 0.01 for i in range(20)}
    out = M.quantile_spread(factor, fwd, q=0.2)
    assert out is not None
    assert out > 0


def test_分位价差_不足10只返回None():
    factor = {("s%d" % i): float(i) for i in range(9)}
    fwd = dict(factor)
    assert M.quantile_spread(factor, fwd, q=0.2) is None
