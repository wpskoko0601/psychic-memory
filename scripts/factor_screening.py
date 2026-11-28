# -*- coding: utf-8 -*-
"""因子全量筛选（factor-screening-0.1.0，2026-10-23 审计整改）。

【做什么】
引擎 4 因子 + 研究线 9 外部因子（factor_lib_ext.EXTERNAL_FACTORS，全部
in_score=False 未经检验）放进**同一回测口径**做横截面 IC 检验：

    · 池：最近一个交易日 signal_quote 的全部代码（≈沪深300 当前成分，
      ⚠️ 含幸存者偏差——结论只能用于**因子间相对比较**，不能当绝对收益预期）
    · 区间：design 段 2024-01-01 ~ 2025-12-31（**不碰 holdout**，holdout_usage
      已消费，本脚本连 purpose=holdout 的取数都不发起）
    · 标签：未来 5 日可执行收益 = T+1 开盘 → T+5 收盘（ic_metrics 定死的口径）
    · 主指标：Rank IC / ICIR / t 值 / 分层多空差（前20% − 后20%），
      另给扣双边成本（信号.回测双边费率）的成本后分层差
    · 因子间 Pearson 相关矩阵（冗余诊断）

【结论怎么用】
IC 显著为正（|t|≥2 且 positive_ratio≥55%）的因子才有资格谈进打分集；
接近 0 的（如 amount_ratio_5_20 审计已点名）该删就删。**改打分集必须另立卡**
——in_score 翻转等于换策略，不归本脚本管。

【纪律】
只读库与在线行情，写两份产物：data/factor_screening.json + docs/因子筛选报告_*.md。
不落库、不改配置、不动 factor_lib 注册表。
"""
import json
import math
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "core"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

DESIGN_START, DESIGN_END = "2024-01-01", "2025-12-31"
HORIZON = 5                  # 未来 5 日可执行收益
MIN_NAMES = 30               # 横截面有效样本下限
FETCH_START = "2023-06-01"   # 预留 253 根 warmup（momentum_12_1 用）

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import sqlite3                                      # noqa: E402
import factor_lib as fl                             # noqa: E402
from quant.signals import factor_lib_ext as fx      # noqa: E402  （相对 import 必须走包）
import ic_metrics as icm                            # noqa: E402
import backtest_core as bt                          # noqa: E402


def _pool(conn):
    day = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date=?", (day,))]
    return day, codes


def _trading_days(conn):
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date BETWEEN ? AND ? "
        "ORDER BY cal_date", (DESIGN_START, DESIGN_END)).fetchall()
    return [r[0] for r in rows]


def main():
    t0 = time.time()
    cfg = signal_env.load_cfg()
    cost = float(signal_env.cget_float(cfg, "信号.回测双边费率", 0.0016))
    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    pool_day, codes = _pool(conn)
    days = _trading_days(conn)
    print("池 %d 只（signal_quote %s）；design %s ~ %s 共 %d 个信号日；双边费率 %g"
          % (len(codes), pool_day, DESIGN_START, DESIGN_END, len(days), cost))

    specs = list(fl.all_factors()) + list(fx.EXTERNAL_FACTORS)
    params_map = {s.name: fl.resolve_params(s, cfg, signal_env.cget_float)
                  for s in specs}
    print("因子 %d 个（引擎 %d + 外部 %d）"
          % (len(specs), len(fl.all_factors()), len(fx.EXTERNAL_FACTORS)))

    print("取数中（%s 起，留 warmup）..." % FETCH_START)
    bars, sources, failures = bt.fetch_history_bars(
        codes, FETCH_START, DESIGN_END, lambda c: c, ["sina", "tencent"])
    print("取到 %d 只，失败 %d" % (len(bars), len(failures)))
    names = {}
    for c, lst in bars.items():
        for b in lst or []:
            names[c] = getattr(b, "name", "") or c
            break

    # 逐日横截面
    per_factor_days = {s.name: [] for s in specs}          # name -> [(date, fmap, ymap)]
    for day in days:
        fmap_all = {s.name: {} for s in specs}
        ymap = {}
        for code, lst in bars.items():
            if not lst:
                continue
            # 未来收益：T+1 开盘 → T+5 收盘
            future = [b for b in lst if b.date > day]
            if len(future) < HORIZON or not future[0].open:
                continue
            entry, settle = future[0], future[HORIZON - 1]
            if not entry.open or not settle.close:
                continue
            ymap[code] = settle.close / entry.open - 1.0
            # as-of 截断：因子窗口只到 T（含）。这里手工切——slice_as_of 的契约是
            # 「输入列表里不许有未来数据」，而本脚本手里是全区间历史（fwd 收益
            # 也要用），截断语义与 slice_as_of 完全一致，只是不经过它的断言。
            window = [b for b in lst if b.date <= day]
            if len(window) < 20:
                continue
            for s in specs:
                if len(window) < s.min_bars:
                    continue
                try:
                    v = fl.compute_one(s, window, params_map[s.name])
                except Exception:                # noqa: BLE001
                    v = None
                if v is not None:
                    fmap_all[s.name][code] = v
        if len(ymap) < MIN_NAMES:
            continue
        for s in specs:
            if len(fmap_all[s.name]) >= MIN_NAMES:
                per_factor_days[s.name].append((day, fmap_all[s.name], ymap))
    print("横截面构建完成（%.0fs）" % (time.time() - t0))

    # 相关矩阵（池化全样本）
    def pooled(name):
        xs = []
        for _d, fmap, _y in per_factor_days[name]:
            xs.extend(fmap.values())
        return xs

    def corr(a, b):
        n = min(len(a), len(b))
        if n < 100:
            return None
        a, b = a[:n], b[:n]
        ma, mb = sum(a) / n, sum(b) / n
        sab = sum((x - ma) * (y - mb) for x, y in zip(a, b))
        saa = sum((x - ma) ** 2 for x in a)
        sbb = sum((y - mb) ** 2 for y in b)
        return round(sab / math.sqrt(saa * sbb), 3) if saa > 0 and sbb > 0 else None

    matrix = {}
    for i, si in enumerate(specs):
        matrix[si.name] = {}
        for sj in specs[:i + 1]:
            r = corr(pooled(si.name), pooled(sj.name))
            matrix[si.name][sj.name] = r
            matrix[sj.name][si.name] = r

    results = {}
    for s in specs:
        per = per_factor_days[s.name]
        if not per:
            results[s.name] = {"label": s.label, "source": getattr(s, "source", ""),
                               "in_score": s.name in {x.name for x in fl.all_factors()},
                               "error": "无有效横截面"}
            continue
        gross = icm.evaluate_factor(per, round_trip_cost=0.0)
        net = icm.evaluate_factor(per, round_trip_cost=cost)
        ici, spi = gross["gross"]["ic"], gross["gross"]["spread"]
        spn = net["net"]["spread"]
        results[s.name] = {
            "label": s.label,
            "source": getattr(s, "source", "") or "引擎原生",
            "in_score": s.name in {x.name for x in fl.all_factors()},
            "warmup": s.min_bars, "direction_default": s.higher_is_better,
            "n_days": ici.get("n"),
            "ic_mean": ici.get("ic_mean"), "icir": ici.get("icir"),
            "t": ici.get("t"), "positive_ratio": ici.get("positive_ratio"),
            "spread_daily_gross": spi.get("mean"), "spread_t_gross": spi.get("t"),
            "spread_daily_net": spn.get("mean"), "spread_t_net": spn.get("t"),
            "verdict": _verdict(ici, spi),
        }

    out = {"version": "factor-screening-0.1.0", "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
           "design_window": [DESIGN_START, DESIGN_END], "horizon_days": HORIZON,
           "label": "T+1 开盘 → T+%d 收盘（可执行）" % HORIZON,
           "pool_day": pool_day, "pool_size": len(codes),
           "survivorship_note": "池=当前成分快照，含幸存者偏差；结论只用于因子间相对比较",
           "round_trip_cost": cost, "correlation": matrix, "factors": results}
    with open(os.path.join(ROOT, "data", "factor_screening.json"), "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))

    # markdown 报告
    lines = ["# 因子全量筛选报告（%s）" % time.strftime("%Y-%m-%d"), "",
             "区间 %s ~ %s（design 段）· 标签=未来 %d 日可执行收益（T+1 开盘→T+%d 收盘）· "
             "双边成本 %g · 池 %d 只（%s 快照，⚠️ 含幸存者偏差，只作因子间相对比较）"
             % (DESIGN_START, DESIGN_END, HORIZON, HORIZON, cost, len(codes), pool_day), "",
             "| 因子 | 打分集 | n日 | IC均值 | ICIR | t | IC>0占比 | 分层差/日(毛) | 分层差/日(净) | 判定 |",
             "|---|---|---|---|---|---|---|---|---|---|"]
    for name, r in sorted(results.items(), key=lambda kv: -(kv[1].get("t") or -9)):
        if "error" in r:
            lines.append("| %s | - | - | - | - | - | - | - | - | %s |" % (name, r["error"]))
            continue
        lines.append("| %s (%s) | %s | %s | %s | %s | %s | %s | %s | %s | %s |" % (
            name, r["label"], "是" if r["in_score"] else "否", r["n_days"],
            r["ic_mean"], r["icir"], r["t"], r["positive_ratio"],
            r["spread_daily_gross"], r["spread_daily_net"], r["verdict"]))
    lines += ["", "## 相关矩阵（|ρ|≥0.7 视为冗余候选）", "", "冗余对："]
    seen = set()
    for a in matrix:
        for b in matrix[a]:
            if a < b and matrix[a][b] is not None and abs(matrix[a][b]) >= 0.7:
                key = (a, b)
                if key not in seen:
                    seen.add(key)
                    lines.append("- %s ↔ %s：ρ=%s" % (a, b, matrix[a][b]))
    if not seen:
        lines.append("（无 |ρ|≥0.7 的因子对）")
    with open(os.path.join(ROOT, "docs", "因子筛选报告_20261023.md"), "wb") as f:
        f.write("\n".join(lines).encode("utf-8"))
    print("完成（%.0fs）→ data/factor_screening.json + docs/因子筛选报告_20261023.md"
          % (time.time() - t0))


def _verdict(ici, spi):
    t = ici.get("t")
    if t is None:
        return "样本不足"
    if abs(t) < 2:
        return "IC 不显著（|t|<2）→ 无证据，维持/退出打分集候选"
    if ici["ic_mean"] > 0 and (spi.get("t") or 0) > 0:
        return "IC 显著为正 → 候选（进打分集须另立卡 + holdout 终审不可再消费）"
    if ici["ic_mean"] < 0:
        return "IC 显著为负（反指）→ 方向取反有证据，但方向翻转属过拟合高发区，先设计段复测"
    return "IC 显著但分层差不显著 → 排序弱、头部集中无效，谨慎"


if __name__ == "__main__":
    main()
