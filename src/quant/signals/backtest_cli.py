# -*- coding: utf-8 -*-
"""信号层回测 · 命令行实现（qs.py 里的 signal-backtest 子命令）。

  python qs.py signal-backtest                        # 跑最近约 120 个交易日的回测（默认持有 10 个交易日）
  python qs.py signal-backtest --start 2026-01-01 --end 2026-09-30
  python qs.py signal-backtest --hold 15 --top-n 5    # 持有 15 个交易日、每日取前 5
  python qs.py signal-backtest --action show          # 只看最近一次回测汇总，不重算
  python qs.py signal-backtest --action picks         # 看最近一次回测的逐笔明细
  python qs.py signal-backtest --action list          # 看最近的几次回测
  python qs.py signal-backtest --json                 # 机器可读输出（跑回测时）

约定与项目其它子命令一致：返回退出码（0 正常 / 2 用法或日期不对），不自己 sys.exit()。
"""

from __future__ import annotations

import json
import os
import sys
from argparse import Namespace
from typing import Dict, List

# 同目录挂进搜索路径，与 signal_cli.py 一致。
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import signal_env
import signal_pipeline as sp
import backtest_core as bt
import signal_store as store

LINE = "-" * 78


def _pad(text: str, width: int) -> str:
    shown = sum(2 if ord(ch) > 0x2E80 else 1 for ch in str(text))
    return str(text) + " " * max(0, width - shown)


def _clip(text: str, width: int) -> str:
    text = str(text or "")
    out, shown = "", 0
    for ch in text:
        w = 2 if ord(ch) > 0x2E80 else 1
        if shown + w > width:
            return out + "…"
        out += ch
        shown += w
    return out


def _num(value, spec="%.2f"):
    return "-" if value is None else spec % float(value)


def _print_bias(bias_json) -> None:
    """打印偏差披露（#11 零滑点 / #12 涨跌停不重放 / #14 幸存者偏差）。

    老记录没有这一列就明说"未记录"，而不是跳过 —— 跳过会让人以为没有缺口。
    """
    import json as _json
    print(LINE)
    if not bias_json:
        print("偏差披露  : 未记录（老记录，生成于本项落地之前）")
        print("            ⇒ 默认按「零滑点 + 涨跌停未重放 + 幸存者偏差未处理」理解")
        return
    try:
        d = _json.loads(str(bias_json))
    except (ValueError, TypeError):
        print("偏差披露  : 记录损坏，按最坏情况理解（零滑点 / 涨跌停未重放 / 幸存者未处理）")
        return
    print("偏差披露  : %s" % d.get("verdict", ""))
    gaps = d.get("hardGaps") or []
    print("            缺口 %s" % ("、".join(gaps) if gaps else "无"))
    for key, label in (("slippage", "滑点"), ("limitMove", "涨跌停"),
                       ("survivorship", "幸存者"), ("cost", "成本")):
        item = d.get(key) or {}
        mark = ("已建模" if item.get("modeled") else
                "已处理" if item.get("handled") else "缺口")
        print("            %-5s %s · %s" % (label, mark,
                                          str(item.get("note") or "")[:70]))
    print("            %s" % str(d.get("summary") or "")[:100])


def _print_no_complete_run(conn) -> None:
    """没有**完整** run 时说什么（2026-10-26 巡检 #6）。

    以前这里只有一句"还没有落过库的回测记录" —— 而库里明明有 14 条。那句话是假话：
    有的是记录，缺的是**能当结论的记录**。两种情况必须分开说，否则人会以为是空库。
    """
    rows = conn.execute(
        "SELECT run_id, sample_count, incomplete_reason FROM signal_backtest_run "
        "ORDER BY end_date DESC, created_at DESC LIMIT 3").fetchall()
    if not rows:
        print("还没有落过库的回测记录。先跑一次：python qs.py signal-backtest")
        return
    print("库里有回测记录，但**没有一条是完整的**（样本≥%d 且年化/总收益/最大回撤齐全）。"
          % bt.MIN_SAMPLES_FOR_CONCLUSION)
    print("最新几条不完整的原因：")
    for r in rows:
        print("  %-28s %4s 笔 · %s" % (r[0], _row_get(r, "sample_count", "?"),
                                       _row_get(r, "incomplete_reason", "未判")))
    print("⇒ 这些只能当探索性留痕，不能当结论。补跑一次完整回测：python qs.py signal-backtest")


def _row_get(row, key: str, default):
    """sqlite3.Row 安全取列：老库没有这一列时返回默认值，不抛异常。"""
    try:
        return row[key]
    except (IndexError, KeyError):
        return default


def _payload(result: bt.BacktestResult) -> dict:
    return {
        "run_id": result.run_id, "start_date": result.start_date,
        "end_date": result.end_date, "reused": result.reused,
        "sample_count": result.sample_count, "win_count": result.win_count,
        "win_rate": result.win_rate, "avg_return": result.avg_return,
        "median_return": result.median_return,
        "win_count_net": result.win_count_net, "win_rate_net": result.win_rate_net,
        "avg_return_net": result.avg_return_net,
        "median_return_net": result.median_return_net,
        "round_trip_fee": result.round_trip_fee, "use_regime": result.use_regime,
        "best": {"return_pct": result.best_return, "code": result.best_code,
                 "date": result.best_date} if result.best_return is not None else None,
        "worst": {"return_pct": result.worst_return, "code": result.worst_code,
                  "date": result.worst_date} if result.worst_return is not None else None,
        "pending_count": result.pending_count, "pool_source": result.pool_source,
        "source_order": result.source_order,
        # 统一指标（第五批）：等权组合口径。数学上无定义时落 null（不编数）。
        "annual_return": bt._nan_to_none(getattr(result, "annual_return", None)),
        "sharpe": bt._nan_to_none(getattr(result, "sharpe", None)),
        "turnover_total": bt._nan_to_none(getattr(result, "turnover_total", None)),
        "turnover_annual": bt._nan_to_none(getattr(result, "turnover_annual", None)),
        "total_return": bt._nan_to_none(getattr(result, "total_return", None)),
        "max_drawdown": bt._nan_to_none(getattr(result, "max_drawdown", None)),
        "win_rate_daily": bt._nan_to_none(getattr(result, "win_rate_daily", None)),
        "n_days": getattr(result, "n_days", 0),
        "metrics_check": getattr(result, "metrics_check", None),
        "picks": result.picks,
    }


def _print_header(result: bt.BacktestResult) -> None:
    print("量化系统 · 信号层回测 %s" % bt.BACKTEST_VERSION)
    print(LINE)
    print("区间       : %s ~ %s" % (result.start_date, result.end_date))
    print("标的池来源 : %s" % result.pool_source)
    print("行情源顺序 : %s" % result.source_order)
    print("方向口径   : %s" % ("市场状态自适应（regime）" if result.use_regime
                              else "纯默认方向（纯反转）"))
    print("双边费率   : %.2f%%（一次完整交易：买+卖）" % ((result.round_trip_fee or 0.0) * 100.0))
    print("运行编号   : %s%s" % (result.run_id, "（复用已有记录，未重复落库）" if result.reused else ""))
    print(LINE)


def _fmt_num(v, fmt="%.2f", scale=1.0) -> str:
    """把指标格式化成字串；None / NaN / ±inf → "-"（数学上无定义时不编数）。"""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return "-"
    if f != f or f in (float("inf"), float("-inf")):
        return "-"
    return fmt % (f * scale)


def _review_line(raw: dict) -> str:
    """把独立复核结论压成一行。实现只有一份（metrics_check.review_summary_line）。"""
    try:
        from quant.core.metrics_check import review_summary_line
        return review_summary_line(raw)
    except Exception:               # noqa: BLE001  复核模块不可用不该把 CLI 搞挂
        return "独立指标复核：结论未能格式化（见 logs/）"


def _print_summary(result: bt.BacktestResult) -> None:
    fee_pct = (result.round_trip_fee or 0.0) * 100.0
    print("样本（已结算）: %d 笔" % result.sample_count)
    print("上涨笔数      : %d 笔（毛）" % result.win_count)
    # 【2026-10-26 #48】胜率后面必须紧贴样本门控 —— 1 笔 100% 与 800 笔 60%
    # 在页面上长得一样，人不数分母，只记那个百分数。
    try:
        import sample_gate as _sg
        _g = _sg.gate(result.sample_count)
        if _g["level"] != _sg.LEVEL_OK:
            print("样本          : %d 个已结算 —— %s" % (_g["n"], _g["note"]))
    except Exception:                    # noqa: BLE001
        pass
    print("胜率          : %.1f%%（毛） / %.1f%%（净，扣 %.2f%% 双边）"
          % (result.win_rate * 100.0, result.win_rate_net * 100.0, fee_pct))
    print("平均持有期收益: %.2f%%（毛） / %.2f%%（净）"
          % (result.avg_return, result.avg_return_net))
    print("中位持有期收益: %.2f%%（毛） / %.2f%%（净）"
          % (result.median_return, result.median_return_net))
    if result.best_return is not None:
        print("最好一笔      : %.2f%%（%s %s，信号日 %s）"
              % (result.best_return, result.best_code, result.best_date, result.best_date))
    if result.worst_return is not None:
        print("最差一笔      : %.2f%%（%s %s）" % (result.worst_return,
                                                  result.worst_code, result.worst_date))
    print("未结算（历史不足）: %d 笔" % result.pending_count)
    print("组合口径      : 总收益 %s / 年化 %s / 回撤 %s / 夏普 %s"
          % (_fmt_num(getattr(result, "total_return", None), "%.2f%%", 100.0),
             _fmt_num(getattr(result, "annual_return", None), "%.2f%%", 100.0),
             _fmt_num(getattr(result, "max_drawdown", None), "%.2f%%", 100.0),
             _fmt_num(getattr(result, "sharpe", None))))
    print("                胜率 %s / 总换手 %s / 年化换手 %s / %s 个交易日"
          % (_fmt_num(getattr(result, "win_rate_daily", None), "%.2f%%", 100.0),
             _fmt_num(getattr(result, "turnover_total", None)),
             _fmt_num(getattr(result, "turnover_annual", None), "%.1f"),
             getattr(result, "n_days", 0)))
    print("说明：毛收益=纯价格涨幅、不含任何成本；净收益=毛收益 − 双边 %.2f%%；"
          "胜率=持有 %d 个交易日后收益>0 的候选占比；口径与当日信号完全一致"
          % (fee_pct, result.hold_days))
    print("      「组合口径」那两行是**另一套口径**：把逐笔聚合成等权组合净值曲线"
          "（每个信号日入选的 top%d 只等权持有 %d 个交易日，仓位 = 在仓票数 ÷ "
          "(top%d×%d)），九项指标都从那条曲线算。"
          % (result.top_n, result.hold_days, result.top_n, result.hold_days))
    print("      「-」表示该项数学上无定义（样本不足 / 零波动），不是 0。")
    raw = getattr(result, "metrics_check", None)
    if isinstance(raw, dict) and raw:
        print("      %s" % _review_line(raw))


def _print_picks(picks: List[Dict], limit=None) -> None:
    show = picks if not limit else picks[: int(limit)]
    print("%s %s %s %s %s %s %s %s" % (_pad("信号日", 12), _pad("代码", 8),
                                       _pad("名称", 14), _pad("进场价", 9),
                                       _pad("结算价", 9), _pad("结算日", 12),
                                       _pad("收益%", 9), _pad("结果", 6)))
    for p in show:
        if p["return_pct"] is None:
            print("%s %s %s %s %s %s %s %s" % (
                _pad(p["trade_date"], 12), _pad(p["code"], 8),
                _pad(_clip(p.get("name") or "", 12), 14), _pad(_num(p.get("close")), 9),
                "-", "-", "-", _clip(p.get("note") or "未结算", 12)))
        else:
            print("%s %s %s %s %s %s %s %s" % (
                _pad(p["trade_date"], 12), _pad(p["code"], 8),
                _pad(_clip(p.get("name") or "", 12), 14), _pad(_num(p.get("close")), 9),
                _pad(_num(p.get("hold_close")), 9), _pad(p.get("hold_date") or "-", 12),
                _pad(_num(p.get("return_pct")), 9),
                _pad("选对" if p.get("hit") else "未兑现", 6)))


def _conn():
    cfg = signal_env.load_cfg()
    conn = store.connect(signal_env.resolve_db(cfg))
    bt._init_schema(conn)          # 库还没建过表时，show/list/picks 不该崩
    return conn


def _run_canonical(args: Namespace) -> int:
    """`--action run` 的现口径：canonical 回测（单票 + 策略 + 两道守卫）。

    区间默认值按用途给（这点很重要）：
      · purpose=design（默认）→ 右端默认 **2025-12-31**（设计段终点），绝不偷偷
        滑进 holdout 段；要看留出段必须显式 `--purpose holdout`。
    """
    import canonical_backtest as cb
    from quant.core import holdout_guard as hg

    purpose = str(getattr(args, "purpose", None) or hg.PURPOSE_DESIGN).strip().lower()
    cfg = signal_env.load_cfg()
    pool = signal_env.pool_codes(cfg, getattr(args, "pool", None)) or []
    code = str(getattr(args, "code", None) or (pool[0] if pool else "600519"))

    conn = _conn()
    try:
        if getattr(args, "end", None):
            end = str(args.end)
        elif purpose == hg.PURPOSE_HOLDOUT:
            days = bt.trading_days_between(conn, "1990-01-01", "2099-12-31")
            end = days[-1] if days else hg.DESIGN_END
        else:
            end = hg.DESIGN_END
        if getattr(args, "start", None):
            start = str(args.start)
        else:
            days = bt.trading_days_between(conn, "1990-01-01", end)
            start = days[-121] if len(days) > 121 else (days[0] if days else end)
    finally:
        conn.close()

    got = cb.load_bars(code, start, end, purpose=purpose,
                       source_order=(getattr(args, "source", None) or "").split(",")
                       if getattr(args, "source", None) else None)
    bars = got["bars"]
    if not bars:
        print("[回测] %s 在 %s ~ %s 取不到历史行情：%s"
              % (code, start, end, "、".join(got["failures"][:3]) or "无数据"))
        return 2

    res = cb.run_backtest(bars, None, code=code, start_date=start, end_date=end,
                          purpose=purpose)
    if bool(getattr(args, "json", False)):
        print(json.dumps(res.to_dict(), ensure_ascii=False, indent=2))
        return 0

    print(LINE)
    print("canonical 回测（引擎：%s · sha1 %s）" % (cb.CANONICAL_ENGINE, res.engine_sha1))
    print("标的 %s · 区间 %s ~ %s · 用途 %s%s"
          % (code, res.start_date, res.end_date, res.purpose,
             "（已使用 holdout 段）" if res.holdout_used else ""))
    print(LINE)
    m = res.metrics
    print("  总收益 %+8.2f%%   精确年化 %+8.2f%%   最大回撤 %6.2f%%   夏普 %6.2f"
          % ((m.get("total_return") or 0) * 100, (m.get("annual_return") or 0) * 100,
             (m.get("max_drawdown") or 0) * 100, m.get("sharpe") or 0))
    print("  日胜率 %+8.2f%%   总换手 %8.2f     年化换手 %6.2f     交易日 %d"
          % ((m.get("win_rate") or 0) * 100, m.get("turnover_total") or 0,
             m.get("turnover_annual") or 0, int(m.get("n_days") or 0)))
    sp = res.slippage
    if sp.get("applied"):
        am = sp["metrics"]
        print("  滑点 %gbp 调整后：总收益 %+8.2f%%（差 %+8.4f%%），成本 %.2f 元"
              % (sp["bps"], (am.get("total_return") or 0) * 100,
                 (sp["delta"].get("total_return") or 0) * 100,
                 am.get("total_cost") or 0))
    else:
        print("  滑点：%s" % sp.get("reason", "未标定（bps=0）"))
    print("  独立复算：%s" % ("✅ PASS %d 项" % res.check["compared"] if res.check.get("ok")
                              else "❌ FAIL · %s" % res.check.get("detail")))
    print("  账本：%s 条事件（run_id %s）%s"
          % (res.ledger.get("events", 0), res.run_id,
             "，复用已有" if res.ledger.get("reused") else ""))
    if res.report_path:
        print("  报告：%s" % os.path.relpath(res.report_path, str(signal_env.PROJECT_ROOT)))
    # 注意：CanonicalResult 不把 final_weight 暴露成属性（只在 to_dict 里给），
    # 末仓位取自 res.weights 末行；空仓时给 0.0。
    _fw = float(res.weights.iloc[-1]) if len(res.weights) else 0.0
    print("  成交 %d 笔，末仓位 %.4f" % (len(res.trades), _fw))
    return 0 if res.check.get("ok") else 1


def cmd_backtest(args: Namespace) -> int:
    action = str(getattr(args, "action", None) or "run").strip().lower()
    want_json = bool(getattr(args, "json", False))
    try:
        if action in ("run", "r", ""):
            # 2026-10-20（任务卡 102 活1）：run 不再走本模块的短样本回测，
            # 改走 canonical 唯一入口 —— 研究线引擎 + 滑点 + 独立复算 + 账本。
            # 老引擎仍是可调用的（发 DeprecationWarning），但 CLI 这一层不再提供。
            return _run_canonical(args)

        if action in ("show", "s"):
            conn = _conn()
            try:
                # 【2026-10-26 巡检 #6】展示"最新一次回测"只认完整 run。原来取最新一条，
                # 于是最新的零样本空跑 / 指标全空的半成品会顶在"结论"的位置上。
                run = bt.latest_complete_run(conn)
                if run is None:
                    _print_no_complete_run(conn)
                    return 2
                result = bt.BacktestResult(
                    run_id=run["run_id"], start_date=run["start_date"],
                    end_date=run["end_date"], reused=False,
                    sample_count=run["sample_count"], win_count=run["win_count"],
                    win_rate=run["win_rate"], avg_return=run["avg_return"],
                    median_return=run["median_return"], best_return=run["best_return"],
                    best_code=run["best_code"], best_date=run["best_date"],
                    worst_return=run["worst_return"], worst_code=run["worst_code"],
                    worst_date=run["worst_date"], pending_count=run["pending_count"],
                    hold_days=run["hold_days"], top_n=run["top_n"],
                    fingerprint=run["fingerprint"],
                    # 老记录可能没有净口径列，取不到就用 0
                    win_count_net=_row_get(run, "win_count_net", 0),
                    win_rate_net=_row_get(run, "win_rate_net", 0.0),
                    avg_return_net=_row_get(run, "avg_return_net", 0.0),
                    median_return_net=_row_get(run, "median_return_net", 0.0),
                    round_trip_fee=_row_get(run, "round_trip_fee", 0.0),
                    use_regime=bool(_row_get(run, "use_regime", 1)),
                    # 统一指标（第五批）：老库/老记录可能没有这几列 → 取不到给 None，
                    # 打印时显示「-」，不硬凑 0。
                    annual_return=_row_get(run, "annual_return", None),
                    sharpe=_row_get(run, "sharpe", None),
                    turnover_total=_row_get(run, "turnover_total", None),
                    turnover_annual=_row_get(run, "turnover_annual", None),
                    total_return=_row_get(run, "total_return", None),
                    max_drawdown=_row_get(run, "max_drawdown", None),
                    win_rate_daily=_row_get(run, "win_rate_daily", None),
                    n_days=_row_get(run, "n_days", 0),
                    config_fingerprint=run["config_fingerprint"],
                    pool_source=run["pool_source"], source_order=run["source_order"],
                    note=run["note"])
                _print_header(result)
                _print_summary(result)
                # 【#11/#12/#14】把"这组数字少算了什么"打在最后，跟着结论一起看。
                _print_bias(_row_get(run, "bias_json", ""))
                return 0
            finally:
                conn.close()

        if action in ("picks", "p"):
            conn = _conn()
            try:
                run = bt.latest_complete_run(conn)   # 同上：不完整 run 的逐笔明细不充当最新结论
                if run is None:
                    _print_no_complete_run(conn)
                    return 2
                rows = [dict(r) for r in bt.run_picks(conn, run["run_id"],
                                                      getattr(args, "limit", None))]
                print("量化系统 · 信号层回测（已落库记录 %s）" % run["run_id"])
                print(LINE)
                _print_picks(rows, getattr(args, "limit", None))
                print(LINE)
                try:
                    import sample_gate as _sg
                    print("合计 %d 笔；%s" % (
                        len(rows), _sg.line(run["sample_count"],
                                            int(run["win_rate"] * run["sample_count"])))) 
                except Exception:        # noqa: BLE001
                    print("合计 %d 笔；已结算 %d 笔，胜率 %.1f%%"
                          % (len(rows), run["sample_count"], run["win_rate"] * 100.0))
                return 0
            finally:
                conn.close()

        if action in ("list", "l"):
            conn = _conn()
            try:
                runs = bt.recent_runs(conn, int(getattr(args, "limit", None) or 10))
                if not runs:
                    print("还没有落过库的回测记录。")
                    return 2
                print("%s %s %s %s %s %s %s %s %s" % (_pad("区间", 24), _pad("运行编号", 26),
                                                   _pad("样本", 6), _pad("完整", 8),
                                                   _pad("胜率毛", 8), _pad("收益毛", 9),
                                                   _pad("收益净", 9), _pad("未结算", 8), "参数"))
                for run in runs:
                    # 【2026-10-26 巡检 #6】"完整"列不是装饰：不完整的 run 只能当探索性留痕，
                    # 明细列（胜率/收益）照旧显示，但每行都带着"别当结论"的标记。
                    flag = int(_row_get(run, "is_complete", 0) or 0)
                    print("%s %s %s %s %s %s %s %s %s" % (
                        _pad("%s~%s" % (run["start_date"], run["end_date"]), 24),
                        _pad(run["run_id"], 26),
                        _pad(str(run["sample_count"]), 6),
                        _pad("✓" if flag else "✗", 8),
                        _pad("%.1f%%" % (run["win_rate"] * 100.0), 8),
                        _pad("%.2f%%" % run["avg_return"], 9),
                        _pad("%.2f%%" % _row_get(run, "avg_return_net", run["avg_return"]), 9),
                        _pad(str(run["pending_count"]), 8),
                        "top%d/持%d日/%s/%s" % (
                            run["top_n"], run["hold_days"], run["pool_source"],
                            "自适应" if _row_get(run, "use_regime", 1) else "纯反转")))
                bad = [r for r in runs if not int(_row_get(r, "is_complete", 0) or 0)]
                if bad:
                    print("  注：%d 条不完整（✗），不可当结论 —— 理由见 `--action list` 下方或 "
                          "signal_backtest_run.incomplete_reason" % len(bad))
                    for r in bad[:3]:
                        print("    %s · %s" % (r["run_id"], _row_get(r, "incomplete_reason", "未判")))
                return 0
            finally:
                conn.close()

        print("signal-backtest 只支持 --action run / show / picks / list，收到的是：%s" % action)
        return 2
    except (bt.BacktestError, sp.NotTradeDateError, sp.SignalError) as exc:
        print("[信号层回测] %s" % exc)
        return 2
