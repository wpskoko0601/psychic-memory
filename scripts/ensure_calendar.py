# -*- coding: utf-8 -*-
"""确保交易日历覆盖未来 60 天（auto_daily.bat 的第一步）。

为什么要有它
------------
`trade_calendar` 里只有到 2026-12-31 的行，而 `orchestrator.is_trading_day()`
对「日历缺这一行」返回 `calendar_missed` 并**停跑主链**。2027 年第一个交易日
没有行 → 每天告警、每天不跑，直到有人手动同步。

本脚本每天检查一次：
  · 覆盖到「今天 + 60 天」→ 直接退出 0，不联网、不耗时；
  · 覆盖不足 → 走 trade_calendar 的同步链（akshare → 本地 CSV/JSON → 离线兜底）；
  · 同步后仍不足 → 退出 1，让 auto_daily.bat 发告警。
    次年休市安排通常 11 月才公布，数据源没有时只能人工补；这里**不猜**，
    也不拿「工作日」推算（项目红线：交易日一律查表）。

退出码：0 = 已覆盖；1 = 同步失败 / 同步后仍不足；2 = 数据库或配置问题。
"""
from __future__ import annotations

import datetime as dt
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 2026-11-04 修：同步链里 trade_calendar 会 `from quant.core import timefmt`，
# 只挂 src/quant/data 时必然 ModuleNotFoundError（实测 exit 1，续期从来没成功过）。
# 平铺模块（trade_calendar）要 data 目录，包导入（quant.*）要 src —— 两个都挂。
SRC = os.path.join(ROOT, "src")
DATA_DIR = os.path.join(SRC, "quant", "data")
for _p in (SRC, DATA_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import trade_calendar as tcal       # noqa: E402  （平铺模块，先挂路径）


HORIZON_DAYS = 60
# 幂等标记：数据源还没公布次年休市安排时，每天都会「覆盖不足 → 联网同步」。
# 同一天被重复触发（开机守候 + 计划任务 + 人工）时不该重复请求、重复写库。
CACHE_DIR = os.path.join(ROOT, "_cache")


def _stamp_path(day) -> str:
    return os.path.join(CACHE_DIR, "calendar_sync_%s.stamp" % day.strftime("%Y%m%d"))


def _db_path() -> str:
    env = os.environ.get("QS_DB_PATH")
    if env:
        return env
    return os.path.join(ROOT, "data", "quant_data.db")


def _max_cal_date(conn) -> str | None:
    row = conn.execute(
        "SELECT MAX(cal_date) AS d FROM trade_calendar WHERE exchange = ?",
        (tcal.DEFAULT_EXCHANGE,)).fetchone()
    return str(row["d"]) if row and row["d"] else None


def main() -> int:
    db = _db_path()
    if not os.path.isfile(db):
        print("日历续期失败：找不到数据库 %s" % db)
        return 2

    conn = tcal.connect(db)
    try:
        tcal.init_schema(conn)
        today = dt.date.today()
        horizon = (today + dt.timedelta(days=HORIZON_DAYS)).isoformat()
        maxd = _max_cal_date(conn)
        if maxd and maxd >= horizon:
            print("日历已覆盖到 %s（检查线 %s），无需同步。" % (maxd, horizon))
            return 0

        stamp = _stamp_path(today)
        if os.path.isfile(stamp):
            print("今日已尝试过同步（%s 仍未覆盖检查线 %s），跳过重复请求；"
                  "缺口需人工补日历（标记 %s）。" % (maxd or "无", horizon, stamp))
            return 1

        start = (today - dt.timedelta(days=30)).isoformat()
        end = "%d-12-31" % (today.year + 1)
        print("日历覆盖不足（%s < %s），开始同步 %s ~ %s ..."
              % (maxd or "无", horizon, start, end))
        try:
            report = tcal.sync_calendar(conn, start, end, verbose=False)
        except Exception as exc:        # noqa: BLE001 —— 离线/网络/适配器失败都要告警
            _mark_attempt(stamp, today, "sync-error:" + type(exc).__name__)
            print("日历同步失败：%s: %s" % (type(exc).__name__, exc))
            return 1

        # 【2026-11-09 修】旧文案「同步完成」被日更告警摘要截在前 200 字里，
        #   读起来像「已落库」，而库里可能一行 2027 都没进（次年休市安排未公布）。
        #   ⇒ 第一行就写明「尝试结束 ≠ 已落库」，并把库内实际覆盖立刻打出来。
        print("同步尝试结束（**不代表已落库**）：%s" % report.brief())
        maxd2 = _max_cal_date(conn)
        print("库内实际覆盖 = %s（检查线 %s）" % (maxd2 or "无", horizon))
        if not maxd2 or maxd2 < horizon:
            # 【2026-11-13】必须区分「权威源未公布」与「权威源取数失败、退回离线兜底」：
            #   离线兜底只覆盖 2023~2026，永远补不出次年。旧文案一律归因成「未公布」，
            #   于是取数链路坏了也看起来像在正常等待 —— 人被动等下去，公布当天照样补不进来。
            _mark_attempt(stamp, today, "still-short:%s%s"
                          % (maxd2, ":degraded" if report.degraded else ""))
            if report.degraded:
                print("同步后仍只覆盖到 %s（检查线 %s），且本次走的是**降级路径**（%s）："
                      "权威源取数失败，**不是**「次年休市安排未公布」。"
                      "离线兜底补不出次年，先修取数链路，否则公布当天也补不进来。"
                      "**不猜节假日、不手补**。"
                      % (maxd2 or "无", horizon, report.source))
            else:
                print("同步后仍只覆盖到 %s（检查线 %s）：数据源还没公布次年休市安排"
                      "（通常 11 月底公布），**不猜节假日、不手补**。"
                      "这是已知等待态：每天检查一次，公布当天自动补齐；"
                      "补齐前 orchestrator 在缺行日仍会停跑并告警（守卫不降级）。"
                      % (maxd2 or "无", horizon))
            return 1
        print("同步后覆盖到 %s（检查线 %s），OK。" % (maxd2, horizon))
        return 0
    finally:
        conn.close()


def _mark_attempt(stamp: str, today, note: str) -> None:
    """记录「今天已经尝试过一次同步」：重复触发不再联网、不再写库（幂等）。"""
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        with open(stamp, "w", encoding="utf-8") as f:
            f.write("%s %s\n" % (today.isoformat(), note))
    except OSError as exc:
        print("写幂等标记失败（不影响本次结果）：%s" % exc)


if __name__ == "__main__":
    sys.exit(main())
