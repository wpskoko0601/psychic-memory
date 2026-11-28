# -*- coding: utf-8 -*-
"""因子中性化筛选（alpha-screen-0.1.0，2026-10-25 甲方第二步 + 第四步）。

【甲方原话（第二步）】
「• 评价指标只用 Rank IC / ICIR / 分层多空差，彻底弃用"胜率"；
  • 每个因子过行业中性 + 市值中性后再看 IC（裸 IC 里混着规模 beta 和行业 beta，
    那叫"暴露"，不叫"选股"）；
  • 对每个因子做 z-score + winsorize；
  • 留 IC 显著且 design 段 walk-forward 各折同号的因子。」

【甲方原话（第四步）】
「• 全程记 TRIAL-LEDGER（试过多少组合、多少次），多重比较校正后再看显著性；
  • 前向期结束，只看两个数：成本后同口径超额（纯选股）和 Rank IC 的 t 值。」

【与 factor_screening.py 的区别（不是替换，是加一层）】
factor_screening.py 算的是**裸 IC**（无中性化）。本脚本在其之上加三件事：
  ① 行业中性 + 市值中性后重算 IC/ICIR/分层差，并列给出裸值与暴露贡献；
  ② **TRIAL-LEDGER**：记本轮试了多少个因子 × 多少个口径组合，
     显著性门槛用 Bonferroni 校正后的 t（不再是裸 |t|>2）；
  ③ walk-forward 各折同号检查（design 段内部滚动，不碰 holdout）。

【关键纪律】
· **区间只用 design 段**（2024-01-01 ~ 2025-12-31）。holdout 已消费 6 次，
  本脚本**连 purpose=holdout 的取数都不发起**（同 factor_screening.py 的纪律）。
· 池 = signal_quote 当前成分快照（**含幸存者偏差**）⇒ 结论只用于因子间
  相对比较，不作绝对收益预期。PIT 成分落地前无法消除（第一步第 1 项）。
· 市值/行业取不到 ⇒ 如实报「中性化未生效」，不许假装中性化过。
· 产物：data/alpha_screen.json + data/trial_ledger.json（append-only 台账）。

【不做什么】
· 不改 factor_lib 的注册表（in_score 翻转 = 换策略，须另立卡）。
· 不落库业务表。
"""
from __future__ import annotations

import io
import json
import math
import os
import sys
import time
from typing import Dict, List, Optional, Sequence, Tuple

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "core"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

DESIGN_START, DESIGN_END = "2024-01-01", "2025-12-31"
HORIZON = 5
MIN_NAMES = 30
FETCH_START = "2023-06-01"

OUT_JSON = os.path.join(ROOT, "data", "alpha_screen.json")
LEDGER_JSON = os.path.join(ROOT, "data", "trial_ledger.json")

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import sqlite3                                      # noqa: E402
import factor_lib as fl                             # noqa: E402
from quant.signals import factor_lib_ext as fx      # noqa: E402
from quant.signals import alpha_eval as ae          # noqa: E402
import ic_metrics as icm                            # noqa: E402
import backtest_core as bt                          # noqa: E402
from quant.data import neutralize_ground as ng      # noqa: E402
from quant.data import pit_universe as pu           # noqa: E402
from quant.data import adjust_store as astore        # noqa: E402

# PIT 成分时间轴（第一步产物）。读不到 ⇒ 如实退回「当前成分快照 + 标注偏差」
PIT_JSON = os.path.join(ROOT, "data", "pit_universe.json")


def _pit_timeline():
    return pu.load_pit_timeline(PIT_JSON)


def _pool(conn):
    """标的池：优先用 **PIT 成分**（消除幸存者偏差），退回当前快照时如实标注。

    ★ 甲方第一步第 1 项落地前，这里用的是「当前成分快照」⇒ 含幸存者偏差
      （退市的票不在池里）⇒ 因子结论偏乐观。
      现在 PIT 时间轴就位 ⇒ **逐日按 as-of 取当时生效的成分**。
    """
    tl = _pit_timeline()
    if tl.get("snapshots"):
        return tl, True
    day = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date=?", (day,))]
    return {"snapshots": [], "codes": codes, "pool_day": day}, False


def _trading_days(conn):
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date BETWEEN ? AND ? "
        "ORDER BY cal_date", (DESIGN_START, DESIGN_END)).fetchall()
    return [r[0] for r in rows]


def _load_ground():
    """读行业表 + 市值序列（第一步的产物）。取不到就返回空 dict（如实报缺失）。"""
    ind: Dict[str, str] = {}
    if os.path.exists(ng.INDUSTRY_CSV):
        with open(ng.INDUSTRY_CSV, encoding="utf-8", newline="") as f:
            import csv as _csv
            for row in _csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                g = str(row.get("industry", "")).strip()
                if c and g:
                    ind[c] = g
    mv: Dict[str, List[Tuple[str, float]]] = {}
    if os.path.exists(ng.MV_CSV):
        with open(ng.MV_CSV, encoding="utf-8", newline="") as f:
            import csv as _csv
            for row in _csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                d = str(row.get("date", "")).strip()
                try:
                    v = float(row.get("mv", ""))
                except (TypeError, ValueError):
                    continue
                if c and d:
                    mv.setdefault(c, []).append((d, v))
        for c in mv:
            mv[c].sort(key=lambda kv: kv[0])
    return ind, mv


def _size_by_day(mv: Dict[str, List[Tuple[str, float]]],
                  days: Sequence[str]) -> Dict[str, Dict[str, float]]:
    """按日取市值快照（LOCF）。取不到的票那一档就不进（不补 0）。"""
    out: Dict[str, Dict[str, float]] = {}
    for day in days:
        snap: Dict[str, float] = {}
        for c, series in mv.items():
            v = ng.mv_as_of(series, day)
            if v is not None:
                snap[c] = v
        out[day] = snap
    return out


# ------------------------------------------------------------ walk-forward --
def _walk_forward(days: Sequence[str], n_folds: int = 4,
                  min_train: int = 60) -> List[Tuple[List[str], List[str]]]:
    """滚动切分（与 quant.grid.walk_forward_splits 同语义，此处自包含以免耦合）。

    第 i 折：测试窗 = days[i*size:(i+1)*size]，训练窗 = days[:i*size]。
    """
    n = len(days)
    if n < min_train + 20:
        return []
    size = n // (n_folds + 1)
    out = []
    for i in range(1, n_folds + 1):
        test = list(days[i * size:(i + 1) * size]) if i < n_folds else list(days[i * size:])
        train = list(days[:i * size])
        if len(train) < min_train or len(test) < 5:
            continue
        out.append((train, test))
    return out


# ------------------------------------------------------------------ 主流程 --
def main() -> int:
    t0 = time.time()
    cfg = signal_env.load_cfg()
    cost = float(signal_env.cget_float(cfg, "信号.回测双边费率", 0.0016))
    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    tl, pit_ok = _pool(conn)
    days = _trading_days(conn)
    if pit_ok:
        # PIT：逐日按 as-of 取成分 ⇒ 池是「当时生效的名单」
        all_codes = sorted({c for s in tl["snapshots"] for c in (s.get("codes") or [])})
        pool_day = "%s ~ %s" % (tl["dates"][0], tl["dates"][-1])
        print("池 %d 只（PIT as-of，区间 %s）；design %s ~ %s 共 %d 信号日；双边成本 %g"
              % (len(all_codes), pool_day, DESIGN_START, DESIGN_END, len(days), cost))
        codes = all_codes
    else:
        codes = tl["codes"]
        pool_day = tl["pool_day"]
        print("!! PIT 时间轴缺失 ⇒ 用当前成分快照（含幸存者偏差）")
        print("池 %d 只（signal_quote %s）；design %s ~ %s 共 %d 信号日；双边成本 %g"
              % (len(codes), pool_day, DESIGN_START, DESIGN_END, len(days), cost))

    specs = list(fl.all_factors()) + list(fx.EXTERNAL_FACTORS)
    params_map = {s.name: fl.resolve_params(s, cfg, signal_env.cget_float)
                  for s in specs}
    print("因子 %d 个（引擎 %d + 外部 %d）"
          % (len(specs), len(fl.all_factors()), len(fx.EXTERNAL_FACTORS)))

    ind_map, mv = _load_ground()
    pool_cov = ng.industry_coverage(ind_map, codes)
    print("行业表 %d 只（覆盖池 %d/%d = %.1f%%，%d 组，单例组 %d）"
          % (len(ind_map), pool_cov["covered"], pool_cov["total"],
             100 * pool_cov["coverage"], pool_cov["group_count"],
             len(pool_cov["singleton_groups"])))
    if not ind_map:
        print("!! 行业表缺失 —— 中性化只能做市值段，如实记录")
    size_by_day = _size_by_day(mv, days)
    if mv:
        c1 = ng.mv_coverage(mv, codes, days[0]) if days else {"coverage": 0}
        c2 = ng.mv_coverage(mv, codes, days[-1]) if days else {"coverage": 0}
        print("市值 %d 只；覆盖 %s:%.1f%% → %s:%.1f%%"
              % (len(mv), days[0] if days else "-", 100 * c1["coverage"],
                 days[-1] if days else "-", 100 * c2["coverage"]))
    else:
        print("!! 市值表缺失 —— 中性化只能做行业段，如实记录")

    print("取数中（%s 起，留 warmup）..." % FETCH_START)
    # ★ 源列表走**复权口径闸门**（quote_source._filter_by_adjust_mode）：
    #   腾讯是 qfq（前复权，历史会随今天除权被改写）⇒ 不能混进回测取数链。
    bars, sources, failures = bt.fetch_history_bars(
        codes, FETCH_START, DESIGN_END, lambda c: c, ["sina", "eastmoney"])
    print("取到 %d 只，失败 %d（源：%s）"
          % (len(bars), len(failures), "、".join(sorted(set(sources.values())))))

    # ★ 第一步第 2 项闭环：除权调整因子（adj_factor 表）。
    #   历史因子窗口用 adj_close（除权调整后可比），成交价 ymap 不动（none）。
    adj_factors = astore.load_adj_factors_for(conn, codes)
    print("adj_factor 覆盖 %d/%d 只（缺失按 1.0 处理）"
          % (len(adj_factors), len(codes)))

    # 逐日横截面（与 factor_screening 同口径，但池按 PIT as-of 过滤）
    per_factor_days: Dict[str, List[Tuple[str, Dict, Dict]]] = {s.name: [] for s in specs}
    pit_cache: Dict[str, Optional[List[str]]] = {}
    for day in days:
        # ★ 当日生效的成分（PIT）⇒ 没有当日名单 ⇒ 该日不用（不拿今天的名单凑）
        if pit_ok:
            if day not in pit_cache:
                pit_cache[day] = pu.pit_as_of(tl, day)
            alive = set(pit_cache[day] or [])
        else:
            alive = None
        fmap_all = {s.name: {} for s in specs}
        ymap = {}
        for code, lst in bars.items():
            if not lst:
                continue
            if alive is not None and code not in alive:
                continue
            future = [b for b in lst if b.date > day]
            if len(future) < HORIZON or not future[0].open:
                continue
            entry, settle = future[0], future[HORIZON - 1]
            if not entry.open or not settle.close:
                continue
            ymap[code] = settle.close / entry.open - 1.0
            window = [b for b in lst if b.date <= day]
            fac_for = adj_factors.get(code)
            if fac_for:
                window = fl.make_adj_window(window, fac_for)
            if len(window) < 20:
                continue
            for s in specs:
                if len(window) < s.min_bars:
                    continue
                try:
                    v = fl.compute_one(s, window, params_map[s.name])
                except Exception:                            # noqa: BLE001
                    v = None
                if v is not None:
                    fmap_all[s.name][code] = v
        if len(ymap) < MIN_NAMES:
            continue
        for s in specs:
            if len(fmap_all[s.name]) >= MIN_NAMES:
                per_factor_days[s.name].append((day, fmap_all[s.name], ymap))
    print("横截面构建完成（%.0fs）" % (time.time() - t0))

    # ★ TRIAL-LEDGER：本轮试了多少「因子 × 口径」
    #   口径 = {裸, 中性化} × {IC, 分层差} × {毛, 净}；加上 walk-forward 折数。
    n_factors = len(specs)
    n_calib = 2 * 2 * 2
    n_tests = n_factors * n_calib
    guard = ae.multiplicity_guard(n_tests)
    print("TRIAL-LEDGER：因子 %d × 口径 %d = %d 次检验 ⇒ Bonferroni 门槛 |t| ≥ %.3f"
          % (n_factors, n_calib, n_tests, guard["bonferroni_t"]))

    folds = _walk_forward(days)
    print("walk-forward %d 折（design 段内部滚动，不碰 holdout）" % len(folds))

    results: Dict[str, Dict] = {}
    for s in specs:
        per = per_factor_days[s.name]
        if not per:
            results[s.name] = {"label": s.label, "error": "无有效横截面"}
            continue
        res = ae.evaluate_neutralized(
            per, industry=ind_map or None, size_by_day=size_by_day or None,
            round_trip_cost=cost, winsor=True)
        cmp_ = ae.compare_raw_vs_neutral(res)

        # walk-forward 各折同号（用中性化后 IC）
        fold_ic = []
        for i, (_train, test) in enumerate(folds, 1):
            sub = [(d, f, y) for (d, f, y) in per if d in set(test)]
            if len(sub) < 10:
                continue
            r2 = ae.evaluate_neutralized(sub, industry=ind_map or None,
                                         size_by_day=size_by_day or None,
                                         round_trip_cost=cost, winsor=True)
            ic2 = ((r2.get("neutralized") or {}).get("ic") or {})
            fold_ic.append({"fold": i, "n": ic2.get("n"),
                            "ic_mean": ic2.get("ic_mean"), "t": ic2.get("t")})
        signs = [f["ic_mean"] for f in fold_ic if f.get("ic_mean") is not None]
        all_same_sign = (len(signs) >= 2 and
                         (all(x > 0 for x in signs) or all(x < 0 for x in signs)))
        neg_folds = sum(1 for x in signs if x < 0)
        # ★ 与**整体 IC 符号**一致的折数（判据按甲方字面口径仍是「各折同号」，
        #   这里另给一个数，让「3 折强负 + 1 折微正」这类边界情形有据可查）。
        overall = cmp_["neutral_ic_mean"]
        aligned_folds = 0
        if overall is not None and signs:
            aligned_folds = sum(1 for x in signs
                                 if (x > 0) == (overall > 0) and x != 0)

        ni = ((res.get("neutralized") or {}).get("ic") or {})
        nt = ((res.get("neutralized_net") or {}).get("spread") or {})
        n_t = ni.get("t")
        sig_bonf = (n_t is not None and abs(n_t) >= guard["bonferroni_t"])
        sig_raw2 = (n_t is not None and abs(n_t) >= 2.0)
        keep = sig_bonf and all_same_sign
        results[s.name] = {
            "label": s.label,
            "source": getattr(s, "source", "") or "引擎原生",
            "in_score": s.name in {x.name for x in fl.all_factors()},
            "warmup": s.min_bars,
            "raw_ic_mean": cmp_["raw_ic_mean"], "raw_t": cmp_["raw_t"],
            "neutral_ic_mean": cmp_["neutral_ic_mean"], "neutral_t": cmp_["neutral_t"],
            "exposure_gap": cmp_["exposure_gap"],
            "exposure_verdict": cmp_["verdict"],
            "neutral_icir": ni.get("icir"),
            "neutral_positive_ratio": ni.get("positive_ratio"),
            "spread_daily_net": nt.get("mean"), "spread_t_net": nt.get("t"),
            "walkforward_folds": fold_ic,
            "wf_same_sign": all_same_sign,
            "wf_negative_folds": neg_folds,
            "wf_aligned_folds": aligned_folds,   # 与整体 IC 符号一致的折数
            "sig_raw_2": sig_raw2,
            "sig_bonferroni": sig_bonf,
            "verdict": _verdict(cmp_, ni, nt, all_same_sign, sig_bonf,
                                guard["bonferroni_t"]),
            "keep_candidate": keep,
        }
        print("  %-20s 裸IC %+.4f(t%+.2f) → 中性 %+.4f(t%+.2f) 暴露差 %+.4f | %s | %s"
              % (s.name, cmp_["raw_ic_mean"] or 0, cmp_["raw_t"] or 0,
                 cmp_["neutral_ic_mean"] or 0, cmp_["neutral_t"] or 0,
                 cmp_["exposure_gap"] or 0,
                 _fold_text(signs),                 "候选" if keep else "淘汰"))

    # 相关矩阵（找低相关因子对，第三步要用）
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

    matrix: Dict[str, Dict[str, Optional[float]]] = {}
    for i, si in enumerate(specs):
        matrix[si.name] = {}
        for sj in specs[:i + 1]:
            r = corr(pooled(si.name), pooled(sj.name))
            matrix[si.name][sj.name] = r
            matrix[sj.name][si.name] = r

    out = {
        "version": "alpha-screen-0.1.0",
        "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "design_window": [DESIGN_START, DESIGN_END],
        "horizon_days": HORIZON,
        "label": "T+1 开盘 → T+%d 收盘（可执行）" % HORIZON,
        "pool_day": pool_day, "pool_size": len(codes),
        "pit_used": bool(pit_ok),
        "pit_note": ("逐日按 PIT as-of 取当时生效的成分（无幸存者偏差）"
                     if pit_ok else
                     "★ 用当前成分快照，含幸存者偏差 ⇒ 结论只用于因子间相对比较"),
        "survivorship_note": ("池=当前成分快照，含幸存者偏差；结论只用于因子间相对比较"
                              if not pit_ok else "池=PIT 成分，已消除幸存者偏差"),
        "round_trip_cost": cost,
        "neutralization": {
            "industry": bool(ind_map),
            "industry_coverage": pool_cov,
            "size": bool(mv),
            "order": "winsorize(±3σ) → 行业去均值 → 市值残差 → z-score",
            "note": "收益侧不做中性化（要测的是剔除暴露后的选股能力）",
        },
        "multiplicity": dict(guard),
        "walkforward": {"n_folds": len(folds),
                        "folds": [{"train": [t[0], t[-1]], "test": [te[0], te[-1]]}
                                  for t, te in folds]},
        "correlation": matrix,
        "factors": results,
    }
    with open(OUT_JSON, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("\n→ " + os.path.relpath(OUT_JSON, ROOT))

    # TRIAL-LEDGER（append-only）：每轮试了多少、结论是什么
    _append_ledger(out, results)
    conn.close()
    return 0


def _fold_text(signs) -> str:
    """walk-forward 折的同号情况（写死口径，不看结果挑说法）。

    ★ 旧写法 `len(signs) - neg_folds if all_same_sign else 0` 有歧义：
      「4 折全负」会打印成「0/4 同号」，读起来像「没有同号」⇒ 已改。
    """
    if not signs:
        return "折 0/0（样本不足）"
    n_pos = sum(1 for x in signs if x > 0)
    n_neg = sum(1 for x in signs if x < 0)
    same = (n_pos == len(signs)) or (n_neg == len(signs))
    return "折 %d/%d %s（正%d 负%d）" % (
        len(signs), len(signs),
        "全同号✓" if same else "不同号✗", n_pos, n_neg)


def _verdict(cmp_, ni, nt, same_sign, sig_bonf, bonf_t) -> str:
    """因子定性（一句话）。判据写死，不看结果挑说法。"""
    if not ni.get("t"):
        return "样本不足"
    if not sig_bonf:
        if cmp_["raw_significant"] and not cmp_["neutral_significant"]:
            return "裸显著但中性化后不显著（暴露非选股）· 未过校正门槛 |t|≥%.2f" % bonf_t
        return "未过校正门槛 |t|≥%.2f（裸 t=%.2f）" % (bonf_t, ni.get("t") or 0)
    if not same_sign:
        return "过校正门槛但 walk-forward 折间不同号 ⇒ 不稳"
    sp = nt.get("mean")
    if sp is not None and sp <= 0:
        return "显著但成本后分层差 ≤ 0 ⇒ 扣成本就没了"
    return "候选：过校正门槛 + 折间同号 + 成本后分层差为正"


def _append_ledger(out: Dict, results: Dict) -> None:
    """TRIAL-LEDGER（append-only）：记录本轮试了多少、留了谁。

    ★ 甲方第四步：「全程记 TRIAL-LEDGER（试过多少组合、多少次），
      多重比较校正后再看显著性」—— 不记就等于没有多重比较校正。
    """
    entry = {
        "ts": out["generated"],
        "script": "alpha_screen",
        "design_window": out["design_window"],
        "n_factors": len(results),
        "n_tests": out["multiplicity"]["n_tests"],
        "bonferroni_t": out["multiplicity"]["bonferroni_t"],
        "kept": sorted([k for k, v in results.items() if v.get("keep_candidate")]),
        "note": "本轮只做 design 段探索，未消耗 holdout",
    }
    ledger = []
    if os.path.exists(LEDGER_JSON):
        try:
            with open(LEDGER_JSON, encoding="utf-8") as f:
                ledger = json.load(f) or []
        except (OSError, ValueError):
            ledger = []
    ledger.append(entry)
    # ★ 历史试验次数累加 —— 门槛要按**累计**试验数校正，不只是本轮
    total = sum(int(e.get("n_tests", 0)) for e in ledger)
    ledger[-1]["cumulative_tests"] = total
    ledger[-1]["cumulative_bonferroni_t"] = ae.multiplicity_guard(total)["bonferroni_t"]
    with open(LEDGER_JSON, "wb") as f:
        f.write(json.dumps(ledger, ensure_ascii=False, indent=2).encode("utf-8"))
    print("→ TRIAL-LEDGER %s（累计试验 %d 次，校正门槛 |t| ≥ %.3f）"
          % (os.path.relpath(LEDGER_JSON, ROOT), total,
             ledger[-1]["cumulative_bonferroni_t"]))


if __name__ == "__main__":
    sys.exit(main())
