#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""freshness_gate.py —— 数据新鲜度闸门（P0-4④，2026-10-23；v2 2026-10-24 甲方审计整改）

v2 修的四个洞（甲方 2026-10-24 审计）：
  ① 不再读「不存在的 data/trade_calendar_dates.json + 空 HOLIDAYS」——改读
     仓内权威交易日历 trade_calendar 表（SSE, is_open=1）。节假日不再被当成应更新日。
  ② daily 判绿不再只看「logs/daily_YYYYMMDD.log 存在」——改看 result.txt 且
     必须有 SIGNAL=OK（日志写了 ≠ 信号产了；0 票充今日 / FAIL 充数都抓得住）。
  ③ 新增 signal_quote 源：直接查库里最近交易日的落库行数——「数据是不是新的」
     以库为准，不以日志为准。
  ④ 加 --date 参数（测试用）：可指定「今天」，否则用真今天。构造节假日/断供场景可复现。
  ⑤ 【2026-11-04 P0】① 从「行数闸门」升级为**有效性校验**：不看 signal_quote 有几行，
     改看「当日 close 非空行数 / 决策 run 的 tradable=1 行数」是否 >= 阈值；
     判据统一在 src/quant/signals/signal_health.py（orchestrator 用同一份）。
     起因：278 行 close 全空的盘前空壳 run 也判绿，日更整体假绿。

数据停更不再静默：各源「截至哪天」vs 最近交易日，超线 exit 1。
读不到的源如实记 absent（缺席不是红，但也不冒充绿）。

用法：
  .venv/Scripts/python.exe tools/freshness_gate.py            # 退出码 0/1
  ... --json data/freshness_report.json                       # 另存报告
  ... --date 2026-02-10                                       # 指定「今天」（春节测试）
挂两处：scripts/orchestrator.py 的 FRESH 步骤（日更后体检，唯一入口）；
check-all 巡检第 8 项。
"""
import json
import re
import sqlite3
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOGS = ROOT / "logs"
DB = ROOT / "data" / "quant_data.db"

# 兼容保留：旧的 JSON 导出日历若在仍作第二优先（SQLite 真日历为主）
CAL_FILE = ROOT / "data" / "trade_calendar_dates.json"

# 回测 holdout 锁仓终点 = 判定日（data/regime_budget.json: verdict_date）。
# 判定日前 signal_backtest_run 不可在不破坏样本外完整性的前提下刷新——
# 这是「预期态」而非「故障」。期间回测陈旧只记 acknowledged，不触发 fail/page；
# 过了判定日仍陈旧，才恢复为真实故障（红）。
# 从 regime_budget.json 动态读取，与权威配置单一来源；读不到退回硬编码 2027-01-14。
try:
    _rb = json.loads((ROOT / "data" / "regime_budget.json").read_text(encoding="utf-8"))
    BACKTEST_HOLDOUT_UNTIL = date.fromisoformat(str(_rb.get("verdict_date", "2027-01-14")))
except Exception:
    BACKTEST_HOLDOUT_UNTIL = date(2027, 1, 14)


def load_calendar() -> set | None:
    """权威交易日历：trade_calendar 表（SSE, is_open=1）。
    ★ v2：此前读一个不存在的 JSON + 空 HOLIDAYS 集合，国庆春节全被当成应更新日（误报红）。"""
    try:
        conn = sqlite3.connect(DB)
        rows = conn.execute(
            "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1"
        ).fetchall()
        conn.close()
        if rows:
            return {r[0] for r in rows}
    except Exception:
        pass
    try:
        d = json.loads(CAL_FILE.read_text(encoding="utf-8"))
        return set(d["dates"])
    except Exception:
        return None  # 双双缺席：退回 weekday 兜底（报告里如实标注 calendarSource）


def last_trading_day(cal, today=None):
    d = today or date.today()
    for _ in range(30):
        iso = d.isoformat()
        if cal:
            if iso in cal:
                return iso
        else:
            if d.weekday() < 5:  # 兜底：无日历只跳周末，节假日会误报（报告标注 fallback）
                return iso
        d -= timedelta(days=1)
    return None


def main():
    import argparse
    ap = argparse.ArgumentParser(description="数据新鲜度闸门")
    ap.add_argument("--date", default=None, help="把「今天」指定为某日 YYYY-MM-DD（测试用）")
    ap.add_argument("--json", default=None, help="报告另存路径")
    a = ap.parse_args()

    today = date.fromisoformat(a.date) if a.date else date.today()
    cal = load_calendar()
    expect = last_trading_day(cal, today)

    # ★ v3（2026-10-26 巡检）：日更闸门要区分「还没到产数时间」和「产数失败」。
    #   原先 expect 一律取「最近交易日」——于是**每个交易日 00:00~17:00 必假红**
    #   （今天的行情/信号根本还没生成，日更 17:00 才跑）。
    #   实测：2026-10-26 00:12 巡检 8 项里这一项红，报「最近台账 2026-10-25 落后于最近交易日」，
    #   而那天数据本身完全正常。
    #   处置：若「今天」是交易日且当前时刻还没过日更窗口（17:30），expect 退回**上一个交易日**；
    #   过了 17:30 才要求今天的数据 —— 既不假红，也不会掩盖当天日更失败。
    #   `--date` 传参时（构造测试）不做时间判断，保证可复现。
    expect_basis = 'daily-window'
    if not a.date and cal:
        now = datetime.now()
        if today.isoformat() in cal and (now.hour, now.minute) < (17, 30):
            prev = last_trading_day(cal, today - timedelta(days=1))
            if prev:
                expect = prev
                expect_basis = 'before-daily-cutoff(17:30)'
    
    report = {
        "checkedAt": datetime.now().isoformat(timespec="minutes"),
        "expectedTradingDay": expect,
        "expectBasis": expect_basis,
        "calendarSource": "trade_calendar(sqlite)" if cal else "weekday-fallback(无日历,节假日会误报)",
        "sources": {},
    }
    fail = False

    # ① 信号**有效性**：★ 2026-11-04 P0 —— 从「行数闸门」改为「有效性校验」。
    #    旧判据只看 signal_quote 有没有行：2026-11-04 盘前落库的 278 行 close 全空、
    #    tradable 全 0（untradable_code=NO_DATA）照样判绿，日更整体假绿。
    #    判据统一收在 src/quant/signals/signal_health.py（orchestrator 用同一份，禁止两套口径）：
    #      当日 close 非空行数 >= 阈值 且 决策 run tradable=1 行数 >= 阈值，
    #      【2026-11-05】阈值分母改为**意图池**（signal_run.pool_intent_count，本应取到），
    #      不再是落库行数（那是自我指涉，池子缩水时阈值跟着缩）；另加意图池绝对下限与
    #      日间缩水检查。旧 run 缺该字段时 legacy 降级并判红，不静默放行。
    #      依据见 signal_health 模块头注。
    sq = {"asOf": None, "rows": 0, "closeRows": 0, "tradable": 0, "threshold": 0,
          "poolIntentCount": None, "intentThreshold": 0, "thresholdBasis": "",
          "legacy": False, "prevTradeDate": None, "prevIntentCount": None,
          "shrinkRatio": None, "minIntentFloor": None,
          "runId": None, "ok": None, "absent": True, "note": ""}
    try:
        conn = sqlite3.connect(DB)
        conn.row_factory = sqlite3.Row          # latest_run 按列名取字段，裸连接默认 tuple
        try:
            _sig = str(ROOT / "src" / "quant" / "signals")
            if _sig not in sys.path:
                sys.path.insert(0, _sig)
            import signal_env
            signal_env.ensure_paths()
            import signal_health
            res = (signal_health.evaluate(conn, expect) if expect else
                   {"ok": False, "reasons": ["没有可判定的交易日（日历缺席）"],
                    "quoteRows": 0, "quoteCloseRows": 0, "tradable": 0,
                    "threshold": 0, "runId": None})
            latest = conn.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
        finally:
            conn.close()
        sq["absent"] = False
        sq["rows"] = int(res.get("quoteRows") or 0)
        sq["closeRows"] = int(res.get("quoteCloseRows") or 0)
        sq["tradable"] = int(res.get("tradable") or 0)
        sq["threshold"] = int(res.get("threshold") or 0)
        sq["poolIntentCount"] = res.get("poolIntentCount")
        sq["intentThreshold"] = int(res.get("intentThreshold") or 0)
        sq["thresholdBasis"] = res.get("thresholdBasis") or ""
        sq["legacy"] = bool(res.get("legacy"))
        sq["prevTradeDate"] = res.get("prevTradeDate")
        sq["prevIntentCount"] = res.get("prevIntentCount")
        sq["shrinkRatio"] = res.get("shrinkRatio")
        sq["minIntentFloor"] = res.get("minIntentFloor")
        sq["runId"] = res.get("runId")
        sq["nameTable"] = res.get("nameTable")       # 判据④：名称表新鲜度（signal_health 统一口径）
        sq["coverage"] = res.get("coverage")         # 观测项⑤：选股域覆盖率（不判红，只让残池可见）
        sq["quoteCaliber"] = res.get("quoteCaliber")  # 观测项⑥：行情表口径倍数（不判红，只让回填/倾倒可见）
        sq["asOf"] = latest
        sq["ok"] = bool(res.get("ok"))
        if not sq["ok"]:
            sq["note"] = "；".join(res.get("reasons") or ["信号无效（原因未给出）"])
    except Exception as exc:
        # 【2026-11-05】判据起不来 ≠ 数据没问题：必须判红。旧写法只记 note 不改 ok，
        # `sq["ok"] is False` 不成立 → gate 变绿（判据故障被当成通过）。
        sq["absent"] = False
        sq["ok"] = False
        sq["note"] = "signal_health 读不了: " + type(exc).__name__ + ": " + str(exc)[:80]
    report["sources"]["signal_quote"] = sq
    if sq["ok"] is False:
        fail = True

    # ② 日更台账：★ v2 判据（三层，按证据强度降序）——
    #    a) 当日 result.txt 在：必须 SIGNAL=OK（FAIL/SKIP_QUOTE 充数 = 红）；
    #    b) 当日 .log 在但 result 还没写 = 日更进行中（orchestrator 收尾才写 result）：
    #       用 ① 的库行数补证，有数据就不红——否则编排器每天自检必假红；
    #    c) 都不在：看最近一份 result 的日期 >= 最近交易日（周末/节假日看上一交易日）。
    daily_asof = None
    daily_ok = False
    daily_note = ""
    if expect:
        day_compact = expect.replace("-", "")
        res_file = LOGS / ("daily_%s.result.txt" % day_compact)
        log_file = LOGS / ("daily_%s.log" % day_compact)
        if res_file.exists():
            daily_asof = expect
            try:
                content = res_file.read_text(encoding="utf-8", errors="replace")
                daily_ok = "SIGNAL=OK" in content
            except Exception:
                daily_ok = False
            if not daily_ok:
                daily_note = "当日台账在但 SIGNAL 非 OK（FAIL/跳过都算未产数）"
        elif log_file.exists():
            daily_asof = expect
            daily_ok = bool(sq["ok"])
            daily_note = "" if daily_ok else "日更进行中但当日 signal_quote 0 行"
        else:
            results = sorted(p for p in LOGS.glob("daily_*.result.txt")
                             if re.fullmatch(r"daily_\d{8}\.result\.txt", p.name)) if LOGS.is_dir() else []
            if results:
                m = re.search(r"daily_(\d{8})\.result\.txt$", results[-1].name)
                daily_asof = f"{m.group(1)[:4]}-{m.group(1)[4:6]}-{m.group(1)[6:]}" if m else None
                daily_ok = bool(daily_asof and daily_asof >= expect)
                if not daily_ok:
                    daily_note = "最近台账 %s 落后于最近交易日" % daily_asof
            else:
                daily_note = "缺台账"
    report["sources"]["daily"] = {"asOf": daily_asof, "ok": daily_ok,
                                  "absent": daily_asof is None, "note": daily_note}
    if not daily_ok:
        fail = True

    # ②b 回测数据新鲜度（2026-10-26 #8）
    # 【为什么单列】signal_backtest_run 停更过约 6 个交易日，而它是"策略还准不准"的
    #   唯一实证来源。它不更新时，页面上那个回测结论会一直显得"成立"——
    #   因为没人告诉用户"这数是 6 天前的"。回测停更不是慢，是结论过期。
    bt = {"ok": None, "asOf": None, "absent": True, "note": ""}
    try:
        # 这里用**独立连接**：① 段的 conn 已 close（它只为查当日行数开一次）。
        # 复用已关的连接会抛 "Cannot operate on a closed database"，那不叫"回测不新鲜"。
        _c2 = sqlite3.connect(DB)
        try:
            latest_bt = _c2.execute("SELECT MAX(end_date) FROM signal_backtest_run").fetchone()[0]
            n_bt = _c2.execute("SELECT COUNT(*) FROM signal_backtest_run").fetchone()[0]
        finally:
            _c2.close()
        if not latest_bt:
            bt = {"ok": False, "asOf": None, "absent": True, "note": "库里没有任何回测 run"}
        else:
            # 判据：回测区间末日晚于/等于"最近交易日往前数 5 个自然日"即算跟得上
            # （回测本来就是按周跑的，不要求 T+1；允许跨两周=14天不告警，
            #  再久才视为结论过期——2026 全年 holdout 区间被 legacy 凭证锁死，
            #  期间无法在不破坏样本外完整性的前提下产生更新 run，属预期状态）
            bt_ok = bool(expect and str(latest_bt) >= str(expect))
            if not bt_ok:
                try:
                    import datetime as _dt
                    d1 = _dt.date.fromisoformat(str(latest_bt))
                    d2 = _dt.date.fromisoformat(str(expect))
                    bt_ok = (d2 - d1).days <= 14
                except Exception:
                    bt_ok = False
            bt = {"ok": bt_ok, "asOf": latest_bt, "absent": False,
                  "note": ("共 %d 个 run；区间末 %s" % (n_bt, latest_bt)) if n_bt else ""}
            # 判定日前锁仓：陈旧属预期态，标记 acknowledged，不触发 fail/page。
            # （空表 latest_bt 为空走上方 if not latest_bt 分支，仍按真实故障红）
            if (not bt_ok) and today <= BACKTEST_HOLDOUT_UNTIL:
                bt["acknowledged"] = True
                bt["note"] += "；判定日(%s)前回测锁仓，陈旧为预期态，不告警" % BACKTEST_HOLDOUT_UNTIL.isoformat()
    except Exception as e:
        # 【2026-11-13】与 ① 段同一原则：判据起不来 ≠ 数据没问题，必须判红。
        # 旧写法这里留 ok=None，而下面 `bt.get("ok") is False` 对 None 不成立 ⇒ 不 fail
        # ⇒ 闸门照样打印「绿」。读不到回测表（库锁了/表没了/连接坏了）被当成通过，
        # 正是 ① 段注释里写明已经修掉的那类假绿，这一段当时漏了。
        # absent 也改 False：异常是「判不了」，不是「确认缺席」，两者不许混。
        bt = {"ok": False, "asOf": None, "absent": False,
              "note": "查不到 signal_backtest_run：%s: %s" % (type(e).__name__, str(e)[:80])}
    report["sources"]["signal_backtest"] = bt
    if bt.get("ok") is False and not bt.get("acknowledged"):
        fail = True

    # ③ 数据层水位
    #
    # 【2026-10-26 #19 修】原来这一段只"读" data/data_layer_meta.json，没有**任何**流程去写它 ——
    #   于是元信息常年缺席（巡检时看到的 asOf=null），数据停更了也没人知道停在哪天。
    #   现在改成：本闸门本来就把各源的水位算出来了（上面 ① ②），
    #   那就顺手把结论落成元信息 —— 它不再是"另一份独立真相"，而是**每次核算的结果**。
    #   ⚠️ 不伪造：真算不出来（expect 为空 / 两源都 absent）时 asOf 就是 None，照实写。
    meta_file = ROOT / "data" / "data_layer_meta.json"
    sq_asof = (report["sources"].get("signal_quote") or {}).get("asOf")
    daily_asof_v = (report["sources"].get("daily") or {}).get("asOf")
    known = [x for x in (sq_asof, daily_asof_v) if x]
    meta_asof = max(known) if known else None
    meta_payload = {
        "asOf": meta_asof,
        "expectedTradingDay": expect,
        "generatedAt": __import__("datetime").datetime.now().strftime("%Y-%m-%dT%H:%M"),
        "sources": {
            "signal_quote": report["sources"].get("signal_quote"),
            "daily": report["sources"].get("daily"),
        },
        "note": "由 tools/freshness_gate.py 每次核算后覆盖：不是第二份真相，是本次核算的结论。",
    }
    try:
        meta_file.write_text(json.dumps(meta_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Exception:
        pass          # 写不进去不影响本次判定（但下一次 E17 会因此继续报缺席）
    meta_ok = bool(meta_asof and expect and str(meta_asof) >= expect)
    report["sources"]["meta"] = {"asOf": meta_asof, "ok": meta_ok, "absent": meta_asof is None}

    out = json.dumps(report, ensure_ascii=False, indent=2)
    print(out)
    (ROOT / "data" / "freshness_report.json").write_text(out + "\n", encoding="utf-8")
    if a.json:
        Path(a.json).write_text(out + "\n", encoding="utf-8")

    # ④ 池注册表顺带刷新（2026-10-26 C-1）
    #
    # 【为什么要在这里做】池注册表的口径来自 signal_quote 的最近信号日 —— 与本闸门
    #   ① 段读的是同一张表、同一个日期。既然已经连上库、已经知道"最新是哪天"，
    #   就没有理由让注册表停在旧日期上（那正是 E19 要报的"口径漂移"）。
    #   ⚠️ 失败不影响本闸门结论：注册表挂了要告警，但不该把"数据是新的"判成红。
    try:
        _src = str(ROOT / "src")
        if _src not in sys.path:
            sys.path.insert(0, _src)
        from quant.data import pool_registry as _pr          # noqa: E402
        _c = sqlite3.connect(DB)
        try:
            _pr.build(_c, write=True)
            _reg = _pr.to_json(_c, str(ROOT / "data" / "pool_registry.json"))
            _probs = _reg.get("consistency") or []
            print("[freshness-gate] 池注册表已刷新：%s%s"
                  % (_reg.get("summary"),
                     "；不一致 %d 处" % len(_probs) if _probs else "；自洽"), file=sys.stderr)
        finally:
            _c.close()
    except Exception as _e:                                  # noqa: BLE001
        print("[freshness-gate] 池注册表刷新失败（不影响新鲜度结论）：%s: %s"
              % (type(_e).__name__, _e), file=sys.stderr)

    if fail:
        print("[freshness-gate] 红：有源停更", file=sys.stderr)
        return 1
    print("[freshness-gate] 绿（absent 不算红，但已在报告里如实缺席）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
