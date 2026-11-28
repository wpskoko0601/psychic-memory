# -*- coding: utf-8 -*-
"""收盘数据就绪阈值（2026-11-05）回归测试。

事故背景：原来把「已收盘」定在 15:05，于是 15:05~15:32 之间跑 signals 会把
**昨天的** K 线当成今天收盘价落库（2026-11-04 空壳 run 的同类问题）。
实测：15:26 拉 100 只 → 0 只当日；15:32 拉 50 只 → 50/50 当日。
本测试锁住三条行为：
  1) 阈值前 + 只有昨日缓存 → 拒绝出决策（QuoteNotReady），不许静默接受；
  2) 阈值前/后 + 源只给昨日 K 线 → 同样拒绝（数据没发布 ≠ 可以凑合）；
  3) 阈值后 + 源给当日 K 线 → 正常返回并可复用缓存。
"""
import datetime as dt
import os

import pytest

import quote_source as qs
import factor_lib as fl


TODAY = "2026-11-05"
YDAY = "2026-11-04"


def _now_at(hh, mm, day=TODAY):
    return dt.datetime(int(day[:4]), int(day[5:7]), int(day[8:10]), hh, mm, 30,
                       tzinfo=dt.timezone(dt.timedelta(hours=8)))


def _bars(last_day, code="600519", name="贵州茅台"):
    rows = []
    base = dt.date.fromisoformat(last_day)
    for i in (4, 3, 2, 1, 0):
        d = (base - dt.timedelta(days=i)).isoformat()
        rows.append(fl.Bar(d, 100.0, 101.0, 99.0, 100.0, 1000.0, 1000000.0, name))
    return {code: rows}


def _patch_sources(monkeypatch, bars, code="600519"):
    rows = bars[code]
    monkeypatch.setitem(qs._REAL_FETCHERS, qs.SOURCE_SINA, lambda *a, **k: list(rows))
    monkeypatch.setitem(qs._REAL_FETCHERS, qs.SOURCE_EASTMONEY, lambda *a, **k: list(rows))


def test_threshold_default_and_parse():
    # 默认值来自配置（当前 config.yaml = 15:35）；显式传入时必须按传入值解析
    assert qs.close_ready_hm("15:35") == (15, 35)
    assert qs.close_ready_hm("9:05") == (9, 5)
    assert qs.close_ready_hm("乱写") == (15, 35)      # 解析失败退回默认
    assert qs.close_ready_hm("25:99") == (15, 35)


def test_after_close_boundary(monkeypatch):
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 5))
    assert qs._is_after_close(TODAY, "15:35") is False
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 35))
    assert qs._is_after_close(TODAY, "15:35") is True
    # 历史日期不受阈值影响（补跑旧日期走的是已收盘数据）
    assert qs._is_after_close(YDAY, "15:35") is False


def test_early_run_rejects_stale_cache(monkeypatch, tmp_path):
    """阈值前 + 盘前缓存（最后一根=昨天）→ 拒绝，不许把旧缓存当今天。"""
    qset = qs.QuoteSet(TODAY, _bars(YDAY), ["600519"], qs.SOURCE_SINA, True,
                       qs.SOURCE_SINA, "2026-11-05T06:52:00+08:00")
    qs.save_cache(str(tmp_path), qset)               # 这份缓存 preopen=True
    _patch_sources(monkeypatch, _bars(YDAY))
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 5))

    with pytest.raises(qs.QuoteNotReady) as ei:
        qs.load_quotes(None, TODAY, ["600519"], cache_dir=str(tmp_path),
                       source_order=[qs.SOURCE_SINA], refresh=False)
    assert "尚未发布" in str(ei.value)


def test_early_run_without_cache_rejects(monkeypatch, tmp_path):
    _patch_sources(monkeypatch, _bars(YDAY))
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 5))
    with pytest.raises(qs.QuoteNotReady):
        qs.load_quotes(None, TODAY, ["600519"], cache_dir=str(tmp_path),
                       source_order=[qs.SOURCE_SINA], refresh=True)


def test_after_threshold_but_source_lag_rejects(monkeypatch, tmp_path):
    """过了阈值但源仍只给昨天：宁可红，也不许拿昨天记今天的账。"""
    _patch_sources(monkeypatch, _bars(YDAY))
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 40))
    with pytest.raises(qs.QuoteNotReady):
        qs.load_quotes(None, TODAY, ["600519"], cache_dir=str(tmp_path),
                       source_order=[qs.SOURCE_SINA], refresh=True)


def test_after_threshold_fresh_ok_and_cache_reused(monkeypatch, tmp_path):
    _patch_sources(monkeypatch, _bars(TODAY))
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 40))
    got = qs.load_quotes(None, TODAY, ["600519"], cache_dir=str(tmp_path),
                         source_order=[qs.SOURCE_SINA], refresh=True)
    assert got.is_realtime is True
    assert got.bars["600519"][-1].date == TODAY
    # 缓存内容本身是新鲜的（load_cache 认它）
    assert os.path.isfile(os.path.join(str(tmp_path), "quotes_20261105.json"))
    cached = qs.load_cache(str(tmp_path), TODAY)
    assert cached is not None and cached.bars["600519"][-1].date == TODAY
    # 但过了阈值就必须强制重取（缓存不参与），这是 11-04 空壳事故的教训
    again = qs.load_quotes(None, TODAY, ["600519"], cache_dir=str(tmp_path),
                           source_order=[qs.SOURCE_SINA], refresh=False)
    assert again.source == qs.SOURCE_SINA


def test_historical_date_not_blocked(monkeypatch, tmp_path):
    """补跑历史日期（trade_date != 今天）不看就绪阈值。"""
    _patch_sources(monkeypatch, _bars(YDAY))
    monkeypatch.setattr(qs, "_now", lambda: _now_at(15, 5))
    got = qs.load_quotes(None, YDAY, ["600519"], cache_dir=str(tmp_path),
                         source_order=[qs.SOURCE_SINA], refresh=True)
    assert got.bars["600519"][-1].date == YDAY
