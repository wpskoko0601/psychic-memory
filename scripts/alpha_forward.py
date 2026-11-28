# -*- coding: utf-8 -*-
"""前向验证：冻结 + 跟踪 + 唯一终审（alpha-forward-0.1.0，2026-10-25 甲方第四步）。

【甲方原话】
「第四步：验证协议——这是"有没有能力"的唯一裁判
  1. 把 2026-01 之前的一切归为"探索"；
  2. 在 design 段用 walk-forward 选因子/定权重；
  3. 从现在起，冻结模型，前向跑 6–12 个月，用未来数据做唯一一次终审；
  4. 全程记 TRIAL-LEDGER，多重比较校正后再看显著性；
  5. 前向期结束，只看两个数：成本后同口径超额（纯选股）和 Rank IC 的 t 值。」

【三种模式】
    --freeze     用第三步产物冻结模型（写冻结清单 + 指纹），起前向起点
    --track      跑前向期跟踪（每日/每段更新前向进度，**不下终审结论**）
    --judge      前向期满（≥120 个交易日）时做**唯一一次**终审

【铁律（写死）】
1. **前向段 = 2026-01-01 起**。探索段（≤2025-12-31）的数字永远不是能力证明。
2. **冻结后任何改动都算新模型** ⇒ 指纹变 ⇒ 判定「前向段作废，需重起起点」。
   本脚本每次 track 都核指纹；变了就**如实报作废**，不许悄悄继续。
3. **终审只看两个数**：成本后同口径超额（纯选股）+ Rank IC 的 t 值。
   终审**只能做一次**：判据文件存在时拒绝重复终审（除非 --force 且显式说明）。
4. **同口径超额的定义**：组合净收益 − 同池随机选股对照的净收益。
   随机对照用**逐日配对抽样**（同一横截面随机选同样数量、同样持有期、同样成本），
   取多轮平均 ⇒ 差额就是「剔除仓位节奏与风格差后的纯选股 alpha」。

【产物】
data/alpha_forward_model.json   冻结清单（因子/方向/权重/合成/top_n/持有期/成本/指纹）
data/alpha_forward_progress.json 前向进度（天数、累计指标、指纹核对）
data/alpha_forward_verdict.json  终审判决（**只写一次**）
"""
from __future__ import annotations

import io
import json
import os
import random
import sys
import time
from typing import Dict, List, Optional, Sequence, Tuple

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "core"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

HORIZON = 5
MIN_NAMES = 30
FETCH_START = "2024-06-01"        # 前向段起 2026-01-01，留 253 根 warmup

COMBINE_JSON = os.path.join(ROOT, "data", "alpha_combine.json")
SCREEN_JSON = os.path.join(ROOT, "data", "alpha_screen.json")
MODEL_JSON = os.path.join(ROOT, "data", "alpha_forward_model.json")
PROGRESS_JSON = os.path.join(ROOT, "data", "alpha_forward_progress.json")
VERDICT_JSON = os.path.join(ROOT, "data", "alpha_forward_verdict.json")
LEDGER_JSON = os.path.join(ROOT, "data", "trial_ledger.json")

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import sqlite3                                      # noqa: E402
import factor_lib as fl                             # noqa: E402
from quant.signals import factor_lib_ext as fx      # noqa: E402
from quant.signals import alpha_eval as ae          # noqa: E402
from quant.signals import robust_combine as rc      # noqa: E402
from quant.signals import forward_protocol as fp    # noqa: E402
from quant.signals import regime_switch_gate as rsg  # noqa: E402
import backtest_core as bt                          # noqa: E402
from quant.data import neutralize_ground as ng      # noqa: E402
from quant.data import pit_universe as pu           # noqa: E402
from quant.data import adjust_store as astore        # noqa: E402

PIT_JSON = os.path.join(ROOT, "data", "pit_universe.json")


# ------------------------------------------------------------------ 工具 --
def _load_ground():
    ind: Dict[str, str] = {}
    if os.path.exists(ng.INDUSTRY_CSV):
        import csv as _csv
        with open(ng.INDUSTRY_CSV, encoding="utf-8", newline="") as f:
            for row in _csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                g = str(row.get("industry", "")).strip()
                if c and g:
                    ind[c] = g
    mv: Dict[str, List[Tuple[str, float]]] = {}
    if os.path.exists(ng.MV_CSV):
        import csv as _csv
        with open(ng.MV_CSV, encoding="utf-8", newline="") as f:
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


def _size_by_day(mv, days):
    out: Dict[str, Dict[str, float]] = {}
    for day in days:
        snap: Dict[str, float] = {}
        for c, series in mv.items():
            v = ng.mv_as_of(series, day)
            if v is not None:
                snap[c] = v
        out[day] = snap
    return out


def _pit_pool(conn):
    tl = pu.load_pit_timeline(PIT_JSON)
    if tl.get("snapshots"):
        codes = sorted({c for s in tl["snapshots"] for c in (s.get("codes") or [])})
        return tl, codes, True
    day = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date=?", (day,))]
    return {"snapshots": []}, codes, False


def _forward_days(conn, start: str = fp.FORWARD_START) -> List[str]:
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date >= ? "
        "ORDER BY cal_date", (start,)).fetchall()
    return [r[0] for r in rows]


def _count_open_days(conn, start: str) -> int:
    """统计 start 起（含）的交易日数（用于终审就绪判定，只看干净段）。"""
    row = conn.execute(
        "SELECT COUNT(*) FROM trade_calendar WHERE is_open=1 AND cal_date >= ?",
        (start,)).fetchone()
    return int(row[0]) if row else 0


# ------------------------------------------------------------------ 冻结 --
def cmd_freeze(args=None) -> int:
    """用第三步产物冻结模型。"""
    if not os.path.exists(COMBINE_JSON):
        print("!! 缺 %s —— 先跑 scripts/alpha_combine.py" % COMBINE_JSON)
        return 1
    comb = json.load(open(COMBINE_JSON, encoding="utf-8"))
    screen = json.load(open(SCREEN_JSON, encoding="utf-8"))
    facs = screen.get("factors") or {}
    cands = comb.get("candidates") or []
    if not cands:
        print("!! 第三步没有候选因子，不能冻结")
        return 1

    mode = str(getattr(args, "mode", "equal") or "equal")
    ic_means = {n: (facs.get(n) or {}).get("neutral_ic_mean") for n in cands}
    weights = (rc.ic_weights(ic_means) if mode == "ic"
               else {n: 1.0 / len(cands) for n in cands})

    cfg = signal_env.load_cfg()
    cost = float(signal_env.cget_float(cfg, "信号.回测双边费率", 0.0016))
    model = {
        "version": "alpha-forward-model-0.1.0",
        "frozen_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "factors": [{"name": n,
                     # ★ 方向按**实测中性化后 IC 的符号**冻结：
                     #   声明方向是因子的出厂设定，实测符号才是市场事实。
                     #   实测（2026-10-25）：momentum_6_1 中性 IC = −0.0251、
                     #   volatility_20 = −0.0188 ⇒ 按声明方向会选反。
                     "higher_is_better": bool((facs.get(n) or {}).get(
                         "neutral_ic_mean") is not None
                         and (facs.get(n) or {}).get("neutral_ic_mean") >= 0.0),
                     "weight": round(float(weights.get(n, 0.0)), 8),
                     "neutral_ic_mean": (facs.get(n) or {}).get("neutral_ic_mean")}
                    for n in cands],
        "combine": mode,
        "top_n": int(getattr(args, "top_n", 10) or 10),
        "hold_days": HORIZON,
        "round_trip_cost": cost,
        "regime_flip": False,           # ★ 恒关（甲方第三步）
        "forward_start": fp.FORWARD_START,
        "explore_end": fp.EXPLORE_END,
        "source_screen": os.path.relpath(SCREEN_JSON, ROOT),
        "source_combine": os.path.relpath(COMBINE_JSON, ROOT),
        "note": ("模型冻结清单。★ 任何一项改动都会改指纹 ⇒ 前向段作废需重起起点。"
                 "hold_days=5 表示按未来 5 日可执行收益标签评估，不是实际持仓周期。"),
    }
    model["fingerprint"] = fp.freeze_fingerprint(model)
    # ★ 甲方第三步预注册守卫：regime_flip（熊/震荡市开关）未达预注册门槛时禁止启用。
    #   当前干净前向段尚未累积够 regime 样本（见 docs/regime_switch_prereg.md），
    #   故 freeze 始终把 regime_flip 置 False；即便有人改 True，这里也会拒冻结。
    if model.get("regime_flip") and not rsg.is_switch_allowed([]):
        print("!! regime_flip 不允许启用：未达预注册门槛（至少 2 熊/震荡 + 2 牛，"
              "每段 ≥120 干净前向交易日、|t|≥2.0、幅度≥5pp、方向零例外）。")
        print("   详见 docs/regime_switch_prereg.md；当前必须保持 False，前向观察继续攒样本。")
        return 2
    with open(MODEL_JSON, "wb") as f:
        f.write(json.dumps(model, ensure_ascii=False, indent=2).encode("utf-8"))
    print("→ 冻结清单 %s" % os.path.relpath(MODEL_JSON, ROOT))
    print("  因子 %d 个：%s" % (len(cands), "、".join(cands)))
    print("  合成 %s · top_n %d · 成本 %g · regime_flip %s"
          % (mode, model["top_n"], cost, model["regime_flip"]))
    print("  指纹 %s" % model["fingerprint"])
    print("  前向起点 %s（终点由 --judge 时判定：≥%d 个交易日）"
          % (fp.FORWARD_START, 120))
    return 0


# ------------------------------------------------------------------ 跟踪 --
def _build_forward_snapshots(model: Dict, conn, clean_only: bool = False) -> Dict:
    """算前向段每日的：合成分、名次分、随机对照、Rank IC。

    clean_only=True ⇒ 只保留 CLEAN_FORWARD_START 之后的干净前向日
    （--judge 唯一终审用，绝不允许把已被看过的污染段当考卷）。
    clean_only=False ⇒ 用 FORWARD_START 起的全部前向日（--track 诊断基线用）。

    返回：
      · n_days   = 实际参与计算的前向**交易日**数（干净段或全段）；
      · n_periods = 持仓期数（每 HORIZON 日调仓一次，len(per_day)）。
    两者之前被错配成同一个数，导致终审门槛被偷偷拉到 ~2.4 年，已修正。
    """
    cands = [f["name"] for f in (model.get("factors") or [])]
    specs = {s.name: s for s in (list(fl.all_factors()) + list(fx.EXTERNAL_FACTORS))}
    cfg = signal_env.load_cfg()
    params_map = {n: fl.resolve_params(specs[n], cfg, signal_env.cget_float)
                  for n in cands if n in specs}
    tl, codes, pit_ok = _pit_pool(conn)
    days = _forward_days(conn)
    if clean_only:
        # ★ 协议红线：judge 只认干净前向段，污染段（探索期已看过）一律剔除
        days = [d for d in days if str(d) >= fp.CLEAN_FORWARD_START]
    ind_map, mv = _load_ground()
    size_by_day = _size_by_day(mv, days)

    print("取数中（%s 起，留 warmup）..." % FETCH_START)
    bars, sources, failures = bt.fetch_history_bars(
        codes, FETCH_START, days[-1] if days else fp.FORWARD_START,
        lambda c: c, ["sina", "eastmoney"])
    print("取到 %d 只，失败 %d（源：%s）"
          % (len(bars), len(failures), "、".join(sorted(set(sources.values())))))

    # ★ 第一步第 2 项闭环：除权调整因子（adj_factor 表）。
    #   历史因子窗口用 adj_close，成交价 ymap 不动（none）。
    adj_factors = astore.load_adj_factors_for(conn, codes)
    print("adj_factor 覆盖 %d/%d 只（缺失按 1.0 处理）"
          % (len(adj_factors), len(codes)))

    weights = {f["name"]: float(f.get("weight", 0.0))
           for f in (model.get("factors") or [])}
    # ★ 方向从**冻结清单**读（freeze 时已按实测 IC 符号定死）
    direction = {f["name"]: bool(f.get("higher_is_better", True))
                 for f in (model.get("factors") or [])}
    top_n = int(model.get("top_n", 10))
    cost = float(model.get("round_trip_cost", 0.0))

    per_day: List[Dict] = []
    holdings: List[Dict[str, float]] = []
    gross: List[float] = []
    rand_gross: List[float] = []
    ic_series: List[Optional[float]] = []
    pit_cache: Dict[str, Optional[List[str]]] = {}
    rng = random.Random(20261025)

    for day_idx, day in enumerate(days):
        if pit_ok:
            if day not in pit_cache:
                pit_cache[day] = pu.pit_as_of(tl, day)
            alive = set(pit_cache[day] or [])
        else:
            alive = None
        raw: Dict[str, Dict[str, Optional[float]]] = {n: {} for n in cands}
        ymap: Dict[str, float] = {}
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
            for n in cands:
                spec = specs.get(n)
                if spec is None or len(window) < spec.min_bars:
                    continue
                try:
                    v = fl.compute_one(spec, window, params_map[n])
                except Exception:                        # noqa: BLE001
                    v = None
                if v is not None:
                    raw[n][code] = v
        if len(ymap) < MIN_NAMES:
            continue
        sizes = size_by_day.get(day)
        rs_by_factor: Dict[str, Dict[str, Optional[float]]] = {}
        resid_by_factor: Dict[str, Dict[str, Optional[float]]] = {}
        for n in cands:
            resid, _m = ae.neutralized_factor(raw[n], industry=ind_map or None,
                                              size=sizes, winsor=True)
            resid_by_factor[n] = resid
            # ★ 方向必须**在冻结清单里定死**（freeze 时按实测中性化后 IC
            #   的符号写入 higher_is_better），前向段不得再改 ——
            #   否则就是在前向段里调参 = 污染终审。
            hib = bool(direction.get(n, True))
            rs_by_factor[n] = rc.to_rank_scores(resid, higher_is_better=hib)
        comp, _m = rc.combine(rs_by_factor, weights=weights)
        # Rank IC（用合成分 vs 未来收益）—— IC 是**逐日**的，不受调仓间隔影响
        import ic_metrics as icm
        ic = icm.rank_ic({c: comp[c] for c in comp if comp[c] is not None}, ymap)
        ic_series.append(ic)

        # ★★ 收益只在**调仓日**计（每 HORIZON 个交易日调一次）：
        #   标签是「未来 5 日收益」，若每天都取 top_n 并计这笔收益，
        #   同一笔 5 日收益会被连续计 5 次 ⇒ 日均收益虚高约 5 倍。
        #   ⇒ 与第三步同口径：rebalance_every = HORIZON。
        if day_idx % HORIZON != 0:
            continue
        common = [(comp[c], ymap[c]) for c in comp
                  if comp[c] is not None and c in ymap]
        if len(common) < top_n:
            continue
        common.sort(key=lambda kv: kv[0])
        pick = common[:top_n]
        w = 1.0 / float(top_n)
        r = sum(y for _s, y in pick) * w
        h = {code: w for code, _y in pick}
        holdings.append(h)
        gross.append(r)

        # ── 同池随机选股对照（逐日配对，50 轮平均）──
        pool_codes = [c for c in ymap]
        rand_r = []
        for _k in range(50):
            if len(pool_codes) < top_n:
                break
            sample = rng.sample(pool_codes, top_n)
            rand_r.append(sum(ymap[c] for c in sample) / float(top_n))
        rr = sum(rand_r) / len(rand_r) if rand_r else None
        if rr is not None:
            rand_gross.append(rr)

        per_day.append({"day": day, "gross": r,
                        "random_gross": rr,
                        "excess": (r - rr) if rr is not None else None,
                        "ic": ic, "n": len(common)})

    return {"per_day": per_day, "holdings": holdings, "gross": gross,
            "random_gross": rand_gross, "ic_series": ic_series,
            "n_days": len(days), "n_periods": len(per_day),
            "pit_used": pit_ok, "top_n": top_n,
            "cost": cost}


def cmd_track(args=None) -> int:
    """跑前向段跟踪（不下终审结论）。"""
    if not os.path.exists(MODEL_JSON):
        print("!! 缺 %s —— 先跑 --freeze" % MODEL_JSON)
        return 1
    model = json.load(open(MODEL_JSON, encoding="utf-8"))

    # ★ 指纹核对：模型被改过 ⇒ 前向段作废
    now_fp = fp.freeze_fingerprint(model)
    frozen_fp = model.get("fingerprint") or now_fp
    chk = fp.check_frozen(model, frozen_fp)
    print("冻结指纹 %s（现存清单一致：%s）" % (now_fp, "是" if chk["ok"] else "否"))
    if not chk["ok"]:
        print("!! 模型已被改动（%s）⇒ 前向段作废，需重起起点（--freeze）"
              % "；".join(chk.get("changed_fields") or []))
        return 2

    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    snap = _build_forward_snapshots(model, conn)
    n_clean_days = _count_open_days(conn, fp.CLEAN_FORWARD_START)  # 终审就绪只看干净段
    conn.close()

    n_days = snap["n_days"]            # 实际参与计算的前向交易日数（诊断用全段）
    n_periods = snap["n_periods"]      # 持仓期数（每 HORIZON 日调仓一次）
    # 累计换手与成本（★ 收益是「每持仓期 H 日」，年化要 ÷H×244）
    tv = rc.turnover(snap["holdings"])
    cost_drag = tv * snap["cost"]
    periods_per_year = 244.0 / float(HORIZON)
    mean_gross = sum(snap["gross"]) / n_periods if n_periods else None
    mean_rand = (sum(snap["random_gross"]) / len(snap["random_gross"])
                 if snap["random_gross"] else None)
    mean_excess = (mean_gross - mean_rand) if (mean_gross is not None
                                                and mean_rand is not None) else None
    cost_per_period = (cost_drag / n_periods) if n_periods else None
    excess_net = (mean_excess - cost_per_period) if (
        mean_excess is not None and cost_per_period is not None) else None
    import ic_metrics as icm
    ic_sum = icm.evaluate_series(snap["ic_series"], [])

    prog = {
        "version": "alpha-forward-progress-0.1.0",
        "updated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "fingerprint": now_fp,
        "model_file": os.path.relpath(MODEL_JSON, ROOT),
        "forward_start": fp.FORWARD_START,
        "clean_forward_start": fp.CLEAN_FORWARD_START,
        "contaminated_window": [fp.CONTAMINATED_START, fp.CONTAMINATED_END],
        "clean_note": ("%s~%s 为污染/诊断段，不作能力证据；干净段起点 %s；"
                       "历史留出段不重算、不回暖"
                       % (fp.CONTAMINATED_START, fp.CONTAMINATED_END,
                          fp.CLEAN_FORWARD_START)),
        "n_days": n_days,
        "n_periods": n_periods,
        "n_clean_days": n_clean_days,
        "rebalance_every": HORIZON,
        "min_days_for_final": 120,
        "ready_for_final": n_clean_days >= 120,
        "mean_gross_per_period": mean_gross,
        "mean_random_per_period": mean_rand,
        "mean_excess_per_period": mean_excess,
        "cost_per_period": cost_per_period,
        "mean_excess_per_period_net": excess_net,
        "mean_excess_pp_annualized": ((excess_net * periods_per_year * 100)
                                       if excess_net is not None else None),
        "turnover": tv,
        "turnover_per_period": (tv / n_periods) if n_periods else 0.0,
        "cost_drag": cost_drag,
        "ic_mean": (ic_sum.get("ic") or {}).get("ic_mean"),
        "ic_t": (ic_sum.get("ic") or {}).get("t"),
        "icir": (ic_sum.get("ic") or {}).get("icir"),
        "pit_used": snap["pit_used"],
        "note": ("★ 这是**跟踪**，不是终审。终审要等干净前向段 ≥120 个交易日，"
                 "且只能做一次（--judge，只认 %s 之后的干净段）。"
                 % fp.CLEAN_FORWARD_START),
    }
    with open(PROGRESS_JSON, "wb") as f:
        f.write(json.dumps(prog, ensure_ascii=False, indent=2).encode("utf-8"))
    print("\n→ %s" % os.path.relpath(PROGRESS_JSON, ROOT))
    print("  诊断基线（含污染段）：前向 %d 个信号日 / %d 个持仓期（每 %d 日调仓）"
          % (len(snap["ic_series"]), n_periods, HORIZON))
    print("  干净前向段交易日 %d / 终审门槛 120 %s（终审起点 %s）"
          % (n_clean_days, "· 已够" if n_clean_days >= 120 else "· 未够",
             fp.CLEAN_FORWARD_START))
    if mean_excess is not None:
        print("  每期毛 %+.5f · 随机对照 %+.5f · 超额 %+.5f（成本后 %+.5f，年化 %+.2fpp）"
              % (mean_gross, mean_rand, mean_excess, excess_net,
                 (excess_net or 0) * periods_per_year * 100))
    print("  Rank IC %s（t=%s）· 换手/期 %.3f · 成本拖累 %+.5f"
          % (prog["ic_mean"], prog["ic_t"], prog["turnover_per_period"], cost_drag))
    return 0


# ------------------------------------------------------------------ 终审 --
def cmd_judge(args=None) -> int:
    """前向期满后做**唯一一次**终审。"""
    if not os.path.exists(MODEL_JSON):
        print("!! 缺 %s" % MODEL_JSON)
        return 1
    force = bool(getattr(args, "force", False))
    if os.path.exists(VERDICT_JSON) and not force:
        print("!! 终审判决已存在（%s）—— 终审只能做一次。"
              % os.path.relpath(VERDICT_JSON, ROOT))
        print("   如确需重做，请显式 --force 并说明理由（会留痕）。")
        return 2

    model = json.load(open(MODEL_JSON, encoding="utf-8"))
    conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    # ★ 协议红线：judge 只认干净前向段，污染段（探索期已看过）一律剔除
    snap = _build_forward_snapshots(model, conn, clean_only=True)
    conn.close()

    n_days = snap["n_days"]            # 干净段交易日数
    n_periods = snap["n_periods"]      # 干净段持仓期数
    tv = rc.turnover(snap["holdings"])
    cost = snap["cost"]
    # ★ 收益口径 = **每持仓期 H 日**（rebalance_every = HORIZON）
    periods_per_year = 244.0 / float(HORIZON)
    mean_gross = sum(snap["gross"]) / n_periods if n_periods else None
    mean_rand = (sum(snap["random_gross"]) / len(snap["random_gross"])
                 if snap["random_gross"] else None)
    mean_excess = (mean_gross - mean_rand) if (mean_gross is not None
                                                and mean_rand is not None) else None
    # 成本从超额里扣：成本拖累摊到**每期**
    cost_drag_per_period = (tv / n_periods) * cost if n_periods else None
    excess_net = (mean_excess - cost_drag_per_period) if (
        mean_excess is not None and cost_drag_per_period is not None) else None
    excess_pp = (excess_net * periods_per_year * 100) if excess_net is not None else None

    import ic_metrics as icm
    ic_sum = icm.evaluate_series(snap["ic_series"], [])
    ic_t = (ic_sum.get("ic") or {}).get("t")

    # 显著性门槛：按累计试验次数校正
    ledger = fp.load_ledger(LEDGER_JSON)
    cum = fp.cumulative_tests(ledger)
    thr = ae.multiplicity_guard(cum)["bonferroni_t"] if cum else None

    verdict = fp.judge_final(excess_pp, ic_t, threshold_ic_t=thr,
                              n_days=n_days, min_days=120,
                              extra={"cumulative_tests": cum,
                                     "threshold_ic_t": thr,
                                     "n_periods": n_periods})
    out = {
        "version": "alpha-forward-verdict-0.1.0",
        "judged_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "fingerprint": model.get("fingerprint"),
        "forward_start": fp.FORWARD_START,
        "clean_forward_start": fp.CLEAN_FORWARD_START,
        "n_days": n_days,
        "n_periods": n_periods,
        "rebalance_every": HORIZON,
        "mean_gross_per_period": mean_gross,
        "mean_random_per_period": mean_rand,
        "mean_excess_per_period_gross": mean_excess,
        "cost_drag_per_period": cost_drag_per_period,
        "mean_excess_per_period_net": excess_net,
        "excess_pp_annualized": excess_pp,
        "ic_mean": (ic_sum.get("ic") or {}).get("ic_mean"),
        "ic_t": ic_t,
        "icir": (ic_sum.get("ic") or {}).get("icir"),
        "turnover": tv,
        "turnover_per_period": (tv / n_periods) if n_periods else 0.0,
        "round_trip_cost": cost,
        "verdict": dict(verdict),
        "cumulative_tests": cum,
        "threshold_ic_t": thr,
        "forced": force,
        "caveat": ("终审只看两个数（成本后同口径超额 + Rank IC t 值）；"
                   "其余数字只作诊断附录，不进结论。"),
    }
    with open(VERDICT_JSON, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("\n=== 终审判决（唯一一次）===")
    print("  干净前向 %d 个交易日 / %d 持仓期（门槛 120 交易日）" % (n_days, n_periods))
    print("  ① 成本后同口径超额 %s pp/年（门槛 > 0）"
          % ("%.2f" % excess_pp if excess_pp is not None else "N/A"))
    print("  ② Rank IC t = %s（门槛 %.3f，累计试验 %d 次）"
          % (("%.2f" % ic_t) if ic_t is not None else "N/A", thr or 0, cum))
    print("  ⇒ %s" % verdict["verdict"])
    print("  统一报告结论：%s" % verdict.get("report_conclusion", fp.REPORT_CONCLUSION))
    print("→ %s" % os.path.relpath(VERDICT_JSON, ROOT))
    return 0


def cmd_check_switch(args=None) -> int:
    """打印 regime 开关预注册门槛与当前可启用性（甲方第三步）。

    不取数、不落库：只展示写死的阈值 + 当前干净前向段进度 + 可启用判定。
    真正攒够 regime 样本后，由标定脚本把各段 {regime_type,days,t,alpha_pp}
    喂给 rsg.evaluate_switch_eligibility 重评。
    """
    ev = rsg.evaluate_switch_eligibility([])   # 当前无 regime 样本 ⇒ 不可启用
    print("=== regime 开关预注册闸门（%s）===" % ev["version"])
    th = ev["thresholds"]
    print("  写死门槛：")
    print("    · 熊/震荡段 ≥ %d 且 牛市段 ≥ %d（共 ≥%d 个独立 regime 段）"
          % (th["n_regimes_min_bear_osc"], th["n_regimes_min_bull"],
             th["n_regimes_min_bear_osc"] + th["n_regimes_min_bull"]))
    print("    · 每段干净前向交易日 ≥ %d" % th["min_regime_days"])
    print("    · 每段同池随机对照 |t| ≥ %.1f" % th["t_sig_per_regime"])
    print("    · 期望方向侧幅度 |alpha| ≥ %dpp（年化、成本后、净）"
          % th["alpha_mag_floor_pp"])
    print("    · 方向一致性：零例外（熊/震荡→正，牛→负）")
    print("  归类源：factor_lib.regime_of（指数 20 日动量）+ osc 低动量规则，"
          "均用干净前向数据一次性定死，非事后挑。")
    # 当前干净前向段进度
    if os.path.exists(PROGRESS_JSON):
        prog = json.load(open(PROGRESS_JSON, encoding="utf-8"))
        print("  当前干净前向段：%d / %d 交易日（起点 %s）"
              % (prog.get("n_clean_days", 0), th["min_regime_days"],
                 fp.CLEAN_FORWARD_START))
    else:
        print("  当前干净前向段：尚无进度文件（先跑 --track）")
    print("  当前可启用：**%s**" % ("是" if ev["eligible"] else "否（前向观察继续攒样本）"))
    for r in ev["reasons"]:
        print("    · " + r)
    print("→ 详见 docs/regime_switch_prereg.md")
    return 0


def main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="前向验证：冻结 / 跟踪 / 唯一终审 / 开关闸门")
    ap.add_argument("mode", choices=["freeze", "track", "judge", "check-switch"])
    ap.add_argument("--mode", dest="combine_mode", choices=["equal", "ic"],
                    default="equal", help="合成方式（freeze 时用）")
    ap.add_argument("--top-n", dest="top_n", type=int, default=10)
    ap.add_argument("--force", action="store_true", help="终审重做（会留痕）")
    args = ap.parse_args(argv)
    if args.mode == "freeze":
        return cmd_freeze(args)
    if args.mode == "track":
        return cmd_track(args)
    if args.mode == "judge":
        return cmd_judge(args)
    return cmd_check_switch(args)


if __name__ == "__main__":
    sys.exit(main())
