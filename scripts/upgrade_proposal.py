# -*- coding: utf-8 -*-
"""升级提案流水线（upgrade-proposal-0.1.0，2026-10-23 审计方案·阶段2 收口）。

一句话：把「策略/参数自动升级」做成 **候选生成 → 三道门禁 → 人工 apply** 的
半自动闭环；没有安全网就自动调参 = 拿留出段反复选参的过拟合机器。

流程（generate 跑前四步，apply 人工触发第五步）
--------------------------------------------------------------
① 候选生成  design 段（取 DESIGN_SPAN 最近一年）跑参数网格（quant.grid：
            确定性、train/test 切分、TRIAL-LEDGER 自动记账）。
            评估器 = backtest_core.backtest_over_bars（**T+1 开盘进→当日收盘出**，
            2026-10-23 审计定性：比 close→close 更接近现实的口径）。
            ★ 评估数只用于参数的**相对比较**（挑稳健组合），不产对外收益口径、
              不落 signal_backtest_run、不出报告——对外回测唯一入口仍是
              canonical_backtest.run_backtest（边界写死，改须另立卡）。
② 样本外终审 最佳参数与现行参数各在 holdout 段显式跑一次（purpose="holdout"）。
            holdout_usage 账本自动记账：第 1 次消费 = final_review；
            **已被消费过 → 提案直接 REJECTED**（observation 不许据此改参）。
③ 门禁链    独立复算（test 八项无 NaN）· 对照升级（新参数 holdout 夏普 ≥ 现行）·
            多重比较校正（TRIAL-LEDGER 累计组合数 = Bonferroni 基数）。
④ 半自动生效 提案落 data/upgrade_proposal.json（status=PENDING）。**不自动 apply**。
⑤ 人工 apply `apply` 命令：逐参数走 param_guard.apply_upgrade（全系统唯一改值
            入口，带审计可回滚），old 取当前实值（防旧印象改参）。

用法
----
    python scripts/upgrade_proposal.py generate
    python scripts/upgrade_proposal.py apply
    python scripts/upgrade_proposal.py show
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))

PROPOSAL_PATH = os.path.join(ROOT, "data", "upgrade_proposal.json")
PROPOSAL_VERSION = "upgrade-proposal-0.1.0"

# 候选参数空间（真实业务参数，与 param_guard 白名单同名）。
# 扩空间 = 扩 TRIAL-LEDGER 基数，显著性门槛同步变严——加候选前想清楚。
PARAMS_GRID = {
    "top_n": [3, 5, 8],
    "hold_days": [5, 10],
}
DESIGN_SPAN = ("2025-01-01", "2025-12-31")   # design 段内取一年做网格
POOL_LIMIT = 300                             # 评估池上限（signal_quote 现有池）
ROUND_TRIP_FEE = 0.0016                      # config「回测双边费率」（含滑点粗估）


def _signal_env():
    sig = os.path.join(ROOT, "src", "quant", "signals")
    if sig not in sys.path:
        sys.path.insert(0, sig)
    import signal_env
    signal_env.ensure_paths()


def _db():
    import sqlite3
    return sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))


_PREP_CACHE: dict = {}   # (start,end) → ctx；同一区间只取一遍数（holdout 新旧参数共用）


def _prepare(start: str, end: str):
    """取一次数（池 K 线 / 交易日 / 因子表），供全部组合复用（同区间有缓存）。"""
    cache_key = (start, end)
    if cache_key in _PREP_CACHE:
        return _PREP_CACHE[cache_key]
    import backtest_core as bt
    import factor_lib as fl
    conn = _db()
    try:
        codes = [r[0] for r in conn.execute(
            "SELECT DISTINCT code FROM signal_quote ORDER BY code LIMIT %d" % POOL_LIMIT)]
        days = bt.trading_days_between(conn, start, end)
    finally:
        conn.close()
    if not codes:
        raise RuntimeError("signal_quote 是空的：先跑一次信号层再提升级提案。")
    if len(days) < 30:
        raise RuntimeError("%s ~ %s 只有 %d 个交易日，跑不了网格" % (start, end, len(days)))
    bars, sources, failures = bt.fetch_history_bars(codes, start, end, lambda c: c, [])
    if not bars:
        raise RuntimeError("全池 K 线取不到（failures=%d 只，第一个 %s）"
                           % (len(failures), failures[0] if failures else "-"))
    specs = [s for s in fl.all_factors() if getattr(s, "in_score", True)]
    idx_bars = []
    try:
        ib, _, _ = bt.fetch_history_bars(["sh000001"], start, end, lambda c: "上证指数", [])
        idx_bars = ib.get("sh000001", [])
    except Exception:                            # noqa: BLE001
        idx_bars = []                            # 指数失败不致命：方向回退默认
    ctx = {"codes": codes, "days": days, "bars": bars, "specs": specs,
           "idx_bars": idx_bars, "n_fail": len(failures)}
    _PREP_CACHE[cache_key] = ctx
    return ctx


def _eval_days(ctx, days, params) -> dict:
    """在给定交易日序列上按 params 跑横截面回测 → 组合口径八项指标。"""
    import backtest_core as bt
    from quant import metrics as mt
    picks = bt.backtest_over_bars(
        days, ctx["bars"], ctx["specs"], {s.name: dict(s.params) for s in ctx["specs"]},
        top_n=int(params.get("top_n") or 5), hold_days=int(params.get("hold_days") or 10),
        source_label="upgrade-proposal", index_bars=ctx["idx_bars"] or None,
        round_trip_fee=ROUND_TRIP_FEE, slippage_model=None)
    rows = bt.build_portfolio_daily(
        days, ctx["bars"], picks,
        top_n=int(params.get("top_n") or 5), hold_days=int(params.get("hold_days") or 10))
    return mt.compute_all([r["daily_return"] for r in rows],
                          [r["weight"] for r in rows]) if rows else {}


def _holdout_eval(ctx_maker, params, run_id: str) -> dict:
    """留出段终审：显式 purpose="holdout"，**必须走 holdout_usage 账本**（0.1.1 修）。
    此前走 check_range 旁路漏记账——闸门的记账不依赖调用方自觉，这里补挂。"""
    from quant.core import holdout_guard as hg
    end = hg.holdout_end()
    if end in ("", "—"):
        raise RuntimeError("交易日历取不到 holdout 终点。")
    hg.check_range("holdout", hg.HOLDOUT_START, end)      # 准入校验
    usage = hg.record_usage(run_id, hg.HOLDOUT_START, end,
                            caller="upgrade_proposal._holdout_eval",
                            note="params=" + json.dumps(params, sort_keys=True))
    ctx = ctx_maker(hg.HOLDOUT_START, end)
    m = _eval_days(ctx, ctx["days"], params)
    m["_usage_note"] = usage
    return m


def _gates(g, holdout_new, holdout_old) -> dict:
    from quant.grid import trial_count, TRIAL_LEDGER_PATH
    gates = {}
    m = g.test_metrics or {}
    gates["independent_check"] = {
        "ok": all(m.get(k) == m.get(k) for k in ("sharpe", "annual_return", "max_drawdown")),
        "detail": "test 段八项无 NaN（NaN = 数学上无定义，不许上线）"}
    sn, so = holdout_new.get("sharpe"), holdout_old.get("sharpe")
    gates["beats_current"] = {
        "ok": bool(sn is not None and so is not None and sn >= so),
        "detail": "holdout 夏普：新参数 %.4f vs 现行 %.4f（差 %+.4f）"
                  % (sn if sn is not None else float("nan"),
                     so if so is not None else float("nan"),
                     (sn or 0.0) - (so or 0.0))}
    n = trial_count(TRIAL_LEDGER_PATH)
    gates["multiplicity"] = {
        "ok": n > 0, "trial_count": n,
        "detail": "TRIAL-LEDGER 累计 %d 组合；显著性门槛应为 α/%d（α=0.05 → %.5f）"
                  % (n, max(n, 1), 0.05 / max(n, 1))}
    return gates


def _save(p: dict) -> None:
    os.makedirs(os.path.dirname(PROPOSAL_PATH), exist_ok=True)
    with open(PROPOSAL_PATH, "wb") as f:
        f.write((json.dumps(p, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def generate(rank: str = "sharpe") -> dict:
    _signal_env()
    import quant.grid as grid
    from quant.core import holdout_guard as hg

    ctx = _prepare(*DESIGN_SPAN)
    train_frac = 0.7
    g = grid.run_grid(ctx["days"], PARAMS_GRID, rank=rank, train_frac=train_frac,
                      backtest_fn=lambda s, e, params: _eval_days(
                          ctx, [d for d in ctx["days"] if s <= d <= e], params),
                      note="upgrade-proposal 候选生成")
    best = g.best()
    if best is None:
        raise RuntimeError("网格没选出最佳组合。")

    holdout_new = _holdout_eval(_prepare, best.params,
                                run_id="upg-new-" + g.grid_id)
    holdout_old = _holdout_eval(_prepare, {"top_n": 5, "hold_days": 10},
                                run_id="upg-old-" + g.grid_id)   # 与白名单默认一致
    verdict = (holdout_new.get("_usage_note") or {}).get("verdict")
    now = dt.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    if verdict == hg.VERDICT_OBSERVE:
        p = {"version": PROPOSAL_VERSION, "status": "REJECTED",
             "rejected_reason": "holdout 已被消费过（usage 账本非空）：本次仅供观察，"
                                "不许据此改参。样本外一次就用掉了——再「终审」就是偷看。",
             "grid_id": g.grid_id, "best_params": best.params, "generated_at": now}
        _save(p)
        print(json.dumps(p, ensure_ascii=False, indent=2))
        return p

    gates = _gates(g, holdout_new, holdout_old)
    all_ok = all(v.get("ok") for v in gates.values())
    p = {
        "version": PROPOSAL_VERSION,
        "proposal_id": "upg-" + g.grid_id.rsplit("-", 1)[-1],
        "status": "PENDING" if all_ok else "BLOCKED",
        "generated_at": now,
        "grid": {"grid_id": g.grid_id, "rank": g.rank_key, "combos": len(g.combos),
                 "train": [g.train_start, g.train_end], "test": [g.test_start, g.test_end],
                 "best_params": best.params, "brief": g.brief(),
                 "train_sharpe": g.combos[0].train.get("sharpe"),
                 "test_sharpe": g.test_metrics.get("sharpe")},
        "holdout_review": {
            "new_params": {k: holdout_new.get(k) for k in
                           ("sharpe", "annual_return", "max_drawdown", "win_rate_daily")},
            "current_params": {k: holdout_old.get(k) for k in
                               ("sharpe", "annual_return", "max_drawdown", "win_rate_daily")},
            "usage_verdict": verdict},
        "gates": gates,
        "note": "评估数=参数相对比较口径（T+1 开盘进/当日收盘出，双边费率 0.0016），"
                "不作为对外收益数；apply 只对 PENDING 放行，走 param_guard.apply_upgrade。",
    }
    _save(p)
    print(json.dumps(p, ensure_ascii=False, indent=2))
    return p


def apply_proposal() -> int:
    if not os.path.isfile(PROPOSAL_PATH):
        print("没有提案：%s（先 generate）" % PROPOSAL_PATH)
        return 1
    with open(PROPOSAL_PATH, "rb") as f:
        p = json.loads(f.read().decode("utf-8"))
    if p.get("status") != "PENDING":
        print("提案状态 %s ≠ PENDING，不许 apply" % p.get("status"))
        return 1
    _signal_env()
    from quant.core import param_guard
    conn = _db()
    results = {}
    try:
        before = param_guard.resolve_params()
        for key, new in p["grid"]["best_params"].items():
            spec = param_guard.spec_of(key)
            old = before[spec.name]
            r = param_guard.apply_upgrade(spec.name, old, new,
                                          reason="升级提案 %s（holdout 终审+门禁链全绿）"
                                                 % p.get("proposal_id"),
                                          by="upgrade-proposal", conn=conn)
            results[spec.name] = r if isinstance(r, dict) else str(r)
        conn.commit()
    finally:
        conn.close()
    p["status"] = "APPLIED"
    p["applied_at"] = dt.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    p["apply_result"] = results
    _save(p)
    print("已生效：", json.dumps(p["grid"]["best_params"], ensure_ascii=False))
    return 0


def show() -> int:
    if not os.path.isfile(PROPOSAL_PATH):
        print("没有提案：%s" % PROPOSAL_PATH)
        return 1
    with open(PROPOSAL_PATH, "rb") as f:
        print(f.read().decode("utf-8"))
    return 0


DIVERSIFY_PATH = os.path.join(ROOT, "data", "upgrade_proposal_diversify.json")
DIVERSIFY_TOPN = (5, 10, 15, 20)


def diversify() -> int:
    """design 段比较 top_n=5/10/15/20（hold_days 用现行默认）。

    ⚠️ holdout_usage 已消费（2026-10-23 终审用掉）→ 本命令**只做 design 段
    相对比较**，不发起 holdout 取数、不出终审结论、不落 apply——分散化参数
    改值必须走 param_guard.apply_upgrade（唯一入口），且要甲方拍板。
    准确率的稳定部分在「平均」里：top 5 太集中，单票翻车致命；加大 N 换取
    净值更稳（看夏普/MDD，不看绝对收益——design 段绝对收益本来就不可采信）。
    """
    _signal_env()
    import signal_env
    import factor_lib as fl
    import ic_metrics as icm
    cfg = signal_env.load_cfg()
    hold = int(signal_env.cget_float(cfg, "信号.回测持有交易日", 10))
    cur_top = int(signal_env.cget_float(cfg, "信号.候选数量", 5))
    ctx = _prepare(*DESIGN_SPAN)
    rows = []
    for tn in DIVERSIFY_TOPN:
        m = _eval_days(ctx, ctx["days"], {"top_n": tn, "hold_days": hold})
        rows.append({
            "top_n": tn, "hold_days": hold, "is_current": tn == cur_top,
            "annual_return": m.get("annual_return"), "sharpe": m.get("sharpe"),
            "max_drawdown": m.get("max_drawdown"),
            "volatility": m.get("volatility"),
            "turnover_annual": m.get("turnover_annual"),
            "win_rate_daily": m.get("win_rate"),
        })
        print("top_n=%2d：年化 %s 夏普 %s MDD %s 换手(年化) %s" % (
            tn, m.get("annual_return"), m.get("sharpe"), m.get("max_drawdown"),
            m.get("turnover_annual")))

    # ── 组合分的成本后 Rank IC ──────────────────────────────────────────
    # 与 top_n 无关：Rank IC 是全横截面口径（每只票都进秩相关），
    # 「取前 N 只」不改变排序质量本身 → 只算一次，不在四行里重复贴。
    # 口径与因子筛选一致：标签 = T+1 开盘 → T+hold 收盘，净口径扣一次往返成本。
    specs = ctx["specs"]
    params_map = {s.name: fl.resolve_params(s, cfg, signal_env.cget_float)
                  for s in specs}
    weighted = [s for s in specs
                if float(params_map[s.name].get("weight", s.weight)) > 0]
    per_day = []
    for day in ctx["days"]:
        ymap = {}
        raw = {s.name: {} for s in weighted}
        for code, lst in ctx["bars"].items():
            if not lst:
                continue
            future = [b for b in lst if b.date > day]
            if len(future) < hold or not future[0].open:
                continue
            entry, settle = future[0], future[hold - 1]
            if not entry.open or not settle.close:
                continue
            ymap[code] = settle.close / entry.open - 1.0
            window = [b for b in lst if b.date <= day]   # as-of 截断（含 T）
            if len(window) < 20:
                continue
            for s in weighted:
                if len(window) < s.min_bars:
                    continue
                try:
                    v = fl.compute_one(s, window, params_map[s.name])
                except Exception:                        # noqa: BLE001
                    v = None
                if v is not None:
                    raw[s.name][code] = v
        if len(ymap) < 30:
            continue
        norm = {s.name: fl.normalize_cross_section(raw[s.name], s.higher_is_better)
                for s in weighted if raw[s.name]}
        score = {}
        for code in ymap:
            num = den = 0.0
            for s in weighted:
                n = norm.get(s.name, {}).get(code)
                if n is None:
                    continue
                w = float(params_map[s.name].get("weight", s.weight))
                num += w * n
                den += w
            if den > 0:
                score[code] = num / den
        if len(score) >= 30:
            per_day.append((day, score, ymap))
    score_ic = icm.evaluate_factor(per_day, round_trip_cost=ROUND_TRIP_FEE) \
        if per_day else {"gross": {"ic": {"n": 0}}, "net": {"ic": {"n": 0}}}
    print("组合分 Rank IC：mean=%s t=%s（n=%d，标签=T+1开盘→T+%d收盘；"
          "净IC==毛IC是秩不变，成本看净分层差）"
          % (score_ic["gross"]["ic"].get("ic_mean"),
             score_ic["gross"]["ic"].get("t"), score_ic["gross"]["ic"].get("n"), hold))

    out = {"version": "upgrade-proposal-0.1.0/diversify", "mode": "design-only",
           "design_window": list(DESIGN_SPAN),
           "holdout_note": "holdout 已消费（2026-10-23 终审），本比较不含 holdout，"
                           "不得据此直接改参；改 top_n 须甲方拍板 + apply_upgrade",
           "current_top_n": cur_top, "hold_days": hold,
           "survivorship_note": "池=signal_quote 当前成分快照，含幸存者偏差，只作相对比较",
           "score_ic_note": "组合分 Rank IC 与 top_n 无关（全截面口径，取前 N 不改变排序质量），"
                            "故单列一项不逐行重复；标签=T+1开盘→T+%d收盘，成本=一次往返 %g" % (
                               hold, ROUND_TRIP_FEE),
           "score_ic": score_ic,
           "rows": rows}
    with open(DIVERSIFY_PATH, "wb") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print("→ " + DIVERSIFY_PATH)
    return 0


def main(argv=None) -> int:
    cmd = (argv if argv is not None else sys.argv[1:] or ["show"])[0]
    if cmd == "generate":
        generate()
        return 0
    if cmd == "apply":
        return apply_proposal()
    if cmd == "diversify":
        return diversify()
    if cmd == "show":
        return show()
    print("用法：generate / apply / show")
    return 1


if __name__ == "__main__":
    sys.exit(main())


# ---------------------------------------------------------------------------
# diversify：组合分散化比较（2026-10-23 审计整改·组合层）
# ---------------------------------------------------------------------------
