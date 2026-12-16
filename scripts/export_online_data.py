# -*- coding: utf-8 -*-
"""引擎线上数据导出（任务卡 105 · F2 常驻方案的数据端）。

【为什么要有这个脚本】
    线上（stockscope-85624）的 proxy 读不到 `D:/量化系统/data/quant_data.db` ——
    那是本机绝对路径，云端环境没有这个文件，于是 /api/caiyuan/* 全线 502。
    修法不是把 db 搬上云，而是：日更跑完后把线上需要的最小数据集导出成
    静态 JSON，随终端 deploy-src 一起发布；线上 proxy 从文件读（任务卡 105）。

【导出什么（改动面最小，只覆盖卡 105 点名的两个接口）】
    daily-k.json : 299 票 × 最近 60 根日K（shape 与 /api/caiyuan/daily-k 返回一致）
    regime.json  : data/regime_budget.json 原样拷贝
    两份都带 _meta（asOf / exportedAt），供探针钉新鲜度。

【2026-10-24 追加：pool-backtest.json】
    池化回测（`qs.py backtest-pool`）落库的结果 —— 界面那张新「样本外观察」卡的数据源。
    为什么要它：界面原先那张「策略成绩单」是**旧方向（动量）**口径的 4491 笔静态成绩单
    （backtestScore.ts，方向统一之前生成），却长得跟"当前战绩"一模一样。
    甲方定调：一次性切到新口径，别半切 ⇒ 新卡只吃**池化引擎落库的那份**，
    不在 JS 里重写第二套回测（重写 = 再造一个口径分家，正是这次要消灭的病）。
    导出内容：pool_backtest_run 里 direction='new' 且 purpose='holdout' 的那条汇总
    （组合总收益/夏普/最大回撤/胜率 + 口径说明 + 幸存者偏差标注 + 复算结论）。

【写到哪里】
    ① data/online_export/   引擎仓内真源（对账基准，进 .gitignore 例外不需要——
                            数据每天变，不进版本库）
    ② ui/deploy-src/caiyuan-data/   线上发布消费位（甲方推送时带上）
    ② 不存在 / 拷贝失败 → 打印警告但不失败：本机链路（db 直读）不受影响。

【跑法】
    python scripts/export_online_data.py           # 日更 17:00 自动跑（auto_daily.bat 追加步）
    python scripts/export_online_data.py --check   # 只校验现存导出与库逐位一致，不重导
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "quant_data.db")
REGIME_SRC = os.path.join(ROOT, "data", "regime_budget.json")
OUT_CAiyuan = os.path.join(ROOT, "data", "online_export")
OUT_DEPLOY = os.path.join(ROOT, "ui", "deploy-src", "caiyuan-data")   # 卡110：终端已并入本仓 ui/

# 让脚本能 import 仓内 quant 包（读 alpha_verdict_store 用）
_SRC = os.path.join(ROOT, "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

MAX_BARS = 60          # 每票导出根数（线上展示足够，体量 ~2MB）
DEPLOY_WRITE = True    # 写 deploy-src 失败只警告不失败


def _export_pool_alpha(conn, direction: str = "new", segment: str = "holdout") -> dict:
    """导出选股 alpha 判决（2026-10-25 甲方要求：第三层基准要摆到头牌）。

    取 pool_alpha_verdict 里 direction+segment 匹配的最新一条 ——
    与 pool-backtest.json 的 run 同方向同段（new/holdout），
    这样界面上「组合总收益」和「相对随机选股超额」说的是**同一段**，
    不会出现拿 design 段的判决配 holdout 段的收益（那才是真的两套说法）。

    三层基准各司其职（甲方 2026-10-25 定调，不能混成一个"超额"）：
      · 超额 vs 裸指数      = 择时 + 选股 + 风格（合计）
      · 超额 vs 同口径基准  = 剔除仓位节奏，仍含等权 vs 市值加权的风格差
      · 超额 vs 随机选股    = **纯选股 alpha**（唯一能剥干净 beta 的对照）
    公开报告结论统一为「状态依赖型选股，观察中」（src/quant/signals/forward_protocol.REPORT_CONCLUSION）：
      不是「没能力」、也不是「全时段有能力」，是有条件的能力，且仍在观察中。

    拿不到就返回空对象（前端显示"未判决"，不编数）。
    """
    try:
        from quant.signals import alpha_verdict_store as avs
    except ImportError:
        return {}
    try:
        rows = avs.load_by_segment(conn, direction, segment)
    except Exception:                                   # noqa: BLE001
        return {}
    if not rows:
        return {}
    d = rows[0]
    payload = avs.to_public(d)
    # 判决书的可复现信息 + 口径说明跟着数据走
    payload["fidelityNote"] = (
        "复刻真实策略选股，与落库官方值差 %.2e ⇒ %s"
        % (abs(float(d.get("fidelity_diff") or 0.0)),
           "保真度通过" if d.get("fidelity_ok") else "保真度未通过，判决无效")
    )
    payload["weightPathNote"] = (
        "仓位路径核对：%s"
        % ("逐日完全一致" if not d.get("weight_diff_days")
           else "有 %d 天差异（停牌 K 线缺口导致在仓票数波动，两组同受影响），"
                "最大差 %.4f"
                % (int(d.get("weight_diff_days") or 0),
                   float(d.get("weight_max_gap") or 0.0)))
    )
    payload["note"] = (
        "第三层基准 = 同池随机选股对照：同池、同信号日、同每日入选数、"
        "同 T+1 开盘进场、同持有期、同 0.202% 成本、同组合构造，"
        "唯一变量是选了哪几只票 ⇒ 差异只可能来自选股。"
    )
    return payload


def _export_pool_backtest(conn) -> dict:
    """导出池化回测「样本外观察」卡的数据源（2026-10-24 新增）。

    取 pool_backtest_run 里 direction='new' 且 purpose='holdout' 的那条 ——
    即当前口径（反向）的样本外结果。界面新卡只吃这一份，
    旧的旧方向成绩单（backtestScore.ts / 4491 笔）不再作为"当前战绩"展示。

    为什么强调 direction/purpose：库里同时有 design 段和 holdout 段、
    新旧两个方向共四条记录。界面只能展示其中一条 —— 必须是
    「当前方向 + 样本外」这条，否则又变成拿设计段/旧方向充当前战绩。
    拿不到就返回空对象（界面显示"暂无"，不编数）。
    """
    row = conn.execute(
        "SELECT * FROM pool_backtest_run "
        "WHERE direction='new' AND purpose='holdout' "
        "ORDER BY created_at DESC LIMIT 1"
    ).fetchone()
    if row is None:
        return {}
    d = dict(row)
    payload = {
        "_meta": {
            "exportedAt": datetime.now().isoformat(timespec="seconds"),
            "source": "quant_data.db pool_backtest_run (direction=new, purpose=holdout)",
            "runId": d.get("run_id"),
            # 观察级标签跟着数据走 —— 界面不能自己判断该不该标"已验证"
            "verdict": d.get("holdout_verdict") or "",
            "metricsCheckOk": bool(d.get("metrics_check_ok")),
            # 【2026-10-27】成本口径跟着数据走：界面必须能说清"这个超额是用哪套成本算的"。
            #   四套并存的口径见 src/quant/core/cost_profile.py（0.16 / 0.202 / 按笔实收 / 文案 0.2%）。
            "costProfile": {
                "key": "pool-0.202",
                "label": "池化回测往返 0.202%",
                "roundTrip": d.get("round_trip_fee"),
                "note": "与研究线 0.16%、审计按笔实收、页面文案 0.2% 不可互换；滑点为未标定的保守估计。",
            },
        },
        "run": {
            "runId": d.get("run_id"),
            "direction": d.get("direction"),
            "startDate": d.get("start_date"),
            "endDate": d.get("end_date"),
            "purpose": d.get("purpose"),
            "holdoutVerdict": d.get("holdout_verdict"),
            "roundTripFee": d.get("round_trip_fee"),
            "topN": d.get("top_n"),
            "holdDays": d.get("hold_days"),
            "poolSource": d.get("pool_source"),
            "poolSize": d.get("pool_size"),
            "sampleCount": d.get("sample_count"),
            "winRateNet": d.get("win_rate_net"),
            "avgReturnNet": d.get("avg_return_net"),
            "medianReturnNet": d.get("median_return_net"),
            "annualReturn": d.get("annual_return"),
            "sharpe": d.get("sharpe"),
            "totalReturn": d.get("total_return"),
            "maxDrawdown": d.get("max_drawdown"),
            "winRateDaily": d.get("win_rate_daily"),
            "turnoverAnnual": d.get("turnover_annual"),
            "nDays": d.get("n_days"),
            # ★ 基准（2026-10-24 甲方要求）：同期沪深300 + 超额。
            #   没有基准时这几个字段是 null —— 前端据此显示"基准缺失"，
            #   绝不让前端拿旧数字或别的指数顶替。
            "benchCode": d.get("bench_code"),
            "benchName": d.get("bench_name"),
            "benchIndexReturn": d.get("bench_index_return"),
            "benchTotalReturn": d.get("bench_total_return"),
            "benchAnnualReturn": d.get("bench_annual_return"),
            "benchMaxDrawdown": d.get("bench_max_drawdown"),
            "benchSharpe": d.get("bench_sharpe"),
            "excessTotalReturn": d.get("excess_total_return"),
        },
        "caveats": {
            "survivor": d.get("survivor_note") or "",
            "metricsCheck": d.get("metrics_check_detail") or "",
            "metricsCheckOk": bool(d.get("metrics_check_ok")),
            "metricsCheckFail": d.get("metrics_check_fail"),
        },
        # ★ 第三层基准（甲方 2026-10-25 要求）：纯选股 alpha 判决。
        #   和上面的 run 是**同一段**（new/holdout）—— 不拿别的段的判决配这段收益。
        "alpha": _export_pool_alpha(conn, "new", "holdout"),
    }
    return payload


def _export(db_path: str, out_dir: str) -> dict:
    """导出 daily-k.json + regime.json + pool-backtest.json 到 out_dir，返回摘要。"""
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            "SELECT code, trade_date, open, high, low, close, volume, amount "
            "FROM signal_quote ORDER BY code, trade_date"
        ).fetchall()
        asof = conn.execute("SELECT MAX(trade_date) AS d FROM signal_quote").fetchone()["d"]
        pool_bt = _export_pool_backtest(conn)
        sim = _export_simulation(conn)
        self_heal = _export_self_heal(conn)
    finally:
        conn.close()

    by_code: dict[str, list] = {}
    for r in rows:
        by_code.setdefault(r["code"], []).append({
            "date": r["trade_date"],
            "open": r["open"], "close": r["close"],
            "high": r["high"], "low": r["low"],
            "volume": r["volume"], "amount": r["amount"],
        })
    trimmed = {c: bars[-MAX_BARS:] for c, bars in by_code.items()}
    daily = {
        "_meta": {
            "asOf": asof,
            "exportedAt": datetime.now().isoformat(timespec="seconds"),
            "maxBars": MAX_BARS,
            "codes": len(trimmed),
            "source": "caiyuan signal_quote (不复权, 与 legacy 对账口径一致)",
        },
        "bars": trimmed,
    }
    os.makedirs(out_dir, exist_ok=True)
    p1 = os.path.join(out_dir, "daily-k.json")
    with open(p1, "wb") as f:
        f.write(json.dumps(daily, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    p2 = os.path.join(out_dir, "regime.json")
    shutil.copy2(REGIME_SRC, p2)

    # 池化回测「样本外观察」卡数据源（2026-10-24）。
    # 没有这条记录也照常导出（写空骨架）—— 界面据此显示"暂无"，
    # 不允许界面拿旧方向成绩单顶替（那正是这次要根治的病）。
    p3 = os.path.join(out_dir, "pool-backtest.json")
    if not pool_bt:
        pool_bt = {"_meta": {"exportedAt": datetime.now().isoformat(timespec="seconds"),
                             "source": "pool_backtest_run (无记录)",
                             "runId": None, "verdict": "",
                             "metricsCheckOk": False},
                   "run": {}, "caveats": {}, "alpha": {}}
    with open(p3, "wb") as f:
        f.write(json.dumps(pool_bt, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    # 【2026-10-27】引擎权威荐股 + 池注册表：云端 /api/pick/authority、/api/pool/registry 的数据源。
    #   云端没有 quant_data.db，只能提前导成 JSON；**形状必须与 ui/server/proxy.mjs 的路由返回一致**，
    #   否则页面会出现「有数但配不上」（那正是这次要修的那类缺陷）。
    p4 = os.path.join(out_dir, "authority.json")
    auth = _export_authority(db_path)
    with open(p4, "wb") as f:
        f.write(json.dumps(auth, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    # 【2026-11-02】上一次 run 的名单：前端右栏「昨日荐股」要和「今日荐股」同源（都是引擎），
    #   原来那块读的是浏览器自己的荐股日志，两边根本不是一回事。
    p4b = os.path.join(out_dir, "authority_prev.json")
    prev = _export_authority(db_path, offset=1, distinct_date=True)
    with open(p4b, "wb") as f:
        f.write(json.dumps(prev, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    p5 = os.path.join(out_dir, "pool_registry.json")
    reg_src = os.path.join(ROOT, "data", "pool_registry.json")
    if os.path.exists(reg_src):
        shutil.copy2(reg_src, p5)
    else:
        with open(p5, "wb") as f:
            f.write(json.dumps({"ok": False, "absent": True, "reason": "not-built"},
                               ensure_ascii=False).encode("utf-8"))

    # 【2026-12-11】服务器模拟账户：qs.py simulation 每天收盘后把买卖计划从头重放一遍，
    #   结果一直只落在 simulation_* 四张表里，页面上没有任何一处读它 ——
    #   页面的「影子仓」读的是浏览器本机台账，而本机早已不再运行荐股 ⇒ 卡片永远是 0 笔。
    #   这里把**最新一次 run** 导成静态 JSON（汇总 + 逐日净值 + 逐笔成交 + 当前持仓），
    #   由 /api/caiyuan/simulation 提供给页面。只读，不重算任何数。
    p6 = os.path.join(out_dir, "simulation.json")
    with open(p6, "wb") as f:
        f.write(json.dumps(sim, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    # 【2026-12-12】自愈状态：自动迭代请求/恢复、最近一次备份、集成荐股成绩、扩池门槛进度。
    #   全部是「只读现成文件 + 只读库表」的汇总，页面据此显示系统有没有在自己修自己。
    p7 = os.path.join(out_dir, "self_heal.json")
    with open(p7, "wb") as f:
        f.write(json.dumps(self_heal, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    return {"daily": p1, "regime": p2, "poolBacktest": p3,
            "authority": p4, "authorityPrev": p4b, "poolRegistry": p5, "simulation": p6,
            "selfHeal": p7,
            "simTrades": len(sim.get("trades") or []),
            "codes": len(trimmed), "asOf": asof,
            "poolRunId": (pool_bt.get("_meta") or {}).get("runId"),
            "picks": len(auth.get("picks") or [])}


def _read_json(path: str) -> dict | None:
    """读一个状态文件；读不到/坏了都返回 None（不抛错，页面据此显示「暂无」）。"""
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except Exception:
        return None


def _export_self_heal(conn: sqlite3.Connection) -> dict:
    """系统「自己修自己」的可见证据（2026-12-12）。

    聚合四类现成状态，全部只读：
      · iterate   自动迭代请求（data/flags/iterate_request.json）与最近一次降级重试
      · backup    data/backup 里最新一份备份与异地副本压缩包
      · gate      全市场扩池门槛（data/shadow/gate 最新一天）
      · selection 集成荐股的逐日成绩（selection_accuracy 表，由 selection_accuracy.py 结算）
    """
    flags = os.path.join(ROOT, "data", "flags")
    backup_dir = os.path.join(ROOT, "data", "backup")
    backups = []
    if os.path.isdir(backup_dir):
        for name in os.listdir(backup_dir):
            if name.startswith("quant_data_") and (name.endswith(".db") or name.endswith(".db.gz")):
                p = os.path.join(backup_dir, name)
                backups.append({"file": name, "bytes": os.path.getsize(p),
                                "modifiedAt": datetime.fromtimestamp(os.path.getmtime(p)).isoformat(timespec="seconds")})
    backups.sort(key=lambda b: b["modifiedAt"], reverse=True)
    gate = None
    gate_dir = os.path.join(ROOT, "data", "shadow", "gate")
    if os.path.isdir(gate_dir):
        # 取**内容里 tradeDate 最新**的那份，而不是文件名排序——12-11 重跑门槛时
        # 沿用 11-05 的 tradeDate 重建过 20261105.json，按文件名取会拿到过期的旧状态。
        best = None
        for f in os.listdir(gate_dir):
            if not f.endswith(".json"):
                continue
            g = _read_json(os.path.join(gate_dir, f)) or {}
            if g.get("tradeDate") and (best is None or g["tradeDate"] > best[0]["tradeDate"]):
                best = (g, f)
        if best:
            g, fname = best
            gate = {"date": g.get("tradeDate"), "passed": g.get("passed"), "failed": g.get("failed"),
                    "allPassStreak": g.get("allPassStreak"), "needMoreDays": g.get("needMoreDays"),
                    "switchReady": g.get("switchReady"), "summary": g.get("summary"),
                    "fileDate": fname[:-5]}
    selection = {}
    try:
        for h in (5, 10):
            rows = conn.execute(
                "SELECT trade_date, excess, hit_rate FROM selection_accuracy WHERE horizon=? "
                "ORDER BY trade_date", (h,)).fetchall()
            if rows:
                selection[str(h)] = {
                    "n_days": len(rows),
                    "avg_excess": sum(r[1] for r in rows) / len(rows),
                    "positive_days": sum(1 for r in rows if r[1] > 0),
                    "avg_hit_rate": sum(r[2] for r in rows if r[2] is not None) /
                                    max(1, sum(1 for r in rows if r[2] is not None)),
                    "latest": rows[-1][0],
                }
    except sqlite3.Error:
        selection = {}
    return {
        "_meta": {"exportedAt": datetime.now().isoformat(timespec="seconds")},
        "iterate": _read_json(os.path.join(flags, "iterate_request.json")),
        "recovery": _read_json(os.path.join(flags, "iterate_recovery.json")),
        "lastIterateOk": (_read_text(os.path.join(flags, "last_iterate_ok.txt"))),
        "backups": backups[:4],
        "gate": gate,
        "selection": selection,
    }


def _read_text(path: str) -> str | None:
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return None


def _export_simulation(conn: sqlite3.Connection) -> dict:
    """服务器模拟账户最新一次 run 的只读快照（simulation_run / daily / trade / position）。

    取「created_at 最新」的那一条：simulation 每天把起点至今整段重放，最新一条即当前全貌；
    历次旧 run 不导（页面上并列多条只会让人分不清哪条是现在）。
    库里一条都没有 ⇒ run=None、各列表为空，页面据此显示「暂无」，不估算。
    """
    meta = {"exportedAt": datetime.now().isoformat(timespec="seconds"),
            "source": "simulation_run / simulation_daily / simulation_trade / simulation_position (只读)"}
    run = conn.execute("SELECT * FROM simulation_run ORDER BY created_at DESC LIMIT 1").fetchone()
    if run is None:
        return {"_meta": dict(meta, note="simulation_run 无记录"), "run": None,
                "daily": [], "trades": [], "positions": []}
    rid = run["run_id"]
    run_keys = ("run_id", "start_date", "end_date", "created_at", "initial_cash", "plan_count",
                "trade_count", "skipped_buy", "skipped_sell", "end_cash", "position_value",
                "total_value", "total_pnl", "total_pnl_pct", "max_drawdown", "note")
    daily = [dict(r) for r in conn.execute(
        "SELECT trade_date, cash, position_value, total_value, realized_pnl, drawdown "
        "FROM simulation_daily WHERE run_id=? ORDER BY trade_date", (rid,))]
    trades = [dict(r) for r in conn.execute(
        "SELECT trade_date, code, name, side, shares, price, amount, fee, realized_pnl, reason "
        "FROM simulation_trade WHERE run_id=? ORDER BY trade_date, trade_id", (rid,))]
    positions = [dict(r) for r in conn.execute(
        "SELECT code, name, shares, cost_price, cost_value, open_date, status, close_date, "
        "close_price, realized_pnl FROM simulation_position WHERE run_id=? "
        "ORDER BY open_date, code", (rid,))]
    return {"_meta": meta, "run": {k: run[k] for k in run_keys},
            "daily": daily, "trades": trades, "positions": positions}


def _export_authority(db_path: str, offset: int = 0, distinct_date: bool = False) -> dict:
    """最新一份信号 run 的 topN —— 与 ui/server/proxy.mjs 的 /api/pick/authority 同形状。

    只看 signal_run / signal_row 两张表（与本地路由同一份取数），不做任何重算。
    库打不开或还没跑过 run ⇒ {ok:false, absent:true}，页面据此说「引擎还没跑」，
    不允许退化成 HTML 让前端 r.json() 抛错（2026-10-27 修的就是这个）。

    【2026-11-03 修】distinct_date=True（prev 专用）：取「最新 run 的**前一个交易日**」的 run，
    跳过同日的重跑版本 —— 11-02 一天跑了 15:36/17:00/19:45 三版，原 offset=1 会撞进同日，
    「昨日荐股」和「今日荐股」同屏都是 11-02，且昨日表全是「待次日收盘」的空墙。
    """
    try:
        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        try:
            # 【2026-11-04 修·空壳名单不许上墙】选 run 必须**至少有一行 tradable=1**。
            # 起因：开机守卫任务(/SC ONSTART)在 06:52 盘前跑了一次引擎 —— 那时当天还没开盘，
            # 行情源取不到当天收盘 ⇒ 278 行 close 全空、tradable 全 0（untradable_code=NO_DATA），
            # 但因子分沿用上一交易日、trade_date 被标成当天、还抢到了 is_decision=1
            # ⇒ 线上「今日出票 10 只」实际是 **0 只可交易**的空壳。
            # ⇒ 这里按「有结论」挑 run：空壳 run 直接跳过，回退到上一份真有结论的名单。
            #   （存量空壳行不删不改 —— 只改「挑哪一份」的口径。）
            #
            # 【2026-11-06 补 `is_decision = 1`】**影子 run 也不许上墙**。
            #   实查 2026-11-06：决策 run（sg-…91727f0b49af）与它的影子 run（sg-…s30b8619f08f9）
            #   **created_at 完全相同**（都是 15:35:46）⇒ `ORDER BY created_at DESC` 的并列顺序
            #   由 SQLite 内部决定 ⇒ 谁排前面**不确定**；而影子 run 也有 275 只可交易行
            #   ⇒ 光靠 `tradable=1` **挡不住它** ⇒ 线上「昨日荐股」页会显示**影子名单**
            #   （影子是 top10 另一套口径，与决策名单不是一回事）。
            # ⇒ 与 proxy.mjs 的同名查询**同口径**（都只取决策 run）⇒ 两路给前端同一份名单。
            HAS_CONCLUSION = (
                " AND signal_run.is_decision = 1"
                " AND EXISTS (SELECT 1 FROM signal_row WHERE signal_row.run_id = signal_run.run_id "
                "AND signal_row.tradable = 1)"
            )
            if distinct_date:
                latest = conn.execute(
                    "SELECT trade_date FROM signal_run WHERE 1=1" + HAS_CONCLUSION +
                    " ORDER BY trade_date DESC, created_at DESC LIMIT 1"
                ).fetchone()
                if not latest:
                    return {"ok": False, "absent": True, "reason": "no-run"}
                run = conn.execute(
                    "SELECT run_id, trade_date, created_at, signal_version, universe_size, "
                    "row_count, universe_filter, note FROM signal_run "
                    "WHERE trade_date < ? " + HAS_CONCLUSION +
                    " ORDER BY trade_date DESC, created_at DESC LIMIT 1",
                    (latest["trade_date"],),
                ).fetchone()
            else:
                run = conn.execute(
                    "SELECT run_id, trade_date, created_at, signal_version, universe_size, "
                    "row_count, universe_filter, note FROM signal_run "
                    "WHERE 1=1" + HAS_CONCLUSION +
                    " ORDER BY trade_date DESC, created_at DESC LIMIT 1 OFFSET ?",
                    (int(offset),),
                ).fetchone()
            if not run:
                return {"ok": False, "absent": True, "reason": "no-run"}
            params: dict = {}
            try:
                for r in conn.execute("SELECT param, value_json FROM param_baseline").fetchall():
                    params[r["param"]] = r["value_json"]
            except sqlite3.Error:
                params = {}
            rows = conn.execute(
                "SELECT rank, code, name, close, pct_chg, score, signal_type, "
                "tradable, untradable_reason, reason FROM signal_row "
                "WHERE run_id = ? ORDER BY rank",
                (run["run_id"],),
            ).fetchall()
        finally:
            conn.close()
    except sqlite3.Error:
        return {"ok": False, "absent": True, "reason": "db-unavailable"}

    def _num(v):
        try:
            return float(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    top_n = None
    try:
        raw = params.get("top_n")
        top_n = int(json.loads(raw)) if isinstance(raw, str) else (int(raw) if raw is not None else None)
    except (ValueError, TypeError, json.JSONDecodeError):
        top_n = None

    picks = [{
        "rank": r["rank"], "code": r["code"], "name": r["name"],
        "close": _num(r["close"]), "pctChg": _num(r["pct_chg"]), "score": _num(r["score"]),
        "signalType": r["signal_type"], "tradable": int(r["tradable"] or 0) == 1,
        "untradableReason": r["untradable_reason"] or None, "reason": r["reason"] or None,
    } for r in rows]
    tradable_n = sum(1 for p in picks if p["tradable"])

    # 【2026-11-06 甲方拍板】**冰点期停荐 ⇒ 线上不出票**。
    #   判据只用一句：**run 的 note 里含「冰点期停荐」**。
    #   为什么用 note 而不是在这里重算上涨占比：
    #     · 引擎（signal_pipeline）算过一次并把结论写进 note ⇒ 导出只是**读同一个结论**，
    #       不重算 ⇒ 不会与引擎漂（阈值 30% 的口径只有一处真源）；
    #       【2026-11-09 #51】引擎口径已从「池内 277 只」改为「全市场上涨占比」，
    #       阈值 30% 未动；本判据只读 note，不需要跟着改。
    #     · 同一句判据在 **export_online_data.py / proxy.mjs（DB 路径）** 两处通用
    #       ⇒ 线上（走快照）与本地（走库）口径一致。
    #   两种来源都覆盖：
    #     ① 2026-11-06 起引擎自己产出的停荐 run（note 里带停荐说明）—— 常规路径；
    #     ② 停荐规则落地**之前**已经跑出来的那批（2026-11-06 的 10 只）——
    #        甲方拍板「标成『冰点期出票·待作废』」，已在该 run 的 note 追加同样的一句标记。
    stop_recommended = False
    stop_note = ""
    try:
        _note = str(run["note"] or "")
    except (KeyError, IndexError, TypeError):
        _note = ""
    if "冰点期停荐" in _note:
        stop_recommended = True
        stop_note = _note[_note.find("冰点期停荐"):][:160]
        picks = []          # 停荐 ⇒ 线上不出票（空名单；不是"有票但不显示"）

    return {
        "ok": True,
        "asOf": run["trade_date"],
        "runId": run["run_id"],
        "createdAt": run["created_at"],
        "signalVersion": run["signal_version"],
        "universeSize": run["universe_size"],
        "rowCount": run["row_count"],
        "universeFilter": run["universe_filter"],
        "param": {"top_n": top_n, "hold_days": None},
        "tradableCount": tradable_n,
        "stopRecommended": stop_recommended,
        "stopNote": stop_note or None,
        "picks": picks[:(top_n or 10)],
    }


def _check(db_path: str, out_dir: str) -> bool:
    """--check：现存导出与库逐位对读（抽查 20 票全根数）+ 池化回测导出核对。"""
    daily_p = os.path.join(out_dir, "daily-k.json")
    if not os.path.exists(daily_p):
        print("[FAIL] 无导出文件：%s" % daily_p)
        return False
    daily = json.load(open(daily_p, encoding="utf-8"))
    bars = daily["bars"]
    conn = sqlite3.connect(db_path)
    # ★ 必须设 row_factory：alpha_verdict_store 的 load_verdict 会 dict(row)，
    #   默认 tuple 会抛 ValueError（被 except 吞掉 → 误报"库里却无记录"）。
    conn.row_factory = sqlite3.Row
    codes = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote ORDER BY code").fetchall()]
    import random
    random.seed(105)
    sample = codes[:: max(1, len(codes) // 20)][:20]
    bad = []
    for code in sample:
        rows = conn.execute(
            "SELECT trade_date, open, close, high, low, volume, amount FROM signal_quote "
            "WHERE code=? ORDER BY trade_date", (code,)).fetchall()
        db_bars = [
            {"date": r[0], "open": r[1], "close": r[2], "high": r[3], "low": r[4],
             "volume": r[5], "amount": r[6]} for r in rows
        ][-MAX_BARS:]
        if json.dumps(db_bars, sort_keys=True) != json.dumps(bars.get(code, []), sort_keys=True):
            bad.append(code)
    # 池化回测导出核对（2026-10-24）：导出的 run_id 必须与库里那条一致，
    # 否则界面会显示一份跟库对不上的战绩 —— 那就又成了"两套说法"。
    pool_p = os.path.join(out_dir, "pool-backtest.json")
    pool_ok = True
    if not os.path.exists(pool_p):
        print("[FAIL] 无导出文件：%s" % pool_p)
        pool_ok = False
    else:
        ex = json.load(open(pool_p, encoding="utf-8"))
        row = conn.execute(
            "SELECT run_id, total_return, sharpe, max_drawdown, "
            "bench_index_return, excess_total_return FROM pool_backtest_run "
            "WHERE direction='new' AND purpose='holdout' ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        if row is None:
            if (ex.get("_meta") or {}).get("runId"):
                print("[FAIL] 池化导出有 runId，库里却无记录")
                pool_ok = False
        else:
            r = ex.get("run") or {}
            if r.get("runId") != row[0]:
                print("[FAIL] 池化导出 runId 不匹配：%s vs 库 %s" % (r.get("runId"), row[0]))
                pool_ok = False
            elif row[1] is not None and r.get("totalReturn") is not None \
                    and abs(float(row[1]) - float(r["totalReturn"])) > 1e-12:
                print("[FAIL] 池化导出 totalReturn 与库不一致")
                pool_ok = False
            else:
                # 基准字段也要逐位对（甲方要求必须有基准，导出与库不能分家）
                for key, dbv in (("benchIndexReturn", row[4]),
                                 ("excessTotalReturn", row[5])):
                    got = r.get(key)
                    if dbv is None and got is None:
                        continue
                    if dbv is None or got is None:
                        print("[FAIL] 池化导出 %s 与库不一致：导出=%s 库=%s"
                              % (key, got, dbv))
                        pool_ok = False
                    elif abs(float(dbv) - float(got)) > 1e-12:
                        print("[FAIL] 池化导出 %s 与库不一致：%s vs %s" % (key, got, dbv))
                        pool_ok = False
        # alpha 判决段也要对读：导出的判决必须与库里的那条一致
        # （界面头牌第二/三行直接读它 ⇒ 导出与库分家就是两套说法）
        try:
            from quant.signals import alpha_verdict_store as avs
            arow = avs.load_verdict(conn, "new", "2026-01-05", "2026-10-23")
        except Exception:                               # noqa: BLE001
            arow = None
        aexp = (ex.get("alpha") or {})
        if arow is None:
            if aexp:
                print("[FAIL] 池化导出有 alpha 判决，库里却无记录")
                pool_ok = False
        elif not aexp:
            print("[FAIL] 库里有 alpha 判决，导出却没有（界面头牌会缺第三层基准）")
            pool_ok = False
        else:
            for key, dbcol in (("t2Advantage", "t2_advantage"),
                               ("t2Percentile", "t2_percentile"),
                               ("t1ZeroRatio", "t1_zero_ratio"),
                               ("t5MarketBeta", "t5_market_beta"),
                               ("t3AvgWeight", "t3_avg_weight")):
                dbv = arow.get(dbcol)
                got = aexp.get(key)
                if dbv is None and got is None:
                    continue
                if dbv is None or got is None:
                    print("[FAIL] alpha 导出 %s 与库不一致：导出=%s 库=%s"
                          % (key, got, dbv))
                    pool_ok = False
                elif abs(float(dbv) - float(got)) > 1e-12:
                    print("[FAIL] alpha 导出 %s 与库不一致：%s vs %s"
                          % (key, got, dbv))
                    pool_ok = False
            if aexp.get("verdictId") != arow.get("verdict_id"):
                print("[FAIL] alpha 导出 verdictId 不匹配：%s vs 库 %s"
                      % (aexp.get("verdictId"), arow.get("verdict_id")))
                pool_ok = False
    conn.close()
    if bad:
        print("[FAIL] 与库不一致：%s" % bad)
        return False
    print("[PASS] 抽查 %d 票逐位一致（asOf=%s, codes=%d）"
          % (len(sample), daily["_meta"]["asOf"], daily["_meta"]["codes"]))
    if pool_ok:
        print("[PASS] 池化回测导出与库一致")
    return pool_ok


def _export_self_heal_only() -> int:
    """只刷新 self_heal.json（不重导 daily-k 等大件）。

    【2026-12-16 修】日更链里 export_online 排在 accuracy / selection_accuracy / backup 之前，
    全量导出时自愈卡读到的永远是**上一天的备份、上一天的荐股成绩**（页面看起来像没更新）。
    orchestrator 在 backup 之后补跑这一步，用最新库表和备份目录覆盖 self_heal.json。
    """
    if not os.path.exists(DB):
        print("[WARN] 无库文件，跳过自愈导出（%s）" % DB)
        return 0
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    try:
        data = _export_self_heal(conn)
    finally:
        conn.close()
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    for d in (OUT_CAiyuan, OUT_DEPLOY):
        if d == OUT_DEPLOY and not DEPLOY_WRITE:
            continue
        try:
            os.makedirs(d, exist_ok=True)
            tmp = os.path.join(d, "self_heal.json.tmp")
            with open(tmp, "wb") as f:
                f.write(blob)
            os.replace(tmp, os.path.join(d, "self_heal.json"))
        except OSError as e:
            print("[WARN] 自愈导出写失败 %s：%s" % (d, e))
    g = data.get("gate") or {}
    print("[OK] 自愈状态导出：%s（gate=%s，备份最新=%s）"
          % (data["_meta"]["exportedAt"], g.get("date") or "无",
             (data.get("backups") or [{}])[0].get("file", "无")))
    return 0


def main(argv: list[str]) -> int:
    if "--self-heal-only" in argv:
        return _export_self_heal_only()
    if "--check" in argv:
        return 0 if _check(DB, OUT_CAiyuan) else 1
    if not os.path.exists(DB):
        print("[WARN] 无库文件，跳过导出（%s）" % DB)
        return 0
    info = _export(DB, OUT_CAiyuan)
    print("[OK] 仓内导出：%s（%d 票, asOf=%s）" % (info["daily"], info["codes"], info["asOf"]))
    print("[OK] 池化回测导出：%s（run=%s）" % (info["poolBacktest"], info.get("poolRunId") or "无"))
    if DEPLOY_WRITE:
        try:
            _export(DB, OUT_DEPLOY)
            print("[OK] 部署位导出：%s" % OUT_DEPLOY)
        except OSError as e:
            print("[WARN] 部署位写失败（不影响本机链路）：%s" % e)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
